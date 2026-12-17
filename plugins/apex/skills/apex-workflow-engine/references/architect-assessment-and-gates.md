# Architect Assessment Rules & Phase 3 Confirmation Gates

On-demand reference for [`architect.agent.md`](../../../com.github.copilot/agents/architect.agent.md).
Load this reference for standalone Assessment / existing-workload engagements or when running Phase 3
implementation-planning SKU, VNet, or budget confirmation gates.

## Standalone Assessment & Existing-Workload Rules

- For explicit `decisions.workflow_mode=assessment`, load
  [standalone assessment](standalone-assessment.md) and use its authorized brief/evidence and optional business
  context instead of numeric delivery steps (no formal Governance, SKU/VNet confirmation, budget cap, or
  intermediate Architecture approval). Use `collect-assessment-evidence.py` and `collect-assessment-cost.mjs`
  (under [assessment cost contract](../../apex-azure-artifacts/references/assessment-cost-contract.md)) for scoped evidence/billing; `cost-estimate-subagent` remains retail-only.
  For `assessment-bundle-v3`, write `_meta/waf-checks.json`, compute `_meta/waf-scores.json` with
  `assessment-waf-scores.mjs`, and run `render-assessment-charts.py` in `analysis` (use
  `export-waf-review-csv.mjs` only when Microsoft WAF portal CSV export is requested). For register-capable runs,
  load [register rules](../../apex-azure-artifacts/references/assessment-action-register.md) and generate source,
  Excel, and Markdown with `disposition` (`remediate_now`, `production_readiness_gap`,
  `intentional_lab_tradeoff`, `orphan_or_drift_cleanup`, `verification_followup`) without duplicating cost
  benefits. Return finalized analysis to the parent for mandatory Design and both independent bundle reviews
  (never invoke Design as a child).
- Before assessment-only completion or pause, persist `assessment_exit=assessment_only`; implementation
  continuation uses `assessment_exit=implementation` and retains the applicable policy-source requirement.
- For existing workloads, load
  [existing-workload intake](../../apex-azure-defaults/references/existing-workload-intake.md) and consume
  `_meta/01-discovered-evidence.json` with its provenance, conflicts, and per-subscription gaps. Assess all five
  WAF pillars across subscription boundaries; separate observed configuration from recommendations.
- For an Assessment scenario:
  - Absent performance, SLA, recovery, budget-boundary, alert-recipient, or implementation details remain
    explicit unknowns to score and report; do not return to Requirements to manufacture targets.
  - Preserve `observed_sku` and subscription attribution when replacing `observed-current` with
    architect-derived sizing; only user pins are locks. Add Current vs. Recommended SKU Remediation and a
    prioritized remediation roadmap under existing template H2s.
  - Skip implementation-only SKU confirmation, VNet design-confirmation, and budget-cap/overage question gates.
    Describe existing network evidence and gaps; do not ask for future CIDRs or topology. Keep any priced
    recommendation explicitly nonbinding.
  - At Gate 2 offer `approve_and_pause` for assessment-only or `approve_and_continue` through the existing
    workflow; neither authorizes deployment.
- **WAF Scoring Discipline:**
  - Score Security, Reliability, Performance Efficiency, Cost Optimization, and Operational Excellence from
    0–10 whenever `>= 2` pillar-relevant workload-control checks are observed (excluding unknowns and
    `not_applicable` checks from numerator/denominator, paired with `High (>=70%) | Medium (35-69%) | Low (<35%)`
    coverage). Correlate checks against authorized `workload_context` (`_meta/assessment-scope.json`) and cite
    `context_basis` on any `not_applicable` or `intentional_tradeoff` check (`not_applicable` for controls
    inapplicable to declared context such as 1–3yr reservations on ephemeral/lab workloads; `intentional_tradeoff`
    at `0.5` weight for conscious non-prod/lab trade-offs; `risk` at `0` weight for baseline security hygiene or
    orphaned-resource waste regardless of tier). Never convert incomplete/unknown probes into `not_applicable`.
  - Reserve `Not assessed` strictly for `< 2` observed workload controls. Never count assessment data-collection
    availability (CPU/metric queries, policy-header listing, billing/forecast views) or uncorroborated
    human-attested practice answers (`dr_testing_cadence`, `security_sdlc_practices`,
    `deployment_release_practices`, `incident_response_practices`, `finops_governance_practices`,
    `performance_testing_practices`) as passing/failing observed controls in any pillar (collection belongs in
    Coverage; human-attested practices are reported as `declared`, runtime-unverified context).
  - For standalone Azure assessments, run `collect-assessment-evidence.py` and `collect-assessment-cost.mjs`
    (`--include-amortized`, `--include-rg-breakdown` as needed) directly rather than writing custom
    `_meta/scratch/` collectors.
- **Unpriced Assessment Exit:**
  - If no resource has evidence-supported SKU/quantity/usage sufficient for pricing, do not invoke pricing.
    Record `assessment_cost_status=not_assessed` and write `contracts/02-assessment-cost-status.json` using the
    [unpriced assessment contract](../../apex-azure-defaults/references/cost-estimate-parent-contract.md#unpriced-assessment-only-exit).
    Produce a gap-only cost Markdown report, not a zero-cost estimate or fabricated COMPLETE JSON.
    Failed pricing is a failure, not this no-priceable-evidence path; retain failed attempts in `_meta/`.

## Phase 3 — Implementation Confirmation & Budget Gates

Load the applicable [workflow gates](../../apex-azure-defaults/references/workflow-gates.md) before decisions.

1. **SKU Confirmation:** Present locked user pins separately and ask approval of current architect-derived
   selections (`Approve all / Revise SKUs / Discuss`). Persist `sku_confirmation_status`; no committed
   `manifest_path`/`resource_list` pricing until current status is approved.
2. **Conditional VNet Gate:** Honor `vnet_planning_mode`. Resolve new/existing VNet, containing CIDRs, and
   subnet plan; validate an existing VNet's live prefixes, region, and ownership. Fast mode preserves its
   informational finding; deferred mode is not available for production. Persist validated `decisions.subnet_plan`
   conforming strictly to `server/schemas/subnet-plan.schema.json` (canonical `purpose` enum, string `nsg`,
   `route_table`, and `delegation`, no extra properties).
3. **Pricing Request & Rate Quotes:** Prepare one manifest-based estimate request with `manifest_usage` and
   `supplemental_resources[]` (all applicable gateways, endpoints/DNS, monitoring, secrets, alerts, disks, and
   public IPs). Unknown variable usage is unresolved, not zero. Run `apex_cost(action="preflight")`. If the user
   instead requests indicative unit rates with unknown monthly usage, dispatch `cost-estimate-subagent` with
   `purpose: "rate-quote"` to a distinct quote path (never becomes a monthly subtotal, manifest writeback, or
   full-scope Architecture approval).
4. **Pricing Execution & Validation:** Invoke `cost-estimate-subagent` for `02-cost-estimate.json`. Require
   COMPLETE, current source evidence, and input equivalence; preserve versioned success paths. Run
   `apex_cost(action="validate_estimate")`, reject rate-quote artifacts at the monthly gate, and copy verified
   figures verbatim. Only the worker's authorized `manifest_writeback[]` updates price/timestamp fields.
5. **Budget Gate:** Resolve a missing budget cap or overage through the budget gate, never by silent SKU
   substitution. Preserve owner choices; show priced alternatives when incompatible with budget. Persist the
   decision and `budget_revise_count` (SKU-budget loop cap = 3).
