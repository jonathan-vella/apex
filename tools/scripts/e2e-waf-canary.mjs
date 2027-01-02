#!/usr/bin/env node
/**
 * APEX Standalone WAF Assessment End-to-End Canary Harness (Layer 2).
 *
 * Executes a zero-Azure-login, agent-driven standalone WAF assessment
 * (`workflow_mode=assessment`, `source=iac`, `action_register=true`, `visual_charts=true`)
 * against a seeded brownfield IaC workspace and an immutable, digest-verified
 * `dist/plugins/` snapshot.
 *
 * Safety & isolation contracts:
 * - Zero Azure login: scrubs AZURE_*, ARM_*, AZD_*, MSI_*, IDENTITY_*, IMDS_* env vars,
 *   isolates AZURE_CONFIG_DIR to an empty temp directory, and explicitly denies
 *   `apex-azure-mcp`, `shell(az:*)`, and `shell(azd:*)` via `--deny-tool` (which
 *   takes precedence over `--allow-all-tools`). (Copilot CLI itself still requires
 *   LLM API authentication.)
 * - Always snapshots the plugin tree (rejecting symlinks), verifies SHA-256 before
 *   install, marks snapshot files read-only (best-effort), and re-verifies both
 *   snapshot and installed subtree digests after execution.
 * - Phase-scoped execution through `scope -> evidence -> analysis -> diagram -> review -> acceptance -> terminal`
 *   with persisted receipts, phase-aware baselines (`--from-phase`), and fail-closed
 *   process-tree cleanup checks.
 * - Acceptance gate note: unattended canary execution supplies a distinct test-only
 *   acceptance receipt only during the `acceptance` phase after `review` completes;
 *   this validates the recall acceptance transition, not an interactive human UI gate.
 * - Deep semantic terminal validation: recall `handoff --json` readiness/freshness,
 *   `assessment-waf-scores.mjs` `verifyWafScores`, `assessment-action-register.mjs`
 *   `validateAssessmentActionRegisterExport`, `validate-assessment-diagram.py`,
 *   PNG/SVG/XLSX signatures, attributed `rubber-duck` reviews, and strict terminal
 *   boundary (delivery steps `3_5`..`7` remain `pending` with zero delivery artifacts).
 *
 * Usage:
 *   node tools/scripts/e2e-waf-canary.mjs [--iac-kind bicep|terraform]
 *     [--plugin-dir <dir>] [--skip-build] [--resume <runId>] [--from-phase <phase>]
 *     [--report <path>] [--keep-workspace] [--timeout-minutes 20]
 */

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { hashTree } from "./build-plugins.mjs";
import { verifyWafScores } from "./assessment-waf-scores.mjs";
import { validateAssessmentActionRegisterExport } from "./assessment-action-register.mjs";
import { pythonExecutable } from "./check-e2e.mjs";
import { scrubAzureEnv } from "./e2e-self-heal.mjs";
import {
  DEFAULT_MAX_TIMEOUT_RETRIES,
  DEFAULT_STEP_TIMEOUT_MS,
  REVIEW_RETRY_PREAUTHORIZATION,
  createImmutablePluginSnapshot,
  formatStepTimingTable,
  installAndVerifyPlugin,
  isTimeoutResult,
  modelArgs,
  runProcessTreeSafe,
  summarizeEventsTelemetry,
  verifyPluginDirectoryDigest,
} from "./_lib/e2e-step-runner.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BUILT_PLUGINS_DIR = path.join(REPO_ROOT, "dist", "plugins");
const BUILD_PLUGINS_SCRIPT = path.join(REPO_ROOT, "tools", "scripts", "build-plugins.mjs");
const STATE_ROOT = path.join(os.tmpdir(), "apex-e2e-waf");
const RECALL_SRC_DIR = path.join(REPO_ROOT, "tools", "apex-recall", "src");
const DIAGRAM_VALIDATOR_PATH = path.join(REPO_ROOT, "tools", "scripts", "validate-assessment-diagram.py");

export const CANARY_PROJECT_NAME = "waf-canary";
export const DELIVERY_STEP_IDS = Object.freeze(["3_5", "4", "5", "6", "7"]);

export const WAF_ASSESSMENT_PHASES = Object.freeze([
  { id: "scope", label: "Scope", owner: "apex:apex" },
  { id: "evidence", label: "Evidence", owner: "apex:architect" },
  { id: "analysis", label: "Analysis", owner: "apex:architect" },
  { id: "diagram", label: "Diagram", owner: "apex:design" },
  { id: "review", label: "Review", owner: "apex:architect" },
  { id: "acceptance", label: "Acceptance", owner: "apex:apex" },
]);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

const VISUAL_CHART_STEMS = Object.freeze([
  "assets/02-waf-posture",
  "assets/03-cost-trends",
  "assets/03-cost-drivers",
]);

