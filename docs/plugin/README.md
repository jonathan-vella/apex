# APEX — Agentic Platform Engineering eXperience for Azure

Distribution marketplace (`apex-plugins`) for the **APEX** [Agent Plugins 1.0.0](https://agent-plugins.org) package (`apex@apex-plugins`).

APEX brings a complete, gated Azure platform engineering workflow — requirements, Well-Architected architecture, governance, cost estimation, diagrams, IaC (Bicep & Terraform), deployment, as-built documentation, and RFI/RFP pursuits — directly into **VS Code**, **GitHub Copilot CLI**, and **GitHub Copilot App** in any greenfield or brownfield repository.

> **New to APEX?** Start with the **[APEX User Guide](./docs/USER-GUIDE.md)** or review recent releases in **[CHANGELOG.md](./CHANGELOG.md)**.

## Quick Install

Install **once** via GitHub Copilot CLI. VS Code and GitHub Copilot App automatically discover plugins installed in `~/.copilot/installed-plugins/`:

```bash
copilot plugin marketplace add jonathan-vella/apex-plugins
copilot plugin install apex@apex-plugins
copilot plugin list
```

Then verify your environment from any workspace with:

```text
/apex-health
```

Or onboard a repository (least-privilege MG policy baseline OIDC + Git/Copilot hooks + repo defaults):

```text
/apex-onboard
```

Or start a new Azure project:

```text
/apex-start
```

## What's Included in `apex@apex-plugins`

```mermaid
flowchart LR
    U[User in VS Code / CLI / App] --> A[APEX Entry-Point Agent]
    A --> S[12 Hidden Specialist Agents<br/>Requirements · Architect · Design · Governance<br/>IaC Planner · CodeGen · Deploy · As-Built + 4 Subagents]
    A --> R[Built-in rubber-duck<br/>Adversarial Reviews]
    S --> SK[41 Portable Skills<br/>WAF · Bicep/Terraform · AI/Entra · Diagrams · RFI/RFP · /apex-*]
    S --> M1[apex-mcp<br/>8 Offline Tools + Python 3.15 Recall]
    S --> M2[apex-azure-mcp<br/>Read-Only @azure/mcp@3.0.0 · 44 Namespaces]
    U -. advisory preToolUse .-> H[pretool-guard.mjs<br/>Blocks unapproved cloud writes]
```

| Component | Summary |
|---|---|
| **Entry-point agent** | Single visible **`APEX`** agent in your agent picker — orchestrates 12 hidden specialist agents (`user-invocable: false`) and built-in `rubber-duck` reviews |
| **41 portable skills** | End-to-end Azure architecture, governance, Bicep/Terraform AVM (incl. `.tftest.hcl` & brownfield import), APIM AI Gateway, Entra Agent ID, AI Runway on AKS, Python & Mermaid diagrams, RFI/RFP pursuits, standalone WAF assessments, plus clean `/apex-*` slash workflows (`/apex-onboard`, `/apex-start`, `/apex-resume`, `/apex-waf-assess`, `/apex-health`, `/apex-rfi-rfp`, `/apex-github-operations`, `/apex-adapt-archetype`) |
| **Repo onboarding & Governance Action** | Interactive `/apex-onboard` + standalone `scripts/apex-onboard.mjs` CLI and reusable `actions/governance-baseline` composite GitHub Action (least-privilege 7-action custom RBAC + OIDC) |
| **`apex-mcp` server** | Bundled offline MCP `2026-07-28` server with 8 action-routed tools (`apex_session`, `apex_review`, `apex_requirements`, `apex_cost`, `apex_iac`, `apex_catalog`, `apex_governance`, `apex_health`) and Python 3.15 session recall |
| **`apex-azure-mcp` server** | Collision-free, read-only `@azure/mcp@3.0.0` across 44 allowlisted namespaces — safe alongside `microsoft/azure-skills` |
| **Advisory safety guardrail** | Cross-OS `preToolUse` hook (`pretool-guard.mjs`) blocks mutating `az` / `azd` / `terraform` commands in APEX workspaces outside an approved Step 6 deployment |

## Host Prerequisites

| Prerequisite | Minimum Version | Check |
|---|---|---|
| **Node.js** | 26 LTS (`>=26.13.1`) | `node --version` |
| **Python** | 3.15 (`>=3.15.0`) with `sqlite3` FTS5 | `python --version` |
| **GitHub Copilot CLI** | Current GA (`1.0.115+`) | `copilot --version` |
| **Azure CLI** *(for live Azure steps)* | `>=2.55.0` | `az version` |
| **Bicep / Terraform** *(for IaC steps)* | Bicep `>=0.21.0` / Terraform `>=1.11.0` | `bicep --version` / `terraform version` |

## Documentation

- **[User Guide](./docs/USER-GUIDE.md)** — Setup across VS Code / CLI / Copilot App, 7-step workflow walkthrough, prompt examples, standalone modes, enterprise SHA pinning, and troubleshooting.
- **[Source Repository (`jonathan-vella/apex-vnext`)](https://github.com/jonathan-vella/apex-vnext)** — Runtime source, validators, tests, operational runbook, and contribution guide.

## Enterprise Pinning

Pin `apex-plugins` to an immutable peeled commit SHA (recommended; resolve via `git ls-remote https://github.com/jonathan-vella/apex-plugins 'refs/tags/v1.4.3^{}'`) or release tag in `.github/copilot/settings.json`:

```json
{
  "extraKnownMarketplaces": {
    "apex-plugins": {
      "source": "github",
      "repo": "jonathan-vella/apex-plugins",
      "ref": "20fe6f34356f78f6ef66216d91c2bbaa92b6c6cf"
    }
  },
  "enabledPlugins": {
    "apex@apex-plugins": true
  }
}
```

## License

[MIT](./LICENSE)
