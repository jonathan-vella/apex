---
name: apex-resume
user-invocable: true
description: Resume an existing APEX project from its latest verified checkpoint via apex_session(handoff). Thin portable alias to apex-workflow-start.
---

# APEX Resume

Thin shortcut to resume an existing APEX project. Load and follow the `apex-workflow-start` skill procedure for **`resume`**:

1. Run `apex_session(action="handoff", args=[<project>?, "--json"], workspace=<absWorkspace>)` first to auto-resolve the project and inspect the latest verified checkpoint.
2. Preserve all `apex-workflow-start` safeguards (ambiguous multi-project selection, blocked-handoff recovery, and explicit human approval gates).
3. Keep `/apex-workflow-start resume <project>` fully valid as the canonical equivalent command.