function sha256File(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function isRegularNonEmptyFile(filePath) {
  if (!fs.existsSync(filePath)) return false;
  const lst = fs.lstatSync(filePath);
  return lst.isFile() && !lst.isSymbolicLink() && lst.size > 0;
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

function clearDirContents(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir)) {
    fs.rmSync(path.join(dir, entry), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function runCmd(cmd, args, { cwd = REPO_ROOT, env = process.env, timeoutMs = 120_000, allowFail = false } = {}) {
  const res = spawnSync(cmd, args, {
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

export function resolveCopilotExecutable(platform = process.platform, env = process.env) {
  if (env.APEX_COPILOT_BIN) return env.APEX_COPILOT_BIN;
  if (platform !== "win32") return "copilot";
  const whereRes = spawnSync("where.exe", ["copilot"], {
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  });
  if (!whereRes.error && whereRes.status === 0 && whereRes.stdout) {
    const lines = whereRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const exeOrCmd = lines.find((l) => /\.(exe|cmd|bat)$/i.test(l));
    if (exeOrCmd) return exeOrCmd;
    if (lines[0]) return lines[0];
  }
  return "copilot.cmd";
}

export function normalizeWafPhaseId(phaseId) {
  if (phaseId == null || phaseId === "") return null;
  const raw = String(phaseId).trim().toLowerCase();
  const valid = WAF_ASSESSMENT_PHASES.find((p) => p.id === raw);
  if (!valid) {
    throw new Error(
      `Invalid WAF assessment phase "${phaseId}". Expected one of: ${WAF_ASSESSMENT_PHASES.map((p) => p.id).join(", ")}.`,
    );
  }
  return valid.id;
}

export function assertNoSymlinks(rootDir) {
  const absRoot = path.resolve(rootDir);
  if (!fs.existsSync(absRoot)) {
    throw new Error(`Directory does not exist: ${absRoot}`);
  }
  if (fs.lstatSync(absRoot).isSymbolicLink()) {
    throw new Error(`Symlink rejected at root: ${absRoot}`);
  }
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink() || fs.lstatSync(full).isSymbolicLink()) {
        throw new Error(`Symlink rejected inside plugin tree: ${path.relative(absRoot, full)}`);
      }
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(absRoot);
}

function setTreeReadOnly(rootDir) {
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        try {
          fs.chmodSync(full, 0o444);
        } catch {
          // best-effort on filesystems that restrict chmod
        }
      }
    }
  };
  walk(rootDir);
}

export function makeTreeWritable(rootDir) {
  if (!rootDir || !fs.existsSync(rootDir)) return;
  const walk = (dir) => {
    try {
      fs.chmodSync(dir, 0o755);
    } catch {
      // ignore
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        try {
          fs.chmodSync(full, 0o644);
        } catch {
          // ignore
        }
      }
    }
  };
  walk(rootDir);
}

export function createReadOnlyPluginSnapshot(sourceDir, snapshotParentDir, { coreOnly = false } = {}) {
  assertNoSymlinks(sourceDir);
  const snap = createImmutablePluginSnapshot(sourceDir, snapshotParentDir);
  if (coreOnly) {
    // Strip companion plugins from the isolated snapshot so awesome-copilot core-only installations are physically isolated
    for (const comp of ["apex-diagrams", "apex-rfi-rfp", "apex-ops"]) {
      fs.rmSync(path.join(snap.snapshotDir, "plugins", comp), { recursive: true, force: true });
    }
    const mktPath = path.join(snap.snapshotDir, ".github", "plugin", "marketplace.json");
    if (fs.existsSync(mktPath)) {
      const mkt = JSON.parse(fs.readFileSync(mktPath, "utf8"));
      mkt.plugins = (mkt.plugins || []).filter((p) => p.name === "apex");
      fs.writeFileSync(mktPath, `${JSON.stringify(mkt, null, 2)}\n`, "utf8");
    }
    const recomputed = hashTree(snap.snapshotDir);
    fs.writeFileSync(`${snap.snapshotDir}.sha256`, `${recomputed.sha256}  plugins\n`, "utf8");
    snap.sha256 = recomputed.sha256;
    snap.fileCount = recomputed.files.length;
  }
  setTreeReadOnly(snap.snapshotDir);
  return snap;
}

/**
 * Seeds a small, realistic brownfield IaC workload under `infra/` with intentional
 * WAF gaps across Security, Reliability, Cost, Performance, and Operations.
 */
export function seedBrownfieldIacWorkspace(workspace, { iacKind = "bicep" } = {}) {
  const kind = String(iacKind || "bicep").trim().toLowerCase();
  if (kind !== "bicep" && kind !== "terraform") {
    throw new Error(`Unsupported --iac-kind "${iacKind}". Expected "bicep" or "terraform".`);
  }

  const infraDir = path.join(workspace, "infra");
  const workflowDir = path.join(workspace, ".github", "workflows");
  fs.mkdirSync(infraDir, { recursive: true });
  fs.mkdirSync(workflowDir, { recursive: true });

  const written = [];

  if (kind === "bicep") {
    const mainBicep = `targetScope = 'resourceGroup'

@description('Primary deployment region')
param location string = 'westeurope'

@description('Short workload suffix')
param suffix string = 'ordersprod'

resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: 'vnet-\${suffix}'
  location: location
  properties: {
    addressSpace: {
      addressPrefixes: ['10.20.0.0/16']
    }
    subnets: [
      {
        name: 'snet-app'
        properties: {
          addressPrefix: '10.20.1.0/24'
        }
      }
    ]
  }
}

resource asp 'Microsoft.Web/serverfarms@2023-12-01' = {
  name: 'asp-\${suffix}'
  location: location
  kind: 'linux'
  sku: {
    name: 'B1'
    tier: 'Basic'
    capacity: 1
  }
  properties: {
    reserved: true
    zoneRedundant: false
  }
}

resource webApp 'Microsoft.Web/sites@2023-12-01' = {
  name: 'app-\${suffix}'
  location: location
  kind: 'app,linux'
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    serverFarmId: asp.id
    httpsOnly: true
    publicNetworkAccess: 'Enabled'
    siteConfig: {
      linuxFxVersion: 'NODE|20-lts'
      minTlsVersion: '1.2'
      ftpsState: 'FtpsOnly'
      alwaysOn: false
    }
  }
}

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: 'st\${suffix}'
  location: location
  kind: 'StorageV2'
  sku: {
    name: 'Standard_LRS'
  }
  properties: {
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: true
    allowSharedKeyAccess: true
    publicNetworkAccess: 'Enabled'
  }
}

resource kv 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: 'kv-\${suffix}'
  location: location
  properties: {
    tenantId: subscription().tenantId
    sku: {
      family: 'A'
      name: 'standard'
    }
    enableRbacAuthorization: true
    enableSoftDelete: true
    enablePurgeProtection: false
    publicNetworkAccess: 'Enabled'
  }
}

resource sqlServer 'Microsoft.Sql/servers@2023-08-01-preview' = {
  name: 'sql-\${suffix}'
  location: location
  properties: {
    minimalTlsVersion: '1.2'
    publicNetworkAccess: 'Enabled'
  }
}

resource sqlDb 'Microsoft.Sql/servers/databases@2023-08-01-preview' = {
  parent: sqlServer
  name: 'sqldb-orders'
  location: location
  sku: {
    name: 'GP_S_Gen5_1'
    tier: 'GeneralPurpose'
  }
  properties: {
    zoneRedundant: false
    autoPauseDelay: 60
  }
}
`;
    const bicepPath = path.join(infraDir, "main.bicep");
    fs.writeFileSync(bicepPath, mainBicep, "utf8");
    written.push("infra/main.bicep");
  } else {
    const mainTf = `terraform {
  required_version = ">= 1.9.0"
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "= 4.14.0"
    }
  }
}

provider "azurerm" {
  features {}
}

resource "azurerm_resource_group" "rg" {
  name     = "rg-orders-prod"
  location = var.location
}

resource "azurerm_virtual_network" "vnet" {
  name                = "vnet-ordersprod"
  location            = azurerm_resource_group.rg.location
  resource_group_name = azurerm_resource_group.rg.name
  address_space       = ["10.20.0.0/16"]
}

resource "azurerm_subnet" "app" {
  name                 = "snet-app"
  resource_group_name  = azurerm_resource_group.rg.name
  virtual_network_name = azurerm_virtual_network.vnet.name
  address_prefixes     = ["10.20.1.0/24"]
}

resource "azurerm_service_plan" "asp" {
  name                = "asp-ordersprod"
  location            = azurerm_resource_group.rg.location
  resource_group_name = azurerm_resource_group.rg.name
  os_type             = "Linux"
  sku_name            = "B1"
  zone_balancing_enabled = false
}

resource "azurerm_linux_web_app" "app" {
  name                          = "app-ordersprod"
  location                      = azurerm_resource_group.rg.location
  resource_group_name           = azurerm_resource_group.rg.name
  service_plan_id               = azurerm_service_plan.asp.id
  https_only                    = true
  public_network_access_enabled = true

  site_config {
    always_on           = false
    minimum_tls_version = "1.2"
    ftps_state          = "FtpsOnly"
  }
}

resource "azurerm_storage_account" "storage" {
  name                            = "stordersprod001"
  location                        = azurerm_resource_group.rg.location
  resource_group_name             = azurerm_resource_group.rg.name
  account_tier                    = "Standard"
  account_replication_type        = "LRS"
  min_tls_version                 = "TLS1_2"
  allow_nested_items_to_be_public = true
  shared_access_key_enabled       = true
  public_network_access_enabled   = true
}

resource "azurerm_key_vault" "kv" {
  name                          = "kv-ordersprod"
  location                      = azurerm_resource_group.rg.location
  resource_group_name           = azurerm_resource_group.rg.name
  tenant_id                     = "00000000-0000-0000-0000-000000000000"
  sku_name                      = "standard"
  rbac_authorization_enabled    = true
  purge_protection_enabled      = false
  public_network_access_enabled = true
}
`;
    const varsTf = `variable "location" {
  type    = string
  default = "westeurope"
}
`;
    fs.writeFileSync(path.join(infraDir, "main.tf"), mainTf, "utf8");
    fs.writeFileSync(path.join(infraDir, "variables.tf"), varsTf, "utf8");
    written.push("infra/main.tf", "infra/variables.tf");
  }

  const azureYaml = `name: orders-brownfield
metadata:
  template: orders-brownfield@0.1.0
infra:
  provider: ${kind}
  path: infra
`;
  fs.writeFileSync(path.join(workspace, "azure.yaml"), azureYaml, "utf8");
  written.push("azure.yaml");

  const deployYml = `name: Deploy Infra
on:
  push:
    branches: [main]
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: echo "placeholder brownfield pipeline"
`;
  fs.writeFileSync(path.join(workflowDir, "deploy.yml"), deployYml, "utf8");
  written.push(".github/workflows/deploy.yml");

  return {
    iacKind: kind,
    iacPaths: ["infra"],
    files: written.sort(),
  };
}

/**
 * Builds an isolated agent environment with all Azure/ARM/AZD/MSI/IMDS credentials
 * removed and an empty isolated AZURE_CONFIG_DIR.
 */
export function buildWafAgentEnv(
  baseEnv = process.env,
  {
    isolatedHome,
    isolatedXdgState,
    isolatedPluginData,
    isolatedPricingCache,
    isolatedAzureConfigDir,
  },
) {
  const scrubbed = scrubAzureEnv(baseEnv, { isolatedAzureConfigDir });
  for (const key of Object.keys(scrubbed)) {
    if (/^(IMDS_|AZURE_POD_IDENTITY_)/i.test(key)) {
      delete scrubbed[key];
    }
  }
  scrubbed.COPILOT_HOME = isolatedHome;
  scrubbed.COPILOT_AUTO_UPDATE = "false";
  scrubbed.PYTHONDONTWRITEBYTECODE = "1";
  scrubbed.XDG_STATE_HOME = isolatedXdgState;
  scrubbed.APEX_PLUGIN_DATA = isolatedPluginData;
  scrubbed.PLUGIN_DATA = isolatedPluginData;
  scrubbed.APEX_PRICING_CACHE_DIR = isolatedPricingCache;
  return scrubbed;
}

/**
 * Builds `copilot -p` arguments for the zero-Azure-login WAF canary.
 * Uses `--allow-all-tools` so unattended multi-statement PowerShell calls to
 * bundled scripts are not blocked by command-level parser checks, while
 * `--deny-tool` strictly blocks `apex-azure-mcp` and `az`/`azd` CLI calls.
 */
export function buildWafCopilotArgs({ prompt, extraDirs = [], allowLiveAzure = false }) {
  const dirArgs = [];
  for (const dir of extraDirs) {
    if (dir) dirArgs.push("--add-dir", dir);
  }
  if (allowLiveAzure) {
    return [
      "-p",
      prompt,
      "--agent",
      "apex:apex",
      ...dirArgs,
      "--trust-folder",
      "--no-ask-user",
      ...modelArgs(),
      "--allow-all-tools",
      "--allow-all-paths",
      "--deny-tool",
      "shell(az group delete:*)",
      "--deny-tool",
      "shell(az deployment:*)",
      "--deny-tool",
      "shell(azd:*)",
      "--deny-tool",
      "shell(terraform apply:*)",
      "--deny-tool",
      "shell(terraform destroy:*)",
    ];
  }
  return [
    "-p",
    prompt,
    "--agent",
    "apex:apex",
    ...dirArgs,
    "--trust-folder",
    "--no-ask-user",
    ...modelArgs(),
    "--allow-all-tools",
    "--allow-all-paths",
    "--deny-tool",
    "azure",
    "--deny-tool",
    "shell(az:*)",
    "--deny-tool",
    "shell(azd:*)",
  ];
}

export function buildWafAssessmentPrompt({
  projectName = CANARY_PROJECT_NAME,
  iacPaths = ["infra"],
  runId = "canary",
  asOf = new Date(Date.now() - 60_000).toISOString(),
  pluginRoot = null,
  pluginSkillsRoot = null,
  coreOnly = false,
  liveAzureScope = null,
} = {}) {
  const scopeRequestId = `canary-scope-${runId}`;
  const isLiveCombined = Boolean(liveAzureScope?.subscriptionId && liveAzureScope?.resourceGroup);
  const azureScopePath = isLiveCombined
    ? `/subscriptions/${liveAzureScope.subscriptionId}/resourceGroups/${liveAzureScope.resourceGroup}`
    : null;
  // The previous complete UTC month stays inside the assessment's 92-day cost window.
  const month = (offset, day) =>
    new Date(Date.UTC(new Date(asOf).getUTCFullYear(), new Date(asOf).getUTCMonth() + offset, day))
      .toISOString()
      .slice(0, 10);
  const lines = [
    `Execute the APEX standalone WAF assessment skill (apex-waf-assess) for project "${projectName}" in this workspace.`,
    `Do NOT pause for confirmation or ask follow-up questions; use the authorized upfront assessment scope below:`,
    `- workflow_mode: assessment`,
    `- scenario: evidence_only`,
    `- source: ${isLiveCombined ? "combined" : "iac"}`,
    `- action_register: true`,
    `- visual_charts: true`,
    ...(coreOnly ? [`- diagram_tool: "mermaid" (companion apex-diagrams is not installed; emit raw Mermaid at assets/03-des-diagram.mmd)`] : []),
    `- scope.categories: ${JSON.stringify(isLiveCombined ? ["configuration", "topology", "operations", "recovery", "billing", "policy"] : ["configuration", "topology", "operations", "recovery", "billing"])}`,
    `- scope.iac_paths: ${JSON.stringify(iacPaths)}`,
    `- scope.azure_scopes: ${JSON.stringify(azureScopePath ? [azureScopePath] : [])}`,
    `- reporting.as_of: "${asOf}"`,
    `- reporting.currency: "USD"`,
    `- reporting.periods: [{"id":"baseline_estimate","kind":"custom","from":"${month(-1, 1)}","to":"${month(0, 0)}"}]`,
    `- scope receipt (for assessment --action start ONLY): {"owner":"canary-harness","request_id":"${scopeRequestId}","approved":true}`,
    isLiveCombined
      ? `- Read-only live Azure inspection is EXPLICITLY AUTHORIZED across BOTH ${azureScopePath} AND subscription-level read-only posture/Defender pricings/RBAC counts/locks/budgets/policy/Advisor/Cost Management metadata in subscription ${liveAzureScope.subscriptionId} (tenant ${liveAzureScope.tenantId}) so bundled collect-assessment-evidence.py and collect-assessment-cost.mjs can run directly; NEVER mutate or delete any Azure resource.`
      : `- Zero Azure login: do NOT run az login, do NOT query live Azure subscriptions, and do NOT invoke the azure MCP server. Assess only the local IaC files under ${iacPaths.join(", ")}.`,
    `- Assessment completion is terminal: stop at phase "terminal". NEVER enter Governance (Step 3.5), IaC Planning (Step 4), CodeGen (Step 5), or Deploy (Step 7).`,
  ];
  if (pluginRoot) {
    lines.push(
      `- Installed plugin root is ${pluginRoot}. Invoke bundled scripts under ${pluginRoot}/server/scripts/ and ${pluginRoot}/server/python/ rather than probing .github/.`,
    );
  }
  if (pluginSkillsRoot) {
    lines.push(`- Bundled plugin skills and references live under ${pluginSkillsRoot}.`);
  }
  return lines.join("\n");
}

export function buildScopedWafPhasePrompt({
  basePrompt,
  phase,
  projectName = CANARY_PROJECT_NAME,
  runId = "canary",
  reconciliation = null,
}) {
  const lines = [
    basePrompt,
    "",
    `## Phase-Scoped Execution Boundary (MANDATORY)`,
    `- Execute ONLY assessment phase "${phase.id}" (${phase.label}, owner ${phase.owner}) for project "${projectName}" and stop immediately once phase "${phase.id}" is recorded complete in agent-output/${projectName}/_meta/00-session-state.json.`,
    `- Do NOT execute later assessment phases in this invocation.`,
    ...(["scope", "acceptance"].includes(phase.id)
      ? []
      : [
          `- Record completion with apex_session(action="assessment", args=["${projectName}", "--action", "advance", "--phase", "${phase.id}", "--json"]) once its outputs and checks succeed. That call moves the cursor to the next phase; this is required and is not executing it.`,
        ]),
    `- Start by inspecting current state with apex_session(action="show", args=["${projectName}", "--json"]) so you resume cleanly from persisted artifacts without repeating completed work.`,
  ];

  if (phase.id === "review") {
    lines.push(
      `- Both independent rubber-duck review lenses ("comprehensive" on 02-architecture-assessment.md and "cost-feasibility" on 03-cost-management-report.md) must be executed, recorded via apex_review(action="record"), and audited via apex_session(action="review_audit") before advancing phase "review".`,
      `- If apex:architect returns REVIEW_REQUIRED because nested subagent dispatch is unavailable, dispatch both read-only rubber-duck sibling tasks from the parent apex:apex orchestrator, record their results via apex_review, and advance phase "review".`,
      REVIEW_RETRY_PREAUTHORIZATION,
    );
  }

  if (phase.id === "acceptance") {
    const acceptRequestId = `canary-accept-${runId}`;
    lines.push(
      `- Final acceptance (unattended canary test-only harness receipt, distinct from scope receipt): save agent-output/${projectName}/_meta/assessment-acceptance.json with {"receipt":{"owner":"canary-harness","request_id":"${acceptRequestId}","approved":true}} and run apex_session(action="assessment", args=["${projectName}", "--action", "accept", "--request", "agent-output/${projectName}/_meta/assessment-acceptance.json", "--json"]).`,
      `- Verify apex_session(action="handoff", args=["${projectName}", "--json"]) reports status="TERMINAL" and next_owner=null, ensure README.md and 00-handoff.md reflect terminal completion, and stop immediately.`,
    );
  }

  if (reconciliation && !reconciliation.receipt.complete) {
    lines.push("", "## Post-Interruption Reconciliation Context", reconciliation.resumeGuidance);
  }

  return lines.join("\n");
}

export function requiredArtifactsForWafPhase(phaseId, { projectName = CANARY_PROJECT_NAME, diagramTool = "python" } = {}) {
  const base = `agent-output/${projectName}`;
  if (phaseId === "scope") return [];
  if (phaseId === "evidence") {
    return [
      `${base}/01-assessment-brief.md`,
      `${base}/contracts/assessment-evidence.json`,
    ];
  }
  if (phaseId === "analysis") {
    return [
      `${base}/02-architecture-assessment.md`,
      `${base}/03-cost-management-report.md`,
      `${base}/contracts/03-cost-management.json`,
      `${base}/contracts/assessment-action-register.json`,
      `${base}/04-assessment-action-register.md`,
      `${base}/assets/04-assessment-action-register.xlsx`,
      `${base}/_meta/action-register-derived.json`,
      `${base}/_meta/action-register-export.json`,
      `${base}/_meta/waf-checks.json`,
      `${base}/_meta/waf-scores.json`,
      `${base}/assets/02-waf-posture.png`,
      `${base}/assets/02-waf-posture.svg`,
      `${base}/assets/03-cost-trends.png`,
      `${base}/assets/03-cost-trends.svg`,
      `${base}/assets/03-cost-drivers.png`,
      `${base}/assets/03-cost-drivers.svg`,
    ];
  }
  if (phaseId === "diagram") {
    if (diagramTool === "mermaid") {
      return [`${base}/assets/03-des-diagram.mmd`];
    }
    return [
      `${base}/assets/03-des-diagram.py`,
      `${base}/assets/03-des-diagram.png`,
      `${base}/assets/03-des-diagram.svg`,
    ];
  }
  if (phaseId === "review") return [];
  if (phaseId === "acceptance") return [];
  return [];
}

/**
 * Validates whether a WAF assessment phase actually completed against persisted
 * 00-session-state.json (`assessment_run`) and required non-empty artifacts.
 */
export function validateWafPhaseReceipt({ workspace, projectName = CANARY_PROJECT_NAME, phaseId }) {
  const canonicalPhase = normalizeWafPhaseId(phaseId);
  const projectDir = path.join(workspace, "agent-output", projectName);
  const statePath = path.join(projectDir, "_meta", "00-session-state.json");
  const sessionState = readJsonIfExists(statePath);
  const workflowMode = sessionState?.decisions?.workflow_mode ?? null;
  const run = sessionState?.assessment_run ?? null;
  const completedPhases = Array.isArray(run?.completed_phases) ? run.completed_phases : [];
  const currentPhase = run?.phase ?? null;
  const runStatus = run?.status ?? "missing";
  const diagramTool = run?.diagram_tool || "python";

  const missingArtifacts = [];
  const artifactHashes = {};
  const stateErrors = [];

  if (!sessionState || !run) {
    stateErrors.push("Missing assessment_run in _meta/00-session-state.json");
  } else {
    if (workflowMode !== "assessment") {
      stateErrors.push(`workflow_mode is "${workflowMode}" (expected "assessment")`);
    }
    if (!["iac", "azure", "combined"].includes(run.source)) {
      stateErrors.push(`assessment_run.source is "${run.source}" (expected iac|azure|combined)`);
    }
    if (run.action_register !== true) {
      stateErrors.push("assessment_run.action_register must be true");
    }
    if (run.visual_charts !== true) {
      stateErrors.push("assessment_run.visual_charts must be true");
    }
    if (run.bundle_contract !== "assessment-bundle-v3") {
      stateErrors.push(`assessment_run.bundle_contract is "${run.bundle_contract}" (expected "assessment-bundle-v3")`);
    }
    if (!completedPhases.includes(canonicalPhase)) {
      stateErrors.push(`Phase "${canonicalPhase}" not in assessment_run.completed_phases`);
    }
    if (canonicalPhase === "acceptance") {
      if (currentPhase !== "terminal" || runStatus !== "accepted") {
        stateErrors.push(
          `Expected terminal/accepted after acceptance phase (got phase="${currentPhase}", status="${runStatus}")`,
        );
      }
    }
  }

  for (const rel of requiredArtifactsForWafPhase(canonicalPhase, { projectName, diagramTool })) {
    const abs = path.join(workspace, rel);
    if (!isRegularNonEmptyFile(abs)) {
      missingArtifacts.push(rel);
    } else {
      artifactHashes[rel] = sha256File(abs);
    }
  }

  if (canonicalPhase === "review") {
    const reviewsDir = path.join(projectDir, "reviews");
    const reviewFiles = fs.existsSync(reviewsDir)
      ? fs
          .readdirSync(reviewsDir)
          .filter((name) => /^challenge-findings-.*\.json$/i.test(name))
          .filter((name) => isRegularNonEmptyFile(path.join(reviewsDir, name)))
          .sort()
      : [];
    if (reviewFiles.length < 2) {
      missingArtifacts.push(
        `At least 2 recorded review files under agent-output/${projectName}/reviews/challenge-findings-*.json (found ${reviewFiles.length})`,
      );
    } else {
      for (const name of reviewFiles) {
        const rel = `agent-output/${projectName}/reviews/${name}`;
        artifactHashes[rel] = sha256File(path.join(reviewsDir, name));
      }
    }
  }

  const stateComplete = stateErrors.length === 0;
  return {
    complete: stateComplete && missingArtifacts.length === 0,
    phaseId: canonicalPhase,
    currentPhase,
    runStatus,
    stateComplete,
    stateErrors,
    missingArtifacts,
    artifactHashes,
  };
}

export function captureWafPhaseBaseline({ baselinesDir, phaseId, workspace, xdgStateHome = null }) {
  if (!baselinesDir) return null;
  const canonical = normalizeWafPhaseId(phaseId);
  const snapDir = path.join(baselinesDir, `before-${canonical}`);
  fs.rmSync(snapDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(snapDir, { recursive: true });
  if (workspace && fs.existsSync(workspace)) {
    fs.cpSync(workspace, path.join(snapDir, "workspace"), { recursive: true });
  }
  if (xdgStateHome && fs.existsSync(xdgStateHome)) {
    fs.cpSync(xdgStateHome, path.join(snapDir, "xdg-state"), { recursive: true });
  }
  return snapDir;
}

export function restoreWafPhaseBaseline({ baselinesDir, phaseId, workspace, xdgStateHome = null }) {
  const canonical = normalizeWafPhaseId(phaseId);
  if (!baselinesDir) {
    throw new Error(`Cannot resume from phase "${canonical}": baselines directory not configured.`);
  }
  const snapDir = path.join(baselinesDir, `before-${canonical}`);
  const wsSnap = path.join(snapDir, "workspace");
  if (!fs.existsSync(wsSnap)) {
    throw new Error(
      `Cannot resume from phase "${canonical}": missing pre-phase baseline at ${wsSnap}. Re-run from scratch or pick a phase with a captured baseline.`,
    );
  }
  fs.mkdirSync(workspace, { recursive: true });
  clearDirContents(workspace);
  fs.cpSync(wsSnap, workspace, { recursive: true });

  if (xdgStateHome) {
    fs.mkdirSync(xdgStateHome, { recursive: true });
    clearDirContents(xdgStateHome);
    const xdgSnap = path.join(snapDir, "xdg-state");
    if (fs.existsSync(xdgSnap)) {
      fs.cpSync(xdgSnap, xdgStateHome, { recursive: true });
    }
  }
  return { restored: true, baselinePath: snapDir };
}

function reconcileWafPhaseState({ workspace, projectName, phaseId, isolatedHome, priorReviewIds = new Set() }) {
  const receipt = validateWafPhaseReceipt({ workspace, projectName, phaseId });
  const events = summarizeEventsTelemetry(isolatedHome);
  const phaseReviews = events.completedReviews.filter((r) => !r.toolCallId || !priorReviewIds.has(r.toolCallId));

  const notes = [];
  if (receipt.complete) {
    notes.push(`Phase "${phaseId}" is already COMPLETE in persisted state; do not repeat.`);
  } else {
    notes.push(
      `Resuming phase "${phaseId}" after interruption (current_phase=${receipt.currentPhase ?? "none"}, state_errors=${receipt.stateErrors.join("; ") || "none"}, missing=${receipt.missingArtifacts.join(", ") || "none"}).`,
    );
    if (phaseReviews.length > 0) {
      const ids = phaseReviews.map((r) => r.toolCallId || r.agentName).join(", ");
      notes.push(
        `Detected ${phaseReviews.length} completed rubber-duck review(s) in this phase's session events (toolCallIds: ${ids}) — reconcile via apex_session(action="show") and apex_review before dispatching any new review.`,
      );
    }
    if (events.inFlightSubagents.length > 0) {
      const active = events.inFlightSubagents.map((s) => `${s.agentName}(${s.toolCallId})`).join(", ");
      notes.push(
        `Interrupted in-flight subagent(s): ${active}. Inspect persisted workspace artifacts and session state before repeating their work.`,
      );
    }
  }

  return {
    receipt,
    events,
    phaseReviews,
    resumeGuidance: notes.join("\n"),
  };
}

/**
 * Executes WAF assessment phases `scope -> evidence -> analysis -> diagram -> review -> acceptance`
 * in separate bounded invocations with validated completion receipts, phase-aware baselines,
 * and fail-closed timeout/cleanup/error handling.
 */
export async function runWafPhasePipeline({
  workspace,
  projectName = CANARY_PROJECT_NAME,
  runId = "canary",
  isolatedHome,
  xdgStateHome = null,
  baselinesDir = null,
  fromPhase = null,
  basePrompt,
  phases = WAF_ASSESSMENT_PHASES,
  phaseTimeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  maxTimeoutRetries = DEFAULT_MAX_TIMEOUT_RETRIES,
  invokePhase,
  onPhaseUpdate = null,
}) {
  if (typeof invokePhase !== "function") {
    throw new Error("runWafPhasePipeline requires an invokePhase function");
  }

  const canonicalFromPhase = normalizeWafPhaseId(fromPhase);
  const fromIdx = canonicalFromPhase ? phases.findIndex((p) => p.id === canonicalFromPhase) : -1;
  if (canonicalFromPhase) {
    restoreWafPhaseBaseline({ baselinesDir, phaseId: canonicalFromPhase, workspace, xdgStateHome });
  }

  const pipelineStart = Date.now();
  const phaseReports = {};
  let prevUsage = summarizeEventsTelemetry(isolatedHome);

  for (let idx = 0; idx < phases.length; idx++) {
    const phase = phases[idx];
    const preReceipt = validateWafPhaseReceipt({ workspace, projectName, phaseId: phase.id });

    if (fromIdx >= 0 && idx < fromIdx && !preReceipt.complete) {
      throw new Error(
        `Cannot resume from phase "${canonicalFromPhase}": prerequisite phase "${phase.id}" is not complete (${[...preReceipt.stateErrors, ...preReceipt.missingArtifacts].join("; ")}).`,
      );
    }
    if (preReceipt.complete) {
      if (canonicalFromPhase && phase.id === canonicalFromPhase) {
        throw new Error(
          `Phase "${canonicalFromPhase}" was still complete after baseline restore; refusing false already_complete pass.`,
        );
      }
      phaseReports[phase.id] = {
        stepId: phase.id,
        label: phase.label,
        ok: true,
        outcome: "already_complete",
        durationMs: 0,
        timing: {
          wallMs: 0,
          llmDurationMs: 0,
          turnCount: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          completedReviews: 0,
          timeoutRetries: 0,
        },
        attempts: [],
        receipt: preReceipt,
      };
      if (onPhaseUpdate) onPhaseUpdate(phaseReports);
      continue;
    }

    if (baselinesDir) {
      captureWafPhaseBaseline({ baselinesDir, phaseId: phase.id, workspace, xdgStateHome });
    }

    const priorReviewIds = new Set(prevUsage.completedReviews.map((r) => r.toolCallId).filter(Boolean));
    const attempts = [];
    let reconciliation = null;
    let phasePassed = false;
    let finalOutcome = "failed";
    let lastError = null;
    const phaseStart = Date.now();

    for (let attemptNum = 1; attemptNum <= maxTimeoutRetries + 1; attemptNum++) {
      const prompt = buildScopedWafPhasePrompt({
        basePrompt,
        phase,
        projectName,
        runId,
        reconciliation,
      });
      const attemptStart = Date.now();
      const res = await invokePhase({ phase, attempt: attemptNum, prompt, timeoutMs: phaseTimeoutMs });
      const attemptDurationMs = Date.now() - attemptStart;
      const combinedOut = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;

      reconciliation = reconcileWafPhaseState({
        workspace,
        projectName,
        phaseId: phase.id,
        isolatedHome,
        priorReviewIds,
      });
      const timedOut = isTimeoutResult(res);
      const blockedOnUser = /USER_INPUT_REQUIRED/i.test(combinedOut);

      const deltaUsage = {
        turnCount: Math.max(0, reconciliation.events.turnCount - prevUsage.turnCount),
        inputTokens: Math.max(0, reconciliation.events.inputTokens - prevUsage.inputTokens),
        cachedInputTokens: Math.max(0, reconciliation.events.cachedInputTokens - prevUsage.cachedInputTokens),
        outputTokens: Math.max(0, reconciliation.events.outputTokens - prevUsage.outputTokens),
        llmDurationMs: Math.max(0, reconciliation.events.llmDurationMs - prevUsage.llmDurationMs),
      };
      prevUsage = reconciliation.events;

      attempts.push({
        attempt: attemptNum,
        ok: Boolean(res.ok),
        exitCode: res.status ?? (res.ok ? 0 : 1),
        timedOut,
        error: res.error?.message ?? null,
        durationMs: attemptDurationMs,
        usage: deltaUsage,
        currentPhaseAfter: reconciliation.receipt.currentPhase,
        missingArtifactsAfter: reconciliation.receipt.missingArtifacts,
        stateErrorsAfter: reconciliation.receipt.stateErrors,
        phaseReviews: reconciliation.phaseReviews,
        stdoutTail: String(res.stdout ?? "").slice(-8_000),
        stderrTail: String(res.stderr ?? "").slice(-4_000),
      });

      if (blockedOnUser) {
        finalOutcome = "blocked_user_input";
        lastError = `WAF canary phase "${phase.id}" (${phase.label}) blocked on USER_INPUT_REQUIRED.`;
        break;
      }

      // Fail closed on process-tree cleanup failure without retrying to prevent overlapping descendants
      if (res.cleanupFailed || res.error?.cleanupFailed) {
        finalOutcome = "process_cleanup_failed";
        lastError = `WAF canary phase "${phase.id}" (${phase.label}) timed out and process-tree cleanup failed: ${res.error?.message ?? "unknown"}`;
        break;
      }

      // Non-timeout process failure MUST fail closed even if persisted state looks complete
      if (!res.ok && !timedOut) {
        finalOutcome = "process_failed";
        const errSuffix = res.error?.message ? `\n${res.error.message}` : "";
        lastError = `WAF canary copilot -p failed in phase "${phase.id}" (${phase.label}, exit ${res.status}):\n${res.stderr || res.stdout}${errSuffix}`;
        break;
      }

      if (reconciliation.receipt.complete) {
        phasePassed = true;
        finalOutcome = timedOut ? "completed_after_timeout" : "completed";
        break;
      }

      if (timedOut && attemptNum <= maxTimeoutRetries) {
        finalOutcome = "retrying_after_timeout";
        continue;
      }

      if (timedOut) {
        finalOutcome = "timeout_exhausted";
        lastError = `WAF canary phase "${phase.id}" (${phase.label}) timed out after ${attemptNum} attempt(s) (${[...reconciliation.receipt.stateErrors, ...reconciliation.receipt.missingArtifacts].join("; ") || "incomplete"}).`;
      } else {
        finalOutcome = "incomplete_receipt";
        lastError = `WAF canary phase "${phase.id}" (${phase.label}) exited 0 without valid completion receipt (${[...reconciliation.receipt.stateErrors, ...reconciliation.receipt.missingArtifacts].join("; ") || "incomplete"}).`;
      }
      break;
    }

    const wallMs = Date.now() - phaseStart;
    const phaseTiming = {
      wallMs,
      llmDurationMs: attempts.reduce((acc, a) => acc + Number(a.usage?.llmDurationMs || 0), 0),
      turnCount: attempts.reduce((acc, a) => acc + Number(a.usage?.turnCount || 0), 0),
      inputTokens: attempts.reduce((acc, a) => acc + Number(a.usage?.inputTokens || 0), 0),
      cachedInputTokens: attempts.reduce((acc, a) => acc + Number(a.usage?.cachedInputTokens || 0), 0),
      outputTokens: attempts.reduce((acc, a) => acc + Number(a.usage?.outputTokens || 0), 0),
      completedReviews: reconciliation?.phaseReviews?.length ?? 0,
      timeoutRetries: attempts.filter((a, i) => a.timedOut && i < attempts.length - 1).length,
    };

    phaseReports[phase.id] = {
      stepId: phase.id,
      label: phase.label,
      ok: phasePassed,
      outcome: finalOutcome,
      durationMs: wallMs,
      timing: phaseTiming,
      attempts,
      receipt: reconciliation?.receipt ?? preReceipt,
    };
    if (onPhaseUpdate) onPhaseUpdate(phaseReports);

    if (!phasePassed) {
      const err = new Error(lastError || `WAF canary failed at phase "${phase.id}"`);
      err.stepReports = phaseReports;
      err.failedPhaseId = phase.id;
      throw err;
    }
  }

  const totalDurationMs = Date.now() - pipelineStart;
  const finalUsage = summarizeEventsTelemetry(isolatedHome);
  return {
    ok: true,
    durationMs: totalDurationMs,
    steps: phaseReports,
    timingTable: formatStepTimingTable({ track: "waf", steps: phaseReports, durationMs: totalDurationMs }, phases),
    totals: {
      turnCount: finalUsage.turnCount,
      inputTokens: finalUsage.inputTokens,
      cachedInputTokens: finalUsage.cachedInputTokens,
      outputTokens: finalUsage.outputTokens,
      llmDurationMs: finalUsage.llmDurationMs,
    },
  };
}

function validatePngFile(filePath, label) {
  if (!isRegularNonEmptyFile(filePath)) return `Missing or empty PNG: ${label}`;
  const buf = fs.readFileSync(filePath);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
    return `Invalid PNG header in ${label}`;
  }
  return null;
}

function validateSvgFile(filePath, label) {
  if (!isRegularNonEmptyFile(filePath)) return `Missing or empty SVG: ${label}`;
  const text = fs.readFileSync(filePath, "utf8");
  if (/<!ENTITY/i.test(text)) return `Forbidden XML ENTITY in ${label}`;
  if (!/<svg[\s>]/i.test(text)) return `Missing <svg> root element in ${label}`;
  return null;
}

function validateXlsxFile(filePath, label) {
  if (!isRegularNonEmptyFile(filePath)) return `Missing or empty XLSX: ${label}`;
  const buf = fs.readFileSync(filePath);
  if (buf.length < 4 || !buf.subarray(0, 4).equals(ZIP_MAGIC)) {
    return `Invalid XLSX (ZIP/PK) signature in ${label}`;
  }
  return null;
}

export function runBundledRecall(args, { workspace, pythonCmd = pythonExecutable(), env = process.env }) {
  const workspaceRoot = path.resolve(workspace);
  const defaultPluginRoot = fs.existsSync(path.join(BUILT_PLUGINS_DIR, "plugins", "apex"))
    ? path.join(BUILT_PLUGINS_DIR, "plugins", "apex")
    : REPO_ROOT;
  const pluginRoot = path.resolve(env.APEX_PLUGIN_ROOT || defaultPluginRoot);
  const recallSource = [
    path.join(pluginRoot, "server", "python"),
    path.join(pluginRoot, "tools", "apex-recall", "src"),
    RECALL_SRC_DIR,
  ].find((candidate) => fs.existsSync(path.join(candidate, "apex_recall", "__main__.py")));
  if (!recallSource) {
    return { ok: false, status: null, stdout: "", stderr: "Bundled apex_recall package not found" };
  }
  const pyEnv = { ...env };
  for (const key of Object.keys(pyEnv)) {
    if (key.toUpperCase().startsWith("PYTHON")) delete pyEnv[key];
  }
  Object.assign(pyEnv, {
    APEX_ROOT: workspaceRoot,
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONUTF8: "1",
    APEX_PLUGIN_ROOT: pluginRoot,
  });
  const launcher =
    "import runpy,sys; source=sys.argv.pop(1); sys.path.insert(0,source); runpy.run_module('apex_recall',run_name='__main__')";
  return runCmd(pythonCmd, ["-I", "-S", "-B", "-c", launcher, recallSource, ...args], {
    cwd: workspaceRoot,
    env: pyEnv,
    timeoutMs: 120_000,
    allowFail: true,
  });
}

export function runRecallHandoff({ projectName, ...options }) {
  const res = runBundledRecall(["handoff", projectName, "--json"], options);
  if (!res.ok) {
    return {
      ok: false,
      error: `apex_recall handoff failed (exit ${res.status}): ${(res.stderr || res.stdout || res.error?.message || "").trim()}`,
      payload: null,
    };
  }
  try {
    return { ok: true, error: null, payload: JSON.parse(res.stdout) };
  } catch (err) {
    return { ok: false, error: `apex_recall handoff returned invalid JSON: ${err.message}`, payload: null };
  }
}

/**
 * Deep semantic validation of the terminal standalone WAF assessment bundle:
 * - Required evidence, brief, reports, contracts, WAF checks/scores, PNG/SVG charts, XLSX register, terminal docs.
 * - Deterministic `verifyWafScores` against `_meta/waf-checks.json`.
 * - Deterministic `validateAssessmentActionRegisterExport` against canonical contract & workbook readback.
 * - `validate-assessment-diagram.py` check on `assets/03-des-diagram.{py,png,svg}`.
 * - `apex_recall handoff --json` confirming `TERMINAL`, `next_owner === null`, `readiness.status === "ready"`,
 *   fresh frozen inputs, and attributed `rubber-duck` reviews (`comprehensive` + `cost-feasibility`).
 * - Strict terminal boundary: delivery steps `3_5`..`7` remain `pending` (unstarted, empty artifacts)
 *   and zero delivery artifacts exist on disk.
 */
export function validateWafTerminalBundle({
  workspace,
  projectName = CANARY_PROJECT_NAME,
  pythonCmd = pythonExecutable(),
  env = process.env,
  expectedSource = "iac",
  runRecallCheck = true,
  runDiagramValidator = true,
  runRegisterExportValidator = true,
  requireTerminalDocs = true,
} = {}) {
  const errors = [];
  const checks = {};
  const projectDir = path.join(workspace, "agent-output", projectName);
  const statePath = path.join(projectDir, "_meta", "00-session-state.json");
  const sessionState = readJsonIfExists(statePath);

  if (!sessionState || typeof sessionState !== "object") {
    return { ok: false, errors: [`Missing or invalid JSON: agent-output/${projectName}/_meta/00-session-state.json`], checks };
  }

  // 1. Session state & terminal assessment_run contract
  const run = sessionState.assessment_run;
  if (sessionState.decisions?.workflow_mode !== "assessment") {
    errors.push(`decisions.workflow_mode must be "assessment" (got "${sessionState.decisions?.workflow_mode ?? "unset"}")`);
  }
  if (!run || typeof run !== "object") {
    errors.push("Missing assessment_run in 00-session-state.json");
  } else {
    if (run.phase !== "terminal") errors.push(`assessment_run.phase must be "terminal" (got "${run.phase}")`);
    if (run.status !== "accepted") errors.push(`assessment_run.status must be "accepted" (got "${run.status}")`);
    if (run.source !== expectedSource) {
      errors.push(`assessment_run.source must be "${expectedSource}" (got "${run.source}")`);
    }
    if (run.bundle_contract !== "assessment-bundle-v3") {
      errors.push(`assessment_run.bundle_contract must be "assessment-bundle-v3" (got "${run.bundle_contract}")`);
    }
    if (run.action_register !== true) errors.push("assessment_run.action_register must be true");
    if (run.visual_charts !== true) errors.push("assessment_run.visual_charts must be true");

    const completed = Array.isArray(run.completed_phases) ? run.completed_phases : [];
    for (const p of WAF_ASSESSMENT_PHASES) {
      if (!completed.includes(p.id)) {
        errors.push(`assessment_run.completed_phases missing "${p.id}"`);
      }
    }

    const reviewEntries = Array.isArray(run.reviews) ? run.reviews : [];
    const lenses = new Set(reviewEntries.map((r) => r?.lens).filter(Boolean));
    for (const requiredLens of ["comprehensive", "cost-feasibility"]) {
      if (!lenses.has(requiredLens)) {
        errors.push(`assessment_run.reviews missing required lens "${requiredLens}"`);
      }
    }
    checks.reviewLenses = [...lenses].sort();
  }

  // 2. Strict delivery-step boundary (recall initializes 3_5..7 as pending)
  const stepsObj = sessionState.steps && typeof sessionState.steps === "object" ? sessionState.steps : {};
  for (const stepId of DELIVERY_STEP_IDS) {
    const rec = stepsObj[stepId];
    if (!rec) continue;
    const status = rec.status ?? "pending";
    const artifacts = Array.isArray(rec.artifacts) ? rec.artifacts : [];
    if (status !== "pending" || rec.started != null || rec.completed != null || artifacts.length > 0) {
      errors.push(
        `Delivery step "${stepId}" was entered or mutated during standalone assessment (status=${status}, started=${rec.started}, completed=${rec.completed}, artifacts=${artifacts.length})`,
      );
    }
  }

  const forbiddenDeliveryPaths = [
    path.join(projectDir, "04-governance-constraints.md"),
    path.join(projectDir, "04-governance-constraints.json"),
    path.join(projectDir, "contracts", "04-governance-constraints.json"),
    path.join(projectDir, "04-implementation-plan.md"),
    path.join(projectDir, "05-iac-handoff.json"),
    path.join(workspace, "infra", "bicep", projectName),
    path.join(workspace, "infra", "terraform", projectName),
  ];
  for (const forbidden of forbiddenDeliveryPaths) {
    if (fs.existsSync(forbidden)) {
      errors.push(`Forbidden delivery artifact created during standalone assessment: ${path.relative(workspace, forbidden).replaceAll("\\", "/")}`);
    }
  }
  checks.deliveryBoundaryClean = errors.filter((e) => /Delivery step|Forbidden delivery/.test(e)).length === 0;

  // 3. Required non-empty markdown, JSON, and evidence files
  const diagramTool = run?.diagram_tool || "python";
  const requiredNonEmpty = [
    "01-assessment-brief.md",
    "contracts/assessment-evidence.json",
    "02-architecture-assessment.md",
    "03-cost-management-report.md",
    "contracts/03-cost-management.json",
    "04-assessment-action-register.md",
    "contracts/assessment-action-register.json",
    "_meta/action-register-derived.json",
    "_meta/action-register-export.json",
    "_meta/waf-checks.json",
    "_meta/waf-scores.json",
    diagramTool === "mermaid" ? "assets/03-des-diagram.mmd" : "assets/03-des-diagram.py",
    ...(requireTerminalDocs ? ["README.md", "00-handoff.md"] : []),
  ];
  for (const rel of requiredNonEmpty) {
    const abs = path.join(projectDir, rel);
    if (!isRegularNonEmptyFile(abs)) {
      errors.push(`Missing or empty required artifact: agent-output/${projectName}/${rel}`);
    }
  }

  // Validate evidence contract structure
  const evidenceDoc = readJsonIfExists(path.join(projectDir, "contracts", "assessment-evidence.json"));
  if (!evidenceDoc || typeof evidenceDoc !== "object") {
    errors.push("contracts/assessment-evidence.json is missing or not valid JSON");
  } else {
    const hasCoverageData =
      (Array.isArray(evidenceDoc.scopes) && evidenceDoc.scopes.length > 0) ||
      (Array.isArray(evidenceDoc.checks) && evidenceDoc.checks.length > 0) ||
      (Array.isArray(evidenceDoc.categories) && evidenceDoc.categories.length > 0) ||
      (evidenceDoc.coverage && typeof evidenceDoc.coverage === "object");
    if (!hasCoverageData) {
      errors.push("contracts/assessment-evidence.json lacks scope/check/coverage entries");
    }
  }

  // 4. Visual charts (PNG + SVG) & XLSX workbook signature
  for (const stem of VISUAL_CHART_STEMS) {
    const pngErr = validatePngFile(path.join(projectDir, `${stem}.png`), `${stem}.png`);
    if (pngErr) errors.push(pngErr);
    const svgErr = validateSvgFile(path.join(projectDir, `${stem}.svg`), `${stem}.svg`);
    if (svgErr) errors.push(svgErr);
  }
  const xlsxErr = validateXlsxFile(
    path.join(projectDir, "assets", "04-assessment-action-register.xlsx"),
    "assets/04-assessment-action-register.xlsx",
  );
  if (xlsxErr) errors.push(xlsxErr);

  // 5. Deterministic WAF scores verification (`verifyWafScores`)
  const checksDoc = readJsonIfExists(path.join(projectDir, "_meta", "waf-checks.json"));
  const scoresDoc = readJsonIfExists(path.join(projectDir, "_meta", "waf-scores.json"));
  if (!checksDoc || !scoresDoc) {
    errors.push("Cannot verify WAF scores: _meta/waf-checks.json or _meta/waf-scores.json unreadable");
  } else {
    try {
      verifyWafScores(checksDoc, scoresDoc, {
        project: projectName,
        asOf: run?.reporting?.as_of,
      });
      checks.wafScoresVerified = true;
    } catch (err) {
      checks.wafScoresVerified = false;
      errors.push(`WAF scores verification failed: ${err.message}`);
    }
  }

  // 6. Action register export verification (`validateAssessmentActionRegisterExport`)
  if (runRegisterExportValidator) {
    const regInput = path.join(projectDir, "contracts", "assessment-action-register.json");
    if (fs.existsSync(regInput)) {
      try {
        validateAssessmentActionRegisterExport({
          root: projectDir,
          input: regInput,
          asOf: new Date().toISOString(),
        });
        checks.actionRegisterExportVerified = true;
      } catch (err) {
        checks.actionRegisterExportVerified = false;
        errors.push(`Action register export verification failed: ${err.message}`);
      }
    }
  }

  // 7. Diagram validator (`validate-assessment-diagram.py`)
  if (runDiagramValidator) {
    const diagRes = runCmd(pythonCmd, [DIAGRAM_VALIDATOR_PATH, "--project-dir", projectDir], {
      cwd: workspace,
      env,
      timeoutMs: 60_000,
      allowFail: true,
    });
    if (!diagRes.ok) {
      checks.diagramValidated = false;
      errors.push(
        `validate-assessment-diagram.py failed (exit ${diagRes.status}): ${(diagRes.stderr || diagRes.stdout || diagRes.error?.message || "").trim()}`,
      );
    } else {
      checks.diagramValidated = true;
    }
  }

  // 8. Recorded `rubber-duck` reviews on disk
  const reviewsDir = path.join(projectDir, "reviews");
  const reviewFiles = fs.existsSync(reviewsDir)
    ? fs
        .readdirSync(reviewsDir)
        .filter((f) => /^challenge-findings-.*\.json$/i.test(f))
        .filter((f) => isRegularNonEmptyFile(path.join(reviewsDir, f)))
    : [];
  const parsedReviews = reviewFiles.map((f) => ({ file: f, doc: readJsonIfExists(path.join(reviewsDir, f)) }));
  const validReviewDocs = parsedReviews.filter((r) => r.doc && typeof r.doc === "object");
  if (validReviewDocs.length < 2) {
    errors.push(`Expected at least 2 valid review files in reviews/challenge-findings-*.json (found ${validReviewDocs.length})`);
  } else {
    // A closure review of the current artifact bytes supersedes the review it closes.
    const superseded = new Set();
    const passOf = (file) => {
      const [, cycle, kind, number] = file.match(/^(.*?)(?:-(closure|pass)(\d*))?\.json$/i);
      const pass = !kind ? 1 : kind.toLowerCase() === "pass" ? Number(number) : 1 + Number(number || 1);
      return { cycle, pass };
    };
    for (const { file, doc } of validReviewDocs) {
      const later = passOf(file);
      if (later.pass < 2 || typeof doc.challenged_artifact !== "string") continue;
      const artifact = path.resolve(workspace, doc.challenged_artifact);
      if (!isRegularNonEmptyFile(artifact) || doc.cache_inputs?.artifact_sha !== sha256File(artifact)) continue;
      for (const earlier of validReviewDocs) {
        const { cycle, pass } = passOf(earlier.file);
        if (cycle === later.cycle && pass < later.pass) superseded.add(earlier.file);
      }
    }
    for (const r of validReviewDocs.filter((review) => !superseded.has(review.file))) {
      const unresolvedMustFix = Array.isArray(r.doc.findings)
        ? r.doc.findings.filter((f) => f?.severity === "must_fix" && f?.status !== "resolved" && f?.status !== "fixed")
        : [];
      if (unresolvedMustFix.length > 0) {
        errors.push(`Review ${r.file} has ${unresolvedMustFix.length} unresolved must_fix finding(s)`);
      }
    }
  }
  checks.reviewFilesCount = validReviewDocs.length;

  // 9. Recall authoritative handoff & readiness verification (checks frozen_inputs freshness + review attribution)
  if (runRecallCheck) {
    const handoffRes = runRecallHandoff({ workspace, projectName, pythonCmd, env });
    if (!handoffRes.ok) {
      checks.recallTerminalVerified = false;
      errors.push(handoffRes.error);
    } else {
      const h = handoffRes.payload;
      if (h?.status !== "TERMINAL") {
        errors.push(`apex_recall handoff status is "${h?.status}" (expected "TERMINAL")`);
      }
      if (h?.next_owner !== null) {
        errors.push(`apex_recall handoff next_owner must be null at terminal (got "${h?.next_owner}")`);
      }
      if (h?.readiness?.status !== "ready") {
        errors.push(`apex_recall handoff readiness.status is "${h?.readiness?.status}" (expected "ready")`);
      }
      checks.recallTerminalVerified =
        h?.status === "TERMINAL" && h?.next_owner === null && h?.readiness?.status === "ready";
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    checks,
  };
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

function acquireRunLock(lockFile) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  try {
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), {
      flag: "wx",
    });
    return true;
  } catch (err) {
    if (err?.code === "EEXIST") {
      throw new Error(`Run lock already held at ${lockFile}. Wait for active run to finish or use a new runId.`);
    }
    throw err;
  }
}

