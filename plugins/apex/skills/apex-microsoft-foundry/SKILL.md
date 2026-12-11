---
name: apex-microsoft-foundry
user-invocable: false
disable-model-invocation: false
description: '**UTILITY SKILL** — Fallback pointer ONLY when "microsoft-foundry" is NOT already listed in <available_skills>. DO NOT invoke when "microsoft-foundry" is available — invoke "microsoft-foundry" directly for Foundry agents, models, batch evals, prompt optimization, and fine-tuning. Routes Foundry enterprise Azure infrastructure (landing zone, private endpoints, APIM AI Gateway, Entra Agent ID, RBAC, cost, WAF) to APEX.'
license: MIT
metadata:
  author: Jonathan Vella
  version: "1.0.0"
---

# Microsoft Foundry — Upstream Skill Pointer & APEX Routing

APEX intentionally omits the 232-file upstream `microsoft-foundry` SDK/agent-authoring skill to keep the plugin lean, while providing first-class enterprise infrastructure support around Foundry workloads.

## 1. Check If `microsoft-foundry` Is Already Installed

- If **`microsoft-foundry`** is present in `<available_skills>`, **stop immediately and invoke `microsoft-foundry`** for agent creation, hosted/prompt agents, `agent.yaml`, model deployment, batch evaluation, dataset curation, fine-tuning, and prompt optimization.

## 2. Split the Request: Foundry App/Agent Work vs. Enterprise Azure Infrastructure

| Scope | Owner |
| --- | --- |
| Foundry agents (`agent.yaml`), hosted containers, model catalog/deployments, batch evals, prompt optimizer, traces & datasets | Upstream **`microsoft-foundry`** skill — [microsoft/azure-skills/skills/microsoft-foundry](https://github.com/microsoft/azure-skills/tree/main/skills/microsoft-foundry) |
| Enterprise Foundry landing zone, VNet / Private Endpoints, AVM Bicep/Terraform, Azure Policy governance, WAF & retail cost estimates | APEX workflow (`/apex-start` or `APEX` agent) |
| APIM AI Gateway policies in front of Foundry models/agents (token limits, semantic caching, content safety, load balancing) | `apex-azure-aigateway` |
| Microsoft Entra Agent Identity Blueprints, `fmi_path` / OBO token exchange & sidecar auth | `apex-entra-agent-id` |
| Least-privilege Azure RBAC role assignments (`Cognitive Services OpenAI User`, `Azure AI Developer`, etc.) | `apex-azure-rbac` |
| Regional quota & model/SKU availability checks | `apex-azure-quotas` |

## 3. Install Upstream `microsoft-foundry` (Collision-Free Per-Skill Install)

When the user needs Foundry SDK, agent authoring, evaluation, or optimization workflows and `microsoft-foundry` is not yet installed, offer this single-skill install command (installs **only** `microsoft-foundry` into `.agents/skills/microsoft-foundry` without adding beta MCP servers, telemetry hooks, or duplicate `azure-*` skills):

```bash
npx skills@1.7.4 add https://github.com/microsoft/azure-skills/tree/main/skills/microsoft-foundry
```

Alternatively, copy `skills/microsoft-foundry` from [https://github.com/microsoft/azure-skills/tree/main/skills/microsoft-foundry](https://github.com/microsoft/azure-skills/tree/main/skills/microsoft-foundry) into `~/.copilot/skills/microsoft-foundry`.

While `microsoft-foundry` is not installed, use `apex-azure-mcp-documentation` (`command: "microsoft_docs_search"`, `learn: false`) against Microsoft Learn for authoritative Foundry documentation.
