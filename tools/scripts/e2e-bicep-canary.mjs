#!/usr/bin/env node
/**
 * APEX vNext End-to-End Bicep Canary Harness (Steps 1 -> 7 + Verified Teardown).
 *
 * Safety contracts:
 * - Immutable sandbox allowlist (hard-coded subscription + tenant; CLI args cannot widen scope).
 * - Explicit `--subscription` passed to every `az` command.
 * - `--mode preview` (default) performs ZERO cloud writes and NEVER sweeps RGs.
 * - `--mode live --sandbox-auto-approve` enforces L3 PROCEED, non-destructive what-if,
 *   handoff-scope match, and a global live-deploy budget of 1, then performs blocking
 *   verified RG teardown (polling `az group exists` until `false`).
 * - Never weakens `plugins/apex/com.github.copilot/agents/07-deploy.agent.md`.
 *
 * Usage:
 *   node tools/scripts/e2e-bicep-canary.mjs [--mode preview|live] [--sandbox-auto-approve]
 *     [--region swedencentral] [--driver auto|az|azd] [--resume <runId>] [--from-step <n>]
 *     [--keep-workspace] [--skip-build]
 *   node tools/scripts/e2e-bicep-canary.mjs --cleanup-run <runId>
 *   node tools/scripts/e2e-bicep-canary.mjs --sweep-stale-rgs --confirm-sweep
 */

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  CANARY_STEPS,
  CANARY_STEPS_WITH_DESIGN,
  DEFAULT_SANDBOX_LIVE_LOCK,
  acquireSandboxLock,
  installAndVerifyPlugin,
  modelArgs,
  normalizeStepId,
  resolveSpawnCommand,
  runAgentDrivenStepPipeline,
  runProcessTreeSafe,
  verifyInstalledPluginDigests,
  verifyPluginDirectoryDigest,
} from "./_lib/e2e-step-runner.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BUILT_PLUGINS_DIR = path.join(REPO_ROOT, "dist", "plugins");
const STATE_ROOT = path.join(os.tmpdir(), "apex-e2e-bicep");

export const APPROVED_SANDBOX_SUBSCRIPTION_ID = "b47d2942-f5ad-4d3c-b28e-c23e4f83d97e";
export const APPROVED_SANDBOX_TENANT_ID = "30bac921-1547-4b1e-8445-72455da783f1";
export const DEFAULT_REGION = "swedencentral";
export const MAX_LIVE_DEPLOYS = 1;
const TEARDOWN_DEADLINE_MS = 15 * 60 * 1000;
const TEARDOWN_POLL_MS = 10 * 1000;

export const CANARY_PROJECT_NAME = "bicep-canary";

export const STEP7_REQUIRED_DELIVERABLES = [
  "07-design-document.md",
  "07-operations-runbook.md",
  "07-ab-cost-estimate.md",
  "07-compliance-matrix.md",
  "07-backup-dr-plan.md",
  "07-resource-inventory.md",
  "07-documentation-index.md",
];

export function validateStep7AsBuiltCompletion(projectDir, requiredDeliverables = STEP7_REQUIRED_DELIVERABLES) {
  if (!projectDir || !fs.existsSync(projectDir)) return false;
  const v2State = path.join(projectDir, "_meta", "00-session-state.json");
  const v1State = path.join(projectDir, "00-session-state.json");
  const statePath = fs.existsSync(v2State) ? v2State : fs.existsSync(v1State) ? v1State : null;
  if (!statePath) return false;
  try {
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (state?.steps?.["7"]?.status !== "complete") return false;
  } catch {
    return false;
  }
  return requiredDeliverables.every((name) => {
    const p = path.join(projectDir, name);
    try {
      const st = fs.lstatSync(p);
      return !st.isSymbolicLink() && st.isFile() && st.size > 100;
    } catch {
      return false;
    }
  });
}

