---
applyTo: "**/sku-manifest.{md,json}"
description: "Authoring rules for the SKU Manifest artifact (sku-manifest-v1)"
---

# SKU Manifest Authoring Rules

`agent-output/{project}/sku-manifest.{json,md}` is the single source of
truth for creative SKU decisions across environments and regions. The
JSON is canonical; the markdown is a rendering for human review.

Schema: `server/schemas/sku-manifest.schema.json`
Validators: `apex_cost(action="validate_sku_manifest")` + `apex_iac(action="validate_contract_consistency")`
Templates: `templates/sku-manifest.template.{md,json}` (under `apex-azure-artifacts`)
Tooling details (coverage rules, legacy opt-out, governance allowlist projection, pricing TTLs,
multi-stamp manifests, MD/JSON sync enforcement):
[`sku-manifest-details.md`](../sku-manifest-details.md)

## Scope — what belongs in `services[]`

**In scope** (creative SKU decisions only):

- App Service Plans / Web Apps / Function Apps
- Virtual Machines / VM Scale Sets (VMSS)
- SQL Database / Managed Instance
- Cosmos DB accounts and containers (where throughput is a SKU)
- AKS node pools (per-pool VM SKU)
- Redis Cache
- API Management
- Application Gateway
- Storage Account replication tier (LRS/ZRS/GRS/RA-GRS)

**Out of scope — never add to `services[]`** (the explicit exclude list):

- Bandwidth / egress
- Log Analytics workspaces
- Virtual networks, subnets, NSGs, route tables
- Public IP addresses
- Diagnostic settings
- Resource groups, management groups, subscriptions
- Action Groups, Budgets, Policy assignments

These remain documented in `02-architecture-assessment.md` prose or in
the implementation plan narrative. The coverage validator
(`validate:sku-iac-coverage`) treats SKU literals in these resource
categories as legitimate non-manifest entries.

## Revision Rules

`revisions[]` is append-only metadata about git commits / apex-recall
checkpoints — **not** a free-form changelog.

- `rev` starts at 1 and increases monotonically.
- `current_revision` always equals the max `revisions[].rev`.
- Each service's `last_modified_rev` must reference an existing
  revision.
- `commit_sha` is stamped post-commit by
  `tools/scripts/stamp-sku-manifest-commit.mjs` (wired via
  `lefthook.yml post-commit`).
- `apex_recall_checkpoint` is set by the writer before commit. Pattern:
  `{project}:{step}:{sub_step}`.

## Source Provenance

`services[].source` is one of:

