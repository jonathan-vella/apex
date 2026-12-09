<!-- ref:log-profiling-v1 -->

# Log profiling — `profile_debug_log.py`

Profiles native SDK event logs (with historical OTel/Local readers) for the token-reduction
workstream. Used by `11-Context Optimizer` during audits and by the
multi-log baselining workflow under
`agent-output/_baselines/`.

## Quick start

Resolve `PLUGIN_ROOT` via `apex_health` (`roots.pluginRoot`):

```sh
# Workspace-scoped session summary (self-contained JSONL profiler)
python3 "$PLUGIN_ROOT/skills/apex-context-management/scripts/parse-chat-logs.py" --repository . --latest 1 --summary-only

# Profile a specific native session log
python3 "$PLUGIN_ROOT/skills/apex-context-management/scripts/parse-chat-logs.py" --repository . --log ~/.copilot/session-state/SELECTED_SESSION_ID/events.jsonl
```

## What it extracts

For a discussion-only summary probe, pass `--summary-only`:

```sh
python3 "$PLUGIN_ROOT/skills/apex-context-management/scripts/parse-chat-logs.py" --repository . --latest 1 --summary-only
```

This omits instructions, tool arguments/results and paths, records the input log's SHA-256,
and reports observed model/tool events. Invocation attribution remains unknown: timestamps alone
cannot distinguish a harness-generated todo read from a model request. Missing events do not prove
export completeness, and the tool never assigns a pass verdict. Model/tool names remain visible;
inspect the output before sharing it.

To pair separately supplied text, manually redact both files first, then add
`--reviewed-prompt tmp/prompt.txt --reviewed-response tmp/response.txt`.
Those contents are included verbatim with operator-supplied provenance, not represented as extracted
log text. Redaction and matching are not automatically verified. Keep raw exports and evidence bundles
in ignored scratch storage, never agent-discovery folders or public commits.

| Section                  | Field                                                                 |
| ------------------------ | --------------------------------------------------------------------- |
| Totals                   | `input_tokens`, `output_tokens`, `chat_calls`, avg/p50/max input/call |
| ask_user             | Count + per-call durations                                            |
| Subagents                | Total invocations, challenger invocations                             |
| Wall time                | `session_total`, `agent_chat`, `subagent`, `user_wait_askquestions`   |
| Tokens by model          | Per-model input/output/calls/avg                                      |
| Input-token buckets      | `<10K`, `10K-50K`, `50K-100K`, `100K-200K`, `>=200K`                  |
| Top tool payloads        | 10 largest tools by `arguments + result` byte sum                     |
| Duplicate file reads     | `read_file` paths invoked > 1× (Phase 2c signal)                      |
| Errors                   | Total raw + non-benign list (ENOENT-style filtered out)               |
| Native evidence | Worker/execution attribution, closed capture, incomplete operations and unknown models |
| Cache samples | `observed_cache_tokens`: observed read/write totals and sample counts, not billing |
| Historical compliance | `/clear` and Local phase counters; `null` for native SDK logs |
| Warnings                 | Threshold-exceeded notes (informational only)                         |

## Compliance thresholds

Native default-mode review budgets count attributed `WORKER_EXECUTE` requests, not readiness starts.
Execution envelopes may arrive as worker `user.message` events without an ordinary send-tool span.
Matching origin/received envelopes count once; conflicting identities fail explicitly.
Closure follows root shutdown/resume events in append order, not the existence of an old shutdown.
External transport records are deduplicated against native tool calls. A transport completion alone
does not establish execution success; external-only outcomes remain unknown and incomplete.
Discovery rejects sessions resumed with a different or unknown workspace identity.
Missing review/resume/usage evidence cannot certify acceptance; use the
[SDK smoke procedure](../../../../tools/tests/integration/smoke-run.md).
Per-worker chat counts are diagnostic, not proof that a context was cleared or a phase completed.

Historical invocation totals count attempts, including failures. `runSubagent` tool spans use the recorded
`agentName`; malformed or absent arguments leave identity unknown. Linked legacy wrapper/child spans count
once using trace/parent IDs, not timing guesses. Unlinked events cannot be assumed to describe the same invocation.
Payload sizes are UTF-8 byte counts, not token counts. Cumulative input sums repeated context across observed
requests; it is not a single context-window size or an uncached bill. Missing child requests and cache/billing
fields remain unknown. Repeated reads after artifact edits are not automatically redundant.

For historical logs only, informational warnings appear when a session
violates a token-reduction contract — exit code stays 0.

- `--max-spans-between-clears N` (default `50`) flags any run of
  `chat:*` spans between `SessionStart`/`Stop` markers that exceeds
  `N`. Backs **Phase 2a** (Gate-boundary `/clear` handoff).
- `--max-askquestions-per-phase N` (default `3`) flags any contiguous
  run between `turn_start:N` markers that exceeds `N` ask_user
  calls. Backs **Phase 4** (batching enforcement).

## Multi-log baselining

For the **Phase 0** baseline range, run the profiler against ≥3
sessions covering different workflow shapes and roll the JSON output
into one document:

```sh
mkdir -p agent-output/_baselines
for log in logs/test04-01.json logs/agent-debug-log-*.json tmp/agent-debug-log-*.json; do
  echo "=== ${log} ==="
  python3 "$PLUGIN_ROOT/skills/apex-context-management/scripts/parse-chat-logs.py" --repository . --log "${log}" --summary-only
done > agent-output/_baselines/profile-runs.jsonl
```

Compute p50 / p90 / max manually (or with `jq`) across the sessions
for each headline metric and save the result locally as
`agent-output/_baselines/multi-log-baseline.json` (gitignored working
data). The token-reduction plan locks targets against the **p50** of
that range, never the canonical `test04-01` outlier alone.

## Tests

`tools/tests/scripts/test_profile_debug_log.py` runs against a small
anonymised fixture (`tools/tests/fixtures/otel-log-min.json`). File paths
are replaced with `path/REDACTED`; token counts are preserved.

```sh
python3 -m pytest tools/tests/scripts/test_profile_debug_log.py -q
```

## Schema reference

VS Code Copilot Chat exports an OpenTelemetry payload:

```text
{
  "resourceSpans": [{ "scopeSpans": [{ "spans": [...] }] }],
  "copilotChat":   { "sessionId": "...", "sessionTitle": "..." }
}
```

Each span carries `name`, `startTimeUnixNano`, `endTimeUnixNano`,
`status.code` (0=UNSET/OK, 1=OK, 2=ERROR), and a typed
`attributes[]` list. Chat calls are `chat:<model>` spans; tool
invocations have `gen_ai.operation.name == "execute_tool"` with the
tool name in `gen_ai.tool.name`.
