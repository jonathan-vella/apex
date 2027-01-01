---
name: apex-testing
description: Repo-only contributor testing workflow for APEX. Covers deterministic T0 checks, parallel agent-driven preview simulation, fail-closed Gate A/B/C self-healing, authorized Stage 3 live deploys with verified teardown, and the bug-to-fixture rule. Never packaged into dist/plugins/.
---

# APEX Contributor Testing Workflow

This skill lives under `.github/skills/apex-testing/` and is **repo-only** (never copied into `dist/plugins/`). Use it when testing, debugging, or validating APEX changes before opening or merging a PR.

## Stage 1 — Deterministic T0 Checks (Fast, Zero Cloud Writes)

Run the full deterministic suite first:

```bash
npm run test:all
npm run test:e2e-unit
python -m pytest tools/apex-recall/tests plugins/apex/skills/apex-azure-governance-discovery/scripts -q
```

What this covers:
- Phase 1 in-process module tests, workspace containment, offline pricing replay (`tools/tests/fixtures/pricing-replay/`), skills runtime portability, onboarding, and packaging exclusions.
- `apex-mcp` TypeScript typecheck, build, and tests.
- `dist/plugins/` build, validation, Phase 4 lifecycle matrix, and isolated `COPILOT_HOME` smoke install.
- All `apex-recall` and governance discovery Python suites.
- E2E harness unit tests (locks, receipts, static policy gates, `tfplan` scope gates, Gate A/B/C transitions).

## Stage 2 — Parallel Full-Workflow Preview Simulation (Zero Cloud Writes)

Simulates a real user running Steps `1 -> 2 -> 3.5 -> 4 -> 5` plus IaC validation for **both Bicep and Terraform** in parallel against an immutable, digest-verified `dist/plugins/` snapshot:

```bash
npm run e2e:preview:parallel
```

Useful flags:
- `--tracks bicep` or `--tracks terraform` to run a single track.
- `--region swedencentral` to override the default region.
- `--report <path>` to write structured JSON results and the combined per-step timing table.
- `--keep-workspace` to retain temp run directories after passing runs (failing runs are always preserved).

Set `APEX_E2E_MODEL=<model-id>` to run the Bicep and Terraform canaries on a specific model instead of the runtime default.
A pass on a pinned model does not prove the default model passes.

### Fast Resume After Editing a Failing Step

When a track fails at Step `K`, rebuild the plugin and resume directly from Step `K`:

```bash
npm run build:plugins
node tools/scripts/e2e-bicep-canary.mjs --mode preview --agent-driven --resume <runId> --from-step <K>
# or
node tools/scripts/e2e-terraform-canary.mjs --mode preview --agent-driven --resume <runId> --from-step <K>
```

The harness restores the pre-Step-`K` baseline, invalidates Step `K` and downstream receipts, installs the rebuilt plugin into a fresh `COPILOT_HOME` with digest verification, and asserts Step `K` actually ran (`outcome !== "already_complete"`).

## Automated Self-Healing (Gate A -> Gate B -> Gate C)

Run the worktree-isolated self-healing loop against full-workflow previews:

```bash
npm run e2e:heal -- --agent-driven
```

Safety invariants:
- Fails closed on any `non_healable` track (zero repo edits).
- Runs the repair agent in a scrubbed `repairEnv` (`AZURE_*`/`ARM_*`/`AZD_*` removed) with a protected-path gate blocking edits to tests, schemas, `validate-plugins.mjs`, and `deploy.agent.md`.
- Verifies candidate fixes under an isolated read-only `verifyEnv` through three gates:
  - **Gate A**: Deterministic T0 (`test:all` + `pytest` + `e2e-harness.test.mjs`).
  - **Gate B**: Fast `--resume` + `--from-step K` on every failing track against the rebuilt candidate plugin digest.
  - **Gate C**: Clean unseeded Steps `1 -> 5` parallel preview across both tracks.
- Commits to an `autofix/e2e-*` branch and opens a Draft PR; never pushes `main` or auto-merges.

## Stage 3 — Authorized Live Deploy & Verified Teardown (Pre-Merge Gate)

Stage 3 executes real Azure deployments in the immutable approved sandbox subscription and **requires explicit human authorization** (`--sandbox-auto-approve`). Run Bicep and Terraform **sequentially** (enforced by the atomic cross-track sandbox live lock):

```bash
node tools/scripts/e2e-bicep-canary.mjs --mode live --agent-driven --include-design --live-waf --sandbox-auto-approve
node tools/scripts/e2e-terraform-canary.mjs --mode live --agent-driven --sandbox-auto-approve
npm run e2e:waf -- --core-only
npm run e2e:rfi
```

Additional human-equivalent E2E flags:
- `--include-design` exercises optional Step 3 (`apex:design`, `apex-python-diagrams` SVG + ADRs).
- `--live-waf` runs a live `source=combined` standalone WAF assessment against the deployed sandbox resource group before blocking teardown, plus Step 7 `apex:as-built` documentation.
- `npm run e2e:waf -- --core-only` installs only core `apex` + mandatory `microsoft-docs@awesome-copilot` & `azure@awesome-copilot` (without companion plugins) to verify Mermaid fallback (`diagram_tool: "mermaid"`) and core `diagram_io.py` WAF/cost charts.
- `npm run e2e:rfi` exercises `/apex-rfi-rfp` end-to-end across `apex` + `apex-rfi-rfp` + `apex-diagrams` (`pursuit-cost-estimate.json`, `audit_pursuit_skus_and_rates.py --validate-bundle`, `02-pursuit-response.md`, and filled Excel `.xlsx` matrix).

Safety contracts enforced before any cloud write:
- Immutable sandbox subscription and tenant allowlist.
- Atomic ownership-verified cross-track lock held through verified RG teardown (`--force-unlock` only if an owner PID is confirmed dead).
- L3 policy precheck (`PROCEED`).
- Bicep: effective `what-if` scope check (target RG only, zero destructive ops, no `Microsoft.Resources/deploymentScripts`).
- Terraform: pre-init static policy gate (provider/data allowlists, zero provisioners, harness-owned RG) + recursive `tfplan` JSON scope gate + required outputs check + strict `terraform destroy` error reporting.
- Blocking RG teardown polling `az group exists` until `false`.

## Stage 4 — Release-PR Exact-Byte Acceptance

Before a release PR is approved for publish, bind all acceptance to the exact release PR head SHA and built package digest:

1. Verify `git rev-parse HEAD` equals `gh pr view <PR> --json headRefOid`.
2. Rebuild once and record the `dist/plugins` SHA-256 plus exact PR head SHA.
3. Run deterministic checks and `npm run smoke:plugins` against that digest in Copilot CLI.
4. In a fresh Copilot App session, load the same digest and prove MCP discovery plus pre-execution hook denial with an inert cloud shim whose marker remains absent.
5. Re-run both acceptances after any release version, manifest, hook, or generated-payload change. A later App-only or CLI-only success does not supersede the other host's result.

Store the two results with the PR review evidence; do not infer exact-byte acceptance from earlier preview runs or a green package build.

## Bug-to-Fixture Rule

Every bug fixed from an E2E or live run must leave behind a deterministic regression test before merging:
- Pricing matching or catalog bug -> add a JSON fixture under `tools/tests/fixtures/pricing-replay/`.
- Harness, receipt, lock, or scope gate bug -> add a unit test in `tools/tests/e2e-harness.test.mjs`.
- Recall or governance discovery bug -> add a pytest case under `tools/apex-recall/tests/` or `plugins/apex/skills/apex-azure-governance-discovery/scripts/`.
