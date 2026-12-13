# `apex-recall` Decision Keys Registry

> Canonical list of valid `decisions.<key>` values written by
> `apex-recall decide --key <k> --value <v>`. New keys are added here
> first; the validator `tools/scripts/validate-decision-keys.mjs`
> rejects any `apex-recall decide --key` call in an agent file whose
> key is absent from this registry.

## Phase I of the nordic-foods lessons plan

This registry was introduced to prevent silent typos and forked key
namespaces across agents. Before this registry, decision keys were
free-form strings — a typo (`sku_confirmation_satus`) would write
silently and never read back. The lint catches that at PR time.

## Backward compatibility / migration policy

**Behavioural changes introduced by the nordic-foods lessons plan
apply only to projects whose Step 1 starts after the plan is merged.**
In-flight projects (those with `current_step > 0` at merge time)
continue with their existing gates to avoid mid-stream surprises. New
decision keys are backward-compatible: agents treat absent keys as
"default behaviour".

Specifically:

- Projects whose `00-session-state.json` was created **before** the
  merge commit of this plan continue with the old gates (no SKU
  confirmation, no budget gate, old 3-question governance Phase 2.7,
  etc.). The agents detect this by checking session-state `created` /
  `updated` timestamps against the merge commit date.
- Projects created **after** merge use the new gates from Step 1.
- The migration is one-way; in-flight projects do not retroactively
  acquire the new gates.

## Canonical key registry

### Workflow routing keys

| Key             | Valid values                                                                                    | Default behaviour if absent     | Set by          | Read by                                             |
| --------------- | ----------------------------------------------------------------------------------------------- | ------------------------------- | --------------- | --------------------------------------------------- |
| `iac_tool`          | `Bicep` \| `Terraform`                                                                          | Orchestrator prompts the user   | APEX                                 | IaC Planner, CodeGen, Deploy                        |
| `workflow_contract` | `practical-v1` \| `legacy`                                                                      | `legacy` (existing projects)    | `apex-recall init`, APEX             | All workflow agents                                 |
| `policy_evidence_contract` | `corp-policy-v1` | Legacy evidence rules until explicit source choice | New delivery init; `policy-source` | Architecture and implementation gates |
| `workflow_mode` | `assessment` | Existing numeric delivery workflow | Recall assessment start/adopt from explicit scope approval | Profile routing, terminal handoff and assessment readiness |
| `region`            | Azure region ID (e.g. `swedencentral`)                                                          | `swedencentral`                 | Requirements                         | All Azure-resource-emitting agents                  |
| `complexity`        | `simple` \| `standard` \| `complex`                                                             | `standard`                      | APEX, Requirements                   | Challenger lens selection                           |
| `review_depth`      | `default` \| `deep`                                                                             | `default` (single-pass reviews) | APEX                                 | All adversarial review invocations                  |
| `assessment_exit` | `assessment_only` \| `implementation` | Strict implementation prerequisites; no implicit assessment-only waiver | Architect, APEX from actual owner choice | Recall completion; policy feasibility |
| `assessment_cost_status` | `not_assessed` | Normal pricing gate applies | Architect when no evidence is priceable | Recall validates the NOT_ASSESSED contract; both independent reviews remain |
| `governance_depth`  | `light` \| `full`                                                                               | `light`                         | APEX                                 | Governance, IaC Planner                             |
| `identity_resolution` | `auto` \| `manual`                                                                            | `auto`                          | APEX                                 | IaC Planner, CodeGen                                |
| `diagnostics_strategy` | `avm` \| `module` \| `auto`                                                                  | `auto`                          | APEX                                 | CodeGen                                             |
| `skip_design`       | `true` \| `false`                                                                               | `false` (Design runs)           | APEX                                 | Architect approval gate routing message             |
| `compliance`        | string (e.g. `GDPR`, `none`, or framework list)                                                 | `""`                            | Requirements                         | Architect, Governance, IaC Planner                  |
| `budget`            | string (e.g. `1000 USD/month`)                                                                  | `""`                            | Requirements                         | Architect, IaC Planner                              |
| `architecture_pattern` | string (e.g. `N-Tier`, `Hub-Spoke`)                                                          | `""`                            | Architect                            | Design, IaC Planner                                 |
| `challenger_skip`   | list of `{step, reason, recorded}`                                                              | n/a (no skips)                  | apex-recall (`--allow-missing-challenger`) | Audit only                                    |
| `order_overrides`   | list of `{step, problem, reason, recorded}`                                                     | n/a (no overrides)              | apex-recall (`--allow-out-of-order`) | Audit only                                          |
| `relational_db`     | `azure-sql` \| `postgresql-flex` \| `mysql-flex` \| `sql-managed-instance` \| `none` \| `other` | n/a (Phase 3d question)         | Requirements                         | Architect (SKU), IaC Planner, CodeGen               |

