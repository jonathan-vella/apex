# APEX Operations (`apex-ops`)

Companion operational workflows for APEX repositories:
- **`/apex-github-operations`** — Scoped Git branch, Conventional Commit, push, issue, and PR management with strict per-operation authorization gates.
- **`/apex-adapt-archetype`** — Adapts and previews (`azd provision --preview`) the CoE Contoso University archetype in a vended spoke subscription with live Azure Policy Deny verification.

## Install

```bash
copilot plugin marketplace add jonathan-vella/apex-plugins
copilot plugin install apex-ops@apex-plugins
```

- **Source:** [https://github.com/jonathan-vella/apex](https://github.com/jonathan-vella/apex)
- **License:** [MIT](https://github.com/jonathan-vella/apex-plugins/blob/main/LICENSE)
