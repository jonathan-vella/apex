# APEX — Authoring & Build Repository

Authoring, build, validation, and release repository for the **APEX** [Agent Plugins 1.1.0](https://agent-plugins.org) distribution (`apex@apex-plugins`, published to [`jonathan-vella/apex-plugins`](https://github.com/jonathan-vella/apex-plugins)).

APEX ships as a single self-contained plugin across **VS Code**, **GitHub Copilot CLI**, and **GitHub Copilot App** (Windows native + WSL2, Linux, macOS):

- **1 visible entry-point agent (`APEX`)** orchestrating **12 hidden specialist agents** (`user-invocable: false`) and built-in read-only **`rubber-duck`** reviews
- **18 original skills across 4 focused plugins** (`14` core + `1` diagrams + `1` RFI/RFP + `2` operations)
- **Reusable Governance Action & Onboarding CLI** (`actions/governance-baseline/action.yml` + `scripts/apex-onboard.mjs` for least-privilege MG policy baseline collection and repo onboarding)
- **Bundled offline `apex-mcp`** (MCP `2026-07-28`, `@modelcontextprotocol/server@2.4.0`, 8 action-routed tools + bundled Python 3.15 `apex-recall`)
- **Official upstream Azure capabilities remain external** through `azure@awesome-copilot`; core APEX registers only the offline `apex-mcp`
- **Advisory portable `PreToolUse` guardrail** (`pretool-guard.mjs`) blocking unapproved cloud writes outside Step 6 (`apex:deploy`)

> **Installing or using APEX?** See the **[Plugin User Guide](./docs/plugin/USER-GUIDE.md)**, **[Operational Runbook](./docs/OPERATIONAL-RUNBOOK.md)**, and **[Changelog](./CHANGELOG.md)**.

> **Upgrading from Legacy APEX (v1)?** Legacy template-repo APEX is preserved on the [`legacy-v1`](https://github.com/jonathan-vella/apex/tree/legacy-v1) branch (upstream only — it does not include your local edits). **Warning:** `git reset --hard origin/main` discards uncommitted changes to tracked files and moves your current branch off any local-only commits. Commit any local changes and save a backup branch first (for example, `git branch backup-legacy-v1`), then reset an existing local clone of `jonathan-vella/apex` to `main`:
>
> ```bash
> git fetch origin && git reset --hard origin/main
> ```

## Quick Install & Update (End Users)

```bash
copilot plugin marketplace add jonathan-vella/apex-plugins
copilot plugin install apex@apex-plugins
```

To update every plugin installed in the Copilot CLI store, including all four APEX packages and both mandatory `awesome-copilot` prerequisites (`microsoft-docs` and `azure`):

```bash
copilot plugin update --all
copilot plugin list
```

`copilot plugin update --all` is global to the current installed-plugin store; it is not an APEX-only filter.

## Build & Verify Pipeline

```mermaid
flowchart LR
    S["Source<br/>plugins/apex/ · tools/ · docs/plugin/"] --> B["npm run build:plugins<br/>(esbuild + LF normalize + SHA-256)"]
    B --> D["dist/plugins/<br/>(Marketplace + Plugin Subtree)"]
    D --> V["npm run validate:plugins<br/>(Schema · @microsoft/vally · Links · Least-Privilege)"]
    D --> T["test:mcp + test:phase4 + smoke:plugins<br/>(MCP 2026-07-28 · Isolated Installed Subtree)"]
    T --> P["publish-plugin.mjs --push<br/>→ jonathan-vella/apex-plugins"]
```

### Local Development Setup

Requires **Node.js 26 LTS (`>=26.13.1`)** and **Python 3.15 (`>=3.15.0` with `sqlite3` FTS5)**.
Portable hook validation requires GitHub Copilot CLI `v1.0.128-2` (or a later stable build that advertises Agent Plugins 1.1 support).

```bash
npm ci
npm --prefix tools/mcp-servers/apex-mcp ci
npm run test:all
```

### Key npm Scripts

| Script | Purpose |
|---|---|
| `npm run test:phase1` | In-process runtime script & `realpath` workspace-containment tests |
| `npm run typecheck:mcp` | Strict TypeScript check on `tools/mcp-servers/apex-mcp` |
| `npm run build:plugins` | Builds `dist/plugins/` (bundles `apex-mcp`, launchers, CLI scripts, docs) + `dist/plugins.sha256` |
| `npm run validate:plugins` | Validates official Agent Plugins 1.1.0 schemas, agent/skill invariants, portable hooks, and server closure |
| `npm run test:mcp` | MCP `2026-07-28` contract, containment, FTS5 rebuild, and `launch-azure-mcp` tests |
| `npm run test:phase4` | Full-lifecycle brownfield & per-worktree isolation verification on `dist/plugins/` |
| `npm run smoke:plugins` | Isolated `COPILOT_HOME` marketplace install + live `apex-mcp` stdio smoke test |
| `npm run publish:dry` | Dry-run stage against `jonathan-vella/apex-plugins` (no push) |
| `npm run test:all` | Full release-gate pipeline (all of the above in order) |

## Repository Layout

| Path | Role |
|---|---|
| `plugins/apex/` | Complete core plugin source: manifests (`plugin.json`, `mcp.json`, portable `hooks.json`), 13 agents, 14 skills, and bundled data |
| `actions/governance-baseline/` | Reusable composite GitHub Action for Management Group Azure Policy baseline collection (published into `apex-plugins`) |
| `.github/plugin/marketplace.json` | Marketplace catalog (`apex-plugins`, version-synced with `package.json`) |
| `tools/mcp-servers/apex-mcp/` | TypeScript `apex-mcp` server (`src/index.ts`) and `launch-azure-mcp.ts` launcher |
| `tools/apex-recall/` | Bundled Python 3.15 session recall engine (three-store isolated) |
| `tools/scripts/` | In-process validators, `pretool-guard.mjs`, and build/validate/smoke/publish pipeline |
| `tools/schemas/` | Runtime JSON schemas bundled into `server/schemas/` |
| `docs/plugin/` | Source of truth for `jonathan-vella/apex-plugins` (`README.md` + `USER-GUIDE.md`) |
| `docs/` | [ARCHITECTURE.md](./docs/ARCHITECTURE.md), [OPERATIONAL-RUNBOOK.md](./docs/OPERATIONAL-RUNBOOK.md) |

## Documentation Index

- **[Plugin User Guide](./docs/plugin/USER-GUIDE.md)** — End-user setup, 7-step workflow, prompts, standalone capabilities, enterprise pinning, troubleshooting
- **[Architecture & Contributor Guide](./docs/ARCHITECTURE.md)** — Build pipeline, `apex-mcp` tools, three-store contract, hooks, versioning, and contribution workflow
- **[Operational Runbook](./docs/OPERATIONAL-RUNBOOK.md)** — Host prerequisites, single-store install, Windows update/restart, sandboxing, and release publishing

## License

[MIT](./LICENSE)
