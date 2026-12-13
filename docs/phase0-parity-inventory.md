# Phase 0 Parity Inventory & Decoupling Spec (`#560`)

> **Historical Phase 0 Snapshot (2026-11-30):** This document records the pre-migration parity audit from `apex-legacy/` before Phase 1–3 implementation (when `apex-core` and `apex-rfi-rfp` were initially planned as two plugins with numbered agent names). For the current consolidated architecture (`1` `apex` plugin, `13` unnumbered agents, `36` portable skills), see [ARCHITECTURE.md](./ARCHITECTURE.md) and [PRD.md](./PRD.md).

Authoritative inventory derived from `apex-legacy/` on 2026-11-30 before Phase 1–3 implementation.

## 0.1 Runtime Pins Audit (Target: Node 26 LTS `>=26.13.1`, Python 3.15 `>=3.15.0`)

| Source file (`apex-legacy/`) | Current pin | Target GA baseline |
|---|---|---|
| `tools/apex-recall/pyproject.toml` | `requires-python = ">=3.14"` | `>=3.15` (updated in `tools/apex-recall/pyproject.toml`) |
| `tools/registry/tool-version-pins.json` | `node.min = "22.0.0"` | `26.13.1` |
| `.github/workflows/consumer-template-checks.yml:17` | `node-version: "24"` | `"26"` (`>=26.13.1`) |
| `.github/workflows/weekly-upstream-sync.yml:246` | `node-version: "24"` | `"26"` (`>=26.13.1`) |
| `.devcontainer/devcontainer.json:21` | Python `3.15.0` | `>=3.15.0` (aligned) |

## 0.2 `apex-recall` 1:1 Command Parity & `--json` Audit (20 Subcommands)

All 20 subcommands in `tools/apex-recall/src/apex_recall/__main__.py` emit clean JSON to `stdout` when `--json` is passed and write diagnostics/warnings only to `stderr`:

| Category | Subcommand | Key flags / contract |
|---|---|---|
| Read / Query | `files` | `--json`, `--limit`, `--days` |
| Read / Query | `sessions` | `--json`, `--limit`, `--days` |
| Read / Query | `search` | `<term>`, `--json`, `--days`, `--project` |
| Read / Query | `show` | `<project>`, `--json` |
| Read / Query | `handoff` | `[project]`, `--json` |
| Read / Query | `decisions` | `--json`, `--project` |
| Read / Query | `reindex` | `--json` (writes derived FTS5 DB to `${PLUGIN_DATA}/recall/<worktree-hash>.db`) |
| Read / Query | `health` | `--json` |
| Lifecycle | `init` | `<project>`, `--json`, `--force`, `--layout {1,2}` |
| Lifecycle | `start-step` | `<project> <step>`, `--json`, `--force`, `--allow-out-of-order`, risk flags |
| Lifecycle | `checkpoint` | `<project> <step> <sub_step>`, `--json`, `--artifact`, `--sync-assessment`, `--policy-feasibility`, `--telemetry-*` |
| Lifecycle | `complete-step` | `<project> <step>`, `--json`, `--allow-missing-challenger`, `--challenger-skip-reason`, `--allow-out-of-order`, `--plan-review*`, `--governance-review*`, risk flags (exit 2 on gate refusal) |
| Lifecycle | `transition` | `<project> --from-step --to-step`, `--decision`, `--complete`, `--allow-missing-challenger`, `--challenger-skip-reason`, `--allow-out-of-order`, `--plan-review*`, `--governance-review*`, risk flags, `--json` |
| Decisions / Governance | `decide` | `<project>`, `--key/--value`, `--decision/--rationale/--step`, `--input-record`, `--phase-scope`, `--adopt-workflow practical-v1`, `--dry-run`, `--review-extension`, `--json` |
| Decisions / Governance | `policy-source` | `<project>`, `--assumed-corp`, `--tenant`, `--subscription`, `--authorize-policy-read`, `--owner`, `--request-id`, `--environment`, `--show-private-scope`, `--verify-tenant`, `--json` (private store in `XDG_STATE_HOME/apex/policy/<workspace-digest>`) |
| Reviews / Findings | `finding` | `<project>`, `--add`, `--add-many`, `--remove`, `--json` |
| Reviews / Findings | `review-audit` | `<project> <step>`, `--reconcile-events`, `--complexity`, `--passes-*`, `--model`, `--skip*`, `--attempt-*`, `--input-digest`, `--retry-of`, `--review-request`, `--closure-of`, `--review-result`, `--json` |
| Gates / Recovery | `check-gate` | `<project> --action {plan-complete,codegen,code-complete,deploy,deployment-complete,teardown-complete}`, `--authorization-only`, risk flags, `--json` |
| Gates / Recovery | `recover-state` | `<project> --reason <text>`, `--json` (restores corrupt/missing primary state from backup; refuses healthy rollback) |
| Assessment | `assessment` | `<project> --action {start,advance,accept,adopt,revise}`, `--request`, `--phase`, `--dry-run`, `--json` |

