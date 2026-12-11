# APEX Repo Onboarding Experience (`/apex-onboard` + CLI + Reusable Governance Action)

## Status

- **State**: Completed (Merged in `jonathan-vella/apex-vnext#626`, shipped in `apex@apex-plugins` **v1.2.0**; default action ref upgraded to 40-char peeled commit SHA in `jonathan-vella/apex-vnext#648`)
- **Owner**: Jonathan Vella ([@jonathan-vella](https://github.com/jonathan-vella)) with GitHub Copilot
- **Created**: 2026-12-05
- **Updated**: 2026-12-05 (Completed & published in `v1.2.0`)
- **Scope**: Provide a guided, idempotent repository onboarding experience for adopters of `apex@apex-plugins` via
  both an interactive **`/apex-onboard`** skill and a standalone **Node 26 CLI**, backed by a **least-privilege**
  Entra ID OIDC + reusable GitHub Action (`jonathan-vella/apex-plugins/actions/governance-baseline`) and 4 opt-in
  repo hygiene/guardrail modules.

## Motivation

Legacy APEX included an option to create an Azure identity and GitHub Action to extract Management Group-level Azure
Policy assignments into a repo folder. In `apex-vnext`, the **consumption side** partially exists:

- Schema: [`tools/schemas/governance-baseline.schema.json`](../../tools/schemas/governance-baseline.schema.json)
  (`governance-baseline-v1`, wrapping per-subscription `governance-constraints-v1` envelopes)
- Loader & discovery engine:
  [`discover.py`](../../plugins/apex/skills/apex-azure-governance-discovery/scripts/discover.py),
  [`governance_baseline.py`](../../plugins/apex/skills/apex-azure-governance-discovery/scripts/governance_baseline.py),
  [`render_cached_governance.py`](../../plugins/apex/skills/apex-azure-governance-discovery/scripts/render_cached_governance.py)
- Consumer: `governance` Phase 0.45
  ([`baseline-check.md`](../../plugins/apex/skills/apex-azure-governance-discovery/references/baseline-check.md))
  short-circuits live Azure calls when `.github/data/governance-policy-baseline.json.gz` is present and complete.

What is missing is a first-class **adopter repository onboarding experience** that:

1. Replaces legacy static-secret / broad-role setup with **least-privilege Entra ID OIDC** + a **reusable GitHub
   Action** published in `jonathan-vella/apex-plugins` (no copied collector scripts drifting in adopter repos).
2. Clarifies and enforces the exact boundary between a **committed repo baseline** and the **`corp-policy-v1`
   private-evidence contract** (`policy-source.md` / `apex-recall`).
3. Lets adopters opt into complementary repo guardrails (Git hooks, Copilot hooks, repo hygiene/org defaults, PR IaC
   validation) from one coherent, idempotent flow.

## Key Architectural Decisions

1. **Explicit Contract Boundary with `corp-policy-v1` (No Silent Bypass):**
   - Under [`policy-source.md`](../../plugins/apex/skills/apex-azure-governance-discovery/references/policy-source.md),
     formal `corp-policy-v1` Governance/CodeGen/Deploy requires authorized, owner-only, project-bound snapshots
     retained **outside Git** (`--retain-rule-evidence`). `discover.py` explicitly rejects `--retain-rule-evidence`
     inside a Git repository, and `apex-recall` validates private indexes and project-matching snapshots rather than
     the gzip baseline wrapper.
   - Therefore, `.github/data/governance-policy-baseline.json.gz` is explicitly scoped as an **adopter-owned,
     tenant-collected cached baseline** for:
     - Fast pre-Architecture / offline policy awareness and `04g-governance` Phase 0.45 advisory/legacy cached runs.
     - **Not** a silent substitute for `corp-policy-v1` private rule evidence at formal IaC/Deploy gates.
   - **Freshness & Project Binding**: Preserve original discovery timestamps (never overwrite with render time), run
     the scheduled collector **every 3 days** (not weekly) so a single missed run does not exceed the 7-day TTL, and
     validate TTL + target/project binding explicitly on read (extending `render_cached_governance.py` where needed so
     project binding is verified rather than silently inherited from the collector).
   - **Future option (tracked, not faked in v1)**: Private external storage (e.g., private Azure Storage / artifact
     store) with an explicitly authorized `apex-recall` import path for full `--retain-rule-evidence` snapshots.

2. **Least Privilege Everywhere (Non-Negotiable):**
   - **Azure RBAC (Runtime Collector)**: Never default to `Reader` or `Contributor`. Bootstrap a dedicated custom RBAC
     role (`APEX Policy Baseline Reader`) with the minimal read-only actions required for MG traversal and policy
     discovery (zero `*/write`, `*/delete`, `*/action`, or `DataActions`):
     - `Microsoft.Management/managementGroups/read`
     - `Microsoft.Management/managementGroups/descendants/read`
     - `Microsoft.Resources/subscriptions/read`
     - `Microsoft.Authorization/policyAssignments/read`
     - `Microsoft.Authorization/policyDefinitions/read`
     - `Microsoft.Authorization/policySetDefinitions/read`
     - `Microsoft.Authorization/policyExemptions/read`
   - **Ancestor-MG Inheritance Honesty**: Assigning this role at the target MG covers assignments/definitions at or
     below that MG (plus built-in definitions), but custom definitions/assignments defined on **ancestor MGs** remain
     outside scope and cause `discover.py` to record `ancestor_scope_forbidden` (`PARTIAL`). Onboarding will explain
     this clearly, optionally support assigning the same read-only role at a narrowly scoped authorized ancestor MG,
     and never claim the 7 actions at a child MG guarantee `COMPLETE` coverage without testing real nested-MG setups.
   - **Bootstrapper vs Runtime Privilege Separation**: Document and preflight the **human bootstrapper's** one-time
     administrative permissions separately from the runtime collector's role:
     - Entra ID: *Application Administrator* or *Cloud Application Administrator* (to create App Registration, SP, and
       Federated Identity Credential).
     - Azure RBAC: *Owner* or *User Access Administrator* + custom-role creation permission at the target MG scope.
   - **Entra ID Auth & Environment Protection (Fail-Closed)**:
     - Workload Identity Federation (OIDC) only — **no client secrets**.
     - Preferred subject: `repo:<owner>/<repo>:environment:apex-governance` **only when** the bootstrap script
       successfully configures/verifies GitHub Environment protection rules (deployment branch policy restricted to
       the default branch + optional required reviewers).
     - **Fail-closed fallback**: If GitHub Environment protections cannot be configured (e.g., private repo on a plan
       without Environments), do **not** create an unprotected environment credential; fall back to
       `repo:<owner>/<repo>:ref:refs/heads/<default-branch>` and verify branch protection on the default branch.
     - Workflow `azure/login` uses `client-id`, `tenant-id`, and `allow-no-subscriptions: true` so MG-only identities
       (or empty MGs) authenticate cleanly without requiring a hardcoded subscription ID.
   - **GitHub Actions Permissions & PR Automation**:
     - Top-level `permissions: {}` (deny all); job-level grants restricted strictly to `id-token: write`,
       `contents: write`, and `pull-requests: write`. All external actions (`actions/checkout`, `actions/setup-python`,
       `azure/login`) pinned by full commit SHA.
     - Preflight whether repo/org settings allow Actions to create PRs; document that `GITHUB_TOKEN`-created PRs do
       not trigger `on: pull_request` workflows (and document an optional narrowly scoped GitHub App token when
       automatic PR checks on baseline updates are required).
     - Deterministic PR branch (`chore/apex-governance-baseline`), clean no-op when policy findings/metadata have not
       changed (avoiding timestamp-only PR churn).
   - **Continuous Privacy & Visibility Guard**:
     - Treat tenant/subscription IDs and policy assignments as sensitive even in private repositories.
     - Require explicit user confirmation of the storage model and repo recipients during onboarding.
     - Re-verify repository visibility **inside the scheduled workflow before committing/opening a PR** (fail closed
       if a repo was switched to public after onboarding).
     - Never print raw subscription/tenant IDs or policy payloads to workflow logs or step summaries; document
       revocation and Git history purge steps (`git filter-repo`) if visibility ever changes.

3. **Dual Entry Points, Single Deterministic Engine & Clear Distribution:**
   - All detection, templating, managed-block merging, and `--dry-run` planning live in one Node 26 script:
     `tools/scripts/apex-onboard.mjs` (zero external dependencies).
   - **Distribution**:
     - Bundled inside the plugin at `plugins/apex/server/scripts/apex-onboard.mjs` (invoked by `/apex-onboard` or
       directly from `~/.copilot/installed-plugins/...`).
     - Also published at `scripts/apex-onboard.mjs` in `jonathan-vella/apex-plugins` (alongside
       `setup-{windows,macos,linux}.*`) with a pinned-tag + SHA-256 download/run command for non-plugin or
       platform-team CLI usage.
   - **Interactive Skill (`/apex-onboard`)** runs `apex_health`, inspects the repo, collects opt-in modules via
     `ask_user`, previews changes with `--dry-run`, and applies on confirmation.
   - **Standalone CLI** supports both interactive TTY prompts and non-interactive flags (`--modules`, `--mg-id`,
     `--iac`, `--dry-run`, `--yes`, `--json`).

4. **Published Composite Action Runtime Closure (`jonathan-vella/apex-plugins`):**
   - Package `actions/governance-baseline/` inside `dist/plugins/actions/governance-baseline/` via
     [`build-plugins.mjs`](../../tools/scripts/build-plugins.mjs) with a **self-contained runtime closure** (either
     bundled directly under `actions/governance-baseline/scripts/` + `schemas/` or verified relative to
     `${{ github.action_path }}`):
     - `collect_mg_baseline.py`
     - `discover.py` + `render_governance.py` + `governance_baseline.py` (full Python import closure)
     - `governance-baseline.schema.json` + `governance-constraints.schema.json`
   - `action.yml` explicitly installs/pins Python 3.15 (`actions/setup-python` pinned by SHA) and validates output
     against `governance-baseline.schema.json` using a deterministic bundled validator (zero unpinned `pip install`
     at runtime).
   - [`validate-plugins.mjs`](../../tools/scripts/validate-plugins.mjs) validates the action's file closure, SHA pins,
     and schema presence on every build.

5. **Idempotent Managed Blocks & Advisory Hook Boundaries:**
   - Re-running `/apex-onboard` or the CLI updates only APEX-managed sections (`# BEGIN APEX MANAGED` /
     `# END APEX MANAGED` in `.gitignore`, safe YAML-aware merging in `lefthook.yml` preserving user hooks and
     reporting conflicts rather than clobbering).
   - Explicitly document Git hooks and repo Copilot hooks as **advisory developer guardrails** — not a complete
     secret-leak boundary (pair with GitHub Secret Scanning / Push Protection).

## Opt-In Onboarding Modules (v1)

| ID | Module | Artifacts Generated / Updated | Notes |
|---|---|---|---|
| `governance-baseline` | **MG Governance Baseline (Least-Privilege OIDC + GH Action)** | • `scripts/setup-apex-governance-oidc.{ps1,sh}` (preflights admin perms, creates Entra App/SP, configures protected `apex-governance` GitHub Environment or default-branch OIDC fallback, creates custom `APEX Policy Baseline Reader` role at MG scope, sets `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `APEX_MG_ID` via `gh`)<br>• `.github/workflows/apex-governance-baseline.yml` (every-3-days `schedule` + `workflow_dispatch`, `permissions: {}`, runtime visibility check, `azure/login` with `allow-no-subscriptions: true`, `jonathan-vella/apex-plugins/actions/governance-baseline@<pinned-ref>`, deterministic PR creation) | Explicitly scoped as adopter cached baseline (does not bypass `corp-policy-v1` private-evidence gates); fail-closed on public repos and missing environment protections. |
| `git-hooks` | **Git Hooks (`lefthook`)** | • `lefthook.yml` (single-line Windows-safe entries, no double quotes; safe merge preserving user hooks)<br>• Thin `scripts/hooks/` wrappers for selected IaC tool (`bicep build`/`lint`, `terraform fmt -check`/`validate`) + staged-content guard (inspects `git diff --cached` for credential/secret patterns, `.tfvars` secrets, `.env`, and raw private policy snapshots)<br>• Preflights `lefthook` binary availability and offers `lefthook install` | Advisory developer guardrail; only activates hooks for tools used in the repo; tested on Windows + POSIX. |
| `repo-hygiene` | **Repo Hygiene & Org Defaults** | • `.gitignore` managed APEX block (`.terraform/`, `*.tfstate*`, `.env`, local private previews)<br>• `.apex/defaults.json` validated against new `tools/schemas/repo-defaults.schema.json` (preferred IaC tool, default Azure region, naming prefix, mandatory tags, default policy source mode) | Wired with typed reader & explicit precedence (explicit user input > project state > `.apex/defaults.json` > APEX defaults) in `/apex-start` and `02-requirements`. |
| `copilot-hooks` | **Repo-Level Copilot Hooks** | • `.github/hooks/apex-repo-hooks.json` (complementary to plugin's built-in advisory `preToolUse` cloud-command guard): optional `postToolUse` IaC formatter (`bicep format` / `terraform fmt`) and `preToolUse` staged/write path guard for private policy state & `.env`/secret files | Layered cleanly on top of plugin-bundled hooks; composition tested on Windows + POSIX; explicitly documented as advisory. |
| `ci-iac-validation` | **PR CI IaC Validation** | • `.github/workflows/apex-iac-validate.yml` (`permissions: {}` top-level, `contents: read` job-level, SHA-pinned actions, triggers on PRs touching `infra/**` or `agent-output/**`): Bicep build/lint and/or Terraform fmt/validate + optional governance baseline age advisory (>7 days) | Fully read-only; requires no Azure credentials. |

## Implementation Phases

### Phase 1 — MG Baseline Collector, Reusable Composite Action & Path Fixes
- [x] Add `plugins/apex/skills/apex-azure-governance-discovery/scripts/collect_mg_baseline.py`:
  - Enumerates descendant subscriptions under `--management-group-id` via ARM Management Groups descendants API,
    **following `@odata.nextLink` pagination**.
  - Fetches subscription metadata (`/subscriptions/{id}`) to accurately classify `disabled`, `AAD_quota`,
    `unreadable`, and `processing_error` entries into `subscriptions_excluded`.
  - Enforces strict accounting invariants (`subscriptions_discovered == subscriptions_processed +
    len(subscriptions_skipped) + len(subscriptions_excluded)`); any failed/unverifiable page or read forces
    `coverage_status = "PARTIAL"` (never `"COMPLETE"`).
  - Runs `discover.py` per active subscription, preserves original discovery timestamps, writes gzipped
    `.github/data/governance-policy-baseline.json.gz`, validates against `governance-baseline.schema.json`, and
    emits compact non-identifying summary JSON to stdout.
- [x] Fix stale `.github/skills/...` and `/tmp` references in
  [`baseline-check.md`](../../plugins/apex/skills/apex-azure-governance-discovery/references/baseline-check.md) and
  update [`render_cached_governance.py`](../../plugins/apex/skills/apex-azure-governance-discovery/scripts/render_cached_governance.py)
  to validate TTL and explicit project binding rather than silently reusing collector metadata.
- [x] Add `actions/governance-baseline/action.yml` with pinned `actions/setup-python` (Python 3.15), bundled
  import/schema closure, runtime visibility re-check helper, and schema validation.
- [x] Update [`tools/scripts/build-plugins.mjs`](../../tools/scripts/build-plugins.mjs) and
  [`tools/scripts/validate-plugins.mjs`](../../tools/scripts/validate-plugins.mjs) to package and validate
  `dist/plugins/actions/governance-baseline/` (closure, SHA pins, schema presence).
- [x] Add unit tests (`test_collect_mg_baseline.py`): paginated descendants (`nextLink`), excluded subscriptions
  (`disabled`, `AAD_quota`, `unreadable`, `processing_error`), failed page → `PARTIAL`, nested-MG `PARTIAL`
  (`ancestor_scope_forbidden`), empty-MG handling, and schema validation; plus a published-shaped action smoke test.

### Phase 2 — Core Onboarding Engine, Org Defaults Schema & Standalone CLI (`apex-onboard.mjs`)
- [x] Add `tools/schemas/repo-defaults.schema.json` (`repo-defaults-v1`) and wire typed reading + precedence into
  `/apex-start` and `02-requirements` (with unit tests).
- [x] Create `tools/scripts/apex-onboard.mjs` (Node 26, zero external dependencies):
  - Repo inspection: git root, GitHub remote + visibility check, existing IaC files, existing hooks/workflows,
    Actions PR-creation setting preflight.
  - Template renderers for all 5 modules (including least-privilege 7-action custom RBAC role JSON, fail-closed
    environment-protection setup in OIDC bootstrap scripts, `allow-no-subscriptions: true`, every-3-days schedule,
    staged-content scanning hook, and deterministic no-op PR branch logic).
  - Idempotent file writer with managed-block markers, safe YAML merge for `lefthook.yml`, `--dry-run`, `--yes`,
    `--json`, and interactive TTY fallback.
- [x] Bundle `apex-onboard.mjs` into both `plugins/apex/server/scripts/apex-onboard.mjs` and
  `dist/plugins/scripts/apex-onboard.mjs` via `build-plugins.mjs`.
- [x] Add unit tests in `tools/tests/` covering: fresh repo onboarding, re-run idempotency, safe `lefthook.yml`
  merging, staged-content secret/private-path scanning, Bicep vs Terraform selection, least-privilege custom role
  assertions (no `Reader`/`Contributor` wildcards), fail-closed environment protection & public-repo guards, and
  Windows/POSIX hook composition.

### Phase 3 — `/apex-onboard` Skill, Gate Alignment Tests & Documentation
- [x] Create `plugins/apex/skills/apex-onboard/SKILL.md` and `plugins/apex/skills/apex-onboard/references/`
  (bootstrapper vs runtime least-privilege RBAC guide, ancestor-MG inheritance behavior, GitHub App token option for
  PR checks, and visibility-change revocation/history-purge runbook).
- [x] Add an end-to-end `policy-source` → checkpoint → Governance gate test confirming committed baselines never
  silently bypass `corp-policy-v1` private-evidence requirements.
- [x] Update [`docs/plugin/USER-GUIDE.md`](../plugin/USER-GUIDE.md) with an Onboarding section covering both
  `/apex-onboard` and the pinned standalone CLI invocation.
- [x] Run full verification: `npm run test:all`, `validate:plugins`, and dry-run smoke test against a temporary git
  repo.

## Verification Gates

1. **Contract & Gate Integrity**: End-to-end test proves `.github/data/governance-policy-baseline.json.gz` works for
   advisory/Phase 0.45 cached reads (with TTL + project binding validated) and never silently bypasses
   `corp-policy-v1` private-evidence gates.
2. **Least-Privilege & OIDC Hardening**: Custom RBAC role template contains only the 7 read-only actions; bootstrap
   fails closed if `apex-governance` environment branch protections cannot be set; generated workflows declare
   `permissions: {}` at top level, pin external actions by full SHA, use `allow-no-subscriptions: true`, and re-check
   repo visibility before publishing.
3. **Collector Accuracy & Closure**: Paginated MG descendants (`nextLink`), subscription state/quota classification,
   accounting invariants, `PARTIAL` on any failed page or forbidden ancestor MG, schema validation against
   `governance-baseline.schema.json`, and published-shaped action smoke test all pass.
4. **Idempotency & Cross-OS**: Running `apex-onboard.mjs` twice produces zero diff on the second run and preserves
   user entries in `.gitignore` and `lefthook.yml`; all `lefthook.yml` entries follow the single-line,
   no-double-quotes Windows rule; hook composition (plugin + repo) is verified on Windows and POSIX.

## Autopilot Execution Decisions

- **Branch & PR**: Implement on `feat/apex-repo-onboarding`, commit per phase, open a **draft PR** (`do not merge`).
- **Publishing**: Local `npm run build:plugins` + `validate:plugins` + `npm run test:all` only — no version bump and no `publish-plugin.mjs --push`.
- **Generated workflow PR step**: Use built-in `gh pr create` + `git push` (zero extra third-party action).
- **`.apex/defaults.json` wiring**: Schema (`repo-defaults-v1`) + `apex-mcp` (`apex_requirements`) + `/apex-start` & `02-requirements`.
