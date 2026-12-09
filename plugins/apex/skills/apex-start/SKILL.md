---
name: apex-start
user-invocable: true
description: Start a new APEX Azure platform engineering project via the APEX orchestrator. Thin portable alias to apex-workflow-start.
---

# APEX Start

Thin shortcut to start a new APEX project. Load and follow the `apex-workflow-start` skill procedure for a **new** project:

1. Preserve all `apex-workflow-start` safeguards (project-name ambiguity checks, existing-session detection, and explicit approval gates).
2. Check for repository defaults via `apex_requirements(action="repo_defaults", workspace=<absWorkspace>)` and pass them as suggested defaults (precedence: explicit user answers > project state > `.apex/defaults.json` > APEX built-in defaults; never override explicit user answers).
3. Prefer `apex-mcp` tools (`apex_session`, `apex_requirements`, `apex_review`, `apex_cost`, `apex_iac`, `apex_governance`, `apex_catalog`, `apex_health`) with the absolute `workspace` path.
4. Delegate specialist steps through `APEX` (`apex:requirements`, `apex:architect`, etc.) — never bypass gates or perform unapproved Azure writes.
