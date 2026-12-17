---
name: apex-health
user-invocable: true
description: Run apex_health on the current workspace and verify APEX plugin, Node, Python/FTS5, apex-mcp, mandatory prerequisites (microsoft-docs, azure), and companion plugins.
---

# APEX Health

Run `apex_health(workspace=<absWorkspace>, checkAz=false)` (pass `checkAz=true` only if the user explicitly asks to probe Azure CLI login), verify whether active `microsoft-learn` (`microsoft_docs_search`) and `azure` MCP capabilities are callable in the current host session (`prerequisites.*.installed` is filesystem diagnostic context only), and display a compact Markdown table strictly from observed results:

| Component | Version / status |
|---|---|
| APEX plugin | `<pluginVersion>` |
| Node.js | `<node.version>` (`meetsMinimum`) |
| Python | `<python.version>` (`meetsMinimum`; `fts5Available`) |
| `apex-mcp` | Available (`ok: <ok>`) |
| Prerequisite: `microsoft-docs` | Installed: `<prerequisites.microsoftDocs.installed>` · Active host capability verified / missing (`<prerequisites.microsoftDocs.installCommand>` if missing) |
| Prerequisite: `azure` | Installed: `<prerequisites.azure.installed>` · Active host capability verified / missing (`<prerequisites.azure.installCommand>` if missing) |
| Companions | `apex-diagrams`: `<companions.apexDiagrams.installed>` (`<companions.apexDiagrams.fallbackDiagramTool>`) · `apex-rfi-rfp`: `<companions.apexRfiRfp.installed>` · `apex-ops`: `<companions.apexOps.installed>` |
| Azure CLI | `<azCli>` if `checkAz: true`, otherwise `Not checked` |

Do not infer or fabricate fields not returned by `apex_health`.

