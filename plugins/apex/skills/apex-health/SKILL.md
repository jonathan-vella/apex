---
name: apex-health
user-invocable: true
description: Run apex_health on the current workspace and report verified APEX plugin, Node, Python/FTS5, apex-mcp, and apex-azure-mcp status.
---

# APEX Health

Run `apex_health(workspace=<absWorkspace>, checkAz=false)` (pass `checkAz=true` only if the user explicitly asks to probe Azure CLI login) and display a compact Markdown table strictly from the returned JSON fields:

| Component | Version / status |
|---|---|
| APEX plugin | `<pluginVersion>` |
| Node.js | `<node.version>` (`meetsMinimum`) |
| Python | `<python.version>` (`meetsMinimum`; `fts5Available`) |
| `apex-mcp` | Available (`ok: <ok>`) |
| `apex-azure-mcp` | Pinned `<azureMcp.pinnedVersion>` (launch strategy: `<azureMcp.strategy>`; verified version: `<azureMcp.verifiedVersion ?? "not probed">`) |
| Azure CLI | `<azCli>` if `checkAz: true`, otherwise `Not checked` |

Do not infer or fabricate fields not returned by `apex_health`.
