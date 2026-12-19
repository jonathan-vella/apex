#!/usr/bin/env node
/**
 * APEX vNext End-to-End Terraform Canary Harness (Local State Only + Verified Teardown).
 *
 * Key contracts:
 * - Uses strictly LOCAL Terraform state (`backend "local"` inside the isolated temp run dir).
 *   NEVER uses `backend "azurerm"` (Azure Storage Account state) because the sandbox environment
 *   requires Private Endpoints on all Storage Accounts.
 * - Immutable sandbox allowlist fuse (hard-coded subscription + tenant; CLI args cannot widen scope).
 * - Strictly non-zonal Linux App Service P0v4 + Storage (Standard_LRS) + Log Analytics + UAMI +
 *   Diagnostic Settings + VNet + Private Endpoints & Private DNS Zones with public access disabled.
 * - `--mode preview` (default): `terraform init` + `terraform validate` + static HCL assertions
 *   (zero cloud writes).
 * - `--mode live --sandbox-auto-approve`: global live-deploy budget = 1, saved `tfplan` non-destructive
 *   check, `terraform apply`, live Azure control-plane verification, `terraform destroy`, and
 *   blocking verified RG teardown (`az group exists` == `false`).
 *
 * Usage:
 *   node tools/scripts/e2e-terraform-canary.mjs [--mode preview|live] [--sandbox-auto-approve]
 *     [--region swedencentral] [--keep-workspace] [--skip-build]
 */

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  APPROVED_SANDBOX_SUBSCRIPTION_ID,
  APPROVED_SANDBOX_TENANT_ID,
  DEFAULT_REGION,
  assertApprovedSandboxScope,
  assertControlPlaneVerification,
  assertL3PolicyPrecheck,
  assertLiveDeployBudget,
} from "./e2e-bicep-canary.mjs";
import { validateIacHandoffs } from "./validate-iac-handoff.mjs";
import {
  DEFAULT_SANDBOX_LIVE_LOCK,
  acquireSandboxLock,
  installAndVerifyPlugin,
  normalizeStepId,
  resolveSpawnCommand,
  runAgentDrivenStepPipeline,
  runProcessTreeSafe,
  verifyInstalledPluginDigests,
  verifyPluginDirectoryDigest,
} from "./_lib/e2e-step-runner.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BUILT_PLUGINS_DIR = path.join(REPO_ROOT, "dist", "plugins");
const STATE_ROOT = path.join(os.tmpdir(), "apex-e2e-terraform");
const TEARDOWN_DEADLINE_MS = 15 * 60 * 1000;
const TEARDOWN_POLL_MS = 10 * 1000;
const TERRAFORM_LIVE_OPERATION_TIMEOUT_MS = 20 * 60 * 1000;

export const TERRAFORM_CANARY_PROJECT = "terraform-canary";
export const ALLOWED_TF_PROVIDERS = new Set(["azurerm", "azapi", "random", "time"]);
export const ALLOWED_TF_PROVIDER_SOURCES = new Set([
  "hashicorp/azurerm",
  "registry.terraform.io/hashicorp/azurerm",
  "azure/azapi",
  "registry.terraform.io/azure/azapi",
  "hashicorp/random",
  "registry.terraform.io/hashicorp/random",
  "hashicorp/time",
  "registry.terraform.io/hashicorp/time",
]);
export const ALLOWED_TF_DATA_SOURCES = new Set(["azurerm_resource_group", "azurerm_client_config"]);
export const REQUIRED_TF_OUTPUTS = ["storage_account_name", "web_app_name", "app_service_plan_name"];