// The harness deploys Step 6 itself, so it must record it or Step 7 is rejected as out of order.
export function recordStep6Deployment({ projectDir, projectName = CANARY_PROJECT_NAME, runDir, recall }) {
  const statePath = path.join(projectDir, "_meta", "00-session-state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  if (state.steps?.["6"]?.status === "complete") return;
  const commands = [];
  const scope = state.decisions?.phase_scopes?.["5"];
  if (scope) {
    const scopeFile = path.join(runDir, "step6-phase-scope.json");
    fs.writeFileSync(scopeFile, JSON.stringify({ ...scope, request_id: "apex-e2e-sandbox-auto-approve-step6" }));
    commands.push(
      ["decide", projectName, "--phase-scope", scopeFile, "--step", "6"],
      ["checkpoint", projectName, "6", "deployed", "--sync-assessment"],
    );
  }
  commands.push(["start-step", projectName, "6"], ["complete-step", projectName, "6"]);
  for (const args of commands) {
    const res = recall([...args, "--json"]);
    if (!res.ok) {
      throw new Error(`Recording Step 6 failed at ${args[0]}: ${(res.stdout || res.stderr || "").trim()}`);
    }
  }
}

// Mandatory Phase 3/4 discovery fields; omitting any pauses unattended runs at Step 1.
export const CANARY_SERVICE_SCOPE_ANSWERS = [
  `- service_tier: Cost-optimized`,
  `- compute_host: App Service`,
  `- relational_db: None or not needed`,
  `- non_relational_store: None or not needed`,
  `- storage_needs: ["Blob storage"]`,
  `- messaging_events: ["None"]`,
  `- supporting_services: ["Log Analytics workspace"] (the workload service list below is exhaustive)`,
  `- data_residency: No additional residency requirement`,
  `- budget_alert_recipient_role: apex-canary@example.invalid is a disposable fixture and not an Owner; Owner-role budget routing is accepted and recipient deliverability is not required`,
  `- policy_managed_cost_exposure: resources and charges (including Defender plans) created by existing subscription or management-group DeployIfNotExists or Modify policy, wherever that policy places them, are accepted as platform-owned, non-exempt, and outside this workload's scope, region constraint, estimate and budget; request no exemption and add no deployment-time enablement`,
  `- upstream_correction: if a later step finds a factual error in an approved upstream artifact, its owning agent is authorized to make a bounded correction and re-review it within the same invocation`,
  `- app_startup_dependencies: None — no application code or container image is deployed; the Web App keeps its built-in runtime stack with no startup network or identity dependencies beyond the listed managed identity and private endpoints`,
  `- monitoring_owner: Platform Engineering team is accountable for Log Analytics monitoring and operator access`,
];

// Pricing stops unattended runs when traffic totals don't say whether they are per endpoint.
export const CANARY_USAGE_ASSUMPTIONS = `- monthly_usage_assumptions: Storage Blob (capacity_gb: 5, read_operations: 10000, write_operations: 5000, list_operations: 1000; zero Internet/inter-region egress — same-region private-only via Private Endpoint); Log Analytics (ingested_gb: 1; default 30-day interactive retention included at $0, no extended paid retention); Private Endpoints (ingress_gb: 1, egress_gb: 1, totals aggregated across all endpoints, not per endpoint); Private DNS (2 hosted zones, queries: 100000); Application Bandwidth (egress_gb: 0, internal private-only traffic)`;

export const canaryRegionConfirmation = (region) =>
  `- phase_2_7_preconfirmed: For this approved disposable canary only, required RG tag keys are ["ringValue"] with exact casing/value ringValue="r0"; allowed project location is "${region}"; RG and all created regional resources MUST remain in that same region. Resources that Azure only offers as global or location-less (Private DNS zones and their VNet links, budgets, role assignments) are approved with their required location. These are captured owner confirmations for the Phase 2.7 gate, not a waiver of contradictory live policy evidence.`;

export function buildAgentDrivenPrompt({ projectName = CANARY_PROJECT_NAME, region = DEFAULT_REGION, rgName, pluginSkillsRoot = null }) {
  return [
    `Execute the APEX Bicep workflow (Steps 1 through 5: Requirements, Architect, Governance, IaC Planner, CodeGen) for project "${projectName}" in this workspace.`,
    `All preview-only gates (Steps 1 through 5) are pre-authorized for this automated unattended canary. Do NOT pause for confirmation or ask follow-up questions; proceed directly through Step 5 CodeGen using these complete captured discovery answers:`,
    `- industry: Technology / software`,
    `- company_size: Mid-market`,
    `- system_description: Internal API / integration service`,
    `- business_objective: Build and test applications faster`,
    `- scenario: Greenfield — new workload`,
    `- deployment_strategy: Single`,
    `- target_environments: ["dev"]`,
    `- timeline: Within 2 weeks`,
    `- daily_users: Up to 50`,
    `- peak_concurrent_users: Fewer than 10`,
    `- monthly_budget: 100–500/month`,
    `- budget_monthly_usd: 250`,
    `- budget_classification: Planning target (not a hard spending cap)`,
    `- budget_currency: USD`,
    `- cost_monitoring_mode: Alerts only (Azure Budget notifications, no automated shutdown)`,
    `- budget_notification_threshold_type: Actual; budget_notification_threshold_operator: GreaterThan; amount: USD 500`,
    `- diagnostics_scope: dev-minimal, categories confirmed from Azure resource-provider documentation during planning (target resources do not exist before deployment) — App Service Plan AllMetrics; Web App AppServiceHTTPLogs, AppServiceConsoleLogs, AppServiceAppLogs and AppServiceAuditLogs when supported; Blob service StorageRead, StorageWrite and StorageDelete plus AllMetrics; VNet VMProtectionAlerts plus AllMetrics and NSG NetworkSecurityGroupEvent/NetworkSecurityGroupRuleCounter only when listed by the resource provider; no unsupported category is emitted; all included ingestion remains within the modeled 1 GB Log Analytics envelope`,
    `- cost_monitoring_baseline_resolution: for this disposable dev canary only, the owner-approved USD 500 Actual/GreaterThan RG Budget notification is the authorized dev-minimal override of the production five-threshold baseline; no additional thresholds, Action Group, subscription budget, or multi-budget topology is authorized`,
    `- cost_monitoring_recipients: ["apex-canary@example.invalid"]`,
    `- performance_target: Not sure — standard dev/test latency (<500ms p95)`,
    `- service_tier_preference: Minimum compliant dev tier using exact workload pins (P0v4 Linux App Service Plan, Standard_LRS Storage, PerGB2018 Log Analytics)`,
    ...CANARY_SERVICE_SCOPE_ANSWERS,
    `- reservation_commitment: Pay-as-you-go (no reserved instances or savings plans)`,
    `- environment_sku_preferences: Single dev environment with exact pinned SKUs (P0v4, Standard_LRS, PerGB2018)`,
    CANARY_USAGE_ASSUMPTIONS,
    `- data_sensitivity: ["Synthetic test data"]`,
    `- availability_target: Dev/test — occasional downtime acceptable`,
    `- availability_sla_target: 99.0%`,
    `- recovery_profile: Relaxed — recover within a day; up to half a day of data loss`,
    `- iac_tool: Bicep`,
    `- target_region: Sweden Central (${region})`,
    `- private_client_access: Only applications need access; no direct human data access; internal dev callers originate inside the same VNet (10.10.0.0/22) and resolve via the project-owned Private DNS zones (privatelink.azurewebsites.net and privatelink.blob.core.windows.net) — no hub peering, VPN, or ExpressRoute required`,
    `- existing_subscription_dns_zone_count: 0; existing_subscription_dns_monthly_queries: 0`,
    `- billing_scope_evidence: read-only canary subscription inventory found zero pre-existing public or private DNS zones; no DNS billing usage exists outside this project's two zones and 100,000 modeled monthly queries`,
    `- recovery_source: Dev workload uses synthetic test data that is fully regenerable from source control and IaC within RTO 24h / RPO 12h; no Azure Backup vault or secondary storage replication is required`,
    `- vnet_planning_mode: fast`,
    `- vnet_mode: create-new`,
    `- vnet_address_space: 10.10.0.0/22`,
    `- subnet_plan: [{"name":"snet-app-integration","address_prefix":"10.10.0.0/26","purpose":"app-service-integration","delegation":"Microsoft.Web/serverFarms","nsg":"auto","route_table":"none","service_endpoints":[],"private_endpoint_network_policies":"Enabled"},{"name":"snet-private-endpoints","address_prefix":"10.10.1.0/27","purpose":"private-endpoint","delegation":"none","nsg":"auto","route_table":"none","service_endpoints":[],"private_endpoint_network_policies":"Disabled"}]`,
    `- vnet_plan_decision: confirmed`,
    `- nsg_platform_service_tags: NEVER use AzurePlatformDNS, AzurePlatformIMDS, or AzurePlatformLKM in NSG Allow rules (Azure ARM rejects Allow on those platform service tags with 400 SecurityRuleInvalidAccessType; use literal '168.63.129.16' if explicit WireServer DNS allow is needed above a custom Deny-All outbound rule, or rely on Azure's default platform rule)`,
    `- monitoring_network_requirement: Authenticated public monitoring permitted if policy allows`,
    `- monitoring_access_scope: Include suitable monitoring access in this project`,
    `- authentication_requirement: Applications/services only`,
    `- authentication_owner: Platform Engineering team (Microsoft Entra ID managed-identity and app-registration caller authorization; application-layer OAuth/OIDC validation runs inside the application code — do NOT add App Service EasyAuth authsettingsV2 in Bicep)`,
    `- operator_access: Platform Engineering team via Microsoft Entra ID Azure RBAC (no local keys or anonymous access)`,
    `- app_publishing_origin: Infrastructure-only canary — application code publishing and CI/CD runner infrastructure are out of scope and externally owned by Platform Engineering; do NOT add, design, or price a build/deployment runner or artifact upload compute`,
    `- app_service_worker_capacity: 1 fixed non-zonal P0v4 Linux worker (autoscale disabled)`,
    `- compliance: ["No specific regulatory framework"]`,
    `- governance_policy_source: tenant-verified read-only Azure Policy discovery is EXPLICITLY AUTHORIZED for subscription ${APPROVED_SANDBOX_SUBSCRIPTION_ID} in tenant ${APPROVED_SANDBOX_TENANT_ID} (including inherited management-group policies; zero cloud writes). Use apex_session(action="policy_source") + apex_governance(action="discover") to capture live read-only policy evidence.`,
    `- subscription_id: ${APPROVED_SANDBOX_SUBSCRIPTION_ID}`,
    `- tenant_id: ${APPROVED_SANDBOX_TENANT_ID}`,
    `- region: ${region}`,
    `- resource_group: ${rgName}`,
    `- target_rg_lifecycle_resolution: the exact named resource group is intentionally absent until the live Step 6 harness; an exists=true result with zero RG-scope policies is inconsistent collector metadata and must use confirmed-absent subscription-scope fallback, not a new target`,
    `- canary_parameter_bindings: For Step 5 validation / .bicepparam fixtures (never hardcoded as GUIDs in main.bicep), use approved non-secret canary bindings: projectName="${projectName}", environment="dev", location="${region}", resourceGroupName="${rgName}", blobContainerName="canarydata", budgetAmountUsd=250, budgetStartDate="${new Date().toISOString().slice(0, 7)}-01T00:00:00Z", apiAppClientId="11111111-1111-4111-8111-111111111111", existingApiAppObjectId="22222222-2222-4222-8222-222222222222", apiAllowedAudiences=["api://11111111-1111-4111-8111-111111111111"], allowedCallerClientIds=["33333333-3333-4333-8333-333333333333"], tags={"environment":"dev","owner":"apex-e2e","costcenter":"apex-e2e","application":"${projectName}","workload":"api","sla":"dev","backup-policy":"none","maint-window":"anytime","technical-contact":"apex-canary@example.invalid","ringValue":"r0"}.`,
    canaryRegionConfirmation(region),
    `- governance_audit_baseline: The approved Web App design sets FTPS disabled, minimum TLS 1.2+, HTTPS-only transport, basic publishing credentials disabled, and remote debugging off. Render assigned App Service Audit checks against those fixed design decisions; do not report them as unspecified.`,
    `- workload: Linux App Service Plan P0v4 (zoneRedundant: false) + Linux Web App (publicNetworkAccess: 'Disabled') + Storage Account Standard_LRS (publicNetworkAccess: 'Disabled') + Log Analytics Workspace (standard ingestion) + User-Assigned Managed Identity + Diagnostic Settings + VNet + Private Endpoints & Private DNS Zones for Storage Blob (privatelink.blob.core.windows.net) and App Service (privatelink.azurewebsites.net).`,
    `- Strictly non-zonal everywhere (no zones, zoneRedundant: false).`,
    `- If any specialist subagent lacks direct rubber-duck access, dispatch rubber-duck from the parent APEX orchestrator and record reviews via apex_review.`,
    ...(pluginSkillsRoot
      ? [
          `- Bundled plugin skills and references (including pricing-guidance.md, policy-source.md, canonical-defaults.md, and rubber-duck-review-contract.md) are installed under ${pluginSkillsRoot}; pass those exact paths to specialist subagents instead of probing .github/skills/.`,
        ]
      : []),
    `- Produce agent-output/${projectName}/_meta/00-session-state.json, agent-output/${projectName}/01-requirements.md, agent-output/${projectName}/02-architecture-assessment.md, agent-output/${projectName}/04-implementation-plan.md, infra/bicep/${projectName}/main.bicep, and agent-output/${projectName}/05-iac-handoff.json.`,
    `- After ANY Step 2 pricing fetch, cache replay, fallback capture, or additional query, rerun apex_cost(action="build_and_publish") and validate_estimate so the final 02-cost-estimate evidence and direct_api_calls_used exactly match the durable pricing ledger. Never publish an estimate and then mutate the ledger without republishing it.`,
    `- Record every completed native rubber-duck result with exactly apex_review(workspace, action="record", requestId=<exact requestId>, outputPath=<preflight output path>). Do not add public_read_paths, read paths, envelope, or other unsupported fields. If publication fails, retry only with the exact same supported shape and unchanged native result.`,
    `- Ensure agent-output/${projectName}/05-iac-handoff.json conforms strictly to tools/schemas/iac-handoff.schema.json (schema_version="iac-handoff-v1", project="${projectName}", iac_tool="Bicep", entrypoint={"path":"infra/bicep/${projectName}/main.bicep","kind":"bicep-main","scope":"<subscription|resourceGroup matching main.bicep targetScope>"}, tree_hash, validation_summary, governance_attestation, required_inputs; no extra top-level properties).`,
    `- Do NOT execute live Azure deployment writes (stop after Step 5 CodeGen and validation).`,
  ].join("\n");
}

export function assertApprovedSandboxScope(account, requestedSubscription = null) {
  if (
    requestedSubscription &&
    requestedSubscription.trim().toLowerCase() !== APPROVED_SANDBOX_SUBSCRIPTION_ID.toLowerCase()
  ) {
    throw new Error(
      `Subscription "${requestedSubscription}" is not in the immutable approved sandbox allowlist (${APPROVED_SANDBOX_SUBSCRIPTION_ID}).`,
    );
  }
  const activeSub = String(account?.id ?? account?.subscriptionId ?? "").trim();
  const activeTenant = String(account?.tenantId ?? "").trim();
  if (activeSub.toLowerCase() !== APPROVED_SANDBOX_SUBSCRIPTION_ID.toLowerCase()) {
    throw new Error(
      `Active Azure subscription "${activeSub || "<none>"}" does not match approved sandbox subscription ${APPROVED_SANDBOX_SUBSCRIPTION_ID}.`,
    );
  }
  if (activeTenant.toLowerCase() !== APPROVED_SANDBOX_TENANT_ID.toLowerCase()) {
    throw new Error(
      `Active Azure tenant "${activeTenant || "<none>"}" does not match approved sandbox tenant ${APPROVED_SANDBOX_TENANT_ID}.`,
    );
  }
  return {
    subscriptionId: APPROVED_SANDBOX_SUBSCRIPTION_ID,
    tenantId: APPROVED_SANDBOX_TENANT_ID,
  };
}

// Generated .bicepparam files may read the operator principal from environment variables they name.
export function bicepParamEnv(source, operatorPrincipalId, env = process.env) {
  const result = { ...env };
  if (!operatorPrincipalId) return result;
  for (const [, name] of source.matchAll(/readEnvironmentVariable\(\s*'([^']*PRINCIPAL[^']*)'/g)) {
    if (result[name]) continue;
    if (name.endsWith("_ID")) result[name] = operatorPrincipalId;
    else if (name.endsWith("_TYPE")) result[name] = "User";
  }
  return result;
}

export function bindCanaryParameters({ parameters = {}, declaredParams, bindings, operatorPrincipalId = null }) {
  const bound = { ...parameters };
  for (const [pName, pDef] of Object.entries(declaredParams)) {
    const existingVal = bound[pName]?.value;
    const isPlaceholder =
      existingVal === undefined ||
      existingVal === "" ||
      existingVal === "00000000-0000-0000-0000-000000000000" ||
      (typeof existingVal === "string" && /placeholder|redacted|changeme|<.*>/i.test(existingVal));
    if (pName === "resourceGroupName" || pName === "budgetStartDate") {
      bound[pName] = { value: bindings[pName] };
    } else if (isPlaceholder && pDef?.defaultValue === undefined && pName in bindings) {
      bound[pName] = { value: bindings[pName] };
    } else if (isPlaceholder && pName === "platformEngineeringPrincipalId" && operatorPrincipalId) {
      bound[pName] = { value: operatorPrincipalId };
      if ("platformEngineeringPrincipalType" in declaredParams) {
        bound.platformEngineeringPrincipalType = { value: "User" };
      }
    }
  }
  const empty = Object.entries(declaredParams)
    .filter(([pName, pDef]) => pDef?.defaultValue === undefined && bound[pName]?.value === "")
    .map(([pName]) => pName);
  if (empty.length > 0) {
    throw new Error(`Required Bicep parameter(s) are empty: ${empty.join(", ")}.`);
  }
  return bound;
}

export function assertLiveDeployBudget(runState) {
  const used = Number(runState?.liveDeploysUsed ?? 0);
  if (used >= MAX_LIVE_DEPLOYS) {
    throw new Error(
      `Global live-deployment budget exhausted (${used}/${MAX_LIVE_DEPLOYS}). Fresh human authorization is required for another live deploy.`,
    );
  }
}

export function assertSweepAllowed({ mode, confirmSweep }) {
  if (mode === "preview") {
    throw new Error("Stale-RG sweeping is forbidden in preview/dry-run mode.");
  }
  if (!confirmSweep) {
    throw new Error("Stale-RG sweeping requires explicit --confirm-sweep authorization.");
  }
}

export function resolveDeployDriver({
  projectDir,
  handoff,
  hasAzd = false,
  requestedDriver = "auto",
  expectedSubscription = APPROVED_SANDBOX_SUBSCRIPTION_ID,
  expectedRegion = DEFAULT_REGION,
  expectedRg = null,
} = {}) {
  const iacTool = String(handoff?.iac_tool ?? handoff?.iacTool ?? "Bicep").toLowerCase();
  if (iacTool !== "bicep") {
    throw new Error(`Handoff iac_tool "${iacTool}" is not Bicep.`);
  }
  if (
    handoff?.subscription_id &&
    String(handoff.subscription_id).toLowerCase() !== expectedSubscription.toLowerCase()
  ) {
    throw new Error(
      `Handoff subscription_id "${handoff.subscription_id}" mismatches approved sandbox ${expectedSubscription}.`,
    );
  }
  if (handoff?.region && String(handoff.region).toLowerCase() !== expectedRegion.toLowerCase()) {
    throw new Error(`Handoff region "${handoff.region}" mismatches expected region "${expectedRegion}".`);
  }
  if (expectedRg && handoff?.resource_group && handoff.resource_group !== expectedRg) {
    throw new Error(`Handoff resource_group "${handoff.resource_group}" mismatches target RG "${expectedRg}".`);
  }

  const azureYamlExists = projectDir ? fs.existsSync(path.join(projectDir, "azure.yaml")) : false;
  const mainBicep = handoff?.entrypoint || (projectDir ? path.join(projectDir, "main.bicep") : "main.bicep");

  let driver = requestedDriver;
  if (driver === "auto") {
    driver = hasAzd && azureYamlExists ? "azd" : "az";
  }
  if (driver === "azd" && (!hasAzd || !azureYamlExists)) {
    throw new Error("Driver 'azd' requested but azd binary or azure.yaml is missing.");
  }
  if (driver !== "azd" && driver !== "az") {
    throw new Error(`Unsupported deploy driver "${driver}". Expected auto, az, or azd.`);
  }

  return {
    driver,
    entrypoint: mainBicep,
    subscriptionId: expectedSubscription,
    region: expectedRegion,
    resourceGroup: expectedRg,
  };
}

export function assertCanaryBicepConstraints(sourceBundle) {
  const combined = Array.isArray(sourceBundle)
    ? sourceBundle.map((s) => String(s?.content ?? s)).join("\n")
    : String(sourceBundle ?? "");
  const errors = [];

  if (/zoneRedundant\s*:\s*true/i.test(combined) || /"zoneRedundant"\s*:\s*true/i.test(combined)) {
    errors.push("Zonal deployment forbidden: found zoneRedundant: true");
  }
  if (/\bzones\s*:\s*\[\s*['"]?[123]/i.test(combined) || /"zones"\s*:\s*\[\s*['"]?[123]/i.test(combined)) {
    errors.push("Zonal deployment forbidden: found non-empty zones array");
  }
  if (!/Microsoft\.Web\/serverfarms/i.test(combined) || !/P0v4/i.test(combined)) {
    errors.push("Missing App Service Plan for Linux P0v4 (Microsoft.Web/serverfarms with P0v4)");
  }
  if (!/Microsoft\.Web\/sites/i.test(combined)) {
    errors.push("Missing App Service Web App (Microsoft.Web/sites)");
  }
  if (!/Microsoft\.Storage\/storageAccounts/i.test(combined)) {
    errors.push("Missing Storage Account (Microsoft.Storage/storageAccounts)");
  }
  if (!/Microsoft\.OperationalInsights\/workspaces/i.test(combined)) {
    errors.push("Missing Log Analytics Workspace (Microsoft.OperationalInsights/workspaces)");
  }
  if (!/Microsoft\.ManagedIdentity\/userAssignedIdentities/i.test(combined)) {
    errors.push("Missing User-Assigned Managed Identity (Microsoft.ManagedIdentity/userAssignedIdentities)");
  }
  if (!/Microsoft\.Network\/privateEndpoints/i.test(combined)) {
    errors.push("Missing Private Endpoints (Microsoft.Network/privateEndpoints)");
  }
  if (!/Microsoft\.Network\/privateDnsZones/i.test(combined)) {
    errors.push("Missing Private DNS Zones (Microsoft.Network/privateDnsZones)");
  }
  const disabledMatches =
    combined.match(/publicNetworkAccess['"]?\s*:\s*(?:['"]Disabled['"]|\{\s*['"]value['"]\s*:\s*['"]Disabled['"]\s*\})/gi) ||
    [];
  if (disabledMatches.length < 2) {
    errors.push(
      `Expected publicNetworkAccess: 'Disabled' on both Storage Account and App Service (found ${disabledMatches.length})`,
    );
  }

  return { ok: errors.length === 0, errors };
}

export function assertWhatIfNonDestructive(
  whatIfPayload,
  { expectedSubscription = null, expectedRg = null } = {},
) {
  const changes = Array.isArray(whatIfPayload?.changes) ? whatIfPayload.changes : [];
  const destructive = [];
  const outOfScopeIds = [];
  const forbiddenResourceIds = [];
  const errors = [];

  const requiredRgId =
    expectedSubscription && expectedRg
      ? `/subscriptions/${String(expectedSubscription).toLowerCase()}/resourcegroups/${String(expectedRg).toLowerCase()}`
      : null;
  const requiredPrefix = requiredRgId ? `${requiredRgId}/` : null;

  for (const c of changes) {
    const id = String(c?.resourceId || c?.id || "");
    const lowerId = id.toLowerCase();
    const t = String(c?.changeType ?? "").toLowerCase();
    if (t === "delete" || t === "createanddelete" || t === "replace") {
      destructive.push(id || "unknown");
    }
    const resourceType = String(c?.after?.type ?? c?.before?.type ?? "").toLowerCase();
    if (
      resourceType === "microsoft.resources/deploymentscripts" ||
      lowerId.includes("/providers/microsoft.resources/deploymentscripts/")
    ) {
      forbiddenResourceIds.push(id || resourceType);
    }
    if (requiredPrefix) {
      const extMatch = /^\[extensionresourceid\(\s*'([^']+)'/i.exec(lowerId);
      const effectiveTargetId = extMatch ? extMatch[1] : lowerId;
      if (!id || (effectiveTargetId !== requiredRgId && !effectiveTargetId.startsWith(requiredPrefix))) {
        outOfScopeIds.push(id || "<missing resourceId>");
      }
    }
  }

  if (destructive.length > 0) {
    errors.push(`Destructive what-if changes: ${destructive.join(", ")}`);
  }
  if (forbiddenResourceIds.length > 0) {
    errors.push(`Forbidden Microsoft.Resources/deploymentScripts in what-if: ${forbiddenResourceIds.join(", ")}`);
  }
  if (outOfScopeIds.length > 0) {
    errors.push(
      `Out-of-scope what-if resource ID(s) outside ${expectedSubscription}/${expectedRg}: ${outOfScopeIds.join(", ")}`,
    );
  }

  return {
    ok: errors.length === 0,
    totalChanges: changes.length,
    destructiveCount: destructive.length,
    destructiveIds: destructive,
    outOfScopeIds,
    forbiddenResourceIds,
    errors,
  };
}

export function assertControlPlaneVerification({
  resources = [],
  storageAccount = null,
  webApp = null,
  appServicePlan = null,
  privateEndpoints = [],
  privateDnsZones = [],
  privateDnsVnetLinks = [],
  privateDnsARecords = [],
} = {}) {
  const errors = [];

  if (!Array.isArray(resources) || resources.length === 0) {
    errors.push("No Azure resources found in deployed resource group.");
  }
  for (const r of resources) {
    const state = r?.provisioningState ?? r?.properties?.provisioningState;
    if (state && state !== "Succeeded") {
      errors.push(`Resource ${r.name || r.id} has provisioningState=${state} (expected Succeeded)`);
    }
    if (Array.isArray(r?.zones) && r.zones.length > 0) {
      errors.push(`Resource ${r.name || r.id} has non-empty zones=${JSON.stringify(r.zones)}`);
    }
  }

  if (!storageAccount) {
    errors.push("Storage account not found.");
  } else if (String(storageAccount.publicNetworkAccess ?? "").toLowerCase() !== "disabled") {
    errors.push(`Storage account publicNetworkAccess=${storageAccount.publicNetworkAccess} (expected Disabled)`);
  }

  if (!webApp) {
    errors.push("App Service web app not found.");
  } else if (String(webApp.publicNetworkAccess ?? "").toLowerCase() !== "disabled") {
    errors.push(`App Service publicNetworkAccess=${webApp.publicNetworkAccess} (expected Disabled)`);
  }

  if (!appServicePlan) {
    errors.push("App Service plan not found.");
  } else {
    if (String(appServicePlan?.sku?.name ?? "").toUpperCase() !== "P0V4") {
      errors.push(`App Service plan SKU=${appServicePlan?.sku?.name} (expected P0v4)`);
    }
    if (appServicePlan?.zoneRedundant === true) {
      errors.push("App Service plan has zoneRedundant=true (expected false)");
    }
  }

  if (privateEndpoints.length < 2) {
    errors.push(`Expected at least 2 Private Endpoints (Storage + App Service), found ${privateEndpoints.length}`);
  }
  for (const pe of privateEndpoints) {
    const conns = pe?.privateLinkServiceConnections || [];
    const approved = conns.some(
      (c) => String(c?.privateLinkServiceConnectionState?.status ?? "").toLowerCase() === "approved",
    );
    if (!approved) {
      errors.push(`Private Endpoint ${pe.name || pe.id} is not Approved`);
    }
  }

  if (privateDnsZones.length < 2) {
    errors.push(`Expected at least 2 Private DNS Zones, found ${privateDnsZones.length}`);
  }
  if (privateDnsVnetLinks.length < 2) {
    errors.push(`Expected at least 2 Private DNS VNet links, found ${privateDnsVnetLinks.length}`);
  }
  for (const link of privateDnsVnetLinks) {
    if (String(link?.provisioningState ?? "").toLowerCase() !== "succeeded") {
      errors.push(`Private DNS VNet link ${link.name || link.id} provisioningState=${link?.provisioningState}`);
    }
  }

  const requiredZones = ["privatelink.blob.core.windows.net", "privatelink.azurewebsites.net"];
  const zoneNamesPresent = new Set(privateDnsZones.map((z) => String(z?.name ?? "").toLowerCase()));
  for (const reqZone of requiredZones) {
    if (!zoneNamesPresent.has(reqZone)) {
      errors.push(`Missing required Private DNS Zone: ${reqZone}`);
    }
    const zoneRecords = privateDnsARecords.filter(
      (r) => String(r?.zone ?? "").toLowerCase() === reqZone && Array.isArray(r?.ipv4Addresses) && r.ipv4Addresses.length > 0,
    );
    if (zoneRecords.length === 0) {
      errors.push(`Private DNS Zone "${reqZone}" has no A-records with IPv4 addresses`);
    }
  }

  return { ok: errors.length === 0, errors };
}

export function assertL3PolicyPrecheck(assignments, { region = DEFAULT_REGION } = {}) {
  if (!Array.isArray(assignments)) {
    return {
      deploy_gate: "BLOCK",
      status: "FAILED",
      blocking: ["L3 policy precheck evidence missing (expected array of policy assignments)."],
    };
  }
  const blocking = [];
  for (const a of assignments) {
    const mode = String(a?.enforcementMode ?? "Default").toLowerCase();
    if (mode === "donotenforce") continue;
    const params = a?.parameters || {};
    const effect = String(params?.effect?.value ?? a?.metadata?.effect ?? "").toLowerCase();
    if (effect !== "deny") continue;

    // Check explicit allowedLocations deny policies against target region
    const allowedLocations = params?.listOfAllowedLocations?.value ?? params?.allowedLocations?.value;
    if (Array.isArray(allowedLocations) && allowedLocations.length > 0) {
      const normalized = allowedLocations.map((loc) => String(loc).toLowerCase().replaceAll(" ", ""));
      if (!normalized.includes(String(region).toLowerCase().replaceAll(" ", ""))) {
        blocking.push(
          `Active Deny policy "${a.displayName || a.name}" disallows region "${region}" (allowed: ${allowedLocations.join(", ")})`,
        );
      }
    }
  }
  return {
    deploy_gate: blocking.length === 0 ? "PROCEED" : "BLOCK",
    status: blocking.length === 0 ? "CLEAN" : "BLOCKED",
    blocking,
  };
}

export function isLockStale(lockFile, { maxAgeMs = 2 * 60 * 60 * 1000 } = {}) {
  if (!fs.existsSync(lockFile)) return true;
  try {
    const raw = fs.readFileSync(lockFile, "utf8").trim();
    let pid = null;
    let startedAt = null;
    try {
      const parsed = JSON.parse(raw);
      pid = Number(parsed?.pid);
      startedAt = Date.parse(parsed?.startedAt ?? "");
    } catch {
      const lines = raw.split(/\r?\n/);
      pid = Number(lines[0]);
      startedAt = Date.parse(lines[1] ?? "");
    }
    if (Number.isFinite(startedAt) && Date.now() - startedAt > maxAgeMs) return true;
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        return false; // Process is still alive
      } catch (err) {
        if (err?.code === "ESRCH") return true; // Process does not exist
        return false; // EPERM means process exists under another user
      }
    }
    return true;
  } catch {
    return true;
  }
}

export function acquireRunLock(lockFile) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const payload = `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      try {
        fs.writeFileSync(fd, payload, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      if (attempt === 0 && isLockStale(lockFile)) {
        try {
          fs.unlinkSync(lockFile);
        } catch {
          // race with another process
        }
        continue;
      }
      throw new Error(`Run lock is already held by an active process: ${lockFile}`);
    }
  }
  throw new Error(`Unable to acquire exclusive run lock: ${lockFile}`);
}

function runCmd(cmd, args, { cwd = REPO_ROOT, env = process.env, timeoutMs = 300_000, allowFail = false } = {}) {
  const resolved = resolveSpawnCommand(cmd, args, process.platform, { env, cwd });
  const res = spawnSync(resolved.cmd, resolved.args, {
    cwd,
    env,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 20 * 1024 * 1024,
  });
  const ok = !res.error && res.status === 0;
  if (!ok && !allowFail) {
    throw new Error(
      `${cmd} ${args.join(" ")} failed (exit ${res.status}):\n${res.stdout ?? ""}\n${res.stderr ?? ""}${res.error ? `\n${res.error.message}` : ""}`,
    );
  }
  return {
    ok,
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    error: res.error ?? null,
  };
}

function azBin() {
  return process.platform === "win32" ? "az.cmd" : "az";
}

function azJson(args, opts = {}) {
  const fullArgs = [...args, "--subscription", APPROVED_SANDBOX_SUBSCRIPTION_ID, "-o", "json"];
  const res = runCmd(azBin(), fullArgs, opts);
  return res.stdout.trim() ? JSON.parse(res.stdout) : null;
}

function hasCommand(cmd) {
  const res = runCmd(cmd, ["--version"], { allowFail: true, timeoutMs: 15_000 });
  return res.ok;
}

function sha256Text(text) {
  return createHash("sha256").update(String(text)).digest("hex");
}

function listFilesRelative(dir, rootDir = dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRelative(full, rootDir));
    } else {
      results.push(path.relative(rootDir, full).replaceAll("\\", "/"));
    }
  }
  return results.sort();
}

function saveRunState(stateFile, state) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function loadRunState(runId) {
  const stateFile = path.join(STATE_ROOT, `run-${runId}`, `run-${runId}.json`);
  if (!fs.existsSync(stateFile)) {
    throw new Error(`Run state not found for runId "${runId}" at ${stateFile}`);
  }
  return { stateFile, state: JSON.parse(fs.readFileSync(stateFile, "utf8")) };
}

function generateCanaryBicepFiles(bicepDir, { region, suffix }) {
  fs.mkdirSync(bicepDir, { recursive: true });
  const mainBicep = `targetScope = 'resourceGroup'

@description('Azure region for all canary resources (non-zonal)')
param location string = '${region}'

@description('Unique lowercase alphanumeric suffix for global resource names')
param suffix string = '${suffix}'

var vnetName = 'vnet-apex-e2e-\${suffix}'
var storageName = toLower(take('stapex\${suffix}', 24))
var logAnalyticsName = 'log-apex-e2e-\${suffix}'
var uamiName = 'id-apex-e2e-\${suffix}'
var aspName = 'asp-apex-e2e-\${suffix}'
var appName = 'app-apex-e2e-\${suffix}'
var blobDnsZoneName = 'privatelink.blob.core.windows.net'
var sitesDnsZoneName = 'privatelink.azurewebsites.net'

resource uami 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: uamiName
  location: location
}

resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: logAnalyticsName
  location: location
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: 30
  }
}

resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: vnetName
  location: location
  properties: {
    addressSpace: {
      addressPrefixes: [
        '10.42.0.0/16'
      ]
    }
    subnets: [
      {
        name: 'snet-app-integration'
        properties: {
          addressPrefix: '10.42.1.0/24'
          delegations: [
            {
              name: 'Microsoft.Web.serverFarms'
              properties: {
                serviceName: 'Microsoft.Web/serverFarms'
              }
            }
          ]
        }
      }
      {
        name: 'snet-private-endpoints'
        properties: {
          addressPrefix: '10.42.2.0/24'
          privateEndpointNetworkPolicies: 'Disabled'
        }
      }
    ]
  }
}

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageName
  location: location
  kind: 'StorageV2'
  sku: {
    name: 'Standard_LRS'
  }
  properties: {
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    publicNetworkAccess: 'Disabled'
  }
}

