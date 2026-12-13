<!-- ref:preflight-policy-checks-v1 -->

# Preflight Policy Checks — Deploy Agent Detail

Per-policy preflight rules and jq snippets used by the unified deploy agent
([`apex:deploy`](../../../com.github.copilot/agents/deploy.agent.md) and [`apex:policy-precheck-subagent`](../../../com.github.copilot/agents/policy-precheck-subagent.agent.md))
during its Preflight Validation Workflow.

---

## Step 2 — Bicep/Terraform skip-validation shortcut

When `apex_session(workspace="<abs-workspace>", action="show", args=["<project>","--json"])` confirms
`steps.5.status == "complete"` and the IaC files have not changed since
Step 5, the deploy agent may skip the Step 2 `bicep build` /
`terraform validate` call to avoid redundant work. The generated
`deploy.ps1` / `deploy.sh` should include a `-SkipValidation` switch
for this purpose.

### Canonical single-step status read

Keys in `result.session.steps` are **strings** — call `apex_session` natively and inspect `result.session.steps["5"]?.status ?? "missing"`:

```json
apex_session({
  "workspace": "<absolute-workspace-path>",
  "action": "show",
  "args": ["<project>", "--json"]
})
```

`result.session.steps["5"].status` returns `"complete"` or `"pending"` (or `"missing"` when the key is absent).

### Multi-step status reads

From the same `apex_session(action="show")` response, inspect `result.session.steps["5"]` and `result.session.steps["6"]` (`status` and `sub_step`) directly — do not pipe MCP calls to shell `jq`.

Full schema reference:
[`server/docs/show-schema.md`](../../../server/docs/show-schema.md).

## L3 precheck routing matrix (Step 5.6)

### Planned resource groups

Follow the [resource-group lifecycle](../../apex-azure-governance-discovery/references/reconciliation-disposition.md#resource-group-lifecycle).
Groups created by the approved deployment need not exist during Governance, planning or CodeGen.
Apply current inherited constraints and the approved preview/precheck to intended scopes. When a
specific check needs an existing target, schedule it after separately approved group creation and
before affected workload operations; do not demand premature creation or call the earlier snapshot expired.
Existing target groups still require current child-scope evidence. Missing permission/coverage, policy drift,
TTL expiry and genuine Deny conflicts retain their blocking rules. This guidance creates no resources,
adds no deployment approval and does not make a subscription-only collection attest child scopes.

Cross-reference with
[`governance-drift-routing.md`](governance-drift-routing.md) (L3 rows)
for the full handoff destinations.

| `Deploy gate` | `Status`        | Action                                                                                          |
| ------------- | --------------- | ----------------------------------------------------------------------------------------------- |
| `PROCEED`     | `CLEAN`         | Proceed to Deployment Execution.                                                                |
| `PROCEED`     | `INFORMATIONAL` | Proceed; surface drift signal to user as informational only.                                    |
| `BLOCK`       | `INFORMATIONAL` | STOP — envelope is STALE. Traverse `▶ Refresh Governance`.                                      |
| `BLOCK`       | `BLOCKED`       | If violating policy has a matrix row → `↩ Fix Deployment Issues` to CodeGen; otherwise `▶ Refresh Governance` + `↩ Return to Step 4`. |
| `BLOCK`       | `FAILED`        | STOP, surface the precheck error to the user; do not deploy.                                    |

## Deprecation scan regex (Step 5)

When parsing what-if / plan output:

```text
deprecated|sunset|end.of.life|no.longer.supported|classic.*not.*supported|retiring
```

If matched, STOP and report — defer the deprecation handling decision
to the user before continuing.
