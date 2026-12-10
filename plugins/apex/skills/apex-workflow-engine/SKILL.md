---
name: apex-workflow-engine
user-invocable: false
disable-model-invocation: false
description: '**UTILITY SKILL** — Machine-readable workflow DAG for the multi-step agent pipeline. Defines node types, edge conditions, gates, and fan-out patterns. WHEN: "orchestrator step routing", "resume from graph", "workflow validation", "workflow DAG", "workflow gate", "fan-out pattern". DO NOT USE FOR: Azure infrastructure, code generation, troubleshooting.'
---

# Workflow Engine Skill

Provides a declarative, machine-readable workflow graph that the Orchestrator
reads instead of relying on hardcoded step logic.

## When to Use

- Orchestrator determining the next step after a gate
- Resuming a workflow via `apex_session(workspace="<abs-workspace>", action="show", args=["<project>","--json"])`
- Validating that all steps have proper dependencies and outputs
- Understanding fan-out (parallel sub-steps) and conditional routing

## Rules

- **Forward DAG** — `edges` must be acyclic; refinement routes are declared separately in `return_edges`.
- **Source of truth is `templates/workflow-graph.json`** — the orchestrator reads this directly; do not encode workflow logic in agent prose
- **Gates are blocking** — a `gate` node halts downstream execution until human approval is recorded in session state
- **IaC routing** — `step-4` is the shared planner; select CodeGen and Deploy nodes using `decisions.iac_tool`.
- **Fan-out is logical work structure**, not permission to invoke main agents or unavailable workers.
   The owning main agent handles its outputs; parallelize only independent, authorized work.
- **Edge conditions** — follow the graph's declared conditions, including refinement returns; the schema allows a string or array.
- **Schema evolution** — bump `metadata.version` and follow `references/schema-evolution.md` rollback rules when changing the graph

## Prerequisites

Explicit WAF-only requests use the graph's standalone assessment profile and
[standalone assessment contract](references/standalone-assessment.md). Its scope authorization
and final bundle acceptance replace intermediate delivery gates; mandatory diagram and both reviews
remain. Recall's assessment lifecycle enforces order and terminal handoff before numeric-step routing.
Do not automatically adopt existing projects or treat assessment acceptance as deployment authority.

Graph 3.0 adds the [practical contract](references/practical-workflow.md) for new
projects; known 2.x project semantics remain readable until explicit owner adoption.
Specialists and stage approvals are unchanged. Preliminary policy feasibility is
collection before Architecture approval, not early completion of Governance.
New delivery projects additionally use the policy-source contract in
`$PLUGIN_ROOT/skills/apex-azure-governance-discovery/references/policy-source.md`:
explicit shared Corp assumptions can support Architecture; target-verified evidence remains mandatory
before implementation completion. Existing projects adopt through an actual source choice, not source-file updates.

Use the graph and `apex_session(workspace="<abs-workspace>", action="show", args=["<project>","--json"])` together. If the returned
`session` is empty, initialize or recover the project within the active owner's scope before routing.
The already selected Orchestrator continues explicit new-project requests into Requirements;
initialization is not an additional user-selection or approval gate.

## Steps

Orchestrator protocol for routing the next step:

1. **Load** `templates/workflow-graph.json`
2. **Read current state** — use `session.current_step`, `session.steps`, and `session.decisions` in the response.
3. **Resolve the node** — use the per-step status map to distinguish Design (`3`) from Governance (`3_5`);
   use `decisions.iac_tool` for the CodeGen and Deploy tracks. Do not derive a node ID from the numeric pointer alone.
4. **Check node status**:
   - `complete` → follow `on_complete` edges → find next node
   - `in_progress` → resume from `sub_step` checkpoint
   - `pending` → verify graph prerequisites, human approval and owner readiness before dispatch
   - `skipped` → follow `on_skip` edges
   - failed or blocked → stop and follow the applicable declared recovery or refinement route
5. **Apply edge and node conditions** — honor optional Design selection and the IaC track;
   do not execute every outgoing edge when alternatives are present.
6. **If next is a `gate`** — check its preconditions, present to the user, wait for approval, and record the decision.
7. **If next is a `subagent-fan-out`** — use the owning agent's actual role/tool contract;
   never infer callable workers from graph children. Collect required outputs before continuing.
8. **Repeat** until all nodes are complete or blocked

## Core Concepts

Forward execution and declared refinement returns are distinct. A shared
`step-4` plan feeds `step-5b` / `step-5t`, then `step-6b` / `step-6t`.
Approval gates remain blocking on both tracks.

Full node-type table, edge-condition matrix, and IaC routing rules in
[`references/dag-concepts.md`](references/dag-concepts.md).

## Workflow Graph

The full machine-readable DAG is in:
`templates/workflow-graph.json`

### Reading the Graph (Orchestrator Protocol)

Use [Steps](#steps) as the routing protocol and query `apex_catalog(action="workflow_graph")` or
`apex_session(action="show", args=["<project>"])` for live state.

## Reference Index

VS Code Copilot SDK entrypoints share
[workflow-entry.md](references/workflow-entry.md). For parent-to-worker calls,
read [native worker lifecycle](references/worker-readiness.md), then
[execution-subagent.md](references/execution-subagent.md).
Manual Host workflow entry uses
`$PLUGIN_ROOT/skills/apex-start/SKILL.md` and `$PLUGIN_ROOT/skills/apex-resume/SKILL.md` (`/apex-resume [project]`).
These skills require explicit owner selection; they do not bind models/tools.

Other operations load only their requested procedure:
[imported IaC](references/review-imported-iac.md) and
[existing Azure as-built](references/as-built-from-azure.md).
Published documentation maintenance belongs to the separate `jonathan-vella/apex-docs` repository.
Do not load retired documentation tooling when advancing infrastructure steps.
For their shared execution boundary, read
[operational-safety.md](references/operational-safety.md).

| Reference                | File                                       | Content                                                 |
| ------------------------ | ------------------------------------------ | ------------------------------------------------------- |
| Workflow Graph           | `templates/workflow-graph.json`            | Full DAG for the multi-step workflow                    |
| Agent Operating Frame    | `references/agent-operating-frame.instructions.md` | Shared interaction, evidence, and recovery frame |
| User Question Forms      | `references/user-question-forms.md`        | Shared native `ask_user` validation & terminal hygiene  |
| Lesson Collection        | `references/lesson-collection.instructions.md` | Structured project lessons capture rules            |
| Orchestrator Handoff     | `references/orchestrator-handoff-guide.md` | Gate templates, IaC routing, delegation rules           |
| Subagent Integration     | `references/subagent-integration.md`       | Subagent matrix, pricing accuracy, review protocols     |
| Handoff Validation Rules | `references/handoff-validation-rules.md`   | B1a–B5 rule reference (`workflow-handoffs` PART)        |
| Track Parity Spec        | `references/track-parity-spec.md`          | B4 normalization spec for Bicep/Terraform parity        |
| Schema Evolution         | `references/schema-evolution.md`           | D1 versioning policy + D2 rollback (`metadata.version`) |

## Validation Surfaces

Plugin structure, agents, skills, and workflow artifacts are validated via:

| Validator | Scope |
| --- | --- |
| `npm run build:plugins && npm run validate:plugins` | Built plugin manifests, agents, skills, folded rules, and links |
| `apex_iac(action="check_h2_order", ...)` | Artifact H2 heading order against the canonical template registry |
| `apex_session(action="check_gate", ...)` | Step lifecycle, review freshness, and consequential gate readiness |