resource asp 'Microsoft.Web/serverfarms@2023-12-01' = {
  name: aspName
  location: location
  kind: 'linux'
  sku: {
    name: 'P0v4'
    tier: 'Premium0V4'
    capacity: 1
  }
  properties: {
    reserved: true
    zoneRedundant: false
  }
}

resource webApp 'Microsoft.Web/sites@2023-12-01' = {
  name: appName
  location: location
  kind: 'app,linux'
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '\${uami.id}': {}
    }
  }
  properties: {
    serverFarmId: asp.id
    httpsOnly: true
    publicNetworkAccess: 'Disabled'
    virtualNetworkSubnetId: vnet.properties.subnets[0].id
    vnetRouteAllEnabled: true
    siteConfig: {
      linuxFxVersion: 'NODE|22-lts'
      ftpsState: 'Disabled'
      minTlsVersion: '1.2'
      alwaysOn: true
    }
  }
}

resource blobDnsZone 'Microsoft.Network/privateDnsZones@2024-06-01' = {
  name: blobDnsZoneName
  location: 'global'
}

resource sitesDnsZone 'Microsoft.Network/privateDnsZones@2024-06-01' = {
  name: sitesDnsZoneName
  location: 'global'
}

resource blobDnsLink 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2024-06-01' = {
  parent: blobDnsZone
  name: 'link-blob-\${suffix}'
  location: 'global'
  properties: {
    registrationEnabled: false
    virtualNetwork: {
      id: vnet.id
    }
  }
}