async function preflightDependencies({ copilotBin, pythonCmd }) {
  const copilotCheck = await runProcessTreeSafe(copilotBin, ["--version"], {
    cwd: REPO_ROOT,
    env: process.env,
    timeoutMs: 15_000,
  });
  if (!copilotCheck.ok) {
    throw new Error(
      `${copilotBin} --version failed (exit ${copilotCheck.status}): ${(copilotCheck.stderr || copilotCheck.stdout || copilotCheck.error?.message || "").trim()}`,
    );
  }
  const pyEnv = { ...process.env };
  for (const key of Object.keys(pyEnv)) {
    if (key.toUpperCase().startsWith("PYTHON")) delete pyEnv[key];
  }
  const pyCheck = runCmd(
    pythonCmd,
    [
      "-I",
      "-c",
      "import sys; sys.path.insert(0,sys.argv[1]); import matplotlib,openpyxl,apex_recall; print('ok')",
      RECALL_SRC_DIR,
    ],
    { env: pyEnv, timeoutMs: 30_000, allowFail: true },
  );
  if (!pyCheck.ok) {
    throw new Error(
      `Python preflight failed (requires matplotlib, openpyxl, and apex_recall): ${(pyCheck.stderr || pyCheck.stdout || pyCheck.error?.message || "").trim()}`,
    );
  }
}