- `user-pin` — Step 1 (Requirements). Captured via the mandatory Phase 3j
  SKU/sizing preference elicitation (see
  [Mandatory Elicitation at Step 1](#mandatory-elicitation-at-step-1)).
  At rev 1, with only Step 1 revision metadata, record only the explicit lock
  (for example `size: "LRS"` for a replication-only pin) and known constraints.
  Omit unknown IaC logical names, capacity, zoning, regions, SLA and commitment;
  never invent them to pass validation. Supplied fields must still be valid.
  Later revisions and non-Step-1 manifests require complete configuration.
  Architecture fills the missing configuration while preserving the original lock
  and `source_step: "1"`; unknown capacity/commitment cannot become pricing defaults.
  Never auto-change the lock. If a planner/deploy step
  needs to alter a user-pin SKU, escalate to Architect via the
  `step-N → step-2` return edge.
- `architect-derived` — Step 2 (Architecture). Chosen by `Architect`
  from priced `candidate_sets[]`. May be revised at Step 4 (Planner)
  for governance reconciliation; revision keeps `source: architect-derived`.
- `observed-current` — Step 1 existing-workload intake, with `source_step: "1"`
  and required `observed_sku`. Set `size` to the observed SKU initially.
  Omit unobserved capacity, zoning, commitment, regions, SLA target and IaC logical names;
  omission means unknown, not one instance, no zones or on-demand. Pricing requires explicit
  quantity/commitment evidence. Architect-derived and deploy-substitute entries retain
  complete configuration requirements.
  This is evidence, **not a lock**: Architect may recommend a new `size` and
  change `source` to `architect-derived`, preserving `observed_sku` and the
  original `source_step`. Explicit `user-pin` choices remain locks.
- `deploy-substitute` — Step 6 (Deploy). Substituted by `07b`/`07t`
  during the block-with-escalation pre-flight when quota/region capacity
  forces a change. Always paired with an entry in
  `decisions.sku_overrides[]`.

`source_step` records when the entry was first created.

## Subscription and Stamp Attribution

Optional `subscriptions[]` entries require unique logical `id` and a `display_name`,
with optional Azure GUID `subscription_id` (unique ignoring case) and `role`
(`hub`, `spoke`, `shared`, `data`, `management`, `workload`). Display names need not be unique.
These are topology metadata, not subscription resources in `services[]`.

Set `services[].subscription` for a service deployed in one subscription.
For cross-subscription deployments, omit that field and set `stamps[].subscription`.
Every reference must resolve to `subscriptions[].id`; GUIDs are not references.
Every stamp expands every service, so simultaneous service/stamp attribution must agree;
service attribution does not filter stamps. Environment/service overrides cannot change subscription.
Cost lines use `stamp?.subscription ?? service.subscription ?? null`.
Manifests without subscriptions remain valid; unknown attribution stays unknown.

Re-render markdown after changing JSON. Optional `## Subscriptions` and `## Stamps`
show deployment context; `Observed SKU` compares intake evidence against recommended `size`,
distinct from Step 7 `actual_sku`.

## Lifecycle (per `00-session-state.json` `decisions.sku_manifest_status`)

| Status      | Set by            | Meaning                                                                                                |
| ----------- | ----------------- | ------------------------------------------------------------------------------------------------------ |
| (empty)     | —                 | Manifest not yet created                                                                               |
| `draft`     | `Requirements` | Rev 1 records user pins / observed-current inventory. Phase 3j complete for implementation planning, or assessment-only observed evidence recorded. |
| `reviewed`  | `Architect`    | Rev 2 written with architect-derived entries                                                           |
| `locked`    | `IaC Planner`  | Rev 3 reconciled with governance findings                                                              |
| `deploying` | `07b`/`07t`       | Pre-flight quota/region check started                                                                  |
| `deployed`  | `07b`/`07t`       | Deployment succeeded                                                                                   |
| `drift`     | `As-Built`     | `actual_sku` differs from planned `size`                                                               |

## Mandatory Elicitation at Step 1

`Requirements` MUST elicit SKU and sizing preferences from the user
for implementation-planning projects, regardless of complexity, workload pattern, or whether
the user has any pins. Existing-workload Assessment scenarios skip future SKU/commitment elicitation:
the manifest records evidence-backed current SKUs as `observed-current`, and the Architect assesses or
recommends without converting silence into a preference. An empty `services[]` is valid for an assessment
when no creative SKU is observed or in scope; no `sku_preferences_captured` flag is required for that path.
Explicit preferences or "no preference" supplied in the brief satisfy
their applicable classes; never reconfirm them or infer unanswered preferences.
Ask only for missing/conflicting classes via the Phase 3j batched `ask_user` call defined in
[`service-class-menu.md` § 3j](../../../apex-azure-defaults/references/service-class-menu.md#3j-sku-and-sizing-preferences-mandatory-for-implementation-planning).

Outcomes:

- Any **Pinned SKU/size** or **Tier floor** answer is written to
  `services[]` with `source: "user-pin"`, `source_step: "1"`,
  `last_modified_rev: 1`. Tier floors land in `notes` plus a
  representative `size`.
- **No preference** answers do not create manifest entries; Architect
  fills them in at Step 2 with `source: "architect-derived"`.
- After Phase 3j completes (regardless of pin count), the writer records
  `decisions.sku_preferences_captured = true` via
  `apex_session(action="decide")`. This flag distinguishes "user opted out of every
  pin" (valid) from "agent skipped the elicitation" (validator-blocked).

For implementation planning, an empty `services[]` at rev 1 is valid **only** when
`decisions.sku_preferences_captured = true` is set. Assessment-only observed manifests do not require this
preference flag. The validator may be
tightened to enforce this; until then, missing flags trigger a WARN.

## Block-with-Escalation Pattern (Step 6)

When a pre-flight quota or SKU availability check fails (`RESTRICTED`,
`NOT_OFFERED` or insufficient quota, per the
[SKU availability](../../../apex-azure-quotas/references/sku-availability.md)
status contract):

1. Surface to human via the orchestrator. Include only substitutes that are
   `AVAILABLE` with sufficient quota, from the `apex-azure-quotas` skill.
2. Human responds with one of four `sku_conflict_resolution` enum
   values:
   - `revert_to_plan` — restart deploy with original SKU after quota fix
   - `accept_substitute` — accept the substitute SKU
   - `change_region` — redeploy to a different region
   - `abort` — abandon the deployment
3. After **N=3** orchestrator round-trips with no acceptable substitute,
   surface `abort` as an explicit option to break deadlock.
4. On resolution, append one entry to `decisions.sku_overrides[]`
   (array — never dynamic keys) and write a new manifest revision with
   `source: "deploy-substitute"`.

## Feature Requirements (`requires[]`)

`services[].requires[]` lists feature dependencies the SKU must
support. Cross-checked at Step 4 by `IaC Planner`. Common entries:

- `vnet-integration` — App Service ≥ Standard (S1+); not on Basic.
- `private-endpoints` — Storage Account GPv2 (not v1); SQL DB ≥ Standard.
- `managed-identity` — supported by most modern Azure services; flag
  legacy SKUs that don't.
- `zone-redundant` — requires `zonal: true` and region with AZ support.
- `customer-managed-keys` — premium tiers only on most services.

Unmet `requires[]` → `must_fix` finding at Step 4 adversarial review.

## Per-Environment Overrides

`services[].environment_overrides.{env}` is a **sparse map**. Include
only fields that differ from the base entry. Common patterns:

- `dev`: smaller `size`, `capacity.mode: "fixed"`, `zonal: false`,
  `commitment: { type: "on-demand" }` (no reserved capacity).
- `test`: usually identical to dev or one tier up.
- `prod`: matches base entry (no override needed) OR upgrades
  `commitment` to a reserved instance.

The `environments[]` top-level set is the allowlist. Override keys
outside this set are a validator error. Optional `stamps[]` (per-tenant or per-region
overlays) follow the multi-stamp rules in the tooling reference.

## Derived Fields and Coverage

- `sku_allowlist_snapshot` is written by `node "$PLUGIN_ROOT/server/scripts/derive-sku-allowlist.mjs" <project>`
  (run by `Governance`); never hand-edit it. `services[].size` must satisfy it.
- Pricing fields (`cost_estimate_monthly_usd`, `cost_estimated_at`) are written by
  `cost-estimate-subagent`; stale pricing or manifests produce validator warnings.
- `validate:sku-iac-coverage` is hard-fail in both directions (manifest ↔ IaC, including
  AVM default SKUs); only the exclude list above is exempt.

## MD ↔ JSON Sync

Agents write **JSON only**; `sku-manifest.md` is a deterministic rendering by
`tools/scripts/render-sku-manifest-md.mjs` and hand edits are overwritten. After any rev-N
JSON mutation (Architect at Step 2, Planner at Step 4, Deploy at Step 6, As-Built at Step 7),
run `node "$PLUGIN_ROOT/server/scripts/render-sku-manifest-md.mjs" <project>` and stage the MD in the same
commit. Pre-commit, validator and CI sync checks are described in the tooling reference.

## Anti-Patterns

| Don't                                                | Do                                                  |
| ---------------------------------------------------- | --------------------------------------------------- |
| Type SKU prices into `02-architecture-assessment.md` | Let `cost-estimate-subagent` writeback prices       |
| Add bandwidth / Log Analytics / NSG to `services[]`  | Document them in plan narrative                     |
| Mutate `source: "user-pin"` entries downstream       | Escalate to Architect via the step-2 return edge    |
| Use dynamic keys like `sku_overrides.app_plan_web`   | Use the array form `sku_overrides[]`                |
| Re-derive SKUs from plan prose in CodeGen agents     | Read `sku-manifest.json` programmatically           |
| Edit `revisions[]` to "fix" history                  | Append a new revision documenting the correction    |
| Skip the coverage validator on a legacy project      | Drop a `.sku-manifest.skip` sentinel with a short reason until migrated |
| Hand-edit `sku_allowlist_snapshot`                   | Re-run `derive-sku-allowlist.mjs`                   |
