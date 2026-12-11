# APEX — Architecture & Contributor Guide

Technical reference for maintaining, extending, testing, and releasing `apex@apex-plugins` from `jonathan-vella/apex`.

## 1. System Architecture

`jonathan-vella/apex` packages APEX into a deterministic **Agent Plugins 1.0.0** payload (`dist/plugins/`) with zero runtime `node_modules` dependencies in target workspaces.

```mermaid
flowchart TB
    subgraph Authoring["jonathan-vella/apex (Authoring Repo)"]
        M["Plugin Source<br/>plugins/apex/{agents,skills,hooks,data,README.md} · .github/plugin/marketplace.json"]
        T["Runtime Tooling & Action<br/>tools/mcp-servers/apex-mcp · tools/scripts · tools/schemas · actions/governance-baseline"]
        P["Bundled Python<br/>tools/apex-recall"]
        D["Marketplace Docs & Setup<br/>docs/plugin/{README,USER-GUIDE}.md · docs/plugin/scripts · CHANGELOG.md · LICENSE"]
    end

    Authoring -->|"node tools/scripts/build-plugins.mjs"| Built

    subgraph Built["dist/plugins/ (Deterministic LF Payload + SHA-256)"]
        BP["plugins/apex/ (Self-Contained Installed Subtree)<br/>13 agents · 41 skills · hooks.json · README.md · LICENSE<br/>server/dist/{index,launch-azure-mcp}.mjs<br/>server/{scripts,data,schemas,docs,python}"]
        BD["Marketplace Root<br/>.github/plugin/marketplace.json · actions/governance-baseline/<br/>README.md · CHANGELOG.md · LICENSE · docs/USER-GUIDE.md · scripts/"]
    end

    Built -->|"validate:plugins (@microsoft/vally) + test:mcp + test:phase4 + smoke:plugins"| Pub["publish-plugin.mjs --push<br/>→ jonathan-vella/apex-plugins"]
```

## 2. Bundled MCP Servers

### `apex-mcp` (`tools/mcp-servers/apex-mcp/src/index.ts` → `server/dist/index.mjs`)

- **Protocol & SDK:** MCP `2026-07-28` (with `2025-11-25` fallback via `serveStdio`), `@modelcontextprotocol/server@2.4.0`, `zod@4.6.7`, bundled via `esbuild` targeting `node26` ESM.
- **Offline & Stdout-Clean:** Zero network calls; structured JSON logs go strictly to `stderr`.
- **Workspace Containment:** All workspace-scoped tools enforce `realpath`-aware containment (`tools/scripts/_lib/workspace-containment.mjs`) to reject symlink/junction and Windows drive/case escapes.
- **8 Coarse-Grained Action-Routed Tools:**

| Tool | Responsibility |
|---|---|
| `apex_session` | Bridges bundled Python 3.15 `apex-recall` (`init`, `show`, `handoff`, `checkpoint`, `start_step`, `complete_step`, `transition`, `decide`, `finding`, `review_audit`, `policy_source`, `check_gate`, `recover_state`, `search`, `assessment`, etc.) |
| `apex_review` | Computes review cache metadata, preflights requests, records `rubber-duck` findings from Copilot `events.jsonl`, and validates findings/decision sidecars |
| `apex_requirements` | Validates `ask_user` question forms (TS port of `validate_question_batching.py` in `src/question-batching.ts`), loads `.apex/defaults.json` (`repo_defaults`), and validates requirements discovery payloads |
| `apex_cost` | Runs the deterministic 2-call Retail API pricing engine (`fetch_catalog` + `build_and_publish` with 24h `~/.apex/pricing-cache`), preflights requests, supports `@azure/mcp` fallback captures, validates estimates, renders `sku-manifest.md`, and derives SKU allowlists |
| `apex_iac` | Runs in-process IaC validators (`validate_handoff`, `validate_contract`, `validate_contract_consistency`, `validate_policy_map`, `validate_avm_pins`, `validate_security_baseline`, `summarize_preview`, `validate_policy_precheck`, `resolve_deployment_inputs`, `check_h2_order`) and cross-OS Bicep formatting |
| `apex_catalog` | Offline cached queries over bundled AVM module index, Azure deprecations, and `workflow-graph.json` |
| `apex_governance` | Invokes bundled Python 3.15 `discover.py` for Azure Policy discovery, snapshot validation, and rendering |
| `apex_health` | Reports OS/WSL2, Node 26 LTS, Python 3.15 + FTS5, optional `az` CLI login, pinned `@azure/mcp@3.0.0` launch strategy, and storage/script roots (`roots.pluginRoot`, `roots.diagramScriptsDir`) |

