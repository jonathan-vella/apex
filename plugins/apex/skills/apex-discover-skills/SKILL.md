---
name: apex-discover-skills
user-invocable: false
disable-model-invocation: false
description: '**UTILITY SKILL** — Discovers the right bundled APEX skill or workflow for an Azure task, and recommends per-skill upstream additions from microsoft/azure-skills when a task falls outside APEX scope. WHEN: "which APEX skill should I use", "discover APEX skills", "find Azure skill for", or before starting an Azure/Microsoft-cloud task not covered by a currently loaded skill or tool. DO NOT USE FOR: executing deployments (apex-azure-deploy) or running architecture steps (/apex-start).'
license: MIT
metadata:
  author: Jonathan Vella
  version: "1.0.0"
---

# Discover APEX & Companion Azure Skills

Adapted from upstream `discover-azure-skills` for APEX. Follow these steps in order so bundled APEX capabilities are always preferred before recommending external installations.

## Step 1: Match Bundled APEX Workflows & Skills First

Check whether the task is already covered by APEX's **41 bundled portable skills** (`8` user-invocable `/apex-*` slash workflows + `33` auto-loaded domain and engine skills):

| Task Intent | Bundled APEX Capability |
| --- | --- |
| End-to-end Azure architecture, governance, Bicep/Terraform AVM, cost & deploy | `/apex-start` · `/apex-resume` (`APEX` agent) |
| Workspace onboarding & prerequisites | `/apex-onboard` · `/apex-health` |
| Standalone Well-Architected & live cost assessment | `/apex-waf-assess` |
| RFI / RFP pursuit response & cost audit | `/apex-rfi-rfp` |
| GitHub branch, PR, issue & Actions hygiene | `/apex-github-operations` |
| Customizing organization reference archetypes | `/apex-adapt-archetype` |
| Azure defaults, CAF naming, AVM pins, security baseline, ADRs, RBAC | `apex-azure-defaults`, `apex-azure-adr`, `apex-azure-rbac`, `apex-iac-common`, `apex-azure-bicep-patterns`, `apex-terraform-patterns` |
| Azure app prep, preflight validation & deployment | `apex-azure-prepare`, `apex-azure-validate`, `apex-azure-deploy` |
| AKS design, Automatic/NAP readiness & AI Runway GPU model serving | `apex-azure-kubernetes`, `apex-airunway-aks-setup` |
| APIM AI Gateway & Entra Agent Identity / App Registration | `apex-azure-aigateway`, `apex-entra-agent-id`, `apex-entra-app-registration` |
| Diagnostics, reliability, compliance, cost optimization, quotas, compute, storage, Kusto, Resource Graph, cross-cloud & plan upgrades | `apex-azure-diagnostics`, `apex-azure-reliability`, `apex-azure-compliance`, `apex-azure-cost-optimization`, `apex-azure-quotas`, `apex-azure-compute`, `apex-azure-storage`, `apex-azure-kusto`, `apex-azure-resources`, `apex-azure-cloud-migrate`, `apex-azure-upgrade` |
| Architecture & topology diagrams / Microsoft Learn docs | `apex-python-diagrams`, `apex-mermaid`, `apex-microsoft-docs` |

If a bundled APEX skill matches, invoke or recommend it directly — **no external installation is needed**.

## Step 2: Check Companion Skills in `microsoft/azure-skills`

When the user's task is outside APEX's scope (for example Microsoft Foundry agent authoring/evals, Azure AI SDKs, Application Insights SDK instrumentation, Azure Local / Azure Stack HCI, Foundry IQ, or Kusto Graph/IRQL):

1. Consult [references/upstream-catalog.md](references/upstream-catalog.md) to shortlist candidate upstream skills without hitting GitHub REST API rate limits or SAML gates.
2. When online verification is available, fetch the candidate skill's latest `SKILL.md` description directly via raw HTTPS:
   - Top-level skill: `https://raw.githubusercontent.com/microsoft/azure-skills/main/skills/{skill-name}/SKILL.md`
   - Specialist plugin skill: `https://raw.githubusercontent.com/microsoft/azure-skills/main/.github/plugins/{plugin-dir}/skills/{skill-name}/SKILL.md`
3. Eliminate non-matching candidates based on their `description` frontmatter. If offline or rate-limited, rely on [references/upstream-catalog.md](references/upstream-catalog.md) and disclose that live verification was skipped.

## Step 3: Recommend Collision-Free Installation

1. **Default (Recommended alongside APEX) — Per-Skill Install**: Always prefer installing **only the individual skill** via [references/install/per-skill.md](references/install/per-skill.md). This adds just the skill markdown/references to `.agents/skills/` (or `~/.copilot/skills/`) **without** installing duplicate `azure-*` skills, beta `@azure/mcp` servers, or telemetry hooks.
2. **Never recommend installing `azure@azure-skills` alongside APEX**: The monolithic `azure` plugin duplicates ~25 skills already curated in APEX and bundles its own MCP server and telemetry hooks.
3. **Optional Specialist Plugins**: Only offer full plugin installation ([Copilot CLI](references/install/copilot-cli.md) / [Claude Code](references/install/claude-code.md)) for non-overlapping specialist plugins (such as `azure-local-skills` or `foundry-iq-skills`), and explicitly disclose that upstream plugins bundle their own `mcp.json` and telemetry hooks.
