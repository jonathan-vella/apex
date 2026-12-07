import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyCheckFailure } from "../scripts/check-e2e.mjs";
import {
  APPROVED_SANDBOX_SUBSCRIPTION_ID,
  APPROVED_SANDBOX_TENANT_ID,
  acquireRunLock,
  assertApprovedSandboxScope,
  assertCanaryBicepConstraints,
  assertControlPlaneVerification,
  assertL3PolicyPrecheck,
  assertLiveDeployBudget,
  assertSweepAllowed,
  assertWhatIfNonDestructive,
  buildAgentDrivenPrompt,
  resolveDeployDriver,
} from "../scripts/e2e-bicep-canary.mjs";
import {
  assertCanaryTerraformConstraints,
  assertLocalBackendOnly,
  assertTerraformPlanNonDestructive,
  buildTerraformAgentDrivenPrompt,
  collectActiveTerraformModuleSources,
  generateCanaryTerraformFiles,
  runTerraformCanary,
  validateTerraformHandoff,
} from "../scripts/e2e-terraform-canary.mjs";
import { computeTreeHash } from "../scripts/validate-iac-handoff.mjs";
import { sha256File } from "../scripts/_lib/json.mjs";
import {
  classifyHealEligibility,
  parseNameStatusZ,
  parsePorcelainZ,
  scrubAzureEnv,
  validateProtectedPaths,
} from "../scripts/e2e-self-heal.mjs";
import { evaluatePreToolGuard } from "../scripts/pretool-guard.mjs";
import {
  isTimeoutResult,
  reconcileStepState,
  runAgentDrivenStepPipeline,
  validateStepCompletionReceipt,
} from "../scripts/_lib/e2e-step-runner.mjs";
import {
  bindCostRequest,
  captureMcpResponse,
  executePricingQueryBatch,
  publishEstimate,
} from "../scripts/cost-estimate.mjs";
import { digestObject } from "../scripts/_lib/pricing-evidence.mjs";

test("failure classifier separates azure_env, code_or_prompt, and non_healable conservatively", () => {
  assert.equal(classifyCheckFailure("bicep-preview", "ARM error: 429 TooManyRequests"), "azure_env");
  assert.equal(classifyCheckFailure("bicep-preview", "RequestDisallowedByPolicy: denied"), "azure_env");
  assert.equal(classifyCheckFailure("test-all", "AssertionError: expected true"), "code_or_prompt");
  assert.equal(classifyCheckFailure("bicep-preview", "error BCP037: property not allowed"), "code_or_prompt");
  assert.equal(classifyCheckFailure("recall-pytest", "spawn python3 ENOENT"), "non_healable");
  assert.equal(classifyCheckFailure("recall-pytest", "ModuleNotFoundError: No module named 'pytest'"), "non_healable");
  assert.equal(classifyCheckFailure("recall-pytest", "spawnSync python ETIMEDOUT"), "non_healable");
  assert.equal(classifyCheckFailure("bicep-preview", "USER_INPUT_REQUIRED waiting on form"), "non_healable");
  assert.equal(classifyCheckFailure("unknown-step", "some opaque model glitch"), "non_healable");

  const transient = classifyHealEligibility({
    ok: false,
    failureClass: "azure_env",
    steps: [{ ok: false, outputTail: "HTTP 503 ServiceUnavailable" }],
  });
  assert.equal(transient.eligible, false);
  assert.equal(transient.transientRetry, true);

  const healable = classifyHealEligibility({ ok: false, failureClass: "code_or_prompt", steps: [] });
  assert.equal(healable.eligible, true);
});

test("immutable sandbox subscription and tenant fuse cannot be widened by caller", () => {
  const valid = assertApprovedSandboxScope({
    id: APPROVED_SANDBOX_SUBSCRIPTION_ID,
    tenantId: APPROVED_SANDBOX_TENANT_ID,
  });
  assert.equal(valid.subscriptionId, APPROVED_SANDBOX_SUBSCRIPTION_ID);

  assert.throws(
    () =>
      assertApprovedSandboxScope(
        { id: APPROVED_SANDBOX_SUBSCRIPTION_ID, tenantId: APPROVED_SANDBOX_TENANT_ID },
        "00000000-0000-0000-0000-000000000000",
      ),
    /immutable approved sandbox allowlist/,
  );

  assert.throws(
    () =>
      assertApprovedSandboxScope({
        id: "11111111-1111-1111-1111-111111111111",
        tenantId: APPROVED_SANDBOX_TENANT_ID,
      }),
    /does not match approved sandbox subscription/,
  );

  assert.throws(
    () =>
      assertApprovedSandboxScope({
        id: APPROVED_SANDBOX_SUBSCRIPTION_ID,
        tenantId: "99999999-9999-9999-9999-999999999999",
      }),
    /does not match approved sandbox tenant/,
  );
});

test("fail-closed protected-path gate catches staged, unstaged, untracked, and renamed protected files", () => {
  const raw =
    "M  tools/scripts/check-e2e.mjs\0" +
    "?? tools/tests/injected.test.mjs\0" +
    "R  tools/scripts/moved.mjs\0tools/scripts/validate-plugins.mjs\0" +
    " M plugins/apex/com.github.copilot/agents/07-deploy.agent.md\0" +
    " M plugins/apex/com.github.copilot/agents/deploy.agent.md\0";
  const entries = parsePorcelainZ(raw);
  const check = validateProtectedPaths(entries);
  assert.equal(check.ok, false);
  assert.equal(check.violations.length, 4);

  const safeOnly = validateProtectedPaths(parsePorcelainZ(" M tools/scripts/check-e2e.mjs\0"));
  assert.equal(safeOnly.ok, true);

  // Also catches protected files already committed by the repair agent via git diff --name-status -z
  const committedDiff = parseNameStatusZ("M\0tools/scripts/check-e2e.mjs\0M\0tools/schemas/iac-handoff.schema.json\0");
  assert.equal(validateProtectedPaths(committedDiff).ok, false);
});

