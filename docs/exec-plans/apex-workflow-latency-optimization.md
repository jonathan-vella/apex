# APEX Workflow Latency Optimization (Pricing, Review Closure, Prompt Trim & Step-Scoped Canaries)

## Status

- **State**: Planned
- **Owner**: Jonathan Vella ([@jonathan-vella](https://github.com/jonathan-vella)) with GitHub Copilot
- **Created**: 2026-12-06
- **Updated**: 2026-12-06
- **Scope**: Reduce interactive and unattended APEX Steps 1→5 wall-clock latency by **>50%** — starting with the
  **Pricing** hot path — while preserving 100% of APEX's provenance, ledger, `corp-policy-v1`, independent
  `rubber-duck` review, and human-approval guarantees.

## Motivation & Measured Baseline

Post-`#627`/`#628` end-to-end telemetry from isolated `copilot -p` `events.jsonl` logs showed that **~91% of
wall-clock time is LLM inference and multi-turn orchestration overhead**, not Azure APIs or local MCP tools:

| Metric | Bicep iter 3 (`run-mxasx00f-1b0695`) | Terraform iter 2 (`run-mxavqj2q-09658a`) |
|---|---|---|
| Total wall-clock span | **2,434.5s** (40.6m, timed out in Step 2) | **2,081.9s** (34.7m, stopped in Step 1) |
| `gpt-6.1-sol` LLM calls | **260 calls** → **2,211.7s** (avg `8.5s/call`) | **109 calls** → **737.6s** (avg `6.8s/call`) |
| `claude-sonnet-5.5` (`rubber-duck`) | **2 calls** → **14.1s** | **5 calls** → **38.4s** |
| Single-turn backend stall | None (max single LLM call: `162.2s`) | **1,206.1s (20.1m)** hang on one turn |
| Total tokens (`gpt-6.1-sol`) | **18.27M in** (17.63M cached) / **110.9k out** | **4.92M in** (4.71M cached) / **45.7k out** |
| Local/MCP tool execution (non-`task`) | **~250s** (`apex_governance`: `19.3s`, `pricing_get`: `7.5s`) | **~135s** (`apex_governance`: `17.0s`) |
| `view` calls (plugin docs vs workspace) | **188 total** (**98** plugin docs, 90 workspace) | **59 total** (**39** plugin docs, 20 workspace) |

### Root Causes Identified

1. **Pricing sequential turn explosion (30 turns for 6 resources):**
   [`cost-estimate-subagent.agent.md`](../../plugins/apex/com.github.copilot/agents/cost-estimate-subagent.agent.md)
   runs 5 sequential LLM turns per Azure resource (`write *-query.json` → `reserve_query` → `issue_query` →
   `pricing_get` → `capture_response`). All 6 `pricing_get` API calls took **7.5s** combined, while the 30 wrapper
   turns burned **~3–4 minutes** of LLM wait.
2. **Billing-applicability bounce-back loops (`03-architect` ↔ `cost-estimate-subagent`):**
   Missing pre-verified billing rules for common Azure services (App Service regional VNet integration, Private DNS
   hosted zones/records, Log Analytics 31-day retention) caused `cost-estimate-subagent` to fail after 1 query and
   bounce back to `03-architect`, triggering **3 cold `03-architect` dispatches** (`414s + 964s + 242s = 27.0m`),
   **2 `cost-estimate-subagent` dispatches** (`159s + 170s`), **6 `preflight` calls**, and **9 `validate_sku_manifest`
   calls**.
3. **Cold-start double-dispatch on every reviewed step:**
   Because specialist subagents do not dispatch `rubber-duck` directly, every reviewed step pays 2 cold starts
   (`specialist #1 → parent runs rubber-duck → specialist #2 to finalize`), even when `rubber-duck` returns `APPROVED`
   with `0 must_fix` and `0 should_fix`.
4. **Prompt & reference truncation (`>20 KB` files) inflating context to `140k–153k` tokens:**
   [`pricing-guidance.md`](../../plugins/apex/skills/apex-azure-defaults/references/pricing-guidance.md) (`39.8 KB`),
   [`02-requirements.agent.md`](../../plugins/apex/com.github.copilot/agents/02-requirements.agent.md) (`28.9 KB`),
   [`03-architect.agent.md`](../../plugins/apex/com.github.copilot/agents/03-architect.agent.md) (`28.4 KB`), and
   [`cost-estimate-subagent.agent.md`](../../plugins/apex/com.github.copilot/agents/cost-estimate-subagent.agent.md)
   (`21.6 KB`) exceed the 20 KB single-read `view` cap, driving **98 plugin-doc `view` calls** in Steps 1–2 alone and
   stretching individual `gpt-6.1-sol` turns to `66s–162s`.
5. **Monolithic single-turn E2E canary execution:**
   Running Steps 1→5 in a single `copilot -p` invocation exposes the entire workflow to a single wall-clock timeout or
   transient backend stall (e.g., the 20.1m hang observed in Terraform iter 2).

## Architectural Guardrails (Non-Negotiable)

- **Zero weakening of evidence or safety gates:** Every retail price query still reserves a call ID in the ledger,
  records exact native response bytes, validates request coverage, and enforces `overwrite=false` / `REFUSE_ON_EXISTS`.
- **Backward compatibility:** Existing single-item `apex_cost` (`reserve_query`, `issue_query`, `capture_response`)
  and `apex_session` actions remain intact alongside new batch actions.
- **Independent review integrity:** `rubber-duck` stays read-only with zero `apex-mcp/*` grants; `apex_review(record)`
  and `apex_review(validate)` with strict cache verification remain mandatory.
- **Runtime constraints:** Node 26 built-ins only, cross-OS (Windows/macOS/Linux), LF line endings, `realpath`-aware
  workspace containment.

---

## Implementation Plan

### Phase 1 — Pricing Engine & Subagent Optimization *(Start Here — Target: ~15–20 min saved)*

1. **Batch `apex_cost` query lifecycle**
   - **Files:**
     - [`tools/scripts/cost-estimate.mjs`](../../tools/scripts/cost-estimate.mjs)
     - [`tools/mcp-servers/apex-mcp/src/server.ts`](../../tools/mcp-servers/apex-mcp/src/server.ts)
     - [`tools/mcp-servers/apex-mcp/src/scripts.d.ts`](../../tools/mcp-servers/apex-mcp/src/scripts.d.ts)
   - **Changes:**
     - Add `prepare_queries` action accepting an array of inline `{ callId, query, queryPath? }` items: writes each
       `*-query.json` inside `{dirname(output_path)}/pricing-evidence/`, reserves all call IDs against the shared
       budget ledger, and marks them issued in **one atomic MCP call** (eliminating `write` + `reserve_query` +
       `issue_query` per resource).
     - Add `capture_responses` action accepting an array of `{ callId, nativeCallId?, queryPath, responsePath? }` items
       and returning per-item capture receipts in **one MCP call** (eliminating `N` sequential `capture_response` turns).
   - **Tests:** Unit tests in [`tools/tests/`](../../tools/tests/) and
     [`tools/mcp-servers/apex-mcp/test/apex-mcp.test.mjs`](../../tools/mcp-servers/apex-mcp/test/apex-mcp.test.mjs)
     covering batch budget enforcement, duplicate `callId` rejection, atomic partial-failure rollback, and
     workspace-containment checks.

2. **Parallel `pricing_get` fan-out in `cost-estimate-subagent`**
   - **Files:**
     - [`plugins/apex/com.github.copilot/agents/cost-estimate-subagent.agent.md`](../../plugins/apex/com.github.copilot/agents/cost-estimate-subagent.agent.md)
   - **Changes:**
     - Instruct the subagent to use `apex_cost(action="prepare_queries")` → **one parallel turn** issuing all
       independent `apex-azure-mcp/pricing(command="pricing_get", learn=false)` calls →
       `apex_cost(action="capture_responses")` → `publish` + `validate_estimate`.
     - Reduces 6 resources from **30 sequential turns → 3 turns** (plus preflight/publish).

3. **Bundled verified billing-applicability reference**
   - **Files:**
     - New compact reference under `plugins/apex/skills/apex-azure-defaults/references/billing-applicability-baseline.md`
     - Linked from [`03-architect.agent.md`](../../plugins/apex/com.github.copilot/agents/03-architect.agent.md) and
       [`cost-estimate-subagent.agent.md`](../../plugins/apex/com.github.copilot/agents/cost-estimate-subagent.agent.md)
   - **Changes:**
     - Document verified Microsoft Learn billing semantics (with official URL + verification date) for high-frequency
       APEX resources:
       - App Service regional VNet integration ($0 additional feature charge on supported plans including PremiumV4)
       - Azure Private DNS (billed per hosted zone-month + query volume; no per-record-set charge)
       - Log Analytics `PerGB2018` (first 31 days interactive retention included in ingestion price)
       - Private Endpoints (hourly endpoint charge + inbound/outbound processed GB; no charge when `0 GB`)
       - User-Assigned Managed Identity & Diagnostic Settings ($0 resource fee; destination ingestion billed separately)
     - Eliminates the `cost-estimate-subagent` `FAILED` bounce-back loop to `03-architect`.

4. **Split `pricing-guidance.md` under 20 KB**
   - **Files:**
     - [`plugins/apex/skills/apex-azure-defaults/references/pricing-guidance.md`](../../plugins/apex/skills/apex-azure-defaults/references/pricing-guidance.md)
     - New overflow reference `plugins/apex/skills/apex-azure-defaults/references/pricing-guidance-advanced.md`
   - **Changes:**
     - Keep core monthly-estimate rules, OData query patterns, and batch workflow in `pricing-guidance.md` (`<18 KB`)
       so it loads in **1 `view` call** without truncation.
     - Move brownfield assessment normalization, portfolio budget tiers, and rare meter recipes into
       `pricing-guidance-advanced.md`, loaded only when triggered.

---

### Phase 2 — Eliminate Double-Dispatch Review Overhead *(Target: ~4–6 min saved per reviewed step)*

- **Files:**
  - [`plugins/apex/com.github.copilot/agents/apex.agent.md`](../../plugins/apex/com.github.copilot/agents/apex.agent.md)
  - [`plugins/apex/com.github.copilot/agents/02-requirements.agent.md`](../../plugins/apex/com.github.copilot/agents/02-requirements.agent.md)
  - [`plugins/apex/com.github.copilot/agents/03-architect.agent.md`](../../plugins/apex/com.github.copilot/agents/03-architect.agent.md)
  - [`plugins/apex/com.github.copilot/agents/04g-governance.agent.md`](../../plugins/apex/com.github.copilot/agents/04g-governance.agent.md)
  - [`plugins/apex/com.github.copilot/agents/05-iac-planner.agent.md`](../../plugins/apex/com.github.copilot/agents/05-iac-planner.agent.md)
  - [`plugins/apex/skills/apex-workflow-engine/references/practical-workflow.md`](../../plugins/apex/skills/apex-workflow-engine/references/practical-workflow.md)
- **Changes:**
  - When a specialist returns `REVIEW_REQUIRED` and the parent `apex` orchestrator dispatches `rubber-duck`:
    - If `rubber-duck` returns `APPROVED` with `0 must_fix` and `0 should_fix` (and `apex_review(validate)` passes with
      `verifyCurrent: true`), allow the **parent `apex` orchestrator** to execute the deterministic closure
      (`apex_session(complete_step)` + `00-handoff.md` / `README.md` status update) directly — eliminating cold start
      #2 of the specialist agent on clean passes.
    - Re-dispatch the specialist only when `overall_assessment` is `NEEDS_REVISION` or `BLOCKED`, or when substantive
      artifact edits are needed.

---

### Phase 3 — Trim Hot-Path Prompt Bloat & Batch `apex_session` Calls *(Target: ~3–5 min saved per step)*

1. **Keep hot-path agent prompts under 20 KB**
   - Extract standalone brownfield assessment, multi-subscription intake, and rare recovery procedures from
     [`02-requirements.agent.md`](../../plugins/apex/com.github.copilot/agents/02-requirements.agent.md) (`28.9 KB`) and
     [`03-architect.agent.md`](../../plugins/apex/com.github.copilot/agents/03-architect.agent.md) (`28.4 KB`) into
     on-demand skill references loaded only when those modes are active.
   - Avoid redundant `validate_sku_manifest` calls when the manifest SHA-256 has not changed since the last validation.

2. **Compound `apex_session` batching**
   - Add a batch helper in [`tools/mcp-servers/apex-mcp/src/server.ts`](../../tools/mcp-servers/apex-mcp/src/server.ts)
     (or `apex-recall`) so recording multiple material inputs + granting phase scope + syncing assessment views +
     checkpointing can execute in **1–2 MCP calls** instead of 6–10 sequential turns.

---

### Phase 4 — Step-Scoped Agent-Driven E2E Canaries *(Eliminates 40m Monolithic Timeout)*

- **Files:**
  - [`tools/scripts/e2e-bicep-canary.mjs`](../../tools/scripts/e2e-bicep-canary.mjs)
  - [`tools/scripts/e2e-terraform-canary.mjs`](../../tools/scripts/e2e-terraform-canary.mjs)
- **Changes:**
  - Replace the single 40-minute monolithic `copilot -p` invocation in `--agent-driven` mode with **step-scoped
    invocations** (`Step 1` → `Step 2` → `Step 3.5` → `Step 4` → `Step 5`) sharing the same `workspace`,
    `isolatedHome`, and `apex_session` state.
  - Apply per-step timeouts (e.g., 10–12m per step) and at most 1 bounded retry on transient single-turn API stalls
    (`ETIMEDOUT`), recording per-step duration, turn counts, and token totals in `run-<runId>.json`.
  - Keep zero cloud writes in preview mode and preserve all existing static/handoff/tree-hash assertions.

---

## Verification & Success Metrics

| Gate / Target | Baseline (Post-`#628`) | Target (After Phases 1–4) |
|---|---|---|
| Pricing subagent turns (6 resources) | ~30 sequential turns (`~3–4m` + bounce-back) | **≤6 turns** (`<60s`, 1 pass, 0 bounce-backs) |
| Interactive Step 1 (`02-requirements`) | ~6–8 minutes (2 cold starts) | **≤3 minutes** (1 specialist pass on clean `APPROVED`) |
| Interactive Step 2 (`03-architect` + pricing) | ~15–27 minutes (3 dispatches) | **≤5–7 minutes** (1 architect pass + 1 pricing pass) |
| Full Steps 1→5 `--agent-driven` preview (Bicep & Terraform) | Timed out at 40m in Step 2 | **Completes Steps 1→5** with valid `05-iac-handoff.json` |
| Deterministic & parity suites | `npm run test:all`, `pytest`, `test:e2e-unit` green | **100% green**, zero weakened gates or tests |
