<!-- ref:workflow-entry-v1 -->
# Workflow Entry Procedure

## Owner Selection

Use the GitHub Copilot SDK harness inside VS Code. Archived Local prompts are not
entry points. A skill inherits the active session's model/tools; it cannot switch agents.
Use actual native selection/calling context for role identity; when unavailable, report unknown.
A default coordinating chat, role name in prose or loaded skill is not selected `APEX`.
Do not add a role attestation, model gate or synthetic readiness handshake.

For an explicit start/resume, a missing role label alone is not a blocker when
actual tools, calling constraints, scope and human approvals permit the requested coordination.
Project `session.metadata` and generic `get_current_session`/session-list output are
not role-selection evidence; do not query them to prove the active owner or persist a replacement role field.
Do not dispatch a role-verification worker or repeat a selection question merely because those fields are absent.
Report native identity as unknown without claiming that the user selected the wrong role.
Loading a definition supplies workflow guidance, not native activation or broader permission.
Known leaf/main restrictions, unavailable capabilities and missing approvals still apply.
An explicit known incompatible role is a reason to request the appropriate owner, not to silently upgrade the caller.

Select `APEX` for end-to-end work only if that role is not already active.
When it is already selected, continue the requested operation in the same conversation;
do not ask the user to select it again, treat a loaded skill as missing role selection,
or stop after initialization when the request was to start a project.
It confirms graph prerequisites
and human approval, then dispatches the exact allowlisted owner through the
[native worker lifecycle](worker-readiness.md). Active definitions omit model and effort pins.
The operator and runtime manage selection, including Auto and HydraFusion; model
telemetry and picker selection are not readiness gates. Actual required task/tool failures
block the affected execution. Continuation is used only when the tool supports it. Do not perform specialist work
inline or introduce a fixed-model fallback.
Direct step selection remains supported with that owner's prerequisites and tools.
Direct Requirements, Architect, Design and Governance use native `ask_user` for real missing questions;
delegated mode returns the form to its interactive parent. Autopilot answers do not prove human approval.
Delegated steps return `USER_INPUT_REQUIRED` forms for the interactive parent.
Never enable experimental skill `context: fork` or infer eligibility from labels.

## Entry Contract

For explicit WAF-only work select `workflow_mode=assessment` using
[standalone assessment](standalone-assessment.md), not the numeric delivery entry/output map below.
Evidence-only has no Requirements predecessor; requirements-led captures known business context.
Scope/access authorization starts the route; report, mandatory diagram and cost report are reviewed
before one final acceptance. Resume an accepted assessment as terminal, never Requirements or Governance.
Existing projects need explicit adoption; preserve all prior review allowance and approvals.

