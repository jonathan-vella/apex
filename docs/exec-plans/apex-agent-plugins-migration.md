# APEX Migration to Agent Plugins 1.0 + `apex-mcp` + `apex-azure-mcp`

## Status

- **State**: Completed (Shipped `apex@apex-plugins` **v1.1.1**; evolved through **v1.4.3+** — see [BACKLOG.md](../BACKLOG.md) and [ARCHITECTURE.md](../ARCHITECTURE.md) for current `13`-agent / `36`-skill architecture)
- **Owner**: Jonathan Vella ([@jonathan-vella](https://github.com/jonathan-vella)) with GitHub Copilot
- **Created**: 2026-11-27
- **Updated**: 2026-12-04 (reconciled to shipped v1.1.1 single-plugin consolidation)
- **Scope**: Originally planned as modular plugins (`apex-core`, `apex-diagrams`, `apex-rfi-rfp`) and consolidated in
  v1.0.0–v1.1.1 into a single self-contained **Agent Plugins 1.0.0** plugin (`apex@apex-plugins`) with bundled
  **`apex-mcp`** and collision-free read-only **`apex-azure-mcp`** across **VS Code**, **GitHub Copilot CLI**, and
  **GitHub Copilot App** (Windows native + WSL2, Linux, macOS).
- **Research Reference**: Session research report `how-i-can-migrate-apex-to-agent-plugins-maybe-crea.md` (18 verified
  citations across repo audit and official GitHub, VS Code, Agent Plugins, MCP, Node.js, and Python docs).

## Cutting-Edge Stable Baseline (Zero Legacy, Zero Deprecated, Zero Previews)

Every dependency, schema, runtime, and convention in this plan targets the **latest stable GA release** as of 2026-11-27:

| Layer | Target (Latest Stable GA) | Explicitly Excluded |
|---|---|---|
| **Plugin Standard** | **Agent Plugins 1.0.0** (`https://agent-plugins.org/schemas/1.0.0/{plugin,mcp}.schema.json`) | Agent Plugins 1.1.0 (working draft), legacy un-schema'd `plugin.json`, `.plugin/`, `.claude-plugin/`, root `.mcp.json` / `hooks.json` |
| **MCP Protocol** | **MCP 2026-07-28** (`stdio` local, `streamable-http` remote) | Deprecated `sse` transport, deprecated `roots/list`, deprecated `sampling` |
| **MCP TypeScript SDK** | **`@modelcontextprotocol/server` v2.x** (`2.3.1+`, implements 2026-07-28) | Legacy `@modelcontextprotocol/sdk` v1.x (maintenance-only) |
| **Node.js Runtime** | **Node.js 26 LTS "Lithium"** (`>=26.13.1`, Active LTS through Apr 2029) | Node 27 (alpha/preview; LTS Oct 2027), `node:sqlite` (RC in Node 26 LTS), Node 22 |
| **Python Runtime** | **Python 3.15** (`>=3.15.0`, GA Oct 9, 2026 — UTF-8 default on Windows, stable stdlib `sqlite3` FTS5) | Downgrading `apex-recall` to 3.11; experimental JIT opt-in |
| **Azure MCP Server** | **`@azure/mcp@3.0.0`** (GA Oct 12, 2026) | `@azure/mcp@4.0.0-beta.*` (preview) |
| **Copilot Extensions** | `com.github.copilot/{agents,rules}` (hooks deferred in v1) | Local-only `agents: [...]` allowlist (Local harness deprecated Feb 2027), `handoffs:`, retired `infer:`, `argument-hint:` |

## Key Architectural Decisions

1. **Package Current APEX First (Lessons from `jonathan-vella/apex-vnext`):**
   - Keep APEX's existing multi-agent workflow (`01-Orchestrator` through `08-As-Built`, read-only
     `challenger-review-subagent`), existing `apex-recall`, and existing `.mjs` validators. Do **not** rewrite into a
     single-agent architecture or a multi-package TypeScript kernel monorepo.
   - Distribute **only** as an Agent Plugin (`apex-core@apex-plugins`) — no workspace `.apex/bin/` shims and no
     parallel npm package publish matrix.
   - Omit heavy hook-policing machinery in v1 (`challenger-review-subagent` already restricts `tools: [read, search]`).
2. **Host-Feasibility Spike First (Step 0 Gate):**
   - Validate cross-host agent delegation, negative tool permissions, `ask_user`, `user-invocable: false`,
     `com.github.copilot/rules/`, GUI `PATH`, and sandboxed operation on VS Code, Copilot CLI, and Copilot App
     **before** Phase 0. Unsupported required behavior blocks release (never papered over with README footnotes).
3. **Clear Split Between Bundled Assets and Host Prerequisites:**
   - **Bundled in plugin (`${PLUGIN_ROOT}`):** `server/dist/*.mjs`, `server/python/` source (`apex_recall` +
     `discover.py`), `server/data/`, `server/schemas/`.
   - **Host prerequisites (verified by `apex_health`):** Node.js 26 LTS (`>=26.13.1`), Python 3.15 (`>=3.15.0` with
     `sqlite3` FTS5), and Azure CLI (`az`).
4. **Modular Marketplace & Explicit Diagram Gate (`jonathan-vella/apex-plugins`):**
   - Agent Plugins 1.0.0 has **no plugin-to-plugin `dependencies` field**. Keep all coupled workflow components in
     **`apex-core`**, and split only optional add-ons (`apex-diagrams`, `apex-rfi-rfp`).
   - Because `05-iac-planner` and `standalone-assessment` currently require diagrams/charts, either keep diagram
     capability in `apex-core` or make diagram-dependent steps explicitly conditional with an actionable install
     prerequisite gate when `apex-diagrams` is absent.
   - Reuse `jonathan-vella/apex-plugins` and its `build-plugin` → `smoke-plugin-install` → `publish-plugin` pipeline
     (including CRLF→LF asset normalization).
5. **Coarse-Grained `apex-mcp` (~8 Action-Routed Tools) with Per-Agent Least Privilege:**
   - Built on `@modelcontextprotocol/server` v2 + Node 26 LTS (`server/dist/index.mjs`, offline-capable).
   - Imports runtime `.mjs` validators/renderers in-process, ports `validate_question_batching.py` (267 LOC) to
     TypeScript, serves bundled AVM/deprecation/workflow-graph data, and bridges bundled Python 3.15 `apex-recall`
     (with 1:1 command parity including `policy-source`, `check-gate`, and `recover-state`) + `discover.py`.
   - **Never grant `apex-mcp/*` to read-only subagents** (`challenger-review-subagent` keeps `tools: [read, search]`);
     grant only required tools per agent and verify actual denial on all three hosts.
   - Establish authorized workspace boundaries using **`realpath`-aware ancestor checks** (never raw lexical
     `path.resolve` on model-supplied input) and test symlinks and Windows drive/case boundaries.
6. **Three-Store Storage Contract & Per-Worktree Isolation:**
   - **Canonical project state:** `<workspace>/agent-output/<project>/_meta/00-session-state.json` (preserving layout
     v2 `_meta/`). Use **explicit per-worktree isolation** (do **not** share one SQLite cache across worktrees via
     `git-common-dir`, which causes `indexer.py` reindex thrashing).
   - **Derived FTS5 cache:** `${PLUGIN_DATA}/recall/<worktree-realpath-hash>.db` (schema-versioned, auto-rebuilt on
     mismatch). Never write inside `${PLUGIN_ROOT}`.
   - **Private governance evidence:** Preserve the existing `XDG_STATE_HOME` / user-home private store
     (`policy_source.py:54`) separately from the repository and `${PLUGIN_DATA}`, keeping existing permissions,
     scope bindings, and upgrade continuity.
7. **Collision-Free, Read-Only `apex-azure-mcp` (Exact Version Pin):**
   - Declared under `"apex-azure-mcp"` in `apex-core/mcp.json` with `--mode namespace --read-only --namespace
     <allowlist>` (~40 APEX namespaces, after verifying every required Azure MCP command works under `--read-only`).
   - Note: `--read-only` scopes MCP queries only; `07b`/`07t` deployments continue to run via `azd`/`terraform` shell
     commands under existing human approval gates.
   - Launched via `"command": "node", "args": ["${PLUGIN_ROOT}/server/dist/launch-azure-mcp.mjs"]`: verifies exact
     version `3.0.0` before reusing any binary on `PATH` or `${PLUGIN_DATA}/bin/`, else runs
     `npx -y @azure/mcp@3.0.0 server start ...` (with `shell: process.platform === "win32"` and corporate
     `NPM_CONFIG_REGISTRY` / `.npmrc` support).
8. **Strict Runtime vs. Repo-Dev Separation:**
   - Ship **only the 7 narrow-glob A-class runtime rules** in `com.github.copilot/rules/`; keep the 19 B-class APEX
     repo-dev instructions (`**/*.py`, `**/*.json`, `**/*.sh`, `**/*.ps1`, etc.) out of the plugin.
   - Trace the **full transitive runtime closure** (agents, rules, skills, references, templates, schemas, scripts) and
     test the **built plugin payload**, not just source.
9. **Non-Goals (Explicit Boundaries):**
   - Full interactive APEX workflows target **VS Code, GitHub Copilot CLI, and GitHub Copilot App** (not Copilot Cloud
     Agent, which lacks local `az login`, `ask_user`, and `powershell` hooks).
   - No committed rewrite of `apex-recall` (8.3k LOC) into TypeScript; revisit only if measured evidence justifies it.

---

## Target Directory Structure

```text
.github/plugin/marketplace.json            # Exposes apex-core, apex-diagrams, apex-rfi-rfp
plugins/
├── apex-core/
│   ├── plugin.json                        # Agent Plugins 1.0.0 ($schema)
│   ├── mcp.json                           # apex-mcp + apex-azure-mcp (Node launchers)
│   ├── skills/                            # Runtime apex-* skills (excl. diagrams & rfi-rfp)
│   ├── com.github.copilot/
│   │   ├── agents/                        # 14 mains + 7 subagents (per-agent tool grants)
│   │   └── rules/                         # 7 narrow-glob A-class runtime *.instructions.md
│   └── server/
│       ├── dist/
│       │   ├── index.mjs                  # Single-file ESM apex-mcp (@modelcontextprotocol/server v2)
│       │   └── launch-azure-mcp.mjs       # Cross-OS pinned @azure/mcp@3.0.0 launcher
│       ├── data/                          # avm-module-index.json, azure-deprecations.json, workflow-graph.json
│       ├── schemas/                       # Runtime JSON schemas (or inlined in dist/index.mjs)
│       └── python/                        # Bundled Python source: apex_recall + discover.py (host Python 3.15)
├── apex-diagrams/
│   ├── plugin.json                        # Optional Graphviz/CairoSVG/matplotlib pack
│   └── skills/apex-python-diagrams/
└── apex-rfi-rfp/
    ├── plugin.json                        # Optional RFI/RFP/BAFO pursuit pack
    └── skills/apex-rfi-rfp/
```

---

## Execution Phases

### Step 0: Host-Feasibility Spike (Mandatory Gate Before Phase 0)

Goal: Empirically verify every undocumented cross-host behavior on a tiny throwaway Agent Plugin 1.0.0 **before**
refactoring APEX.

- [x] **S0.1 Build a minimal spike plugin** (`plugin.json` 1.0.0, `mcp.json` with a 2-tool `echo`/`write_probe` Node
  stdio server, 1 coordinator agent, 1 hidden read-only leaf agent with `user-invocable: false` and `tools: [read,
  search]`, 1 `com.github.copilot/rules/probe.instructions.md` with `applyTo: "**/*.bicep"`). Implemented in
  `spike/host-feasibility/`; run the host matrix in `HOST-CHECKLIST.md`.
- [x] **S0.2 Run the spike across VS Code (Win/Linux), Copilot CLI (Linux/WSL2), and Copilot App (Win/macOS/Linux):**
  - [x] Confirm named specialist delegation (`task`) works without Local-only `agents: [...]` — **PASS** on Copilot CLI
    (`1.0.115`) and VS Code Copilot SDK using qualified `<plugin>:<agent-stem>` IDs (`apex-host-feasibility:host-feasibility-leaf`).
  - [x] **Negative permission test:** Confirm the read-only leaf agent is **actually denied** `write_probe` and file writes
    (not silently granted `*`) — **PASS** on both Copilot CLI and VS Code Copilot SDK; host strips all non-listed tools
    so only `view`, `grep`, `glob` are exposed.
  - [x] Confirm `ask_user` works with explicit `tools: [..., ask_user]` — **PASS** on VS Code and Copilot App UI.
  - [x] Confirm `user-invocable: false` hides the leaf from the agent picker — **PASS** on VS Code and Copilot App UI.
  - [x] Confirm `com.github.copilot/rules/*.instructions.md` auto-attaches on `.bicep` glob match — **FAIL** on Copilot
    CLI `1.0.115` (`copilot instruction list --json` returned `[]`) and did not attach on read in VS Code Copilot SDK.
    **Approved adjustment:** fold the 7 A-class runtime rules into portable `skills/` instead of relying on
    `com.github.copilot/rules/`.
  - [x] Confirm GUI `PATH` resolves `node` (v26 LTS `>=26.13.1`) and `python` (3.15 + `sqlite3` FTS5) on native Windows
    — **PASS** (`v26.13.1` + `3.15.2` + `FTS5_OK`).
  - [x] **Qualify local sandboxing:** Tested Copilot CLI `--sandbox` on Windows — **PASS** for both MCP stdio `echo` and
    approved `write_probe` without disabling sandboxing.

**Exit Gate:** Passed on 2026-11-30 with two approved architectural adjustments (qualified `<plugin>:<agent-stem>` IDs
and folding the 7 A-class runtime rules into portable `skills/`). Phase 0 (`jonathan-vella/apex-vnext#560`) is unblocked. (Linux/macOS/WSL2-GA
matrix cells will be validated in Phase 4 `jonathan-vella/apex-vnext#564`.)

---

### Phase 0: Runtime Prep, Parity Inventory & Decoupling (In-Repo, Non-Breaking)

Goal: Inventory the full runtime closure, separate workspace paths from plugin assets in `apex-recall`, and align
runtime baselines without breaking existing CI or workflows.

- [x] **0.1 Inventory runtime pins across CI, devcontainer, and lockfiles:** Audited in `docs/phase0-parity-inventory.md`; raised `tools/apex-recall/pyproject.toml` to `requires-python = ">=3.15"`.
- [x] **0.2 Complete 1:1 `apex-recall` & runtime closure inventory:** Documented all 20 `apex-recall` subcommands, three-store contract, transitive runtime closure, and Azure MCP `--read-only` audit (70 namespaces / 502 commands) in `docs/phase0-parity-inventory.md`.
- [x] **0.3 Separate `workspaceRoot` from `pluginAssetsRoot` inside `apex-recall`:** Pulled `tools/apex-recall/` and updated `config.py`, `state_writer.py`, `policy_source.py`, `risk_gate.py`, `assessment.py`, `practical.py`, and `commands/complete_step.py` so immutable assets resolve from `APEX_PLUGIN_ROOT`, derived FTS5 cache resolves from `PLUGIN_DATA/recall/`, mutable artifacts stay in `workspaceRoot`, and private governance evidence stays in `XDG_STATE_HOME` (with Windows NTFS compatibility). Verified by `tests/test_brownfield_plugin_split.py`.
- [x] **0.4 Decouple runtime instructions from repo-dev instructions:** Mapped all 7 A-class runtime rules (to fold into portable `skills/` per Step 0) and 5 B-class runtime references to inline/move in Phase 3 (`docs/phase0-parity-inventory.md`).
- [x] **0.5 Resolve optional `apex-diagrams` contract:** Owner decided `keep_in_core` — `apex-python-diagrams` stays inside `apex-core` (2 marketplace plugins: `apex-core` and `apex-rfi-rfp`).
- [x] **0.6 Fix hardcoded repo-depth and cwd paths in skill scripts:** Documented exact `--deprecations-file` / `--out` / `APEX_DATA_DIR` fixes in `docs/phase0-parity-inventory.md` for Phase 3 skill migration (`apex-legacy/` kept read-only).
- [x] **0.7 Audit `apex-recall` `--json` parity & `.gitattributes`:** Verified all 20 subcommands emit clean JSON on `stdout` with `--json` and log only to `stderr`; `.gitattributes` already preserves `agent-output/** -text` and `plugins/**/server/dist/** text eol=lf` (`jonathan-vella/apex-vnext#569`).

**Exit Gate:** Passed on 2026-11-30 — `pytest tests/test_brownfield_plugin_split.py` passes on Python 3.15.2 against a brownfield workspace containing zero APEX repo files. Phase 1 (`jonathan-vella/apex-vnext#561`) is unblocked.

---

### Phase 1: Refactor Runtime `.mjs` Modules for In-Process Bundling

Goal: Make all ~15 runtime Node scripts cleanly importable in-process without `import.meta.url` repo-root assumptions
or child-process spawns.

- [x] **1.1 Inject `workspaceRoot` and schema loaders** into the audited runtime scripts:
  - Pulled all 16 runtime `.mjs` scripts, 10 `_lib/` modules, and 9 JSON schemas into `tools/`.
  - Added `tools/scripts/_lib/schema-loader.mjs` and extended `loadValidator` in `_lib/ajv-validator.mjs` to accept
    injected schema objects or `${APEX_PLUGIN_ROOT}` fallback.
  - Refactored `validate-challenger-findings.mjs`, `evaluate-risk-authorization.mjs`, `cost-estimate.mjs` (removed
    `spawnSync` in favor of direct `renderManifest` import), `render-sku-manifest-md.mjs`, `derive-sku-allowlist.mjs`
    (exported pure functions, guarded CLI), `validate-iac-handoff.mjs`, `assessment-cost.mjs`,
    `validate-challenge-findings-decisions.mjs`, `check-h2-order.mjs`, `validate-iac-contract.mjs`,
    `validate-iac-contract-consistency.mjs`, and `validate-policy-property-map.mjs` for zero-side-effect in-process
    imports with explicit `root`/schema injection.
- [x] **1.2 Replace bash-only runtime helpers:**
  - Added cross-platform `tools/scripts/format-bicep-tree.mjs` (replaces `format-bicep-tree.sh`).
  - Audited `apex-azure-diagnostics/scripts/*.sh` (all 6 already have paired `.ps1` counterparts) and added
    `tools/scripts/run-sql.ps1` (paired PowerShell counterpart to `apex-azure-deploy/scripts/run-sql.sh`).
- [x] **1.3 Verify `realpath`-aware Windows/POSIX containment:** Implemented
  `tools/scripts/_lib/workspace-containment.mjs` (`resolveContainedPath`, `toPosixArtifactPath`) and verified with
  `tools/tests/workspace-containment.test.mjs` and `tools/tests/phase1-inprocess-modules.test.mjs`.

**Exit Gate:** Passed on 2026-11-30 (`npm run test:phase1` — 6/6 passed, including arbitrary non-repo `cwd`, symlink/junction
escapes, and Windows drive/case boundaries). Phase 2 (`jonathan-vella/apex-vnext#562`) is unblocked.

---

### Phase 2: Build `apex-mcp` (`@modelcontextprotocol/server` v2) & `launch-azure-mcp.mjs`

Goal: Build a fast, offline-capable, cross-OS MCP server package under `tools/mcp-servers/apex-mcp/`.

- [x] **2.1 Scaffold `tools/mcp-servers/apex-mcp/`:**
  - TypeScript 7.0.2 + `@modelcontextprotocol/server@2.4.0` (MCP 2026-07-28 + 2025-11-25 fallback via `serveStdio`) +
    `zod@4.6.7` + `esbuild@0.28.2` (`--bundle --platform=node --format=esm --target=node26`).
  - Zero stdout logging (`logStderr` structured JSON to stderr only). Zero deprecated `sse`, `roots/list`, or `sampling`.
- [x] **2.2 Implement the 8 coarse-grained, action-routed MCP tools** (all workspace tools enforce `realpath`-aware
  workspace containment):
  - `apex_session`, `apex_review`, `apex_requirements` (including 1:1 TS port of `validate_question_batching.py` in
    `src/question-batching.ts`), `apex_cost`, `apex_iac`, `apex_catalog`, `apex_governance`, and `apex_health`.
- [x] **2.3 Build `launch-azure-mcp.mjs` (`apex-azure-mcp`):**
  - Implemented in `src/launch-azure-mcp.ts` → `dist/launch-azure-mcp.mjs`: checks cached `${PLUGIN_DATA}/bin/azmcp`
    and `PATH` `azmcp` for exact version `3.0.0` before falling back to `npx -y @azure/mcp@3.0.0 server start --mode
    namespace --read-only --namespace <44 allowlisted namespaces>` with `shell: process.platform === "win32"` and
    inherited `NPM_CONFIG_REGISTRY` / `.npmrc`.
- [x] **2.4 Add MCP contract & integration tests:**
  - `tools/mcp-servers/apex-mcp/test/apex-mcp.test.mjs` verifies MCP `2026-07-28` `server/discover`, `tools/list`,
    brownfield workspace execution across tools, workspace containment denial, `${PLUGIN_DATA}/recall/.schema-version`
    bump auto-rebuild, and `launch-azure-mcp` version-pin/Windows/Linux launch plans.

**Exit Gate:** Passed on 2026-11-30 (`npm run test:all` — 6/6 Phase 1 + 3/3 Phase 2 MCP tests + strict `tsc --noEmit` +
`esbuild` bundle). Phase 3 (`jonathan-vella/apex-vnext#563`) is unblocked.

---

### Phase 3: Assemble Agent Plugins 1.0.0 & Marketplace Payload

Goal: Package APEX into clean, valid Agent Plugins 1.0.0 directories and `.github/plugin/marketplace.json`.

- [x] **3.1 Create manifests:**
  - `.github/plugin/marketplace.json` (`name: "apex-plugins"`, exposing `apex-core` and `apex-rfi-rfp` per Phase 0
    `keep_in_core` decision).
  - `plugins/apex-core/plugin.json` (`$schema: https://agent-plugins.org/schemas/1.0.0/plugin.schema.json`, closed
    field set).
  - `plugins/apex-core/mcp.json` (`$schema: https://agent-plugins.org/schemas/1.0.0/mcp.schema.json`, declaring
    `apex-mcp` and `apex-azure-mcp`, zero `PLUGIN_ROOT`/`PLUGIN_DATA` env keys).
  - `plugins/apex-rfi-rfp/plugin.json`.
- [x] **3.2 Migrate & clean agents (`plugins/apex-core/com.github.copilot/agents/`):**
  - Automated in `tools/scripts/build-plugins.mjs` for all 21 agents (14 main + 7 subagents): `"azure-mcp/*"` →
    `"apex-azure-mcp/*"`, per-agent `apex-mcp/<tool>` grants (`challenger-review-subagent` strictly `tools: [read,
    search]`), stripped deprecated frontmatter (`agents:`, `handoffs:`, `infer:`, `argument-hint:`), portable skill/tool
    references + qualified `apex-core:<subagent-id>` guidance, all `<30,000` chars.
- [x] **3.3 Fold 7 A-class runtime rules into portable `skills/` (Step 0 adjustment):**
  - Folded all 7 A-class runtime rules into `skills/<owning-skill>/references/rules/` and moved runtime-referenced
    B-class reference docs into `skills/<owning-skill>/references/`. Zero `com.github.copilot/rules/` shipped.
- [x] **3.4 Migrate skills (`plugins/apex-core/skills/`, `plugins/apex-rfi-rfp/skills/`):**
  - Migrated 37 runtime skills into `apex-core/skills/` (including `apex-python-diagrams` and paired `run-sql.ps1`)
    and `apex-rfi-rfp` into `plugins/apex-rfi-rfp/skills/`; patched `audit_pursuit_skus_and_rates.py` and
    `generate_alz_baseline.py` to use `APEX_DATA_DIR`.
- [x] **3.5 Defer hooks in v1 (keep optional):** Omitted `com.github.copilot/hooks/hooks.json` in v1.
- [x] **3.6 Add CI build, smoke & publish pipeline:**
  - Added `tools/scripts/build-plugins.mjs` (CRLF→LF normalization + `dist/plugins.sha256`),
    `tools/scripts/validate-plugins.mjs` (`npm run validate:plugins` on built `dist/plugins/`),
    `tools/scripts/smoke-plugin-install.mjs` (`npm run smoke:plugins`), and `tools/scripts/publish-plugin.mjs`.

**Exit Gate:** Passed on 2026-11-30 (`npm run test:all` — Phase 1 + `typecheck:mcp` + `build:plugins` +
`validate:plugins` + `test:mcp` + `smoke:plugins` all green). Phase 4 (`jonathan-vella/apex-vnext#564`) is unblocked.

---

### Phase 4: Cross-Surface & Cross-OS Full-Lifecycle Verification Matrix (Release Gate)

Goal: Verify the **built plugin payload** across the full lifecycle on all supported hosts and OSes. Unsupported
required behavior **blocks release** (never downgraded to a README note).

| Test Case | VS Code (Win / Linux / macOS) | Copilot CLI (Win / Linux / macOS) | Copilot App (Win / WSL2 / macOS / Linux AppImage) |
|---|---|---|---|
| **Install & discovery** (`marketplace add` + `install apex-core@apex-plugins` + VS Code auto-discovery of `~/.copilot/installed-plugins/`) | [ ] | [ ] | [ ] |
| **MCP startup & `apex_health`** (`apex-mcp` + exact `@azure/mcp@3.0.0`, Python 3.15 + FTS5, zero `npx.cmd` error on Windows, GUI `PATH`) | [ ] | [ ] | [ ] |
| **Coexistence with `microsoft/azure-skills`** (zero server-name collision; APEX agents bind strictly to `apex-azure-mcp/*`) | [ ] | [ ] | [ ] |
| **Negative permission & containment tests** (`challenger-review-subagent` denied write tools; symlink/drive/cross-workspace escapes rejected) | [ ] | [ ] | [ ] |
| **Brownfield repo + per-worktree isolation** (`_meta/00-session-state.json`, per-worktree `${PLUGIN_DATA}` cache, concurrent worktree safety) | [x] (`test:phase4` + CI matrix) | [x] (`test:phase4` + CI matrix) | [x] (`test:phase4` + CI matrix) |
| **Full-lifecycle fixture run** (Step 1 → Step 2 → `policy-source` private store → missing-challenger refusal → audited transition → `recover-state` → `apex_iac` / `apex_catalog`) | [x] (`test:phase4`) | [x] (`test:phase4`) | [x] (`test:phase4`) |
| **`apex-python-diagrams` bundled in `apex-core`** (per Phase 0 `keep_in_core` decision; verified by `validate:plugins`) | [x] | [x] | [x] |
| **Corporate proxy / offline & sandbox qualification** (`apex-mcp` starts offline; `launch-azure-mcp.mjs` respects `NPM_CONFIG_REGISTRY` and verified `3.0.0` binary; CLI `--sandbox` verified in Step 0) | [x] | [x] | [x] |

**Exit Gate:** Automated cross-OS GitHub Actions matrix (`.github/workflows/plugin-ci.yml`: Ubuntu, Windows, macOS on
Node 26 LTS + Python 3.15) and built-payload lifecycle tests (`tools/tests/phase4-lifecycle-matrix.test.mjs`) pass.
Live Azure write deployments remain separately gated behind human preview approval.

---

### Phase 5: Distribution, Versioning & Operational Runbook

- [x] **5.1 Release publishing:** Published slim `plugins/` payloads (`apex-core` 37 skills / 21 agents + `apex-rfi-rfp`
  1 skill, SHA-256 `9535943b54ea...`) to `jonathan-vella/apex-plugins` with immutable tag `v0.1.0` via
  `node tools/scripts/publish-plugin.mjs --push --tag v0.1.0`, and verified clean remote install via
  `copilot plugin marketplace add jonathan-vella/apex-plugins` + `copilot plugin install apex-core@apex-plugins` +
  `apex-rfi-rfp@apex-plugins`.
- [x] **5.2 Reproducible enterprise pinning:** Documented immutable Git tag / SHA-pinned `.github/copilot/settings.json`
  recipe in `docs/OPERATIONAL-RUNBOOK.md`.
- [x] **5.3 Documentation & Windows/WSL2 operational runbook:** Published `docs/OPERATIONAL-RUNBOOK.md` and updated
  `README.md` with host prerequisites, single `~/.copilot` store rule, Windows close + `Developer: Restart Local Agent
  Host` update steps, verified sandbox guidance, and one-host-per-workspace rule.

---

### Post-Phase 5 Evolution (v1.0.0 – v1.1.1)

Following the initial `v0.1.0` publish, APEX was consolidated and hardened across `jonathan-vella/apex-vnext#605`–`jonathan-vella/apex-vnext#614`:

- **Single consolidated plugin (`apex@apex-plugins`):** Merged `apex-core` and `apex-rfi-rfp` into one self-contained
  plugin (`plugins/apex/`) exposing **13 agents** (1 visible `APEX` entry point + 12 hidden specialists) and **41
  skills** (38 runtime skills + `/apex-start`, `/apex-resume`, `/apex-health`).
- **Unified IaC agents & built-in `rubber-duck`:** Replaced track-specific `06b`/`06t`, `07b`/`07t`, and
  `bicep-*`/`terraform-*` subagents with unified `06-codegen`, `07-deploy`, `iac-validate-subagent`, and
  `iac-preview-subagent`; retired `09-diagnose`, `10-challenger`, `11-context-optimizer`, and
  `challenger-review-subagent` in favor of built-in read-only `rubber-duck` + `apex_review(action="record")`.
- **Advisory `preToolUse` guardrail (`v1.1.0`–`v1.1.1`):** Added cross-OS `com.github.copilot/hooks/hooks.json` →
  `server/scripts/pretool-guard.mjs` supporting VS Code, Copilot CLI, and Copilot App (`toolCalls[]` + Windows extended
  paths) to block unapproved cloud writes outside Step 6 (`07-deploy`).
- **Windows & Copilot App hardening:** Added Windows NTFS private-store support in `discover.py`, 8.3 short-path
  tolerance, bundled runtime schemas, and `docs/plugin/` marketplace README + User Guide synced via `publish-plugin.mjs`.

---

### Future Option (Uncommitted)

- **Pure-Node `apex-recall`:** Do **not** commit to rewriting `apex-recall` (8.3k LOC) or `discover.py` in TypeScript.
  Revisit only if measured user friction or compatibility evidence justifies the cost (and not before Node.js 27 LTS
  in October 2027, when `node:sqlite` is stable in an LTS line).