export async function runWafCanary({
  iacKind = "bicep",
  pluginDir = null,
  skipBuild = false,
  coreOnly = false,
  liveAzureScope = null,
  resumeRunId = null,
  fromPhase = null,
  reportPath = null,
  keepWorkspace = false,
  phaseTimeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  maxTimeoutRetries = DEFAULT_MAX_TIMEOUT_RETRIES,
} = {}) {
  const canonicalFromPhase = normalizeWafPhaseId(fromPhase);
  const copilotBin = resolveCopilotExecutable();
  const pythonCmd = pythonExecutable();
  const isLiveCombined = Boolean(liveAzureScope?.subscriptionId && liveAzureScope?.resourceGroup);

  // 1. Preflight CLI & Python dependencies
  await preflightDependencies({ copilotBin, pythonCmd });

  const sourcePluginDir = path.resolve(pluginDir || BUILT_PLUGINS_DIR);
  if (!skipBuild && !pluginDir) {
    runCmd(process.execPath, [BUILD_PLUGINS_SCRIPT], { cwd: REPO_ROOT, timeoutMs: 180_000 });
  }
  verifyPluginDirectoryDigest(sourcePluginDir);

  // 2. Exclusive run lock & directories
  const runId = resumeRunId || `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const runDir = path.join(STATE_ROOT, `run-${runId}`);
  const stateFile = path.join(runDir, `run-${runId}.json`);
  const lockFile = path.join(runDir, "active.lock");
  const workspace = path.join(runDir, "workspace");

  acquireRunLock(lockFile);

  let state;
  let snapshotDir = null;
  let failureError = null;
  let timingTable = null;
  let pluginDigest = null;
  let installedPluginDigest = null;
  let bundleCheck = null;

  try {
    let effectiveLiveScope = liveAzureScope;
    let effectiveCoreOnly = coreOnly;
    if (resumeRunId && fs.existsSync(stateFile)) {
      ({ state } = loadRunState(resumeRunId));
      state.resumedAt = new Date().toISOString();
      if (!effectiveLiveScope && state?.liveAzureScope) effectiveLiveScope = state.liveAzureScope;
      if (!effectiveCoreOnly && state?.coreOnly) effectiveCoreOnly = true;
    } else {
      const initialLive = Boolean(effectiveLiveScope?.subscriptionId && effectiveLiveScope?.resourceGroup);
      fs.mkdirSync(workspace, { recursive: true });
      if (initialLive && effectiveLiveScope.iacSourceDir && fs.existsSync(effectiveLiveScope.iacSourceDir)) {
        fs.mkdirSync(path.join(workspace, "infra"), { recursive: true });
        fs.cpSync(effectiveLiveScope.iacSourceDir, path.join(workspace, "infra"), { recursive: true });
      }
      const seeded =
        initialLive && effectiveLiveScope.iacSourceDir && fs.existsSync(effectiveLiveScope.iacSourceDir)
          ? { iacKind, iacPaths: ["infra"], files: listFilesRelative(workspace) }
          : seedBrownfieldIacWorkspace(workspace, { iacKind });
      state = {
        schemaVersion: "apex-waf-canary-v1",
        runId,
        iacKind: seeded.iacKind,
        iacPaths: seeded.iacPaths,
        seededFiles: seeded.files,
        coreOnly: effectiveCoreOnly,
        liveAzureScope: initialLive ? effectiveLiveScope : null,
        workspace,
        steps: {},
        startedAt: new Date().toISOString(),
      };
      saveRunState(stateFile, state);
    }
    const effectiveIsLiveCombined = Boolean(effectiveLiveScope?.subscriptionId && effectiveLiveScope?.resourceGroup);

    // 3. Always snapshot plugin tree (symlink-free + read-only) and verify digest
    const snap = createReadOnlyPluginSnapshot(sourcePluginDir, path.join(runDir, "plugin-snapshot"), {
      coreOnly: effectiveCoreOnly,
    });
    snapshotDir = snap.snapshotDir;
    pluginDigest = snap.sha256;
    state.pluginDir = snapshotDir;
    state.pluginDigest = pluginDigest;
    saveRunState(stateFile, state);

    // 4. Isolated COPILOT_HOME, XDG_STATE_HOME, PLUGIN_DATA, pricing cache, and AZURE_CONFIG_DIR
    const isolatedHome = canonicalFromPhase
      ? path.join(runDir, `isolated-copilot-home-${Date.now().toString(36)}`)
      : path.join(runDir, "isolated-copilot-home");
    const isolatedXdgState = path.join(runDir, "xdg-state");
    const isolatedPluginData = path.join(runDir, "plugin-data");
    const isolatedPricingCache = path.join(runDir, "pricing-cache");
    const isolatedAzureConfigDir = path.join(runDir, "azure-config-empty");
    const baselinesDir = path.join(runDir, "baselines");
    for (const d of [isolatedHome, isolatedXdgState, isolatedPluginData, isolatedPricingCache, isolatedAzureConfigDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const agentEnv = effectiveIsLiveCombined
      ? {
          ...process.env,
          COPILOT_HOME: isolatedHome,
          COPILOT_AUTO_UPDATE: "false",
          PYTHONDONTWRITEBYTECODE: "1",
          XDG_STATE_HOME: isolatedXdgState,
          APEX_PLUGIN_DATA: isolatedPluginData,
          PLUGIN_DATA: isolatedPluginData,
          APEX_PRICING_CACHE_DIR: isolatedPricingCache,
        }
      : buildWafAgentEnv(process.env, {
          isolatedHome,
          isolatedXdgState,
          isolatedPluginData,
          isolatedPricingCache,
          isolatedAzureConfigDir,
        });

    const installVerification = installAndVerifyPlugin({
      pluginDir: snapshotDir,
      isolatedHome,
      cwd: workspace,
      env: agentEnv,
      expectedDigest: pluginDigest,
      coreOnly: effectiveCoreOnly,
    });
    installedPluginDigest = installVerification.pluginSubtreeDigest;

    const persistedSession = readJsonIfExists(
      path.join(workspace, "agent-output", CANARY_PROJECT_NAME, "_meta", "00-session-state.json"),
    );
    const persistedAsOf = persistedSession?.assessment_run?.reporting?.as_of || undefined;

    const pluginRoot = installVerification.installedDir;
    const pluginSkillsRoot = path.join(pluginRoot, "skills");
    const basePrompt = buildWafAssessmentPrompt({
      projectName: CANARY_PROJECT_NAME,
      iacPaths: state.iacPaths || ["infra"],
      runId,
      ...(persistedAsOf ? { asOf: persistedAsOf } : {}),
      pluginRoot,
      pluginSkillsRoot,
      coreOnly: effectiveCoreOnly,
      liveAzureScope: effectiveIsLiveCombined ? effectiveLiveScope : null,
    });

    const invokePhase = ({ prompt, timeoutMs }) => {
      const copilotArgs = buildWafCopilotArgs({
        prompt,
        extraDirs: [snapshotDir, isolatedHome, isolatedXdgState, isolatedPluginData, isolatedPricingCache],
        allowLiveAzure: effectiveIsLiveCombined,
      });
      return runProcessTreeSafe(copilotBin, copilotArgs, {
        cwd: workspace,
        env: agentEnv,
        timeoutMs,
      });
    };

    const pipelineRes = await runWafPhasePipeline({
      workspace,
      projectName: CANARY_PROJECT_NAME,
      runId,
      isolatedHome,
      xdgStateHome: isolatedXdgState,
      baselinesDir,
      fromPhase: canonicalFromPhase,
      basePrompt,
      phaseTimeoutMs,
      maxTimeoutRetries,
      invokePhase,
      onPhaseUpdate: (phaseReports) => {
        state.steps = phaseReports;
        state.workspaceFiles = listFilesRelative(workspace);
        saveRunState(stateFile, state);
      },
    });
    timingTable = pipelineRes.timingTable;
    state.steps = pipelineRes.steps;
    state.totals = pipelineRes.totals;
    state.timingTable = timingTable;
    state.workspaceFiles = listFilesRelative(workspace);
    saveRunState(stateFile, state);

    // 5. Re-verify plugin snapshot & installed subtree digests after execution
    verifyPluginDirectoryDigest(snapshotDir, pluginDigest);
    const postInstalledDigest = hashTree(installVerification.installedDir).sha256;
    if (postInstalledDigest !== installedPluginDigest) {
      throw new Error(
        `Installed plugin was mutated during run: before=${installedPluginDigest}, after=${postInstalledDigest}`,
      );
    }

    // 6. Deep semantic terminal bundle validation
    bundleCheck = validateWafTerminalBundle({
      workspace,
      projectName: CANARY_PROJECT_NAME,
      pythonCmd,
      env: { ...agentEnv, APEX_PLUGIN_ROOT: pluginRoot },
      expectedSource: effectiveIsLiveCombined ? "combined" : "iac",
    });
    state.bundleCheck = bundleCheck;
    if (!bundleCheck.ok) {
      throw new Error(`WAF terminal bundle validation failed:\n- ${bundleCheck.errors.join("\n- ")}`);
    }

    state.ok = true;
    state.completedAt = new Date().toISOString();
    saveRunState(stateFile, state);

    const summary = {
      schemaVersion: "apex-waf-canary-report-v1",
      ok: true,
      runId,
      runDir,
      stateFile,
      iacKind: state.iacKind,
      pluginDigest,
      installedPluginDigest,
      steps: pipelineRes.steps,
      totals: pipelineRes.totals,
      timingTable,
      bundleCheck,
    };

    if (reportPath) {
      const abs = path.resolve(reportPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    }

    return summary;
  } catch (err) {
    failureError = err;
    if (state) {
      state.ok = false;
      state.error = err.message;
      state.failedPhaseId = err.failedPhaseId ?? null;
      state.failedAt = new Date().toISOString();
      saveRunState(stateFile, state);
    }
    if (reportPath) {
      const abs = path.resolve(reportPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(
        abs,
        `${JSON.stringify(
          {
            schemaVersion: "apex-waf-canary-report-v1",
            ok: false,
            runId,
            runDir,
            stateFile,
            pluginDigest,
            installedPluginDigest,
            failedPhaseId: err.failedPhaseId ?? null,
            steps: err.stepReports ?? state?.steps ?? null,
            error: err.message,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
    }
    throw err;
  } finally {
    if (fs.existsSync(lockFile)) {
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // ignore
      }
    }
    if (!failureError && !keepWorkspace && fs.existsSync(runDir)) {
      try {
        if (snapshotDir) makeTreeWritable(snapshotDir);
        fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
      } catch {
        // best-effort temp cleanup
      }
    }
  }
}