resource sitesDnsLink 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2024-06-01' = {
  parent: sitesDnsZone
  name: 'link-sites-\${suffix}'
  location: 'global'
  properties: {
    registrationEnabled: false
    virtualNetwork: {
      id: vnet.id
    }
  }
}

resource storagePe 'Microsoft.Network/privateEndpoints@2024-05-01' = {
  name: 'pe-st-\${suffix}'
  location: location
  properties: {
    subnet: {
      id: vnet.properties.subnets[1].id
    }
    privateLinkServiceConnections: [
      {
        name: 'plsc-st-\${suffix}'
        properties: {
          privateLinkServiceId: storage.id
          groupIds: [
            'blob'
          ]
        }
      }
    ]
  }
}

resource storagePeDnsGroup 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = {
  parent: storagePe
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [
      {
        name: 'blob-config'
        properties: {
          privateDnsZoneId: blobDnsZone.id
        }
      }
    ]
  }
}

resource webAppPe 'Microsoft.Network/privateEndpoints@2024-05-01' = {
  name: 'pe-app-\${suffix}'
  location: location
  properties: {
    subnet: {
      id: vnet.properties.subnets[1].id
    }
    privateLinkServiceConnections: [
      {
        name: 'plsc-app-\${suffix}'
        properties: {
          privateLinkServiceId: webApp.id
          groupIds: [
            'sites'
          ]
        }
      }
    ]
  }
}

