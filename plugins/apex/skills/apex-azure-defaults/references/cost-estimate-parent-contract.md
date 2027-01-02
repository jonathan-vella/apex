<!-- ref:cost-estimate-parent-contract-v1 -->

# Cost-Estimate Subagent — Parent Contract

Caller-side delegation rules every parent agent that emits dollar
figures MUST follow when invoking
[`apex:cost-estimate-subagent`](../../../com.github.copilot/agents/cost-estimate-subagent.agent.md).
Applies today to [`apex:architect`](../../../com.github.copilot/agents/architect.agent.md)
(planned costs) and [`apex:as-built`](../../../com.github.copilot/agents/as-built.agent.md)
(as-built costs). Any future agent that surfaces Azure pricing in a
user-facing artifact MUST read this file before invocation.

## Model And Harness Contract

Active agent definitions do not pin model or reasoning effort. The operator and
runtime control selection, including Auto and HydraFusion. Verify the actual named
worker result, its authorized output and pricing evidence under the native task lifecycle.
No readiness handshake or extra acknowledgement turn is required.
Model names, effort, picker selection and model-source labels are diagnostic only,
not acceptance gates. Catalog model metadata remains descriptive
and does not establish runtime cost-tier eligibility, model availability, or API
parameters. Do not infer effort settings or pricing from model names. If the
active harness cannot invoke the declared worker, STOP and notify the user; never
substitute a fixed model, a nested main-agent wrapper, or parent-authored prices.
Local prompt metadata is not an Agent Host routing contract; skills inherit caller
model/tools and require explicit selection of the owning agent.

---

## Pricing Accuracy Gate (HARD)

### Product documentation and publication

Exact-byte capture of native retail API responses is required for meter/rate validation.
It does not require archiving whole product-documentation or commercial pricing pages in Git.
For billing inclusions, exemptions and applicability, the parent retains a documentation reference containing:

- `source_url`: the actual fetched source URL, not one inferred from the filename or title.
- `retrieved_at`: the actual retrieval timestamp.
- `title`: the source document title.
- `billing_conclusion`: a short original paraphrase of the relevant billing rule, not copied page text or rates.
- `applicability`: the exact SKU, region, traffic or endpoint conditions checked.
- `limitations`: unresolved applicability, missing inputs and any assumptions.

Collect only missing applicable documentation; reuse current references. An unavailable source or unproven exemption
remains an explicit limitation, never a free-charge assumption. Documentation does not replace native retail-rate evidence.
Provide these references to the pricing leaf; do not make full-page copies a pricing or review prerequisite.
Full-text research captures, when necessary and authorized, stay in an owner-controlled private location outside the
repository. Public accessibility is not redistribution permission. Any separately proposed redistribution needs the actual
source, applicable license/permission and attribution established before publication; do not generalize a Learn license
to commercial pricing pages. Do not copy native web-fetch offloads into project artifacts by default.

For an existing review-bound full-page capture, obtain owner authorization for evidence repair. Preserve the original
privately and publish an explicitly labelled provenance notice or original summary, never a pretend native response.
Record the original digest and any unknown source/date without inventing metadata. Keep historical review records and
hashes unchanged, record the evidence change through recall, and require affected-owner revalidation and independent
review under existing allowances before using the changed evidence for current approval. Do not reset budgets,
restamp reviews, infer renewed approval or silently remove protected inputs.

### Monthly estimates and indicative rate quotes

Default request `purpose` is `monthly-estimate`; new publications use evidence-backed `cost-estimate-v2`.
Persist the complete original request before dispatch and pass its actual `request_path`.
Preflight creates the immutable request binding; keep the original file read-only for publication and reuse.
Ask only for genuinely missing billing inputs before dispatch. Preserve actual captured usage and do not infer
application transfer from storage size, telemetry ingestion, gateway traffic or a pricing example.
Preflight must identify missing required dimensions before any queries.

When the user explicitly requests unit rates with unknown monthly usage, dispatch the same pricing owner with
`purpose: "rate-quote"` and a distinct output path. `retail-rate-quote-v1` retains native units, exact meters,
complete applicable tier bands and current source provenance; it has no workload monthly/yearly total.
No new pricing agent, permission, allowance or parametric source is introduced.
Rate-quote completion permits reporting indicative rates only. It never authorizes manifest writeback, a full
Architecture estimate, cost-feasibility approval, spending or deployment. Ordinary estimate validation must reject
quote artifacts regardless of their `COMPLETE` status.