export function buildTerraformAgentDrivenPrompt({
  projectName = TERRAFORM_CANARY_PROJECT,
  region = DEFAULT_REGION,
  rgName,
  statePath,
  pluginSkillsRoot = null,
  operatorPrincipalId = "11111111-1111-4111-8111-111111111111",
}) {
  const normalizedStatePath = String(statePath ?? "terraform.tfstate").replaceAll("\\", "/");
  return [
    `Execute the APEX Terraform workflow (Steps 1 through 5: Requirements, Architect, Governance, IaC Planner, CodeGen) for project "${projectName}" in this workspace.`,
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
    `- diagnostics_scope: dev-minimal and target-verified only — App Service Plan AllMetrics; Web App AppServiceHTTPLogs, AppServiceConsoleLogs, AppServiceAppLogs and AppServiceAuditLogs when supported; Blob service StorageRead, StorageWrite and StorageDelete plus AllMetrics; VNet VMProtectionAlerts plus AllMetrics and NSG NetworkSecurityGroupEvent/NetworkSecurityGroupRuleCounter only when the resource provider confirms them; no unsupported category is emitted; all included ingestion remains within the modeled 1 GB Log Analytics envelope`,
    `- cost_monitoring_baseline_resolution: for this disposable dev canary only, the owner-approved USD 500 Actual/GreaterThan RG Budget notification is the authorized dev-minimal override of the production five-threshold baseline; no additional thresholds, Action Group, subscription budget, or multi-budget topology is authorized`,
    `- terraform_backend: local backend only; no backend storage exists, so backend private endpoints are not required and there is no private-runner prerequisite ("not both")`,
    `- cost_monitoring_recipients: ["apex-canary@example.invalid"]`,
    `- performance_target: Not sure — standard dev/test latency (<500ms p95)`,
    `- service_tier_preference: Minimum compliant dev tier using exact workload pins (P0v4 Linux App Service Plan, Standard_LRS Storage, PerGB2018 Log Analytics)`,
    `- reservation_commitment: Pay-as-you-go (no reserved instances or savings plans)`,
    `- environment_sku_preferences: Single dev environment with exact pinned SKUs (P0v4, Standard_LRS, PerGB2018)`,
    `- monthly_usage_assumptions: Storage Blob (capacity_gb: 5, read_operations: 10000, write_operations: 5000, list_operations: 1000; zero Internet/inter-region egress — same-region private-only via Private Endpoint); Log Analytics (ingested_gb: 1; default 30-day interactive retention included at $0, no extended paid retention); Private Endpoints (ingress_gb: 1, egress_gb: 1); Private DNS (2 hosted zones, queries: 100000); Application Bandwidth (egress_gb: 0, internal private-only traffic)`,
    `- data_sensitivity: ["Synthetic test data"]`,
    `- availability_target: Dev/test — occasional downtime acceptable`,
    `- availability_sla_target: 99.0%`,
    `- recovery_profile: Relaxed — recover within a day; up to half a day of data loss`,
    `- iac_tool: Terraform`,
    `- target_region: Sweden Central (${region})`,
    `- private_client_access: Only applications need access; no direct human data access; internal dev callers originate inside the same VNet (10.10.0.0/22) and resolve via the project-owned Private DNS zones (privatelink.azurewebsites.net and privatelink.blob.core.windows.net) — no hub peering, VPN, or ExpressRoute required`,
    `- existing_subscription_dns_zone_count: 0; existing_subscription_dns_monthly_queries: 0`,
    `- billing_scope_evidence: read-only canary subscription inventory found zero pre-existing public or private DNS zones; no DNS billing usage exists outside this project's two zones and 100,000 modeled monthly queries`,
    `- recovery_source: Dev workload uses synthetic test data that is fully regenerable from source control and IaC within RTO 24h / RPO 12h; no Azure Backup vault or secondary storage replication is required`,
    `- vnet_planning_mode: fast`,
    `- vnet_mode: create-new`,
    `- vnet_address_space: 10.10.0.0/22`,
    `- AVM VNet 0.23 subnet delegation contract: pass the App integration subnet's input as \`delegations = [{ name = "Microsoft.Web/serverFarms", service_delegation = { name = "Microsoft.Web/serverFarms" } }]\`; never use the deprecated singular \`delegation\` field or emit provider actions.`,
    `- subnet_plan: [{"name":"snet-app-integration","address_prefix":"10.10.0.0/26","purpose":"app-service-integration","delegation":"Microsoft.Web/serverFarms","nsg":"auto","route_table":"none","service_endpoints":[],"private_endpoint_network_policies":"Enabled"},{"name":"snet-private-endpoints","address_prefix":"10.10.1.0/27","purpose":"private-endpoint","delegation":"none","nsg":"auto","route_table":"none","service_endpoints":[],"private_endpoint_network_policies":"Disabled"}]`,
    `- vnet_plan_decision: confirmed`,
    `- nsg_platform_service_tags: NEVER use AzurePlatformDNS, AzurePlatformIMDS, or AzurePlatformLKM in NSG Allow rules (Azure ARM rejects Allow on those platform service tags with 400 SecurityRuleInvalidAccessType; use literal '168.63.129.16' if explicit WireServer DNS allow is needed above a custom Deny-All outbound rule, or rely on Azure's default platform rule)`,
    `- monitoring_network_requirement: Authenticated public monitoring permitted if policy allows`,
    `- monitoring_access_scope: Include suitable monitoring access in this project`,
    `- authentication_requirement: Applications/services only`,
    `- authentication_owner: Platform Engineering team (Microsoft Entra ID managed-identity and app-registration caller authorization)`,
    `- operator_access: Platform Engineering team via Microsoft Entra ID Azure RBAC (no local keys or anonymous access)`,
    `- app_publishing_origin: Infrastructure-only canary — application code publishing and CI/CD runner infrastructure are out of scope and externally owned by Platform Engineering; do NOT add, design, or price a build/deployment runner or artifact upload compute`,
    `- app_service_worker_capacity: 1 fixed non-zonal P0v4 Linux worker (autoscale disabled)`,
    `- compliance: ["No specific regulatory framework"]`,
    `- governance_policy_source: tenant-verified read-only Azure Policy discovery is EXPLICITLY AUTHORIZED for subscription ${APPROVED_SANDBOX_SUBSCRIPTION_ID} in tenant ${APPROVED_SANDBOX_TENANT_ID} (including inherited management-group policies; zero cloud writes). Use apex_session(action="policy_source") + apex_governance(action="discover") to capture live read-only policy evidence.`,
    `- subscription_id: ${APPROVED_SANDBOX_SUBSCRIPTION_ID}`,
    `- tenant_id: ${APPROVED_SANDBOX_TENANT_ID}`,
    `- region: ${region}`,
    `- resource_group: ${rgName} (harness-owned target Resource Group that DOES NOT EXIST YET in Azure during Steps 1–5 — the Step 6 deploy harness creates this RG immediately before live \`terraform plan\`/\`apply\`; reference it via \`data "azurerm_resource_group"\`, NEVER declare \`resource "azurerm_resource_group"\`, do NOT block Step 5 when \`az group show\` returns ResourceGroupNotFound, and use the approved pre-provision \`terraform validate\` \`validate_gate\` in Step 5).`,
    `- target_rg_lifecycle_resolution: the exact named resource group is intentionally absent until the live Step 6 harness; an exists=true result with zero RG-scope policies is inconsistent collector metadata and must use confirmed-absent subscription-scope fallback, not a new target`,
    `- canary_parameter_bindings: Approved non-secret canary bindings for Step 5 \`.tfvars.json\` / variables (never hardcoded as GUIDs in \`.tf\` source): projectName="${projectName}", environment="dev", location="${region}", resourceGroupName="${rgName}", operatorPrincipalId="${operatorPrincipalId}" (signed-in operator Entra User object ID when Graph resolution succeeded; omit \`principal_type\` or set \`principal_type = "User"\` if assigning operator RBAC), budgetAmountUsd=500, budgetStartDate="${new Date().toISOString().slice(0, 7)}-01T00:00:00Z", tags={"environment":"dev","owner":"apex-e2e","costcenter":"apex-e2e","application":"${projectName}","workload":"api","sla":"dev","backup-policy":"none","maint-window":"anytime","technical-contact":"apex-canary@example.invalid","ringValue":"r0"}. If operatorPrincipalId is the known fixture 11111111-1111-4111-8111-111111111111, omit every optional operator role assignment rather than deploying a placeholder principal; never create an assignment to a fixture GUID.`,
    `- phase_2_7_preconfirmed: For this approved disposable canary only, required RG tag keys are ["ringValue"] with exact casing/value ringValue="r0"; allowed project location is "${region}"; RG and all created resources MUST remain in that same region. These are captured owner confirmations for the Phase 2.7 gate, not a waiver of contradictory live policy evidence.`,
    `- state_backend: EXPLICIT USER-CONFIRMED OVERRIDE — use strictly LOCAL Terraform state (\`backend "local" { path = "${normalizedStatePath}" }\`) because Storage Accounts in this environment require Private Endpoints and no private runner is available. NEVER use \`backend "azurerm"\`.`,
    `- terraform_policy_constraints: Allowlist ONLY providers \`azurerm\`, \`azapi\`, \`random\`, \`time\`; allowlist ONLY data sources \`azurerm_resource_group\` and \`azurerm_client_config\`; ZERO \`provisioner\` blocks, ZERO \`null_resource\`/\`terraform_data\`; set \`enable_telemetry = false\` on any AVM modules; emit required root outputs \`storage_account_name\`, \`web_app_name\`, and \`app_service_plan_name\`.`,
    `- workload: Non-zonal Linux App Service Plan P0v4 (\`azurerm_service_plan\` with \`sku_name = "P0v4"\`, \`zone_balancing_enabled = false\`) + Linux Web App (\`azurerm_linux_web_app\` with \`public_network_access_enabled = false\`) + Storage Account \`Standard_LRS\` (\`azurerm_storage_account\` with \`public_network_access_enabled = false\`, \`shared_access_key_enabled = false\`) + Log Analytics Workspace (\`azurerm_log_analytics_workspace\`, standard ingestion) + User-Assigned Managed Identity (\`azurerm_user_assigned_identity\`) + Diagnostic Settings (\`azurerm_monitor_diagnostic_setting\`) + VNet (\`azurerm_virtual_network\`) + Private Endpoints (\`azurerm_private_endpoint\`) & Private DNS Zones (\`azurerm_private_dns_zone\`) for Storage Blob (\`privatelink.blob.core.windows.net\`) and App Service (\`privatelink.azurewebsites.net\`).`,
    `- diagnostic_category_rule: Map diagnostics by target type; App Service Plan is metrics-only (AllMetrics) and MUST NOT use AppService Console/HTTP/App/Audit log categories. Those App Service log categories apply only to the Web App target. Verify every enabled log category from target-specific Azure Monitor support before CodeGen; unsupported categories fail Step 5.`,
    `- Application auth is external to this infrastructure-only canary. Omit required_inputs/contract properties and root variables named apiClientId, apiAudience, allowedCallerApplicationIds, and requiredApplicationRoles from the Step 4 plan and Step 5 Terraform root. Never carry future app-registration inputs into deployable IaC.`,
    `- Strictly non-zonal everywhere (no zones lists, \`zone_balancing_enabled = false\`).`,
    `- If any specialist subagent lacks direct rubber-duck access, dispatch rubber-duck from the parent APEX orchestrator and record reviews via apex_review.`,
    ...(pluginSkillsRoot
      ? [
          `- Bundled plugin skills and references (including pricing-guidance.md, policy-source.md, canonical-defaults.md, and rubber-duck-review-contract.md) are installed under ${pluginSkillsRoot}; pass those exact paths to specialist subagents instead of probing .github/skills/.`,
        ]
      : []),
    `- Produce agent-output/${projectName}/_meta/00-session-state.json, agent-output/${projectName}/01-requirements.md, agent-output/${projectName}/02-architecture-assessment.md, agent-output/${projectName}/04-implementation-plan.md, infra/terraform/${projectName}/main.tf, and agent-output/${projectName}/05-iac-handoff.json.`,
    `- Terraform entrypoint invariant: infra/terraform/${projectName}/main.tf MUST exist as the root module entrypoint (module/resource/provider calls may be split into other .tf files, but a multi-file root without main.tf is invalid for this canary).`,
    `- Application auth is external to this infrastructure-only canary. Do NOT declare required root variables named apiClientId, apiAudience, allowedCallerApplicationIds, or requiredApplicationRoles; the generated module and tfvars MUST remain deployable without future app-registration/client inputs.`,
    `- After ANY Step 2 pricing fetch, cache replay, fallback capture, or additional query, rerun apex_cost(action="build_and_publish") and validate_estimate so the final 02-cost-estimate evidence and direct_api_calls_used exactly match the durable pricing ledger. Never publish an estimate and then mutate the ledger without republishing it.`,
    `- Record every completed native rubber-duck result with exactly apex_review(workspace, action="record", requestId=<exact requestId>, outputPath=<preflight output path>). Do not add public_read_paths, read paths, envelope, or other unsupported fields. If publication fails, retry only with the exact same supported shape and unchanged native result.`,
    `- Ensure agent-output/${projectName}/05-iac-handoff.json conforms strictly to tools/schemas/iac-handoff.schema.json (schema_version="iac-handoff-v1", project="${projectName}", iac_tool="Terraform", entrypoint={"path":"infra/terraform/${projectName}","kind":"terraform-root"}, tree_hash, validation_summary, governance_attestation, required_inputs; no extra top-level properties).`,
    `- Do NOT execute live Azure deployment writes (stop after Step 5 CodeGen and validation).`,
  ].join("\n");
}

