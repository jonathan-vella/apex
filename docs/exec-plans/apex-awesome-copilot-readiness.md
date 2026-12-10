# APEX Awesome Copilot Readiness & Submission Plan (`github/awesome-copilot`)

## Status

- **State**: In Progress — Workstreams 1–3 implemented; Workstream 4 (`v1.4.4` release & submission) pending merge (Target release: `apex@apex-plugins` **v1.4.4**)
- **Owner**: Jonathan Vella ([@jonathan-vella](https://github.com/jonathan-vella)) with GitHub Copilot
- **Created**: 2026-12-10
- **Updated**: 2026-12-10 (`rubber-duck` reviewed against `main` `e7222980` and `github/awesome-copilot` `fa4dd4cd`)
- **Scope**: Close all automated quality-gate blockers, supply-chain/trust-rubric gaps, installed-subtree closure gaps,
  and admission-evidence requirements prior to cutting `v1.4.4` and submitting `apex` to `github/awesome-copilot`.

## Context & Upstream Pipeline Grounding

Audited against:
1. Session `c1d32cc5-1d20-4e01-a6b7-499160f936d6` (*"Publishing plugin to awesome-copilot"*)
2. Upstream `github/awesome-copilot` (`fa4dd4cde6342196f2a9d235ee0efd7d211ba880`):
   - `.github/ISSUE_TEMPLATE/external-plugin.yml` & `.github/scripts/external-plugins/external-plugin-intake.mjs`
     (issue-based intake; contributors never open a direct PR editing `plugins/external.json` for initial listing)
   - `.github/scripts/external-plugins/external-plugin-validation.mjs` (`publicSubmission` policy)
   - `.github/scripts/external-plugins/external-plugin-quality-gates.mjs` & `external-plugin-quality-gates.yml`
     (`ubuntu-latest`, Node 22 runner executing spec validation, `@microsoft/vally@0.20.0`, `copilot plugin install`,
     version match, and peeled ref/SHA consistency)
   - `.github/scripts/lib/external-plugin-readme.mjs` & `website/src/lib/plugin-readme.ts` (catalog website rendering)
   - `.github/skills/awesome-copilot-plugin-review/SKILL.md` & `references/calibration.md` (AI + human maintainer
     admission rubric, including Calibration Case #4 on supply-chain/action pinning and §4 execution-boundary tracing)

---

## Current Readiness Matrix on `main` (`e7222980`, Post-PR `#646`)

| Gate / Criterion | Status | Evidence & Impact |
|---|---|---|
| Plugin name `"apex"` availability | **PASS** | Unused in both `plugins/` and `plugins/external.json` in `github/awesome-copilot` |
| Agent Plugins 1.0.0 `plugin.json` | **PASS** | Valid `$schema`, `name`, `version`, `description` (236/500 chars), `author`, `repository`, `homepage`, `license: "MIT"`, 10 valid lowercase `keywords` |
| Root `mcp.json` schema & launch contract | **PASS** | Lives at `plugins/apex/mcp.json`, `stdio` transport, `node` command, `${PLUGIN_ROOT}` cwd |
| `@microsoft/vally` `spec-compliance` | **PASS** | **41/41** skills pass Agent Skills spec compliance |
| `@microsoft/vally` `valid-refs` | **BLOCKER** | **21/41** skills fail (`45` `outside-skill-dir` `../apex-*/...` links in `SKILL.md`) |
| `LICENSE` inside `plugins/apex/` & `dist/plugins/` | **GAP** | `publish-plugin.mjs` preserves repo-root `LICENSE` on `apex-plugins`, **but** `build-plugins.mjs` omits `dist/plugins/LICENSE` and `dist/plugins/plugins/apex/LICENSE` (so users installing only `plugins/apex/` via `awesome-copilot` receive no `LICENSE` file) |
| Calibration Case #4 — Movable Action Tag in `apex-onboard.mjs` | **HIGH RISK** | `apex-onboard.mjs:46,357` scaffolds `uses: jonathan-vella/apex-plugins/actions/governance-baseline@v1.2.0` (a movable tag alongside `id-token: write` + `contents: write`) **and** `apex-onboard.test.mjs` is omitted from `package.json` `test:phase1` / CI (`RD-06`) |
| Calibration Case #4 — `curl \| bash` in `azd-deployment.md` | **MEDIUM RISK** | `apex-azure-prepare` (`azd-deployment.md:9`) and `apex-azure-deploy` (`azd-deployment.md:25`) contain `curl -fsSL https://aka.ms/install-azd.sh \| bash` |
| Installed-subtree runtime smoke gap (`RD-04`) | **GAP** | `smoke-plugin-install.mjs:65–81` installs the plugin into `COPILOT_HOME` via `copilot plugin install`, then spawns `apex-mcp` from `dist/plugins/` rather than from the materialized `installed-plugins/<marketplace>/apex` directory |
| Marketplace-agnostic installed path in `apex-python-diagrams` | **GAP** | Portable diagram fallback checks `~/.copilot/installed-plugins/apex-plugins/apex/...` — users installing via Awesome Copilot (`copilot plugin install apex@awesome-copilot`) get `~/.copilot/installed-plugins/awesome-copilot/apex/...` |
| Dedicated `plugins/apex/README.md` + Admission Evidence (`RD-07`, `RD-08`) | **HIGH VALUE** | `external-plugin-readme.mjs` looks for `plugins/apex/README.md` first; adding `plugins/apex/README.md` with explicit uplift delta, entrypoints, prerequisites (`Node >= 26.13.1`, `Python >= 3.15`), and `@azure/mcp@3.0.0` trust-boundary disclosures directly answers `awesome-copilot-plugin-review` §§1–4 |

---

## Non-Negotiable Invariants

- **Byte-identical review contracts**: Preserve exact SHA-256 digests on the 3 hashed review contracts in
  `plugins/apex/skills/apex-azure-defaults/references/`:
  - `one-shot-review.md` (`d1cf82854e6fc46140508f0212ff5e99718c8bad89f5e8fa4fd9b0f71b11628b`)
  - `adversarial-checklists.md` (`1838956452d73f071b4ff8a6c8117b002ae4147fb287afa58ccd53aaa8a20be1`)
  - `adversarial-review-protocol.md` (`e5a2382ac6a05d0a8cb02dc0537734df2afca1cd5519942ca33abab5c55d6cf2`)
- **Supported Node runtime**: Keep **Node.js 26 LTS (`>= 26.13.1`)** and **Python 3.15 (`>= 3.15.0` + FTS5)** as APEX's
  supported runtime floor (distinguishing `awesome-copilot`'s Node 22 installation-only smoke runner from APEX's Node 26
  MCP runtime).

---

## Phased Implementation Plan (Before Cutting `v1.4.4`)

### Workstream 1 — Clear `@microsoft/vally` `valid-refs` (`41/41` Skills Green) + Async CI Gate (`P0` Blocker)

1. **Replace all 45 `outside-skill-dir` (`../apex-*/...`) Markdown links across the 21 failing `SKILL.md` files without losing executable path/anchor context (`RD-03`)**:
   - **Affected skills (21)**:
     - `apex-adapt-archetype` (1), `apex-azure-artifacts` (3), `apex-azure-bicep-patterns` (2),
       `apex-azure-cloud-migrate` (1), `apex-azure-compliance` (1), `apex-azure-compute` (3),
       `apex-azure-cost-optimization` (1), `apex-azure-deploy` (2), `apex-azure-kubernetes` (1),
       `apex-azure-prepare` (2), `apex-azure-rbac` (2), `apex-azure-storage` (2), `apex-azure-validate` (1),
       `apex-entra-app-registration` (1), `apex-iac-common` (2), `apex-rfi-rfp` (8),
       `apex-terraform-patterns` (2), `apex-terraform-search-import` (1), `apex-waf-assess` (3),
       `apex-workflow-engine` (2), `apex-workflow-start` (4).
   - **Structured inline-code path convention (`RD-03`)**: Convert escaping `[label](../apex-<other>/<subpath>#<anchor>)`
     Markdown links into explicit inline-code plugin-root paths (resolved via `apex_health` `roots.pluginRoot` /
     `$PLUGIN_ROOT`), preserving both the exact file path and section heading — e.g.:
     - `` Read `$PLUGIN_ROOT/skills/apex-workflow-engine/references/workflow-entry.md` (§ Resume) ``
     - `` Read `$PLUGIN_ROOT/skills/apex-azure-defaults/references/rubber-duck-review-contract.md` ``
   - Add a dedicated check in `tools/scripts/validate-plugins.mjs` verifying that every
     `` `$PLUGIN_ROOT/skills/<skill>/<subpath>` `` (and `` `skills/<skill>/<subpath>` ``) inline-code reference inside
     `SKILL.md` resolves to an existing file in the built plugin payload.
   - Keep all intra-skill `references/...`, `scripts/...`, and `templates/...` Markdown links intact.
2. **Pin `@microsoft/vally@0.20.0` & wire async `runLint` cleanly into validation and publishing (`RD-02`, `RD-05`)**:
   - Pin `@microsoft/vally` in root `package.json` `devDependencies` to exact `"0.20.0"` (matching
     `github/awesome-copilot/package.json`), commit updated `package-lock.json`, and verify `npm ci` across Linux and
     Windows CI (`koffi` native prebuilds).
   - Upgrade `validateBuiltPayload()` in `tools/scripts/validate-plugins.mjs` to `async` and `await` it in **both**
     `validate-plugins.mjs` CLI main **and** `tools/scripts/publish-plugin.mjs:31–35`.
   - Enforce `result.passed === true`, zero discovery errors, and exact `41` discovered skill targets; add a unit test
     confirming `validateBuiltPayload()` / `publish-plugin.mjs` fails closed when a skill violates `vally` `valid-refs`.
   - Measure `lefthook` `validate-plugin` pre-commit timing to confirm hook latency remains bounded.

---

### Workstream 2 — Close Supply-Chain, Onboarding, License & Installed-Subtree Gaps (`P0`)

1. **Pin `actions/governance-baseline` to an immutable 40-char commit SHA in `tools/scripts/apex-onboard.mjs` & wire `apex-onboard.test.mjs` into CI (`RD-01`, `RD-06`)**:
   - Set `DEFAULT_PLUGINS_REF = "20fe6f34356f78f6ef66216d91c2bbaa92b6c6cf"` (`# v1.4.3`, the already-published peeled
     commit SHA of `jonathan-vella/apex-plugins`, avoiding any self-referential `v1.4.4` circularity).
   - Require `--plugins-ref` overrides to be a 40-char hex commit SHA by default (unless an explicit
     `--allow-unpinned-plugins-ref` flag is passed with a warning), and remove the exemption in
     `tools/tests/apex-onboard.test.mjs:107` so every `uses:` line in generated workflows is verified SHA-pinned.
   - Add `tools/tests/apex-onboard.test.mjs` to `package.json` `test:phase1` so both local `npm run test:all` and
     `.github/workflows/plugin-ci.yml` execute the onboarding suite on every run.
2. **Remove `curl ... | bash` pipe-to-shell snippets**:
   - In `plugins/apex/skills/apex-azure-prepare/references/sdk/azd-deployment.md:9` and
     `plugins/apex/skills/apex-azure-deploy/references/sdk/azd-deployment.md:25`, replace
     `curl -fsSL https://aka.ms/install-azd.sh | bash` with OS package managers (`winget`, `brew`) or
     download-inspect-run steps, and add a `validate-plugins.mjs` check rejecting `curl ... | bash/sh` and
     `iwr ... | iex` in non-hashed skill Markdown.
3. **Deterministic `LICENSE` bundling**:
   - Update `tools/scripts/build-plugins.mjs` to copy root `LICENSE` to both `dist/plugins/LICENSE` and
     `dist/plugins/plugins/apex/LICENSE`, and add `"LICENSE"` and `"plugins/apex/LICENSE"` to `requiredFiles` in
     `tools/scripts/validate-plugins.mjs`.
4. **True Installed-Subtree Runtime Closure Smoke Test (`RD-04`)**:
   - Upgrade `tools/scripts/smoke-plugin-install.mjs` so that after `copilot plugin install`, it copies **only** the
     materialized `~/.copilot/installed-plugins/<marketplace>/apex` directory into an isolated temp folder under a
     synthetic `installed-plugins/awesome-copilot/apex` path (with zero adjacent marketplace-root files or repo
     `node_modules`) and verifies:
     1. Live `apex-mcp` stdio launch from `<installed>/server/dist/index.mjs` (`tools/list`, `apex_health`,
        `apex_catalog`, verifying `roots.diagramScriptsDir` points inside `<installed>`)
     2. `preToolUse` hook execution (`<installed>/server/scripts/pretool-guard.mjs` allow outside `agent-output/` +
        block mutating `az`/`azd`/`terraform` inside an unapproved APEX project)
     3. Bundled onboarding dry-run (`<installed>/server/scripts/apex-onboard.mjs --workspace <tmp> --dry-run --json`)

---

### Workstream 3 — Awesome Copilot Install Path, Catalog `README.md` & Admission Evidence (`P1`)

1. **Marketplace-agnostic diagram script resolver (`apex@awesome-copilot` support)**:
   - Update the portable Python fallback in `plugins/apex/skills/apex-python-diagrams/SKILL.md`,
     `references/waf-cost-charts.md`, and `references/common-patterns.md` to check:
     1. `APEX_PLUGIN_ROOT` / `PLUGIN_ROOT`
     2. `Path.home() / ".copilot/installed-plugins/awesome-copilot/apex/skills/apex-python-diagrams/scripts"`
     3. `Path.home() / ".copilot/installed-plugins/apex-plugins/apex/skills/apex-python-diagrams/scripts"`
     4. `sorted((Path.home() / ".copilot/installed-plugins").glob("*/apex/skills/apex-python-diagrams/scripts"))`
     5. Source/legacy fallbacks (`plugins/apex/...`, `.github/skills/...`)
2. **Author `plugins/apex/README.md` for both Catalog Rendering and Reviewer Rubric §§1–4 (`RD-07`, `RD-08`)**:
   - Ship `plugins/apex/README.md` (enforced by `build-plugins.mjs` / `validate-plugins.mjs`) covering:
     - **Concrete Uplift & Shipped Contributions (§1 & §2)**: Document what APEX delivers beyond a one-line prompt or
       bare `@azure/mcp` connector:
       1. 2-call deterministic Azure Retail Prices engine (`apex_cost`) with SHA-256 meter evidence, unit conversion,
          and free-tier-exclusion validation
       2. L0–L3 Azure Policy governance discovery (`discover.py` with Management Group-inherited Deny/Modify/DINE
          classification and `04-policy-property-map.json` enforcement)
       3. Schema-validated AVM Bicep & Terraform contracts plus security-baseline scanner (`apex_iac`)
       4. Zero-pip `dlib.py` 4K Azure Architecture Center SVG/PNG diagram engine with embedded official Azure v23 icons
       5. Three-store isolated SQLite FTS5 session recall (`apex_session`)
       6. RFI/RFP Excel formula AST & OOXML preservation verifier (`xlsx_ast_cache.py`)
       - Explicitly note differentiators and collision-free coexistence alongside `microsoft/azure-skills` and
         `azure-cloud-development`.
     - **Quick Install & Entrypoints**: Install snippets for `awesome-copilot` and `apex-plugins`, `APEX` agent, and
       `/apex-health`, `/apex-onboard`, `/apex-start`, `/apex-resume`, `/apex-waf-assess`.
     - **Host Runtime Prerequisites**: Node.js 26 LTS (`>= 26.13.1`), Python 3.15 (`>= 3.15.0` with `sqlite3` FTS5),
       and optional `az` / `azd` / `bicep` / `terraform` for live cloud/IaC steps.
     - **Execution & Trust Boundary Disclosure (§4, `RD-07`)**:
       - **Frozen inside the pinned plugin commit SHA**: `apex-mcp` (`server/dist/index.mjs`), `apex-recall`,
         `discover.py`, `dlib.py`, `apex-onboard.mjs` (generating 40-hex SHA-pinned GitHub Actions), and
         `pretool-guard.mjs` (local string inspection only; immediate exit `0` outside `agent-output/` workspaces; zero
         telemetry or transcript reads).
       - **External components outside the plugin SHA**: `launch-azure-mcp.mjs` launches Microsoft's `@azure/mcp`
         pinned to exact semver `3.0.0` (verified local `3.0.0` binary first, otherwise `npx -y @azure/mcp@3.0.0` from
         npm) with `--mode namespace --read-only` across 44 allowlisted namespaces; `apex_cost` queries Microsoft's
         unauthenticated public `https://prices.azure.com/api/retail/prices` endpoint; live Azure/IaC steps invoke the
         operator's local `az`/`azd`/`bicep`/`terraform` CLIs only upon explicit user action.
     - **Absolute HTTPS links** to `USER-GUIDE.md`, `CHANGELOG.md`, `LICENSE`, and `jonathan-vella/apex-vnext` so every
       link resolves cleanly on the Awesome Copilot website.
   - Update stale `"ref": "v1.2.0"` in `docs/plugin/README.md` to a peeled 40-char commit SHA + `v1.4.4` tag example.

---

### Workstream 4 — Release `v1.4.4`, Peeled SHA Verification & Exact Issue-Form Serialization (`RD-01`, `RD-08`, `RD-09`)

1. Merge the readiness PR (`feat/awesome-copilot-readiness`) into `apex-vnext` `main`.
2. Cut `v1.4.4` in `apex-vnext`, run `npm run build:mcp && npm run test:all`, and publish `v1.4.4` to
   `jonathan-vella/apex-plugins`.
3. **Resolve the peeled commit SHA (`RD-01`)** — never use the annotated tag object SHA:
   ```powershell
   git ls-remote https://github.com/jonathan-vella/apex-plugins 'refs/tags/v1.4.4^{}'
   ```
   Cross-verify against `gh api repos/jonathan-vella/apex-plugins/commits/v1.4.4 --jq .sha`.
4. Run a local dry-run replica of all `awesome-copilot` intake & quality gates (`validateExternalPlugin` under
   `publicSubmission`, `inspectAgentPluginSpecCompliance`, `runVallyLintGate`, isolated `copilot plugin install` +
   subtree runtime smoke, `version_match`, and `evaluateRefShaConsistency`) against the live
   `jonathan-vella/apex-plugins` `v1.4.4` tag and peeled 40-char commit SHA.
5. **Generate & parser-verify the exact `external-plugin.yml` issue body (`RD-09`)**:
   - Fetch `.github/ISSUE_TEMPLATE/external-plugin.yml` and
     `.github/scripts/external-plugins/external-plugin-intake.mjs` from `github/awesome-copilot`, serialize the exact
     `###` headings, field values, checked `[X]` acknowledgements, and reviewer evidence summary, and validate it
     directly against `external-plugin-intake.mjs`'s parser before handing off to `"Publishing plugin to awesome-copilot"`.
