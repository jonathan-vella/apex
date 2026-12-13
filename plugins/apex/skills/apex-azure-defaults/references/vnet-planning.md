<!-- ref:vnet-planning-v1 -->

# VNet Planning Gate (Architect Phase 6b)

Canonical contract for the interactive VNet planning gate that
Architect runs **after Phase 6a (SKU confirmation)** and **before
Step 7 (pricing)**. The gate captures (a) new-or-existing VNet
decision, (b) IP address space, and (c) a SKU-aware subnet plan.
Subnet counts and reserved-subnet network resources (Bastion /
Firewall / NAT Gateway / Gateways / App Gateway) feed the Step 7
pricing resource_list.

> **TODO (G5 — citation rot)**: Microsoft Learn URLs in the sizing
> matrix below are time-stamped at authoring. Revisit every
> release-train. `lint:md` link-check catches anchor rot but not URL
> reorganization; sweep manually.

## Trigger contract

The gate fires when **either** condition holds for the in-scope
architecture:

1. Any `services[].requires[]` row in `sku-manifest.json` contains
   `vnet-integration` or `private-endpoints` (canonical tokens owned
   by [`sku-manifest.instructions.md`](../../apex-azure-artifacts/references/rules/sku-manifest.instructions.md)).
2. Any `services[].service_name` is in the **vnet-attached service
   whitelist** below.

Public-edge-only workloads do not trigger the gate unless effective governance
or the security baseline requires private networking. A public example never
waives production data-service network restrictions.

## vnet-attached service whitelist

This fenced block is the **single source of truth** for the
service-name branch of the trigger contract.
`tools/scripts/validate-sku-manifest.mjs` parses it via the workspace-
relative path constant and must **not** redeclare the list elsewhere.

```yaml
# Authoritative list of service_name values that always require a VNet.
# Edit here only; the validator loads it from this fenced block.
vnet_attached_services:
  - app-gateway
  - aks
  - vm
  - vmss
  - apim-internal
  - bastion
  - azure-firewall
  - vpn-gateway
  - expressroute-gateway
  - nat-gateway
  - application-gateway-for-containers
```

When a whitelisted `service_name` is present in `sku-manifest.json`
and no `vnet_mode` decision is recorded **post-Step 2**,
`validate:sku-manifest` emits a warning (not an error — keeps
in-flight projects from regressing).

## `vnet_planning_mode`

Top-level decision key. Default: `guided`. Recorded via
`apex_session(workspace="<abs-workspace>", action="decide", args=["<project>","--key","vnet_planning_mode","--value","<mode>","--step","2","--json"])`.

| Mode       | Behaviour                                                                                                                                                                                                |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `guided`   | Full two-round ask_user; mandatory for prod.                                                                                                                                                         |
| `fast`     | Round 1 only; Round 2 auto-confirms the proposed table with a Challenger-tagged informational finding (`subnet plan auto-confirmed in fast mode`).                                                       |
| `deferred` | Gate writes a placeholder `subnet_plan = []` and a Challenger-tagged informational finding (`VNet planning deferred; sandbox/exploration mode`). **Disallowed when the inferred environment is `prod`** — block with explanation. |

## ask_user Round 1 (`guided` or `fast`)

Single batched `ask_user` call. Three questions max
(Q3 only fires when Q1 = `use-existing`):

- **Q1 — `vnet_mode`** (options): `create-new` (default), `use-existing`.
- **Q2 — `vnet_address_space`** (freeform CIDR, when `vnet_mode =
  create-new`):
  - Default: `10.0.0.0/16`
  - Hint: at least `/22` so subnets up to `/24` fit; greenfield rule
    is to pick from RFC1918 not already used by governance-declared
    ranges.
- **Q3 — `existing_vnet_id`** (freeform resource ID, when `vnet_mode =
  use-existing`): full Azure resource ID
  (`/subscriptions/<sub>/resourceGroups/<rg>/providers/Microsoft.Network/virtualNetworks/<name>`).
  After receipt, Architect runs the validation block below **before
  proceeding to Round 2**.

## Existing-VNet validation (two-step)

When `vnet_mode = use-existing`, capture-time validation:

### Step 1 — Auth preamble (S2-B)

Run once:

```bash
az account show -o none 2>/dev/null
```