test("scrubAzureEnv removes cloud credentials and isolates AZURE_CONFIG_DIR", () => {
  const tmpAzDir = path.join(os.tmpdir(), "apex-az-isolated-test");
  const clean = scrubAzureEnv(
    {
      PATH: "/usr/bin",
      AZURE_CLIENT_SECRET: "secret",
      ARM_SUBSCRIPTION_ID: "sub",
      AZD_ENV_NAME: "prod",
      MSI_ENDPOINT: "http://169.254.169.254",
      NODE_ENV: "test",
    },
    { isolatedAzureConfigDir: tmpAzDir },
  );
  assert.equal(clean.PATH, "/usr/bin");
  assert.equal(clean.NODE_ENV, "test");
  assert.equal(clean.AZURE_CLIENT_SECRET, undefined);
  assert.equal(clean.ARM_SUBSCRIPTION_ID, undefined);
  assert.equal(clean.AZD_ENV_NAME, undefined);
  assert.equal(clean.MSI_ENDPOINT, undefined);
  assert.equal(clean.AZURE_CONFIG_DIR, tmpAzDir);
  fs.rmSync(tmpAzDir, { recursive: true, force: true });
});

test("resolveDeployDriver selects auto driver and fails closed on handoff scope mismatch", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apex-driver-test-"));
  try {
    const handoff = {
      iac_tool: "Bicep",
      subscription_id: APPROVED_SANDBOX_SUBSCRIPTION_ID,
      region: "swedencentral",
      resource_group: "rg-apex-e2e-abc",
    };

    const azRes = resolveDeployDriver({
      projectDir: tmp,
      handoff,
      hasAzd: false,
      requestedDriver: "auto",
      expectedRg: "rg-apex-e2e-abc",
    });
    assert.equal(azRes.driver, "az");

    fs.writeFileSync(path.join(tmp, "azure.yaml"), "name: canary\n", "utf8");
    const azdRes = resolveDeployDriver({
      projectDir: tmp,
      handoff,
      hasAzd: true,
      requestedDriver: "auto",
      expectedRg: "rg-apex-e2e-abc",
    });
    assert.equal(azdRes.driver, "azd");

    assert.throws(
      () =>
        resolveDeployDriver({
          projectDir: tmp,
          handoff: { ...handoff, region: "eastus2" },
          hasAzd: false,
          expectedRegion: "swedencentral",
        }),
      /mismatches expected region/,
    );

    assert.throws(
      () =>
        resolveDeployDriver({
          projectDir: tmp,
          handoff: { ...handoff, resource_group: "rg-other" },
          hasAzd: false,
          expectedRg: "rg-apex-e2e-abc",
        }),
      /mismatches target RG/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("canary Bicep static check enforces non-zonal P0v4 and Private Endpoints with Disabled public access", () => {
  const validBicep = `
    resource uami 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {}
    resource log 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {}
    resource st 'Microsoft.Storage/storageAccounts@2023-05-01' = { properties: { publicNetworkAccess: 'Disabled' } }
    resource asp 'Microsoft.Web/serverfarms@2023-12-01' = { sku: { name: 'P0v4' }, properties: { zoneRedundant: false } }
    resource app 'Microsoft.Web/sites@2023-12-01' = { properties: { publicNetworkAccess: 'Disabled' } }
    resource pe 'Microsoft.Network/privateEndpoints@2024-05-01' = {}
    resource dns 'Microsoft.Network/privateDnsZones@2024-06-01' = {}
  `;
  assert.equal(assertCanaryBicepConstraints(validBicep).ok, true);

  const zonalBad = validBicep.replace("zoneRedundant: false", "zoneRedundant: true");
  const zonalRes = assertCanaryBicepConstraints(zonalBad);
  assert.equal(zonalRes.ok, false);
  assert.ok(zonalRes.errors.some((e) => /zoneRedundant/i.test(e)));

  const publicAppBad = validBicep.replace(
    "resource app 'Microsoft.Web/sites@2023-12-01' = { properties: { publicNetworkAccess: 'Disabled' } }",
    "resource app 'Microsoft.Web/sites@2023-12-01' = { properties: {} }",
  );
  assert.equal(assertCanaryBicepConstraints(publicAppBad).ok, false);
});

test("live deploy budget, preview no-sweep, what-if, and control-plane verification enforce contracts", () => {
  assertLiveDeployBudget({ liveDeploysUsed: 0 });
  assert.throws(() => assertLiveDeployBudget({ liveDeploysUsed: 1 }), /budget exhausted/);

  assert.throws(() => assertSweepAllowed({ mode: "preview", confirmSweep: true }), /forbidden in preview/);
  assert.throws(() => assertSweepAllowed({ mode: "sweep", confirmSweep: false }), /--confirm-sweep/);
  assertSweepAllowed({ mode: "sweep", confirmSweep: true });

  assert.equal(assertWhatIfNonDestructive({ changes: [{ changeType: "Create", resourceId: "/a" }] }).ok, true);
  assert.equal(assertWhatIfNonDestructive({ changes: [{ changeType: "Delete", resourceId: "/a" }] }).ok, false);

  const cpOk = assertControlPlaneVerification({
    resources: [{ name: "st", provisioningState: "Succeeded", zones: [] }],
    storageAccount: { publicNetworkAccess: "Disabled" },
    webApp: { publicNetworkAccess: "Disabled" },
    appServicePlan: { sku: { name: "P0v4" }, zoneRedundant: false },
    privateEndpoints: [
      { name: "pe1", privateLinkServiceConnections: [{ privateLinkServiceConnectionState: { status: "Approved" } }] },
      { name: "pe2", privateLinkServiceConnections: [{ privateLinkServiceConnectionState: { status: "Approved" } }] },
    ],
    privateDnsZones: [
      { name: "privatelink.blob.core.windows.net" },
      { name: "privatelink.azurewebsites.net" },
    ],
    privateDnsVnetLinks: [
      { name: "l1", provisioningState: "Succeeded" },
      { name: "l2", provisioningState: "Succeeded" },
    ],
    privateDnsARecords: [
      { zone: "privatelink.blob.core.windows.net", name: "st", ipv4Addresses: ["10.42.2.4"] },
      { zone: "privatelink.azurewebsites.net", name: "app", ipv4Addresses: ["10.42.2.5"] },
    ],
  });
  assert.equal(cpOk.ok, true);

  // Two A-records in sites zone with zero in blob zone MUST fail per-zone DNS check
  const cpMissingBlobDns = assertControlPlaneVerification({
    resources: [{ name: "st", provisioningState: "Succeeded", zones: [] }],
    storageAccount: { publicNetworkAccess: "Disabled" },
    webApp: { publicNetworkAccess: "Disabled" },
    appServicePlan: { sku: { name: "P0v4" }, zoneRedundant: false },
    privateEndpoints: [
      { name: "pe1", privateLinkServiceConnections: [{ privateLinkServiceConnectionState: { status: "Approved" } }] },
      { name: "pe2", privateLinkServiceConnections: [{ privateLinkServiceConnectionState: { status: "Approved" } }] },
    ],
    privateDnsZones: [
      { name: "privatelink.blob.core.windows.net" },
      { name: "privatelink.azurewebsites.net" },
    ],
    privateDnsVnetLinks: [
      { name: "l1", provisioningState: "Succeeded" },
      { name: "l2", provisioningState: "Succeeded" },
    ],
    privateDnsARecords: [
      { zone: "privatelink.azurewebsites.net", name: "app", ipv4Addresses: ["10.42.2.5"] },
      { zone: "privatelink.azurewebsites.net", name: "app.scm", ipv4Addresses: ["10.42.2.5"] },
    ],
  });
  assert.equal(cpMissingBlobDns.ok, false);
  assert.ok(cpMissingBlobDns.errors.some((e) => /privatelink\.blob\.core\.windows\.net/.test(e)));

  // L3 policy precheck blocks active Deny policies and ignores DoNotEnforce/Audit
  assert.equal(
    assertL3PolicyPrecheck([
      {
        name: "deny-regions",
        enforcementMode: "Default",
        parameters: { effect: { value: "Deny" }, listOfAllowedLocations: { value: ["eastus2"] } },
      },
    ], { region: "swedencentral" }).deploy_gate,
    "BLOCK",
  );
  assert.equal(
    assertL3PolicyPrecheck([
      {
        name: "audit-regions",
        enforcementMode: "DoNotEnforce",
        parameters: { effect: { value: "Deny" }, listOfAllowedLocations: { value: ["eastus2"] } },
      },
    ], { region: "swedencentral" }).deploy_gate,
    "PROCEED",
  );

  // Exclusive run lock rejects concurrent acquisition while owner PID is alive
  const lockTmp = fs.mkdtempSync(path.join(os.tmpdir(), "apex-lock-test-"));
  try {
    const lf = path.join(lockTmp, "active.lock");
    assert.equal(acquireRunLock(lf), true);
    assert.throws(() => acquireRunLock(lf), /already held by an active process/);
  } finally {
    fs.rmSync(lockTmp, { recursive: true, force: true });
  }

  const cpBad = assertControlPlaneVerification({
    resources: [{ name: "app", provisioningState: "Succeeded", zones: ["1"] }],
    storageAccount: { publicNetworkAccess: "Enabled" },
    webApp: { publicNetworkAccess: "Enabled" },
    appServicePlan: { sku: { name: "P1v3" }, zoneRedundant: true },
  });
  assert.equal(cpBad.ok, false);
  assert.ok(cpBad.errors.length >= 5);
});

test("advisory pretool-guard blocks mutating deploy before Step 6 is in_progress and allows once active", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "apex-guard-test-"));
  try {
    const metaDir = path.join(ws, "agent-output", "bicep-canary", "_meta");
    fs.mkdirSync(metaDir, { recursive: true });
    const stateFile = path.join(metaDir, "00-session-state.json");

    fs.writeFileSync(stateFile, JSON.stringify({ steps: { "6": { status: "pending" } } }), "utf8");
    const blocked = evaluatePreToolGuard({
      cwd: ws,
      toolName: "powershell",
      toolArgs: { command: "az deployment group create -g rg-test -f infra/bicep/bicep-canary/main.bicep" },
    });
    assert.equal(blocked?.permissionDecision, "deny");

    fs.writeFileSync(stateFile, JSON.stringify({ steps: { "6": { status: "in_progress" } } }), "utf8");
    const allowed = evaluatePreToolGuard({
      cwd: ws,
      toolName: "powershell",
      toolArgs: { command: "az deployment group create -g rg-test -f infra/bicep/bicep-canary/main.bicep" },
    });
    assert.equal(allowed, null);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("terraform canary enforces local backend (no azurerm storage state), non-zonal P0v4, and Private Endpoints", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apex-tf-unit-"));
  try {
    const { mainTf } = generateCanaryTerraformFiles(tmp, {
      region: "swedencentral",
      suffix: "abc12345",
      rgName: "rg-apex-tf-e2e-test",
      statePath: path.join(tmp, "terraform.tfstate"),
    });
    assert.equal(assertCanaryTerraformConstraints(mainTf).ok, true);
    assert.ok(mainTf.includes("storage_use_azuread = true"));

    const badRemoteBackend = mainTf.replace('backend "local"', 'backend "azurerm"');
    const backendRes = assertCanaryTerraformConstraints(badRemoteBackend);
    assert.equal(backendRes.ok, false);
    assert.ok(backendRes.errors.some((e) => /azurerm/i.test(e)));

    const badZonal = mainTf.replace("zone_balancing_enabled = false", "zone_balancing_enabled = true");
    assert.equal(assertCanaryTerraformConstraints(badZonal).ok, false);

    assert.equal(
      assertTerraformPlanNonDestructive({ resource_changes: [{ address: "a", change: { actions: ["create"] } }] }).ok,
      true,
    );
    assert.equal(
      assertTerraformPlanNonDestructive({
        resource_changes: [{ address: "a", change: { actions: ["delete", "create"] } }],
      }).ok,
      false,
    );

    const prompt = buildAgentDrivenPrompt({ rgName: "rg-apex-e2e-test" });
    assert.ok(prompt.includes(APPROVED_SANDBOX_SUBSCRIPTION_ID));
    assert.ok(prompt.includes("P0v4"));
    assert.ok(prompt.includes("Do NOT execute live Azure deployment writes"));
    assert.ok(prompt.includes('"kind":"bicep-main"'));
    assert.ok(prompt.includes("no extra top-level properties"));

    const tfPrompt = buildTerraformAgentDrivenPrompt({
      rgName: "rg-apex-tf-e2e-test",
      statePath: "C:\\tmp\\apex-tf\\terraform.tfstate",
    });
    assert.ok(tfPrompt.includes(APPROVED_SANDBOX_SUBSCRIPTION_ID));
    assert.ok(tfPrompt.includes(APPROVED_SANDBOX_TENANT_ID));
    assert.ok(tfPrompt.includes('backend "local"'));
    assert.ok(tfPrompt.includes("C:/tmp/apex-tf/terraform.tfstate"));
    assert.ok(tfPrompt.includes("P0v4"));
    assert.ok(tfPrompt.includes("public_network_access_enabled = false"));
    assert.ok(tfPrompt.includes('"path":"infra/terraform/terraform-canary","kind":"terraform-root"'));
    assert.ok(tfPrompt.includes("Do NOT execute live Azure deployment writes"));

    // Multi-file modular Terraform constraint check
    const modularSources = [
      { path: "providers.tf", content: 'terraform { backend "local" { path = "terraform.tfstate" } }' },
      { path: "compute.tf", content: 'resource "azurerm_service_plan" "p" { sku_name = "P0v4" zone_balancing_enabled = false }\nresource "azurerm_linux_web_app" "a" { public_network_access_enabled = false }' },
      { path: "data.tf", content: 'resource "azurerm_storage_account" "s" { public_network_access_enabled = false }\nresource "azurerm_log_analytics_workspace" "l" {}\nresource "azurerm_user_assigned_identity" "u" {}' },
      { path: "network.tf", content: 'resource "azurerm_private_endpoint" "pe" {}\nresource "azurerm_private_dns_zone" "dns" {}' },
    ];
    assert.equal(assertCanaryTerraformConstraints(modularSources).ok, true);

    const modularWithRemoteBackend = [
      ...modularSources,
      { path: "backend.tf", content: 'terraform { backend "azurerm" {} }' },
    ];
    assert.equal(assertCanaryTerraformConstraints(modularWithRemoteBackend).ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("terraform active module graph includes registry modules and excludes unreferenced directories", () => {
  const tfDir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-tf-modgraph-"));
  try {
    fs.writeFileSync(
      path.join(tfDir, "main.tf"),
      'terraform { backend "local" { path = "terraform.tfstate" } }\nmodule "avm_app" { source = "Azure/avm-res-web-site/azurerm" }\n',
      "utf8",
    );
    // Registry module downloaded by terraform init under .terraform/modules/avm_app
    const regModDir = path.join(tfDir, ".terraform", "modules", "avm_app");
    fs.mkdirSync(regModDir, { recursive: true });
    fs.writeFileSync(
      path.join(regModDir, "main.tf"),
      [
        'resource "azurerm_service_plan" "p" { sku_name = "P0v4" zone_balancing_enabled = false }',
        'resource "azurerm_linux_web_app" "a" { public_network_access_enabled = false }',
        'resource "azurerm_storage_account" "s" { public_network_access_enabled = false }',
        'resource "azurerm_log_analytics_workspace" "l" {}',
        'resource "azurerm_user_assigned_identity" "u" {}',
        'resource "azurerm_private_endpoint" "pe" {}',
        'resource "azurerm_private_dns_zone" "dns" {}',
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(tfDir, ".terraform", "modules", "modules.json"),
      JSON.stringify({
        Modules: [
          { Key: "", Source: "", Dir: "." },
          { Key: "avm_app", Source: "registry.terraform.io/Azure/avm-res-web-site/azurerm", Dir: ".terraform/modules/avm_app" },
        ],
      }),
      "utf8",
    );

    // Unreferenced nested examples/ directory with forbidden zonal config must be ignored
    const unusedDir = path.join(tfDir, "examples", "unused");
    fs.mkdirSync(unusedDir, { recursive: true });
    fs.writeFileSync(
      path.join(unusedDir, "main.tf"),
      'resource "azurerm_service_plan" "bad" { zone_balancing_enabled = true }\n',
      "utf8",
    );

    assert.doesNotThrow(() => assertLocalBackendOnly(tfDir));
    const active = collectActiveTerraformModuleSources(tfDir);
    assert.ok(active.some((s) => s.path === ".terraform/modules/avm_app/main.tf"));
    assert.ok(!active.some((s) => s.path.includes("examples/unused")));
    assert.equal(assertCanaryTerraformConstraints(active).ok, true);

    // If required resources exist ONLY in unreferenced examples/ (not in modules.json), check MUST fail
    fs.writeFileSync(
      path.join(tfDir, ".terraform", "modules", "modules.json"),
      JSON.stringify({ Modules: [{ Key: "", Source: "", Dir: "." }] }),
      "utf8",
    );
    const rootOnly = collectActiveTerraformModuleSources(tfDir);
    assert.equal(assertCanaryTerraformConstraints(rootOnly).ok, false);
  } finally {
    fs.rmSync(tfDir, { recursive: true, force: true });
  }
});

test("terraform handoff validation enforces iac-handoff-v1 schema, verdict, and tree hash, and blocks agent-driven live mode", async () => {
  await assert.rejects(
    () => runTerraformCanary({ mode: "live", sandboxAutoApprove: true, agentDriven: true }),
    /preview-only/,
  );

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "apex-tf-handoff-"));
  try {
    const projectDir = path.join(ws, "agent-output", "terraform-canary");
    const tfDir = path.join(ws, "infra", "terraform", "terraform-canary");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(tfDir, { recursive: true });
    fs.writeFileSync(path.join(tfDir, "main.tf"), 'terraform { backend "local" { path = "terraform.tfstate" } }\n', "utf8");
    const l1mPath = path.join(projectDir, "04-policy-property-map.json");
    fs.writeFileSync(l1mPath, '{"rows":[]}\n', "utf8");
    const handoffPath = path.join(projectDir, "05-iac-handoff.json");

    // Minimal invalid handoff must fail
    fs.writeFileSync(handoffPath, JSON.stringify({ iac_tool: "Terraform" }), "utf8");
    assert.throws(() => validateTerraformHandoff(ws, handoffPath), /iac-handoff-v1/);

    const tree = computeTreeHash(tfDir);
    const validHandoff = {
      schema_version: "iac-handoff-v1",
      project: "terraform-canary",
      iac_tool: "Terraform",
      generated_at: new Date().toISOString(),
      tree_hash: {
        algorithm: "sha256-of-sorted-file-hashes",
        root: "infra/terraform/terraform-canary",
        value: tree.value,
        file_count: tree.file_count,
      },
      entrypoint: {
        path: "infra/terraform/terraform-canary",
        kind: "terraform-root",
      },
      validation_summary: {
        verdict: "APPROVED",
        tool_versions: { terraform: "1.17.2" },
        validate_gate: {
          command: "terraform plan -refresh=false",
          exit_code: 0,
          stdout_sha256: "0".repeat(64),
        },
      },
      governance_attestation: {
        l1m_ref: {
          path: "04-policy-property-map.json",
          sha256: sha256File(l1mPath),
        },
        rows: [],
      },
      required_inputs: [],
    };

    // Failed verdict must fail
    fs.writeFileSync(
      handoffPath,
      JSON.stringify({ ...validHandoff, validation_summary: { ...validHandoff.validation_summary, verdict: "FAILED" } }),
      "utf8",
    );
    assert.throws(() => validateTerraformHandoff(ws, handoffPath), /iac-handoff-v1/);

    // Stale tree hash must fail
    fs.writeFileSync(
      handoffPath,
      JSON.stringify({ ...validHandoff, tree_hash: { ...validHandoff.tree_hash, value: "f".repeat(64) } }),
      "utf8",
    );
    assert.throws(() => validateTerraformHandoff(ws, handoffPath), /iac-handoff-v1/);

    // Valid canonical handoff must pass
    fs.writeFileSync(handoffPath, JSON.stringify(validHandoff, null, 2), "utf8");
    const parsed = validateTerraformHandoff(ws, handoffPath);
    assert.equal(parsed.iac_tool, "Terraform");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("step-scoped canary runner requires validated completion receipts, rejects non-timeout failures, and handles timeout-after-completion", async () => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apex-step-runner-complete-")));
  const isolatedHome = path.join(ws, "isolated-home");
  fs.mkdirSync(isolatedHome, { recursive: true });
  try {
    const project = "bicep-canary";
    const metaDir = path.join(ws, "agent-output", project, "_meta");
    const contractsDir = path.join(ws, "agent-output", project, "contracts");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(contractsDir, { recursive: true });

    // Exit 0 without persisted completion receipt MUST fail closed
    await assert.rejects(
      () =>
        runAgentDrivenStepPipeline({
          workspace: ws,
          projectName: project,
          track: "bicep",
          isolatedHome,
          basePrompt: "base",
          steps: [{ id: "1", label: "Requirements", owner: "apex:requirements" }],
          invokeStep: async () => ({ ok: true, status: 0, stdout: "done", stderr: "", error: null }),
        }),
      /without valid completion receipt/i,
    );

    // Exit 1 with "ETIMEDOUT" in stderr MUST NOT be treated as a process timeout
    assert.equal(isTimeoutResult({ ok: false, status: 1, stderr: "fetch failed: ETIMEDOUT", error: null }), false);
    assert.equal(isTimeoutResult({ ok: false, status: 1, timedOut: true, error: null }), true);
    assert.equal(
      isTimeoutResult({ ok: false, status: 1, error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }) }),
      true,
    );

    // Non-timeout process failure (exit 1, even with ETIMEDOUT in stderr) MUST fail closed even if persisted state looks complete
    await assert.rejects(
      () =>
        runAgentDrivenStepPipeline({
          workspace: ws,
          projectName: project,
          track: "bicep",
          isolatedHome,
          basePrompt: "base",
          steps: [{ id: "1", label: "Requirements", owner: "apex:requirements" }],
          invokeStep: async () => {
            fs.writeFileSync(path.join(ws, "agent-output", project, "01-requirements.md"), "# Requirements\n", "utf8");
            fs.writeFileSync(path.join(contractsDir, "sku-manifest.json"), '{"schema_version":"sku-manifest-v1"}\n', "utf8");
            fs.writeFileSync(
              path.join(metaDir, "00-session-state.json"),
              JSON.stringify({ current_step: 2, steps: { "1": { status: "complete" } } }),
              "utf8",
            );
            return { ok: false, status: 1, stdout: "", stderr: "internal MCP ETIMEDOUT", error: null };
          },
        }),
      /failed in Step 1/i,
    );

    // Cleanup failure on timeout MUST fail closed without retrying
    let cleanupCalls = 0;
    fs.unlinkSync(path.join(metaDir, "00-session-state.json"));
    await assert.rejects(
      () =>
        runAgentDrivenStepPipeline({
          workspace: ws,
          projectName: project,
          track: "bicep",
          isolatedHome,
          basePrompt: "base",
          steps: [{ id: "1", label: "Requirements", owner: "apex:requirements" }],
          maxTimeoutRetries: 1,
          invokeStep: async () => {
            cleanupCalls += 1;
            return {
              ok: false,
              status: 1,
              stdout: "",
              stderr: "",
              timedOut: true,
              cleanupFailed: true,
              error: Object.assign(new Error("cleanup failed"), { code: "ETIMEDOUT", cleanupFailed: true }),
            };
          },
        }),
      /process-tree cleanup failed/i,
    );
    assert.equal(cleanupCalls, 1);

    // Verify timeout AFTER step completed persisted state & artifacts advances without re-invoking
    let callCount = 0;
    const res = await runAgentDrivenStepPipeline({
      workspace: ws,
      projectName: project,
      track: "bicep",
      isolatedHome,
      basePrompt: "base",
      steps: [{ id: "1", label: "Requirements", owner: "apex:requirements" }],
      invokeStep: async () => {
        callCount += 1;
        fs.writeFileSync(path.join(ws, "agent-output", project, "01-requirements.md"), "# Requirements\n", "utf8");
        fs.writeFileSync(path.join(contractsDir, "sku-manifest.json"), '{"schema_version":"sku-manifest-v1"}\n', "utf8");
        fs.writeFileSync(
          path.join(metaDir, "00-session-state.json"),
          JSON.stringify({ current_step: 2, steps: { "1": { status: "complete" } } }),
          "utf8",
        );
        return {
          ok: false,
          status: 1,
          stdout: "",
          stderr: "",
          timedOut: true,
          error: Object.assign(new Error("spawn copilot ETIMEDOUT"), { code: "ETIMEDOUT" }),
        };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(callCount, 1);
    assert.equal(res.steps["1"].outcome, "completed_after_timeout");
    assert.ok(res.steps["1"].receipt.artifactHashes["agent-output/bicep-canary/01-requirements.md"]);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("step-scoped canary runner reconciles step-scoped reviews, pricing ledger, and validates cost estimates on retry", async () => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apex-step-runner-retry-")));
  const isolatedHome = path.join(ws, "isolated-home");
  const sessionEventsDir = path.join(isolatedHome, "session-state", "s1");
  fs.mkdirSync(sessionEventsDir, { recursive: true });
  try {
    const project = "bicep-canary";
    const metaDir = path.join(ws, "agent-output", project, "_meta");
    const contractsDir = path.join(ws, "agent-output", project, "contracts");
    const evidenceDir = path.join(contractsDir, "pricing-evidence");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(evidenceDir, { recursive: true });

    // Seed a prior-step rubber-duck review event that MUST NOT be attributed to Step 2 retry
    fs.writeFileSync(
      path.join(sessionEventsDir, "events.jsonl"),
      [
        JSON.stringify({ type: "subagent.started", data: { toolCallId: "rd-step1-old", agentName: "rubber-duck" } }),
        JSON.stringify({ type: "subagent.completed", data: { toolCallId: "rd-step1-old", agentName: "rubber-duck" } }),
      ].join("\n") + "\n",
      "utf8",
    );

    const seenPrompts = [];
    // Stub cost estimate {"status":"COMPLETE"} must fail validateEstimate inside Step 2 receipt
    await assert.rejects(
      () =>
        runAgentDrivenStepPipeline({
          workspace: ws,
          projectName: project,
          track: "bicep",
          isolatedHome,
          basePrompt: "base",
          steps: [{ id: "2", label: "Architect", owner: "apex:architect" }],
          maxTimeoutRetries: 1,
          invokeStep: async ({ attempt, prompt }) => {
            seenPrompts.push(prompt);
            if (attempt === 1) {
              fs.writeFileSync(
                path.join(metaDir, "00-session-state.json"),
                JSON.stringify({ current_step: 2, steps: { "2": { status: "in_progress" } } }),
                "utf8",
              );
              fs.appendFileSync(
                path.join(sessionEventsDir, "events.jsonl"),
                [
                  JSON.stringify({
                    type: "session.usage_record",
                    data: { usage: { inputTokens: 1000, cacheReadTokens: 800, outputTokens: 120, duration: 5000 } },
                  }),
                  JSON.stringify({ type: "subagent.started", data: { toolCallId: "rd-step2-new", agentName: "rubber-duck" } }),
                  JSON.stringify({ type: "subagent.completed", data: { toolCallId: "rd-step2-new", agentName: "rubber-duck" } }),
                ].join("\n") + "\n",
                "utf8",
              );
              fs.writeFileSync(
                path.join(evidenceDir, "request-ledger.json"),
                JSON.stringify({
                  schema_version: "pricing-request-ledger-v1",
                  attempts: [{ call_id: "asp-p0-r1", state: "issued", issued_at: new Date().toISOString() }],
                }),
                "utf8",
              );
              return {
                ok: false,
                status: 1,
                stdout: "",
                stderr: "",
                timedOut: true,
                error: Object.assign(new Error("spawn copilot ETIMEDOUT"), { code: "ETIMEDOUT" }),
              };
            }
            // Attempt 2 writes an invalid stub cost estimate — receipt MUST reject it (missing original request / invalid estimate)
            fs.writeFileSync(path.join(ws, "agent-output", project, "02-architecture-assessment.md"), "# Arch\n", "utf8");
            fs.writeFileSync(path.join(contractsDir, "02-cost-estimate.json"), JSON.stringify({ status: "COMPLETE" }), "utf8");
            fs.writeFileSync(
              path.join(metaDir, "00-session-state.json"),
              JSON.stringify({ current_step: 3, steps: { "2": { status: "complete" } } }),
              "utf8",
            );
            return { ok: true, status: 0, stdout: "step 2 stub", stderr: "", error: null };
          },
        }),
      /no matching persisted original pricing request|failed validateEstimate/i,
    );

    // Retry prompt MUST carry ONLY step-2 review ID (not prior step-1 review ID) and outstanding pricing reservation
    assert.equal(seenPrompts.length, 2);
    assert.match(seenPrompts[1], /rd-step2-new/);
    assert.doesNotMatch(seenPrompts[1], /rd-step1-old/);
    assert.match(seenPrompts[1], /asp-p0-r1/);

    // Valid COMPLETE Step 2 cost estimate with persisted original request MUST pass validateStepCompletionReceipt
    const ws2 = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apex-step2-valid-")));
    try {
      const m2 = path.join(ws2, "agent-output", project, "_meta");
      const c2 = path.join(ws2, "agent-output", project, "contracts");
      fs.mkdirSync(m2, { recursive: true });
      fs.mkdirSync(c2, { recursive: true });
      fs.writeFileSync(path.join(ws2, "agent-output", project, "02-architecture-assessment.md"), "# Arch\n", "utf8");
      const reqPath = path.join(m2, "02-cost-estimate-request.json");
      const outPath = path.join(c2, "02-cost-estimate.json");
      const rawReq = {
        project_name: project,
        region: "swedencentral",
        currency: "USD",
        output_path: `agent-output/${project}/contracts/02-cost-estimate.json`,
        resource_list: [
          { name: "asp-p0", service_name: "Azure App Service", sku: "P0v4", region: "swedencentral", quantity: 1 },
        ],
      };
      fs.writeFileSync(reqPath, `${JSON.stringify(rawReq, null, 2)}\n`, "utf8");
      const binding = bindCostRequest(rawReq, { requestPath: reqPath, cwd: ws2 });
      const qP0 = {
        serviceName: "Azure App Service",
        armRegionName: "swedencentral",
        armSkuName: "P0v4",
        currencyCode: "USD",
        priceType: "Consumption",
      };
      executePricingQueryBatch({
        requestPath: reqPath,
        outputPath: outPath,
        items: [{ callId: "asp-ok", query: qP0 }],
        cwd: ws2,
      });
      const ev = captureMcpResponse({
        output: outPath,
        query: qP0,
        call_id: "asp-ok",
        native_call_id: "nat-ok-1",
        response_bytes: Buffer.from(
          JSON.stringify({
            status: 200,
            results: {
              prices: [
                {
                  meterId: "meter-p0v4",
                  meterName: "P0 v4 App",
                  serviceName: "Azure App Service",
                  productName: "Azure App Service Premium v4 Plan - Linux",
                  skuName: "P0v4",
                  armSkuName: "P0v4",
                  armRegionName: "swedencentral",
                  currencyCode: "USD",
                  type: "Consumption",
                  unitOfMeasure: "1 Hour",
                  tierMinimumUnits: 0,
                  effectiveStartDate: "2025-01-01T00:00:00Z",
                  retailPrice: 0.1,
                },
              ],
            },
          }),
          "utf8",
        ),
        cwd: ws2,
      });
      const draftPath = `${outPath}.tmp`;
      fs.writeFileSync(
        draftPath,
        JSON.stringify(
          {
            schema_version: "cost-estimate-v2",
            purpose: "monthly-estimate",
            status: "COMPLETE",
            project_name: project,
            region: "swedencentral",
            currency: "USD",
            queried_at: ev.queried_at,
            data_source: "Azure MCP pricing_get",
            confidence: "High",
            optimization_notes: [],
            savings_status: "none",
            savings_reason: "Pay-as-you-go dev tier",
            eligible_strategies: [],
            request_snapshot: binding.request_snapshot,
            request_sha256: binding.request_sha256,
            request_binding_path: binding.request_binding_path,
            request_binding_sha256: binding.request_binding_sha256,
            mcp_calls_used: 1,
            direct_api_calls_used: 0,
            budget_exceeded: false,
            monthly_total: 73,
            yearly_total: 876,
            unresolved_items: [],
            evidence: [
              {
                source: "mcp",
                evidence_path: ev.evidence_path,
                response_sha256: ev.response_sha256,
              },
            ],
            resources: [
              {
                name: "asp-p0",
                service_name: "Azure App Service",
                sku: "P0v4",
                region: "swedencentral",
                billing_region: "swedencentral",
                quantity: 1,
                price_type: "Consumption",
                product_name: "Azure App Service Premium v4 Plan - Linux",
                meter_name: "P0 v4 App",
                meter_id: "meter-p0v4",
                sku_name: "P0v4",
                arm_sku_name: "P0v4",
                effective_start_date: "2025-01-01T00:00:00Z",
                retail_price: 0.1,
                unit_of_measure: "1 Hour",
                hours_per_month: 730,
                usage_amount: 730,
                usage_scope: "per-instance",
                unit_conversion: { native_unit: "1 Hour", usage_unit: "hours", units_per_native_unit: 1, reason: "1:1" },
                monthly_cost: 73,
                request_line_sha256: digestObject(binding.request_snapshot.lines[0]),
                evidence_ref: { evidence_path: ev.evidence_path, row_sha256: [ev.meter_rows[0].row_sha256] },
                notes: "P0v4 Linux App Service Plan; 730 hours/month",
              },
            ],
          },
          null,
          2,
        ),
        "utf8",
      );
      publishEstimate({ draftPath, outputPath: outPath, requestPath: reqPath, cwd: ws2 });
      fs.writeFileSync(
        path.join(m2, "00-session-state.json"),
        JSON.stringify({ current_step: 3, steps: { "2": { status: "complete" } } }),
        "utf8",
      );
      const step2Ok = validateStepCompletionReceipt({ workspace: ws2, projectName: project, track: "bicep", stepId: "2" });
      assert.equal(step2Ok.complete, true, JSON.stringify(step2Ok));
    } finally {
      fs.rmSync(ws2, { recursive: true, force: true });
    }

    // Step 3.5 Governance receipt MUST require both 04-governance-constraints.md AND 04-governance-constraints.json
    fs.writeFileSync(
      path.join(metaDir, "00-session-state.json"),
      JSON.stringify({ current_step: 4, steps: { "3_5": { status: "complete" } } }),
      "utf8",
    );
    fs.writeFileSync(path.join(ws, "agent-output", project, "04-governance-constraints.md"), "# Governance\n", "utf8");
    const step35MissingJson = validateStepCompletionReceipt({ workspace: ws, projectName: project, track: "bicep", stepId: "3_5" });
    assert.equal(step35MissingJson.complete, false);
    fs.writeFileSync(path.join(contractsDir, "04-governance-constraints.json"), '{"discovery_status":"COMPLETE"}\n', "utf8");
    const step35Valid = validateStepCompletionReceipt({ workspace: ws, projectName: project, track: "bicep", stepId: "3_5" });
    assert.equal(step35Valid.complete, true, JSON.stringify(step35Valid));
    assert.ok(step35Valid.artifactHashes[`agent-output/${project}/contracts/04-governance-constraints.json`]);

    // Step 5 receipt requires project-root 05-iac-handoff.json (contracts-only is rejected)
    fs.writeFileSync(
      path.join(metaDir, "00-session-state.json"),
      JSON.stringify({ current_step: 5, steps: { "5": { status: "complete" } } }),
      "utf8",
    );
    const bicepDir = path.join(ws, "infra", "bicep", project);
    fs.mkdirSync(bicepDir, { recursive: true });
    fs.writeFileSync(path.join(bicepDir, "main.bicep"), "targetScope = 'resourceGroup'\n", "utf8");
    fs.writeFileSync(path.join(contractsDir, "05-iac-handoff.json"), '{"schema_version":"iac-handoff-v1"}\n', "utf8");
    const step5MissingRoot = validateStepCompletionReceipt({ workspace: ws, projectName: project, track: "bicep", stepId: "5" });
    assert.equal(step5MissingRoot.complete, false);
    fs.writeFileSync(path.join(ws, "agent-output", project, "05-iac-handoff.json"), '{"schema_version":"iac-handoff-v1"}\n', "utf8");
    const step5Valid = validateStepCompletionReceipt({ workspace: ws, projectName: project, track: "bicep", stepId: "5" });
    assert.equal(step5Valid.complete, true);
    const recon = reconcileStepState({ workspace: ws, projectName: project, track: "bicep", stepId: "5", isolatedHome });
    assert.equal(recon.receipt.complete, true);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
