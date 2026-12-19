# APEX Agent Plugins 1.1.0 — Operational Runbook

Install, update, operate, and release APEX (`apex@apex-plugins` / `apex@awesome-copilot`, v1.4.3+) across **VS Code**, **GitHub Copilot CLI**, and **GitHub Copilot App** on Windows (native + WSL2), Linux, and macOS.

For day-to-day usage, workflows, and prompt examples, see the **[Plugin User Guide](./plugin/USER-GUIDE.md)**.

## 1. Host Prerequisites (GA Baseline)

| Prerequisite | Minimum GA Version | Verification Command |
|---|---|---|
| Node.js | **26 LTS (`>=26.13.1`)** | `node --version` |
| Python | **3.15 (`>=3.15.0`)** with `sqlite3` FTS5 | `python --version` + FTS5 check below |
| GitHub Copilot CLI | `v1.0.128-2+` Agent Plugins 1.1 feature build, or a later 1.1-capable stable | `copilot --version` (does not expose the build revision) |
| Azure CLI *(for live Azure steps)* | `>=2.55.0` | `az version` |
| Bicep / Terraform *(for IaC steps)* | Bicep `>=0.21.0` / Terraform `>=1.11.0` | `bicep --version` / `terraform version` |

Quick FTS5 verification:

```bash
python -c "import sqlite3; c=sqlite3.connect(':memory:'); c.execute('CREATE VIRTUAL TABLE p USING fts5(x)'); print('FTS5_OK')"
```

> **Corporate proxy / private npm registry:** `apex-mcp` runs 100% offline. Azure MCP and live Azure capabilities are supplied by the separately installed official `azure@awesome-copilot` plugin.

> **CLI build revision:** Copilot `1.0.128` builds before `v1.0.128-2` can report the same semantic version while omitting portable hook support. Use the exact `v1.0.128-2` prerelease or a later release explicitly documenting Agent Plugins 1.1 support.

## 2. Single-Store Installation (Recommended)

Install **once** via Copilot CLI so VS Code and Copilot App auto-discover from `~/.copilot/installed-plugins/`:

```bash
copilot plugin marketplace add jonathan-vella/apex-plugins
copilot plugin install apex@apex-plugins
copilot plugin list
```

Verify the installed plugin from any workspace with `/apex-health`.

> **Avoid duplicates:** Do **not** also install APEX separately via VS Code's Agent Plugins marketplace view after installing via Copilot CLI — VS Code already discovers `~/.copilot/installed-plugins/`.

## 3. Windows Update & Uninstall Procedure

On Windows, VS Code's Local Agent Host can hold open file handles inside `~/.copilot/installed-plugins/`:

1. Close **all** VS Code and Copilot App windows.
2. To update every plugin installed in the Copilot CLI store, including all four APEX packages and both mandatory `awesome-copilot` prerequisites (`microsoft-docs` and `azure`), run:
   ```powershell
   copilot plugin update --all
   copilot plugin list
   ```
   `--all` is global to the current installed-plugin store; it is not an APEX-only filter.

   To uninstall a specific package instead:
   ```powershell
   copilot plugin uninstall apex@apex-plugins
   ```
3. Reopen VS Code and run **Developer: Restart Local Agent Host** from the Command Palette if the updated agents or MCP tools do not appear immediately.

## 4. Storage Contract & One-Host-Per-Workspace Rule

APEX separates state into three isolated stores (never writing inside `${PLUGIN_ROOT}`):

| Store | Location | Purpose |
|---|---|---|
| **Canonical project state** | `<workspace>/agent-output/<project>/_meta/00-session-state.json` | Git-tracked or workspace-local workflow state (per-worktree isolated) |
| **Derived FTS5 index cache** | `${PLUGIN_DATA}/recall/<sha256(realpath(workspace))[:16]>.db` | Schema-versioned cache; auto-rebuilds on plugin schema bump |
| **Private governance scope** | `${XDG_STATE_HOME:-~/.local/state}/apex/policy/<workspace-digest>/` | Owner-only private tenant/subscription policy-read scopes (outside repo & cache; POSIX owner-only + Windows NTFS support) |

**One-host-per-workspace rule:** Native Windows and WSL2 maintain separate `~/.copilot/` plugin stores, `PATH`s, and `az login` / `gh auth` sessions. Pick one host per workspace and do not mix native Windows and WSL2 runs on the same checkout.

## 5. Verified Sandboxing & Advisory Guardrail

- **Copilot CLI `--sandbox`:** Verified in Step 0 (`#559`) to work out of the box with `apex-mcp` stdio transport and workspace read/write operations — **do not disable sandboxing by default**. Only live Azure deployment commands (`azd` / `terraform apply` in `apex:deploy`) require explicit human preview approval and host network/credential access.
- **Advisory portable `PreToolUse` guardrail:** root `hooks.json` runs `server/scripts/pretool-guard.mjs` with the Agent Plugins 1.1 subprocess protocol. The `com.github.copilot/hooks/hooks.json` bridge preserves the same policy for App builds that have not implemented portable root hooks. In APEX workspaces (`agent-output/` present), the handler denies mutating `az` / `azd` / `terraform` calls unless Step 6 (`apex:deploy`) is `in_progress`. Non-APEX workspaces and read-only/preview calls return no opinion.

## 6. Enterprise SHA-Pinned Configuration

