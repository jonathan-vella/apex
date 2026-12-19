# APEX — Agentic Platform Engineering eXperience for Azure

Distribution marketplace (`apex-plugins`) for the **APEX** [Agent Plugins 1.1.0](https://agent-plugins.org) package (`apex@apex-plugins`).

APEX brings a complete, gated Azure platform engineering workflow — requirements, Well-Architected architecture, governance, cost estimation, diagrams, IaC (Bicep & Terraform), deployment, as-built documentation, and RFI/RFP pursuits — directly into **VS Code**, **GitHub Copilot CLI**, and **GitHub Copilot App** in any greenfield or brownfield repository.

> **New to APEX?** Start with the **[APEX User Guide](./docs/USER-GUIDE.md)** or review recent releases in **[CHANGELOG.md](./CHANGELOG.md)**.

## Quick Install

Install mandatory official prerequisites (`microsoft-docs` + `azure`) and the 4 focused APEX plugins via GitHub Copilot CLI (VS Code and GitHub Copilot App automatically discover `~/.copilot/installed-plugins/`):

```bash
copilot plugin install microsoft-docs@awesome-copilot
copilot plugin install azure@awesome-copilot
copilot plugin marketplace add jonathan-vella/apex-plugins
copilot plugin install apex@apex-plugins
copilot plugin install apex-diagrams@apex-plugins
copilot plugin install apex-rfi-rfp@apex-plugins
copilot plugin install apex-ops@apex-plugins
copilot plugin list
```

Then verify your environment from any workspace with:

```text
/apex-health
```

## Update

Update every plugin installed in the Copilot CLI store:

```bash
copilot plugin update --all
copilot plugin list
```

This global command is not APEX-only. In a complete APEX install, it updates all four APEX packages (`apex`, `apex-diagrams`, `apex-rfi-rfp`, `apex-ops`) and both mandatory `awesome-copilot` prerequisites (`microsoft-docs`, `azure`); use `copilot plugin list` to verify the installed packages afterward.

Or onboard a repository (least-privilege MG policy baseline OIDC + Git/Copilot hooks + repo defaults):

```text
/apex-onboard
```

Or start a new Azure project:

```text
/apex-start
```

## What's Included in `apex-plugins`

```mermaid
flowchart LR
    U[User in VS Code / CLI / App] --> A[APEX Entry-Point Agent]
    A --> S[12 Hidden Specialist Agents<br/>Requirements · Architect · Design · Governance<br/>IaC Planner · CodeGen · Deploy · As-Built + 4 Subagents]
    A --> R[Built-in rubber-duck<br/>Adversarial Reviews]
    S --> SK[4 Modular Plugins · 18 Original Skills<br/>apex · apex-diagrams · apex-rfi-rfp · apex-ops]
    S --> M1[apex-mcp<br/>8 Offline Tools + Python 3.15 Recall]
    S --> M2[Official Prerequisites<br/>microsoft-docs + azure]
    U -. portable PreToolUse .-> H[pretool-guard.mjs<br/>Blocks unapproved cloud writes]
```

| Package / Component | Summary |
|---|---|
| **`apex` (`plugins/apex`)** | Core `APEX` orchestrator + 12 internal specialist agents, offline `apex-mcp` server, `pretool-guard.mjs` hook, and **14** original skills (`/apex-health`, `/apex-onboard`, `/apex-start`, `/apex-resume`, `/apex-waf-assess`, plus governance, defaults, artifacts, Bicep/Terraform AVM, Mermaid fallback, and workflow engine) |
| **`apex-diagrams` (`plugins/apex-diagrams`)** | Zero-pip 4K Azure Architecture Center SVG/PNG diagram renderer (`dlib.py` + `topology_render.py`) with 706 official Azure v23 vector icons |
| **`apex-rfi-rfp` (`plugins/apex-rfi-rfp`)** | `/apex-rfi-rfp` commercial & technical pursuit engine (`xlsx_ast_cache.py`, `audit_pursuit_skus_and_rates.py`, OOXML `--compare-template`) |
| **`apex-ops` (`plugins/apex-ops`)** | Companion `/apex-github-operations` and `/apex-adapt-archetype` operational workflows |
| **Mandatory Prerequisites** | Official `microsoft-docs@awesome-copilot` (`microsoft-learn` MCP) and `azure@awesome-copilot` (`azure` MCP + 28 upstream Azure service skills) |
| **Repo onboarding & Governance Action** | Interactive `/apex-onboard` + standalone `scripts/apex-onboard.mjs` CLI and reusable `actions/governance-baseline` composite GitHub Action (least-privilege 7-action custom RBAC + OIDC) |
| **Advisory safety guardrail** | Portable Agent Plugins 1.1 `PreToolUse` hook (`pretool-guard.mjs`) blocks mutating `az` / `azd` / `terraform` commands in APEX workspaces outside an approved Step 6 deployment |

## Host Prerequisites

| Prerequisite | Minimum Version | Check |
|---|---|---|
| **Node.js** | 26 LTS (`>=26.13.1`) | `node --version` |
| **Python** | 3.15 (`>=3.15.0`) with `sqlite3` FTS5 | `python --version` |
| **GitHub Copilot CLI** | `v1.0.128-2+` Agent Plugins 1.1 feature build, or a later 1.1-capable stable | `copilot --version` (does not expose build revision) |
| **Azure CLI** *(for live Azure steps)* | `>=2.55.0` | `az version` |
| **Bicep / Terraform** *(for IaC steps)* | Bicep `>=0.21.0` / Terraform `>=1.11.0` | `bicep --version` / `terraform version` |

## Documentation

- **[User Guide](./docs/USER-GUIDE.md)** — Setup across VS Code / CLI / Copilot App, 7-step workflow walkthrough, prompt examples, standalone modes, enterprise SHA pinning, and troubleshooting.
- **[Source Repository (`jonathan-vella/apex`)](https://github.com/jonathan-vella/apex)** — Runtime source, validators, tests, operational runbook, and contribution guide.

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