### Policy-source material inputs

Policy-source material inputs use the existing scoped ledger, not generic decision strings:
`policy_source.value` is `{kind: "assumed-corp", sha256: "<shared-file-hash>"}` or `{kind: "tenant"}`.
Private `azure_read_scope.value` contains `scope_ref`, `scope_sha256` and
`policy_read_scope: "subscription-and-inherited"`; actual identifiers and native consent stay in the managed private store.
See `$PLUGIN_ROOT/skills/apex-azure-governance-discovery/references/policy-source.md`.

### Challenger-loop keys (Legacy Workflow Only)

Per-step counters + override flags for legacy projects (`practical-v1` uses cycle-scoped allowances in `apex.agent.md`).
The `<step>` suffix is the step identifier (`1`, `2`, `3_5`, `4`).

| Key                             | Valid values                      | Default behaviour if absent                                 | Set by | Read by |
| ------------------------------- | --------------------------------- | ----------------------------------------------------------- | ------ | ------- |
| `challenger_invocations_<step>` | integer ≥ 0                       | `0` (no challenger pass yet for step)                       | APEX   | APEX    |
| `challenger_override_<step>`    | `true` \| `false`                 | `false` (no override authorised)                            | APEX   | APEX    |
| `challenger_decision_<step>`    | `accept` \| `override` \| `abort` | n/a (only set when the ceiling-recovery askQuestions fires) | APEX   | APEX    |

### Step 2 (Architecture) keys — new in this plan

| Key                       | Valid values                                                              | Default behaviour if absent        | Set by          | Read by                                  |
| ------------------------- | ------------------------------------------------------------------------- | ---------------------------------- | --------------- | ---------------------------------------- |
| `sku_confirmation_status` | `approved` \| `revising` | Architect raises 6a for implementation planning; Assessment skips | Architect | Architect pricing precondition |
| `budget_cap_known`        | `true` \| `false` | `false` (Assessment skips; implementation planning applies 9a) | Requirements | Architect step 9a budget gate |
| `budget_decision`         | `approve_overage` \| `revise_sku` \| `revise_reqs`                        | n/a (only set when 9a fires)       | Architect    | Architect routing                     |
| `budget_revise_count`     | integer 0..3                                                              | `0`                                | Architect    | Architect 3-iteration cap             |
| `cost_feasibility_review` | `run` \| `skip`                                                           | n/a (only set after lens decision) | Architect    | Architect challenger invocation       |
| `sku_manifest_status`     | `draft` \| `reviewed` \| `locked` \| `deploying` \| `deployed` \| `drift` | n/a                                | various         | 05/06/07 agents                          |
| `sku_manifest_revision`   | integer ≥ 1                                                               | `1`                                | various         | sku-manifest validators                  |
| `sku_preferences_captured`| `true` \| `false`                                                         | `false` (elicitation skipped; not required for Assessment) | Requirements | Architect, sku-manifest validators    |

