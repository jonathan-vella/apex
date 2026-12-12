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
  assertLiveDeployBudget,
} from "./e2e-bicep-canary.mjs";
import { validateIacHandoffs } from "./validate-iac-handoff.mjs";
import { resolveSpawnCommand, runAgentDrivenStepPipeline, runProcessTreeSafe } from "./_lib/e2e-step-runner.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BUILT_PLUGINS_DIR = path.join(REPO_ROOT, "dist", "plugins");
const STATE_ROOT = path.join(os.tmpdir(), "apex-e2e-terraform");
const TEARDOWN_DEADLINE_MS = 15 * 60 * 1000;
const TEARDOWN_POLL_MS = 10 * 1000;

export const TERRAFORM_CANARY_PROJECT = "terraform-canary";

export function buildTerraformAgentDrivenPrompt({
  projectName = TERRAFORM_CANARY_PROJECT,
  region = DEFAULT_REGION,
  rgName,
  statePath,
  pluginSkillsRoot = null,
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
    `- target_environments: ["dev"]`,
    `- timeline: Within 2 weeks`,
    `- daily_users: Up to 50`,
    `- peak_concurrent_users: Fewer than 10`,
    `- monthly_budget: 100–500/month`,
    `- budget_classification: Planning target (not a hard spending cap)`,
    `- budget_currency: USD`,
    `- cost_monitoring_mode: Alerts only (Azure Budget notifications, no automated shutdown)`,
    `- cost_monitoring_recipients: ["apex-canary@example.invalid"]`,
    `- performance_target: Not sure — standard dev/test latency (<500ms p95)`,
    `- service_tier_preference: Minimum compliant dev tier using exact workload pins (P0v4 Linux App Service Plan, Standard_LRS Storage, PerGB2018 Log Analytics)`,
    `- reservation_commitment: Pay-as-you-go (no reserved instances or savings plans)`,
    `- environment_sku_preferences: Single dev environment with exact pinned SKUs (P0v4, Standard_LRS, PerGB2018)`,
    `- monthly_usage_assumptions: Storage Blob (capacity_gb: 5, read_operations: 10000, write_operations: 5000, list_operations: 1000; zero Internet/inter-region egress — same-region private-only via Private Endpoint); Log Analytics (ingested_gb: 1; default 30-day interactive retention included at $0, no extended paid retention); Private Endpoints (ingress_gb: 1, egress_gb: 1); Private DNS (2 hosted zones, queries: 100000); Application Bandwidth (egress_gb: 0, internal private-only traffic)`,
    `- data_sensitivity: ["Synthetic test data"]`,
    `- availability_target: Dev/test — occasional downtime acceptable`,
    `- recovery_profile: Relaxed — recover within a day; up to half a day of data loss`,
    `- iac_tool: Terraform`,
    `- target_region: Sweden Central (${region})`,
    `- private_client_access: Only applications need access; no direct human data access; internal dev callers originate inside the same VNet (10.10.0.0/22) and resolve via the project-owned Private DNS zones (privatelink.azurewebsites.net and privatelink.blob.core.windows.net) — no hub peering, VPN, or ExpressRoute required`,
    `- recovery_source: Dev workload uses synthetic test data that is fully regenerable from source control and IaC within RTO 24h / RPO 12h; no Azure Backup vault or secondary storage replication is required`,
    `- vnet_planning_mode: fast`,
    `- vnet_mode: create-new`,
    `- vnet_address_space: 10.10.0.0/22`,
    `- subnet_plan: [{"name":"snet-app-integration","address_prefix":"10.10.0.0/26","purpose":"app-service-integration","delegation":"Microsoft.Web/serverFarms","nsg":"auto","route_table":"none","service_endpoints":[],"private_endpoint_network_policies":"Enabled"},{"name":"snet-private-endpoints","address_prefix":"10.10.1.0/27","purpose":"private-endpoint","delegation":"none","nsg":"auto","route_table":"none","service_endpoints":[],"private_endpoint_network_policies":"Disabled"}]`,
    `- vnet_plan_decision: confirmed`,
    `- monitoring_network_requirement: Authenticated public monitoring permitted if policy allows`,
    `- monitoring_access_scope: Include suitable monitoring access in this project`,
    `- authentication_requirement: Applications/services only`,
    `- authentication_owner: Platform Engineering team (Microsoft Entra ID managed-identity and app-registration caller authorization)`,
    `- operator_access: Platform Engineering team via Microsoft Entra ID Azure RBAC (no local keys or anonymous access)`,
    `- app_service_worker_capacity: 1 fixed non-zonal P0v4 Linux worker (autoscale disabled)`,
    `- compliance: ["No specific regulatory framework"]`,
    `- governance_policy_source: tenant-verified read-only Azure Policy discovery is EXPLICITLY AUTHORIZED for subscription ${APPROVED_SANDBOX_SUBSCRIPTION_ID} in tenant ${APPROVED_SANDBOX_TENANT_ID} (including inherited management-group policies; zero cloud writes). Use apex_session(action="policy_source") + apex_governance(action="discover") to capture live read-only policy evidence.`,
    `- subscription_id: ${APPROVED_SANDBOX_SUBSCRIPTION_ID}`,
    `- tenant_id: ${APPROVED_SANDBOX_TENANT_ID}`,
    `- region: ${region}`,
    `- resource_group: ${rgName}`,
    `- state_backend: EXPLICIT USER-CONFIRMED OVERRIDE — use strictly LOCAL Terraform state (\`backend "local" { path = "${normalizedStatePath}" }\`) because Storage Accounts in this environment require Private Endpoints and no private runner is available. NEVER use \`backend "azurerm"\`.`,
    `- workload: Non-zonal Linux App Service Plan P0v4 (\`azurerm_service_plan\` with \`sku_name = "P0v4"\`, \`zone_balancing_enabled = false\`) + Linux Web App (\`azurerm_linux_web_app\` with \`public_network_access_enabled = false\`) + Storage Account \`Standard_LRS\` (\`azurerm_storage_account\` with \`public_network_access_enabled = false\`) + Log Analytics Workspace (\`azurerm_log_analytics_workspace\`, standard ingestion) + User-Assigned Managed Identity (\`azurerm_user_assigned_identity\`) + Diagnostic Settings (\`azurerm_monitor_diagnostic_setting\`) + VNet (\`azurerm_virtual_network\`) + Private Endpoints (\`azurerm_private_endpoint\`) & Private DNS Zones (\`azurerm_private_dns_zone\`) for Storage Blob (\`privatelink.blob.core.windows.net\`) and App Service (\`privatelink.azurewebsites.net\`).`,
    `- Strictly non-zonal everywhere (no zones lists, \`zone_balancing_enabled = false\`).`,
    `- If any specialist subagent lacks direct rubber-duck access, dispatch rubber-duck from the parent APEX orchestrator and record reviews via apex_review.`,
    ...(pluginSkillsRoot
      ? [
          `- Bundled plugin skills and references (including pricing-guidance.md, policy-source.md, canonical-defaults.md, and rubber-duck-review-contract.md) are installed under ${pluginSkillsRoot}; pass those exact paths to specialist subagents instead of probing .github/skills/.`,
        ]
      : []),
    `- Produce agent-output/${projectName}/_meta/00-session-state.json, agent-output/${projectName}/01-requirements.md, agent-output/${projectName}/02-architecture-assessment.md, agent-output/${projectName}/04-implementation-plan.md, infra/terraform/${projectName}/main.tf, and agent-output/${projectName}/05-iac-handoff.json.`,
    `- Ensure agent-output/${projectName}/05-iac-handoff.json conforms strictly to tools/schemas/iac-handoff.schema.json (schema_version="iac-handoff-v1", project="${projectName}", iac_tool="Terraform", entrypoint={"path":"infra/terraform/${projectName}","kind":"terraform-root"}, tree_hash, validation_summary, governance_attestation, required_inputs; no extra top-level properties).`,
    `- Do NOT execute live Azure deployment writes (stop after Step 5 CodeGen and validation).`,
  ].join("\n");
}

