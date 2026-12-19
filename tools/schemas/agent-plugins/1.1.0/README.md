# Agent Plugins 1.1.0 schemas

These files are copied from the published Agent Plugins 1.1.0 release at:

- Repository: `agentplugins/agent-plugins-spec`
- Published commit: `cd2f970ce3e529198d3685dde57194168837bbde`
- `plugin.schema.json`: `https://agent-plugins.org/schemas/1.1.0/plugin.schema.json`
- `mcp.schema.json`: `https://agent-plugins.org/schemas/1.1.0/mcp.schema.json`
- `hooks.schema.json`: `https://agent-plugins.org/schemas/1.1.0/hooks.schema.json`

`validate-plugins.mjs` validates built packages against these local copies so CI
does not retrieve schemas from the network while loading plugins.
