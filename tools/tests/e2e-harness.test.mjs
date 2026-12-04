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
  assertTerraformPlanNonDestructive,
  generateCanaryTerraformFiles,
} from "../scripts/e2e-terraform-canary.mjs";
import {
  classifyHealEligibility,
  parseNameStatusZ,
  parsePorcelainZ,
  scrubAzureEnv,
  validateProtectedPaths,
} from "../scripts/e2e-self-heal.mjs";
import { evaluatePreToolGuard } from "../scripts/pretool-guard.mjs";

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
    " M plugins/apex/com.github.copilot/agents/07-deploy.agent.md\0";
  const entries = parsePorcelainZ(raw);
  const check = validateProtectedPaths(entries);
  assert.equal(check.ok, false);
  assert.equal(check.violations.length, 3);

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
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
