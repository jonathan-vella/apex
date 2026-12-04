# APEX vNext — Agent Plugins 1.0.0 Distribution

Single self-contained **Agent Plugins 1.0.0** distribution of APEX (`apex@apex-plugins`, with a single visible **`APEX`**
entry-point agent orchestrating 12 hidden specialist agents, 38 skills including diagrams and RFI/RFP, bundled
**`apex-mcp`** (MCP `2026-07-28`) server, and collision-free read-only **`apex-azure-mcp`** (`@azure/mcp@3.0.0`)
server) across **VS Code**, **GitHub Copilot CLI**, and **GitHub Copilot App** (Windows native + WSL2, Linux, macOS).

## Quick Install

```bash
copilot plugin marketplace add jonathan-vella/apex-plugins
copilot plugin install apex@apex-plugins
```

See [docs/OPERATIONAL-RUNBOOK.md](./docs/OPERATIONAL-RUNBOOK.md) for host prerequisites, Windows update/restart steps,
verified sandbox guidance, and enterprise SHA-pinning.

## Build & Verify Locally

```bash
npm ci
npm --prefix tools/mcp-servers/apex-mcp ci
npm run test:all
```

## Repository Layout

- `plugins/apex/` — Consolidated Agent Plugins 1.0.0 manifests (`plugin.json`, `mcp.json`).
- `.github/plugin/marketplace.json` — Marketplace catalog (`apex-plugins`).
- `tools/mcp-servers/apex-mcp/` — TypeScript `apex-mcp` server + `launch-azure-mcp.mjs` launcher.
- `tools/apex-recall/` — Bundled Python 3.15 session recall engine (three-store isolated).
- `tools/scripts/` — In-process runtime validators + `build-plugins.mjs`, `validate-plugins.mjs`,
  `smoke-plugin-install.mjs`, `publish-plugin.mjs`.
- `docs/OPERATIONAL-RUNBOOK.md` — Install, update, sandbox, and enterprise pinning guide.
- `docs/PRD.md`, `docs/BACKLOG.md`, `docs/exec-plans/apex-agent-plugins-migration.md` — Architecture & execution plan.
- `apex-legacy/` — Clean reference snapshot of legacy APEX source.
- `.archive/pre-reset-2026-11/` — Previous experiment preserved for reference only.