### Three-Store Contract (Implemented in `tools/apex-recall/`)

1. **Mutable canonical state:** `<workspace>/agent-output/<project>/_meta/00-session-state.json` (`APEX_ROOT` / cwd).
2. **Immutable plugin assets:** `${APEX_PLUGIN_ROOT}` (`tools/scripts/*.mjs`, `tools/schemas/*.json`, `tools/registry/register-tool-compatibility.json`, `.github/skills/apex-workflow-engine/templates/workflow-graph.json`, `.github/data/alz-corp-policy-baseline.json.gz`), falling back to `workspaceRoot`.
3. **Derived FTS5 cache:** `${PLUGIN_DATA}/recall/<sha256(workspace)[:16]>.db` (never written into `${APEX_PLUGIN_ROOT}`).
4. **Private governance store:** `${XDG_STATE_HOME:-~/.local/state}/apex/policy/<workspace-digest>/` (outside both workspace and `${PLUGIN_DATA}`).

### Azure MCP `--read-only` Audit

- `apex-legacy/tools/registry/azure-mcp-tools.json` pins `@azure/mcp@3.0.0` in `--mode namespace` across 70 namespaces (502 commands, 191 mutating).
- All APEX discovery, pricing (`pricing`), policy (`policy`), quota (`quota`), schema (`bicepschema`, `azureterraform`), documentation (`documentation`, `wellarchitectedframework`, `get_azure_bestpractices`), and inventory (`subscription_list`, `group_list`, `group_resource_list`, `advisor`, `monitor`, etc.) queries are read-only and compatible with `--mode namespace --read-only --namespace <allowlist>`.
- Deployments (`07b-bicep-deploy`, `07t-terraform-deploy`) continue executing via `azd`/`terraform` shell commands under explicit human approval gates.

## 0.4 A/B Rule Decoupling & Step 0 `skills/` Folding Map

Per Step 0 (`#559`), `com.github.copilot/rules/` does not load on Copilot CLI `1.0.115` and did not attach on read in VS Code SDK. In Phase 3, fold the **7 A-class runtime rules** into their owning portable `skills/` instead of `com.github.copilot/rules/`:

| A-class runtime rule (`apex-legacy/.github/instructions/`) | Target portable skill (`plugins/apex-core/skills/`) |
|---|---|
| `azure-artifacts.instructions.md` | `apex-azure-artifacts` |
| `sku-manifest.instructions.md` | `apex-azure-artifacts` |
| `governance-discovery.instructions.md` | `apex-azure-governance-discovery` |
| `iac-plan-best-practices.instructions.md` | `apex-iac-common` |
| `azure-yaml.instructions.md` | `apex-azure-bicep-patterns` / `apex-iac-common` |
| `iac-bicep-best-practices.instructions.md` | `apex-azure-bicep-patterns` |
| `iac-terraform-best-practices.instructions.md` | `apex-terraform-patterns` |

**B-class runtime references to decouple in Phase 3** (never link to repo-dev instructions):
- `instructions/references/iac-security-baseline.md` → move into `apex-azure-defaults/references/`
- `instructions/references/iac-policy-compliance.md` → move into `apex-iac-common/references/`
- `instructions/references/iac-cost-monitoring.md` → move into `apex-azure-defaults/references/`
- `agent-operating-frame.instructions.md` & `lesson-collection.instructions.md` → inline minimal runtime rules into `apex-workflow-engine/references/`
- `agent-authoring.instructions.md#no-direct-markdownlint-on-agent-output-rule` → inline one-line rule into `apex-azure-artifacts/SKILL.md`

## 0.5 `apex-diagrams` Boundary Decision

- **Decision (2026-11-30):** **Keep `apex-python-diagrams` inside `apex-core`** (`keep_in_core`).
- Marketplace ships **2 plugins**: `apex-core` (including `apex-python-diagrams`) and `apex-rfi-rfp` (optional bid/pursuit pack). No conditional install gate is required in `05-iac-planner` or `standalone-assessment`.

## 0.6 Skill Script Path Fixes (Applied When Pulling Skills in Phase 3)

1. `apex-rfi-rfp/scripts/audit_pursuit_skus_and_rates.py:54`: replace `Path(__file__).resolve().parents[4] / ".github" / "data" / "azure-deprecations.json"` with explicit `--deprecations-file` / `APEX_DATA_DIR` fallback.
2. `apex-azure-governance-discovery/scripts/generate_alz_baseline.py:36`: replace cwd-relative `DEFAULT_OUT = Path(".github/data/alz-corp-policy-baseline.json.gz")` with explicit `--out` / `APEX_DATA_DIR` parameter.
