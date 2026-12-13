---
name: apex-azure-governance-discovery
user-invocable: false
disable-model-invocation: false
argument-hint: "project, subscription scope and discovery or refresh"
description: "**ANALYSIS SKILL** — Azure Policy discovery: effective assignments (incl. MG-inherited), definitions/exemptions, effect classification, emits governance-constraints JSON. WHEN: 'Azure policy discovery', 'effective policy assignments', 'governance constraints', 'Governance Phase 1', 'refresh governance JSON'. DO NOT USE FOR: artifact writing, architecture mapping."
compatibility: Requires Python 3.15, Azure CLI on PATH, read access to the target subscription.
---

# Azure Governance Discovery Skill

Replaces the legacy `governance-discovery-subagent` with a deterministic script.
The skill exposes `scripts/discover.py` — a single batched REST traversal that
emits the schema-compliant `04-governance-constraints.json` envelope. The parent
agent (`Governance`) invokes it via `run_in_terminal`, reads a compact
one-line JSON status from stdout, and proceeds to artifact writing without ever
pulling raw Azure REST responses into LLM context.

## When to Use

- Step 3.5 governance discovery for a project
- Refreshing the governance snapshot after policy changes
- Regenerating inputs for Step 4 (IaC Plan) and Step 5 (IaC Code)

## When NOT to Use

- Writing `04-governance-constraints.md` — that stays in the parent agent
- Cross-referencing architecture resources — parent-side LLM work
- Challenger review orchestration — parent-side LLM work
- Any workflow that is not Governance

## Rules

- **Choose the source early** — follow [policy-source capture](references/policy-source.md).
  The shared ALZ Corp baseline supports explicitly assumed Architecture, never target verification.
  Native target/read inputs use managed private capture when artifacts must remain anonymous; no user-prepared JSON.
- **Stay deterministic** — the discovery script is a single batched REST traversal; no LLM calls, no retries that hide errors, no inferred policy effects
- **Use compact status for routing**, then targeted envelope reads for decisions; recover all required evidence and diagnostics
- **Schema compliance is mandatory** — envelope MUST conform to `server/schemas/governance-constraints.schema.json` (`schema_version: governance-constraints-v1`)
- **Property paths are always strings** — use `""` for unresolvable paths, never `null`
- **Full assignment coverage is the default** — Defender auto-assignments remain in collection and classification.
  Legacy `--exclude-defender-auto` is explicit filtered coverage, never equivalent full evidence.
- **Exit codes are contract** — `0` = COMPLETE, `1` = PARTIAL, `2` = FAILED; argparse errors also return nonzero. COMPLETE is collection status, not planning approval
- **No artifact writing** — the script emits JSON + a `.preview.md`; the agent owns the final `04-governance-constraints.md` content and traffic-light rendering
- **Never hand-edit the envelope** — a re-run overwrites additions and any edit breaks the recorded signature; put additions in owner-controlled artifacts
- **Reuse only current scoped evidence** — project, subscription, options, schema, COMPLETE status, valid TTL and exemptions must match
- **Resolve confirmations before review** — all topics require current evidence-bound answers; unknowns block. See [inline resolution](references/inline-resolution-gate.md)

## Steps

Invoke via `apex-mcp/apex_governance`:

```json
apex_governance({
  "workspace": "<absolute-workspace-path>",
  "action": "discover",
  "args": [
    "--project", "my-project",
    "--out", "agent-output/my-project/04-governance-constraints.json"
  ]
})
```

*(Direct CLI fallback using `roots.pluginRoot` from `apex_health`: `python "$PLUGIN_ROOT/skills/apex-azure-governance-discovery/scripts/discover.py" --project my-project --out agent-output/my-project/04-governance-constraints.json`.)*

Flags:

| Flag                           | Meaning                                                            |
| ------------------------------ | ------------------------------------------------------------------ |
| `--project <name>`             | Required. Used only for cache key and provenance.                  |
| `--out <path>`                 | Required. Full envelope written here (overwrites).                 |
| `--subscription <id\|default>` | Optional. `default` uses `az account show`.                        |
| `--resource-group <name>`      | Optional. Include RG child-scope assignments and exemptions (`atScope()` at RG scope; falls back to subscription scope with `resource_group_exists: false` on HTTP 404 when the RG does not yet exist in Azure). |
| `--arch <path>`                | Optional. Path to `02-architecture-assessment.md` for preview mapping. |
| `--refresh`                    | Force re-discovery even if `<out>` already exists.                 |
| `--include-defender-auto`      | Include Defender auto-assignments (the default; retained for compatibility). |
| `--exclude-defender-auto`      | Explicit legacy filtered coverage; cannot satisfy full-coverage feasibility. |
| `--validate-only`              | Validate a saved full-coverage snapshot offline; requires explicit subscription. |
| `--retain-rule-evidence`       | Retain/validate full rule objects and effective lineage inside an owner-only private snapshot outside Git. |
| `--verbose`                    | Emit informational progress diagnostics to stderr.                 |

Exit codes:

| Code | Meaning                                                         |
| ---- | --------------------------------------------------------------- |
| `0`  | `COMPLETE` — discovery succeeded                                |
| `1`  | `PARTIAL` — partial data written; parent should surface to user |
| `2`  | `FAILED` — auth/network/permission error                        |
| `2`  | Invalid arguments (argparse), distinguished from failures by diagnostics |

