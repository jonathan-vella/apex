<!-- ref:discover-output-v1 -->

# `discover.py` Output Handling

`Governance` Phase 1 calls
`skills/apex-azure-governance-discovery/scripts/discover.py` via
`run_in_terminal`. The script is pure ETL — never wrap it in a subagent.
This reference documents stdout shape, exit codes, anti-patterns, and
the discovery-signature persistence contract.

---

## Stdout shape

- **Line 1 only is structured** — a single JSON status object with
  fields `status`, `cache_hit`, `assignment_total`, `blockers`,
  `caller_identity`, `auto_remediate`, `exempted`, and (when `PARTIAL`)
  `unresolved_scopes`.
- **Remaining lines are a human-readable Markdown preview for the
  user**. Do NOT pipe them back into the model. They are not for LLM
  re-ingestion.
- The script also writes a **`discovery_metadata` envelope** at the top
  of `agent-output/{project}/04-governance-constraints.json` (L0
  attestation). Do NOT hand-author this object. `discover.py` computes
  it deterministically (signature = `sha256` over stable-sorted
  policy/effect/scope/parameter tuples with assignment/member identity
  and a full-tuple tie-breaker). Every downstream
  consumer (Planner, CodeGen, Deploy) reads it first.

## Exit codes ↔ status

| Exit | Status     | Action                                                                                  |
| ---- | ---------- | --------------------------------------------------------------------------------------- |
| 0    | `COMPLETE` | Proceed to Phase 2 (envelope self-check passed inside `discover.py`).                   |
| 1    | `PARTIAL`  | Present partial state to the user; ask whether to continue. Also emitted for unresolved definitions/effects or all-page assignment inventory drift; see stderr for the affected surface. |
| 2    | `FAILED`   | STOP and surface the error (typically `az login` needed).                               |
| 3    | bad args   | STOP and surface the error.                                                             |

## Cache Identity

Cache reuse requires a fresh, complete envelope with the requested project,
resolved subscription ID, and exact `discovery_options.include_defender_auto`
value. An explicit subscription can be checked without Azure calls; `default`
must first resolve the current subscription rather than trust the cached ID.
Legacy envelopes without collection options require discovery. `--refresh`
always bypasses reuse, and an expired applied exemption invalidates the cache.

`--arch` affects rendering, not policy collection. When supplied on a cache hit,
the preview is regenerated from that input without refreshing the discovery
timestamp. `--verbose` changes logging only and is not a collection option.

Cached-baseline rendering requires an original timezone-aware discovery
timestamp. A `discovery-provenance` error means the original age is unknown or
invalid, not that the file's modification time can be used as a substitute.

## Bash history-expansion fix

Always prefix inline terminal commands containing `!` with `set +H &&`
to disable bash history expansion (otherwise `!` in JSON strings
triggers `event not found` errors). Already baked into the canonical
invocation in 04g body.

## Anti-patterns (HARD)

- Do NOT improvise discovery via `az rest`, `execution_subagent`, or
  inline Python REST scripts. ALL Azure Policy REST work goes through
  `discover.py`. If the script fails with exit code 2, surface the
  error — do not reinvent the discovery path.
- Do NOT call `mcp_azure-mcp_get_azure_bestpractices`. Governance
  discovers constraints from live Azure Policy data, not best-practice
  recommendations (~21 s overhead, irrelevant output).
- Do NOT read `tmp/{project}-governance-live.json`. That legacy
  intermediate wastes ~2–3 min on 920+ lines of raw data. The
  authoritative governance file is
  `agent-output/{project}/04-governance-constraints.json`.

## Discovery signature persistence (HARD)

After `discover.py` (or `render_cached_governance.py`) exits 0, read
`discovery_metadata.completeness_signature` from `agent-output/{project}/04-governance-constraints.json`
and persist the resolved signature string via `apex_session` so Phase 0.4 / Phase 2.7 can detect
resume-eligibility on the next invocation:

```json
apex_session({
  "workspace": "<absolute-workspace-path>",
  "action": "decide",
  "args": ["{project}", "--key", "discovery_signature", "--value", "<resolved-completeness-signature>", "--json"]
})
```

This MUST run on BOTH the live `discover.py` path and the cached
`render_cached_governance.py` path. The `IaC Planner` reads and
re-asserts the same key idempotently on entry; both writers are
registered in
[`server/docs/decision-keys.md`](../../../server/docs/decision-keys.md).
