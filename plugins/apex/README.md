# APEX — Agentic Platform Engineering eXperience for Azure

**APEX** (`apex`) is an [Agent Plugins 1.0.0](https://agent-plugins.org) package that brings a gated, evidence-backed Azure platform engineering workflow — requirements, Well-Architected architecture, Azure Policy governance, deterministic retail cost estimation, 4K architecture diagrams, Azure Verified Modules (Bicep & Terraform), deployment, as-built documentation, and RFI/RFP technical pursuits — into **VS Code**, **GitHub Copilot CLI**, and **GitHub Copilot App**.

## Quick Install

Install via the **Awesome Copilot** marketplace:

```bash
copilot plugin marketplace add github/awesome-copilot
copilot plugin install apex@awesome-copilot
```

Or install directly from the dedicated release repository (`jonathan-vella/apex-plugins`):

```bash
copilot plugin marketplace add jonathan-vella/apex-plugins
copilot plugin install apex@apex-plugins
```

Verify host readiness from any workspace:

```text
/apex-health
```

## Entrypoints

| Entrypoint | Purpose |
|---|---|
| **`APEX` agent** | Single visible orchestrator in the agent picker; delegates across 12 internal specialist agents (`user-invocable: false`) and `rubber-duck` adversarial reviews |
| **`/apex-health`** | Check Node 26, Python 3.15 + SQLite FTS5, bundled MCP tools, and optional Azure/IaC CLIs |
| **`/apex-onboard`** | Opt-in repository onboarding (40-char SHA-pinned governance baseline workflow + Entra OIDC bootstrap, Windows-safe `lefthook`, `.apex/defaults.json`) |
| **`/apex-start`** | Start a gated 7-step greenfield or brownfield Azure delivery workflow |
| **`/apex-resume`** | Resume an active project with deterministic FTS5 session recall and gate verification |
| **`/apex-waf-assess`** | Run a read-only standalone 5-pillar Azure Well-Architected & Cost Management assessment (live Azure, offline IaC, or combined) |
| **`/apex-rfi-rfp`** | Author and audit RFI/RFP/BAFO commercial & technical pursuit packages, `.xlsx` formulas, and Azure SKU deprecations |
| **`/apex-github-operations`** | Branch, commit, push, and manage PRs/review threads following target-repository conventions |
| **`/apex-adapt-archetype`** | Adapt and preview (`azd provision --preview`) the CoE Contoso University archetype in a vended spoke |

## Concrete Uplift Over Baseline Copilot & Bare MCP

APEX ships deterministic local engines and schema-enforced contracts rather than prompt-only instructions:

1. **2-Call Deterministic Azure Retail Prices Engine (`apex_cost`)** — Replaces error-prone multi-turn LLM pricing arithmetic with reproducible catalog fetching, unit-of-measure normalization, free-tier/promo filtering, and SHA-256 meter evidence (`cost-estimate-v2`).
2. **L0–L3 Azure Policy Governance Discovery (`apex_governance` + `discover.py`)** — Resolves Management Group-inherited policy assignments, definitions, initiatives, and exemptions, classifying active `Deny`, `Modify`, `DeployIfNotExists`, and `Audit` effects into `04-governance-constraints.json` and `04-policy-property-map.json` before IaC generation.
3. **Schema-Validated AVM IaC Contracts & Security Baseline (`apex_iac`)** — Validates pinned Azure Verified Modules across Bicep and Terraform, enforces H2 artifact contracts, summarizes `what-if` / `terraform plan` previews, and runs offline security-baseline scans.
4. **Zero-Pip 4K Azure Architecture Center Diagram Engine (`dlib.py` + `topology_render.py`)** — Pure Python stdlib SVG generator + headless Chromium/Edge 4K PNG renderer with embedded official Azure v23 vector icons, deterministic hierarchical layout, and strict tile/containment geometry checks.
5. **Three-Store Isolated SQLite FTS5 Session Recall (`apex_session` + `apex_recall`)** — Persists project state, gate proofs, and searchable architectural decisions across sessions without ever writing inside `${PLUGIN_ROOT}`.
6. **RFI/RFP Workbook AST & Rate Auditor (`xlsx_ast_cache.py` + `audit_pursuit_skus_and_rates.py`)** — Audits Excel formula ASTs, cached `<v>` values, OOXML sheet preservation, and curated Azure SKU deprecations for commercial bid deliverables.

### Coexistence with `microsoft/azure-skills` & `azure-cloud-development`

- **Zero MCP collisions**: Registers `apex-mcp` and `apex-azure-mcp` (never overwrites a workspace or plugin `azure-mcp` server).
- **Zero skill/agent namespace clutter**: All 36 skills are namespaced `apex-*` (only the 8 intentional `/apex-*` user workflows appear in the `/` picker; 28 background domain/engine skills auto-load on demand), and only the top-level `APEX` agent is user-invocable (`12` specialist/subagent profiles stay hidden as internal workers).

## Host Runtime Prerequisites

| Prerequisite | Version | Notes |
|---|---|---|
| **Node.js** | `>= 26.13.1` (26 LTS) | Runs bundled `apex-mcp`, `launch-azure-mcp.mjs`, `pretool-guard.mjs`, and `apex-onboard.mjs` |
| **Python** | `>= 3.15.0` with `sqlite3` FTS5 | Runs bundled `apex_recall`, `discover.py`, `dlib.py`, and pursuit auditors |
| **GitHub Copilot CLI** | `>= 1.0.115` | Agent Plugins 1.0.0 host |
| **Azure CLI / azd / Bicep / Terraform** | Optional | Required only for live Azure discovery, IaC compilation, or approved Step 6 deployments (`az >= 2.55.0`, `bicep >= 0.21.0`, `terraform >= 1.11.0`) |

## Execution & Trust Boundary

- **Frozen inside the pinned plugin commit SHA**:
  - `apex-mcp` (`server/dist/index.mjs`) — 100% offline `stdio` MCP `2026-07-28` server; makes zero network requests.
  - Bundled Python & CLI tools (`server/python/apex_recall`, `discover.py`, `dlib.py`, `server/scripts/*.mjs`) — execute locally against workspace files under strict path-containment checks; `apex-onboard.mjs` pins all scaffolded GitHub Actions by 40-character commit SHA.
  - Advisory `preToolUse` guardrail (`server/scripts/pretool-guard.mjs`) — local stdin JSON string check only; exits `0` immediately with empty output in non-APEX workspaces (no `agent-output/` directory), makes zero network calls, and never reads chat transcripts or environment secrets.
- **External components outside the plugin commit SHA**:
  - `apex-azure-mcp` (`server/dist/launch-azure-mcp.mjs`) — launches Microsoft's `@azure/mcp` pinned to exact version `3.0.0` (reusing a verified local `3.0.0` binary when installed, otherwise invoking `npx -y @azure/mcp@3.0.0` honoring `.npmrc` / `NPM_CONFIG_REGISTRY`) with `--mode namespace --read-only` across 44 allowlisted Azure namespaces.
  - Public retail pricing lookup (`apex_cost` `fetch_catalog`) — queries Microsoft's unauthenticated public Azure Retail Prices REST API (`https://prices.azure.com/api/retail/prices`) and caches meter responses locally.
  - Operator CLIs (`az`, `azd`, `bicep`, `terraform`, `gh`) — invoked only when the user explicitly requests live Azure discovery, repo onboarding, or an approved Step 6 deployment.

## Documentation & Source

- **[User Guide](https://github.com/jonathan-vella/apex-plugins/blob/main/docs/USER-GUIDE.md)** — End-to-end setup, 7-step workflow walkthrough, standalone modes, and troubleshooting
- **[Changelog](https://github.com/jonathan-vella/apex-plugins/blob/main/CHANGELOG.md)** — Release history
- **[Source Repository (`jonathan-vella/apex-vnext`)](https://github.com/jonathan-vella/apex-vnext)** — TypeScript/Python source, schemas, validators, and test suites
- **[License (MIT)](https://github.com/jonathan-vella/apex-plugins/blob/main/LICENSE)**
