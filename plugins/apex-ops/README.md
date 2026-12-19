# APEX Operations (`apex-ops`)

Companion operational workflows for APEX repositories:
- **`/apex-github-operations`** — Scoped Git branch, Conventional Commit, push, issue, and PR management with strict per-operation authorization gates.
- **`/apex-adapt-archetype`** — Adapts and previews (`azd provision --preview`) the CoE Contoso University archetype in a vended spoke subscription with live Azure Policy Deny verification.

## Install

```bash
copilot plugin marketplace add jonathan-vella/apex-plugins
copilot plugin install apex-ops@apex-plugins
```

## Update

```bash
copilot plugin update --all
copilot plugin list
```

`--all` updates every installed plugin, including all four APEX packages and both mandatory `awesome-copilot` prerequisites (`microsoft-docs`, `azure`); it is not an APEX-only filter. Verify the result with `copilot plugin list`.

- **Source:** [https://github.com/jonathan-vella/apex](https://github.com/jonathan-vella/apex)
- **License:** [MIT](https://github.com/jonathan-vella/apex-plugins/blob/main/LICENSE)