### `apex-azure-mcp` (`tools/mcp-servers/apex-mcp/src/launch-azure-mcp.ts` → `server/dist/launch-azure-mcp.mjs`)

- Registers under `"apex-azure-mcp"` (collision-free alongside `microsoft/azure-skills`).
- Pins exact `@azure/mcp@3.0.0` with `--mode namespace --read-only` across **44 allowlisted namespaces**.
- Checks `${PLUGIN_DATA}/bin/azmcp` and `PATH` `azmcp` for exact semver `3.0.0` before falling back to `npx -y @azure/mcp@3.0.0`, using `shell: process.platform === "win32"` and inheriting `NPM_CONFIG_REGISTRY` / `.npmrc`.

## 3. Agents, Skills & Advisory Hook

- **13 Consolidated Agents (`plugins/apex/com.github.copilot/agents/`):**
  - 1 visible entry point (`apex.agent.md`, `name: APEX`, `user-invocable: true`).
  - 12 hidden unnumbered specialists (`user-invocable: false`): `requirements`, `architect`, `design`, `governance`, `iac-planner`, `codegen`, `deploy`, `as-built`, `cost-estimate-subagent`, `iac-validate-subagent`, `iac-preview-subagent`, `policy-precheck-subagent`.
  - Adversarial reviews delegate to built-in read-only `rubber-duck`.
  - All 13 agents live directly in `plugins/apex/com.github.copilot/agents/` with clean Agent Plugins 1.0.0 frontmatter (`apex-azure-mcp/*`, least-privilege `apex-mcp` guidance, zero deprecated `agents:`/`handoffs:`/`infer:`/`argument-hint:`).
- **41 Portable Skills (`plugins/apex/skills/`):**
  - `33` auto-loaded domain & workflow-engine skills (`user-invocable: false`, `disable-model-invocation: false`), including the 7 A-class runtime rules folded into `skills/<owning-skill>/references/rules/`, `apex-python-diagrams` (zero-pip `dlib.py` + Azure v23 icons + builtin `topology_render.py` layout), consolidated `apex-terraform-patterns` (AVM-TF, `.tftest.hcl`, brownfield import), and AI/identity/discovery skills (`apex-azure-aigateway`, `apex-entra-agent-id`, `apex-airunway-aks-setup`, `apex-discover-skills`, `apex-microsoft-foundry`).
  - `8` intentional user-invocable `/apex-*` slash workflows (`user-invocable: true`): `apex-start`, `apex-resume`, `apex-onboard`, `apex-waf-assess`, `apex-health`, `apex-rfi-rfp`, `apex-github-operations`, `apex-adapt-archetype`.
- **Reusable Governance Action & Onboarding CLI (`actions/governance-baseline/`, `tools/scripts/apex-onboard.mjs`):** Packaged into `dist/plugins/actions/governance-baseline/` (self-contained Python + schema closure) and `dist/plugins/scripts/apex-onboard.mjs` (40-char commit-SHA action pinning by default).
- **Advisory Hook (`plugins/apex/com.github.copilot/hooks/hooks.json`):** Declares `preToolUse` with `bash`, `powershell`, `windows`, `osx`, and `linux` keys pointing to `${PLUGIN_ROOT}/server/scripts/pretool-guard.mjs`.