### Step 3 (Design) keys — new in this plan

| Key            | Valid values                   | Default behaviour if absent          | Set by    | Read by                                             |
| -------------- | ------------------------------ | ------------------------------------ | --------- | --------------------------------------------------- |
| `design_scope` | `diagrams` \| `adrs` \| `both` | Design Phase 00 gate raises question | Design | Design workflow routing (Phase 0 + Sections 1/2) |
| `diagram_tool` | `python`                       | Recorded for diagram generation      | Design | Design workflow routing                          |

### Step 3.5 (Governance) keys

| Key                 | Valid values                                       | Default behaviour if absent | Set by         | Read by         |
| ------------------- | -------------------------------------------------- | --------------------------- | -------------- | --------------- |
| `governance_status` | `discovered` \| `pending_resolution` \| `complete` | n/a                         | Governance | IaC Planner  |
| `tag_strategy`      | `policy` \| `greenfield-lowercase-9tag`            | `policy` (live discovery)   | Governance | CodeGen      |

### Step 4 (IaC Plan) keys

| Key                    | Valid values                                                                 | Default behaviour if absent | Set by                         | Read by                                |
| ---------------------- | ---------------------------------------------------------------------------- | --------------------------- | ------------------------------ | -------------------------------------- |
| `discovery_signature`  | string (commit-sha-like fingerprint of governance JSON)                      | n/a                         | IaC Planner, Governance        | IaC Planner, Governance                |
| `deployment_note`      | free-form text (e.g. quota workaround, region rationale)                     | n/a                         | IaC Planner                    | Deploy, As-Built                       |
| `identity_model`       | `managed-identity` \| `service-principal` \| `workload-identity` \| `hybrid` | n/a                         | IaC Planner                    | CodeGen, Deploy                        |
| `public_edge_auth`     | `entra-only` \| `app-gateway-waf` \| `front-door` \| `apim` \| `none`        | n/a                         | IaC Planner                    | CodeGen                                |
| `script_runtime_image` | container image ref (e.g. `mcr.microsoft.com/azure-cli:2.x`)                 | n/a                         | IaC Planner                    | CodeGen (deployment scripts)           |
| `az_posture`           | `private-only` \| `hybrid` \| `public-restricted`                            | n/a                         | IaC Planner                    | CodeGen, Governance review             |
| `plan_status`          | `APPROVED` \| `EXCEPTION_AUTHORIZED` \| `SUPERSEDED`                         | n/a (plan not approved)     | IaC Planner, apex-recall       | CodeGen                                |

### Step 6 (Deploy) keys

| Key                       | Valid values                                                          | Default behaviour if absent | Set by         | Read by         |
| ------------------------- | --------------------------------------------------------------------- | --------------------------- | -------------- | --------------- |
| `deployment_strategy`     | `single` \| `phased` \| `azd_provision` \| `az_deployment` \| `terraform_apply` | `single`          | APEX, Deploy   | Deploy, As-Built |
| `sku_conflict_resolution` | `revert_to_plan` \| `accept_substitute` \| `change_region` \| `abort` | n/a (per-conflict)          | APEX           | Deploy          |
| `sku_overrides`           | list of `{service_id, original_sku, substitute_sku, reason, recorded}` | n/a (no overrides)         | Deploy         | As-Built, sku-manifest validators |
| `governance_trace`        | `PASSED` or `FAILED: <reason>` (L0 to L3 attestation result)          | n/a                         | Deploy         | validate-governance-trace |
| `governance_override`     | free-form reason recorded by a human                                  | n/a (no override)           | Human via agent | validate-governance-trace |

### Cost monitoring baseline keys

Owned by `$PLUGIN_ROOT/skills/apex-azure-defaults/references/cost-alerts-baseline.md`.
All keys are emitted by Planner Phase 4 (or Requirements for the
two user-facing keys) and consumed by CodeGen Wave 4.