For locked-down enterprise repositories, pin the marketplace in `.github/copilot/settings.json` to an immutable peeled commit SHA (resolve via `git ls-remote https://github.com/jonathan-vella/apex-plugins 'refs/tags/v1.4.3^{}'` — always peel annotated tags with `^{}` so `ref` uses the commit SHA, not the tag-object SHA):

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

## 7. Maintainer Release Flow (`jonathan-vella/apex-plugins`)

Publishing is handled by `.github/workflows/publish-plugin.yml` in `jonathan-vella/apex`, triggered automatically when a `release: vX.Y.Z` PR merges to `main` (or on `v*` tag push / manual `workflow_dispatch`).

### One-time repository secret setup

1. Create a fine-grained PAT (or GitHub App token) scoped only to `jonathan-vella/apex-plugins` with **Contents: Read and write**.
2. In `jonathan-vella/apex`, create a `plugin-release` environment restricted to `main` and `v*` tags, and store the token as secret `APEX_PLUGINS_PUBLISH_TOKEN`.

### Cutting a release

1. Ensure `CHANGELOG.md` has release notes under `## [Unreleased]`, and your working tree is clean and synced with `origin/main`.
2. Preview the version bump:
   ```bash
   npm run release:plugin -- patch --dry-run
   ```
3. Create the `release/vX.Y.Z` branch, bump manifests (`package.json`, `package-lock.json`, `plugins/apex/plugin.json`, `.github/plugin/marketplace.json`, `tools/mcp-servers/apex-mcp/package{,-lock}.json`, and `CHANGELOG.md`), validate the built plugin, push the branch, and open the release PR:
   ```bash
   npm run release:plugin -- patch --push
   ```
   (Accepts `patch`, `minor`, `major`, or an explicit `X.Y.Z`. Omit `--push` to inspect the local `release/vX.Y.Z` branch first.)
4. Merge the `release: vX.Y.Z` PR into `main` (squash merge with title `release: vX.Y.Z`).
5. `publish-plugin.yml` triggers automatically on the merged `release: vX.Y.Z` commit, runs the full `plugin-ci.yml` cross-OS matrix, verifies `HEAD` matches `origin/main`, runs isolated-bundle smoke tests (`--skip-cli`), publishes atomically to `jonathan-vella/apex-plugins`, creates tag `vX.Y.Z` and the GitHub Release on `jonathan-vella/apex` from `CHANGELOG.md`, and prints the peeled `apex-plugins` commit SHA in the workflow summary.
6. **Optional post-release follow-up**: When `actions/governance-baseline` changed in the release, update `DEFAULT_PLUGINS_REF` and `DEFAULT_PLUGINS_TAG_COMMENT` in `tools/scripts/apex-onboard.mjs` with the peeled commit SHA printed in the workflow summary.

For a manual dry-run without pushing, trigger **Publish Plugin** via `workflow_dispatch` with `dry_run: true` (the default), or run `npm run publish:dry` locally.

## 8. End-to-End Verification, Bicep Canary & Self-Healing Runner

Run the full deterministic suite (Phase 1–4 Node tests, MCP typecheck/tests, plugin build/validate/smoke, all 14 `apex-recall` `pytest` suites, and E2E harness unit tests):

```bash
npm run check:e2e
```

### Live Bicep Canary (`swedencentral`, non-zonal, Private Endpoints)

`tools/scripts/e2e-bicep-canary.mjs` enforces an immutable sandbox subscription + tenant allowlist (`b47d2942-f5ad-4d3c-b28e-c23e4f83d97e` / `30bac921-1547-4b1e-8445-72455da783f1`) and deploys a strictly non-zonal Linux App Service (`P0v4`) + Storage (`Standard_LRS`) + Log Analytics + UAMI + Diagnostic Settings + VNet + Private Endpoints & Private DNS Zones with `publicNetworkAccess: 'Disabled'` on Storage and App Service:

```bash
# Preview-only (zero cloud writes; compiles & statically validates Bicep):
npm run e2e:bicep -- --mode preview

# Agent-driven preview (drives APEX Steps 1->5 via `copilot -p`, zero cloud writes):
npm run e2e:bicep -- --mode preview --agent-driven

# Automated sandbox live deploy + control-plane verification + blocking verified RG teardown:
npm run e2e:bicep -- --mode live --sandbox-auto-approve

# Terraform canary (strictly local state — never uses Azure Storage backend):
npm run e2e:terraform -- --mode preview
npm run e2e:terraform -- --mode preview --agent-driven
npm run e2e:terraform -- --mode live --sandbox-auto-approve

# Recovery cleanup for a specific interrupted run:
npm run e2e:bicep -- --cleanup-run <runId>

# Separately authorized stale-RG sweep (disabled in preview mode):
npm run e2e:bicep -- --sweep-stale-rgs --confirm-sweep
```

### Self-Healing Runner (`Draft PR` only)

`tools/scripts/e2e-self-heal.mjs` classifies failures conservatively (`azure_env` / `code_or_prompt` / `non_healable`), bootstraps an isolated git worktree (`npm ci` + `apex-mcp` + Python `pytest`/`apex-recall`), invokes a credential-scrubbed `copilot -p` repair loop with a fail-closed protected-path gate (`git status --porcelain=v1 -z`), re-verifies `check:e2e` (preview-only; never auto-deploys live), and opens a **Draft PR** via `gh pr create --draft` (never pushing to `main` or auto-merging):

```bash
npm run e2e:heal -- --max-attempts 2 --timeout-minutes 30
```

