# Shared User Question Forms & Terminal Hygiene

Canonical interaction and terminal-hygiene rules shared across all APEX agents.

## User Question Forms

For explicitly adopted `practical-v1` projects, the
[practical workflow](practical-workflow.md)
replaces administrative disposition questions with granted mechanical work and a change summary.
Retain material decisions and final stage approvals. Legacy projects keep their existing contract
until explicit migration; source maintenance does not rewrite their histories or allowances.

Apply these checks to every agent producing a user-question form, for any workflow phase,
before direct display or delegated return:

- Ask only missing, applicable material inputs. Reuse captured custom answers; do not reconfirm settled fields.
- Use distinct contextual titles and one field per independent input. Native fields already accept custom text:
  never append unconditional companion note/guidance fields or separate "Other, explain" fields.
- Ask a dependent follow-up only after its actual trigger or genuine ambiguity remains.
  Identify its subject in the title and omit inputs already answered; batch independent pending follow-ups.
- Preflight the native shape: only `message` and `requestedSchema` reach `ask_user`;
  `requestedSchema` contains only `properties`. Keep delegated metadata outside that payload.
- Validate explicit applicability as well as shape using
  `apex_requirements(action="validate_question_form", form=<payload>, context=<context>, requireContext=true)`.
  Without context, the compatibility check certifies shape only, not readiness to display.
  Do not widen write permissions to create validation files: read-only roles check the same contract in memory.
  Send only the validated payload to `ask_user`; recheck after edits. Remove any owned temporary payload after use.
- Keep context separate: `answers` maps stable material-input IDs to captured values; `fields` maps each displayed
  property to `{input_id, kind}`. Use `kind: input|follow_up|approval|disposition`; never default approval/disposition.
  Conditional fields add `when: {input_id, equals}` against an actual captured answer, not a suggested default.
  Every follow-up needs that trigger; omit already answered or duplicate material inputs.
  A renamed global guidance field is still conditional, not a new independent requirement.
  Genuine independent requirements may share a word such as "notes"; identify their distinct material input.
  Return this context alongside delegated forms, never inside the native payload.
- Ambiguous context returns for correction; do not invent a trigger or relabel a companion as independent to pass.
- Return malformed delegated forms for one schema-only correction; another failure blocks with the error.
  Validation is not evidence that a follow-up was triggered, human approval, or permission to bypass role boundaries.

## Terminal Hygiene

- Never use `mv -i`, `rm -i`, `cp -i`, `read -p`, or any prompt-driven interactive shell builtin
  (including inside `bash -c '...'`).
- Pipe verbose (>50-line) command output to a scratch file or bound it cleanly rather than flooding context.
- Use editing tools (`edit` / `create`) for file changes rather than shell heredocs or `Set-Content` rewrites.
- Always prefer `apex-mcp` tools (`apex_session`, `apex_review`, `apex_requirements`, `apex_cost`, `apex_iac`,
  `apex_catalog`, `apex_governance`, `apex_health`) over bare CLI scripts in consumer workspaces.
