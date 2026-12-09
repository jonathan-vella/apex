<!-- ref:l0-envelope-v1 -->

# L0 Discovery Envelope (Canonical)

Canonical specification of the `discovery_metadata` envelope emitted by
`discover.py` (live path) and `render_cached_governance.py` (cached
path). This is the L0 attestation layer in the four-layer governance
stack — every downstream consumer (Planner, CodeGen, Deploy) reads this
object FIRST and STOPS if any field is missing or stale.

> Ownership note: this spec lives inside `apex-azure-governance-discovery`
> because the skill owns the contract. `apex-azure-defaults` keeps only a
> one-line cross-reference to this file (Phase 7 of
> plan-optimiseGovernanceAgent — narrower ownership = simpler change
> control when the envelope evolves).

## Envelope shape

```jsonc
{
  "discovery_metadata": {
    "discovery_status": "COMPLETE", // COMPLETE | PARTIAL | FAILED
    "discovered_at": "2026-05-11T11:15:08Z",
    "scope": {
      "subscription_id": "00000000-0000-0000-0000-000000000000",
      "management_groups": ["mg-root", "mg-prod"],
    },
    "api_versions": {
      "policyAssignments": "2022-06-01",
      "policyDefinitions": "2021-06-01",
      "policyExemptions": "2022-07-01-preview",
    },
    "page_counts": {
      "policyAssignments": 3,
      "policyDefinitions": 12,
      "policyExemptions": 1,
    },
    "completeness_signature": "sha256:...", // see below
    "ttl_days": 7,
  },
  "policies": [
    /* ... */
  ],
  "findings": [
    /* ... */
  ],
}
```

## Field reference

| Field                     | Required | Notes                                                                                                    |
| ------------------------- | -------- | -------------------------------------------------------------------------------------------------------- |
| `discovery_status`        | yes      | `COMPLETE` allows downstream consumption; `PARTIAL`/`FAILED` blocks it.                                  |
| `discovered_at`           | yes      | ISO-8601 UTC timestamp at which the deterministic discovery completed.                                   |
| `scope.subscription_id`   | yes      | Target subscription ID. `"unknown"` when discovery ran offline against a fixture.                        |
| `scope.management_groups` | yes      | Ordered ancestry; empty array allowed only when the subscription has no MG ancestry.                     |
| `api_versions.*`          | yes      | API version actually used for each REST surface. Pin to the constants in `render_governance.py`.         |
| `page_counts.*`           | yes      | Collected item totals per REST surface, retained under the historical field name; not page totals.      |
| `completeness_signature`  | yes      | `sha256:<hex>` over canonically sorted policy tuples, including assignment/member identity when present. |
| `ttl_days`                | yes      | Staleness threshold. Default `7`. Downstream consumers compute `age_days = (now - discovered_at)/86400`. |
| `unresolved_scopes`       | no       | Present when `discovery_status == "PARTIAL"`. Structured array of `{reason, scope, management_group?, surface, resource_id, http_status?}` entries (e.g. `ancestor_scope_forbidden` on HTTP `403` at an ancestor MG). |

## Completeness signature

Algorithm (must be deterministic across runs — implemented once in
`render_governance._completeness_signature`, shared by both live and
cached paths per the F2 decision in plan-optimiseGovernanceAgent):

1. Build a list of tuples `(policy_id, effect, scope, params)` for every
  entry in `findings[]`. Include `assignment_id` and
  `policy_definition_reference_id` when those fields are present.
2. Serialise each tuple as a compact JSON object with sorted keys. Sort
  by `policy_id`, then by the entire serialised tuple to break ties.
3. Concatenate with `\n` separators.
4. `sha256` the result. Emit as `sha256:<hex>`.

This signature is the value Governance records via
`apex_session(workspace="<abs-workspace>", action="decide", args=["<project>","--key","discovery_signature"])` after every successful
envelope write (live or cached). IaC Planner reads it on entry and
re-asserts the same value idempotently. CodeGen and Deploy agents
cross-check this signature against the envelope on disk and STOP on
mismatch.

## End-of-discovery self-check

### Private full-rule evidence