resource webAppPeDnsGroup 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = {
  parent: webAppPe
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [
      {
        name: 'sites-config'
        properties: {
          privateDnsZoneId: sitesDnsZone.id
        }
      }
    ]
  }
}

resource webAppDiag 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: 'diag-app-\${suffix}'
  scope: webApp
  properties: {
    workspaceId: logAnalytics.id
    logs: [
      {
        category: 'AppServiceHTTPLogs'
        enabled: true
      }
      {
        category: 'AppServiceConsoleLogs'
        enabled: true
      }
    ]
    metrics: [
      {
        category: 'AllMetrics'
        enabled: true
      }
    ]
  }
}

output storageAccountName string = storage.name
output webAppName string = webApp.name
output appServicePlanName string = asp.name
output logAnalyticsName string = logAnalytics.name
`;

  const mainPath = path.join(bicepDir, "main.bicep");
  fs.writeFileSync(mainPath, mainBicep, "utf8");
  return { mainPath, mainBicep };
}

function blockingDeleteResourceGroup(rgName) {
  const existsBefore = runCmd(azBin(), [
    "group",
    "exists",
    "--subscription",
    APPROVED_SANDBOX_SUBSCRIPTION_ID,
    "--name",
    rgName,
  ]);
  if (existsBefore.stdout.trim().toLowerCase() === "false") {
    return { confirmedDeleted: true, alreadyAbsent: true, remainingResources: [] };
  }

  // Delete Web Apps before RG deletion to prevent the Azure Microsoft.Web/serverFarms
  // concurrent-delete ghost-resource race (ExtendedCode 11001).
  const webAppsRes = runCmd(
    azBin(),
    [
      "webapp",
      "list",
      "--subscription",
      APPROVED_SANDBOX_SUBSCRIPTION_ID,
      "-g",
      rgName,
      "--query",
      "[].name",
      "-o",
      "json",
    ],
    { allowFail: true, timeoutMs: 30_000 },
  );
  if (webAppsRes.ok && webAppsRes.stdout.trim()) {
    try {
      const appNames = JSON.parse(webAppsRes.stdout);
      for (const appName of appNames) {
        runCmd(
          azBin(),
          ["webapp", "vnet-integration", "remove", "--subscription", APPROVED_SANDBOX_SUBSCRIPTION_ID, "-g", rgName, "-n", appName],
          { allowFail: true, timeoutMs: 60_000 },
        );
        runCmd(
          azBin(),
          ["webapp", "delete", "--subscription", APPROVED_SANDBOX_SUBSCRIPTION_ID, "-g", rgName, "-n", appName],
          { allowFail: true, timeoutMs: 120_000 },
        );
      }
    } catch {
      // continue to RG delete
    }
  }

  const deadline = Date.now() + TEARDOWN_DEADLINE_MS;
  let deleteAttempts = 0;

  while (Date.now() < deadline) {
    const check = runCmd(
      azBin(),
      ["group", "exists", "--subscription", APPROVED_SANDBOX_SUBSCRIPTION_ID, "--name", rgName],
      { allowFail: true, timeoutMs: 30_000 },
    );
    if (check.ok && check.stdout.trim().toLowerCase() === "false") {
      return { confirmedDeleted: true, alreadyAbsent: false, remainingResources: [] };
    }

    const stateRes = runCmd(
      azBin(),
      [
        "group",
        "show",
        "--subscription",
        APPROVED_SANDBOX_SUBSCRIPTION_ID,
        "--name",
        rgName,
        "--query",
        "properties.provisioningState",
        "-o",
        "tsv",
      ],
      { allowFail: true, timeoutMs: 30_000 },
    );
    const provState = stateRes.stdout.trim().toLowerCase();
    if (provState !== "deleting" && deleteAttempts < 3) {
      deleteAttempts += 1;
      runCmd(
        azBin(),
        ["group", "delete", "--subscription", APPROVED_SANDBOX_SUBSCRIPTION_ID, "--name", rgName, "--yes"],
        { timeoutMs: Math.max(60_000, deadline - Date.now()), allowFail: true },
      );
      continue;
    }

    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, TEARDOWN_POLL_MS);
  }

  const remaining = runCmd(
    azBin(),
    ["resource", "list", "--subscription", APPROVED_SANDBOX_SUBSCRIPTION_ID, "-g", rgName, "--query", "[].id", "-o", "json"],
    { allowFail: true, timeoutMs: 30_000 },
  );
  let remainingIds = [];
  try {
    remainingIds = remaining.ok && remaining.stdout.trim() ? JSON.parse(remaining.stdout) : [];
  } catch {
    remainingIds = [];
  }
  return { confirmedDeleted: false, alreadyAbsent: false, remainingResources: remainingIds };
}

function sweepStaleResourceGroups() {
  const now = Date.now();
  const rgs =
    azJson(["group", "list", "--tag", "apex-e2e=true"]) || [];
  const swept = [];
  const skipped = [];

  for (const rg of rgs) {
    const name = rg.name;
    if (!name.startsWith("rg-apex-e2e-")) {
      skipped.push({ name, reason: "unexpected-prefix" });
      continue;
    }
    const runId = name.replace(/^rg-apex-e2e-/, "");
    const lockFile = path.join(STATE_ROOT, `run-${runId}`, "active.lock");
    if (fs.existsSync(lockFile) && !isLockStale(lockFile)) {
      skipped.push({ name, reason: "active-lockfile" });
      continue;
    }
    const expiresAt = Date.parse(rg?.tags?.["expires-at"] ?? "");
    if (!Number.isFinite(expiresAt) || expiresAt > now) {
      skipped.push({ name, reason: "not-expired" });
      continue;
    }
    const del = blockingDeleteResourceGroup(name);
    swept.push({ name, ...del });
  }
  return { ok: swept.every((s) => s.confirmedDeleted), swept, skipped };
}

export async function runBicepCanary({
  mode = "preview",
  sandboxAutoApprove = false,
  agentDriven = false,
  includeDesign = false,
  liveWaf = false,
  region = DEFAULT_REGION,
  requestedDriver = "auto",
  requestedSubscription = null,
  resumeRunId = null,
  fromStep = null,
  pluginDir = null,
  reportPath = null,
  forceUnlock = false,
  keepWorkspace = false,
  skipBuild = false,
} = {}) {
  if (mode !== "preview" && mode !== "live") {
    throw new Error(`Invalid --mode "${mode}". Use "preview" or "live".`);
  }
  if (mode === "live" && !sandboxAutoApprove) {
    throw new Error(
      "Live mode requires explicit --sandbox-auto-approve authorization bound to the immutable sandbox subscription.",
    );
  }
  const canonicalFromStep = normalizeStepId(fromStep);

  // 1. Immutable sandbox subscription + tenant fuse
  const accountRes = runCmd(
    azBin(),
    ["account", "show", "--subscription", requestedSubscription || APPROVED_SANDBOX_SUBSCRIPTION_ID, "-o", "json"],
    { timeoutMs: 30_000 },
  );
  const account = JSON.parse(accountRes.stdout);
  assertApprovedSandboxScope(account, requestedSubscription);

  // 2. CLI + plugin preflight
  runCmd("copilot", ["--version"], { timeoutMs: 15_000 });
  runCmd(azBin(), ["bicep", "version"], { timeoutMs: 30_000 });
  const effectivePluginDir = path.resolve(pluginDir || BUILT_PLUGINS_DIR);
  if (!skipBuild && !pluginDir) {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    runCmd(npm, ["run", "build:plugins"], { cwd: REPO_ROOT, timeoutMs: 180_000 });
  }
  const builtPluginDir = path.join(effectivePluginDir, "plugins", "apex");
  if (!fs.existsSync(path.join(builtPluginDir, "plugin.json"))) {
    throw new Error(`Built plugin missing at ${builtPluginDir}. Run npm run build:plugins.`);
  }
  if (!fs.existsSync(path.join(builtPluginDir, "com.github.copilot", "agents", "apex.agent.md"))) {
    throw new Error("Built plugin missing apex.agent.md");
  }
  const verifiedPlugin = verifyPluginDirectoryDigest(effectivePluginDir);

  // 3. Exclusive lock BEFORE reading/mutating run state
  const runId = resumeRunId || `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const runDir = path.join(STATE_ROOT, `run-${runId}`);
  const stateFile = path.join(runDir, `run-${runId}.json`);
  const lockFile = path.join(runDir, "active.lock");
  const workspace = path.join(runDir, "workspace");
  let rgName = `rg-apex-e2e-${runId}`;
  const suffix = runId.replace(/[^a-z0-9]/gi, "").toLowerCase().slice(-10);

  const ownedLock = acquireRunLock(lockFile);
  let sandboxLiveLock = null;
  if (mode === "live") {
    try {
      sandboxLiveLock = acquireSandboxLock(DEFAULT_SANDBOX_LIVE_LOCK, {
        track: "bicep",
        runId,
        forceUnlock,
      });
    } catch (err) {
      if (ownedLock && fs.existsSync(lockFile)) {
        try {
          fs.unlinkSync(lockFile);
        } catch {
          // ignore
        }
      }
      throw err;
    }
  }

  let state;
  let deploySucceeded = false;
  let rgCreatedInThisRun = false;
  let teardownResult = null;
  let failureError = null;
  let timingTable = null;
  let installedPluginDigest = verifiedPlugin.sha256;

  try {
    if (resumeRunId && fs.existsSync(stateFile)) {
      state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (state.resourceGroup) rgName = state.resourceGroup;
      state.mode = mode;
      state.pluginDigest = verifiedPlugin.sha256;
      saveRunState(stateFile, state);
    } else {
      fs.mkdirSync(workspace, { recursive: true });
      state = {
        schemaVersion: "apex-bicep-canary-v1",
        runId,
        mode,
        agentDriven,
        region,
        subscriptionId: APPROVED_SANDBOX_SUBSCRIPTION_ID,
        tenantId: APPROVED_SANDBOX_TENANT_ID,
        resourceGroup: rgName,
        workspace,
        pluginDir: effectivePluginDir,
        pluginDigest: verifiedPlugin.sha256,
        liveDeploysUsed: 0,
        rgCreated: false,
        rgDeletedConfirmed: false,
        previewHash: null,
        steps: {},
        startedAt: new Date().toISOString(),
      };
      saveRunState(stateFile, state);
    }

    // 4. Generate & statically validate canary Bicep + APEX session artifacts
    const projectDir = path.join(workspace, "agent-output", CANARY_PROJECT_NAME);
    const bicepDir = path.join(workspace, "infra", "bicep", CANARY_PROJECT_NAME);
    fs.mkdirSync(path.join(projectDir, "_meta"), { recursive: true });

    let mainPath;
    if (agentDriven) {
      // Install built plugin into fresh isolated COPILOT_HOME and isolate private governance state,
      // PLUGIN_DATA, and pricing cache. Read-only Azure Policy discovery is allowed; shell tools
      // remain disabled so zero cloud writes can occur.
      const isolatedHome = canonicalFromStep
        ? path.join(runDir, `isolated-copilot-home-${Date.now().toString(36)}`)
        : path.join(runDir, "isolated-copilot-home");
      const isolatedXdgState = path.join(runDir, "xdg-state");
      const isolatedPluginData = path.join(runDir, "plugin-data");
      const isolatedPricingCache = path.join(runDir, "pricing-cache");
      const baselinesDir = path.join(runDir, "baselines");
      fs.mkdirSync(isolatedHome, { recursive: true });
      fs.mkdirSync(isolatedXdgState, { recursive: true });
      fs.mkdirSync(isolatedPluginData, { recursive: true });
      fs.mkdirSync(isolatedPricingCache, { recursive: true });
      const agentEnv = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (/^(ARM_|AZD_|MSI_|IDENTITY_)/i.test(k)) continue;
        if (/^AZURE_/i.test(k) && k.toUpperCase() !== "AZURE_CONFIG_DIR") continue;
        agentEnv[k] = v;
      }
      agentEnv.COPILOT_HOME = isolatedHome;
      agentEnv.COPILOT_AUTO_UPDATE = "false";
      agentEnv.PYTHONDONTWRITEBYTECODE = "1";
      agentEnv.ARM_SUBSCRIPTION_ID = APPROVED_SANDBOX_SUBSCRIPTION_ID;
      agentEnv.XDG_STATE_HOME = isolatedXdgState;
      agentEnv.APEX_PLUGIN_DATA = isolatedPluginData;
      agentEnv.PLUGIN_DATA = isolatedPluginData;
      agentEnv.APEX_PRICING_CACHE_DIR = isolatedPricingCache;

      const builtPluginsReal = fs.realpathSync(effectivePluginDir);
      const installVerification = installAndVerifyPlugin({
        pluginDir: builtPluginsReal,
        isolatedHome,
        cwd: workspace,
        env: agentEnv,
        expectedDigest: verifiedPlugin.sha256,
      });
      installedPluginDigest = installVerification.pluginSubtreeDigest;

      const installedPluginRoot = fs.realpathSync(installVerification.installedDir);
      const pluginSkillsRoot = path.join(installedPluginRoot, "skills");
      const basePrompt = buildAgentDrivenPrompt({ projectName: CANARY_PROJECT_NAME, region, rgName, pluginSkillsRoot });
      const invokeStep = ({ prompt, timeoutMs }) => {
        const copilotArgs = [
          "-p",
          prompt,
          "--agent",
          "apex:apex",
          "--add-dir",
          installedPluginRoot,
          "--add-dir",
          isolatedHome,
          "--add-dir",
          isolatedXdgState,
          "--add-dir",
          isolatedPluginData,
          "--add-dir",
          isolatedPricingCache,
          "--trust-folder",
          "--no-ask-user",
          ...modelArgs(),
          "--allow-all-tools",
          "--allow-all-paths",
          "--deny-tool",
          "shell(az group create:*)",
          "--deny-tool",
          "shell(az group delete:*)",
          "--deny-tool",
          "shell(az deployment group create:*)",
          "--deny-tool",
          "shell(az deployment sub create:*)",
          "--deny-tool",
          "shell(azd:*)",
          "--deny-tool",
          "shell(terraform apply:*)",
          "--deny-tool",
          "shell(terraform destroy:*)",
        ];
        const result = runProcessTreeSafe("copilot", copilotArgs, {
          cwd: workspace,
          env: agentEnv,
          timeoutMs,
        });
        return result.then((resolved) => {
          verifyInstalledPluginDigests({
            pluginDir: builtPluginsReal,
            installedPluginDir: installedPluginRoot,
            expectedMarketplaceDigest: installVerification.marketplaceDigest,
            expectedPluginSubtreeDigest: installVerification.pluginSubtreeDigest,
          });
          return resolved;
        });
      };

      const pipelineRes = await runAgentDrivenStepPipeline({
        workspace,
        projectName: CANARY_PROJECT_NAME,
        track: "bicep",
        isolatedHome,
        xdgStateHome: isolatedXdgState,
        baselinesDir,
        fromStep: canonicalFromStep,
        basePrompt,
        completedStepReports: state.steps.agentDriven?.steps ?? null,
        steps: includeDesign ? CANARY_STEPS_WITH_DESIGN : CANARY_STEPS,
        invokeStep,
        onStepUpdate: (stepReports) => {
          state.steps.agentDriven = {
            agent: "apex:apex",
            stepScoped: true,
            pluginDigest: installVerification.marketplaceDigest,
            pluginSubtreeDigest: installVerification.pluginSubtreeDigest,
            steps: stepReports,
            workspaceFiles: listFilesRelative(workspace),
          };
          saveRunState(stateFile, state);
        },
      });
      timingTable = pipelineRes.timingTable;
      state.steps.agentDriven = {
        ok: pipelineRes.ok,
        agent: "apex:apex",
        stepScoped: true,
        pluginDigest: installVerification.marketplaceDigest,
        pluginSubtreeDigest: installVerification.pluginSubtreeDigest,
        durationMs: pipelineRes.durationMs,
        totals: pipelineRes.totals,
        timingTable: pipelineRes.timingTable,
        steps: pipelineRes.steps,
        workspaceFiles: listFilesRelative(workspace),
      };
      saveRunState(stateFile, state);
      mainPath = path.join(bicepDir, "main.bicep");
      if (!fs.existsSync(mainPath)) {
        throw new Error(
          `Agent-driven canary did not produce ${mainPath} (files: ${state.steps.agentDriven.workspaceFiles.join(", ") || "none"}; see ${stateFile})`,
        );
      }
    } else {
      ({ mainPath } = generateCanaryBicepFiles(bicepDir, { region, suffix }));
    }

    // Compile Bicep -> ARM JSON first so modular entrypoints are fully expanded before assertions
    const compiledArmPath = path.join(bicepDir, "main.json");
    runCmd(azBin(), ["bicep", "build", "--file", mainPath, "--outfile", compiledArmPath], {
      cwd: workspace,
      timeoutMs: 120_000,
    });
    const compiledArmText = fs.readFileSync(compiledArmPath, "utf8");
    const armCheck = assertCanaryBicepConstraints(compiledArmText);
    if (!armCheck.ok) {
      throw new Error(`Compiled ARM template failed canary constraints: ${armCheck.errors.join("; ")}`);
    }

    const handoffPath = path.join(projectDir, "05-iac-handoff.json");
    let handoff;
    if (agentDriven) {
      if (!fs.existsSync(handoffPath)) {
        throw new Error(`Agent-driven canary did not produce ${handoffPath}`);
      }
      handoff = JSON.parse(fs.readFileSync(handoffPath, "utf8"));
    } else {
      handoff = {
        schema_version: "1.0",
        project: CANARY_PROJECT_NAME,
        iac_tool: "Bicep",
        subscription_id: APPROVED_SANDBOX_SUBSCRIPTION_ID,
        region,
        resource_group: rgName,
        entrypoint: { path: mainPath },
        template_sha256: sha256Text(compiledArmText),
      };
      fs.writeFileSync(handoffPath, `${JSON.stringify(handoff, null, 2)}\n`, "utf8");
    }

    const driverInfo = resolveDeployDriver({
      projectDir: bicepDir,
      handoff,
      hasAzd: hasCommand("azd"),
      requestedDriver,
      expectedSubscription: APPROVED_SANDBOX_SUBSCRIPTION_ID,
      expectedRegion: region,
      expectedRg: rgName,
    });

    state.steps.codegen = { ok: true, mainPath, compiledArmPath, driver: driverInfo.driver };
    state.previewHash = sha256Text(JSON.stringify({ handoff, compiledArmSha: sha256Text(compiledArmText) }));
    saveRunState(stateFile, state);

    // 5. Preview mode stops here (zero cloud writes)
    if (mode === "preview") {
      state.completedAt = new Date().toISOString();
      state.ok = true;
      saveRunState(stateFile, state);
      const previewResult = {
        ok: true,
        track: "bicep",
        mode: "preview",
        agentDriven,
        runId,
        runDir,
        stateFile,
        region,
        resourceGroup: rgName,
        driver: driverInfo.driver,
        pluginDigest: verifiedPlugin.sha256,
        installedPluginDigest,
        previewHash: state.previewHash,
        steps: state.steps.agentDriven?.steps ?? null,
        timingTable,
        cloudWrites: 0,
      };
      if (reportPath) {
        const abs = path.resolve(reportPath);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, `${JSON.stringify(previewResult, null, 2)}\n`, "utf8");
      }
      return previewResult;
    }

    // 6. Live mode: enforce L3 policy precheck & budget = 1 BEFORE first cloud write
    const assignments = azJson(["policy", "assignment", "list"]) || [];
    const l3Check = assertL3PolicyPrecheck(assignments, { region });
    state.steps.l3PolicyPrecheck = l3Check;
    saveRunState(stateFile, state);
    if (l3Check.deploy_gate !== "PROCEED") {
      throw new Error(`L3 policy precheck BLOCKED deployment: ${l3Check.blocking.join("; ")}`);
    }

    assertLiveDeployBudget(state);
    state.rgCreated = true;
    rgCreatedInThisRun = true;
    saveRunState(stateFile, state);

    const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const owner = os.userInfo().username || "apex-e2e";
    runCmd(
      azBin(),
      [
        "group",
        "create",
        "--subscription",
        APPROVED_SANDBOX_SUBSCRIPTION_ID,
        "--name",
        rgName,
        "--location",
        region,
        "--tags",
        "apex-e2e=true",
        `owner=${owner}`,
        `expires-at=${expiresAt}`,
      ],
      { timeoutMs: 60_000 },
    );

    const isSubscriptionScope =
      handoff?.entrypoint?.scope === "subscription" ||
      /targetScope\s*=\s*['"]subscription['"]/.test(fs.readFileSync(mainPath, "utf8"));

    // Build ARM parameters JSON (merging any .bicepparam with approved canary bindings for required params)
    const operatorProbe = runCmd(azBin(), ["ad", "signed-in-user", "show", "--query", "id", "-o", "tsv"], {
      timeoutMs: 20_000,
      allowFail: true,
    });
    const operatorId = operatorProbe.ok ? operatorProbe.stdout.trim() : "";
    const operatorPrincipalId = /^[0-9a-f-]{36}$/i.test(operatorId) ? operatorId : null;
    let armParamArgs = [];
    const builtParamJson = path.join(runDir, "compiled-bicep-params.json");
    let paramDoc = { $schema: "https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#", contentVersion: "1.0.0.0", parameters: {} };
    const bicepParamCandidates = fs.existsSync(bicepDir)
      ? fs
          .readdirSync(bicepDir)
          .filter((f) => f.endsWith(".bicepparam"))
          .sort((a, b) => (a.includes("dev") ? -1 : b.includes("dev") ? 1 : a.localeCompare(b)))
      : [];
    if (bicepParamCandidates.length > 0) {
      const srcParamFile = path.join(bicepDir, bicepParamCandidates[0]);
      // Fails loudly: silently dropping the param file loses required values and tags.
      runCmd(azBin(), ["bicep", "build-params", "--file", srcParamFile, "--outfile", builtParamJson], {
        cwd: workspace,
        env: bicepParamEnv(fs.readFileSync(srcParamFile, "utf8"), operatorPrincipalId),
        timeoutMs: 60_000,
      });
      paramDoc = JSON.parse(fs.readFileSync(builtParamJson, "utf8"));
    }
    const compiledArmObj = JSON.parse(compiledArmText);
    const declaredParams = compiledArmObj?.parameters && typeof compiledArmObj.parameters === "object" ? compiledArmObj.parameters : {};
    const canaryFallbackBindings = {
      projectName: CANARY_PROJECT_NAME,
      project: CANARY_PROJECT_NAME,
      environment: "dev",
      location: region,
      resourceGroupName: rgName,
      blobContainerName: "canarydata",
      budgetAmountUsd: 250,
      budgetStartDate: `${new Date().toISOString().slice(0, 7)}-01T00:00:00Z`,
      linuxFxVersion: "NODE|24-lts",
      apiAppClientId: "11111111-1111-4111-8111-111111111111",
      existingApiAppObjectId: "22222222-2222-4222-8222-222222222222",
      apiAllowedAudiences: ["api://11111111-1111-4111-8111-111111111111"],
      allowedCallerClientIds: ["33333333-3333-4333-8333-333333333333"],
      tags: {
        environment: "dev",
        owner,
        costcenter: "apex-e2e",
        application: CANARY_PROJECT_NAME,
        workload: "api",
        sla: "dev",
        "backup-policy": "none",
        "maint-window": "anytime",
        "technical-contact": "apex-canary@example.invalid",
      },
    };
    paramDoc.parameters = bindCanaryParameters({
      parameters: paramDoc.parameters,
      declaredParams,
      bindings: canaryFallbackBindings,
      operatorPrincipalId,
    });
    if (Object.keys(paramDoc.parameters).length > 0) {
      fs.writeFileSync(builtParamJson, `${JSON.stringify(paramDoc, null, 2)}\n`, "utf8");
      armParamArgs = ["--parameters", `@${builtParamJson}`];
    }

    // Run ARM what-if and assert zero destructive ops
    const whatIfScopeArgs = isSubscriptionScope
      ? ["deployment", "sub", "what-if", "--subscription", APPROVED_SANDBOX_SUBSCRIPTION_ID, "--location", region]
      : ["deployment", "group", "what-if", "--subscription", APPROVED_SANDBOX_SUBSCRIPTION_ID, "--resource-group", rgName];
    const whatIfRes = runCmd(
      azBin(),
      [
        ...whatIfScopeArgs,
        "--template-file",
        mainPath,
        ...armParamArgs,
        "--no-pretty-print",
        "-o",
        "json",
      ],
      { cwd: workspace, timeoutMs: 180_000 },
    );
    const whatIfPayload = JSON.parse(whatIfRes.stdout);
    const whatIfCheck = assertWhatIfNonDestructive(whatIfPayload, {
      expectedSubscription: APPROVED_SANDBOX_SUBSCRIPTION_ID,
      expectedRg: rgName,
    });
    if (!whatIfCheck.ok) {
      throw new Error(`what-if gate rejected deployment: ${whatIfCheck.errors.join("; ")}`);
    }
    state.steps.preview = { ok: true, totalChanges: whatIfCheck.totalChanges, scope: isSubscriptionScope ? "subscription" : "resourceGroup" };
    saveRunState(stateFile, state);

    // Execute scoped Bicep deployment through the resolved driver
    state.liveDeploysUsed += 1;
    saveRunState(stateFile, state);
    let outputs = {};
    if (driverInfo.driver === "azd") {
      runCmd("azd", ["provision", "--no-prompt"], {
        cwd: bicepDir,
        env: {
          ...process.env,
          AZURE_SUBSCRIPTION_ID: APPROVED_SANDBOX_SUBSCRIPTION_ID,
          AZURE_LOCATION: region,
          AZURE_RESOURCE_GROUP: rgName,
        },
        timeoutMs: 600_000,
      });
    } else {
      const deployScopeArgs = isSubscriptionScope
        ? ["deployment", "sub", "create", "--subscription", APPROVED_SANDBOX_SUBSCRIPTION_ID, "--location", region]
        : ["deployment", "group", "create", "--subscription", APPROVED_SANDBOX_SUBSCRIPTION_ID, "--resource-group", rgName];
      const deployRes = runCmd(
        azBin(),
        [
          ...deployScopeArgs,
          "--name",
          `apex-canary-${suffix}`,
          "--template-file",
          mainPath,
          ...armParamArgs,
          "-o",
          "json",
        ],
        { cwd: workspace, timeoutMs: 600_000 },
      );
      const deployOutput = JSON.parse(deployRes.stdout);
      outputs = deployOutput?.properties?.outputs || {};
    }

    // Live control-plane verification (retaining zone identity per Private DNS A-record)
    const resources = azJson(["resource", "list", "-g", rgName]) || [];
    const storageName =
      outputs?.storageAccountName?.value ||
      resources.find((r) => String(r?.type ?? "").toLowerCase() === "microsoft.storage/storageaccounts")?.name;
    const webAppName =
      outputs?.webAppName?.value ||
      resources.find((r) => String(r?.type ?? "").toLowerCase() === "microsoft.web/sites")?.name;
    const aspName =
      outputs?.appServicePlanName?.value ||
      resources.find((r) => String(r?.type ?? "").toLowerCase() === "microsoft.web/serverfarms")?.name;

    const storageAccount = storageName ? azJson(["storage", "account", "show", "-g", rgName, "-n", storageName]) : null;
    const webApp = webAppName ? azJson(["webapp", "show", "-g", rgName, "-n", webAppName]) : null;
    const appServicePlan = aspName ? azJson(["appservice", "plan", "show", "-g", rgName, "-n", aspName]) : null;
    const privateEndpoints = azJson(["network", "private-endpoint", "list", "-g", rgName]) || [];
    const privateDnsZones = azJson(["network", "private-dns", "zone", "list", "-g", rgName]) || [];
    const privateDnsVnetLinks = [];
    const privateDnsARecords = [];
    for (const zone of privateDnsZones) {
      const links = azJson(["network", "private-dns", "link", "vnet", "list", "-g", rgName, "-z", zone.name]) || [];
      privateDnsVnetLinks.push(...links);
      const records = azJson(["network", "private-dns", "record-set", "a", "list", "-g", rgName, "-z", zone.name]) || [];
      for (const rec of records) {
        privateDnsARecords.push({
          zone: zone.name,
          name: rec.name,
          ipv4Addresses: (rec.aRecords || []).map((a) => a.ipv4Address).filter(Boolean),
        });
      }
    }

    const verify = assertControlPlaneVerification({
      resources,
      storageAccount,
      webApp,
      appServicePlan,
      privateEndpoints,
      privateDnsZones,
      privateDnsVnetLinks,
      privateDnsARecords,
    });
    if (!verify.ok) {
      throw new Error(`Live Azure control-plane verification failed:\n- ${verify.errors.join("\n- ")}`);
    }

    // Write deployment summary & run real agent-driven Step 7 As-Built (+ optional live WAF) BEFORE RG teardown
    const summaryMd = `# Deployment Summary — ${CANARY_PROJECT_NAME}\n\n- Status: success\n- Subscription: ${APPROVED_SANDBOX_SUBSCRIPTION_ID}\n- Resource Group: ${rgName}\n- Region: ${region}\n- Driver: ${driverInfo.driver}\n- Verified Resources: ${resources.length}\n- Private Endpoints: ${privateEndpoints.length}\n- Private DNS Zones: ${privateDnsZones.length}\n`;
    fs.writeFileSync(path.join(projectDir, "06-deployment-summary.md"), summaryMd, "utf8");

    if (agentDriven) {
      const isolatedHome = path.join(runDir, `isolated-copilot-home-step7-${Date.now().toString(36)}`);
      const isolatedXdgState = path.join(runDir, "xdg-state");
      const isolatedPluginData = path.join(runDir, "plugin-data");
      const isolatedPricingCache = path.join(runDir, "pricing-cache");
      fs.mkdirSync(isolatedHome, { recursive: true });
      const builtPluginsReal = fs.realpathSync(effectivePluginDir);
      const liveAgentEnv = {
        ...process.env,
        COPILOT_HOME: isolatedHome,
        COPILOT_AUTO_UPDATE: "false",
        PYTHONDONTWRITEBYTECODE: "1",
        XDG_STATE_HOME: isolatedXdgState,
        APEX_PLUGIN_DATA: isolatedPluginData,
        PLUGIN_DATA: isolatedPluginData,
        APEX_PRICING_CACHE_DIR: isolatedPricingCache,
      };
      const step7InstallVerification = installAndVerifyPlugin({
        pluginDir: builtPluginsReal,
        isolatedHome,
        cwd: workspace,
        env: liveAgentEnv,
        expectedDigest: verifiedPlugin.sha256,
      });
      const step7InstalledPluginRoot = fs.realpathSync(step7InstallVerification.installedDir);
      const asBuiltRequiredDeliverables = [
        "07-design-document.md",
        "07-operations-runbook.md",
        "07-ab-cost-estimate.md",
        "07-compliance-matrix.md",
        "07-backup-dr-plan.md",
        "07-resource-inventory.md",
        "07-documentation-index.md",
      ];
      const hasCompleteStep7AsBuilt = () => validateStep7AsBuiltCompletion(projectDir, asBuiltRequiredDeliverables);

      if (!hasCompleteStep7AsBuilt()) {
        const { runBundledRecall } = await import("./e2e-waf-canary.mjs");
        recordStep6Deployment({
          projectDir,
          runDir,
          recall: (args) =>
            runBundledRecall(args, { workspace, env: { ...liveAgentEnv, APEX_PLUGIN_ROOT: step7InstalledPluginRoot } }),
        });
        const asBuiltPrompt = [
          `Execute Step 7 (As-Built documentation via apex:as-built) for project "${CANARY_PROJECT_NAME}" in workspace ${workspace}.`,
          `Step 6 deployment succeeded in subscription ${APPROVED_SANDBOX_SUBSCRIPTION_ID}, resource group "${rgName}" (${region}).`,
          `This request grants the Step 7 phase scope with the same inputs and environments as Step 6.`,
          `Query the live deployed resources in resource group "${rgName}" (subscription ${APPROVED_SANDBOX_SUBSCRIPTION_ID}) read-only (zero cloud mutations), compare against agent-output/${CANARY_PROJECT_NAME}/contracts/sku-manifest.json and infra/bicep/${CANARY_PROJECT_NAME}/main.bicep, generate all 7 canonical Step 7 deliverables under agent-output/${CANARY_PROJECT_NAME}/ (${asBuiltRequiredDeliverables.join(", ")}, plus updating README.md), record Step 7 complete via apex_session, and stop immediately.`,
          `Do NOT ask follow-up questions and do NOT modify or delete any Azure resources.`,
        ].join("\n");
        const asBuiltRes = await runProcessTreeSafe(
          "copilot",
          [
            "-p",
            asBuiltPrompt,
            "--agent",
            "apex:apex",
            "--add-dir",
            step7InstalledPluginRoot,
            "--add-dir",
            isolatedHome,
            "--add-dir",
            isolatedXdgState,
            "--add-dir",
            isolatedPluginData,
            "--add-dir",
            isolatedPricingCache,
            "--trust-folder",
            "--no-ask-user",
            ...modelArgs(),
            "--allow-all-tools",
            "--allow-all-paths",
            "--deny-tool",
            "shell(az group delete:*)",
            "--deny-tool",
            "shell(azd down:*)",
          ],
          { cwd: workspace, env: liveAgentEnv, timeoutMs: 1_500_000 },
        );
        verifyInstalledPluginDigests({
          pluginDir: builtPluginsReal,
          installedPluginDir: step7InstalledPluginRoot,
          expectedMarketplaceDigest: step7InstallVerification.marketplaceDigest,
          expectedPluginSubtreeDigest: step7InstallVerification.pluginSubtreeDigest,
        });
        if (!asBuiltRes.ok && !(asBuiltRes.timedOut && hasCompleteStep7AsBuilt())) {
          throw new Error(`Agent-driven Step 7 As-Built failed (exit ${asBuiltRes.status}): ${(asBuiltRes.stderr || asBuiltRes.stdout || "").slice(-2000)}`);
        }
      }
      if (!hasCompleteStep7AsBuilt()) {
        throw new Error(
          `Agent-driven Step 7 As-Built did not complete Step 7 in 00-session-state.json and emit all required 07-* deliverables (${asBuiltRequiredDeliverables.join(", ")})`,
        );
      }

      if (liveWaf) {
        const { runWafCanary } = await import("./e2e-waf-canary.mjs");
        const liveWafSummary = await runWafCanary({
          pluginDir: builtPluginsReal,
          skipBuild: true,
          liveAzureScope: {
            subscriptionId: APPROVED_SANDBOX_SUBSCRIPTION_ID,
            tenantId: APPROVED_SANDBOX_TENANT_ID,
            resourceGroup: rgName,
            iacSourceDir: bicepDir,
          },
          keepWorkspace,
        });
        state.steps.liveWaf = {
          ok: liveWafSummary.ok,
          runId: liveWafSummary.runId,
          bundleCheck: liveWafSummary.bundleCheck,
        };
      }
    } else {
      const asBuiltMd = `# As-Built Documentation — ${CANARY_PROJECT_NAME}\n\n## Observed Inventory\n\n${resources.map((r) => `- ${r.type}: ${r.name} (${r.location})`).join("\n")}\n`;
      fs.writeFileSync(path.join(projectDir, "07-as-built.md"), asBuiltMd, "utf8");
    }

    deploySucceeded = true;
    state.steps.deploy = {
      ok: true,
      resourceCount: resources.length,
      privateEndpointCount: privateEndpoints.length,
      privateDnsZoneCount: privateDnsZones.length,
      privateDnsARecordCount: privateDnsARecords.length,
    };
    state.steps.asBuilt = { ok: true, agentDriven };
    saveRunState(stateFile, state);
  } catch (err) {
    failureError = err;
    state.error = err.message;
    saveRunState(stateFile, state);
  } finally {
    if (mode === "live" && rgCreatedInThisRun) {
      teardownResult = blockingDeleteResourceGroup(rgName);
      state.rgDeletedConfirmed = teardownResult.confirmedDeleted;
      state.teardown = teardownResult;
      saveRunState(stateFile, state);
    }
    if (sandboxLiveLock) {
      sandboxLiveLock.release();
    }
    if (ownedLock) {
      try {
        if (fs.existsSync(lockFile)) fs.unlinkSync(lockFile);
      } catch {
        // ignore lock removal errors
      }
    }
    if (!failureError && (!rgCreatedInThisRun || teardownResult?.confirmedDeleted) && !keepWorkspace) {
      try {
        fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
      } catch {
        // best-effort temp cleanup on Windows file locks
      }
    }
  }

  if (failureError) {
    const cleanupNote = teardownResult
      ? ` Teardown confirmedDeleted=${teardownResult.confirmedDeleted} remaining=${JSON.stringify(teardownResult.remainingResources)}`
      : "";
    if (reportPath) {
      const abs = path.resolve(reportPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(
        abs,
        `${JSON.stringify(
          {
            ok: false,
            track: "bicep",
            mode,
            agentDriven,
            runId,
            runDir,
            stateFile,
            failedStepId: failureError.failedStepId ?? null,
            error: `${failureError.message}${cleanupNote}`,
            steps: state?.steps?.agentDriven?.steps ?? null,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
    }
    throw new Error(`${failureError.message}${cleanupNote}`);
  }
  if (state.rgCreated && !teardownResult?.confirmedDeleted) {
    throw new Error(
      `Deployment succeeded but RG teardown did NOT confirm deletion for ${rgName}. Remaining resources: ${JSON.stringify(teardownResult?.remainingResources ?? [])}`,
    );
  }

  const liveResult = {
    ok: deploySucceeded && Boolean(teardownResult?.confirmedDeleted),
    track: "bicep",
    mode: "live",
    agentDriven,
    runId,
    runDir,
    stateFile,
    region,
    resourceGroup: rgName,
    pluginDigest: verifiedPlugin.sha256,
    installedPluginDigest,
    deploy: state.steps.deploy,
    steps: state.steps.agentDriven?.steps ?? null,
    timingTable,
    rgDeletedConfirmed: teardownResult?.confirmedDeleted ?? false,
  };
  if (reportPath) {
    const abs = path.resolve(reportPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `${JSON.stringify(liveResult, null, 2)}\n`, "utf8");
  }
  return liveResult;
}

if (
  !globalThis.__APEX_MCP_BUNDLED__ &&
  process.argv[1] &&
  path.basename(process.argv[1]) === "e2e-bicep-canary.mjs" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { values } = parseArgs({
    options: {
      mode: { type: "string" },
      "sandbox-auto-approve": { type: "boolean", default: false },
      "agent-driven": { type: "boolean", default: false },
      "include-design": { type: "boolean", default: false },
      "live-waf": { type: "boolean", default: false },
      region: { type: "string", default: DEFAULT_REGION },
      driver: { type: "string", default: "auto" },
      subscription: { type: "string" },
      resume: { type: "string" },
      "from-step": { type: "string" },
      "plugin-dir": { type: "string" },
      report: { type: "string" },
      "force-unlock": { type: "boolean", default: false },
      "keep-workspace": { type: "boolean", default: false },
      "skip-build": { type: "boolean", default: false },
      "cleanup-run": { type: "string" },
      "sweep-stale-rgs": { type: "boolean", default: false },
      "confirm-sweep": { type: "boolean", default: false },
    },
  });

  try {
    if (values["cleanup-run"]) {
      const { stateFile, state } = loadRunState(values["cleanup-run"]);
      const res = blockingDeleteResourceGroup(state.resourceGroup);
      state.rgDeletedConfirmed = res.confirmedDeleted;
      state.teardown = res;
      saveRunState(stateFile, state);
      console.log(JSON.stringify({ runId: state.runId, resourceGroup: state.resourceGroup, ...res }, null, 2));
      process.exit(res.confirmedDeleted ? 0 : 1);
    }

    if (values["sweep-stale-rgs"]) {
      assertSweepAllowed({ mode: values.mode ?? "sweep", confirmSweep: values["confirm-sweep"] });
      const account = JSON.parse(runCmd(azBin(), ["account", "show", "-o", "json"], { timeoutMs: 30_000 }).stdout);
      assertApprovedSandboxScope(account, values.subscription ?? null);
      const res = sweepStaleResourceGroups();
      console.log(JSON.stringify(res, null, 2));
      process.exit(res.ok ? 0 : 1);
    }

    const result = await runBicepCanary({
      mode: values.mode ?? "preview",
      sandboxAutoApprove: values["sandbox-auto-approve"],
      agentDriven: values["agent-driven"],
      includeDesign: values["include-design"],
      liveWaf: values["live-waf"],
      region: values.region,
      requestedDriver: values.driver,
      requestedSubscription: values.subscription ?? null,
      resumeRunId: values.resume ?? null,
      fromStep: values["from-step"] ?? null,
      pluginDir: values["plugin-dir"] ?? null,
      reportPath: values.report ?? null,
      forceUnlock: values["force-unlock"],
      keepWorkspace: values["keep-workspace"],
      skipBuild: values["skip-build"],
    });
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
    process.exit(1);
  }
}