export function assertCanaryTerraformConstraints(hclSource) {
  const sources = Array.isArray(hclSource) ? hclSource : [hclSource];
  const text = sources.map((s) => String(s?.content ?? s ?? "")).join("\n");
  const rootText = sources
    .filter((s) => !String(s?.path ?? "").startsWith(".terraform/modules/"))
    .map((s) => String(s?.content ?? s ?? ""))
    .join("\n");
  const zonalText = maskHclStringsForZonalChecks(stripHclComments(text));
  const errors = [];

  if (/backend\s+"azurerm"/i.test(rootText)) {
    errors.push('Remote Azure Storage backend ("azurerm") is forbidden; canary must use local Terraform state.');
  }
  if (!/backend\s+"local"/i.test(rootText)) {
    errors.push('Missing explicit local Terraform state configuration (`backend "local"`).');
  }
  if (
    /zone_balancing_enabled\s*=\s*true/i.test(zonalText) ||
    /zone_redundant\s*=\s*true/i.test(zonalText)
  ) {
    errors.push("Zonal deployment forbidden: found zone_balancing_enabled/zone_redundant = true");
  }
  if (/\bzones\s*=\s*\[\s*["']?[123]/i.test(zonalText)) {
    errors.push("Zonal deployment forbidden: found non-empty zones list");
  }
  if (!/azurerm_service_plan/i.test(text) || !/P0v4/i.test(text)) {
    errors.push("Missing Linux App Service Plan P0v4 (azurerm_service_plan with P0v4)");
  }
  if (!/azurerm_linux_web_app/i.test(text)) {
    errors.push("Missing Linux Web App (azurerm_linux_web_app)");
  }
  if (!/azurerm_storage_account/i.test(text)) {
    errors.push("Missing Storage Account (azurerm_storage_account)");
  }
  if (!/azurerm_log_analytics_workspace/i.test(text)) {
    errors.push("Missing Log Analytics Workspace (azurerm_log_analytics_workspace)");
  }
  if (!/azurerm_user_assigned_identity/i.test(text)) {
    errors.push("Missing User-Assigned Managed Identity (azurerm_user_assigned_identity)");
  }
  if (!/azurerm_private_endpoint/i.test(text)) {
    errors.push("Missing Private Endpoints (azurerm_private_endpoint)");
  }
  if (!/azurerm_private_dns_zone/i.test(text)) {
    errors.push("Missing Private DNS Zones (azurerm_private_dns_zone)");
  }
  for (const body of extractNamedTerraformBlocks(text, "module")) {
    if (!/Azure\/avm-res-network-virtualnetwork\/azurerm/i.test(body)) continue;
    if (/\bdelegation\s*=\s*\[/i.test(body)) {
      errors.push("AVM VNet subnet input must use plural delegations, not deprecated delegation");
    }
    if (!/\bdelegations\s*=\s*\[/i.test(body) || !/Microsoft\.Web\/serverFarms/i.test(body)) {
      errors.push("AVM VNet integration subnet must declare delegations for Microsoft.Web/serverFarms");
    }
  }
  const disabledMatches = text.match(/public_network_access_enabled\s*=\s*false/gi) || [];
  if (disabledMatches.length < 2) {
    errors.push(
      `Expected public_network_access_enabled = false on both Storage Account and App Service (found ${disabledMatches.length})`,
    );
  }

  return { ok: errors.length === 0, errors };
}

export function assertTerraformPlanNonDestructive(planJson) {
  const changes = Array.isArray(planJson?.resource_changes) ? planJson.resource_changes : [];
  const destructive = changes.filter((rc) => {
    const actions = rc?.change?.actions || [];
    return actions.includes("delete");
  });
  return {
    ok: destructive.length === 0,
    totalChanges: changes.length,
    destructiveCount: destructive.length,
    destructiveAddresses: destructive.map((rc) => rc.address || "unknown"),
  };
}

function stripHclComments(text) {
  let out = "";
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "#" || (ch === "/" && next === "/")) {
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

function maskHclStringsForZonalChecks(text) {
  let out = "";
  let inString = false;
  let escape = false;
  for (const ch of text) {
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      out += /[1-9]/.test(ch) ? ch : " ";
    } else if (ch === '"') {
      inString = true;
      out += " ";
    } else {
      out += ch;
    }
  }
  return out;
}

function extractNamedBlocks(text, blockName) {
  const blocks = [];
  const re = new RegExp(`\\b${blockName}\\s*(?:=\\s*)?\\{`, "g");
  let match;
  while ((match = re.exec(text)) !== null) {
    let depth = 1;
    let i = match.index + match[0].length;
    let inString = false;
    let escape = false;
    const start = i;
    while (i < text.length && depth > 0) {
      const ch = text[i];
      if (inString) {
        if (escape) escape = false;
        else if (ch === "\\") escape = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
      }
      i += 1;
    }
    if (depth === 0) {
      blocks.push(text.slice(start, i - 1));
    }
  }
  return blocks;
}

function extractNamedTerraformBlocks(text, blockType) {
  const blocks = [];
  const re = new RegExp(`\\b${blockType}\\s+"[^"]+"\\s*\\{`, "g");
  let match;
  while ((match = re.exec(text)) !== null) {
    let depth = 1;
    let i = match.index + match[0].length;
    let inString = false;
    let escape = false;
    const start = i;
    while (i < text.length && depth > 0) {
      const ch = text[i];
      if (inString) {
        if (escape) escape = false;
        else if (ch === "\\") escape = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
      }
      i += 1;
    }
    if (depth === 0) blocks.push(text.slice(start, i - 1));
  }
  return blocks;
}

function collectAllTfPolicyFiles(dir, baseDir = dir, { includeActiveModules = false } = {}) {
  if (!fs.existsSync(dir)) return [];
  const files = [];
  const seen = new Set();
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === ".terraform") continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && (entry.name.endsWith(".tf") || entry.name.endsWith(".tf.json"))) {
        const rel = path.relative(baseDir, full).replaceAll("\\", "/");
        if (seen.has(rel)) continue;
        seen.add(rel);
        files.push({
          path: rel,
          abs: full,
          isJson: entry.name.endsWith(".tf.json"),
          content: fs.readFileSync(full, "utf8"),
        });
      }
    }
  };
  walk(dir);

  if (includeActiveModules) {
    const modulesManifest = path.join(dir, ".terraform", "modules", "modules.json");
    if (fs.existsSync(modulesManifest)) {
      const manifest = JSON.parse(fs.readFileSync(modulesManifest, "utf8"));
      const modules = Array.isArray(manifest?.Modules) ? manifest.Modules : [];
      for (const mod of modules) {
        if (typeof mod?.Dir !== "string" || mod.Dir.trim() === "") continue;
        const modDir = path.resolve(dir, mod.Dir);
        if (!fs.existsSync(modDir)) continue;
        for (const entry of fs.readdirSync(modDir, { withFileTypes: true })) {
          if (!entry.isFile() || (!entry.name.endsWith(".tf") && !entry.name.endsWith(".tf.json"))) continue;
          const full = path.join(modDir, entry.name);
          const rel = path.relative(baseDir, full).replaceAll("\\", "/");
          if (seen.has(rel)) continue;
          seen.add(rel);
          files.push({
            path: rel,
            abs: full,
            isJson: entry.name.endsWith(".tf.json"),
            content: fs.readFileSync(full, "utf8"),
          });
        }
      }
    }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function isAllowedProviderName(name) {
  const norm = String(name ?? "").trim().toLowerCase();
  if (!norm) return false;
  const base = norm.includes(".") ? norm.split(".")[0] : norm;
  return ALLOWED_TF_PROVIDERS.has(base) || ALLOWED_TF_PROVIDER_SOURCES.has(norm);
}

/**
 * Pre-init / post-init fail-closed Terraform static policy gate.
 * Runs before terraform init on root files and again with includeActiveModules=true
 * right after terraform init before validate/plan.
 */
export function assertTerraformStaticPolicyGate(tfDir, { includeActiveModules = false } = {}) {
  const files = collectAllTfPolicyFiles(tfDir, tfDir, { includeActiveModules });
  const errors = [];
  if (files.length === 0) {
    return { ok: false, errors: [`No .tf or .tf.json files found under ${tfDir}`] };
  }

  for (const file of files) {
    const isActiveModule = file.path.startsWith(".terraform/modules/");
    if (file.isJson) {
      let parsed;
      try {
        parsed = JSON.parse(file.content);
      } catch (err) {
        errors.push(`${file.path}: invalid JSON (${err.message})`);
        continue;
      }
      const visitJson = (node, trail = "") => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) {
          node.forEach((item, idx) => visitJson(item, `${trail}[${idx}]`));
          return;
        }
        for (const [k, v] of Object.entries(node)) {
          if (k === "provisioner") {
            errors.push(`${file.path}: forbidden provisioner block at ${trail || "root"}`);
          }
          if (k === "provider" && v && typeof v === "object") {
            const providers = Array.isArray(v) ? v : [v];
            for (const p of providers) {
              if (p && typeof p === "object") {
                for (const pName of Object.keys(p)) {
                  if (!isAllowedProviderName(pName)) {
                    errors.push(`${file.path}: unapproved provider "${pName}"`);
                  }
                }
              }
            }
          }
          if (k === "required_providers" && v && typeof v === "object") {
            const reqs = Array.isArray(v) ? v : [v];
            for (const req of reqs) {
              if (!req || typeof req !== "object") continue;
              for (const [pName, cfg] of Object.entries(req)) {
                if (!isAllowedProviderName(pName)) {
                  errors.push(`${file.path}: unapproved required_provider "${pName}"`);
                }
                if (cfg && typeof cfg === "object" && cfg.source && !isAllowedProviderName(cfg.source)) {
                  errors.push(`${file.path}: unapproved provider source "${cfg.source}"`);
                }
              }
            }
          }
          if (!isActiveModule && k === "resource" && v && typeof v === "object") {
            const resBlocks = Array.isArray(v) ? v : [v];
            for (const rb of resBlocks) {
              if (!rb || typeof rb !== "object") continue;
              for (const rType of Object.keys(rb)) {
                const lower = rType.toLowerCase();
                if (lower === "azurerm_resource_group") {
                  errors.push(`${file.path}: forbidden resource "azurerm_resource_group" (use data.azurerm_resource_group)`);
                } else if (lower === "null_resource" || lower === "terraform_data") {
                  errors.push(`${file.path}: forbidden resource "${rType}"`);
                } else {
                  const prefix = lower.split("_")[0];
                  if (!ALLOWED_TF_PROVIDERS.has(prefix)) {
                    errors.push(`${file.path}: resource "${rType}" uses unapproved provider "${prefix}"`);
                  }
                }
              }
            }
          }
          if (!isActiveModule && k === "data" && v && typeof v === "object") {
            const dataBlocks = Array.isArray(v) ? v : [v];
            for (const db of dataBlocks) {
              if (!db || typeof db !== "object") continue;
              for (const dType of Object.keys(db)) {
                if (!ALLOWED_TF_DATA_SOURCES.has(dType.toLowerCase())) {
                  errors.push(`${file.path}: unapproved data source "${dType}"`);
                }
              }
            }
          }
          visitJson(v, trail ? `${trail}.${k}` : k);
        }
      };
      visitJson(parsed);
      continue;
    }

    const stripped = stripHclComments(file.content);

    // Reject provisioner blocks
    if (/\bprovisioner\s+"[^"]+"/i.test(stripped)) {
      errors.push(`${file.path}: forbidden provisioner block detected`);
    }

    // Check provider "..." blocks
    for (const m of stripped.matchAll(/\bprovider\s+"([^"]+)"\s*\{/g)) {
      if (!isAllowedProviderName(m[1])) {
        errors.push(`${file.path}: unapproved provider "${m[1]}"`);
      }
    }

    // Check required_providers { name = { source = "..." } } with balanced-brace extraction
    for (const body of extractNamedBlocks(stripped, "required_providers")) {
      for (const m of body.matchAll(/\b([A-Za-z0-9_-]+)\s*=\s*\{/g)) {
        if (!isAllowedProviderName(m[1])) {
          errors.push(`${file.path}: unapproved required_provider "${m[1]}"`);
        }
      }
      for (const m of body.matchAll(/\bsource\s*=\s*"([^"]+)"/g)) {
        if (!isAllowedProviderName(m[1])) {
          errors.push(`${file.path}: unapproved provider source "${m[1]}"`);
        }
      }
    }

    // Check resource "<type>" "<name>"
    if (!isActiveModule) {
      for (const m of stripped.matchAll(/\bresource\s+"([^"]+)"\s+"[^"]+"\s*\{/g)) {
        const rType = m[1].toLowerCase();
        if (rType === "azurerm_resource_group") {
          errors.push(`${file.path}: forbidden resource "azurerm_resource_group" (harness owns the RG; use data "azurerm_resource_group")`);
        } else if (rType === "null_resource" || rType === "terraform_data") {
          errors.push(`${file.path}: forbidden resource "${m[1]}"`);
        } else {
          const prefix = rType.split("_")[0];
          if (!ALLOWED_TF_PROVIDERS.has(prefix)) {
            errors.push(`${file.path}: resource "${m[1]}" uses unapproved provider "${prefix}"`);
          }
        }
      }

      // Check data "<type>" "<name>"
      for (const m of stripped.matchAll(/\bdata\s+"([^"]+)"\s+"[^"]+"\s*\{/g)) {
        const dType = m[1].toLowerCase();
        if (!ALLOWED_TF_DATA_SOURCES.has(dType)) {
          errors.push(`${file.path}: unapproved data source "${m[1]}" (allowed: ${[...ALLOWED_TF_DATA_SOURCES].join(", ")})`);
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Recursive fail-closed effective-scope gate over `terraform show -json <tfplan>`.
 * Validates provider configs/aliases, nested module_calls (provisioners/data/RG),
 * resource_changes scope containment within expectedRg/expectedSubscription,
 * and required control-plane outputs.
 */
export function assertTerraformPlanSandboxScope(
  planJson,
  {
    expectedRg,
    expectedSubscription = APPROVED_SANDBOX_SUBSCRIPTION_ID,
    expectedTenant = APPROVED_SANDBOX_TENANT_ID,
    requiredOutputs = REQUIRED_TF_OUTPUTS,
    tfSources = [],
  } = {},
) {
  const errors = [];
  if (!planJson || typeof planJson !== "object") {
    return { ok: false, errors: ["Missing or invalid Terraform plan JSON"] };
  }
  if (!expectedRg) {
    return { ok: false, errors: ["expectedRg is required for Terraform plan sandbox scope verification"] };
  }

  const expectedSubLower = String(expectedSubscription).toLowerCase();
  const expectedTenantLower = String(expectedTenant).toLowerCase();
  const expectedRgLower = String(expectedRg).toLowerCase();
  const rgScopePrefix = `/subscriptions/${expectedSubLower}/resourcegroups/${expectedRgLower}`;
  const trustedAvmModuleRoots = new Set();
  for (const [callName, call] of Object.entries(planJson?.configuration?.root_module?.module_calls || {})) {
    const source = String(call?.source ?? "").toLowerCase();
    if (source.startsWith("azure/") || source.startsWith("registry.terraform.io/azure/")) {
      trustedAvmModuleRoots.add(`module.${callName}`);
    }
  }
  const isTrustedAvmModuleAddress = (address) => {
    const match = /^module\.([A-Za-z0-9_-]+)/.exec(String(address ?? ""));
    return Boolean(match && trustedAvmModuleRoots.has(`module.${match[1]}`));
  };

  const resolvePlanExprString = (expr) => {
    if (!expr || typeof expr !== "object") return { present: false, value: null, provable: true };
    if (expr.constant_value !== undefined) {
      return { present: true, value: String(expr.constant_value), provable: true };
    }
    const refs = Array.isArray(expr.references) ? expr.references : [];
    if (refs.length === 1 && /^var\.[A-Za-z0-9_-]+$/.test(refs[0])) {
      const varName = refs[0].slice(4);
      const varEntry = planJson?.variables?.[varName];
      if (varEntry && typeof varEntry.value === "string") {
        return { present: true, value: varEntry.value, provable: true };
      }
    }
    return { present: true, value: null, provable: false };
  };

  // 1. Verify all provider configs & aliases
  const providerConfig = planJson?.configuration?.provider_config || {};
  for (const [aliasKey, cfg] of Object.entries(providerConfig)) {
    const fullName = cfg?.full_name || cfg?.name || aliasKey;
    const isModuleTerraformBuiltin =
      aliasKey.startsWith("module.") && String(fullName).toLowerCase() === "terraform.io/builtin/terraform";
    if (isModuleTerraformBuiltin) continue;
    if (!isAllowedProviderName(fullName) && !isAllowedProviderName(cfg?.name)) {
      errors.push(`Unapproved provider in plan configuration: "${aliasKey}" (${fullName})`);
      continue;
    }
    const exprs = cfg?.expressions || {};
    const subExpr = resolvePlanExprString(exprs.subscription_id);
    if (subExpr.present) {
      if (!subExpr.provable) {
        errors.push(`Provider "${aliasKey}" has unprovable subscription_id expression`);
      } else if (subExpr.value.toLowerCase() !== expectedSubLower) {
        errors.push(
          `Provider "${aliasKey}" targets subscription_id "${subExpr.value}" (expected ${expectedSubscription})`,
        );
      }
    }
    const tenantExpr = resolvePlanExprString(exprs.tenant_id);
    if (tenantExpr.present) {
      if (!tenantExpr.provable) {
        errors.push(`Provider "${aliasKey}" has unprovable tenant_id expression`);
      } else if (tenantExpr.value.toLowerCase() !== expectedTenantLower) {
        errors.push(
          `Provider "${aliasKey}" targets tenant_id "${tenantExpr.value}" (expected ${expectedTenant})`,
        );
      }
    }
  }

  // 2. Recursively inspect configuration.root_module and all nested module_calls
  const fieldRefsByAddress = new Map();
  const moduleCallInputs = new Map();
  const moduleOutputRefs = new Map();
  const inspectConfigModule = (mod, prefix = "root") => {
    if (!mod || typeof mod !== "object") return;
    for (const [outputName, output] of Object.entries(mod.outputs || {})) {
      const refs = output?.expression?.references;
      if (!Array.isArray(refs) || refs.length === 0 || prefix === "root") continue;
      moduleOutputRefs.set(
        `${prefix}.${outputName}`,
        refs.map((ref) => `${prefix}.${ref}`),
      );
    }
    for (const res of Array.isArray(mod.resources) ? mod.resources : []) {
      const addr = prefix === "root" ? res.address : `${prefix}.${res.address}`;
      const rType = String(res.type ?? "").toLowerCase();
      if (Array.isArray(res.provisioners) && res.provisioners.length > 0) {
        errors.push(`Forbidden provisioner block in ${addr}`);
      }
      if (res.mode === "data") {
        if (prefix === "root" && !ALLOWED_TF_DATA_SOURCES.has(rType)) {
          errors.push(`Unapproved data source in plan configuration: ${addr} (${res.type})`);
        }
      } else if (res.mode === "managed") {
        if (rType === "azurerm_resource_group") {
          errors.push(`Forbidden managed resource azurerm_resource_group in ${addr}`);
        } else if ((rType === "null_resource" || rType === "terraform_data") && prefix === "root") {
          errors.push(`Forbidden resource type ${res.type} in ${addr}`);
        }
        const exprs = res.expressions || {};
        const forEachRefs = Array.isArray(res.for_each_expression?.references) ? res.for_each_expression.references : [];
        const fieldRefs = {};
        for (const fk of [
          "target_resource_id",
          "parent_id",
          "scope",
          "resource_group_id",
          "subnet_id",
          "virtual_network_id",
          "network_security_group_id",
        ]) {
          const refs = exprs?.[fk]?.references;
          if (Array.isArray(refs) && refs.length > 0) {
            fieldRefs[fk] = { prefix, refs, forEachRefs };
          }
        }
        if (Object.keys(fieldRefs).length > 0) {
          fieldRefsByAddress.set(addr, fieldRefs);
        }
      }
    }
    const calls = mod.module_calls || {};
    for (const [callName, callObj] of Object.entries(calls)) {
      const childPrefix = prefix === "root" ? `module.${callName}` : `${prefix}.module.${callName}`;
      moduleCallInputs.set(childPrefix, {
        expressions: callObj?.expressions || {},
        forEachRefs: Array.isArray(callObj?.for_each_expression?.references)
          ? callObj.for_each_expression.references
          : [],
      });
      if (callObj?.module) {
        inspectConfigModule(callObj.module, childPrefix);
      }
    }
  };
  inspectConfigModule(planJson?.configuration?.root_module, "root");

  // Extract local.<name> resource references from HCL sources when provided
  const localResourceRefs = new Map();
  const combinedHcl = Array.isArray(tfSources)
    ? tfSources.map((s) => stripHclComments(String(s?.content ?? s))).join("\n")
    : "";
  for (const localsBody of extractNamedBlocks(combinedHcl, "locals")) {
    for (const m of localsBody.matchAll(/\b([A-Za-z0-9_-]+)\s*=\s*\{/g)) {
      const localName = m[1];
      const subBlocks = extractNamedBlocks(localsBody, localName);
      for (const sb of subBlocks) {
        if (/\/subscriptions\//i.test(sb)) continue; // refuse raw cross-subscription ARM IDs
        const found = [...sb.matchAll(/\b((?:data\.)?azurerm_[a-z0-9_]+\.[a-z0-9_-]+)\b/gi)].map((x) => x[1]);
        if (found.length > 0) {
          localResourceRefs.set(`local.${localName}`, found);
        }
      }
    }
  }

  // 3. Enforce scope on every resource_change (two-pass: direct RG scope first, then verified intra-plan refs)
  const changes = Array.isArray(planJson?.resource_changes) ? planJson.resource_changes : [];
  const isInExpectedRgId = (val) => {
    const s = String(val ?? "").toLowerCase();
    return s === rgScopePrefix || s.startsWith(`${rgScopePrefix}/`);
  };
  const normalizeTfAddress = (address) => String(address ?? "").replace(/\[[^\]]+\]/g, "");

  // Pass A: collect directly verified in-scope resource addresses (both instance and base addresses)
  const verifiedScopedAddresses = new Set();
  for (const rc of changes) {
    const addr = rc?.address || "";
    const baseAddr = normalizeTfAddress(addr);
    const after = rc?.change?.after || {};
    if (
      (typeof after.resource_group_name === "string" && after.resource_group_name.toLowerCase() === expectedRgLower) ||
      (typeof after.resource_group_id === "string" && isInExpectedRgId(after.resource_group_id)) ||
      (typeof after.parent_id === "string" && isInExpectedRgId(after.parent_id)) ||
      (typeof after.scope === "string" && isInExpectedRgId(after.scope))
    ) {
      verifiedScopedAddresses.add(addr);
      verifiedScopedAddresses.add(baseAddr);
    }
  }

  const isFieldProvenInScope = (addr, fieldName) => {
    const baseConfigAddr = normalizeTfAddress(addr);
    const entry = fieldRefsByAddress.get(addr)?.[fieldName] ?? fieldRefsByAddress.get(baseConfigAddr)?.[fieldName];
    if (!entry || !Array.isArray(entry.refs) || entry.refs.length === 0) return false;
    // Normalize attribute refs like "azurerm_storage_account.this.id" -> base resource address,
    // expanding each.value* through verified local.<name> resource maps when present.
    let refsToExpand = entry.refs;
    let effectiveForEachRefs = entry.forEachRefs || [];
    const forwardedInputRefs = [];
    for (const ref of refsToExpand) {
      const variableMatch = /^var\.([A-Za-z0-9_-]+)(?:\.|$)/.exec(ref);
      const moduleCall = moduleCallInputs.get(entry.prefix);
      if (!variableMatch || !moduleCall) continue;
      const inputRefs = moduleCall.expressions?.[variableMatch[1]]?.references;
      if (!Array.isArray(inputRefs) || inputRefs.length === 0) continue;
      effectiveForEachRefs = moduleCall.forEachRefs;
      forwardedInputRefs.push(...inputRefs);
    }
    if (forwardedInputRefs.length > 0) refsToExpand = forwardedInputRefs;

    const expandedRawRefs = [];
    const rootResolvedRefs = new Set();
    if (forwardedInputRefs.length > 0) {
      for (const inputRef of forwardedInputRefs) rootResolvedRefs.add(inputRef);
    }
    for (const ref of refsToExpand) {
      if (/^module\.[A-Za-z0-9_-]+(?:\.module\.[A-Za-z0-9_-]+)*$/.test(ref)) continue;
      const moduleOutputRef = moduleOutputRefs.get(ref);
      if (moduleOutputRef) {
        expandedRawRefs.push(...moduleOutputRef);
        for (const resolvedRef of moduleOutputRef) rootResolvedRefs.add(resolvedRef);
        continue;
      }
      if (/^each\.(?:value|key)(?:\.|$)/.test(ref)) {
        const localForEach = effectiveForEachRefs.find((r) => localResourceRefs.has(r));
        if (localForEach) {
          for (const localRef of localResourceRefs.get(localForEach)) {
            expandedRawRefs.push(localRef);
            rootResolvedRefs.add(localRef);
          }
          continue;
        }
        const moduleCall = moduleCallInputs.get(entry.prefix);
        let forwarded = false;
        for (const forEachRef of effectiveForEachRefs) {
          const variableMatch = /^var\.([A-Za-z0-9_-]+)$/.exec(forEachRef);
          const inputRefs = variableMatch
            ? moduleCall?.expressions?.[variableMatch[1]]?.references
            : null;
          if (!Array.isArray(inputRefs) || inputRefs.length === 0) continue;
          for (const inputRef of inputRefs) {
            expandedRawRefs.push(inputRef);
            rootResolvedRefs.add(inputRef);
          }
          forwarded = true;
        }
        if (!forwarded) return false;
      } else {
        expandedRawRefs.push(ref);
      }
    }
    const baseRefs = new Set();
    for (const ref of expandedRawRefs) {
      const m =
        /^(module\.[A-Za-z0-9_-]+(?:\.module\.[A-Za-z0-9_-]+)*\.[a-z0-9_]+\.[a-z0-9_-]+|(?:data\.)?[a-z0-9_]+\.[a-z0-9_-]+)(?:\.|$)/i.exec(
          ref,
        );
      if (!m) return false;
      baseRefs.add(m[1]);
    }
    if (baseRefs.size === 0) return false;
    for (const baseRef of baseRefs) {
      const fullRef =
        entry.prefix === "root" || [...rootResolvedRefs].some((ref) => ref.startsWith(baseRef))
          ? baseRef
          : `${entry.prefix}.${baseRef}`;
      if (/^data\.azurerm_resource_group\./i.test(baseRef)) continue;
      if (!verifiedScopedAddresses.has(fullRef) && !verifiedScopedAddresses.has(baseRef)) {
        return false;
      }
    }
    return true;
  };

  for (const rc of changes) {
    const addr = rc?.address || "unknown";
    const rType = String(rc?.type ?? "").toLowerCase();
    const providerName = rc?.provider_name || "";
    const actions = rc?.change?.actions || [];
    const isNoOp = actions.length === 1 && actions[0] === "no-op";
    const isModuleInternal = addr.startsWith("module.");
    const isTrustedAvmInternal = isTrustedAvmModuleAddress(addr);
    const isModuleAzapiOrTerraform =
      isModuleInternal &&
      isTrustedAvmInternal &&
      (rType.startsWith("azapi_") ||
        rType === "terraform_data" ||
        String(providerName).toLowerCase() === "terraform.io/builtin/terraform");

    if (
      providerName &&
      !isAllowedProviderName(providerName) &&
      !(
        isModuleAzapiOrTerraform &&
        String(providerName).toLowerCase() === "terraform.io/builtin/terraform"
      )
    ) {
      errors.push(`Resource ${addr} uses unapproved provider "${providerName}"`);
      continue;
    }

    if (rc?.mode === "data") {
      if (!ALLOWED_TF_DATA_SOURCES.has(rType) && !isModuleAzapiOrTerraform) {
        errors.push(`Unapproved data source in resource_changes: ${addr} (${rc?.type})`);
      }
      continue;
    }

    if (isNoOp) continue;

    if (rType === "azurerm_resource_group") {
      errors.push(`Forbidden managed azurerm_resource_group in resource_changes: ${addr}`);
      continue;
    }
    if (rType === "null_resource" || (rType === "terraform_data" && !isModuleInternal)) {
      errors.push(`Forbidden resource type ${rc?.type} in resource_changes: ${addr}`);
      continue;
    }
    if (/^azurerm_(subscription|management_group|policy|role_definition)/i.test(rType)) {
      errors.push(`Out-of-RG subscription/tenant-scoped resource forbidden: ${addr} (${rc?.type})`);
      continue;
    }

    // Local non-cloud providers (random, time) have no Azure RG scope
    if (/^(random|time)_/.test(rType)) continue;

    const after = rc?.change?.after || {};
    const afterUnknown = rc?.change?.after_unknown || {};
    let scopeVerified = false;

    if (typeof after.resource_group_name === "string" && after.resource_group_name.trim() !== "") {
      if (after.resource_group_name.toLowerCase() !== expectedRgLower) {
        errors.push(
          `Resource ${addr} targets resource_group_name="${after.resource_group_name}" (expected "${expectedRg}")`,
        );
      } else {
        scopeVerified = true;
      }
    } else if (afterUnknown.resource_group_name === true) {
      errors.push(`Resource ${addr} has unknown/unprovable resource_group_name`);
    }

    if (typeof after.parent_id === "string" && after.parent_id.trim() !== "") {
      if (!isInExpectedRgId(after.parent_id)) {
        errors.push(`Resource ${addr} targets out-of-scope parent_id="${after.parent_id}"`);
      } else {
        scopeVerified = true;
      }
    } else if (afterUnknown.parent_id === true) {
      if (!isFieldProvenInScope(addr, "parent_id")) {
        if (!isModuleAzapiOrTerraform) {
          errors.push(`Resource ${addr} has unknown/unprovable parent_id`);
        }
      } else {
        scopeVerified = true;
      }
    }

    if (typeof after.scope === "string" && after.scope.trim() !== "") {
      if (!isInExpectedRgId(after.scope)) {
        errors.push(`Resource ${addr} targets out-of-scope scope="${after.scope}"`);
      } else {
        scopeVerified = true;
      }
    } else if (afterUnknown.scope === true) {
      if (!isFieldProvenInScope(addr, "scope")) {
        errors.push(`Resource ${addr} has unknown/unprovable scope`);
      } else {
        scopeVerified = true;
      }
    }

    for (const idField of [
      "target_resource_id",
      "resource_group_id",
      "subnet_id",
      "virtual_network_id",
      "network_security_group_id",
      "private_dns_zone_id",
    ]) {
      if (typeof after[idField] === "string" && after[idField].trim() !== "") {
        if (!isInExpectedRgId(after[idField])) {
          errors.push(`Resource ${addr} targets out-of-scope ${idField}="${after[idField]}"`);
        } else {
          scopeVerified = true;
        }
      } else if (afterUnknown[idField] === true && isFieldProvenInScope(addr, idField)) {
        scopeVerified = true;
      }
    }
    if (Array.isArray(after.private_dns_zone_ids)) {
      for (const zoneId of after.private_dns_zone_ids) {
        if (typeof zoneId === "string" && zoneId.trim() !== "") {
          if (!isInExpectedRgId(zoneId)) {
            errors.push(`Resource ${addr} targets out-of-scope private_dns_zone_ids entry "${zoneId}"`);
          } else {
            scopeVerified = true;
          }
        }
      }
    }

    for (const idField of ["resource_id", "id"]) {
      const candidate = after[idField];
      if (
        typeof candidate === "string" &&
        candidate.toLowerCase().includes("/subscriptions/") &&
        !isInExpectedRgId(candidate)
      ) {
        errors.push(`Resource ${addr} targets out-of-scope ${idField}="${candidate}"`);
      }
    }
    if (!scopeVerified && !isModuleAzapiOrTerraform) {
      errors.push(`Resource ${addr} (${rc?.type}) lacks a provable sandbox RG scope within "${expectedRg}"`);
    }
  }

  // 4. Verify required root outputs exist in the plan before apply
  const plannedOutputs = {
    ...(planJson?.configuration?.root_module?.outputs || {}),
    ...(planJson?.planned_values?.outputs || {}),
  };
  for (const outName of requiredOutputs) {
    if (!(outName in plannedOutputs)) {
      errors.push(`Missing required root output "${outName}" in Terraform plan`);
    }
  }

  return { ok: errors.length === 0, errors };
}

export function generateCanaryTerraformFiles(tfDir, { region, suffix, rgName, statePath }) {
  fs.mkdirSync(tfDir, { recursive: true });
  const normalizedStatePath = statePath.replaceAll("\\", "/");
  const mainTf = `terraform {
  required_version = ">= 1.9.0"
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.14"
    }
  }
  backend "local" {
    path = "${normalizedStatePath}"
  }
}

provider "azurerm" {
  subscription_id     = "${APPROVED_SANDBOX_SUBSCRIPTION_ID}"
  tenant_id           = "${APPROVED_SANDBOX_TENANT_ID}"
  storage_use_azuread = true
  features {}
}

locals {
  location = "${region}"
  suffix   = "${suffix}"
  rg_name  = "${rgName}"
}

data "azurerm_resource_group" "canary" {
  name = local.rg_name
}

resource "azurerm_user_assigned_identity" "canary" {
  name                = "id-apex-tf-\${local.suffix}"
  location            = local.location
  resource_group_name = data.azurerm_resource_group.canary.name
}

resource "azurerm_log_analytics_workspace" "canary" {
  name                = "log-apex-tf-\${local.suffix}"
  location            = local.location
  resource_group_name = data.azurerm_resource_group.canary.name
  sku                 = "PerGB2018"
  retention_in_days   = 30
}

resource "azurerm_virtual_network" "canary" {
  name                = "vnet-apex-tf-\${local.suffix}"
  location            = local.location
  resource_group_name = data.azurerm_resource_group.canary.name
  address_space       = ["10.43.0.0/16"]
}

resource "azurerm_subnet" "app_integration" {
  name                 = "snet-app-integration"
  resource_group_name  = data.azurerm_resource_group.canary.name
  virtual_network_name = azurerm_virtual_network.canary.name
  address_prefixes     = ["10.43.1.0/24"]

  delegation {
    name = "Microsoft.Web.serverFarms"
    service_delegation {
      name    = "Microsoft.Web/serverFarms"
      actions = ["Microsoft.Network/virtualNetworks/subnets/action"]
    }
  }
}

resource "azurerm_subnet" "private_endpoints" {
  name                              = "snet-private-endpoints"
  resource_group_name               = data.azurerm_resource_group.canary.name
  virtual_network_name              = azurerm_virtual_network.canary.name
  address_prefixes                  = ["10.43.2.0/24"]
  private_endpoint_network_policies = "Disabled"
}

resource "azurerm_storage_account" "canary" {
  name                            = substr(lower("stapextf\${local.suffix}"), 0, 24)
  resource_group_name             = data.azurerm_resource_group.canary.name
  location                        = local.location
  account_tier                    = "Standard"
  account_replication_type        = "LRS"
  min_tls_version                 = "TLS1_2"
  https_traffic_only_enabled      = true
  allow_nested_items_to_be_public = false
  shared_access_key_enabled       = false
  public_network_access_enabled   = false
}

resource "azurerm_service_plan" "canary" {
  name                   = "asp-apex-tf-\${local.suffix}"
  location               = local.location
  resource_group_name    = data.azurerm_resource_group.canary.name
  os_type                = "Linux"
  sku_name               = "P0v4"
  zone_balancing_enabled = false
}

resource "azurerm_linux_web_app" "canary" {
  name                          = "app-apex-tf-\${local.suffix}"
  location                      = local.location
  resource_group_name           = data.azurerm_resource_group.canary.name
  service_plan_id               = azurerm_service_plan.canary.id
  https_only                    = true
  public_network_access_enabled = false
  virtual_network_subnet_id     = azurerm_subnet.app_integration.id

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.canary.id]
  }

  site_config {
    always_on              = true
    ftps_state             = "Disabled"
    minimum_tls_version    = "1.2"
    vnet_route_all_enabled = true
    application_stack {
      node_version = "22-lts"
    }
  }
}

resource "azurerm_private_dns_zone" "blob" {
  name                = "privatelink.blob.core.windows.net"
  resource_group_name = data.azurerm_resource_group.canary.name
}

resource "azurerm_private_dns_zone" "sites" {
  name                = "privatelink.azurewebsites.net"
  resource_group_name = data.azurerm_resource_group.canary.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "blob" {
  name                  = "link-blob-\${local.suffix}"
  resource_group_name   = data.azurerm_resource_group.canary.name
  private_dns_zone_name = azurerm_private_dns_zone.blob.name
  virtual_network_id    = azurerm_virtual_network.canary.id
}

resource "azurerm_private_dns_zone_virtual_network_link" "sites" {
  name                  = "link-sites-\${local.suffix}"
  resource_group_name   = data.azurerm_resource_group.canary.name
  private_dns_zone_name = azurerm_private_dns_zone.sites.name
  virtual_network_id    = azurerm_virtual_network.canary.id
}

resource "azurerm_private_endpoint" "storage" {
  name                = "pe-st-\${local.suffix}"
  location            = local.location
  resource_group_name = data.azurerm_resource_group.canary.name
  subnet_id           = azurerm_subnet.private_endpoints.id

  private_service_connection {
    name                           = "plsc-st-\${local.suffix}"
    private_connection_resource_id = azurerm_storage_account.canary.id
    subresource_names              = ["blob"]
    is_manual_connection           = false
  }

  private_dns_zone_group {
    name                 = "default"
    private_dns_zone_ids = [azurerm_private_dns_zone.blob.id]
  }
}

resource "azurerm_private_endpoint" "webapp" {
  name                = "pe-app-\${local.suffix}"
  location            = local.location
  resource_group_name = data.azurerm_resource_group.canary.name
  subnet_id           = azurerm_subnet.private_endpoints.id

  private_service_connection {
    name                           = "plsc-app-\${local.suffix}"
    private_connection_resource_id = azurerm_linux_web_app.canary.id
    subresource_names              = ["sites"]
    is_manual_connection           = false
  }

  private_dns_zone_group {
    name                 = "default"
    private_dns_zone_ids = [azurerm_private_dns_zone.sites.id]
  }
}

resource "azurerm_monitor_diagnostic_setting" "webapp" {
  name                       = "diag-app-\${local.suffix}"
  target_resource_id         = azurerm_linux_web_app.canary.id
  log_analytics_workspace_id = azurerm_log_analytics_workspace.canary.id

  enabled_log {
    category = "AppServiceHTTPLogs"
  }
  enabled_log {
    category = "AppServiceConsoleLogs"
  }
  enabled_metric {
    category = "AllMetrics"
  }
}

output "storage_account_name" {
  value = azurerm_storage_account.canary.name
}

output "web_app_name" {
  value = azurerm_linux_web_app.canary.name
}

output "app_service_plan_name" {
  value = azurerm_service_plan.canary.name
}
`;

  const mainPath = path.join(tfDir, "main.tf");
  fs.writeFileSync(mainPath, mainTf, "utf8");
  return { mainPath, mainTf };
}

function listFilesRelative(dir, rootDir = dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".terraform") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRelative(full, rootDir));
    } else {
      results.push(path.relative(rootDir, full).replaceAll("\\", "/"));
    }
  }
  return results.sort();
}

