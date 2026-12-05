# APEX vNext Migration Backlog

Ordered backlog for [apex-agent-plugins-migration.md](./exec-plans/apex-agent-plugins-migration.md). Each item maps
to a tracked GitHub issue in `jonathan-vella/apex-vnext`.

| Order | Phase | Issue | Status | Deliverable | Gate |
|---|---|---|---|---|---|
| 1 | **Step 0** | `#559` | Done | Host-Feasibility Spike (minimal Agent Plugin 1.0.0 on VS Code, Copilot CLI, Copilot App) | All required host behaviors verified; blockers stop Phase 0 |
| 2 | **Phase 0** | `#560` | Done | Runtime prep, 1:1 `apex-recall` parity & closure inventory, `APEX_PLUGIN_ROOT` vs `workspaceRoot` split, A/B rule decoupling, diagram gate decision (`keep_in_core`) | `apex-recall` passes brownfield gated transitions |
| 3 | **Phase 1** | `#561` | Done | Refactor ~15 runtime `.mjs` scripts for in-process bundling, replace bash-only helpers, `realpath`-aware containment | Existing unit tests pass from any cwd + symlink/Windows tests pass |
| 4 | **Phase 2** | `#562` | Done | Build `apex-mcp` (`@modelcontextprotocol/server` v2, 8 tools) + `launch-azure-mcp.mjs` (`@azure/mcp@3.0.0`, read-only 44-namespace allowlist) | MCP protocol + brownfield tests pass on Linux & Windows CI |
| 5 | **Phase 3** | `#563` | Done | Assemble Agent Plugins 1.0.0 payload, migrate agents/skills/folded A-class rules, add `build-plugin` + `validate:plugins` | Built plugin payload passes schema, closure, and least-privilege checks |
| 6 | **Phase 4** | `#564` | Done | Cross-surface & cross-OS full-lifecycle verification matrix (VS Code, Copilot CLI, Copilot App; Windows/WSL2/Linux/macOS; `microsoft/azure-skills` coexistence) | Every required matrix cell passes on built release candidate |
| 7 | **Phase 5** | `#565` | Done | Publish to `jonathan-vella/apex-plugins`, immutable tags / SHA pinning, Windows/WSL2 operational runbook & docs | Clean install verified from `jonathan-vella/apex-plugins` |
| 8 | **Post-Phase 5 (v1.0.0 – v1.1.1)** | `#605`–`#614` | Done | Consolidate into single `apex@apex-plugins` plugin (1 visible `APEX` + 12 hidden specialists, `rubber-duck` reviews, 41 skills incl. `/apex-start`, `/apex-resume`, `/apex-health`, advisory `preToolUse` guardrail, Windows private-store & Copilot App fixes) | `npm run test:all` green + published `v1.1.1` |
| 9 | **Repo Onboarding (v1.2.0)** | `#626` | Done | Interactive `/apex-onboard` skill, standalone `apex-onboard.mjs` CLI, `.apex/defaults.json` (`repo-defaults-v1`) wired into `apex_requirements`, reusable `actions/governance-baseline` composite Action, least-privilege 7-action custom RBAC + fail-closed Entra OIDC bootstrap | `npm run test:all` + `apex-onboard.test.mjs` + `test_collect_mg_baseline.py` green + published `v1.2.0` |