Input: explicit requested operation, project, and any supplied scope or revision request.
If no operation is supplied, ask which operation; do not infer authorization.
Require a project except for `resume`; if absent for resume, follow [Resume](#resume)
to discover candidates before looking up project state. A supplied project needs
no reconfirmation. Unsupported operations stop for clarification; Git commit and
debug-log export retain their separate manual Host commands.
For a fresh workflow, use the already selected `APEX` agent, or request that selection
only when another role is active and cannot perform the required routing.
For a direct step start, select
that step's owner and validate its graph prerequisites first. Selection is not
approval to skip prior steps or gates.

Recover missing current [coordination guidance](../../../com.github.copilot/agents/apex.agent.md)
and the graph-selected owner's contract before delegation; reuse them when already available.
Pass their phase scope and completion criteria, not only filenames. A research/draft slice is not a full-phase handoff.

Read [the workflow engine](../SKILL.md), then use
`apex_session(action="show", args=["<project>", "--json"], workspace=<absWorkspace>)` for current state. Recover an empty or failed
lookup from existing handoff and artifact evidence; do not reset prior work or
read/write session-state JSON directly. Refresh missing/stale required inputs.
Artifact numbering never proves completion, reviews, or human approval.
Consult current `effective_reviews` and applicable `gate_readiness` as well as historical step status.
Changed review guidance can stale an otherwise unchanged artifact: return it to its owner without
restamping hashes, automatically reopening steps or spending another review allowance.

Use the [workflow graph](../templates/workflow-graph.json) and current owner body
as the execution authority. The following is an entry/output map, not a second
step-routing graph. Preserve upstream decisions, live governance precedence,
SKU manifest authority, required templates, bounded retries, and approval gates.

| Operation | Exact Owner | Required Inputs | Outputs |
| --- | --- | --- | --- |
| fresh or resume | `APEX` | Project required for fresh; optional project/candidates for resume; existing handoff/state evidence | Status and applicable approval gate or exact human handoff |
| requirements | `Requirements` | Workload and project; current partial discovery when resuming | `01-requirements.md`, `sku-manifest.{json,md}` revision 1, review evidence |
| architecture | `Architect` | Approved `01-requirements.md`, SKU manifest, budget and non-functional targets | `02-architecture-assessment.md`, `03-des-cost-estimate.md`, updated SKU manifest, separate comprehensive and cost-feasibility reviews |
| design | `Design` | Approved architecture and explicit optional-step choice | `03-des-diagram.{py,png,svg}`, cost chart, `03-des-adr-*.md`, or recorded skip |
| governance | `Governance` | Subscription, architecture, current SKU manifest | `04-governance-constraints.{md,json}`, governance-reconciliation evidence when applicable |
| plan | `IaC Planner` | Approved architecture, governance constraints, SKU manifest, IaC choice | `04-implementation-plan.md`, dependency/runtime diagrams, reconciled SKU manifest, mandatory review |
| bicep-codegen | `apex:codegen` | Approved plan and readiness evidence; Bicep track | `infra/bicep/{project}/`, `05-implementation-reference.md`, required `05-iac-handoff.json` |
| terraform-codegen | `apex:codegen` | Approved plan and readiness evidence; Terraform track | `infra/terraform/{project}/`, `05-implementation-reference.md`, required `05-iac-handoff.json` |
| bicep-deploy | `apex:deploy` | Validated Bicep, target/authentication, preview and explicit apply approval | Preview evidence, deployed-state verification, `06-deployment-summary.md` |
| terraform-deploy | `apex:deploy` | Validated Terraform/backend, target/authentication, saved plan and explicit apply approval | Applied plan evidence, deployed-state verification, `06-deployment-summary.md` |
| as-built | `As-Built` | Deployment summary and required predecessor artifacts; observed deployment state | Full `07-*.md` suite and project README |
| diagnose | `azure-diagnostics` | Confirmed target, symptom, subscription, per-command approval | `08-resource-health-report.md`, severity-tagged findings and proposed remediation |
| challenge | `rubber-duck` | Existing artifact path, explicit/detected type, current review context | Canonically resolved `findings_path`, `decisions_path`, user-authorized accepted fixes, and apply summary |

Artifacts without another prefix are under `agent-output/{project}/`. Use the
owner's current file contracts for concrete filenames, schema, and H2 structure.
Update state only through `apex-recall`; a start command never marks a step done.

## Startup continuation

Distinguish initialization-only from start/new-project intent.
An initialization-only request may return after creating/verifying the session record.
An explicit start/new-project request in the selected Orchestrator continues into a bounded native
`Requirements` task, then parent-mediated discovery questions, without another role-selection gate.
An existing record with Step 1 pending is resumed, not reinitialized or force-overwritten.
Missing workload details require discovery, not a synthetic completed requirements document.
Report the actual session-state write; template defaults are proposals, not confirmed user decisions.

## Activities And Stop Rules

- Requirements uses the owner's structured discovery, preserves partial answers
  on resume, and records user SKU pins without inventing sizing decisions.
- Architecture requires both comprehensive and independent cost-feasibility
  review. Complexity alone never enables deep review; use explicit opt-in only.
- Design remains optional. Review runs only when ADRs were produced and
  `decisions.review_depth == "deep"` or the user explicitly requested review.
  Review findings are informational for Step 3, not authority to change architecture.
  Log execution failures through `apex_session(action="finding")` and return them to the interactive
  parent. Challenger is optional manual recovery. Missing/empty output permits exactly one identical-input retry; missing
  capability blocks immediately. Never treat an execution failure as completed review findings.
- Governance discovers real effective policy, including inherited assignments;
  do not synthesize policies when authentication or discovery fails. Its SKU
  input is read-only. Unresolved conflicts block planning.
- Planning requires its comprehensive review in every complexity mode.
  Preserve plan-readiness and SKU `requires[]` reconciliation before CodeGen.
- CodeGen follows the one-file generation/validation cadence. Use current policy
  tags and security defaults, not deprecated prompt copies. Do not edit frozen
  upstream inputs. Code review is opt-in; lint/build failures remain blocking.
- Deployment preserves policy precheck, reviewed preview, explicit apply
  approval, separate destructive-change confirmation, and circuit-breaker
  limits. A preview is not an approval. Quota/region/SKU substitutions require
  escalation; never silently rewrite upstream decisions. Verify health before
  completion.
- As-built emits the full template suite, labels any unavailable observed state,
  and performs bidirectional SKU drift checks; never claim unverified deployment.
- Diagnosis is read-only until remediation is separately approved. Missing
  target, RBAC, telemetry, or authentication blocks unsupported conclusions.
- Challenger runs the Per-Finding Decision Protocol and applies only Accepted
  fixes to the challenged artifact on `Revise (apply Accepted findings)`.
  Preserve read-only requests, plan locks, upstream ownership, and required
  re-review after changes; never patch worker-owned findings. Return the resolved
  findings and decisions paths with the apply summary. Missing or stale evidence
  and unresolved `must_fix` findings cannot become an approval.

Return output paths, checks and their actual results, unresolved blockers, and
the applicable human gate or handoff. Use the graph's completion rules and
existing review evidence; never create an inline substitute for an independent
review. A blocked worker uses the [execution contract](execution-subagent.md).

## Resume

Use the active `APEX` agent, requesting selection only if another role is actually active, then follow its
[coordination guidance](../../../com.github.copilot/agents/apex.agent.md)
procedure. Run `apex_session(action="handoff", args=["<project>", "--json"], workspace=<absWorkspace>)` first to deterministically resolve the active project
(when unambiguous), `active_step`, `next_owner`, `checkpoint`, `frozen_artifacts`, and `settled_material_input_ids`,
followed by `apex_session(action="show", args=["<project>", "--json"], workspace=<absWorkspace>)`. Use an explicit or auto-selected single active project without
reconfirmation; ask only when `apex_session(action="handoff")` reports `AMBIGUOUS_PROJECT`. Empty recall is not permission
to start fresh. Reconcile handoff, checkpoints, reviews and approvals before advancing.
Recorded session state is authoritative for step status; `00-handoff.md` and `README.md` can lag an interrupted
closure, so refresh them instead of treating a stale pending note as an incomplete step.
For a delivery `BLOCKED` handoff, follow `next_action` and its actual affected prerequisite owners rather than
delegating a formal downstream phase as if historical completion proved current readiness.
Use the [complete-stage work package](practical-workflow.md#complete-stage-work-package):
reuse existing recovery authority or batch genuinely missing scope and bounded review extensions into one form.
An existing consumed cycle is never renewed by resume. Restore/finalize inputs first and spend only necessary,
actually granted reviews. Keep approved upstream inputs read-only unless their own owner has explicit recovery scope.
Already-authorized preliminary/owned recovery may continue; `BLOCKED` does not demand reinitialization or a new role check.
When the current step is already `in_progress` (for example after an atomic `transition` to a `phase_*_handoff`
checkpoint) and its upstream prerequisites are `complete` and `current`, immediately dispatch `next_owner` for the
active step without asking another intermediate gate. Otherwise present recovered status and the applicable human gate.
When pausing at an ordinary boundary, retain the canonical one-line resume copy block.
For a real blocker, first name the actual next owner decision/capability and unresolved bounds; any role-required
resume copy block is navigation only, not a claim that repeating it supplies permission or clears the blocker.

## Harness Acceptance

Native custom-agent acceptance remains unverified. Static tests prove source
contracts and names, not discovery, worker identity,
tool enforcement, or runtime handoff behavior. Test SDK fresh/resume/revision on both
IaC tracks, unavailable owners/tools, approval stops, and missing review/input
recovery manually. Do not claim successful native execution from these files.