- **Exit 0**: continue to Step 2.
- **Non-zero** (no `az login`, expired token, missing CLI): mark the input
  unverified, block confirmation/codegen/deployment, and
  record a Challenger-tagged informational finding via
  `apex_session(workspace="<abs-workspace>", action="finding", args=["<project>","--add","existing_vnet_validation_deferred: az auth unavailable; Planner Phase 4 owns reconciliation","--json"])`.
  Mirrors the auth-fallback pattern in
  [`azure-cli-auth-validation.md`](azure-cli-auth-validation.md).

### Step 2 — Resource probe (M4)

When auth succeeds, run:

```bash
az network vnet show \
  --ids "${existing_vnet_id}" \
  --query "{addr:addressSpace.addressPrefixes,loc:location,name:name}" \
  -o json
```

Three outcomes:

| Outcome                                | Action                                                                                                                                                                                                |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exists + reachable                     | Validate identity and preserve all live `addressSpace.addressPrefixes`; select a containing prefix explicitly for each subnet. Never silently discard secondary prefixes. |
| `NotFound` / `Forbidden`               | Re-prompt Q3 with the error. After two failures, stop and return to the owner for reconciliation; unverified input is not confirmed. |
| Tenant / subscription / region mismatch | Block until user supplies a correct ID or switches to `create-new`. Do not proceed.                                                                                                                   |

## Subnet sizing matrix

`(min, recommended)` tuples per workload. **Always recommend the
`recommended` value** for greenfield; `min` is the absolute floor.

