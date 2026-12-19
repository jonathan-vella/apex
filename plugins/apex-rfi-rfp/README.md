# APEX RFI / RFP Pursuit Engine (`apex-rfi-rfp`)

Companion pursuit workflow (`/apex-rfi-rfp`) for source-verified Azure RFI, RFP, and Best-and-Final-Offer (BAFO) responses, featuring deterministic `.xlsx` formula AST `<v>` cache injection (`xlsx_ast_cache.py`), customer OOXML schedule preservation (`--compare-template`), and fail-closed Azure retail rate & SKU retirement auditing (`audit_pursuit_skus_and_rates.py`).

## Install

```bash
copilot plugin install microsoft-docs@awesome-copilot
copilot plugin install azure@awesome-copilot
copilot plugin marketplace add jonathan-vella/apex-plugins
copilot plugin install apex@apex-plugins
copilot plugin install apex-rfi-rfp@apex-plugins
```

## Update

```bash
copilot plugin update --all
copilot plugin list
```

`--all` updates every installed plugin, including all four APEX packages and both mandatory `awesome-copilot` prerequisites (`microsoft-docs`, `azure`); it is not an APEX-only filter. Verify the result with `copilot plugin list`.

- **Source:** [https://github.com/jonathan-vella/apex](https://github.com/jonathan-vella/apex)
- **License:** [MIT](https://github.com/jonathan-vella/apex-plugins/blob/main/LICENSE)