export function assertCanaryTerraformConstraints(hclSource) {
  const text = Array.isArray(hclSource)
    ? hclSource.map((s) => String(s?.content ?? s)).join("\n")
    : String(hclSource ?? "");
  const errors = [];

  if (/backend\s+"azurerm"/i.test(text)) {
    errors.push('Remote Azure Storage backend ("azurerm") is forbidden; canary must use local Terraform state.');
  }
  if (!/backend\s+"local"/i.test(text)) {
    errors.push('Missing explicit local Terraform state configuration (`backend "local"`).');
  }
  if (/zone_balancing_enabled\s*=\s*true/i.test(text) || /zone_redundant\s*=\s*true/i.test(text)) {
    errors.push("Zonal deployment forbidden: found zone_balancing_enabled/zone_redundant = true");
  }
  if (/\bzones\s*=\s*\[\s*["']?[123]/i.test(text)) {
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
  const resolved = resolveSpawnCommand(cmd, args);
  const res = spawnSync(resolved.cmd, resolved.args, {
    cwd,
    env,
    encoding: "utf8",
    shell: resolved.shell,
    windowsVerbatimArguments: resolved.windowsVerbatimArguments,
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
  const deadline = Date.now() + TEARDOWN_DEADLINE_MS;
  let attempts = 0;
  while (Date.now() < deadline) {
    const check = runCmd(
      azBin(),
      ["group", "exists", "--subscription", APPROVED_SANDBOX_SUBSCRIPTION_ID, "--name", rgName],
      { allowFail: true, timeoutMs: 30_000 },
    );
    if (check.ok && check.stdout.trim().toLowerCase() === "false") {
      return { confirmedDeleted: true, remainingResources: [] };
    }
    if (attempts < 3) {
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
  return { confirmedDeleted: false, remainingResources: [] };
}

export async function runTerraformCanary({
  mode = "preview",
  sandboxAutoApprove = false,
  agentDriven = false,
  region = DEFAULT_REGION,
  requestedSubscription = null,
  keepWorkspace = false,
  skipBuild = false,
} = {}) {
  if (mode !== "preview" && mode !== "live") {
    throw new Error(`Invalid --mode "${mode}". Use "preview" or "live".`);
  }
  if (mode === "live" && !sandboxAutoApprove) {
    throw new Error("Live mode requires explicit --sandbox-auto-approve authorization.");
  }
  if (mode === "live" && agentDriven) {
    throw new Error(
      "Agent-driven Terraform canary is preview-only; --agent-driven --mode live is blocked until effective provider/resource scope enforcement is implemented.",
    );
  }

  // 1. Immutable sandbox allowlist fuse
  const account = JSON.parse(runCmd(azBin(), ["account", "show", "-o", "json"], { timeoutMs: 30_000 }).stdout);
  assertApprovedSandboxScope(account, requestedSubscription);

  // 2. Terraform + plugin preflight
  if (agentDriven) {
    runCmd("copilot", ["--version"], { timeoutMs: 15_000 });
  }
  const tfCheck = runCmd("terraform", ["version"], { allowFail: true, timeoutMs: 15_000 });
  if (!tfCheck.ok) {
    throw new Error("Terraform CLI is not installed on PATH. Install Terraform >= 1.9.0 to run e2e:terraform.");
  }
  if (!skipBuild) {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    runCmd(npm, ["run", "build:plugins"], { cwd: REPO_ROOT, timeoutMs: 180_000 });
  }
  if (!fs.existsSync(path.join(BUILT_PLUGINS_DIR, "plugins", "apex", "plugin.json"))) {
    throw new Error("Built plugin missing. Run npm run build:plugins.");
  }

  const runId = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const runDir = path.join(STATE_ROOT, `run-${runId}`);
  const stateFile = path.join(runDir, `run-${runId}.json`);
  const workspace = path.join(runDir, "workspace");
  const projectDir = path.join(workspace, "agent-output", TERRAFORM_CANARY_PROJECT);
  const tfDir = path.join(workspace, "infra", "terraform", TERRAFORM_CANARY_PROJECT);
  const localStatePath = path.join(runDir, "terraform.tfstate");
  const rgName = `rg-apex-tf-e2e-${runId}`;
  const suffix = runId.replace(/[^a-z0-9]/gi, "").toLowerCase().slice(-10);

  fs.mkdirSync(path.join(projectDir, "_meta"), { recursive: true });

  const state = {
    schemaVersion: "apex-terraform-canary-v1",
    runId,
    mode,
    agentDriven,
    region,
    resourceGroup: rgName,
    workspace,
    stateBackend: "local",
    localStatePath,
    liveDeploysUsed: 0,
    rgCreated: false,
    rgDeletedConfirmed: false,
    steps: {},
    startedAt: new Date().toISOString(),
  };
  saveRunState(stateFile, state);

  let failureError = null;
  let teardownResult = null;
  let tfApplyStarted = false;

  try {
    let mainPath;
    if (agentDriven) {
      // Install built plugin into isolated COPILOT_HOME and isolate private governance state.
      // Read-only Azure Policy discovery (apex_governance / read-only apex-azure-mcp) is allowed
      // in preview canaries; shell tools remain disabled so zero cloud writes can occur.
      const isolatedHome = path.join(runDir, "isolated-copilot-home");
      const isolatedXdgState = path.join(runDir, "xdg-state");
      fs.mkdirSync(isolatedHome, { recursive: true });
      fs.mkdirSync(isolatedXdgState, { recursive: true });
      const agentEnv = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (/^(ARM_|AZD_|MSI_|IDENTITY_)/i.test(k)) continue;
        if (/^AZURE_/i.test(k) && k.toUpperCase() !== "AZURE_CONFIG_DIR") continue;
        agentEnv[k] = v;
      }
      agentEnv.COPILOT_HOME = isolatedHome;
      agentEnv.COPILOT_AUTO_UPDATE = "false";
      agentEnv.XDG_STATE_HOME = isolatedXdgState;

      const builtPluginsReal = fs.realpathSync(BUILT_PLUGINS_DIR);
      runCmd("copilot", ["plugin", "marketplace", "add", builtPluginsReal], {
        cwd: workspace,
        env: agentEnv,
        timeoutMs: 120_000,
      });
      runCmd("copilot", ["plugin", "install", "apex@apex-plugins"], {
        cwd: workspace,
        env: agentEnv,
        timeoutMs: 120_000,
      });

      const pluginSkillsRoot = path.join(builtPluginsReal, "plugins", "apex", "skills");
      const basePrompt = buildTerraformAgentDrivenPrompt({
        projectName: TERRAFORM_CANARY_PROJECT,
        region,
        rgName,
        statePath: localStatePath,
        pluginSkillsRoot,
      });
      const invokeStep = ({ prompt, timeoutMs }) => {
        const copilotArgs = [
          "-p",
          prompt,
          "--agent",
          "apex:apex",
          "--add-dir",
          builtPluginsReal,
          "--add-dir",
          isolatedHome,
          "--add-dir",
          isolatedXdgState,
          "--trust-folder",
          "--no-ask-user",
          "--allow-tool",
          "read",
          "--allow-tool",
          "write",
          "--allow-tool",
          "apex-mcp",
          "--allow-tool",
          "apex-azure-mcp",
        ];
        return runProcessTreeSafe("copilot", copilotArgs, {
          cwd: workspace,
          env: agentEnv,
          timeoutMs,
        });
      };

      const pipelineRes = await runAgentDrivenStepPipeline({
        workspace,
        projectName: TERRAFORM_CANARY_PROJECT,
        track: "terraform",
        isolatedHome,
        basePrompt,
        invokeStep,
        onStepUpdate: (stepReports) => {
          state.steps.agentDriven = {
            agent: "apex:apex",
            stepScoped: true,
            steps: stepReports,
            workspaceFiles: listFilesRelative(workspace),
          };
          saveRunState(stateFile, state);
        },
      });
      state.steps.agentDriven = {
        ok: pipelineRes.ok,
        agent: "apex:apex",
        stepScoped: true,
        durationMs: pipelineRes.durationMs,
        totals: pipelineRes.totals,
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

    // Pre-init safety check: never allow terraform init to touch a remote azurerm backend
    assertLocalBackendOnly(tfDir);

    const handoffPath = path.join(projectDir, "05-iac-handoff.json");
    if (agentDriven) {
      validateTerraformHandoff(workspace, handoffPath);
    }

    runCmd("terraform", ["init", "-input=false"], { cwd: tfDir, timeoutMs: 180_000 });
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
      return {
        ok: true,
        mode: "preview",
        agentDriven,
        runId,
        region,
        resourceGroup: rgName,
        stateBackend: "local",
        mainPath,
        previewHash,
        cloudWrites: 0,
      };
    }

    assertLiveDeployBudget(state);
    state.rgCreated = true;
    state.liveDeploysUsed += 1;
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

    const planFile = path.join(runDir, "canary.tfplan");
    runCmd("terraform", ["plan", "-input=false", "-out", planFile], { cwd: tfDir, timeoutMs: 180_000 });
    const planJson = JSON.parse(runCmd("terraform", ["show", "-json", planFile], { cwd: tfDir }).stdout);
    const planCheck = assertTerraformPlanNonDestructive(planJson);
    if (!planCheck.ok) {
      throw new Error(`Terraform plan has destructive actions: ${planCheck.destructiveAddresses.join(", ")}`);
    }
    state.steps.plan = { ok: true, totalChanges: planCheck.totalChanges };
    saveRunState(stateFile, state);

    tfApplyStarted = true;
    runCmd("terraform", ["apply", "-input=false", "-auto-approve", planFile], { cwd: tfDir, timeoutMs: 600_000 });
    state.steps.apply = { ok: true };
    saveRunState(stateFile, state);

    const outputs = JSON.parse(runCmd("terraform", ["output", "-json"], { cwd: tfDir }).stdout);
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
    state.steps.controlPlane = { ok: true };
    saveRunState(stateFile, state);
  } catch (err) {
    failureError = err;
    state.ok = false;
    state.error = err.message;
    saveRunState(stateFile, state);
  } finally {
    if (mode === "live" && tfApplyStarted) {
      // Ordered Terraform destroy runs in finally even on partial apply or verification failure
      runCmd("terraform", ["destroy", "-input=false", "-auto-approve"], { cwd: tfDir, timeoutMs: 600_000, allowFail: true });
    }
    if (mode === "live" && state.rgCreated) {
      teardownResult = blockingDeleteResourceGroup(rgName);
      state.rgDeletedConfirmed = teardownResult.confirmedDeleted;
      state.steps.teardown = { confirmedDeleted: teardownResult.confirmedDeleted };
    }
    if (mode === "live" || failureError) {
      state.completedAt = new Date().toISOString();
      state.ok = !failureError && (!state.rgCreated || Boolean(teardownResult?.confirmedDeleted));
      saveRunState(stateFile, state);
    }
    if (!failureError && (!state.rgCreated || teardownResult?.confirmedDeleted) && !keepWorkspace) {
      try {
        fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
      } catch {
        // best-effort temp cleanup
      }
    }
  }

  if (failureError) {
    throw new Error(`${failureError.message} (rgDeletedConfirmed=${teardownResult?.confirmedDeleted ?? false})`);
  }
  return {
    ok: Boolean(teardownResult?.confirmedDeleted),
    mode: "live",
    runId,
    region,
    resourceGroup: rgName,
    stateBackend: "local",
    rgDeletedConfirmed: teardownResult?.confirmedDeleted ?? false,
  };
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
