<!-- ref:architect-validation-checklist-v1 -->

# Architect Validation Checklist

## Standalone assessment checks

For explicit `workflow_mode=assessment`, apply this checklist instead of the delivery checks below:

- [ ] Authorized brief and evidence boundary exist; business context is optional in evidence-only mode.
- [ ] Every pillar states coverage, confidence and a defensible rating or Not assessed.
- [ ] Observed/declared/inferred relationships are distinguished in report and mandatory diagram.
- [ ] Both diagram formats are rendered and visually inspected; all components trace to evidence.
- [ ] Cost report distinguishes actual cost/forecast from retail estimate and unpriced gaps.
- [ ] Actual billing values trace to official scoped Query/Forecast evidence; retail prices trace to the pricing leaf.
- [ ] Currencies, metrics, periods and shared-cost allocations are not double-counted.
- [ ] Both independent report-quality reviews are current; all reviewer must-fix findings are resolved.
- [ ] Final acceptance covers the bundle only, not remediation or compliance.

No policy-feasibility, manifest completeness, region/SKU adoption or future deployment path is an assessment gate.

## Delivery checks

Load once before presenting the Step 2 Approval Gate. Every item must hold.
Use the dependency-path check below before committed pricing and after an accepted design repair,
not only at the final approval gate.

- [ ] All 5 WAF pillars scored with rationale and confidence level
- [ ] Service Maturity Assessment table included
- [ ] Cost estimate uses worker-verified MCP data or the documented direct-API evidence fallback, with truthful sources
- [ ] **Every dollar figure** in 02 and 03 artifacts traces back to `cost-estimate-subagent` response — no hardcoded prices
- [ ] Line-item totals sum correctly to reported monthly total
- [ ] H2 headings match apex-azure-artifacts templates exactly
- [ ] Region selection justified (default: swedencentral)
- [ ] AVM modules recommended where available
- [ ] No deprecated services recommended (checked against apex-azure-defaults Deprecated Services table)
- [ ] Service retirement timelines verified for any multi-year RI commitments
- [ ] Storage redundancy tier compatible with data residency requirements (no GRS with single-region GDPR)
- [ ] Global/non-regional services (Front Door, Entra, Traffic Manager) flagged for EU Data Boundary compliance
- [ ] SKU zone-redundancy capabilities verified for all services claiming AZ support
- [ ] A recorded owner decision that conflicts with the budget was asked about, not substituted
- [ ] No `*.tmp.md` or `FAILED` cost estimate remains in the project folder; superseded files are in `_meta/`

## Dependency-path closure before pricing or re-review

Use the existing capability/dependency matrix. For each affected capability, trace the complete
consumer-to-service path rather than checking only the component named in a finding:

| Dimension | Required design evidence |
| --- | --- |
| Consumer and owner | Intended operation, caller, service and responsible owner |
| Identity | Authentication, authorization, credentials and lifecycle/rotation ownership |
| Network and DNS | Each hop, DNS resolution, routes, subnet controls and private endpoint reachability |
| Outbound dependencies | Identity endpoints, agent bootstrap, package updates and required external services |
| Observability | How the operation, denial and failure are logged and detected |
| Recovery | How the capability and its data are recovered within the approved target |
| Cost and handoff | Affected billable resources, current estimate revision and downstream implementation owner |

Classify each row as Designed, Unresolved or Deferred with evidence and owner.
Keep runtime status Unverified until actual scoped tests establish it. Source guidance and a
completed checklist are not connectivity, recovery or authorization proof.

For example, a synthetic break-glass path is operator → Bastion → jump VM → private data service.
Hardening the VM alone leaves the capability unresolved if it has no outbound path for required
bootstrap, identity or updates. Adding NAT alone does not resolve a subnet policy that blocks SQL
on TCP 1433 to its private endpoint. Adding that allow rule alone does not establish restricted
egress unless the design also identifies rule priorities, the explicit deny-all rule and DNS.
Recheck identity/rotation, audit and recovery dependencies after those network changes.

Apply compatible authorized repairs as a coherent batch, check the whole affected path, then freeze
the revised inputs. Recalculate only affected cost lines with current equivalent meter evidence
and re-review only affected artifacts. Preserve unchanged current evidence and prior decisions.
Changed topology, upstream requirements or scope outside the accepted repair returns to its owner;
neither acceptance nor this checklist authorizes it or guarantees reviewer approval.

For single-environment `dev`/prototype workloads without existing private network transit, keep private
delivery proportional to the prototype scope: do not require persistent `Azure Bastion Standard` +
`NAT Gateway` unless the user explicitly selects persistent bastion infrastructure over temporary/ephemeral
deployment-time access. Likewise, price only project-deployed billable Azure resources in `02-cost-estimate.request.json`
(never subscription/management-group Defender plans, external policy-owned Log Analytics workspaces, email
notification sub-meters, or free control-plane constructs).

## Cross-Resource Property & Pairing Checks

Verify connected resources satisfy these pairing rules before freezing the design:

- **SKU & Tier Compatibility**: Public IP SKU matches Load Balancer SKU (Standard); App Service Plan tier supports required features (VNet integration ≥ Basic, slots ≥ Standard, isolation ≥ Isolated v2); Redis tier matches VNet/clustering needs; SQL DTU Basic/Standard never paired with zone redundancy (use GP/BC vCore or Premium).
- **Subnets & Delegations**: Exclusive subnets are never shared; App Service VNet Integration subnet is distinct from Private Endpoint subnet; `GatewaySubnet` has **no** NSG while `AzureBastionSubnet` has its required NSG; minimum CIDRs hold (`/26` Firewall/Bastion, `/27` Gateway/ACA Workload Profiles, `/23` ACA Consumption-only).
- **Storage & CMK Pairing**: Functions host storage uses `StorageV2` (`Standard_ZRS`/`GZRS` when compute is zone-redundant, never network-locked on Y1 Consumption); VM boot diagnostics never uses Premium/ZRS storage; CMK at resource creation uses a **user-assigned** managed identity against a Key Vault with both `enableSoftDelete: true` and `enablePurgeProtection: true`.
- **Cosmos DB & AKS Networking**: Cosmos DB never combines multi-region writes with `Strong` consistency, nor multi-region with Serverless; AKS pod/service CIDRs never overlap VNet/peered/gateway ranges or reserved ranges (`169.254.0.0/16`, `172.30.0.0/16`, `172.31.0.0/16`, `192.0.2.0/24`), and CNI Overlay is never paired with availability sets or DCsv2 VMs.

## WAF scoring table format

Illustrative structure only; compute every score and confidence from project evidence, never from examples.

```markdown
| WAF Pillar | Score | Confidence | Key Factor |
| --- | --- | --- | --- |
| {pillar} | {evidence-based score}/10 | {confidence} | {verified factor} |
```