Stdout — always exactly one machine-readable JSON line first (using key `"status"`,
whereas the persisted `<out>` envelope stores `"discovery_status"`), optional
human-readable preview after:

```json
{
  "status": "COMPLETE",
  "cache_hit": false,
  "assignment_total": 247,
  "blockers": 18,
  "caller_identity": 2,
  "auto_remediate": 12,
  "exempted": 3,
  "out_path": "agent-output/my-project/04-governance-constraints.json"
}
```

## Output Contract

Private target-backed reconciliation uses `--retain-rule-evidence` for collection and offline validation.
It retains raw assignments, definitions, initiatives and exemptions plus every effective member rule,
including Audit and Disabled occurrences, with parameter lineage and a content digest inside the same snapshot.
Existing opaque private references and whole-file hashes cover this evidence; no new public raw artifact is created.
The directory must already be owner-only (`0700`) outside repositories without symlinks; snapshots/previews use `0600`.
Summary-only caches fail this requirement without issuing a new Azure call. A bounded, authorized `--refresh` is needed;
cached rendering cannot reconstruct discarded rules. Legacy summary output remains available without this flag.
Collection COMPLETE, retained bodies and offline tests do not establish reconciliation, review or approval.

The script writes a JSON envelope conforming to `governance-constraints.schema.json`
(`schema_version: governance-constraints-v1`). Each finding carries both
`bicepPropertyPath` and `azurePropertyPath` (always strings — empty `""` when
unresolvable, never `null`), plus `category`, `exemption`, and `classification`
(`"blocker"` | `"caller-identity"` | `"auto-remediate"` | `"informational"`;
pure `requestContext().identity` Deny policies set `classification: "caller-identity"` and `identity_only: true`;
exempted or `DoNotEnforce` Deny findings downgrade to `"informational"`). Top-level envelope also includes
`policies` (alias of `findings`), `tags_required`, `allowed_locations`, `unresolved_scopes`
(structured `PARTIAL` causes including `ancestor_scope_forbidden` for ancestor-MG HTTP `403`s), and
`discovery_metadata` (**L0 attestation envelope — MANDATORY**).

For the full per-finding schema and additive fields, read
[`references/schema.md`](references/schema.md).

For the L0 envelope spec (shape, completeness-signature algorithm,
end-of-discovery self-check, refresh handoff, consumer protocol,
backward-compatibility rules), read
[`references/l0-envelope.md`](references/l0-envelope.md).

For the effect classification table and Defender-filter rationale, read
[`references/effect-classification.md`](references/effect-classification.md).

### Preview Markdown

The script also writes a sibling `.preview.md` file (e.g.,
`04-governance-constraints.preview.md`) with the H2 structure matching the
apex-azure-artifacts template. The agent copies this to
`04-governance-constraints.md` and annotates placeholder sections only.

## Reference Index

References are split into two tiers so the agent loads only what it
needs:

**Load-always** (the minimum to drive the core workflow):

- `references/terminal-commands.md` — pre-built batched commands
  (Cmd 1–8) for the entire phase.

**Load-on-demand** (read only when the relevant decision point is
reached):

- `references/rules/governance-discovery.instructions.md` — mandatory governance discovery gate, fail-safe stop rules, and downstream enforcement rules
- `references/governance-discovery-reference.md` — misleading policy name traps, plan adaptation examples, validation checklist, anti-patterns, and mandatory Discovery Source section
- `references/effect-classification.md` — effect-to-classification mapping, exemption downgrade, Defender filter rationale
- `references/schema.md` — output JSON envelope, `findings[]` structure, additive fields
- `references/l0-envelope.md` — canonical L0 envelope spec (shape,
  signature algorithm, self-check, refresh handoff, consumer protocol)
- `references/inline-resolution-gate.md` — Phase 2.7 protocol +
  signature/TTL short-circuit
- `references/baseline-check.md` — Phase 0.45 cached-baseline procedure
- `references/policy-override-pattern.md` — structured `override` object shape
- `references/reconciliation-disposition.md` — Phase 2.5 disposition rules
- `references/resume-checks.md` — Phase 0.4 short-circuit conditions (signature, TTL, confirmations)
- `references/discover-output.md` — `discover.py` stdout shape, exit codes, anti-patterns, discovery-signature persistence

## Design Notes

- The collector traverses paginated assignments, definitions, initiatives and
  exemptions, resolving referenced definitions as needed; do not assume a fixed call count.
- Cache reuse checks project/subscription/options and COMPLETE envelope freshness,
  including positive TTL, nonfuture timestamp and still-valid scoped exemptions.
  `--arch` regenerates the preview from current architecture even on a cache hit.
- Signature verification, confirmation bindings and current review inputs remain
  consumer gates; the collector's cache hit alone cannot attest them.
- Filtering is based on assignment metadata and effective enforcement, not display-name claims.
  Review discovery_summary and diagnostics; do not claim an unmeasured reduction.

## Offline Validation

Validate a saved snapshot without re-querying Azure:

```json
apex_governance({
  "workspace": "<absolute-workspace-path>",
  "action": "validate_snapshot",
  "args": [
    "--validate-only",
    "--project", "my-project",
    "--subscription", "<subscription-id>",
    "--out", "agent-output/my-project/04-governance-constraints.json"
  ]
})
```