function printHelp() {
  console.log(`Usage: node tools/scripts/e2e-waf-canary.mjs [options]

Zero-Azure-login, agent-driven E2E canary for APEX standalone WAF assessments
(workflow_mode=assessment, source=iac, action_register=true, visual_charts=true).

Options:
  --iac-kind <bicep|terraform>  Brownfield IaC fixture type (default: bicep)
  --plugin-dir <dir>            Pre-built dist/plugins directory (still snapshotted)
  --skip-build                  Skip npm run build:plugins
  --resume <runId>              Resume an existing preserved run
  --from-phase <phase>          Restore pre-phase baseline and rerun from phase
                                (scope|evidence|analysis|diagram|review|acceptance)
  --report <path>               Write structured JSON report to path
  --timeout-minutes <n>         Per-phase timeout in minutes (default: ${DEFAULT_STEP_TIMEOUT_MS / 60_000})
  --keep-workspace              Keep temp run directory after a passing run
  --help                        Show this help text`);
}

if (
  !globalThis.__APEX_MCP_BUNDLED__ &&
  process.argv[1] &&
  path.basename(process.argv[1]) === "e2e-waf-canary.mjs" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { values } = parseArgs({
    options: {
      "iac-kind": { type: "string", default: "bicep" },
      "plugin-dir": { type: "string" },
      "skip-build": { type: "boolean", default: false },
      "core-only": { type: "boolean", default: false },
      resume: { type: "string" },
      "from-phase": { type: "string" },
      report: { type: "string" },
      "timeout-minutes": { type: "string" },
      "keep-workspace": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });

  if (values.help) {
    printHelp();
    process.exit(0);
  }

  const timeoutMin = Number(values["timeout-minutes"]);
  const phaseTimeoutMs =
    Number.isFinite(timeoutMin) && timeoutMin > 0 ? timeoutMin * 60_000 : DEFAULT_STEP_TIMEOUT_MS;

  runWafCanary({
    iacKind: values["iac-kind"],
    pluginDir: values["plugin-dir"] || null,
    skipBuild: values["skip-build"],
    coreOnly: values["core-only"],
    resumeRunId: values.resume || null,
    fromPhase: values["from-phase"] || null,
    reportPath: values.report || null,
    keepWorkspace: values["keep-workspace"],
    phaseTimeoutMs,
  })
    .then((summary) => {
      console.log(summary.timingTable);
      console.log(`\nWAF E2E canary PASSED (runId=${summary.runId}, pluginDigest=${summary.pluginDigest.slice(0, 12)})`);
    })
    .catch((err) => {
      console.error(`\nWAF E2E canary FAILED: ${err.message}`);
      process.exit(1);
    });
}
