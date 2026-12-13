<!-- ref:baseline-check-v1 -->

# Governance Phase 0.45 — Committed-Baseline Check

Detailed procedure for the cached-governance baseline short-circuit. The
Governance agent references this file from its Phase 0.45 section.

This phase runs only if Phase 0.4 (Resume-Complete Short-Circuit) did
NOT short-circuit.

## Why this exists

Avoids live Azure calls when an adopter-owned committed governance baseline
already covers the target subscription. Useful for pre-Architecture policy
awareness, repeated runs on the same subscription, and offline / sandboxed
environments.

> **Contract boundary (`corp-policy-v1`)**: `.github/data/governance-policy-baseline.json.gz`
> is an adopter-owned cached baseline for advisory/Phase 0.45 cached runs. It does **not**
> bypass `corp-policy-v1` private-evidence requirements (`--retain-rule-evidence` in an
> owner-only directory outside Git) for formal IaC Planning, CodeGen, or Deployment gates.
> Baseline freshness is also branch-local: on feature branches that lag `main`, the visible
> baseline will lag.

## Procedure

1. Check whether the adopter-owned `.github/data/governance-policy-baseline.json.gz` exists.
   The separate shared `alz-corp-policy-baseline.json.gz` is assumed evidence, not a tenant snapshot;
   follow [source selection](policy-source.md) for Architecture use.
2. If it exists, read the target subscription ID from the project's
   `02-architecture-assessment.md` or session state.
3. **All** eligibility conditions must be true:
   - The target subscription exists as a key in `subscriptions`.
   - The target subscription is NOT in `subscriptions_skipped` or
     `subscriptions_excluded`.
   - The subscription entry has `discovery_status == "COMPLETE"`.
   - The original `discovered_at` timestamp is within the 7-day TTL.
   - The top-level `coverage_status == "COMPLETE"` OR the target
     subscription is individually present and complete despite partial
     overall coverage.
4. If eligible, use `ask_user` to ask the user:
   _"A governance baseline from {date} is available for subscription
   {id}. Use the cached baseline or run fresh live discovery?"_
   Options: **Use baseline** (recommended) | **Run live discovery**.
5. If the user chooses baseline:
   - Resolve the bundled APEX Python helpers via `apex_governance` (or `${PLUGIN_ROOT}/server/python/`):
     - Extract the subscription entry through `governance_baseline.py` into an approved
       project-local scratch file (never `/tmp`, and delete the scratch file after rendering):

       ```bash
       python "${PLUGIN_ROOT}/server/python/governance_baseline.py" \
          .github/data/governance-policy-baseline.json.gz \
          --subscription "<sub-id>" > "agent-output/{project}/_meta/.baseline-sub.tmp.json"
       ```

   - Run `render_cached_governance.py` with explicit `--project` binding (validates TTL,
     original discovery timestamp, and project binding):

     ```bash
     python "${PLUGIN_ROOT}/server/python/render_cached_governance.py" \
         --in "agent-output/{project}/_meta/.baseline-sub.tmp.json" \
         --out "agent-output/{project}/04-governance-constraints.json" \
         --project "{project}" \
         --arch "agent-output/{project}/02-architecture-assessment.md"
     ```

   - Delete the temporary `.baseline-sub.tmp.json` file after rendering.
   - Read the first stdout line for status JSON. If `refresh-required` or `project-mismatch`,
     fall back to live discovery with authorized scope.
   - Copy `.preview.md` to `04-governance-constraints.md` — treat it as
     freshly generated. Do NOT reuse any prior annotated markdown from
     the agent-output folder.
   - Proceed directly to Phase 2 (Generate Artifacts / validation).

6. If the tenant baseline is missing, eligibility fails, or the user chooses live discovery,
   proceed to Phase 0.5 with actual authorized scope. Do not silently substitute shared assumptions.

## ALZ Corp default baseline (assumed governance)

APEX bundles `alz-corp-policy-baseline.json.gz` (`baseline_kind: alz-corp-default`, located at
`${PLUGIN_ROOT}/server/data/alz-corp-policy-baseline.json.gz`): the policy a subscription inherits
under the Azure landing zone Corp management group (`root`, `landing_zones` and `corp` archetypes,
pinned in `alz_library_ref`). It holds one synthetic subscription entry, so no target subscription
ID ever matches. It is **assumed governance**, never discovered policy. Adopters collect tenant
evidence separately; the private snapshot must not overwrite or synchronize as the generic shared source.

Use the [source-selection and managed-scope procedure](policy-source.md), not a target-ID-dependent render,
for new-contract Architecture. Read the shared envelope directly:

```bash
python "${PLUGIN_ROOT}/server/python/governance_baseline.py" \
  "${PLUGIN_ROOT}/server/data/alz-corp-policy-baseline.json.gz" --alz-default
```

Keep its original synthetic identity and tenant-unverified provenance. Explicit owner acceptance is hash-bound
by `apex_session(workspace="<abs-workspace>", action="policy_source", args=["<project>","--assumed-corp"])`; it is not an Azure read permission or a formal Governance completion.
Neither a refreshed render timestamp nor a real subscription substituted into an assumed envelope can attest
the target's actual policy. New-contract planning completion, CodeGen and deployment require verified evidence.
Historical assumed artifacts remain historical; never relabel them discovered or reset their approvals/reviews.