Recovery reuses the saved request/evidence ledger rather than reconstructing it from chat summaries.
Verify every amount against selected native records, raw-response hashes and deterministic calculations;
matching a meter ID alone is insufficient. Every issued/failed request remains consumed, and uncertain interrupted
reservations remain visible. Missing capability or capture permission is a precise blocker, not a catalog outage.
Explicit legacy audit can inspect historical estimates but cannot manufacture missing source evidence or currentness.

For adopted practical projects, evidence-equivalent scenario arithmetic may use the existing
deterministic `cost-estimate.mjs scenarios` command over the pricing owner's current verified
output. This is not parent-authored pricing: rates and calculation bases retain provenance,
different SKUs/meters require the pricing owner, and scenario outputs are comparison-only.
Do not launch a worker per scenario merely to repeat equivalent arithmetic. Preserve the
independent cost-feasibility review and actual query counts.

Parent-side model evaluation found agents hallucinating Azure SKU prices
(e.g., AKS Standard at $0.60/hr instead of $0.10/hr) when writing from
parametric knowledge. **ALL retail-price estimates in user-facing artifacts MUST
come from `cost-estimate-subagent` (`apex_cost` catalog engine; Azure MCP `pricing_get` and constrained
first-party API fallbacks).** Never restrict the worker to one of these sources in its prompt.
Never write a retail price that did not originate from a subagent response.
Standalone assessments may report actual spend and forecast returned by the authorized official
Cost Management Query/Forecast APIs under
`$PLUGIN_ROOT/skills/apex-azure-artifacts/references/assessment-cost-contract.md`; preserve that source's scope, period, metric
and currency. This is actual billing evidence, not parent-authored retail pricing. Do not send those
queries to the retail leaf or substitute a retail estimate for an unavailable bill.

## Delegation Procedure (5 steps)

### Unpriced assessment-only exit

When scoped evidence contains no priceable resource (unknown SKU, quantity or required usage),
an explicit `assessment_exit=assessment_only` may deliver cost as Not assessed. Record
`assessment_cost_status=not_assessed` and write this exact project-local contract at
`contracts/02-assessment-cost-status.json` (legacy root fallback remains supported):

```json
{
  "status": "NOT_ASSESSED",
  "reason": "No scoped resource has sufficient SKU, quantity and usage evidence.",
  "evidence": ["_meta/01-discovered-evidence.json"]
}
```

Reason and evidence locators must be nonempty. The existing cost Markdown must describe
unpriced resources and missing evidence with no total, zero-cost claim, savings figure or
numeric cost chart. Do not write `02-cost-estimate.json` for this path or weaken the pricing
worker's COMPLETE/FAILED contract. Preserve actual prior failed attempts under `_meta/`;
a failure or unavailable pricing tool is not proof that no resource is priceable.
Freeze this status contract and its evidence as supporting inputs for both independent reviews.
The gap-only cost report still requires the separate cost-feasibility review.
Recall completion validates the status contract; no-priceable evidence never authorizes
implementation continuation. All other paths retain the normal pricing gate below.