| Key                         | Valid values                                            | Default behaviour if absent                           | Set by                           | Read by            |
| --------------------------- | ------------------------------------------------------- | ----------------------------------------------------- | -------------------------------- | ------------------ |
| `cost_monitoring_scope`     | `rg` \| `sub` \| `mg`                                   | Planner derives from deployment topology              | IaC Planner                      | CodeGen            |
| `cost_action_group_mode`    | `create` \| `existing`                                  | Planner runs preflight `az monitor action-group show` | IaC Planner                      | CodeGen            |
| `existing_action_group_id`  | Azure resource ID (string)                              | n/a (required only when mode = `existing`)            | IaC Planner                      | CodeGen            |
| `action_group_short_name`   | string ≤12 chars                                        | `cost${suffix}`                                       | Requirements (optional override) | CodeGen            |
| `cost_alert_emails`         | list of email addresses                                 | `[<git config user.email>]`                           | Requirements                     | CodeGen, Architect |
| `cost_monitoring_mode`      | `enforced` \| `minimal` \| `deferred`                   | `enforced` (prod); prompted in non-prod               | Requirements                     | IaC Planner, CodeGen |
| `cost_monitoring_exception` | object `{ rationale: string, expiry_date: YYYY-MM-DD }` | n/a (required only when mode = `deferred`)            | Requirements / IaC Planner       | rubber-duck (D-7)  |

### VNet planning keys (Architect Phase 6b)

Owned by `$PLUGIN_ROOT/skills/apex-azure-defaults/references/vnet-planning.md`.
Emitted by Architect Phase 6b when the trigger contract holds
(any `services[].requires[] ∈ {vnet-integration, private-endpoints}`
OR any `services[].service_name` in the vnet-attached whitelist).
Consumed by IaC Planner, CodeGen, and Governance.

| Key                   | Valid values                                            | Default behaviour if absent                         | Set by    | Read by                              |
| --------------------- | ------------------------------------------------------- | --------------------------------------------------- | --------- | ------------------------------------ |
| `vnet_planning_mode`  | `guided` \| `fast` \| `deferred`                        | `guided`                                            | Architect | Architect Phase 6b, Governance, IaC Planner, CodeGen |
| `vnet_mode`           | `create-new` \| `use-existing`                          | n/a (required when gate fires)                      | Architect | IaC Planner, CodeGen                 |
| `existing_vnet_id`    | Azure resource ID (string)                              | n/a (required when `vnet_mode = use-existing`)      | Architect | IaC Planner, CodeGen                 |
| `vnet_address_space`  | CIDR string (e.g. `10.0.0.0/16`)                        | `10.0.0.0/16` (greenfield)                          | Architect | IaC Planner, CodeGen, Governance     |
| `subnet_plan`         | JSON array conforming to `$PLUGIN_ROOT/server/schemas/subnet-plan.schema.json` | n/a (gate emits placeholder `[]` in `deferred`) | Architect | IaC Planner, CodeGen, Governance     |
| `vnet_plan_decision`  | `confirmed` \| `edited` \| `deferred`                   | n/a (only set after gate fires)                     | Architect | IaC Planner, Governance, rubber-duck |

`validate:decision-keys` loads `subnet-plan.schema.json` and validates
any project's `decisions.subnet_plan` against it; a soft warning fires
when the trigger contract holds but `subnet_plan` is absent.

### Free-form decision-log entries

The `apex-recall decide --decision "<text>" --rationale "<why>"` form
records a free-form decision-log entry (no `--key` flag). These are
**not** keys and are exempt from this registry.

## Validator

`tools/scripts/validate-decision-keys.mjs` greps every `.agent.md` file
for `apex-recall decide --key <k>` patterns and asserts that `<k>`
appears in this registry. New keys MUST be added here before being
used in an agent file. Run via `npm run validate:decision-keys` (wired
into `npm run validate:all` and `lefthook`).
