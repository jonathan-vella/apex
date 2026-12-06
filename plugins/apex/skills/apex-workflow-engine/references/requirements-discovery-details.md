# Requirements Discovery Details & Assessment Exceptions

On-demand reference for [`02-requirements.agent.md`](../../../com.github.copilot/agents/02-requirements.agent.md).
Load this reference when building interactive discovery forms, running an Assessment / existing-workload intake,
or handling cost-monitoring / Phase 1–4 field-level rules.

## Assessment & Standalone Mode Exceptions

For explicit `decisions.workflow_mode=assessment`, use
[standalone assessment](standalone-assessment.md).
Evidence-only mode does not dispatch `02-Requirements` or synthesize requirements. In requirements-led mode,
capture known objectives/flows/targets (`--stage business`) and human-attested operational/security practices
(`--stage practices`) with `requirements-discovery.mjs --assessment-mode requirements_led`,
accept Unknown, and return business and practice context to the parent without Gate 1, SKU elicitation,
manifest creation or a separate Requirements review cycle.

For `scenario` = Assessment, follow the
[existing-workload assessment contract](../../apex-azure-defaults/references/existing-workload-intake.md#assessment-questions-and-unresolved-gaps):
- Ask only when scope, read authorization, or business intent needed to interpret the assessment is genuinely
  ambiguous. Do not gate on absent service/hosting choices, future SKU or reservation preferences, a hard/soft
  budget classification, cost-alert recipients, or undefined performance/SLA/recovery targets.
- Preserve supplied answers; describe absent evidence or targets as unknowns in the artifact, not invented or
  empty material inputs. This exception does not weaken scope approval, independent review, security/governance
  requirements, or Gate 1.
- Do not run implementation service-selection, tier/NFR-profile or Phase 3j preference interviews. Record only
  services and SKUs supported by scoped evidence, using `observed-current` for known deployed SKUs. A missing
  SKU remains unknown; it is not a request for a future platform choice. Assessment does not require
  `decisions.sku_preferences_captured = true`.
- Capture human-attested operational and security practices (`--stage practices`: recovery drills,
  application/supply-chain security, CI/CD release gates, incident runbooks, FinOps cadence, and load testing,
  accepting Unknown), and record human-attested answers with explicit unverified provenance alongside assessment
  gaps.

## Discovery Form Construction (`requirements-discovery.mjs`)

- Build business/practices/migration/workload/access forms with `apex_requirements(action="discovery_form")`
  (or `node tools/scripts/requirements-discovery.mjs --stage <stage> --answers <owned-answer-snapshot.json>`)
  and the complete captured-answer ledger. Use `business` first, then only applicable branches.
- Retain its separate `context` with the complete answer ledger for applicability preflight; forward it alongside
  delegated forms, never inside the native `message`/`requestedSchema` payload.
- `requestedSchema` contains only `properties`. Never add root `type`, `required`, `additionalProperties` or
  other full JSON Schema constraints. Direct `ask_user` receives only `message` and `requestedSchema`.
  Delegated requests list unresolved names in `needed_inputs` outside the schema.
- Persist the helper's APEX-local `request_id` before display and retain it with actual returned answers;
  follow [input request provenance](practical-workflow.md#input-request-provenance).
- Native choice fields already accept freeform. Never add `*_other`, “if Other, explain” or “not applicable”
  fields to the same form. Ask a dependent follow-up only after its actual trigger, omit every field already
  answered, and never ask company category and employee count as separate inputs.
- Suggest understandable choices and “Not sure — guide me”; normalize unambiguous selected labels/casing to
  canonical values while retaining the original answer (e.g., Sweden Central → `swedencentral`).
- Every new delegated invocation receives the entire current answer ledger, preserving custom values, unknowns,
  skipped conditional branches, and all previously answered phases.

## Phase 1–4 Field-Level Rules

- **Phase 1 (Business):** Collect project name, industry, Startup/Mid-market/Enterprise category, workload
  description, concrete business outcome, scenario, target environments, and timeline. Only after
  Migration/Modernization/Assessment is selected, ask current platform, pain points, and preserved parts
  (never ask those for greenfield).
- **Phase 2 (Workload & Cost Monitoring):** Ask concurrency for web/API workloads and throughput/TPS for
  data-heavy/event-driven/IoT workloads. Carry explicit “not sure” values to Architect as unresolved inputs.
  For implementation planning, capture `cost_alert_emails` (validated multi-email list; a known Git email may
  be offered, not assumed). For dev/sandbox-only environments (excluding prod/staging), offer:
  - `enforced`: budget, cost Action Group, and anomaly alert.
  - `minimal`: budget only for cost monitoring; operational alerts remain (explain Owner-role notice behavior).
  - `deferred`: require rationale and valid `YYYY-MM-DD` expiry in `cost_monitoring_exception` (ask only after
    `deferred` is selected).
  Prod/staging always uses `enforced`. Unknown recipient role membership is recorded for Planner to verify.
- **Phase 3 (Service Scope & SKU Preferences):** For implementation planning, follow
  [service-class-menu.md](../../apex-azure-defaults/references/service-class-menu.md) (`A → B → C → 3i → 3j`).
  Cover every applicable SKU/sizing class without reopening settled choices. Empty `services[]` is valid only
  after explicit no-preference answers for every applicable class. Set `decisions.sku_preferences_captured = true`
  only when elicitation is complete.
- **Phase 4 (Security, Compliance & Operations):** Capture compliance applicability (explicit none is valid),
  frameworks, residency, authentication, target region, and user-facing access intent (existing corporate/VPN,
  new secure path, application-only, private runners, or help designing). Never require monitoring handoff
  contacts, accountable teams, principal IDs/actions, exact API caller runtime, SQL admin object IDs, or
  fallback tag values just to finish discovery; leave exact technical bindings as explicit open inputs for
  Architecture/Governance/Planner. Flag global services for EU Data Boundary validation; greenfield external
  identity uses Entra External ID.
