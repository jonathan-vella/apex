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

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BUILT_PLUGINS_DIR = path.join(REPO_ROOT, "dist", "plugins");
const STATE_ROOT = path.join(os.tmpdir(), "apex-e2e-terraform");
const TEARDOWN_DEADLINE_MS = 15 * 60 * 1000;
const TEARDOWN_POLL_MS = 10 * 1000;

export const TERRAFORM_CANARY_PROJECT = "terraform-canary";

export function assertCanaryTerraformConstraints(hclSource) {
  const text = String(hclSource ?? "");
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
  subscription_id = "${APPROVED_SANDBOX_SUBSCRIPTION_ID}"
  tenant_id       = "${APPROVED_SANDBOX_TENANT_ID}"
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

function runCmd(cmd, args, { cwd = REPO_ROOT, env = process.env, timeoutMs = 300_000, allowFail = false } = {}) {
  const isWinCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: "utf8",
    shell: isWinCmd,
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
  return { ok, status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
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

  // 1. Immutable sandbox allowlist fuse
  const account = JSON.parse(runCmd(azBin(), ["account", "show", "-o", "json"], { timeoutMs: 30_000 }).stdout);
  assertApprovedSandboxScope(account, requestedSubscription);

  // 2. Terraform + plugin preflight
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
  const workspace = path.join(runDir, "workspace");
  const tfDir = path.join(workspace, "infra", "terraform", TERRAFORM_CANARY_PROJECT);
  const localStatePath = path.join(runDir, "terraform.tfstate");
  const rgName = `rg-apex-tf-e2e-${runId}`;
  const suffix = runId.replace(/[^a-z0-9]/gi, "").toLowerCase().slice(-10);

  const state = {
    schemaVersion: "apex-terraform-canary-v1",
    runId,
    mode,
    region,
    resourceGroup: rgName,
    stateBackend: "local",
    localStatePath,
    liveDeploysUsed: 0,
    rgCreated: false,
    rgDeletedConfirmed: false,
  };

  let failureError = null;
  let teardownResult = null;
  let tfApplyStarted = false;

  try {
    const { mainPath, mainTf } = generateCanaryTerraformFiles(tfDir, {
      region,
      suffix,
      rgName,
      statePath: localStatePath,
    });

    const staticCheck = assertCanaryTerraformConstraints(mainTf);
    if (!staticCheck.ok) {
      throw new Error(`Canary Terraform static constraints failed: ${staticCheck.errors.join("; ")}`);
    }

    runCmd("terraform", ["init", "-input=false"], { cwd: tfDir, timeoutMs: 180_000 });
    runCmd("terraform", ["validate"], { cwd: tfDir, timeoutMs: 60_000 });

    const previewHash = createHash("sha256").update(mainTf).digest("hex");
    if (mode === "preview") {
      return {
        ok: true,
        mode: "preview",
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

    tfApplyStarted = true;
    runCmd("terraform", ["apply", "-input=false", "-auto-approve", planFile], { cwd: tfDir, timeoutMs: 600_000 });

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
  } catch (err) {
    failureError = err;
  } finally {
    if (mode === "live" && tfApplyStarted) {
      // Ordered Terraform destroy runs in finally even on partial apply or verification failure
      runCmd("terraform", ["destroy", "-input=false", "-auto-approve"], { cwd: tfDir, timeoutMs: 600_000, allowFail: true });
    }
    if (mode === "live" && state.rgCreated) {
      teardownResult = blockingDeleteResourceGroup(rgName);
      state.rgDeletedConfirmed = teardownResult.confirmedDeleted;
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
