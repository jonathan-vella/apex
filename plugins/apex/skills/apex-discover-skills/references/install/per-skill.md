# Per-Skill Installation (Recommended with APEX)

Install only the specific skill directory so no duplicate skills, extra MCP servers, or telemetry hooks are added alongside APEX.

## Option A — `skills` CLI (Works Across Agent Clients)

For a top-level skill in `microsoft/azure-skills`:

```bash
npx skills@1.7.4 add https://github.com/microsoft/azure-skills/tree/main/skills/{skill-name}
```

For a skill inside a specialist plugin directory:

```bash
npx skills@1.7.4 add https://github.com/microsoft/azure-skills/tree/main/.github/plugins/{plugin-dirname}/skills/{skill-name}
```

This installs only `{skill-name}` into `.agents/skills/{skill-name}`.

## Option B — User-Level Copilot Skills Directory

Clone or sparse-checkout `skills/{skill-name}` into `~/.copilot/skills/{skill-name}` so it is available across workspaces without modifying the repository.
