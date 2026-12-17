---
name: apex-resume
description: "Resume an existing APEX project from its latest verified checkpoint via apex_session(handoff), recovering current project evidence, blocked prerequisites, and approval gates."
argument-hint: "[project]"
user-invocable: true
disable-model-invocation: true
---

# APEX Resume

## Prerequisites

Use the Copilot session target in VS Code, Copilot CLI, or Copilot App. A skill inherits caller tools/model; it cannot change the selected role, grant permission, or establish human approval.
Use the `APEX` orchestrator for end-to-end coordination (or directly select the requested domain owner). If the requested owner is already active, continue there without asking the user to re-select the same role.
Direct Requirements, Architect, Design, and Governance ask missing material questions through native `ask_user`; delegated tasks return the form to their interactive parent.

## Procedure

1. **Verify mandatory prerequisites & resolve project handoff state**:
   - Call `apex_health(workspace=<absWorkspace>)` and verify active host capability for mandatory `microsoft-docs` (`microsoft-learn/*`) and `azure` (`azure/*`), stopping with their exact `copilot plugin install` commands if unavailable.
   - Run `apex_session(action="handoff", args=[<project>?, "--json"], workspace=<absWorkspace>)` first to auto-resolve the unambiguous active project, `active_step`, `next_owner`, `checkpoint`, `frozen_artifacts`, and `settled_material_input_ids` without requiring a multi-line user prompt.
   - Supplied explicit values need no repeated confirmation; if `AMBIGUOUS_PROJECT` or operation ambiguity occurs, ask via native `ask_user`. Never guess or initialize a new project on an empty recall result.
   - Recover full state via `apex_session(action="show", args=[<project>, "--json"], workspace=<absWorkspace>)` alongside existing handoff/artifacts and verified review/approval evidence. Never read/write `_meta/00-session-state.json` directly or infer completion from numbered files.
2. **Handle `READY` vs. `BLOCKED` handoffs**:
   - Read `$PLUGIN_ROOT/skills/apex-workflow-engine/references/workflow-entry.md` (§ Resume) and `$PLUGIN_ROOT/skills/apex-workflow-engine/SKILL.md` only for relevant domain prerequisites.
   - For a `BLOCKED` delivery handoff, follow `next_action`, `blocked_prerequisites`, and affected review-cycle summaries before formal downstream delegation. Recovery is neither a new project nor a blanket stop: continue already-granted owned/preliminary work, reuse saved scope-matching recovery grants, and batch genuinely missing authority once per `$PLUGIN_ROOT/skills/apex-workflow-engine/references/practical-workflow.md` (§ Complete-Stage Work Package). Never suggest that a bare `/apex-resume` clears stale evidence or renews exhausted review cycles.
   - Handoff `READY` and `permission_granted: false` remain orientation, never operation or stage approval.
3. **Delegation & safety boundaries**:
   - Use `$PLUGIN_ROOT/skills/apex-workflow-engine/references/worker-readiness.md` for authorized native task delegation and actual results. Preserve findings, checkpoints, current source evidence, and invocation allowances.
   - Missing tool/input/approval returns a precise blocker; never widen scope or substitute model/owner. Decline or cancellation never approves, and Autopilot form answers are not independent human authorization.
   - Git commits remain a separate manual skill (`/apex-github-operations`).

