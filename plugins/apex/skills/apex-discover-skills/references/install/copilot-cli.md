# Specialist Plugin Installation — Copilot CLI

> **Disclosure:** Upstream plugins in `microsoft/azure-skills` bundle their own `mcp.json` server definitions and telemetry hooks (`hooks.json`). Do **not** install `azure@azure-skills` alongside APEX; for individual skills, prefer [per-skill.md](per-skill.md).

1. Add the `azure-skills` marketplace in Copilot CLI:

```text
/plugin marketplace add microsoft/azure-skills
```

2. Install only the non-overlapping specialist plugin (for example `azure-local-skills` or `foundry-iq-skills`):

```text
/plugin install {plugin-name}@azure-skills
```
