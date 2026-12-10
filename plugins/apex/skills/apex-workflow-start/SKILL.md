---
name: apex-workflow-start
description: "Start or resume APEX work in VS Code Copilot. Select the interactive Orchestrator or domain owner, recover current project evidence, collect missing decisions and use native tasks without UI handoff or readiness rituals."
argument-hint: "operation project (resume [project] to recover)"
user-invocable: true
disable-model-invocation: true
---

# Workflow Start

## Prerequisites

Use the Copilot session target inside VS Code. A skill inherits actual caller tools/model;
it cannot change the selected role, grant permission or establish human approval.
Use the Orchestrator for end-to-end coordination or directly select the requested domain owner.
If the requested owner is already active, continue there; never ask the user to select the same role again.
Direct Requirements, Architect, Design and Governance ask missing material questions through native `ask_user`.
Delegated tasks return the form to their interactive parent.

## Procedure

Resolve the requested operation and project. When invoked as `/apex-workflow-start`, `/apex-workflow-start resume`,
or `/apex-workflow-start resume <project>`, run `apex_session(action="handoff", args=[<project>?, "--json"], workspace=<absWorkspace>)` first to auto-resolve the
unambiguous active project, target step, `next_owner`, current `checkpoint`, frozen upstream artifacts, and settled
material inputs without requiring a multi-line user prompt. Supplied explicit values need no repeated confirmation;
ambiguous operation/project requires a native question. No guessed new project on an empty recall result.
Read `$PLUGIN_ROOT/skills/apex-workflow-engine/references/workflow-entry.md` and
`$PLUGIN_ROOT/skills/apex-workflow-engine/SKILL.md` only for relevant domain prerequisites.
For a `BLOCKED` delivery handoff, use `next_action`, `blocked_prerequisites` and the affected review-cycle summaries
before formal downstream delegation. Recovery is not a new project or a blanket stop: continue only already-granted
owned/preliminary work, reuse a saved scope-matching recovery grant, and batch genuinely missing authority once.
Follow the complete-stage work package in `$PLUGIN_ROOT/skills/apex-workflow-engine/references/practical-workflow.md` (§ Complete-Stage Work Package);
do not end collector/draft recovery by suggesting that a bare `resume` clears stale evidence or exhausted reviews.
Handoff `READY` and `permission_granted:false` remain orientation, never operation or stage approval.
Recover `apex_session(action="show", args=[<project>, "--json"], workspace=<absWorkspace>)`, existing summary/artifacts and real review/approval evidence.
Never read/write state JSON directly or infer completion from numbered files.

Use `$PLUGIN_ROOT/skills/apex-workflow-engine/references/worker-readiness.md`
for authorized delegation and actual results. No handoff-button, handshake or log-path prerequisite.
Missing tool/input/approval returns a precise blocker; do not widen scope or substitute model/owner.
Decline/cancellation never approve; Autopilot form answers are not independent human authorization.
For resume preserve findings, checkpoints, current source evidence and actual invocation allowances.
For an explicit start/new-project request, initialization alone is not completion:
the active Orchestrator dispatches `Requirements` and mediates its missing discovery questions.
Only an explicit initialization-only request stops at the verified session record.
Existing pending work is resumed, never reinitialized to recover this startup path.

Git commit remains a separate manual skill (`/apex-github-operations`).
Archived Local prompts are history, not active entry points. Do not enable experimental skill forks
or restore retired runtime hooks. Static checks do not certify actual native tool enforcement.
