<!-- ref:step4-required-artifacts-v1 -->

# Step 4 Required-Artifacts Presence Check

**Owner**: `IaC Planner` (Phase 5 attestation block)
**Enforced by**: planner agent body + (advisory) per-artifact validators
**Failure mode**: Step 5 (CodeGen) consumes stale or missing inputs; downstream `validate-iac-handoff`, `validate-policy-property-map`, and `validate-governance-trace` fall over.

## Why

Step 3.5 (Governance) and Step 4 (Planning) each write multiple artifacts, but `apex_session(workspace="<abs-workspace>", action="complete_step", args=["<project>", "4", "--json"])` does not itself check that the files landed on disk. The nordic project shipped a Step 5 handoff whose `l1m_ref` and diagram references pointed to files that had been lost between sessions — validators warned-but-passed at the time, and the gap surfaced only at Step 6 when the deploy precheck needed them.

This contract makes the presence check mandatory and explicit.

## Required Files

Before `apex_session(workspace="<abs-workspace>", action="complete_step", args=["<project>","4","--json"])`, every file below MUST exist on disk under `agent-output/<project>/`. If any is missing, BLOCK and remediate per the third column.

| Artifact                          | Source phase  | Remediation                                                              |
| --------------------------------- | ------------- | ------------------------------------------------------------------------ |
| `04-implementation-plan.md`       | Phase 4       | Re-run plan generation                                                   |
| `04-iac-contract.json`            | Phase 4       | Re-run contract emission                                                 |
| `04-policy-property-map.json`     | Phase 4       | Re-run L1m emission                                                      |
| `04-governance-constraints.json`  | Step 3.5      | Traverse `▶ Refresh Governance` handoff to `Governance`              |
| `04-governance-constraints.md`    | Step 3.5      | Traverse `▶ Refresh Governance` handoff to `Governance`              |
| `04-dependency-diagram.png` (or `.mmd` when `diagram_tool == "mermaid"`) | Phase 4 | `python3 agent-output/<project>/04-dependency-diagram.py` (when `apex-diagrams` is installed; otherwise emit `04-dependency-diagram.mmd` via `apex-mermaid`) |
| `04-runtime-diagram.png` (or `.mmd` when `diagram_tool == "mermaid"`)    | Phase 4 | `python3 agent-output/<project>/04-runtime-diagram.py` (when `apex-diagrams` is installed; otherwise emit `04-runtime-diagram.mmd` via `apex-mermaid`)    |

## Diagram-rendering rule

When `companions.apexDiagrams.installed` is `true` (`diagram_tool == "python"`), if a `.py` diagram source exists without its `.png` sibling, render it **before** completing the step. When `companions.apexDiagrams.installed` is `false` (`diagram_tool == "mermaid"`), verify non-empty `04-dependency-diagram.mmd` and `04-runtime-diagram.mmd` (and inline fenced Mermaid in `04-implementation-plan.md`).

```bash
for py in agent-output/<project>/04-*-diagram.py agent-output/<project>/assets/04-*-diagram.py; do
  [ -f "$py" ] || continue
  [ -f "${py%.py}.png" ] || python3 "$py"
done
```

## How to verify

```bash
project=<project>
missing=0
for f in 04-implementation-plan.md 04-governance-constraints.md; do
  [ -f "agent-output/$project/$f" ] || { echo "MISSING: $f"; missing=1; }
done
for c in 04-iac-contract.json 04-policy-property-map.json 04-governance-constraints.json; do
  [ -f "agent-output/$project/contracts/$c" ] || [ -f "agent-output/$project/$c" ] || { echo "MISSING: $c"; missing=1; }
done
for stem in 04-dependency-diagram 04-runtime-diagram; do
  [ -f "agent-output/$project/assets/$stem.png" ] || [ -f "agent-output/$project/$stem.png" ] || \
  [ -f "agent-output/$project/assets/$stem.mmd" ] || [ -f "agent-output/$project/$stem.mmd" ] || \
  { echo "MISSING: $stem (.png or .mmd)"; missing=1; }
done
[ $missing -eq 0 ] && echo "all required Step 4 artifacts present"
```

## Failure example (nordic, May 2026)

Session state moved `step_4` to complete despite missing `04-governance-constraints.{json,md}` and both `.png` diagrams. `validate-iac-handoff` and `validate-policy-property-map` warned-and-skipped on the missing files (subsequently hardened to hard-fail). Recovery required re-running governance discovery and re-rendering both diagrams from `.py` sources.
