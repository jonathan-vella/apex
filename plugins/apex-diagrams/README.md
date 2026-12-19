# APEX Diagrams (`apex-diagrams`)

Zero-pip 4K Azure Architecture Center SVG/PNG diagram engine (`dlib.py` + `topology_render.py`) with 706 embedded official Microsoft Azure v23 vector icons and quantitative WAF/cost `matplotlib` charts (`diagram_io.py`).

## Install

```bash
copilot plugin marketplace add jonathan-vella/apex-plugins
copilot plugin install apex-diagrams@apex-plugins
```

## Update

```bash
copilot plugin update --all
copilot plugin list
```

`--all` updates every installed plugin, including all four APEX packages and both mandatory `awesome-copilot` prerequisites (`microsoft-docs`, `azure`); it is not an APEX-only filter. Verify the result with `copilot plugin list`.

Works standalone for Python-based Azure architecture diagrams or as an optional companion to **`apex`** (which auto-discovers `apex-diagrams` via `apex_health` for Step 3/4/7 and WAF 4K renders, falling back to Mermaid when `apex-diagrams` is not installed).

- **Source:** [https://github.com/jonathan-vella/apex](https://github.com/jonathan-vella/apex)
- **License:** [MIT](https://github.com/jonathan-vella/apex-plugins/blob/main/LICENSE)
