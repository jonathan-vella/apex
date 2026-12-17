---
name: apex-start
description: "Start a new APEX Azure platform engineering project via the APEX orchestrator, loading repository defaults, checking existing sessions, and dispatching Step 1 (Requirements)."
argument-hint: "[project]"
user-invocable: true
disable-model-invocation: true
---

# APEX Start

## Prerequisites

Use the Copilot session target in VS Code, Copilot CLI, or Copilot App. A skill inherits caller tools/model; it cannot change the selected role, grant permission, or establish human approval.
Use the `APEX` orchestrator for end-to-end coordination (or directly select the requested domain owner). If the requested owner is already active, continue there without asking the user to re-select the same role.
Direct Requirements, Architect, Design, and Governance ask missing material questions through native `ask_user`; delegated tasks return the form to their interactive parent.

## Procedure

1. **Verify mandatory prerequisites & check existing session**:
   - Call `apex_health(workspace=<absWorkspace>)` and verify active host capability for mandatory `microsoft-docs` (`microsoft-learn/*` `microsoft_docs_search`) and `azure` (`azure/*`). If an active prerequisite capability is missing, stop and report `copilot plugin install microsoft-docs@awesome-copilot` and `copilot plugin install azure@awesome-copilot`.
   - Inspect `apex_session(action="handoff", args=[<project>?, "--json"], workspace=<absWorkspace>)` and, when a project slug is supplied or discovered, `apex_session(action="show", args=[<project>, "--json"], workspace=<absWorkspace>)`.
   - Never read/write `_meta/00-session-state.json` directly or infer completion from numbered files.
   - If the requested project already exists with pending or active work, **resume** it via `/apex-resume` semantics rather than reinitializing or overwriting prior state. If the project name or intent is ambiguous, ask via native `ask_user`.
2. **Load repository defaults**:
   - Check `.apex/defaults.json` via `apex_requirements(action="repo_defaults", workspace=<absWorkspace>)` and pass discovered values as suggested defaults (precedence: explicit user answers > project state > `.apex/defaults.json` > APEX built-in defaults; never override explicit user answers).
3. **Initialize & dispatch Requirements**:
   - Read `$PLUGIN_ROOT/skills/apex-workflow-engine/references/workflow-entry.md` (§ Entry Contract, § Startup continuation) and `$PLUGIN_ROOT/skills/apex-workflow-engine/SKILL.md` for domain prerequisites.
   - Use `$PLUGIN_ROOT/skills/apex-workflow-engine/references/worker-readiness.md` for native task delegation (`apex:requirements`, `apex:architect`, etc.) and `apex-mcp` tools (`apex_session`, `apex_requirements`, `apex_review`, `apex_cost`, `apex_iac`, `apex_governance`, `apex_catalog`, `apex_health`) with the absolute `workspace` path.
   - For an explicit start/new-project request, initialization alone is **not** completion: dispatch `apex:requirements` and mediate its missing discovery questions. Only an explicit initialization-only request stops at the verified session record.
4. **Approval & safety boundaries**:
   - Decline or cancellation never approves; Autopilot form answers are not independent human authorization; never bypass workflow gates or perform unapproved Azure writes.
   - Git commits remain a separate manual skill (`/apex-github-operations`).