## 4. Three-Store Storage Contract

1. **Canonical project state:** `<workspace>/agent-output/<project>/_meta/00-session-state.json` (per-worktree isolated).
2. **Derived FTS5 cache:** `${PLUGIN_DATA}/recall/<sha256(realpath(workspace))[:16]>.db` (auto-rebuilds when `.schema-version` bumps; never writes to `${PLUGIN_ROOT}`).
3. **Private governance scope:** `${XDG_STATE_HOME:-~/.local/state}/apex/policy/<workspace-digest>/` (outside repo & cache; POSIX owner-only + Windows NTFS compatible).

## 5. Build, Validation & Testing

Always test against the **built payload (`dist/plugins/`)**, not just source files:

```bash
npm run test:all
```

What `test:all` runs in order:

1. `test:phase1` — In-process `.mjs` validators, deterministic 2-call pricer, `apex-onboard`, isolated skill runtime portability, and symlink/Windows containment tests (`40` tests).
2. `typecheck:mcp` — `tsc --noEmit` on `tools/mcp-servers/apex-mcp`.
3. `build:plugins` — Bundles `apex-mcp`, `launch-azure-mcp`, 24 standalone CLI scripts, Python recall/governance/assessment scripts, agents, skills, hooks, `LICENSE`, `plugins/apex/README.md`, and `docs/plugin/` into `dist/plugins/` (LF-normalized) and writes `dist/plugins.sha256`.
4. `validate:plugins` — Verifies closed Agent Plugins 1.0.0 schemas, semver sync, 13-agent & 41-skill invariants (`user-invocable` allowlist), `@microsoft/vally@0.20.0` `runLint` (`spec-compliance` + `valid-refs`), inline `$PLUGIN_ROOT/skills/...` path resolution, pipe-to-shell guardrails, LF endings, hooks structure, `actions/governance-baseline/` SHA pins, and required docs/licenses.
5. `test:mcp` — MCP `2026-07-28` `server/discover`, `tools/list`, brownfield execution, containment denial, FTS5 auto-rebuild, and Azure MCP launch plans.
6. `test:phase4` — Full-lifecycle fixture matrix (Step 1 → Step 2 → `policy-source` → review gates → `recover-state` → `apex_iac`/`apex_catalog` + worktree isolation).
7. `smoke:plugins` — Installs `dist/plugins/` into a throwaway `COPILOT_HOME` via `copilot plugin marketplace add` + `install apex@apex-plugins`, isolates **only** `plugins/apex/` under `installed-plugins/awesome-copilot/apex`, and verifies live `apex-mcp` stdio calls, `pretool-guard.mjs`, and `apex-onboard.mjs --dry-run`.

## 6. Contributing & Local Hooks

- **Git hooks (`lefthook.yml`):** Installed automatically via `npm ci` (`prepare`). `pre-commit` runs `typecheck:mcp`, `validate-plugin.sh`, and `test:phase1`; `pre-push` runs `npm run test:all`. Keep `lefthook.yml` `run:` lines single-line with no double quotes for Windows compatibility.
- **Edit plugin assets directly in `plugins/apex/`:** Agents, skills, hooks, and static data live directly under `plugins/apex/`.
- **Plugin docs live in `docs/plugin/`:** Edit `docs/plugin/README.md` and `docs/plugin/USER-GUIDE.md` in `jonathan-vella/apex`. `build-plugins.mjs` packages them into `dist/plugins/`, and `publish-plugin.mjs` publishes them to `jonathan-vella/apex-plugins`.
- **Version bumps:** Keep `version` synchronized across `package.json`, `.github/plugin/marketplace.json`, and `plugins/apex/plugin.json` (`validate:plugins` enforces exact parity).
