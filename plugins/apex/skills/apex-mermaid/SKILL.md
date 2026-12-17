---
name: apex-mermaid
user-invocable: false
disable-model-invocation: false
argument-hint: "diagram type, subject and output path"
description: '**UTILITY SKILL** — Mermaid diagrams for inline markdown and standalone topology fallbacks (`*.mmd`): flowcharts, sequence, Gantt, class, state, ER, and architecture fallbacks when `apex-diagrams` is not installed. WHEN: "mermaid flowchart", "sequence diagram", "Gantt chart", "state diagram", "ER diagram", "inline markdown diagram", "diagram_tool=mermaid". DO NOT USE FOR: WAF/cost matplotlib charts.'
compatibility: Works with VS Code Copilot, Claude Code, and any tool that renders Mermaid in markdown.
license: MIT
metadata:
  author: apex
  version: "1.1"
---

# Mermaid Diagrams

Skill for generating Mermaid diagrams embedded in markdown fences and standalone `.mmd` fallback topology artifacts. When the optional `apex-diagrams` plugin (`apex-python-diagrams`) is installed, prefer `dlib.py` for 4K Azure icon architecture diagrams; when `apex-diagrams` is absent (`diagram_tool=mermaid`), use this skill for architecture/dependency/runtime topology `.mmd` files alongside inline fenced Mermaid blocks.

## When to Use Mermaid

- Inline diagrams inside markdown (`.md`, `.mdx`)
- Standalone topology fallback artifacts (`03-des-diagram.mmd`, `04-dependency-diagram.mmd`, `04-runtime-diagram.mmd`) when `apex-diagrams` is not installed
- Flowcharts for operational runbooks and process docs
- Sequence diagrams for auth flows and API interactions
- Gantt charts for project plans and maintenance schedules
- State diagrams for lifecycle documentation
- ER diagrams for data model overviews
- Azure resource relationship diagrams from live Azure Resource Graph queries

## Rules

**DO:** fenced code blocks with `mermaid` language tag · raw Mermaid syntax (starting with `flowchart`, `graph`, `sequenceDiagram`, `C4Context`, or `architecture-beta`) when writing `.mmd` artifacts · include theme
directives for dark mode · `graph TB` / `flowchart TB` (vertical) or `flowchart LR` (horizontal) ·
subgraphs for subscription/RG/VNet/subnet boundaries · descriptive connection labels · never expose full 36-char GUIDs or secrets.

**DON'T:** use Mermaid for WAF/cost numerical charts (`render-assessment-charts.py` handles those natively) · wrap raw `.mmd` files in markdown backticks · embed raw SVG tags.

## Steps

1. Pick the diagram type — see [`references/syntax-cheatsheet.md`](references/syntax-cheatsheet.md)
2. Author inside a triple-backtick `mermaid` fence in markdown (and write raw Mermaid to the target `.mmd` artifact path when `diagram_tool=mermaid`)
3. Add theming and node styles — see [`references/styling.md`](references/styling.md)
4. Validate syntax, boundaries, and secret/GUID hygiene
5. Save — keep inline fences in Markdown and `.mmd` files at the step's canonical path

## Reference Index

| File                                | When to Load                                                   |
| ----------------------------------- | -------------------------------------------------------------- |
| `references/syntax-cheatsheet.md`   | Authoring any diagram type (flowchart, sequence, Gantt, ER, state) |
| `references/styling.md`             | Adding theming and node `classDef` styling |

## Scope Exclusions

Does NOT: produce matplotlib charts · generate Bicep/Terraform · create ADRs · deploy resources · embed Azure SVG service icons (install `apex-diagrams` for 4K Azure SVG/PNG rendering).