function readTopLevelTfFiles(dir, baseDir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".tf")) {
      const full = path.join(dir, entry.name);
      results.push({
        path: path.relative(baseDir, full).replaceAll("\\", "/"),
        content: fs.readFileSync(full, "utf8"),
      });
    }
  }
  return results;
}

export function assertLocalBackendOnly(tfDir) {
  const rootSources = readTopLevelTfFiles(tfDir, tfDir);
  const text = rootSources.map((s) => s.content).join("\n");
  if (/backend\s+"azurerm"/i.test(text)) {
    throw new Error('Remote Azure Storage backend ("azurerm") is forbidden; canary must use local Terraform state.');
  }
  if (!/backend\s+"local"/i.test(text)) {
    throw new Error('Missing explicit local Terraform state configuration (`backend "local"`).');
  }
}

export function collectActiveTerraformModuleSources(tfDir) {
  if (!fs.existsSync(tfDir)) return [];
  const modulesManifest = path.join(tfDir, ".terraform", "modules", "modules.json");
  const activeDirs = new Set([path.resolve(tfDir)]);

  if (fs.existsSync(modulesManifest)) {
    const manifest = JSON.parse(fs.readFileSync(modulesManifest, "utf8"));
    const modules = Array.isArray(manifest?.Modules) ? manifest.Modules : [];
    for (const mod of modules) {
      if (typeof mod?.Dir === "string" && mod.Dir.trim() !== "") {
        activeDirs.add(path.resolve(tfDir, mod.Dir));
      }
    }
  }

  const sources = [];
  const seenFiles = new Set();
  for (const dir of activeDirs) {
    for (const src of readTopLevelTfFiles(dir, tfDir)) {
      if (seenFiles.has(src.path)) continue;
      seenFiles.add(src.path);
      sources.push(src);
    }
  }
  return sources.sort((a, b) => a.path.localeCompare(b.path));
}

