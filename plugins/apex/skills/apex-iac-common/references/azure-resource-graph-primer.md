<!-- ref:azure-resource-graph-primer-v1 -->

# Azure Resource Graph — Shared Primer

Azure Resource Graph (ARG) enables fast, cross-subscription resource
querying using KQL via `az graph query`. This primer summarizes the shared KQL
and scope rules used across compliance, cost, inventory, and diagnostics queries.

## How to Query

Use `az graph query` (or the `azure` MCP Resource Graph / CLI generator tools):

```bash
az graph query -q "<KQL>" --query "data[].{name:name, type:type}" -o table
```

> ⚠️ **Prerequisite:** `az extension add --name resource-graph`

## Key Tables

| Table                    | Contains                                                   |
| ------------------------ | ---------------------------------------------------------- |
| `Resources`              | All ARM resources (name, type, location, properties, tags) |
| `ResourceContainers`     | Subscriptions, resource groups, management groups          |
| `AuthorizationResources` | Role assignments and role definitions                      |
| `AdvisorResources`       | Azure Advisor recommendations (cost, performance, security) |

## KQL Essentials

| Operator      | Purpose                                                      |
| ------------- | ------------------------------------------------------------ |
| `where`       | Filter rows                                                  |
| `project`     | Select / shape columns                                       |
| `extend`      | Add computed columns                                         |
| `summarize`   | Group + aggregate                                            |
| `join kind=`  | Inner/left/right joins across tables                         |
| `mv-expand`   | Unpivot arrays (e.g., NSG rules, tag bags)                   |
| `tostring()`  | Cast dynamic values to string for grouping                   |

## Cross-Subscription Scope

`az graph query` runs across **all subscriptions the principal can read**
by default. Scope with `--subscriptions <id1> <id2>` or `--management-groups <name>`.

## Companion Azure Skills (`azure@awesome-copilot`)

Domain-specific query libraries are provided by the official `azure` plugin:

- Compliance audits, tag drift, expired Key Vault items → `azure-compliance`
- Cost optimization, rightsizing, orphaned resources → `azure-cost` / `$PLUGIN_ROOT/skills/apex-azure-artifacts/references/assessment-cost-contract.md`
- Diagnostics, runtime health checks → `azure-diagnostics`
- Inventory and visualization → `azure-resource-lookup` / `azure-resource-visualizer`
