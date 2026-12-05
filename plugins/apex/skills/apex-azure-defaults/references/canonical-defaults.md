# Azure Defaults (canonical)

This file is the canonical declaration of APEX Azure infrastructure defaults.
Azure-producing skills, agents, and rules reference this document instead of restating
values inline. Live governance discovered for the target scope always takes precedence.

The IaC workflow, CAF naming guidance, AVM procedure, and reference index live in
[`apex-azure-defaults/SKILL.md`](../SKILL.md).

## Azure Defaults (canonical)

### Default Regions

| Service             | Default Region       | Reason                         |
| ------------------- | -------------------- | ------------------------------ |
| **All resources**   | `swedencentral`      | EU GDPR-compliant              |
| **Static Web Apps** | `westeurope`         | Not available in swedencentral |
| **Failover**        | `germanywestcentral` | EU paired alternative          |

### Required Tags (Azure Policy Enforced)

Tag schema is **whatever live Azure Policy enforces** in the target
subscription. Governance Discovery (Step 3.5) discovers the real
contract via `apex_governance(action="discover")` (`discover.py`) and writes it to
`04-governance-constraints.json` (`tag_contract.tags[]`,
`tag_contract.source: "policy"`); that always wins.

**Greenfield fallback** (no tag policy found at any inherited scope):
the APEX-standard 9-tag set — `environment`, `owner`, `costcenter`,
`application`, `workload`, `sla`, `backup-policy`, `maint-window`,
`technical-contact` — all lowercase. This mirrors the org-wide
resource-group tag-deny policy (every key must exist on the RG or the
deployment is denied). Citation + greenfield decision checklist:
[`tag-strategy.md`](tag-strategy.md).

> The PascalCase set (`Environment`, `ManagedBy`, `Project`, `Owner`)
> is a **deprecated convention** retained only for backward
> compatibility on existing projects whose deployed resources already
> carry that casing. Do not propagate it to new projects. `ManagedBy`
> and `Project` are not part of the required contract — `ManagedBy` may
> still be emitted as an optional deploy-provenance marker.

### Security baseline + AVM mandate

Non-negotiable: HTTPS-only, TLS 1.2 minimum, no public blob, Managed Identity
over keys, AVM-first. PaaS data services use private endpoints and disabled
public access in every environment, except Log Analytics and workspace-based Application Insights:
authenticated public query/ingestion is permitted when policy and approved requirements allow it;
AMPLS is required for mandated private monitoring, not by default. App Service APIs are private; public-facing
web applications may use public HTTPS ingress. Private DNS resolution is required;
verified DINE ownership avoids duplicate DNS deployment, not DNS itself.
Full rules:
[`iac-policy-compliance.md`](../../apex-iac-common/references/iac-policy-compliance.md)
and
[`iac-security-baseline.md`](iac-security-baseline.md).

### SKU source of truth

Creative SKU decisions (App Service, VM, SQL, Cosmos, AKS pools, Redis,
APIM, App Gateway, Storage replication) flow through
`agent-output/{project}/contracts/sku-manifest.json` (and rendered `sku-manifest.md`) —
never re-derive SKUs from artifact prose. Authoring rules:
[`sku-manifest.instructions.md`](../../apex-azure-artifacts/references/rules/sku-manifest.instructions.md).
