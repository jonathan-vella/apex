---
name: apex-waf-assess
user-invocable: true
description: Run a standalone Azure Well-Architected Framework (WAF) assessment on an existing workload from live read-only Azure state, local IaC/diagrams, or both, producing a five-pillar WAF report, architecture diagram, Cost Management report with visual charts, and prioritized Excel/Markdown action register. Portable plugin successor to legacy /waf-assess-existing.
---

# APEX Standalone WAF Assessment

Coordinate a standalone existing-workload Well-Architected Framework assessment through **`APEX`**, not an infrastructure delivery run.

1. Load `skills/apex-workflow-engine/references/standalone-assessment.md`.
2. At `scope` intake, call `apex_health` first to check mandatory prerequisites (`microsoft-docs` + `azure`) and `companions.apexDiagrams.installed`:
   - If `companions.apexDiagrams.installed` is `false`, pass `"diagram_tool": "mermaid"` in the `assessmentRequest` payload before calling `apex_session(action="assessment")` (when `true`, omit `diagram_tool` or pass `"python"` so full 4K AAC `.py`/`.png`/`.svg` diagrams are used).
   - Read only `$PLUGIN_ROOT/skills/apex-workflow-engine/references/standalone-assessment.md` and `$PLUGIN_ROOT/server/schemas/session-state.schema.json` (`assessmentRequest`) before initializing recall via `apex_session(action="init")` and `apex_session(action="assessment")`; defer worker scripts (`collect-assessment-*`, `render-assessment-*`, `assessment-waf-scores.mjs`, `export-waf-review-csv.mjs`, `validate-assessment-diagram.py`) to delegated phase owners (`apex:requirements`, `apex:architect`, `apex:design`).
3. Select `workflow_mode=assessment` explicitly with an authorized upfront scope:
   - **Scenario:** `requirements_led` (runs `apex:requirements` for guided `business` and `practices` forms with `Unknown` accepted) or `evidence_only` (skips the interview and assesses observed Azure/IaC state only).
   - **Source:** `azure` (read-only live subscriptions), `iac` (local Bicep/Terraform/`azure.yaml`/diagrams with no Azure sign-in), or `combined` (both, identifying deployment drift).
   - **Workload Context (optional):** Capture known `workload_context` (`environment_tier`, `lifecycle`, `expected_lifespan_months`, `criticality`, `operating_schedule`, `data_sensitivity`, `accepted_tradeoffs`, `notes`) once in `_meta/assessment-scope.json` for both `evidence_only` and `requirements_led` modes (`unknown`/omitted accepted) so quick-win rules, `_meta/waf-checks.json` (`context_basis`), and Action Register dispositions correlate findings against the same owner-approved context without excusing baseline security hygiene or orphaned-resource waste.
   - **Guardrails:** Read-only access only. Never read secrets, keys, connection strings, or certificates, and never modify Azure resources. Do **not** require `01-requirements.md`, a numeric Step 1 approval, future service/SKU choices, budget-cap classification, cost-alert recipients, performance targets, or other implementation preferences to begin or complete the assessment. Record unavailable targets and controls as explicit unknowns/evidence gaps — never infer answers, compliance, remediation ability, or approval.
4. Load `$PLUGIN_ROOT/skills/apex-azure-defaults/references/existing-workload-intake.md` at evidence intake. Reuse captured answers and ask only when scope, read authorization, or business intent is genuinely ambiguous. Follow input request provenance in `$PLUGIN_ROOT/skills/apex-workflow-engine/references/practical-workflow.md` (§ Input Request Provenance): persist the discovery helper's APEX-local `request_id` before displaying only its native `form`, retain the actual response receipt, and record confirmed material inputs via `apex_session` without requiring `ask_user` to return an SDK request ID.
5. In installed plugin mode, invoke bundled assessment helpers under `${PLUGIN_ROOT}`:
   - Node scripts: `${PLUGIN_ROOT}/server/scripts/{assessment-waf-scores,collect-assessment-cost,assessment-cost,assessment-action-register,export-waf-review-csv}.mjs`
   - Python scripts: `${PLUGIN_ROOT}/server/python/{collect-assessment-evidence,render-assessment-charts,render-assessment-action-register,validate-assessment-diagram}.py`
6. Deliver one terminal bundle under `agent-output/<project>/`:
   - Five-pillar WAF report (`02-architecture-assessment.md`, including reviewed 5-pillar Quick Wins from `_meta/quick-wins.json`) + deterministic `_meta/waf-scores.json`
   - Existing-state architecture diagram (mandatory for standalone assessments; validated via `validate-assessment-diagram.py`)
   - Cost Management report (`03-cost-management-report.md`) + visual charts (`visual_charts: true` → `assets/02-waf-posture.{png,svg}`, `assets/03-cost-trends.{png,svg}`, `assets/03-cost-drivers.{png,svg}`). For Azure report actual spend, trends, and available forecast; for IaC report labelled estimates. **Missing cost evidence is not zero.**
   - Prioritized nonbinding Action Register (`04-assessment-action-register.md` + `assets/04-assessment-action-register.xlsx`) for Azure/combined runs or when `action_register: true` is requested for IaC-only runs
   - Optional Microsoft WAF / WARP CSV export via `export-waf-review-csv.mjs`
   - Validate Markdown report H2 order via `apex_iac(action="check_h2_order")`.
7. Run independent `rubber-duck` reviews (following `$PLUGIN_ROOT/skills/apex-azure-defaults/references/rubber-duck-review-contract.md`, recorded via `apex_review(action="record")`) and pause for one final bundle acceptance (no intermediate Requirements/Architecture/Design approval gates). Assessment completion is terminal — never advance into Governance, IaC planning, CodeGen, or deployment.