export function validateTerraformHandoff(workspace, handoffPath) {
  if (!fs.existsSync(handoffPath)) {
    throw new Error(`Agent-driven Terraform canary did not produce ${handoffPath}`);
  }
  const relPattern = path.relative(workspace, handoffPath).replaceAll("\\", "/");
  const validation = validateIacHandoffs({ root: workspace, patterns: [relPattern] });
  if (!validation.ok) {
    throw new Error(`Terraform handoff failed iac-handoff-v1 validation (${validation.errors} error(s))`);
  }
  const handoff = JSON.parse(fs.readFileSync(handoffPath, "utf8"));
  if (String(handoff?.iac_tool ?? "").toLowerCase() !== "terraform") {
    throw new Error(`Handoff iac_tool "${handoff?.iac_tool || "<missing>"}" is not Terraform.`);
  }
  return handoff;
}

function saveRunState(stateFile, state) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");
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
  return { ok, status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "", error: res.error ?? null };
}

function azBin() {
  return process.platform === "win32" ? "az.cmd" : "az";
}

function azJson(args) {
  const res = runCmd(azBin(), [...args, "--subscription", APPROVED_SANDBOX_SUBSCRIPTION_ID, "-o", "json"]);
  return res.stdout.trim() ? JSON.parse(res.stdout) : null;
}

