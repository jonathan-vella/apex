# APEX Agent Plugins 1.0.0 — Operational Runbook

Install, update, and operate APEX (`apex-core` and optional `apex-rfi-rfp`) across **VS Code**,
**GitHub Copilot CLI**, and **GitHub Copilot App** on Windows (native + WSL2), Linux, and macOS.

## 1. Host Prerequisites (GA Baseline)

| Prerequisite | Minimum GA Version | Verification Command |
|---|---|---|
| Node.js | **26 LTS (`>=26.13.1`)** | `node --version` |
| Python | **3.15 (`>=3.15.0`)** with `sqlite3` FTS5 | `python --version` + FTS5 check below |
| GitHub Copilot CLI | Current GA (`1.0.115+`) | `copilot --version` |
| Azure CLI (for live Azure steps) | `>=2.55.0` | `az version` |
| Bicep / Terraform (for IaC steps) | Bicep `>=0.21.0` / Terraform `>=1.11.0` | `bicep --version` / `terraform version` |

Quick FTS5 verification:

```bash
python -c "import sqlite3; c=sqlite3.connect(':memory:'); c.execute('CREATE VIRTUAL TABLE p USING fts5(x)'); print('FTS5_OK')"
```

> **Corporate proxy / Microsoft CFS:** `apex-mcp` runs 100% offline. `apex-azure-mcp` (`@azure/mcp@3.0.0`) inherits
> `NPM_CONFIG_REGISTRY` and `.npmrc` automatically and verifies exact version `3.0.0` before reusing any cached or
> `PATH` `azmcp` binary.

## 2. Single-Store Installation (Recommended)

Install **once** via Copilot CLI so VS Code and Copilot App auto-discover from `~/.copilot/installed-plugins/`:

```bash
copilot plugin marketplace add jonathan-vella/apex-plugins
copilot plugin install apex-core@apex-plugins
# Optional bid/pursuit pack:
copilot plugin install apex-rfi-rfp@apex-plugins
copilot plugin list
```

> **Avoid duplicates:** Do **not** also install APEX separately via VS Code's Agent Plugins marketplace view after
> installing via Copilot CLI — VS Code already discovers `~/.copilot/installed-plugins/`.

## 3. Windows Update & Uninstall Procedure

On Windows, VS Code's Local Agent Host can hold open file handles inside `~/.copilot/installed-plugins/`:

1. Close **all** VS Code and Copilot App windows.
2. Run the update or uninstall in PowerShell:
   ```powershell
   copilot plugin update apex-core@apex-plugins
   # Or uninstall:
   copilot plugin uninstall apex-core@apex-plugins
   ```
3. Reopen VS Code and run **Developer: Restart Local Agent Host** from the Command Palette if the updated agents or
   MCP tools do not appear immediately.

## 4. Storage Contract & One-Host-Per-Workspace Rule

APEX separates state into three isolated stores (never writing inside `${PLUGIN_ROOT}`):

| Store | Location | Purpose |
|---|---|---|
| **Canonical project state** | `<workspace>/agent-output/<project>/_meta/00-session-state.json` | Git-tracked or workspace-local workflow state (per-worktree isolated) |
| **Derived FTS5 index cache** | `${PLUGIN_DATA}/recall/<sha256(realpath(workspace))[:16]>.db` | Schema-versioned cache; auto-rebuilds on plugin schema bump |
| **Private governance scope** | `${XDG_STATE_HOME:-~/.local/state}/apex/policy/<workspace-digest>/` | Owner-only private tenant/subscription policy-read scopes (outside repo & cache) |

**One-host-per-workspace rule:** Native Windows and WSL2 maintain separate `~/.copilot/` plugin stores, `PATH`s, and
`az login` / `gh auth` sessions. Pick one host per workspace and do not mix native Windows and WSL2 runs on the same
checkout.

## 5. Verified Sandboxing Guidance

Step 0 (`#559`) verified that Copilot CLI `--sandbox` works out of the box with `apex-mcp` stdio transport and
workspace read/write operations — **do not disable sandboxing by default**. Only live Azure deployment commands
(`azd` / `terraform apply` in `07b`/`07t`) require explicit human preview approval and host network/credential access.

## 6. Enterprise SHA-Pinned Configuration

For locked-down enterprise repositories, pin the marketplace in `.github/copilot/settings.json` to an immutable tag or
commit SHA of `jonathan-vella/apex-plugins`:

```json
{
  "extraKnownMarketplaces": {
    "apex-plugins": {
      "source": "github",
      "repo": "jonathan-vella/apex-plugins",
      "ref": "v0.1.0"
    }
  },
  "enabledPlugins": {
    "apex-core@apex-plugins": true
  }
}
```

## 7. Maintainer Release Flow (`jonathan-vella/apex-plugins`)

```bash
# 1. Build, validate, and test the release candidate locally
npm run test:all

# 2. Dry-run stage against jonathan-vella/apex-plugins (no push)
node tools/scripts/publish-plugin.mjs

# 3. Publish & tag an immutable release
node tools/scripts/publish-plugin.mjs --push --tag v0.1.0
```
