# APEX — Agentic Platform Engineering eXperience for Azure

**APEX** (`apex`) is a focused [Agent Plugins 1.1.0](https://agent-plugins.org) package that brings gated, evidence-backed Azure platform engineering — requirements, Well-Architected architecture, Azure Policy governance, deterministic retail cost estimation, standalone 5-pillar WAF assessment, and Azure Verified Modules (Bicep & Terraform) contract validation — into **VS Code**, **GitHub Copilot CLI**, and **GitHub Copilot App**.

Designed to complement the official **`microsoft-docs`** and **`azure`** plugins on Awesome Copilot with **zero duplicated upstream skills** and **zero background `npx` MCP launchers** (only the SHA-frozen offline `apex-mcp` server runs).

## Quick Install

Install the mandatory official prerequisites (`microsoft-docs` and `azure`) plus `apex`:

```bash
copilot plugin install microsoft-docs@awesome-copilot
copilot plugin install azure@awesome-copilot
copilot plugin install apex@awesome-copilot
```

Or install `apex` alongside its optional companion plugins (`apex-diagrams`, `apex-rfi-rfp`, `apex-ops`) from `jonathan-vella/apex-plugins`:

```bash
copilot plugin install microsoft-docs@awesome-copilot
copilot plugin install azure@awesome-copilot
copilot plugin marketplace add jonathan-vella/apex-plugins
copilot plugin install apex@apex-plugins
copilot plugin install apex-diagrams@apex-plugins
copilot plugin install apex-rfi-rfp@apex-plugins
copilot plugin install apex-ops@apex-plugins
```

Verify host readiness and active prerequisite capabilities from any workspace:

```text
/apex-health
```

## Update

```bash
copilot plugin update --all
copilot plugin list
```

`--all` updates every plugin installed in the current Copilot CLI store; it is not an APEX-only filter. A complete APEX installation therefore updates all four APEX packages (`apex`, `apex-diagrams`, `apex-rfi-rfp`, `apex-ops`) and both mandatory `awesome-copilot` prerequisites (`microsoft-docs`, `azure`). Verify the result with `copilot plugin list`.

## Entrypoints (`apex`)

| Entrypoint | Purpose |
|---|---|
| **`APEX` agent** | Single visible orchestrator in the agent picker; delegates across 12 internal specialist agents (`user-invocable: false`) and `rubber-duck` adversarial reviews |
| **`/apex-health`** | Check Node 26, Python 3.15 + SQLite FTS5, offline `apex-mcp`, mandatory `microsoft-docs` + `azure` active capabilities, and optional companion plugins |
| **`/apex-onboard`** | Opt-in repository onboarding (40-char SHA-pinned governance baseline workflow + Entra OIDC bootstrap, Windows-safe `lefthook`, `.apex/defaults.json`) |
| **`/apex-start`** | Start a gated 7-step greenfield or brownfield Azure delivery workflow |
| **`/apex-resume`** | Resume an active project with deterministic FTS5 session recall and gate verification |
| **`/apex-waf-assess`** | Run a read-only standalone 5-pillar Azure Well-Architected & Cost Management assessment (live Azure, offline IaC, or combined) |

*(Optional companions in `jonathan-vella/apex-plugins`: **`apex-diagrams`** adds 4K `dlib.py` SVG/PNG rendering with 706 Azure v23 icons while core `apex` falls back cleanly to Mermaid; **`apex-rfi-rfp`** adds `/apex-rfi-rfp`; **`apex-ops`** adds `/apex-github-operations` and `/apex-adapt-archetype`.)*

## Concrete Uplift Over Baseline Copilot & Bare MCP

APEX ships deterministic local engines and schema-enforced contracts rather than prompt-only instructions:

1. **2-Call Deterministic Azure Retail Prices Engine (`apex_cost`)** — Replaces error-prone multi-turn LLM pricing arithmetic with reproducible catalog fetching, unit-of-measure normalization, free-tier/promo filtering, and SHA-256 meter evidence (`cost-estimate-v2`).
2. **L0–L3 Azure Policy Governance Discovery (`apex_governance` + `discover.py`)** — Resolves Management Group-inherited policy assignments, definitions, initiatives, and exemptions, classifying active `Deny`, `Modify`, `DeployIfNotExists`, and `Audit` effects into `04-governance-constraints.json` and `04-policy-property-map.json` before IaC generation.
3. **Schema-Validated AVM IaC Contracts & Security Baseline (`apex_iac`)** — Validates pinned Azure Verified Modules across Bicep and Terraform, enforces H2 artifact contracts, summarizes `what-if` / `terraform plan` previews, and runs offline security-baseline scans.
4. **Standalone 5-Pillar WAF & Action Register Engine (`assessment-waf-scores.mjs` + `assessment-action-register.mjs`)** — Computes deterministic 5-pillar WAF scores, stdlib `diagram_io.py` WAF/cost charts, and SHA-256-verified Excel/Markdown Action Registers.
5. **Three-Store Isolated SQLite FTS5 Session Recall (`apex_session` + `apex_recall`)** — Persists project state, gate proofs, and searchable architectural decisions across sessions without ever writing inside `${PLUGIN_ROOT}`.

### Clean Composition with Official `azure` & `microsoft-docs` Plugins

- **Zero skill duplication**: Ships **14** 100%-original `apex-*` skills (`5` `/apex-*` slash workflows + `9` background engine/contract skills) and relies directly on official `microsoft-docs@awesome-copilot` (`microsoft-learn` MCP) and `azure@awesome-copilot` (`azure` MCP + official Azure service skills).
- **Zero background `npx` MCP startup**: `mcp.json` registers **only** offline `apex-mcp` (`node ${PLUGIN_ROOT}/server/dist/index.mjs`).

## Host Runtime Prerequisites

| Prerequisite | Version | Notes |
|---|---|---|
| **Node.js** | `>= 26.13.1` (26 LTS) | Runs bundled `apex-mcp`, `pretool-guard.mjs`, and `apex-onboard.mjs` |
| **Python** | `>= 3.15.0` with `sqlite3` FTS5 | Runs bundled `apex_recall`, `discover.py`, and WAF/chart scripts |
| **GitHub Copilot CLI** | `v1.0.128-2+` feature build or later 1.1-capable stable | Agent Plugins 1.1.0 host with portable hooks |
| **Mandatory Plugins** | `microsoft-docs@awesome-copilot`, `azure@awesome-copilot` | Official Microsoft Learn & Azure MCP + service skills |
| **Azure CLI / azd / Bicep / Terraform** | Optional | Required only for live Azure discovery, IaC compilation, or approved Step 6 deployments (`az >= 2.55.0`, `bicep >= 0.21.0`, `terraform >= 1.11.0`) |

## Execution & Trust Boundary

- **Frozen inside the pinned plugin commit SHA**:
  - `apex-mcp` (`server/dist/index.mjs` + unminified ESM `server/chunks/*.mjs`) — 100% offline `stdio` MCP `2026-07-28` server; makes zero network requests except when `apex_cost(action="fetch_catalog")` is explicitly called.
  - Bundled Python & CLI tools (`server/python/apex_recall`, `discover.py`, `diagram_io.py`, `server/scripts/*.mjs`) — execute locally against workspace files under strict path-containment and `register-tool-closure.json` SHA-256 checks; `apex-onboard.mjs` pins all scaffolded GitHub Actions by 40-character commit SHA.
  - Advisory portable `PreToolUse` guardrail (`server/scripts/pretool-guard.mjs`) — local Agent Plugins 1.1 stdin JSON check only; exits `0` immediately with empty output in non-APEX workspaces, makes zero network calls, and never reads chat transcripts or environment secrets.
- **External components outside the plugin commit SHA**:
  - Official prerequisite plugins (`microsoft-docs@awesome-copilot` and `azure@awesome-copilot`) — installed and managed separately by the operator via Copilot CLI.
  - Public retail pricing lookup (`apex_cost` `fetch_catalog`) — queries Microsoft's unauthenticated public Azure Retail Prices REST API (`https://prices.azure.com/api/retail/prices`) and caches meter responses locally.
  - Operator CLIs (`az`, `azd`, `bicep`, `terraform`, `gh`) — invoked only when the user explicitly requests live Azure discovery, repo onboarding, or an approved Step 6 deployment.

## Documentation & Source

- **[User Guide](https://github.com/jonathan-vella/apex-plugins/blob/main/docs/USER-GUIDE.md)** — End-to-end setup, 7-step workflow walkthrough, standalone modes, and troubleshooting
- **[Changelog](https://github.com/jonathan-vella/apex-plugins/blob/main/CHANGELOG.md)** — Release history
- **[Source Repository (`jonathan-vella/apex`)](https://github.com/jonathan-vella/apex)** — TypeScript/Python source, schemas, validators, and test suites
- **[License (MIT)](https://github.com/jonathan-vella/apex-plugins/blob/main/LICENSE)**