`--retain-rule-evidence` embeds `rule_evidence` (`policy-rule-evidence-v1`) in the private snapshot.
It preserves original assignments, definitions, initiatives and exemptions plus every effective member occurrence,
its supplied/effective parameters and full resolved `policy_rule`, including Audit, AuditIfNotExists and Disabled.
Policy-level parameter bindings are resolved; embedded ARM deployment templates retain their own parameter
namespace and original expressions rather than being substituted with same-named policy parameters.
Append effects retain their complete `then.details` arrays, including nested array values; only object-shaped
details are inspected for embedded deployments. See the [Append effect definition](https://learn.microsoft.com/azure/governance/policy/concepts/effect-append#append-properties).
Each entry must be an object with a nonempty string `field` and an explicit `value` key.
Nested values and explicit false, zero or null values are preserved rather than rejected or coerced.
`coverage` counts occurrences, not unique definitions or proven resource violations.
`discovery_metadata.rule_evidence_sha256` covers the complete retained object; the existing opaque snapshot's
whole-file SHA-256 binds both raw and normalized evidence for Python/Node review consumers.
The normalized finding signature remains unchanged for legacy compatibility; it alone is not full-rule attestation.

Offline `--validate-only --retain-rule-evidence` verifies scope, timestamp, digest, inventories, replayed parameter
lineage and effect counts. Private collection/reuse requires owner-only external storage (`0700` directory,
`0600` snapshot/preview), with no symlinks or repository output. Missing, stale, partial or changed evidence
fails without an implicit live retry. An authorized bounded `--refresh` collects the missing evidence.
The cached renderer with the same flag can preserve and verify this evidence, never reconstruct absent bodies.
Legacy summaries remain inspectable without this flag but cannot establish full-rule semantic reconciliation.
The shared Node private-Governance review preflight invokes that read-only canonical validator before
accepting the private contract. Missing Python capability or summary-only evidence blocks review, not a bypass.

Before writing the envelope, `discover.py` MUST:

1. Re-fetch all pages of `policyAssignments` using the original scope/filter.
2. Compare the complete count and canonical assignment records with the
  original collection. Reordering alone is not drift; changed identities
  or parameters are drift even when counts match.
3. On mismatch or an invalid, failed, or cyclic pagination response, set
  `discovery_status: "PARTIAL"` and append a
   stderr warning naming the drifted REST surface.

Initial malformed list responses fail discovery instead of becoming empty
successful inventories. Missing referenced definitions or unresolved effects
also produce `PARTIAL`; resolved findings and assignment inventory are retained.

## Refresh handoff is non-skippable

When invoked via `▶ Refresh Governance` from any downstream consumer,
Governance MUST run a full re-discovery (`--refresh`), not a cache
hit. Stale-cache returns are the failure mode this rule prevents.

## Consumer protocol (Planner / CodeGen / Deploy)

1. Read `discovery_metadata` from disk.
2. STOP and traverse `▶ Refresh Governance` if any of:
   - File missing or `discovery_metadata` absent.
   - `discovery_status != "COMPLETE"`.
   - `age_days > ttl_days`.
   - `completeness_signature` differs from the cached
     `discovery_signature` decision.
   - `policies[]` is empty AND any `page_counts.*` > 0.
3. Otherwise proceed.

## Backward compatibility

Existing `04-governance-constraints.json` files without
`discovery_metadata` are accepted as `discovery_status: "PARTIAL"` by
consumer agents (warning only) for 30 days after rollout. After 30 days,
absence is a hard stop. Migration is non-destructive: re-run
Governance with `--refresh`.

The cached renderer (`render_cached_governance.py`) can synthesise metadata
for historical baselines only when an original, timezone-aware discovery
timestamp is present. It preserves that timestamp, including its original
age. File mtime and render time are never discovery evidence. Missing,
malformed, timezone-less, or future timestamps return `FAILED` with
`error: discovery-provenance` without overwriting existing output.

Assignment-aware signature ordering can change a digest from older collectors.
An existing non-empty baseline signature is preserved, not silently rewritten
as a new attestation. A live refresh computes the current canonical signature.