function blockingDeleteResourceGroup(rgName) {
  const existsBefore = runCmd(
    azBin(),
    ["group", "exists", "--subscription", APPROVED_SANDBOX_SUBSCRIPTION_ID, "--name", rgName],
    { allowFail: true, timeoutMs: 30_000 },
  );
  if (existsBefore.ok && existsBefore.stdout.trim().toLowerCase() === "false") {
    return { confirmedDeleted: true, alreadyAbsent: true, remainingResources: [] };
  }

  // Delete Web Apps before RG deletion to avoid Microsoft.Web/serverFarms ghost-resource race (ExtendedCode 11001).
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
  let attempts = 0;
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
    if (provState !== "deleting" && attempts < 3) {
      attempts += 1;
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

export async function runTerraformCanary({
  mode = "preview",
  sandboxAutoApprove = false,
  agentDriven = false,
  region = DEFAULT_REGION,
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
    throw new Error("Live mode requires explicit --sandbox-auto-approve authorization.");
  }
  const canonicalFromStep = normalizeStepId(fromStep);

  // 1. Immutable sandbox allowlist fuse
  const account = JSON.parse(
    runCmd(
      azBin(),
      ["account", "show", "--subscription", requestedSubscription || APPROVED_SANDBOX_SUBSCRIPTION_ID, "-o", "json"],
      { timeoutMs: 30_000 },
    ).stdout,
  );
  assertApprovedSandboxScope(account, requestedSubscription);

  // 2. Terraform + plugin preflight
  if (agentDriven) {
    runCmd("copilot", ["--version"], { timeoutMs: 15_000 });
  }
  const tfCheck = runCmd("terraform", ["version"], { allowFail: true, timeoutMs: 15_000 });
  if (!tfCheck.ok) {
    throw new Error("Terraform CLI is not installed on PATH. Install Terraform >= 1.9.0 to run e2e:terraform.");
  }
  const effectivePluginDir = path.resolve(pluginDir || BUILT_PLUGINS_DIR);
  if (!skipBuild && !pluginDir) {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    runCmd(npm, ["run", "build:plugins"], { cwd: REPO_ROOT, timeoutMs: 180_000 });
  }
  if (!fs.existsSync(path.join(effectivePluginDir, "plugins", "apex", "plugin.json"))) {
    throw new Error(`Built plugin missing at ${effectivePluginDir}. Run npm run build:plugins.`);
  }
  const verifiedPlugin = verifyPluginDirectoryDigest(effectivePluginDir);

  const runId = resumeRunId || `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const runDir = path.join(STATE_ROOT, `run-${runId}`);
  const stateFile = path.join(runDir, `run-${runId}.json`);
  const workspace = path.join(runDir, "workspace");
  const projectDir = path.join(workspace, "agent-output", TERRAFORM_CANARY_PROJECT);
  const tfDir = path.join(workspace, "infra", "terraform", TERRAFORM_CANARY_PROJECT);
  const localStatePath = path.join(runDir, "terraform.tfstate");
  let rgName = `rg-apex-tf-e2e-${runId}`;
  const suffix = runId.replace(/[^a-z0-9]/gi, "").toLowerCase().slice(-10);

  let sandboxLiveLock = null;
  if (mode === "live") {
    sandboxLiveLock = acquireSandboxLock(DEFAULT_SANDBOX_LIVE_LOCK, {
      track: "terraform",
      runId,
      forceUnlock,
    });
  }

  fs.mkdirSync(path.join(projectDir, "_meta"), { recursive: true });

  let state;
  if (resumeRunId && fs.existsSync(stateFile)) {
    state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (state.resourceGroup) rgName = state.resourceGroup;
    state.mode = mode;
    state.pluginDigest = verifiedPlugin.sha256;
    saveRunState(stateFile, state);
  } else {
    state = {
      schemaVersion: "apex-terraform-canary-v1",
      runId,
      mode,
      agentDriven,
      region,
      resourceGroup: rgName,
      workspace,
      pluginDir: effectivePluginDir,
      pluginDigest: verifiedPlugin.sha256,
      stateBackend: "local",
      localStatePath,
      liveDeploysUsed: 0,
      rgCreated: false,
      rgDeletedConfirmed: false,
      steps: {},
      startedAt: new Date().toISOString(),
    };
    saveRunState(stateFile, state);
  }

  let failureError = null;
  let destroyError = null;
  let teardownResult = null;
  let tfApplyStarted = false;
  let timingTable = null;
  let installedPluginDigest = verifiedPlugin.sha256;
  let tfVarFileArgs = [];
  let tfLiveEnv = process.env;

  try {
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

      let resolvedOperatorId = "11111111-1111-4111-8111-111111111111";
      const opProbe = runCmd(azBin(), ["ad", "signed-in-user", "show", "--query", "id", "-o", "tsv"], {
        timeoutMs: 20_000,
        allowFail: true,
      });
      if (opProbe.ok && /^[0-9a-f-]{36}$/i.test(opProbe.stdout.trim())) {
        resolvedOperatorId = opProbe.stdout.trim();
      }
      const pluginSkillsRoot = path.join(installedPluginRoot, "skills");
      const basePrompt = buildTerraformAgentDrivenPrompt({
        projectName: TERRAFORM_CANARY_PROJECT,
        region,
        rgName,
        statePath: localStatePath,
        pluginSkillsRoot,
        operatorPrincipalId: resolvedOperatorId,
      });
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
          "--allow-all-tools",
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
        projectName: TERRAFORM_CANARY_PROJECT,
        track: "terraform",
        isolatedHome,
        xdgStateHome: isolatedXdgState,
        baselinesDir,
        fromStep: canonicalFromStep,
        basePrompt,
        completedStepReports: state.steps.agentDriven?.steps ?? null,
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
      mainPath = path.join(tfDir, "main.tf");
      if (!fs.existsSync(mainPath)) {
        throw new Error(
          `Agent-driven Terraform canary did not produce ${mainPath} (files: ${state.steps.agentDriven.workspaceFiles.join(", ") || "none"}; see ${stateFile})`,
        );
      }
    } else {
      ({ mainPath } = generateCanaryTerraformFiles(tfDir, {
        region,
        suffix,
        rgName,
        statePath: localStatePath,
      }));
    }

    // Pre-init safety gates (preview AND live):
    // 1. Static policy gate (provider allowlist, data source allowlist, zero provisioners, harness-owned RG)
    const policyGate = assertTerraformStaticPolicyGate(tfDir);
    if (!policyGate.ok) {
      throw new Error(`Terraform pre-init static policy gate failed:\n- ${policyGate.errors.join("\n- ")}`);
    }
    // 2. Local backend only (never allow terraform init to touch remote azurerm state)
    assertLocalBackendOnly(tfDir);

    const handoffPath = path.join(projectDir, "05-iac-handoff.json");
    if (agentDriven) {
      validateTerraformHandoff(workspace, handoffPath);
    }

    runCmd("terraform", ["init", "-input=false"], { cwd: tfDir, timeoutMs: 180_000 });
    // Re-run static policy gate across all downloaded active modules before validate/plan
    const activeModulesPolicyGate = assertTerraformStaticPolicyGate(tfDir, { includeActiveModules: true });
    if (!activeModulesPolicyGate.ok) {
      throw new Error(
        `Terraform active-modules static policy gate failed:\n- ${activeModulesPolicyGate.errors.join("\n- ")}`,
      );
    }
    runCmd("terraform", ["validate"], { cwd: tfDir, timeoutMs: 60_000 });

    // Collect only the active module graph from .terraform/modules/modules.json (including
    // downloaded registry/AVM modules and excluding unreferenced directories such as examples/)
    const tfSources = collectActiveTerraformModuleSources(tfDir);
    if (tfSources.length === 0) {
      throw new Error(`No active .tf files found in ${tfDir}`);
    }
    const staticCheck = assertCanaryTerraformConstraints(tfSources);
    if (!staticCheck.ok) {
      throw new Error(`Canary Terraform static constraints failed: ${staticCheck.errors.join("; ")}`);
    }

    const combinedTf = tfSources.map((s) => `# ${s.path}\n${s.content}`).join("\n");
    const previewHash = createHash("sha256").update(combinedTf).digest("hex");
    state.steps.codegen = { ok: true, mainPath, tfFiles: tfSources.map((s) => s.path), previewHash };
    saveRunState(stateFile, state);

    if (mode === "preview") {
      state.completedAt = new Date().toISOString();
      state.ok = true;
      saveRunState(stateFile, state);
      const previewResult = {
        ok: true,
        track: "terraform",
        mode: "preview",
        agentDriven,
        runId,
        runDir,
        stateFile,
        region,
        resourceGroup: rgName,
        stateBackend: "local",
        pluginDigest: verifiedPlugin.sha256,
        installedPluginDigest,
        mainPath,
        previewHash,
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

    // Live mode: enforce L3 policy precheck & budget = 1 BEFORE first cloud write
    const assignments = azJson(["policy", "assignment", "list"]) || [];
    const l3Check = assertL3PolicyPrecheck(assignments, { region });
    state.steps.l3PolicyPrecheck = l3Check;
    saveRunState(stateFile, state);
    if (l3Check.deploy_gate !== "PROCEED") {
      throw new Error(`L3 policy precheck BLOCKED Terraform deployment: ${l3Check.blocking.join("; ")}`);
    }

    assertLiveDeployBudget(state);
    state.rgCreated = true;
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

    let loadedTfvars = {};
    for (const relCandidate of ["main.tfvars.json", "dev/main.tfvars.json"]) {
      const candidateAbs = path.join(tfDir, relCandidate);
      if (fs.existsSync(candidateAbs)) {
        tfVarFileArgs.push(`-var-file=${relCandidate}`);
        try {
          loadedTfvars = { ...loadedTfvars, ...JSON.parse(fs.readFileSync(candidateAbs, "utf8")) };
        } catch {
          // let terraform report syntax errors
        }
        break;
      }
    }
    // Supply harness-owned overrides outside tfDir (preserving tree_hash) for required caller tags or current UTC budget month
    const harnessOverrides = {};
    if (/\bvariable\s+"tags"\s*\{/.test(combinedTf) && !("tags" in loadedTfvars)) {
      harnessOverrides.tags = {
        environment: "dev",
        owner,
        costcenter: "apex-e2e",
        application: "terraform-canary",
        workload: "api",
        sla: "dev",
        "backup-policy": "none",
        "maint-window": "anytime",
        "technical-contact": "apex-canary@example.invalid",
      };
    }
    if (/\bvariable\s+"budget_start_date"\s*\{/.test(combinedTf)) {
      harnessOverrides.budget_start_date = `${new Date().toISOString().slice(0, 7)}-01T00:00:00Z`;
    }
    if (/\bvariable\s+"budgetStartDate"\s*\{/.test(combinedTf) && !("budgetStartDate" in loadedTfvars)) {
      harnessOverrides.budgetStartDate = `${new Date().toISOString().slice(0, 7)}-01T00:00:00Z`;
    }
    for (const subVar of ["subscription_id", "subscriptionId"]) {
      if (new RegExp(`\\bvariable\\s+"${subVar}"\\s*\\{`).test(combinedTf) && !(subVar in loadedTfvars)) {
        harnessOverrides[subVar] = APPROVED_SANDBOX_SUBSCRIPTION_ID;
      }
    }
    if (/\bvariable\s+"workspaceResourceId"\s*\{/.test(combinedTf) && !("workspaceResourceId" in loadedTfvars)) {
      const targetRgLower = `/subscriptions/${APPROVED_SANDBOX_SUBSCRIPTION_ID}/resourcegroups/${rgName}`.toLowerCase();
      const rgSha8 = createHash("sha256").update(targetRgLower).digest("hex").slice(0, 8);
      const projStem = String(loadedTfvars.projectName ?? TERRAFORM_CANARY_PROJECT).slice(0, 20);
      const envStem = String(loadedTfvars.environment ?? "dev");
      harnessOverrides.workspaceResourceId = `/subscriptions/${APPROVED_SANDBOX_SUBSCRIPTION_ID}/resourceGroups/${rgName}/providers/Microsoft.OperationalInsights/workspaces/log-${projStem}-${envStem}-${rgSha8}`;
    }
    const opLiveProbe = runCmd(azBin(), ["ad", "signed-in-user", "show", "--query", "id", "-o", "tsv"], {
      timeoutMs: 20_000,
      allowFail: true,
    });
    const liveOperatorId =
      opLiveProbe.ok && /^[0-9a-f-]{36}$/i.test(opLiveProbe.stdout.trim()) ? opLiveProbe.stdout.trim() : null;
    if (liveOperatorId) {
      for (const opVar of ["operator_principal_id", "operatorPrincipalId", "monitoring_operator_principal_id"]) {
        if (new RegExp(`\\bvariable\\s+"${opVar}"\\s*\\{`).test(combinedTf) && !(opVar in loadedTfvars)) {
          harnessOverrides[opVar] = liveOperatorId;
        }
      }
    }
    if (Object.keys(harnessOverrides).length > 0) {
      const harnessVarsFile = path.join(runDir, "harness-live-overrides.tfvars.json");
      fs.writeFileSync(harnessVarsFile, `${JSON.stringify(harnessOverrides, null, 2)}\n`, "utf8");
      tfVarFileArgs.push(`-var-file=${harnessVarsFile}`);
    }
    tfLiveEnv = {
      ...process.env,
      ARM_SUBSCRIPTION_ID: APPROVED_SANDBOX_SUBSCRIPTION_ID,
      ARM_TENANT_ID: APPROVED_SANDBOX_TENANT_ID,
    };

    const planFile = path.join(runDir, "canary.tfplan");
    runCmd("terraform", ["plan", "-input=false", ...tfVarFileArgs, "-out", planFile], {
      cwd: tfDir,
      env: tfLiveEnv,
      timeoutMs: 180_000,
    });
    const planJson = JSON.parse(runCmd("terraform", ["show", "-json", planFile], { cwd: tfDir, env: tfLiveEnv }).stdout);
    const planCheck = assertTerraformPlanNonDestructive(planJson);
    if (!planCheck.ok) {
      throw new Error(`Terraform plan has destructive actions: ${planCheck.destructiveAddresses.join(", ")}`);
    }
    const scopeCheck = assertTerraformPlanSandboxScope(planJson, {
      expectedRg: rgName,
      expectedSubscription: APPROVED_SANDBOX_SUBSCRIPTION_ID,
      expectedTenant: APPROVED_SANDBOX_TENANT_ID,
      tfSources,
    });
    if (!scopeCheck.ok) {
      throw new Error(`Terraform plan failed effective sandbox scope gate:\n- ${scopeCheck.errors.join("\n- ")}`);
    }
    state.steps.plan = { ok: true, totalChanges: planCheck.totalChanges, varFiles: tfVarFileArgs };
    saveRunState(stateFile, state);

    state.liveDeploysUsed += 1;
    tfApplyStarted = true;
    saveRunState(stateFile, state);
    runCmd("terraform", ["apply", "-input=false", "-auto-approve", planFile], {
      cwd: tfDir,
      env: tfLiveEnv,
      timeoutMs: TERRAFORM_LIVE_OPERATION_TIMEOUT_MS,
    });
    state.steps.apply = { ok: true };
    saveRunState(stateFile, state);

    const outputs = JSON.parse(runCmd("terraform", ["output", "-json"], { cwd: tfDir, env: tfLiveEnv }).stdout);
    const storageName = outputs?.storage_account_name?.value;
    const webAppName = outputs?.web_app_name?.value;
    const aspName = outputs?.app_service_plan_name?.value;

    const resources = azJson(["resource", "list", "-g", rgName]) || [];
    const storageAccount = storageName ? azJson(["storage", "account", "show", "-g", rgName, "-n", storageName]) : null;
    const webApp = webAppName ? azJson(["webapp", "show", "-g", rgName, "-n", webAppName]) : null;
    const appServicePlan = aspName ? azJson(["appservice", "plan", "show", "-g", rgName, "-n", aspName]) : null;
    const privateEndpoints = azJson(["network", "private-endpoint", "list", "-g", rgName]) || [];
    const privateDnsZones = azJson(["network", "private-dns", "zone", "list", "-g", rgName]) || [];
    const privateDnsVnetLinks = [];
    const privateDnsARecords = [];
    for (const zone of privateDnsZones) {
      privateDnsVnetLinks.push(...(azJson(["network", "private-dns", "link", "vnet", "list", "-g", rgName, "-z", zone.name]) || []));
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
      throw new Error(`Live Terraform control-plane verification failed:\n- ${verify.errors.join("\n- ")}`);
    }
    state.steps.controlPlane = {
      ok: true,
      resourceCount: resources.length,
      privateEndpointCount: privateEndpoints.length,
      privateDnsZoneCount: privateDnsZones.length,
    };
    saveRunState(stateFile, state);
  } catch (err) {
    failureError = err;
    state.ok = false;
    state.error = err.message;
    saveRunState(stateFile, state);
  } finally {
    if (mode === "live" && tfApplyStarted) {
      // Ordered Terraform destroy runs in finally even on partial apply or verification failure.
      // Never silently ignore destroy errors: record and fail the run if destroy exits non-zero.
      const destroyRes = runCmd(
        "terraform",
        ["destroy", "-input=false", "-auto-approve", ...tfVarFileArgs],
        { cwd: tfDir, env: tfLiveEnv, timeoutMs: TERRAFORM_LIVE_OPERATION_TIMEOUT_MS, allowFail: true },
      );
      state.steps.destroy = {
        ok: destroyRes.ok,
        status: destroyRes.status,
        stderrTail: String(destroyRes.stderr || destroyRes.stdout || "").slice(-2000),
      };
      if (!destroyRes.ok) {
        destroyError = new Error(
          `terraform destroy failed (exit ${destroyRes.status}): ${state.steps.destroy.stderrTail}`,
        );
      }
      saveRunState(stateFile, state);
    }
    if (mode === "live" && state.rgCreated) {
      teardownResult = blockingDeleteResourceGroup(rgName);
      state.rgDeletedConfirmed = teardownResult.confirmedDeleted;
      state.steps.teardown = teardownResult;
      saveRunState(stateFile, state);
    }
    if (sandboxLiveLock) {
      sandboxLiveLock.release();
    }
    if (mode === "live" || failureError || destroyError) {
      state.completedAt = new Date().toISOString();
      state.ok = !failureError && !destroyError && (!state.rgCreated || Boolean(teardownResult?.confirmedDeleted));
      saveRunState(stateFile, state);
    }
    if (!failureError && !destroyError && (!state.rgCreated || teardownResult?.confirmedDeleted) && !keepWorkspace) {
      try {
        fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
      } catch {
        // best-effort temp cleanup
      }
    }
  }

  const finalError = failureError || destroyError;
  if (finalError) {
    if (reportPath) {
      const abs = path.resolve(reportPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(
        abs,
        `${JSON.stringify(
          {
            ok: false,
            track: "terraform",
            mode,
            agentDriven,
            runId,
            runDir,
            stateFile,
            failedStepId: failureError?.failedStepId ?? null,
            error: finalError.message,
            destroyError: destroyError?.message ?? null,
            rgDeletedConfirmed: teardownResult?.confirmedDeleted ?? false,
            steps: state?.steps?.agentDriven?.steps ?? null,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
    }
    throw new Error(`${finalError.message} (rgDeletedConfirmed=${teardownResult?.confirmedDeleted ?? false})`);
  }
  if (state.rgCreated && !teardownResult?.confirmedDeleted) {
    throw new Error(
      `Terraform deployment succeeded but RG teardown did NOT confirm deletion for ${rgName}. Remaining resources: ${JSON.stringify(teardownResult?.remainingResources ?? [])}`,
    );
  }
  const liveResult = {
    ok: Boolean(teardownResult?.confirmedDeleted),
    track: "terraform",
    mode: "live",
    agentDriven,
    runId,
    runDir,
    stateFile,
    region,
    resourceGroup: rgName,
    stateBackend: "local",
    pluginDigest: verifiedPlugin.sha256,
    installedPluginDigest,
    controlPlane: state.steps.controlPlane,
    destroy: state.steps.destroy,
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
  path.basename(process.argv[1]) === "e2e-terraform-canary.mjs" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { values } = parseArgs({
    options: {
      mode: { type: "string", default: "preview" },
      "sandbox-auto-approve": { type: "boolean", default: false },
      "agent-driven": { type: "boolean", default: false },
      region: { type: "string", default: DEFAULT_REGION },
      subscription: { type: "string" },
      resume: { type: "string" },
      "from-step": { type: "string" },
      "plugin-dir": { type: "string" },
      report: { type: "string" },
      "force-unlock": { type: "boolean", default: false },
      "keep-workspace": { type: "boolean", default: false },
      "skip-build": { type: "boolean", default: false },
    },
  });

  try {
    const result = await runTerraformCanary({
      mode: values.mode,
      sandboxAutoApprove: values["sandbox-auto-approve"],
      agentDriven: values["agent-driven"],
      region: values.region,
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
