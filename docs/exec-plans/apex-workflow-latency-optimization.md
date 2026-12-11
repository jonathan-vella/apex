# APEX Workflow Latency Optimization (Pricing, Review Closure, Prompt Trim & Step-Scoped Canaries)

## Status

- **State**: Completed (Merged in `jonathan-vella/apex-vnext#629`–`jonathan-vella/apex-vnext#632` for **v1.2.1**; pricing hot path further upgraded to a 2-call deterministic Retail API engine in **v1.4.0** `jonathan-vella/apex-vnext#640`, and specialist agent filenames unnumbered in **v1.3.0** `jonathan-vella/apex-vnext#637`)
- **Owner**: Jonathan Vella ([@jonathan-vella](https://github.com/jonathan-vella)) with GitHub Copilot
- **Created**: 2026-12-06
- **Updated**: 2026-12-06
- **Scope**: Reduce interactive and unattended APEX Steps 1→5 wall-clock latency by **>50%** — starting with the
  **Pricing** hot path — while preserving 100% of APEX's provenance, ledger, `corp-policy-v1`, independent
  `rubber-duck` review, and human-approval guarantees.

## Motivation & Measured Baseline

Post-`jonathan-vella/apex-vnext#627`/`jonathan-vella/apex-vnext#628` end-to-end telemetry from isolated `copilot -p` `events.jsonl` logs showed that **~91% of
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
   [`requirements.agent.md`](../../plugins/apex/com.github.copilot/agents/requirements.agent.md) (`28.9 KB`),
   [`architect.agent.md`](../../plugins/apex/com.github.copilot/agents/architect.agent.md) (`28.4 KB`), and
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
     - [`tools/scripts/_lib/pricing-evidence.mjs`](../../tools/scripts/_lib/pricing-evidence.mjs)
     - [`tools/mcp-servers/apex-mcp/src/server.ts`](../../tools/mcp-servers/apex-mcp/src/server.ts)
     - [`tools/mcp-servers/apex-mcp/src/scripts.d.ts`](../../tools/mcp-servers/apex-mcp/src/scripts.d.ts)
   - **Changes:**
     - Add `prepare_queries` action accepting an array of inline `{ callId, query, queryPath?, retryOf? }` items:
       - Acquires the ledger lock **once** for the entire batch (no split reserve/issue lock gap with competing
         single-item callers), validates all items + total remaining budget + duplicate `callId`s + containment up
         front, writes `*-query.json` files inside `{dirname(output_path)}/pricing-evidence/`, and commits reservations
         and issued bindings in a single crash-recoverable transaction.
       - Never rolls back or erases reservations after dispatch (so spent budget cannot be wiped on crash/timeout);
         supports idempotent retry of already-prepared identical items and explicit `retryOf` chaining.
     - Add `capture_responses` action accepting an array of `{ callId, nativeCallId, queryPath, responsePath? }` items
       and returning per-item capture receipts in **one MCP call** (eliminating `N` sequential `capture_response` turns):
       - **`nativeCallId` is required** for batch/parallel capture (no heuristic "most recent matching call" fallback).
       - Strengthen event-to-query matching in [`pricing-evidence.mjs`](../../tools/scripts/_lib/pricing-evidence.mjs)
         to verify the captured event's arguments (including full OData `filter`, SKU, and meter criteria) against the
         canonical query so parallel queries for the same service and region can never bind to the wrong response.
   - **Tests:** Unit tests in [`tools/tests/`](../../tools/tests/) and
     [`tools/mcp-servers/apex-mcp/test/apex-mcp.test.mjs`](../../tools/mcp-servers/apex-mcp/test/apex-mcp.test.mjs)
     covering:
     - Batch budget enforcement, duplicate `callId` rejection, `retryOf`, and workspace-containment checks.
     - Concurrent single-item and batch callers, plus crash/interruption recovery at each persistence boundary
       (preserving unknown post-dispatch reservations).
     - Out-of-order parallel completions and similar queries (same service/region, different SKU/meter), rejecting
       missing or mismatched `nativeCallId` / query arguments.

2. **Parallel `pricing_get` fan-out in `cost-estimate-subagent`**
   - **Files:**
     - [`plugins/apex/com.github.copilot/agents/cost-estimate-subagent.agent.md`](../../plugins/apex/com.github.copilot/agents/cost-estimate-subagent.agent.md)
   - **Changes:**
     - Instruct the subagent to use `apex_cost(action="prepare_queries")` → **one parallel turn** issuing all
       independent `apex-azure-mcp/pricing(command="pricing_get", learn=false)` calls →
       `apex_cost(action="capture_responses")` (passing the exact `nativeCallId` returned for each call) → `publish` +
       `validate_estimate`.
     - Reduces 6 resources from **30 sequential turns → 3 turns** (plus preflight/publish).

3. **Bundled verified billing-applicability reference**
   - **Files:**
     - New compact reference under `plugins/apex/skills/apex-azure-defaults/references/billing-applicability-baseline.md`
     - Reconciled with [`pricing-guidance.md`](../../plugins/apex/skills/apex-azure-defaults/references/pricing-guidance.md)
     - Linked from [`architect.agent.md`](../../plugins/apex/com.github.copilot/agents/architect.agent.md) and
       [`cost-estimate-subagent.agent.md`](../../plugins/apex/com.github.copilot/agents/cost-estimate-subagent.agent.md)
   - **Changes:**
     - Verify each billing rule against current official Microsoft Learn documentation before authoring (recording
       exact URL, verification date, applicable tier/SKU conditions, and explicit non-waiver limitations), and reconcile
       any discrepancies with existing `pricing-guidance.md` recipes:
       - App Service regional VNet integration (verify `$0` additional feature charge on supported plans incl. PremiumV4;
         note gateway/egress exclusions)
       - Azure Private DNS (billed per hosted zone-month + query volume; verify no per-record-set charge)
       - Log Analytics `PerGB2018` included interactive retention period (**reconcile 30-day vs 31-day** against
         current Microsoft Learn docs and update `pricing-guidance.md:539` so both references agree)
       - Private Endpoints (hourly endpoint charge **always applies** while provisioned; inbound/outbound data-processed
         meter is separate and contributes `$0` only for the data-processed component when `0 GB` is confirmed — never
         waives the hourly charge)
       - User-Assigned Managed Identity & Diagnostic Settings (`$0` resource fee; destination ingestion/storage billed
         separately)
     - Retain request-specific applicability checks: baseline facts never override conflicting request constraints or
       exempt unverified services.

4. **Split `pricing-guidance.md` under 20 KB + reference link validation**
   - **Files:**
     - [`plugins/apex/skills/apex-azure-defaults/references/pricing-guidance.md`](../../plugins/apex/skills/apex-azure-defaults/references/pricing-guidance.md)
     - New overflow reference `plugins/apex/skills/apex-azure-defaults/references/pricing-guidance-advanced.md`
     - [`tools/scripts/validate-plugins.mjs`](../../tools/scripts/validate-plugins.mjs)
   - **Changes:**
     - Keep core monthly-estimate rules, OData query patterns, and batch workflow in `pricing-guidance.md` (`<18 KB`)
       so it loads in **1 `view` call** without truncation.
     - Move brownfield assessment normalization, portfolio budget tiers, and rare meter recipes into
       `pricing-guidance-advanced.md`, loaded only when triggered.
     - Update all existing anchor/link consumers pointing into `pricing-guidance.md` and extend
       [`validate-plugins.mjs`](../../tools/scripts/validate-plugins.mjs) to validate Markdown links and `#fragment`
       anchors across skill `references/` files (not only agents and top-level `SKILL.md`).

---

### Phase 2 — Per-Step Closure Contract to Eliminate Double-Dispatch Review Overhead *(Target: ~4–6 min saved per reviewed step)*

- **Files:**
  - [`plugins/apex/com.github.copilot/agents/apex.agent.md`](../../plugins/apex/com.github.copilot/agents/apex.agent.md)
  - [`plugins/apex/com.github.copilot/agents/requirements.agent.md`](../../plugins/apex/com.github.copilot/agents/requirements.agent.md)
  - [`plugins/apex/com.github.copilot/agents/architect.agent.md`](../../plugins/apex/com.github.copilot/agents/architect.agent.md)
  - [`plugins/apex/com.github.copilot/agents/governance.agent.md`](../../plugins/apex/com.github.copilot/agents/governance.agent.md)
  - [`plugins/apex/com.github.copilot/agents/iac-planner.agent.md`](../../plugins/apex/com.github.copilot/agents/iac-planner.agent.md)
  - [`plugins/apex/skills/apex-workflow-engine/references/practical-workflow.md`](../../plugins/apex/skills/apex-workflow-engine/references/practical-workflow.md)
- **Changes:**
  - Define an explicit **per-step parent closure contract** (never a blanket "clean review closes any step" shortcut):
    - Parent direct closure is eligible **only** when **all** of the following hold:
      1. **All required independent reviews for that step** have completed and been recorded via `apex_review(record)`
         and validated via `apex_review(validate, verifyCurrent=true)` (e.g., Step 2 requires **both** Architecture
         review and Cost Estimate review).
      2. Every required review returned `overall_assessment: "APPROVED"` with `0 must_fix` and `0 should_fix`.
      3. Terminal `review_audit` recording, cycle-result selection, and step checkpointing are executed by the parent
         using `apex_session` (matching [`practical-workflow.md`](../../plugins/apex/skills/apex-workflow-engine/references/practical-workflow.md)).
      4. All step-specific deterministic checks (H2 order, manifest/contract/handoff checks) already passed on the
         current artifact hashes and are attested in the specialist's `REVIEW_REQUIRED` handoff receipt.
      5. Independent human approval / gate authorization is already evidenced and recorded per gate rules (e.g., Step 4
         readiness and approval gates in [`iac-planner.agent.md`](../../plugins/apex/com.github.copilot/agents/iac-planner.agent.md)
         remain mandatory; use existing atomic transition where applicable).
    - If **any** condition is unmet — `NEEDS_REVISION`/`BLOCKED`, unresolved `should_fix`, missing second review,
      unverified step-specific checks, or missing readiness/approval evidence — control **must** return to the
      specialist agent.

---

### Phase 3 — Trim Hot-Path Prompt Bloat & Batch `apex_session` Calls *(Target: ~3–5 min saved per step)*

1. **Keep hot-path agent prompts under 20 KB & avoid unsafe validation caching**
   - Extract standalone brownfield assessment, multi-subscription intake, and rare recovery procedures from
     [`requirements.agent.md`](../../plugins/apex/com.github.copilot/agents/requirements.agent.md) (`28.9 KB`) and
     [`architect.agent.md`](../../plugins/apex/com.github.copilot/agents/architect.agent.md) (`28.4 KB`) into
     on-demand skill references loaded only when those modes are active.
   - Eliminate redundant mid-step `validate_sku_manifest` calls within a single turn, **without** caching validation
     results by manifest SHA-256 alone (since [`validate-sku-manifest.mjs`](../../tools/scripts/validate-sku-manifest.mjs)
     also depends on companion Markdown, session state, VNet references, schema, and time-dependent freshness). Always
     rerun `validate_sku_manifest` at step gates (or key any future cache on all dependent file hashes + freshness
     inputs).

2. **Compound `apex_session` batching with explicit failure semantics**
   - Add a compound batch action in [`tools/mcp-servers/apex-mcp/src/server.ts`](../../tools/mcp-servers/apex-mcp/src/server.ts)
     (backed by `apex-recall`) so recording multiple material inputs + granting phase scope + syncing assessment views +
     checkpointing can execute in **1–2 MCP calls** instead of 6–10 sequential turns.
   - **Failure & provenance semantics:**
     - Define strict execution ordering and pre-validation before state mutation; either commit atomically in a single
       `write_state` transaction or return explicit per-operation receipts with resumable partial-failure status so
       authority and projections can never drift silently.
     - Never infer human approval or gate authorization from a successful batch call (`permission_granted: false`
       invariant preserved on every record).

---

### Phase 4 — Step-Scoped Agent-Driven E2E Canaries *(Eliminates 40m Monolithic Timeout)*

- **Files:**
  - [`tools/scripts/e2e-bicep-canary.mjs`](../../tools/scripts/e2e-bicep-canary.mjs)
  - [`tools/scripts/e2e-terraform-canary.mjs`](../../tools/scripts/e2e-terraform-canary.mjs)
- **Changes:**
  - Replace the single 40-minute monolithic `copilot -p` invocation in `--agent-driven` mode with **step-scoped
    invocations** (`Step 1` → `Step 2` → `Step 3.5` → `Step 4` → `Step 5`) sharing the same `workspace`,
    `isolatedHome`, and `apex_session` state.
  - **Reconciliation & step-completion receipts (prevents duplicate consequential work):**
    - Never treat process exit `0` alone as proof that a step completed. Require a validated step-specific completion
      receipt verified against persisted `00-session-state.json` (step status `complete`, required artifacts/hashes
      present) before advancing to the next step.
    - Before retrying after a per-step timeout (`ETIMEDOUT`, cap: 1 retry per step), reconcile persisted session state,
      `events.jsonl` review records, and `request-ledger.json` outstanding pricing reservations so retries resume from
      actual persisted state rather than re-dispatching completed reviews, re-spending pricing budget, or re-crossing a
      gate.
  - Record per-step duration, turn counts, reconciliation state, and token totals in `run-<runId>.json`.
  - Keep zero cloud writes in preview mode and preserve all existing static/handoff/tree-hash assertions.
  - **Tests:** Add unit tests in [`tools/tests/e2e-harness.test.mjs`](../../tools/tests/e2e-harness.test.mjs) covering
    timeout-after-dispatch reconciliation and timeout-after-completion recognition.

---

## Verification & Success Metrics

| Gate / Target | Baseline (Post-`jonathan-vella/apex-vnext#628`) | Target (After Phases 1–4) |
|---|---|---|
| Pricing subagent turns (6 resources) | ~30 sequential turns (`~3–4m` + bounce-back) | **≤6 turns** (`<60s`, 1 pass, 0 bounce-backs) |
| Interactive Step 1 (`02-requirements`) | ~6–8 minutes (2 cold starts) | **≤3 minutes** (1 specialist pass on clean `APPROVED`) |
| Interactive Step 2 (`03-architect` + pricing) | ~15–27 minutes (3 dispatches) | **≤5–7 minutes** (1 architect pass + 1 pricing pass) |
| Full Steps 1→5 `--agent-driven` preview (Bicep & Terraform) | Timed out at 40m in Step 2 | **Completes Steps 1→5** with valid `05-iac-handoff.json` |
| Deterministic & parity suites | `npm run test:all`, `pytest`, `test:e2e-unit` green | **100% green**, zero weakened gates or tests |

### Measured Post-Optimization Benchmark (`v1.2.1`, 2026-12-06)

Ran step-scoped `--mode preview --agent-driven --keep-workspace` on `main` (`dd56f71e`) after merging all 4 phases:

| Track / Run ID | Step 1 (`Requirements`) | Step 2 (`Architect`) | Key Improvements Verified |
| --- | --- | --- | --- |
| **Bicep** (`run-mxc8amak-99a84c`) | **PASS** — `512.0s`, `66` turns (`2.75M` in / `28.4k` out, `450.3s` LLM) | Stopped cleanly at `322.2s` (`46` turns) on no-shell `python` chart permission denial (`phase_1_execution_blocked`) | Zero 40m timeouts, zero orphaned processes; Step 2 receipt validator caught the no-shell chart blocker immediately in `5.4m` instead of looping for 40m |
| **Terraform** (`run-mxc8tdh7-114b18`) | **PASS** — `16` LLM turns (`76.0s` LLM time, `745.8k` in / `3.3k` out; `817.2s` wall incl. upstream stall) | Stopped cleanly at `720.3s` (`69` turns) on `USER_INPUT_REQUIRED` (`private_delivery_and_client_path` dependency check) | **85% reduction in Step 1 LLM turns** (`109 → 16`) and **85% reduction in Step 1 input tokens** (`4.92M → 0.75M`); single-pass parent review closure eliminated cold-start specialist #2 |