1. **Prepare the pricing request and run preflight** — compile resource types, SKUs, region,
   and quantities from the upstream source, preserving each environment,
   region, and independent stamp plus effective overrides and explicit usage:
   - **apex:architect**: pass `manifest_path` (`agent-output/{project}/sku-manifest.json`),
     `manifest_usage` (per-service variable usage keyed by service `id` or `id:env:region`),
     and `supplemental_resources[]` (project-deployed non-manifest billable resources such as Bastion,
     NAT Gateway, Private Endpoints, Private DNS, Key Vault, Log Analytics, Application Insights,
     Alert Rules, VM OS disk, Public IPs) in a **single** committed pricing run
     so `02-cost-estimate.json` holds the complete architecture cost while `manifest_writeback[]`
     updates only manifest-owned `services[]` (and `cost-estimate.mjs publish` refreshes `sku-manifest.md`).
     **Supplemental resource boundary**: include only project-deployed billable Azure resources. Never add
     subscription/management-group `Microsoft Defender for Cloud` plans, central policy-owned DINE Log Analytics
     workspaces in external regions, inter-region policy telemetry transfer, email/webhook notification sub-meters,
     or free control-plane constructs (VNets, NSGs, route tables, Managed Identities, Action Groups, Consumption
     budgets, DCRs) to `supplemental_resources[]` unless the user explicitly scopes them as project-billed deliverables.
     Document inherited subscription/MG DINE cost exposure qualitatively in `02-architecture-assessment.md` and
     `03-des-cost-estimate.md`.
   - **apex:as-built**: pass `resource_list` from `az resource list` + Azure Resource Graph
     queries against the actual deployed environment (NOT the plan).
    For private networking, follow the
    [Private Endpoint and private DNS recipes](pricing-guidance-advanced.md#private-endpoint-and-private-dns-meters).
    Supply endpoint count/hours, inbound/outbound GB with aggregation scope, hosted zone count and monthly DNS queries.
    Capture central/DINE zone ownership and shared-cost allocation; do not assume private traffic is zero because
    internet egress is excluded. Keep the deployment region unchanged; the worker selects the documented billing region.
    Record unknown usage as unresolved or obtain an explicit assumption before invoking; do not invent zero usage.
    Request `usage` is one object or an array of them, each with a `scope` of `per-instance` or `aggregate`:
    `[{"dimension":"hours","amount":730,"unit":"hours","scope":"per-instance"},`
    `{"dimension":"capacity_gb","amount":100,"unit":"GB","scope":"aggregate"}]`.
    `usage_dimension`, `usage_amount` and `usage_scope` are output-only field names.
    Validate the request and manifest payloads with the workspace Node validators (`node "$PLUGIN_ROOT/server/scripts/cost-estimate.mjs" preflight --request <request.json>` and `node "$PLUGIN_ROOT/server/scripts/validate-sku-manifest.mjs" <manifest.json>`); do not search for a separate `cost-estimate-request.schema.json` or run Python `jsonschema`:
    `node "$PLUGIN_ROOT/server/scripts/cost-estimate.mjs" preflight --request <request.json>`
2. **Check current pricing evidence**, then delegate only when needed.
   Reuse a persisted COMPLETE worker result only after the freshness and
   full-input equivalence checks in [pricing guidance](pricing-guidance-advanced.md#evidence-reuse).
   Missing evidence, changed deployment inputs, expiry, or explicit refresh
   requires `cost-estimate-subagent`; never infer current prices from a path
   or restamp reused rates. Reuse preserves the independent cost-feasibility review.
   Invoke with:
   - `manifest_path` (+ optional `manifest_usage`, `supplemental_resources[]`) or `resource_list`, `project_name`, `region`
   - `request_path`: exact caller-owned original JSON used by preflight, publication and current validation
   - `output_path` = `agent-output/{project}/<artifact>-cost-estimate.json`
     (per-agent: `02-cost-estimate.json` for 03, `07-ab-cost-estimate.json` for 08)
   - `overwrite` = `false` (set to `true` only when re-running after revisions)
   - Optional: `compare_regions: true`, `include_ri_savings: true`
   The worker may create durable query ledgers, exact captured MCP responses and fallback request/evidence files
   under `{dirname(output_path)}/pricing-evidence/` (or `{output_path}.retail-evidence/`). Use only the sanctioned capture/helper commands, not arbitrary terminal copies.
   This also supports the
   [constrained direct-API fallback](pricing-guidance-advanced.md#constrained-direct-api-fallback).
   Preserve failed attempts and evidence; never instruct the worker to relabel direct API records as MCP output.
3. **Receive the compact summary** — the subagent writes the full JSON
   breakdown to `output_path` and returns a ≤15-line summary (or use the
   equivalent persisted result after the checks above)
   (`status`, `region`, `monthly_total`, `yearly_total`, `file_path`,
   `confidence`). **Do NOT paste subagent JSON inline** in your reply
   or your artifact prose.
   **Checkpoint** (MANDATORY): `apex_session(workspace="<abs-workspace>", action="checkpoint", args=["<project>","<step>","phase_<n>_pricing","--json"])`
4. **Read the JSON file** from `output_path` to populate your
   step-owned artifact(s). Copy figures **verbatim** — do NOT round,
   adjust, or "correct" them.
5. **Validate evidence and totals** — run the ordinary current-result validator, including request coverage,
   immutable meter evidence, freshness, calculation basis and sums. A shape-only check or matching total is insufficient.
   Flag discrepancies before proceeding; do not convert a rate quote into a complete monthly estimate.

## Candidate-set calls

The worker's 20-request budget is per invocation, and a bundled call can exhaust it. Slow runs came from
rebuilding the same ambiguous meters across retries.

- Issue one `candidate_sets` call per `decision_id`, each with its own `output_path`
  (`02-cost-candidates-{decision_id}.json`). Never bundle decisions into one call.
- Before each call, confirm no stale `{output_path}.tmp` or prior output exists; the worker returns FAILED on a
  non-owned `.tmp`. Preserve earlier output as `*.failed-attempt-N.json` first.
- Put the recipe from [candidate meter hints](pricing-guidance-advanced.md#candidate-meter-hints) in each candidate's
  `meter_name`/`notes`, plus every variable-meter usage figure (GB, requests, free-rule assumption) so no line
  stalls on a missing assumption.
- On retry, cite prior `.retail-evidence` paths and ask the worker to reuse them rather than re-query.

## Interrupted pricing recovery

A canceled terminal command or empty worker response is not proof of publication and is not a pricing failure category.
Inspect the exact output path, draft and referenced evidence before deciding whether more work is needed.
Preserve existing files, the original input contract and retry history; never launch another full estimate by default.
Recovery is permitted only within an existing retry allowance or explicit human authorization. If exhausted or the
worker is unavailable, stop with the saved paths and error rather than bypassing the worker or resetting the allowance.

If the pricing tool is unavailable after discovery, preserve the observed tool exposure and issued-query count.
Do not require worker self-attestation, infer an authentication failure or ask the user to restore an unverified cause.
Source declarations and cached session configuration may differ; compare available evidence without another runtime gate.
Do not automatically repeat a failed attempt. Preserve history and keep usage restricted to the pricing tool;
an exhausted project allowance needs separate recovery approval after the underlying capability is verified.

When the canonical output exists, verify it and its source evidence read-only before reuse. When only a draft exists,
send the pricing worker the same pricing inputs plus `recovery: {draft_path, evidence_paths, remaining_requests,
prior_attempt}` and explicit authorization to publish that draft. Paths are concrete, not filename patterns.
An unowned draft or conflicting canonical output blocks mutation; request ownership/overwrite permission, never guess.

The worker must:

1. Resolve all paths from the supplied workspace root or absolute paths; do not rely on a shared terminal's cwd.
2. Parse the complete draft, verify original scope/SKUs/quantities, status, finite nonnegative line-item costs,
   empty unresolved items for COMPLETE, totals and annual arithmetic, and the applicable request budget.
3. Verify source freshness and input equivalence for every reused meter. For fallback evidence, check raw-response
   hashes, exact query and selected meter IDs/tiers, currency, timestamps, recorded MCP failure and calculation inputs.
   Missing provenance is not repaired by copying a FAILED subtotal or changing its status.
4. Preserve actual original collection counts in the draft. Historical evidence does not count as new network requests;
   the recovery summary separately states requests issued now. Carry forward remaining allowance for the interrupted
   attempt. Do not requery unless verification identifies missing evidence and the caller permits it within that budget.
5. Run validation successfully before publication. Recheck canonical-file existence and overwrite authorization;
   rename the validated draft noninteractively, verify the published file, then emit the required compact summary.
   A listed command is not a result. On cancellation, preserve the draft and report the interrupted stage;
   do not claim completion or silently launch a retry. An unavailable result remains unknown.

The parent then registers the actual successful cost JSON and evidence paths in the project index/handoff and supplies
them as `supporting_paths` to reviewers. No alias named `02-cost-estimate.json` is needed for a verified versioned output.
Only after current pricing evidence exists may artifact generation and independent reviews continue.

## MCP Tools the subagent uses on your behalf

| Tool | Purpose | Context |
| --- | --- | --- |
| `apex_cost` `fetch_catalog` / `build_and_publish` | Planned-resource retail prices from the Retail Prices API | Default |
| `pricing_get` (Azure MCP `pricing`) | Rate quotes, savings-plan data | When the catalog is network-blocked |

The subagent uses no Azure Resource Manager MCP tools. Actual-cost, forecast and benefit analysis are outside this
contract; the cost-optimization skill covers them. The subagent deduplicates identical service, SKU, region, meter,
price-type, and currency queries within its MCP call budget. Include explicit usage for
non-hourly meters. Canonical query and calculation rules live in
[`pricing-guidance.md`](pricing-guidance.md).

The subagent returns only `COMPLETE` or `FAILED`; it never returns `PARTIAL`.
Treat `FAILED` as a hard stop and surface `unresolved_items[]` to the user.
For mixed-source COMPLETE estimates, verify the referenced `retail_api_evidence[]`, selected meters, source labels,
timestamps and calculations alongside MCP evidence. Independent cost-feasibility review remains mandatory.

## No Parametric Fallback (HARD)

**No fallback to parametric knowledge or the Azure Pricing Calculator.**
If `cost-estimate-subagent` fails or is unavailable, STOP and notify
the user. Do NOT write dollar figures from memory. Do NOT proceed to
artifact generation without subagent-verified prices. Only that worker may use the constrained direct-API
evidence fallback; this does not authorize parent-side pricing or waive missing usage, review or approval gates.