| Workload                                  | Min  | Recommended         | Notes                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------- | ---- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **App Gateway v2**                        | `/26` | `/24`              | Microsoft Learn — [Application Gateway infrastructure subnet sizing](https://learn.microsoft.com/en-us/azure/application-gateway/configuration-infrastructure#size-of-the-subnet). `/26` = non-autoscale; `/24` = autoscale headroom.                                                                                                                                                                        |
| **APIM stv2**                             | `/28` | `/27`              | Microsoft Learn — [API Management virtual network — subnet size requirements](https://learn.microsoft.com/en-us/azure/api-management/virtual-network-concepts#subnet-size). `/28` single-instance; `/27` multi-instance / zone-redundant.                                                                                                                                                                   |
| **AKS (Azure CNI Overlay)** | formula | Size for maximum nodes and surge | Node subnet: maximum simultaneous node IPs plus service/private frontend IPs and five Azure-reserved addresses. Pods use a separate non-overlapping pod CIDR, not VNet IPs; size its per-node allocations for maximum nodes and surge. [Azure CNI Overlay](https://learn.microsoft.com/en-us/azure/aks/azure-cni-overlay). |
| **AKS (Azure CNI, non-overlay)**          | `/22` | `/22`               | Each pod consumes a VNet IP. Surface a warning to prefer Overlay for new clusters. Microsoft Learn — [Configure Azure CNI networking](https://learn.microsoft.com/en-us/azure/aks/configure-azure-cni).                                                                                                                                                                                                      |
| **AKS (kubenet)**                         | `/24` | **DEPRECATED**      | Retirement March 2028. Do **not** recommend for greenfield. If user pins kubenet, emit a `should_fix` Challenger finding referencing [`deprecated-services.md`](deprecated-services.md). Microsoft Learn — [Kubenet networking retirement](https://learn.microsoft.com/en-us/azure/aks/upgrade-azure-cni).                                                                                                   |
| **Private Endpoint subnet** | `/29` | `/27` | `/29` = 8 total / 3 usable IPs; `/27` = 32 total / 27 usable. Count endpoint IP configurations, not just endpoint resources; reserve growth headroom. [Private endpoint network policies](https://learn.microsoft.com/en-us/azure/private-link/disable-private-endpoint-network-policy). |
| **App Service VNet integration**          | `/28` | `/26`               | Regional VNet integration. 5 reserved Azure IPs. Delegation: `Microsoft.Web/serverFarms`. Microsoft Learn — [Integrate your app with an Azure virtual network — subnet](https://learn.microsoft.com/en-us/azure/app-service/configure-vnet-integration-enable).                                                                                                                                              |
| **VM/VMSS workload**                      | `/29` | `/27`               | General-purpose compute subnet. Size up to `/24` when VMSS has high scale.                                                                                                                                                                                                                                                                                                                                  |
| **Bastion — Basic**                       | `/26` | `/26`               | `AzureBastionSubnet` reserved name. Microsoft hardened minimum across SKUs. Microsoft Learn — [Azure Bastion configuration settings — AzureBastionSubnet](https://learn.microsoft.com/en-us/azure/bastion/configuration-settings#subnet).                                                                                                                                                                    |
| **Bastion — Standard (host scaling)**     | `/26` | `/24`               | `/24` for scale-unit headroom when host scaling is enabled.                                                                                                                                                                                                                                                                                                                                                  |
| **Azure Firewall**                        | `/26` | `/26`               | `AzureFirewallSubnet` reserved name; mandatory minimum. Microsoft Learn — [Azure Firewall FAQ — subnet requirements](https://learn.microsoft.com/en-us/azure/firewall/firewall-faq#what-are-the-subnet-requirements).                                                                                                                                                                                       |
| **VPN / ExpressRoute Gateway**            | `/27` | `/26`               | `GatewaySubnet` reserved name. Recommend `/26` when VPN and ExpressRoute coexist on the same VNet. Microsoft Learn — [About VPN Gateway configuration settings — Gateway subnet](https://learn.microsoft.com/en-us/azure/vpn-gateway/vpn-gateway-about-vpn-gateway-settings#gwsub).                                                                                                                          |
| **NAT Gateway**                           | n/a  | n/a                 | No dedicated subnet — associates with up to 16 subnets. Ensure outbound-needing subnets have it attached. Microsoft Learn — [Azure NAT Gateway](https://learn.microsoft.com/en-us/azure/nat-gateway/nat-overview).                                                                                                                                                                                           |
| **Application Gateway for Containers**    | `/24` | `/24`               | Dedicated subnet, delegation `Microsoft.ServiceNetworking/trafficControllers`. Microsoft Learn — [Application Gateway for Containers — quickstart](https://learn.microsoft.com/en-us/azure/application-gateway/for-containers/quickstart-deploy-application-gateway-for-containers-alb-controller).                                                                                                          |

## CIDR math notes

- All subnets MUST be non-overlapping and fully inside
  `vnet_address_space`.
- Reserve a **spare** `/27` (or larger) for growth.
- **5 Azure-reserved IPs** per subnet (network, default gateway, two
  DNS, broadcast). Important when sizing `/29` and smaller subnets —
  a `/29` has 8 total / 3 usable.
- IPv4 usable capacity is `2^(32-prefix) - 5`; reject prefixes outside
  Azure/service-supported subnet sizes and require demand plus growth to fit.
  Check parsed network containment and pairwise overlap, not textual prefixes.
- Reserved-name subnets (`AzureBastionSubnet`, `AzureFirewallSubnet`,
  `GatewaySubnet`, `RouteServerSubnet`) MUST
  use the exact case-sensitive name and may **only** appear when the
  respective resource is in scope.

## ask_user Round 2 (table confirmation)

Present the proposed `subnet_plan` as a markdown table in the
question text. Columns: `purpose / SKU-derived size / address_prefix /
delegation / NSG-attached / route-table`.

Then run the **per-row askMe loop** — one
`ask_user` call per subnet row with three options:

- `Apply edit (freeform diff)` — user types replacement values in the
  follow-up freeform field; Architect parses and updates the row.
- `Skip this row` — keep the proposed values.
- `Done` — exit the loop early (all remaining rows accepted).

**Soft warning at 3 edits**: after 3 consecutive `Apply edit` choices
without a `Done`, emit a chat message ("3 edit rounds — consider
Done") but never auto-defer. The loop continues until the user picks
`Done` or every row is processed.

In `fast` mode, skip the loop entirely and auto-confirm the proposed
table with a Challenger-tagged informational finding.

## Output

Write the final plan via `apex_session` (read the serialized JSON string of `plan.json` first and pass its literal string value — do not pass unexpanded shell command substitutions):

```json
apex_session({
  "workspace": "<absolute-workspace-path>",
  "action": "batch",
  "operations": [
    { "action": "decide", "args": ["<project>", "--key", "vnet_mode", "--value", "<create-new|use-existing>", "--step", "2", "--json"] },
    { "action": "decide", "args": ["<project>", "--key", "existing_vnet_id", "--value", "<id-or-empty>", "--step", "2", "--json"] },
    { "action": "decide", "args": ["<project>", "--key", "vnet_address_space", "--value", "10.0.0.0/16", "--step", "2", "--json"] },
    { "action": "decide", "args": ["<project>", "--key", "subnet_plan", "--value", "<serialized-subnet-plan-json>", "--step", "2", "--json"] },
    { "action": "decide", "args": ["<project>", "--key", "vnet_plan_decision", "--value", "<confirmed|edited|deferred>", "--step", "2", "--json"] }
  ]
})
```

`subnet_plan` MUST conform to
[`server/schemas/subnet-plan.schema.json`](../../../server/schemas/subnet-plan.schema.json)
(v1). `validate:decision-keys` parses it and emits a soft warning
when the value is absent but the trigger contract holds.

Each array item enforces `additionalProperties: false` (never emit `size` or `outbound` keys):

- **Required keys**: `name` (string), `address_prefix` (IPv4 CIDR), `purpose` (enum: `app-gateway`, `apim`, `aks-system`, `aks-user`, `aks-pe`, `private-endpoint`, `app-service-integration`, `vm`, `vmss`, `bastion`, `azure-firewall`, `vpn-gateway`, `expressroute-gateway`, `nat-gateway`, `application-gateway-for-containers`, `route-server`, `custom`).
- **Optional keys**:
  - `delegation` (string enum: `"none"` or canonical Microsoft resource type — never `null`)
  - `nsg` (string: `"auto"`, `"none"`, or explicit NSG name — never boolean `true`/`false`)
  - `route_table` (string: `"auto"`, `"none"`, or explicit route-table name — never `null`)
  - `service_endpoints` (array of strings)
  - `private_endpoint_network_policies` (`"Disabled"` | `"Enabled"`)
  - `ipv6_prefix` (string or `null`)

## Defaults that always hold

- **NSG attached to every subnet** (`nsg: "auto"`) unless governance
  forbids it.
- **Reserved-name subnets** only emitted when the respective resource
  is in scope (`AzureBastionSubnet` ↔ Bastion in `services[]`, etc.).
- **`service_endpoints`** default to `[]`; per-row override allowed.
- **`private_endpoint_network_policies`**: `Disabled` on PE subnets
  (default), `Enabled` elsewhere.
- **Delegation** defaults per workload (App Service →
  `Microsoft.Web/serverFarms`, Application Gateway for Containers →
  `Microsoft.ServiceNetworking/trafficControllers`, etc.).

## Pricing wiring

`subnet_plan` resources of types `bastion`, `azure-firewall`,
`nat-gateway`, `vpn-gateway`, `expressroute-gateway`,
`application-gateway`, `application-gateway-for-containers` are
appended to the Step 7 `resource_list` passed to
`cost-estimate-subagent` — they are **outside** the static-fallback
whitelist and MUST be priced live.
[`pricing-guidance.md`](pricing-guidance.md) holds the
`product_filter` rows.

VNet base, NSG, subnet, route table remain on the static-fallback
whitelist (no MCP cost).

## Governance precedence

`04-governance-constraints.json` `network_constraints` always wins.
When a `network_constraints` block declares allowed address ranges,
required subnet names, mandatory NSG/UDR attachment, or
no-public-IP, every plan element must conform. If governance is
loaded **post-Step 2** and conflicts with the captured plan,
Governance emits a `must_fix` reconciliation finding referencing
**D-V5** in [`adversarial-checklists.md`](adversarial-checklists.md).

## Cross-references

- [`pricing-guidance.md`](pricing-guidance.md) — gateway / Bastion /
  Firewall meters
- [`adversarial-checklists.md`](adversarial-checklists.md) — D-V1..D-V6
  assertions
- [`avm-modules.md`](avm-modules.md) —
  `avm/res/network/virtual-network` + child subnet child resource model
- [`deprecated-services.md`](deprecated-services.md) — kubenet
  retirement
- [`azure-cli-auth-validation.md`](azure-cli-auth-validation.md) — auth
  fallback pattern reused by Existing-VNet Step 1
- [`workflow-gates.md`](workflow-gates.md) — Architect Phase 6b
  workflow stub
