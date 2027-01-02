# Changelog

All notable changes to APEX (`apex@apex-plugins`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security

- Gate switches can no longer be changed with generic `decide`/`transition`; `run-sql.ps1` rejects sqlcmd directives; pricing drafts, baseline writes and contract references no longer follow links or leave the workspace; diagram labels escape unsafe `<tspan>` markup.
- The SKU manifest stamper and repo defaults loader no longer follow links; the baseline collector only writes inside the working folder; the IaC security lint catches bracketed values such as `= (true)`.
- The Bicep formatter no longer follows links out of the project, baseline decompression is capped at 256 MB, and PNG rendering uses a private temporary directory.
- Onboarding runs lefthook only from absolute `PATH` entries outside the checkout; scripts ignore executables planted in the current directory on Windows; cost collection and validator default globs no longer follow links out of the workspace; RFI/RFP tools use unpredictable temporary files; governance Python runs in isolated mode.

## [1.9.2] - 2027-01-02

### Changed

- Raised the `preToolUse` hook timeout to 30 seconds and documented that a timeout still lets the command run (#899).

### Fixed

- Governance discovery no longer fails on a missing resource group; the preview carries freshness metadata and rule conditions, and snapshot validation accepts the planned resource group, `--retain-rule-evidence` and private paths (#899).
- Fixed `record-review` handling of Windows paths and omitted references, unclear errors, closure reviews with no `must_fix` findings, and the governance agent's decisions-file and closure-review instructions (#899).
- The pricer accepts an explicit `meter_name`, and the RFI/RFP auditor accepts the storage SKU names and confirmed zero-usage lines the pricer accepts (#899).
- Fixed WAF report line references, scoring of unassessed pillars, unknown-check counts, missing VNets and quick-win labels (#899).

### Security

- Fixed code-scanning findings across MCP, governance discovery, artifact handling and repository tooling (#899).

## [1.9.1] - 2026-12-23

### Security

- Hardened workspace and artifact containment across MCP, Python recall, governance discovery, onboarding, and SKU rendering; isolated Python launches; added symlink/junction and atomic-write protections; pinned and verified installer downloads; upgraded the Hono dependency; and added release identity and approval guardrails (#897).

## [1.9.0] - 2026-12-19

### Changed

- Migrated all APEX packages to Agent Plugins 1.1.0, moving the advisory guardrail to root `hooks.json`, adopting portable `PreToolUse` profiles/results, pinning official 1.1 schemas, and raising the Copilot CLI prerequisite to `1.0.128` (#891).

## [1.8.0] - 2026-12-17

### Added

- Extracted 3 companion Agent Plugins 1.0.0 packages (`apex-diagrams`, `apex-rfi-rfp`, and `apex-ops`) in `.github/plugin/marketplace.json` alongside core `apex`, with `apex_health` prerequisite/companion discovery (`prerequisites.{microsoftDocs,azure}` and `companions.{apexDiagrams,apexRfiRfp,apexOps}`) and automatic `diagram_tool: "mermaid"` fallback when `apex-diagrams` is absent (#889).
- Added multi-entry ESM code splitting (`splitting: true`, unminified) in `build-plugins.mjs` with `isDirectCliInvocation` across all 27 built CLI scripts and transitive `register-tool-closure.json` SHA-256 tamper verification (#889).
- Added end-to-end RFI/RFP pursuit canary (`e2e-rfi-canary.mjs`), isolated CLI sandbox launcher (`launch-isolated-copilot.mjs`), and `--core-only` WAF canary verification (#889).

### Changed

- Refactored `jonathan-vella/apex-plugins` from a single 41-skill monolith into **4 focused packages (`18` original skills total)** paired with **2 mandatory official upstream prerequisites** (`microsoft-docs@awesome-copilot` and `azure@awesome-copilot`), retiring all 23 upstream-copied skills after relocating native `assessment-cost-contract.md`, `sku-availability.md`, and `infraops-preflight.md` references (#889).
- Removed `apex-azure-mcp` (`launch-azure-mcp.ts`) from `plugins/apex/mcp.json` so core `apex` starts strictly its SHA-frozen offline `apex-mcp` stdio server (#889).
- Updated `setup-windows.ps1`, `setup-macos.sh`, and `setup-linux.sh` to install mandatory `awesome-copilot` prerequisites plus all 4 `apex-plugins` packages, treat default/already-available marketplaces as idempotent, and migrate pre-split `v1.7.0` installs on `--update` / `-Update` (**Migration note:** download and run the updated `v1.8.0+` setup script rather than re-running a previously downloaded `v1.7.0` copy, or run `copilot plugin install microsoft-docs@awesome-copilot` and `copilot plugin install azure@awesome-copilot` alongside the companion plugins) (#889).
- Gated `macos-latest` CI jobs in `plugin-ci.yml` to manual `workflow_dispatch` runs so PR, `main` push, and `publish-plugin.yml` release workflows never stall on GitHub `arm64` runner queues (#888).

### Fixed

- Fixed `retail-catalog.mjs`, `pricing-evidence.mjs`, `deterministic-pricer.mjs`, and `cost-estimate.mjs` to retry transient fetch timeouts without `"Query already issued"`, treat Log Analytics `retention_days <= 31` as included retention, guard multi-instance `hours`+`aggregate` mixes at preflight, preserve `subscription: null`, derive `Medium` vs `High` confidence, and tolerate non-billing `sku-manifest.json` revisions across Steps 3.5/4/7 (#889).
- Fixed `practical.py` to keep Step 4 and Step 5 consumed-decision assessment projections in `apex-private-policy://` private storage when `azure_read_scope` is active (#889).
- Fixed `record-review.mjs` private-input path recovery, `review_audit.py` default `review_output="nonempty"` with `--review-result`, `check-h2-order.mjs` Step 2 companion Markdown handling, `validate-iac-handoff.mjs` `not-applicable` governance rows, and Windows `\\?\` / cross-drive path normalization in `assessment-action-register.mjs` (#889).

### Security

- Hardened `pretool-guard.mjs` and `validate-iac-security-baseline.mjs` to enforce APEX `azd` co-location (`infra/{bicep|terraform}/{project}/azure.yaml` with `infra.path: .`) and workflow precedence over upstream `azure-prepare`/`azure-validate`/`azure-deploy`/`azure-enterprise-infra-planner`/`azure-app-onboard`, unwrap `KEY=VAL`/`env`/`timeout` and `bash -c`/`pwsh -Command` prefixes, block `apply_patch` `*** Move to:` writes to repo-root `azure.yaml`/`.azure/plan.md`, validate every populated ARM ID on Terraform multi-ID associations, and block NSG `Allow` rules targeting `AzurePlatformDNS`/`AzurePlatformIMDS`/`AzurePlatformLKM` including `var`/`param`/`locals` indirection (#889).

## [1.7.0] - 2026-12-15

### Added

- Added optional `workload_context` and finding correlation across standalone WAF assessment scope, `apex-recall`, quick-win derivation (`collect-assessment-evidence.py`), WAF checks (`context_basis`), CSV export, and report templates (#885).

### Changed

- Updated macOS setup documentation and scripts to require Apple Silicon + Homebrew and added a CI smoke check (#884).

## [1.6.0] - 2026-12-14

### Added

- Added 5-pillar WAF quick-wins detection, evidence probes, and Action Register surfacing (#881).
- Added repo-only `apex-release` maintainer skill and PR-based `npm run release:plugin` with automatic tagging and publishing on `release: v*` merge (#877, #878).

### Changed

- Removed completed migration plans, backlog, PRD, and Phase 0 snapshot documentation (#879).

### Fixed

- Aligned WAF assessment diagrams to Azure Architecture Center (AAC) style and enforced style checks in the diagram validator (#880).
- Resolved Windows `.cmd`/`.bat` shims directly to native executables without `cmd.exe` in E2E scripts, addressing CodeQL `js/shell-command-injection-from-environment` alerts (#882).

## [1.5.2] - 2026-12-13

### Added

- Added `.github/workflows/publish-plugin.yml` and `npm run release:plugin` for automated `jonathan-vella/apex-plugins` publishing, with parallelized/sharded `plugin-ci.yml` waves and `Verify (ubuntu-latest/windows-latest)` branch-protection aggregator checks (#873, #875).
- Added Layer 1 WAF assessment replay test (`test:waf-replay`) and parallel preview / Gate A/B/C self-healing E2E harness with offline pricing replay (#868, #872).

### Changed

- Updated `apex-adapt-archetype` skill for MFA, `PARTIAL` governance handling, and Step 6/7 handoff (#870).
- Derived `apex-mcp` `SERVER_VERSION` directly from `tools/mcp-servers/apex-mcp/package.json` (#873).

### Fixed

- Fixed WAF E2E canary shell permissions, Python bytecode drift, repo-mode `resolve_plugin_asset()` lookup under `plugins/apex/skills/`, and bundled CLI regressions (#866, #872, #874).
- Fixed governance resource-group scope, private recall projections, and review JSON recovery (#871).
- Fixed deterministic cost pricing to skip confirmed-zero Bandwidth queries, alias services, and disambiguate `StorageV2` (#869).
- Fixed Linux setup script support for Azure Linux WSL (#867).

## [1.5.1] - 2026-12-11

### Changed

- Reconciled authoring repository references from `jonathan-vella/apex-vnext` to `jonathan-vella/apex` across package manifests, plugin metadata, documentation, and the project README template (`[Report Issue]` link).
- Qualified historical `#NNN` issue and PR references in `CHANGELOG.md`, `docs/BACKLOG.md`, and `docs/exec-plans/*.md` as `jonathan-vella/apex-vnext#NNN`.
- Pinned `DEFAULT_PLUGINS_REF` in `apex-onboard.mjs` to `v1.5.0`'s peeled commit SHA (`dbfd75434133627ebf6fa2b90f1497acd64fb9ea`).
- Added an "Upgrading from Legacy APEX (v1)" callout to `README.md`.

## [1.5.0] - 2026-12-11

### Added

- Ported 5 auto-loaded (`user-invocable: false`) skills bringing APEX to **41 portable skills** (`33` auto-loaded + `8` `/apex-*` slash workflows): `apex-azure-aigateway` (APIM AI Gateway governance), `apex-entra-agent-id` (Entra Agent Identity Blueprints & `fmi_path`/OBO token flows), `apex-airunway-aks-setup` (AI Runway GPU/model serving on AKS), `apex-discover-skills` (APEX catalog + collision-free per-skill upstream discovery), and `apex-microsoft-foundry` (precedence-guarded upstream Foundry pointer + APEX enterprise-infra routing).
- Ported upstream `microsoft/azure-skills` (`6ba8673`) improvements across `apex-azure-reliability` (read-only platform checks), `apex-azure-deploy`, `apex-azure-validate` (Terraform cycle fixes, Aspire validation & preflight scripts), `apex-azure-kubernetes` (AKS Automatic & NAP readiness), `apex-azure-compute` (VM quotas, Capacity Reservation & EMM planning), `apex-azure-cloud-migrate` (Container Apps deployment guides), `apex-azure-prepare` (composable App Service recipes, Static Web Apps Terraform, SQL MI grants, Aspire checks), `apex-azure-diagnostics` (Functions triggers & Durable Functions), `apex-azure-upgrade` (read-only Windows-to-Linux dependency scan), `apex-azure-quotas` (read-only `check-quota` runners), `apex-azure-storage`, `apex-azure-compliance`, `apex-entra-app-registration`, and `apex-azure-defaults` (cross-resource pairing checks).

## [1.4.4] - 2026-12-10

### Added

- Added dedicated plugin-root [`plugins/apex/README.md`](plugins/apex/README.md) with concrete runtime uplift, entrypoints, host prerequisites, coexistence guarantees, and execution/trust-boundary disclosures for catalog rendering (jonathan-vella/apex-vnext#648).
- Bundled LF-normalized `LICENSE` at both marketplace root (`LICENSE`) and plugin root (`plugins/apex/LICENSE`) (jonathan-vella/apex-vnext#648).
- Integrated `@microsoft/vally@0.20.0` (`runLint`) into `validate-plugins.mjs` and `publish-plugin.mjs` alongside inline `$PLUGIN_ROOT/skills/...` path resolution, pipe-to-shell guardrails, and isolated installed-subtree closure checks in `smoke-plugin-install.mjs` (jonathan-vella/apex-vnext#648).
- Added a pure-Python stdlib hierarchical layout engine in `topology_render.py` (`apex-python-diagrams`) and Phase 1 runtime portability regression tests (`skills-runtime-portability.test.mjs`) (jonathan-vella/apex-vnext#646).

### Changed

- Consolidated and pruned the bundled skill suite from `43` to **`36` portable skills** (`28` auto-loaded domain/engine skills with `user-invocable: false` + `8` intentional `/apex-*` user workflows: `/apex-start`, `/apex-resume`, `/apex-onboard`, `/apex-waf-assess`, `/apex-health`, `/apex-rfi-rfp`, `/apex-github-operations`, `/apex-adapt-archetype`):
  - Retired maintainer/off-domain skills (`apex-context-management`, `apex-debug-log-export`, `apex-golden-principles`, `apex-unslop`) (jonathan-vella/apex-vnext#646, jonathan-vella/apex-vnext#650).
  - Consolidated `apex-workflow-start` into first-class `/apex-start` and `/apex-resume` skills and updated `apex-recall` `resume_command` + `APEX` handoff copy blocks to emit `/apex-resume <project>` (jonathan-vella/apex-vnext#649).
  - Folded `apex-terraform-test` (`.tftest.hcl` & mock providers) and `apex-terraform-search-import` (`az` CLI brownfield import & `list_resources.sh`) into `apex-terraform-patterns` (jonathan-vella/apex-vnext#650).
- Modernized `apex-github-operations` with target-repo-adaptive branch naming, plugin-friendly commit scoping, cross-OS pager hygiene, and read-only vs. authorized PR review-thread handling (jonathan-vella/apex-vnext#645).
- Updated portable diagram script resolvers in `apex-python-diagrams` to support `awesome-copilot`, `apex-plugins`, and wildcard `installed-plugins/*/apex/...` marketplace paths (jonathan-vella/apex-vnext#648).

### Fixed

- Fixed isolated-plugin `cost-estimate.mjs`, `azure-deprecations.json`, and workspace-relative pricing evidence resolution in `audit_pursuit_skus_and_rates.py` (`apex-rfi-rfp`), shell-safe `$PLUGIN_ROOT` invocations in `apex-azure-diagnostics`, consumer-layout artifact template links, and all cross-skill `SKILL.md` reference paths (jonathan-vella/apex-vnext#646, jonathan-vella/apex-vnext#648).
- Registered `tools/tests/apex-onboard.test.mjs` in `test:phase1` CI (jonathan-vella/apex-vnext#648).

### Security

- Pinned `DEFAULT_PLUGINS_REF` in `apex-onboard.mjs` (`actions/governance-baseline`) to a verified 40-character peeled commit SHA by default (requiring `--allow-unpinned-plugins-ref` to override) and replaced `curl ... | bash` snippets in `azd-deployment.md` references with package-manager / inspect-before-run steps (jonathan-vella/apex-vnext#648).

## [1.4.3] - 2026-12-09

### Fixed

- Exposed `roots.diagramScriptsDir` from `apex_health` (resolving both installed plugin and source-checkout layouts), updated `architect`, `design`, `iac-planner`, and `apex-python-diagrams` docs to use portable plugin-path resolution, required inline WAF and cost charts (`02-waf-scores`, `03-des-cost-distribution`, `03-des-cost-projection`) in Step 2, and mandated `dlib.py` (`style="aac"`, zero-pip pure Python stdlib + headless Edge/Chromium) while forbidding hand-drawn `matplotlib` `FancyBboxPatch` architecture diagrams in Step 3 (jonathan-vella/apex-vnext#643).
- Eliminated remaining repo-local `.github/skills/`, `.github/data/`, and `tools/scripts/` invocations across all built agents and skill references (routing `governance`, `design`, `iac-planner`, `cost-estimate-subagent`, `as-built`, `apex-azure-governance-discovery`, `apex-rfi-rfp`, and `apex-context-management` to `apex-mcp` tools or bundled `$PLUGIN_ROOT/server/...` paths), added a stdlib JSONL fallback profiler to `parse-chat-logs.py`, and broadened `validate-plugins.mjs` recursively across all agents and skill Markdown files to block regressions (jonathan-vella/apex-vnext#644).
- Gated the `macos-latest` CI matrix leg in `plugin-ci.yml` to `push` on `main` and `workflow_dispatch` to prevent GitHub arm64 runner-acquisition timeouts from failing PRs (jonathan-vella/apex-vnext#643).

## [1.4.2] - 2026-12-09

### Fixed

- Eliminated 95 KB `apex_session(show)` artifact bloat by pruning `pricing-evidence/`, `*.retail-evidence/`, and `_meta/archive/` from both `indexer.py` and `commands/show.py` (jonathan-vella/apex-vnext#642).
- Auto-archived prior `FAILED` `02-cost-estimate*.json` project-root residue into `_meta/archive/` (with safe `project_name` containment, symlink guards, and unique suffixed destinations) when `buildAndPublishEstimate` commits a `COMPLETE` estimate (jonathan-vella/apex-vnext#642).
- Added explicit `apex_session` CLI flag patterns (`decide`, `decisions=['--project', '<project>']`, `checkpoint`, `transition`) and auto-inferred `requestPath` in `apex_cost(action="validate_estimate")` from bound evidence when omitted (jonathan-vella/apex-vnext#642).
- Added Step 2 H2-emoji and mutable `sku-manifest.json` reminders to `architect.agent.md` (jonathan-vella/apex-vnext#642).

## [1.4.1] - 2026-12-09

### Fixed

- Routed `Private Link` `egress_gb` to native `Virtual Network Private Link` (`Standard Data Processed - Egress`) instead of companion `Bandwidth` and skipped unused Bandwidth queries for Private Link lines, while preserving companion `Bandwidth` routing for `Public IP` (`IP Addresses`) products (jonathan-vella/apex-vnext#641).
- Added `ingested_gb` to the `1 GB` unit conversion lists in `deterministic-pricer.mjs` and `cost-estimate.mjs` so Log Analytics ingestion meters auto-match cleanly (jonathan-vella/apex-vnext#641).
- Excluded `Data Transfer In` from Bandwidth `egress_gb` candidates, filtered `Azure DNS` Private Zones to global `armRegionName === ""`, and added `arm_region_name` to `needs_selection[].candidates[]` and `apex_cost(action="build_and_publish", selections=[...])` (jonathan-vella/apex-vnext#641).

## [1.4.0] - 2026-12-08

### Added

- Added a **deterministic 2-call `apex_cost` pricing engine** (`fetch_catalog` + `build_and_publish`) in `apex-mcp` backed by a hardened 24h local catalog cache (`~/.apex/pricing-cache`, symlink-rejecting, atomic locked writes, full hash/pagination/TTL revalidation) (jonathan-vella/apex-vnext#640).
- Added `tools/scripts/_lib/retail-catalog.mjs` to query Microsoft's public Azure Retail Prices API (`https://prices.azure.com/api/retail/prices`) directly with `tierMinimumUnits` intact, strict `$skip`/`$top`/origin pagination checks, cross-process 250ms pacing, HTTP 429/503 `Retry-After` backoff, and `network_blocked` classification for corporate-proxy fallback (jonathan-vella/apex-vnext#640).
- Added `tools/scripts/_lib/deterministic-pricer.mjs` with service-specific query planning, automatic unambiguous meter matching, immutable `pricing-selection-binding-v1` records for ambiguous selections, automatic `row_sha256` / `request_line_sha256` / `tier_bands` / `unit_conversion` computation, and full `publishEstimate` / `validateEstimate` publication (jonathan-vella/apex-vnext#640).
- Added `retail-catalog-evidence-v1` validation in `cost-estimate.mjs` and `source: "cache"` ledger accounting in `pricing-evidence.mjs` (0 outbound HTTP budget slots consumed on cache hits) (jonathan-vella/apex-vnext#640).

### Changed

- Updated `cost-estimate-subagent.agent.md` to default to the 2-call `fetch_catalog` → `build_and_publish` engine (eliminating 100+ tool-call LLM pricing loops and `powershell` SHA-256 hashing scripts) while retaining `apex-azure-mcp/pricing` as operational fallback for corporate proxies and `rate-quote` requests (jonathan-vella/apex-vnext#640).

## [1.3.2] - 2026-12-08

### Fixed

- Added exact product-scoped Azure Retail Prices catalog mappings in `skuMatchesNative()` (`cost-estimate.mjs`) for Application Gateway v2 (`WAF_v2`, `Standard_v2`, `Basic_v2`) and Azure Cosmos DB `Serverless` (`RUs` / `Data Stored`), without overmatching discounted or provisioned meters (jonathan-vella/apex-vnext#639).

## [1.3.1] - 2026-12-08

### Fixed

- Honored `request_snapshot.budget_tier === "portfolio"` in `maxRequestsFor()` (`cost-estimate.mjs`) so drafts omitting top-level `budget_tier` are not rejected against the 20-request standard ceiling (jonathan-vella/apex-vnext#638).
- Emitted `PRIOR_DIRECT_EVIDENCE_EXISTS` (with `prior_call_id`, `prior_evidence_path`, and CLI `main()` forwarding) in `fetch-retail-price-evidence.mjs` when a verified COMPLETE `retail-price-evidence-v1` bundle already exists for a colliding direct query, distinguishing same-input retries (reuse without `historical-import`) from changed-input retries (reuse with `provenance: "historical-import"`) (jonathan-vella/apex-vnext#638).
- Documented `budget_tier` and `provenance: "historical-import"` in `cost-estimate-subagent.agent.md`'s publish draft skeleton (jonathan-vella/apex-vnext#638).

## [1.3.0] - 2026-12-07

### Changed

- Dropped numeric prefixes from all 8 APEX specialist agent IDs (`apex:requirements`, `apex:architect`, `apex:design`, `apex:governance`, `apex:iac-planner`, `apex:codegen`, `apex:deploy`, `apex:as-built`) and display names (`Requirements`, `Architect`, `Design`, `Governance`, `IaC Planner`, `CodeGen`, `Deploy`, `As-Built`), while preserving all numbered artifact filenames (`01-requirements.md`..`07-*.md`) and review-contract hashes (jonathan-vella/apex-vnext#637).
- Updated `apex-recall` (`handoff.py`, `state_writer.py`), `render-session-handoff.mjs`, `workflow-graph.json`, `validate-plugins.mjs`, and E2E/guard scripts to use unnumbered agent IDs with legacy-label compatibility (jonathan-vella/apex-vnext#637).

### Security

- Removed the Windows `cmd.exe /d /s /c` shell spawn in `apex-onboard.mjs` by invoking local `lefthook` directly via `process.execPath` (`node_modules/lefthook/bin/index.js`, `shell: false`), resolving CodeQL alert `js/shell-command-injection-from-environment` (jonathan-vella/apex-vnext#637).

## [1.2.4] - 2026-12-07

### Added

- Returned deterministic `dispatch_parameters` (`currency` + canonical conjunctive OData `filter` with `priceType eq '<query.priceType>'`) from `prepare_queries` while preserving stored query hashes and accepting both original and canonical filters during capture (jonathan-vella/apex-vnext#636).
- Added a compact valid `publish` draft JSON skeleton and verbatim `dispatch_parameters` instructions to `cost-estimate-subagent.agent.md` (jonathan-vella/apex-vnext#636).

### Fixed

- Rebuilt MCP capture meters from hashed raw bytes in `loadExactEvidence` while skipping demonstrably unrelated `Reservation`/missing-tier non-hourly rows and failing closed on any skipped row that shares identity or potential applicability with a selected component (jonathan-vella/apex-vnext#636).
- Aligned `preflight` and `validateNativeConversion` for Application Gateway v2 (`hours` + `cu_hours`, rejecting `processed_gb` and average `capacity_units`, excluding `cu_hours` from elapsed-hours checks, preserving v1) and fixed-size flat-monthly Managed Disk SKUs (`E*`/`P*`/`S*`, preserving Ultra Disk and Premium SSD v2) (jonathan-vella/apex-vnext#636).
- Aggregated all component- and resource-indexed `calculateLineCost` errors alongside structural `validateEstimate` errors in `publishLocked` with null/non-array `resources` guards (jonathan-vella/apex-vnext#636).
- Inherited `portfolio` (`60`) budget ceilings in `fetch-retail-price-evidence.mjs` from verified `request-ledger.json` files while rejecting `standard` → `portfolio` escalation (jonathan-vella/apex-vnext#636).

## [1.2.3] - 2026-12-07

### Fixed

- Unblocked direct Retail API fallback (`fetch-retail-price-evidence.mjs`) for captured MCP attempts carrying conjunctive OData `filter` predicates across `missing_tier_metadata`, `single_non_hourly_missing_tier_metadata`, `empty_result`, and `transient_exhausted` while keeping outbound Retail API URLs filterless and rejecting disjunctive/contradictory/mismatched predicates (jonathan-vella/apex-vnext#635).
- Added missing `SERVICE_QUERY_GROUP_ALIASES` (`App Service`, `Azure Container Registry`, `Azure Application Gateway`, `Azure Virtual Machines`), separated NAT Gateway catalog discovery (`Virtual Network`) from strict line-level NAT meter matching, and emitted field-specific `assertQueryAppliesToPreflight` diagnostics (jonathan-vella/apex-vnext#635).
- Enabled verified same-request versioned retry evidence reuse (e.g. `02-cost-estimate-r2.json` reusing completed captures from `02-cost-estimate.json`) without resetting `request-ledger.json` (jonathan-vella/apex-vnext#635).
- Documented canonical `queries[].query` keys in `apex_cost`, accepted `outputPath` fallback in `validate_estimate`, and supported `manifestPath` + `outputPath` in `render_sku_manifest` while rejecting identical resolved paths (jonathan-vella/apex-vnext#635).
- Updated `cost-estimate-subagent.agent.md` to serialize `pricing_get` in small bounded cycles (mitigating `@azure/mcp@3.0.0`'s non-concurrent collection crash) and invoke `apex_cost(action="publish", ...)` instead of a repo-relative CLI path (jonathan-vella/apex-vnext#635).

## [1.2.2] - 2026-12-07

### Added

- Included `lefthook` (`>=2.2.4`) in `scripts/prereqs.json` and the Windows/macOS/Linux setup scripts, and auto-run `lefthook install` during `/apex-onboard` apply when `lefthook` is available (with OS-specific install prompt when missing).
- Added GitHub repository creation (`--create-github-repo --repo-visibility <private|public>`, defaulting to `private`) to `/apex-onboard` and `apex-onboard.mjs` when onboarding a local folder without an `origin` remote.
- Added post-build bundled-reference validation in `build-plugins.mjs` and bundled `tools/apex-recall/docs/` under `server/docs/` (jonathan-vella/apex-vnext#634).

### Changed

- Removed the interactive `naming_prefix` prompt from `/apex-onboard` — CAF resource prefixes and deterministic unique suffixes are automated at IaC generation time (`naming_prefix` remains an optional manual override in `.apex/defaults.json` and `--naming-prefix`).
- Updated `one-shot-review.md` and `02-requirements.agent.md` with MCP `apex_review` / `apex_session` call shapes, mutable `sku-manifest.json` exclusion, and `rubber-duck` required top-level keys (`schema_version`, `risk_level`) (jonathan-vella/apex-vnext#634).

### Fixed

- Unblocked multi-pass review cycles in `apex-recall` by keying `cycle_identity` on `(step, artifact_path, review_focus)` with legacy cycle-ID fallback, fail-closed legacy split-cycle resolution in `cycle_paths()`, and attributed closure-pass acceptance in `complete_step.py` (jonathan-vella/apex-vnext#634).
- Fixed `apex_iac(action="check_h2_order")` to accept `targetPath` directly and improved `validateQuestionPayload` type diagnostics while preserving unknown-key validation (jonathan-vella/apex-vnext#634).
- Fixed 26 broken repo-relative schema/doc/script links across `plugins/apex/` to point to bundled `server/` assets (jonathan-vella/apex-vnext#634).
- Added an explicit `modules` multi-select JSON Schema example in `/apex-onboard` (`SKILL.md`) to prevent malformed `items` arrays in `ask_user` calls on GitHub Copilot App.

## [1.2.1] - 2026-12-07

### Added

- Batched pricing query preparation and response capture (`prepare_queries` / `capture_responses`) with parallel fan-out in `apex_cost` (jonathan-vella/apex-vnext#629).
- Per-step parent closure contract for clean `rubber-duck` reviews, eliminating redundant closeout round-trips (jonathan-vella/apex-vnext#630).
- `apex_session(action="batch")` for sequential routine state-recording operations in a single MCP call (jonathan-vella/apex-vnext#631).
- Step-scoped agent-driven E2E canaries with reconciliation (jonathan-vella/apex-vnext#632).

### Changed

- Trimmed hot-path specialist agents under 20 KB and streamlined pricing guidance to reduce workflow latency (jonathan-vella/apex-vnext#629, jonathan-vella/apex-vnext#631).

### Fixed

- Restored agent/skill parity gates, `apex_iac` validators, and markdown link checks (jonathan-vella/apex-vnext#627).
- Hardened `policy_source` promotion, review dispatch, and E2E canaries (jonathan-vella/apex-vnext#628).

## [1.2.0] - 2026-12-05

### Added

- APEX repository onboarding: interactive `/apex-onboard` skill, standalone `scripts/apex-onboard.mjs` CLI, and reusable `actions/governance-baseline` composite GitHub Action with least-privilege OIDC RBAC (jonathan-vella/apex-vnext#626).
- Synced documentation across 43 portable skills and pinned runtime versions.

## [1.1.6] - 2026-12-05

### Fixed

- Tolerated trailing `APEX_REVIEW` prompt text and whitespace-split hex SHAs during review recording (jonathan-vella/apex-vnext#624, jonathan-vella/apex-vnext#625).

## [1.1.5] - 2026-12-05

### Added

- Read-only policy discovery allowance, Terraform local-state override, and `storage_use_azuread` support for E2E canaries (jonathan-vella/apex-vnext#621, jonathan-vella/apex-vnext#623).

### Fixed

- Resolved markdownlint warnings in agent and Terraform rule files (jonathan-vella/apex-vnext#622).

## [1.1.4] - 2026-12-05

### Added

- `validate_sku_manifest` action in `apex_cost` MCP tool (jonathan-vella/apex-vnext#620).
- Unified E2E bug-check, Bicep/Terraform agent-driven canaries, and self-healing runner (jonathan-vella/apex-vnext#618, jonathan-vella/apex-vnext#619).

## [1.1.3] - 2026-12-04

### Added

- Bundled remaining 10 runtime IaC, Deploy, and SKU CLI scripts plus standalone WAF assessment scripts and `/apex-waf-assess` skill.

### Fixed

- Authorized Bandwidth egress queries for Storage lines, matched deployment-to-native SKUs, and supported semicolon meter lists in retail pricing (jonathan-vella/apex-vnext#616).

## [1.1.2] - 2026-12-04

### Added

- Per-environment APEX setup scripts (`setup-windows.ps1`, `setup-macos.sh`, `setup-linux.sh`) synced from `prereqs.json`.

### Changed

- Promoted runtime assets into `plugins/apex/`, removed legacy archive paths, and refreshed plugin documentation with `docs/USER-GUIDE.md`.

### Fixed

- Allowed `grant_phase` to bind `policy_source` / `azure_read_scope` recorded under the same approval `request_id` (jonathan-vella/apex-vnext#615).

## [1.1.1] - 2026-12-04

### Fixed

- Added cross-OS hook keys (`bash`/`powershell`/`windows`/`osx`/`linux`) and handled Copilot App `toolCalls[]` plus Windows extended `cwd` paths in `pretool-guard.mjs` (jonathan-vella/apex-vnext#614).

## [1.1.0] - 2026-12-04

### Added

- MCP-native review and cost actions, slash-command skills (`/apex-start`, `/apex-resume`, `/apex-health`), and advisory `preToolUse` guardrail (`pretool-guard.mjs`) (jonathan-vella/apex-vnext#613).
- Authoring-repo Lefthook pre-commit and pre-push hooks (jonathan-vella/apex-vnext#612).

## [1.0.1] - 2026-12-04

### Fixed

- Resolved `tmpdir` `realpath` in Phase 4 lifecycle tests and tolerated Windows 8.3 short paths in `discover.py` (jonathan-vella/apex-vnext#611).

## [1.0.0] - 2026-12-04

### Added

- Initial Agent Plugins 1.0.0 release (`apex@apex-plugins`): consolidated single visible `APEX` entry-point agent orchestrating 12 hidden specialist agents (`user-invocable: false`), built-in `rubber-duck` reviews, bundled offline `apex-mcp` + Python 3.15 `apex-recall`, and collision-free read-only `apex-azure-mcp` (`@azure/mcp@3.0.0`) (jonathan-vella/apex-vnext#610).
