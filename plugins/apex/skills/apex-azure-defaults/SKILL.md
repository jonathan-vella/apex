---
name: apex-azure-defaults
user-invocable: false
disable-model-invocation: false
description: '**UTILITY SKILL** — Applies canonical Azure defaults through an IaC workflow covering governance precedence, CAF naming, AVM-first composition, unique suffixes, cost monitoring, VNet planning, and lifecycle checks. WHEN: "Azure naming convention", "CAF naming", "resource tags", "AVM module", "security baseline", "region default". DO NOT USE FOR: artifact templates or pricing lookups.'
compatibility: Works with Claude Code, GitHub Copilot, VS Code, and any Agent Skills compatible tool.
license: MIT
metadata:
  author: jonathan-vella
  version: "3.0"
  category: azure-infrastructure
---

# Azure Defaults

Apply the canonical defaults from
[`references/canonical-defaults.md`](references/canonical-defaults.md#azure-defaults-canonical)
without duplicating them here. Live governance discovered for the target scope
always overrides repository defaults.

## Prerequisites

- Reuse the canonical Azure Defaults section while current and available;
  reload missing required guidance after edits, compaction or a new chat.
- Read `04-governance-constraints.json` when it exists.
- Read `sku-manifest.json` for creative SKU decisions; do not derive SKUs from
  artifact prose.
- Load only the reference needed for the current decision.

## IaC Workflow

1. **Resolve governance precedence** — apply live policy constraints before
   fallback regions, tags, networking, cost, or security defaults.
2. **Generate one stable suffix** — derive it once from deployment scope and
   pass it to every globally unique resource name.
3. **Apply CAF naming** — use resource-specific abbreviations and length limits;
   load [naming examples](references/naming-full-examples.md) when constraints
   differ by service.
4. **Resolve AVM modules live** — prefer AVM, pin the latest stable version at
   plan time, and record justified stale-pin exceptions in the IaC contract.
5. **Apply canonical security defaults** — load the
  [networking and security baseline](references/iac-security-baseline.md)
  before security elicitation or design; do not offer baseline opt-outs. Load
   [AVM pitfalls](references/security-baseline-full.md) only when module
   parameters or lifecycle constraints require detail.
6. **Run conditional planning gates** — apply VNet and cost-monitoring workflows
   when their triggers hold; governance remains authoritative.
7. **Check service lifecycle** — use the latest supported GA LTS runtime and
   reject retired, classic, preview, or short-lifecycle choices for durable
   production workloads unless explicitly approved.
8. **Validate the output** — run the stack validator and the security, AVM pin,
   SKU coverage, and governance checks relevant to the produced IaC.

## IaC-Specific Invariants

- **Unique suffix**: generate one deterministic suffix per deployment scope and
  pass it into modules rather than recomputing it independently.
- **AVM-first**: do not hand-roll a resource with an applicable stable AVM module.
- **Live pins**: resolve module versions at plan time; training-data pins are not
  evidence of currency.
- **Governance wins**: discovered policy overrides every fallback in the
  canonical defaults and this workflow.
- **Security is a floor**: missing policy does not relax the baseline. Conflicting
  policy/security requirements block the affected design for human resolution.
- **VNet planning is interactive**: confirm CIDRs when a workload requires VNet
  integration, private endpoints, or a VNet-attached service. Production cannot
  defer the gate.
- **Cost monitoring is explicit**: production requires the governed budget,
  notification, and anomaly-monitoring contract; non-production exceptions must
  use a documented mode.
- **Lifecycle is verified live**: selectable engine and runtime versions require
  current support-policy evidence.

## Azure & Microsoft Learn MCP tool names

APEX relies on the mandatory official **`microsoft-docs`** (`microsoft-learn/*`) and **`azure`** (`azure/*`) plugins rather than starting its own Azure MCP server. Match on the capability name in the active host (`tool_search_tool`):

- **Microsoft Learn documentation** (`microsoft-learn` MCP server or `azure` `documentation` router): `microsoft_docs_search` (`query`), `microsoft_docs_fetch` (`url`), and `microsoft_code_sample_search` (`query`, `language`). When calling `@azure/mcp` router-wrapped tools (`azure-documentation`, `azure-wellarchitectedframework`, `azure-pricing`), always pass the explicit `command` and `learn: false` — calling an `@azure/mcp` router tool with `learn: true` (or without `command`) triggers a failing reverse MCP `sampling/createMessage` call in Copilot.
- **Well-Architected service guides** (`azure` MCP `wellarchitectedframework`): `wellarchitectedframework_serviceguide_get` (with `learn: false` when router-wrapped).
- **Retail pricing fallback / rate quotes** (`azure` MCP `pricing`): `pricing_get` (`apex:cost-estimate-subagent` only; default `monthly-estimate` and `candidate_sets` use `apex-mcp` `apex_cost` `fetch_catalog` + `build_and_publish`).

## Validation

Run via `apex-mcp` and the bundled AVM version validator (resolve `PLUGIN_ROOT` via `apex_health` `roots.pluginRoot`):

- `apex_iac(action="validate_security_baseline", workspace=<absWorkspace>, projectDir="infra/<tool>/<project>")`
- `node "$PLUGIN_ROOT/server/scripts/validate-avm-module-versions.mjs" --mode=freeze "agent-output/<project>/04-iac-contract.json"` (contract & source AVM version pins)
- `apex_iac(action="validate_avm_pins", workspace=<absWorkspace>, patterns=["agent-output/<project>/04-implementation-plan.md"], mode="freeze")` (plan Markdown AVM pins)
- `apex_cost(action="validate_sku_manifest", workspace=<absWorkspace>, project="<project>")`

Then run `bicep build` and `bicep lint`, or `terraform fmt -check` and
`terraform validate`, for the selected stack.

## Reference Index

Load references progressively; do not read the directory wholesale.

| Decision area | References |
| --- | --- |
| Canonical defaults | [Canonical Azure defaults (regions, 9 tags, security, SKU SoT)](references/canonical-defaults.md) |
| Naming and tags | [Naming examples](references/naming-full-examples.md), [tag strategy](references/tag-strategy.md) |
| AVM and security | [AVM modules](references/avm-modules.md), [security and AVM pitfalls](references/security-baseline-full.md) |
| Networking | [VNet planning](references/vnet-planning.md), [identity resolution](references/identity-resolution.md) |
| Cost and sizing | [Cost baseline](references/cost-alerts-baseline.md), [Bicep](references/cost-alerts-bicep.md), [Terraform](references/cost-alerts-terraform.md), [pricing](references/pricing-guidance.md), [service matrices](references/service-matrices.md) |
| Governance and lifecycle | [Governance discovery](references/governance-discovery.md), [policy effects](references/policy-effect-decision-tree.md), [deprecated services](references/deprecated-services.md), [workflow gates](references/workflow-gates.md) |
| Architecture and review | [WAF criteria](references/waf-criteria.md), [Architect checklist](references/architect-validation-checklist.md), [research workflow](references/research-workflow.md), [structured review contract (`rubber-duck`)](references/rubber-duck-review-contract.md), [review protocol](references/adversarial-review-protocol.md), [deep review](references/adversarial-review-deep.md) |
| Existing workloads | [IaC, diagrams and multi-subscription evidence intake](references/existing-workload-intake.md) |
| IaC implementation | [Terraform conventions](references/terraform-conventions.md), [plan decisions](references/plan-design-decisions.md), [Azure CLI auth](references/azure-cli-auth-validation.md) |
| Artifact integration | [Artifact categories](references/artifact-type-categories.md), [cost delegation](references/cost-estimate-parent-contract.md), [service class menu](references/service-class-menu.md) |
