import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
import { aggregateTrackFailures, classifyCheckFailure } from "../scripts/check-e2e.mjs";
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
  bindCanaryParameters,
  bicepParamEnv,
  buildAgentDrivenPrompt,
  CANARY_SERVICE_SCOPE_ANSWERS,
  CANARY_USAGE_ASSUMPTIONS,
  recordStep6Deployment,
  resolveDeployDriver,
  STEP7_REQUIRED_DELIVERABLES,
  validateStep7AsBuiltCompletion,
} from "../scripts/e2e-bicep-canary.mjs";
import {
  assertCanaryTerraformConstraints,
  assertLocalBackendOnly,
  assertTerraformPlanNonDestructive,
  assertTerraformPlanSandboxScope,
  assertTerraformStaticPolicyGate,
  buildTerraformAgentDrivenPrompt,
  collectActiveTerraformModuleSources,
  generateCanaryTerraformFiles,
  runTerraformCanary,
  validateTerraformHandoff,
} from "../scripts/e2e-terraform-canary.mjs";
import { computeTreeHash } from "../scripts/validate-iac-handoff.mjs";
import { canonicalJson, sha256File } from "../scripts/_lib/json.mjs";
import {
  buildRepairEnv,
  buildVerifyEnv,
  classifyHealEligibility,
  parseNameStatusZ,
  parsePorcelainZ,
  runVerificationGates,
  scrubAzureEnv,
  validateProtectedPaths,
} from "../scripts/e2e-self-heal.mjs";
import { evaluatePreToolGuard, serializePreToolDecision } from "../scripts/pretool-guard.mjs";
import { resolveAvmCachePath } from "../scripts/_lib/avm-module-resolver.mjs";
import {
  acquireSandboxLock,
  buildScopedStepPrompt,
  canReuseFrozenStepReceipt,
  ensureIsolatedCopilotCache,
  formatStepTimingTable,
  invalidateStepAndDownstream,
  isTimeoutResult,
  materializeMarketplaceForE2E,
  modelArgs,
  reconcileStepState,
  releaseSandboxLock,
  resolveSpawnCommand,
  runAgentDrivenStepPipeline,
  validateStepCompletionReceipt,
  verifyPluginDirectoryDigest,
  verifyInstalledPluginDigests,
} from "../scripts/_lib/e2e-step-runner.mjs";
import {
  bindCostRequest,
  captureMcpResponse,
  executePricingQueryBatch,
  publishEstimate,
} from "../scripts/cost-estimate.mjs";
import {
  WAF_ASSESSMENT_PHASES,
  assertNoSymlinks,
  buildScopedWafPhasePrompt,
  buildWafAgentEnv,
  buildWafAssessmentPrompt,
  buildWafCopilotArgs,
  captureWafPhaseBaseline,
  normalizeWafPhaseId,
  restoreWafPhaseBaseline,
  runRecallHandoff,
  runWafPhasePipeline,
  seedBrownfieldIacWorkspace,
  validateWafPhaseReceipt,
  validateWafTerminalBundle,
} from "../scripts/e2e-waf-canary.mjs";
import { computeWafScores } from "../scripts/assessment-waf-scores.mjs";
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

test("unattended canaries grant path access so absolute tool paths cannot stall a run", () => {
  for (const name of ["bicep", "terraform", "rfi", "waf"]) {
    const source = fs.readFileSync(path.join(REPO_ROOT, `tools/scripts/e2e-${name}-canary.mjs`), "utf8");
    const allTools = source.match(/^\s*"--allow-all-tools",$/gm) ?? [];
    assert.ok(allTools.length > 0, name);
    assert.equal((source.match(/^\s*"--allow-all-paths",$/gm) ?? []).length, allTools.length, name);
  }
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

test("canary parameter binding fills required deploy inputs and rejects empty ones", () => {
  const declaredParams = {
    platformEngineeringPrincipalId: { type: "string" },
    platformEngineeringPrincipalType: { type: "string", defaultValue: "Group" },
    linuxFxVersion: { type: "string" },
  };
  const parameters = { platformEngineeringPrincipalId: { value: "" }, linuxFxVersion: { value: "" } };
  const bindings = { linuxFxVersion: "NODE|24-lts" };

  const bound = bindCanaryParameters({ parameters, declaredParams, bindings, operatorPrincipalId: "operator-id" });
  assert.equal(bound.platformEngineeringPrincipalId.value, "operator-id");
  assert.equal(bound.platformEngineeringPrincipalType.value, "User");
  assert.equal(bound.linuxFxVersion.value, "NODE|24-lts");

  assert.throws(
    () => bindCanaryParameters({ parameters, declaredParams, bindings }),
    /empty: platformEngineeringPrincipalId/,
  );
});

test("canary supplies the operator principal that a .bicepparam reads from the environment", () => {
  const source = [
    "param a = readEnvironmentVariable('APEX_MONITORING_PRINCIPAL_OBJECT_ID')",
    "param b = readEnvironmentVariable('APEX_MONITORING_PRINCIPAL_TYPE', 'Group')",
    "param c = readEnvironmentVariable('OTHER')",
  ].join("\n");
  assert.deepEqual(bicepParamEnv(source, "operator-id", {}), {
    APEX_MONITORING_PRINCIPAL_OBJECT_ID: "operator-id",
    APEX_MONITORING_PRINCIPAL_TYPE: "User",
  });
  const preset = { APEX_MONITORING_PRINCIPAL_OBJECT_ID: "preset", APEX_MONITORING_PRINCIPAL_TYPE: "Group" };
  assert.deepEqual(bicepParamEnv(source, "operator-id", preset), preset);
  assert.deepEqual(bicepParamEnv(source, null, {}), {});
});

test("bicep live harness records its own Step 6 deployment before Step 7", () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-step6-"));
  try {
    const projectDir = path.join(runDir, "project");
    const statePath = path.join(projectDir, "_meta", "00-session-state.json");
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const write = (status) =>
      fs.writeFileSync(
        statePath,
        JSON.stringify({
          steps: { 6: { status } },
          decisions: { phase_scopes: { 5: { input_ids: ["a"], environments: ["dev"] } } },
        }),
      );
    const calls = [];
    const recall = (args) => (calls.push(args[0]), { ok: true });

    write("pending");
    recordStep6Deployment({ projectDir, runDir, recall });
    assert.deepEqual(calls, ["decide", "checkpoint", "start-step", "complete-step"]);
    assert.throws(
      () => recordStep6Deployment({ projectDir, runDir, recall: () => ({ ok: false, stdout: "blocked" }) }),
      /Recording Step 6 failed at decide: blocked/,
    );

    write("complete");
    calls.length = 0;
    recordStep6Deployment({ projectDir, runDir, recall });
    assert.deepEqual(calls, []);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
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

test("parallel E2E installs isolate Copilot marketplace cache by run home", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apex-copilot-cache-"));
  try {
    const bicepHome = path.join(root, "bicep-home");
    const terraformHome = path.join(root, "terraform-home");
    const inheritedCache = path.join(root, "shared-ambient-cache");
    const bicepEnv = { COPILOT_HOME: bicepHome, COPILOT_CACHE_HOME: inheritedCache };
    const terraformEnv = { COPILOT_HOME: terraformHome, COPILOT_CACHE_HOME: inheritedCache };
    const bicepCache = ensureIsolatedCopilotCache(bicepHome, bicepEnv);
    const terraformCache = ensureIsolatedCopilotCache(terraformHome, terraformEnv);
    assert.equal(bicepCache, bicepEnv.COPILOT_CACHE_HOME);
    assert.equal(terraformCache, terraformEnv.COPILOT_CACHE_HOME);
    assert.notEqual(bicepCache, terraformCache);
    assert.equal(fs.statSync(bicepCache).isDirectory(), true);
    assert.equal(fs.statSync(terraformCache).isDirectory(), true);
    assert.notEqual(bicepCache, inheritedCache);
    assert.notEqual(terraformCache, inheritedCache);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("canaries pin the agent model only when APEX_E2E_MODEL is set", () => {
  assert.deepEqual(modelArgs({}), []);
  assert.deepEqual(modelArgs({ APEX_E2E_MODEL: "claude-sonnet-5.6" }), ["--model", "claude-sonnet-5.6"]);
});

test("E2E marketplace materialization preserves the source candidate and verifies its digest", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apex-marketplace-materialization-"));
  try {
    const source = path.join(root, "source");
    const destination = path.join(root, "isolated-home", "candidate-marketplace");
    fs.mkdirSync(path.join(source, "plugins", "apex"), { recursive: true });
    fs.writeFileSync(path.join(source, "plugins", "apex", "plugin.json"), '{"name":"apex"}\n', "utf8");
    const sourceHash = verifyPluginDirectoryDigest(source).sha256;
    const materialized = materializeMarketplaceForE2E(source, destination, sourceHash);
    assert.equal(materialized.sha256, sourceHash);
    assert.equal(fs.existsSync(path.join(source, "plugins", "apex", "plugin.json")), true);
    assert.equal(fs.readFileSync(path.join(destination, "plugins", "apex", "plugin.json"), "utf8"), '{"name":"apex"}\n');
    assert.throws(() => materializeMarketplaceForE2E(source, destination, "0".repeat(64)), /digest mismatch/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("installed plugin digest verification catches source or installed subtree mutation", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apex-installed-digest-"));
  try {
    const source = path.join(root, "source");
    const installed = path.join(root, "installed");
    fs.mkdirSync(path.join(source, "plugins", "apex"), { recursive: true });
    fs.mkdirSync(installed, { recursive: true });
    fs.writeFileSync(path.join(source, "plugins", "apex", "plugin.json"), '{"name":"apex"}\n', "utf8");
    fs.writeFileSync(path.join(installed, "plugin.json"), '{"name":"apex"}\n', "utf8");
    const sourceDigest = verifyPluginDirectoryDigest(source).sha256;
    const installedDigest = createHash("sha256")
      .update(`plugin.json\0${sha256File(path.join(installed, "plugin.json"))}\n`)
      .digest("hex");
    const verify = () =>
      verifyInstalledPluginDigests({
        pluginDir: source,
        installedPluginDir: installed,
        expectedMarketplaceDigest: sourceDigest,
        expectedPluginSubtreeDigest: installedDigest,
      });
    assert.deepEqual(verify().pluginSubtreeDigest, installedDigest);
    fs.writeFileSync(path.join(installed, "plugin.json"), '{"name":"changed"}\n', "utf8");
    assert.throws(verify, /Installed APEX plugin digest changed/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("frozen completed receipt is reused only for downstream cost validation drift", () => {
  const frozen = {
    complete: true,
    stateComplete: true,
    missingArtifacts: [],
    artifactHashes: { "contracts/02-cost-estimate.json": "a".repeat(64) },
  };
  assert.equal(
    canReuseFrozenStepReceipt(
      {
        complete: false,
        stateComplete: true,
        missingArtifacts: ["cost estimate failed validateEstimate: Original manifest inputs changed"],
      },
      { receipt: frozen },
    ),
    true,
  );
  assert.equal(
    canReuseFrozenStepReceipt(
      {
        complete: false,
        stateComplete: true,
        missingArtifacts: ["agent-output/canary/02-architecture-assessment.md"],
      },
      { receipt: frozen },
    ),
    false,
  );
  assert.equal(
    canReuseFrozenStepReceipt(
      {
        complete: false,
        stateComplete: false,
        missingArtifacts: ["cost estimate failed validateEstimate: Original manifest inputs changed"],
      },
      { receipt: frozen },
    ),
    false,
  );
});

test("installed AVM resolver cache stays under PLUGIN_DATA instead of the package root", () => {
  const previousApexData = process.env.APEX_PLUGIN_DATA;
  const previousPluginData = process.env.PLUGIN_DATA;
  try {
    const pluginData = path.join(os.tmpdir(), "apex-avm-cache-data");
    process.env.APEX_PLUGIN_DATA = pluginData;
    delete process.env.PLUGIN_DATA;
    assert.equal(resolveAvmCachePath(), path.join(pluginData, "avm-module-cache.json"));
    delete process.env.APEX_PLUGIN_DATA;
    process.env.PLUGIN_DATA = pluginData;
    assert.equal(resolveAvmCachePath(), path.join(pluginData, "avm-module-cache.json"));
  } finally {
    if (previousApexData === undefined) delete process.env.APEX_PLUGIN_DATA;
    else process.env.APEX_PLUGIN_DATA = previousApexData;
    if (previousPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = previousPluginData;
  }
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
    assert.equal(blocked?.decision, "deny");
    assert.deepEqual(Object.keys(blocked).sort(), ["decision", "reason"]);
    assert.deepEqual(serializePreToolDecision({ hook_event_name: "PreToolUse" }, blocked), blocked);
    assert.equal(serializePreToolDecision({ toolName: "powershell" }, blocked)?.permissionDecision, "deny");
    assert.equal(serializePreToolDecision({ toolName: "powershell" }, blocked)?.hookSpecificOutput?.permissionDecision, "deny");

    const blockedShellProfile = evaluatePreToolGuard({
      hook_event_name: "PreToolUse",
      cwd: ws,
      tool_name: "RunCommand",
      tool_input: { cmd: "not the evaluated command" },
      tool_profile: {
        name: "shell",
        input: { command: "az group delete --name rg-profile --yes" },
      },
    });
    assert.equal(blockedShellProfile?.decision, "deny");
    assert.deepEqual(Object.keys(blockedShellProfile).sort(), ["decision", "reason"]);

    for (const operation of [
      { kind: "write", path: path.join(ws, "azure.yaml") },
      { kind: "edit", path: path.join(ws, ".azure", "plan.md") },
      { kind: "move", from: path.join(ws, "notes.md"), to: path.join(ws, "azure.yaml") },
      { kind: "move", from: path.join(ws, "azure.yaml"), to: path.join(ws, "notes.md") },
      { kind: "delete", path: path.join(ws, ".azure", "plan.md") },
    ]) {
      const deniedFileProfile = evaluatePreToolGuard({
        hook_event_name: "PreToolUse",
        cwd: ws,
        tool_name: "EditFiles",
        tool_input: { operation },
        tool_profile: {
          name: "file.modify",
          input: { operations: [operation] },
        },
      });
      assert.equal(deniedFileProfile?.decision, "deny", `Expected file.modify operation to be denied: ${JSON.stringify(operation)}`);
      assert.deepEqual(Object.keys(deniedFileProfile).sort(), ["decision", "reason"]);
    }

    const escapeDir = path.join(ws, "infra", "bicep", "bicep-canary", "escape");
    fs.mkdirSync(path.dirname(escapeDir), { recursive: true });
    fs.symlinkSync(ws, escapeDir, process.platform === "win32" ? "junction" : "dir");
    assert.equal(
      evaluatePreToolGuard({
        hook_event_name: "PreToolUse",
        cwd: ws,
        tool_name: "EditFiles",
        tool_input: {},
        tool_profile: {
          name: "file.modify",
          input: { operations: [{ kind: "edit", path: path.join(escapeDir, "azure.yaml") }] },
        },
      })?.decision,
      "deny",
    );

    assert.equal(
      evaluatePreToolGuard({
        hook_event_name: "PreToolUse",
        cwd: ws,
        tool_name: "EditFiles",
        tool_input: {},
        tool_profile: {
          name: "file.modify",
          input: { operations: [{ kind: "edit", path: path.join(ws, "agent-output", "bicep-canary", "01-requirements.md") }] },
        },
      }),
      null,
    );

    fs.writeFileSync(stateFile, JSON.stringify({ steps: { "6": { status: "in_progress" } } }), "utf8");
    const allowed = evaluatePreToolGuard({
      cwd: ws,
      toolName: "powershell",
      toolArgs: { command: "az deployment group create -g rg-test -f infra/bicep/bicep-canary/main.bicep" },
    });
    assert.equal(allowed, null);

    // Precedence fence: blocks upstream azure-prepare/azure-validate/azure-deploy/azure-enterprise-infra-planner/azure-app-onboard,
    // repo-root azure.yaml/.azure across create/apply_patch/multi_replace/shell redirects, and non-co-located azd
    for (const upstreamSkill of [
      "azure-prepare",
      "azure-validate",
      "azure-deploy",
      "azure-enterprise-infra-planner",
      "azure-app-onboard",
      "discover-azure-skills",
    ]) {
      const deniedSkill = evaluatePreToolGuard({
        cwd: ws,
        toolName: "skill",
        toolArgs: { skill: upstreamSkill },
      });
      assert.equal(deniedSkill?.decision, "deny");
      assert.match(deniedSkill?.reason ?? "", /precedence guardrail overruled upstream/i);
    }
    assert.equal(
      evaluatePreToolGuard({ cwd: ws, toolName: "skill", toolArgs: { skill: "apex-iac-common" } }),
      null,
    );
    assert.equal(
      evaluatePreToolGuard({ cwd: ws, toolName: "create", toolArgs: { path: path.join(ws, "azure.yaml") } })?.decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolGuard({
        cwd: ws,
        toolName: "apply_patch",
        toolArgs: { input: "*** Begin Patch\n*** Add File: azure.yaml\n+name: x\n*** End Patch" },
      })?.decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolGuard({
        cwd: ws,
        toolName: "apply_patch",
        toolArgs: { input: "*** Begin Patch\n*** Update File: notes.md\n*** Move to: azure.yaml\n*** End Patch" },
      })?.decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolGuard({
        cwd: ws,
        toolName: "multi_replace_string_in_file",
        toolArgs: { replacements: [{ filePath: path.join(ws, "azure.yaml"), oldString: "a", newString: "b" }] },
      })?.decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolGuard({
        cwd: ws,
        toolName: "bash",
        toolArgs: { command: "cat > azure.yaml <<EOF\nname: x\nEOF" },
      })?.decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolGuard({
        cwd: ws,
        toolName: "powershell",
        toolArgs: { command: "Set-Content -Path .azure/plan.md -Value 'bad'" },
      })?.decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolGuard({
        cwd: ws,
        toolName: "bash",
        toolArgs: { command: "mv azure.yaml notes.md" },
      })?.decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolGuard({
        cwd: ws,
        toolName: "powershell",
        toolArgs: { command: "Move-Item -Path azure.yaml -Destination notes.md" },
      })?.decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolGuard({
        cwd: ws,
        toolName: "create",
        toolArgs: { path: path.join(ws, "infra/bicep/bicep-canary/.azure/plan.md") },
      })?.decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolGuard({
        cwd: ws,
        toolName: "create",
        toolArgs: { path: path.join(ws, "infra/bicep/bicep-canary/azure.yaml") },
      }),
      null,
    );
    assert.equal(
      evaluatePreToolGuard({ cwd: ws, toolName: "powershell", toolArgs: { command: "azd init" } })?.decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolGuard({ cwd: ws, toolName: "powershell", toolArgs: { command: "azd -C . init" } })?.decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolGuard({ cwd: ws, toolName: "powershell", toolArgs: { command: "azd env new bicep-canary-dev" } })?.decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolGuard({ cwd: ws, toolName: "powershell", toolArgs: { command: "azd --cwd . env new bicep-canary-dev" } })?.decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolGuard({ cwd: ws, toolName: "powershell", toolArgs: { command: "azd -C infra/bicep env new bicep-canary-dev" } })?.decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolGuard({ cwd: ws, toolName: "powershell", toolArgs: { command: "azd -C infra/bicep/.. env new bicep-canary-dev" } })?.decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolGuard({
        cwd: ws,
        toolName: "powershell",
        toolArgs: { command: "(cd infra/bicep/bicep-canary); azd env new bicep-canary-dev" },
      })?.decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolGuard({
        cwd: ws,
        toolName: "powershell",
        toolArgs: { command: "azd -C infra/bicep/bicep-canary env list" },
      }),
      null,
    );
    assert.equal(
      evaluatePreToolGuard({
        cwd: ws,
        toolName: "powershell",
        toolArgs: { command: "cd infra/bicep/bicep-canary && azd provision --no-prompt" },
      }),
      null,
    );

    // Step 6 pending: read-only azd provision --preview (including Set-Location -Path and subshell) MUST pass,
    // while leading-flag azd -C ... provision, terraform -chdir=... apply, and az aks create MUST be blocked
    fs.writeFileSync(stateFile, JSON.stringify({ steps: { "6": { status: "pending" } } }), "utf8");
    assert.equal(
      evaluatePreToolGuard({
        cwd: ws,
        toolName: "powershell",
        toolArgs: { command: "Set-Location -Path infra/bicep/bicep-canary; azd provision --preview" },
      }),
      null,
    );
    assert.equal(
      evaluatePreToolGuard({
        cwd: ws,
        toolName: "bash",
        toolArgs: { command: "(cd infra/bicep/bicep-canary && azd provision --preview)" },
      }),
      null,
    );
    assert.equal(
      evaluatePreToolGuard({
        cwd: ws,
        toolName: "powershell",
        toolArgs: { command: "azd -C infra/bicep/bicep-canary provision --no-prompt" },
      })?.decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolGuard({
        cwd: ws,
        toolName: "bash",
        toolArgs: { command: "terraform -chdir=infra/terraform/bicep-canary apply -auto-approve" },
      })?.decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolGuard({
        cwd: ws,
        toolName: "bash",
        toolArgs: { command: "az aks create -g rg-test -n aks-demo" },
      })?.decision,
      "deny",
    );
    // Env-assignment prefixes, env/timeout wrappers, and nested bash -c / pwsh -Command must also be blocked when Step 6 is pending
    for (const wrappedCmd of [
      "AZURE_CORE_ONLY_SHOW_ERRORS=true az group delete --name rg-demo --yes",
      "env TF_IN_AUTOMATION=1 terraform -chdir=infra/terraform/bicep-canary apply -auto-approve",
      "timeout 60 terraform -chdir=infra/terraform/bicep-canary apply -auto-approve",
      "bash -c 'az group delete --name rg-demo --yes'",
      "pwsh -Command 'azd init'",
    ]) {
      assert.equal(
        evaluatePreToolGuard({ cwd: ws, toolName: "bash", toolArgs: { command: wrappedCmd } })?.decision,
        "deny",
        `Expected wrapped command to be denied: ${wrappedCmd}`,
      );
    }
    assert.equal(
      evaluatePreToolGuard({ cwd: ws, toolName: "bash", toolArgs: { command: "command -v az" } }),
      null,
    );

    // Onboarded workspace (.apex/defaults.json without 00-session-state.json yet) also enforces precedence fence
    const freshWs = fs.mkdtempSync(path.join(os.tmpdir(), "apex-guard-fresh-"));
    try {
      fs.mkdirSync(path.join(freshWs, ".apex"), { recursive: true });
      fs.writeFileSync(path.join(freshWs, ".apex", "defaults.json"), '{"region":"swedencentral"}', "utf8");
      assert.equal(
        evaluatePreToolGuard({ cwd: freshWs, toolName: "skill", toolArgs: { skill: "azure-prepare" } })?.decision,
        "deny",
      );
      assert.equal(
        evaluatePreToolGuard({ cwd: freshWs, toolName: "create", toolArgs: { path: path.join(freshWs, "azure.yaml") } })?.decision,
        "deny",
      );
    } finally {
      fs.rmSync(freshWs, { recursive: true, force: true });
    }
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

    for (const field of [
      "service_tier",
      "compute_host",
      "relational_db",
      "non_relational_store",
      "storage_needs",
      "messaging_events",
      "supporting_services",
      "data_residency",
      "budget_alert_recipient_role",
      "app_startup_dependencies",
      "monitoring_owner",
    ]) {
      const answer = CANARY_SERVICE_SCOPE_ANSWERS.find((line) => line.startsWith(`- ${field}:`));
      assert.ok(answer, `missing canary answer for ${field}`);
      assert.ok(prompt.includes(answer), `Bicep prompt omits ${field}`);
    }
    assert.match(CANARY_USAGE_ASSUMPTIONS, /Private Endpoints \([^)]*not per endpoint\)/);
    assert.ok(prompt.includes(CANARY_USAGE_ASSUMPTIONS));
    assert.ok(tfPrompt.includes(CANARY_USAGE_ASSUMPTIONS));
    for (const text of [prompt, tfPrompt]) {
      assert.match(text, /global or location-less \(Private DNS zones/);
    }
    // Multi-file modular Terraform constraint check
    const modularSources = [
      { path: "providers.tf", content: 'terraform { backend "local" { path = "terraform.tfstate" } }' },
      { path: "compute.tf", content: 'resource "azurerm_service_plan" "p" { sku_name = "P0v4" zone_balancing_enabled = false }\nresource "azurerm_linux_web_app" "a" { public_network_access_enabled = false }' },
      { path: "data.tf", content: 'resource "azurerm_storage_account" "s" { public_network_access_enabled = false }\nresource "azurerm_log_analytics_workspace" "l" {}\nresource "azurerm_user_assigned_identity" "u" {}' },
      { path: "network.tf", content: 'resource "azurerm_private_endpoint" "pe" {}\nresource "azurerm_private_dns_zone" "dns" {}' },
    ];
    assert.equal(assertCanaryTerraformConstraints(modularSources).ok, true);

    const modularWithActiveZones = [
      ...modularSources,
      { path: ".terraform/modules/trusted_avm/locals.tf", content: 'resource "azurerm_example" "zone" { zones = ["1"] }' },
    ];
    assert.equal(assertCanaryTerraformConstraints(modularWithActiveZones).ok, false);

    const modularWithQuotedZonalText = [
      ...modularSources,
      {
        path: ".terraform/modules/trusted_avm/main.tf",
        content:
          'precondition { condition = false error_message = "zone_balancing_enabled = true is unsupported" }',
      },
    ];
    assert.equal(assertCanaryTerraformConstraints(modularWithQuotedZonalText).ok, true);

    const modularWithDeprecatedDelegation = [
      ...modularSources,
      {
        path: "vnet.tf",
        content:
          'module "vnet" { source = "Azure/avm-res-network-virtualnetwork/azurerm" version = "0.23.0" subnets = { app = { name = "app" address_prefixes = ["10.0.0.0/24"] delegation = [{ name = "app" service_delegation = { name = "Microsoft.Web/serverFarms" } }] } } }',
      },
    ];
    const delegationResult = assertCanaryTerraformConstraints(modularWithDeprecatedDelegation);
    assert.equal(delegationResult.ok, false);
    assert.ok(delegationResult.errors.some((e) => /plural delegations/.test(e)));
    const modularWithCurrentDelegation = modularWithDeprecatedDelegation.map((source) =>
      source.path === "vnet.tf"
        ? {
            ...source,
            content: source.content.replace(
              "delegation = [{",
              'delegations = [{ name = "Microsoft.Web/serverFarms"',
            ),
          }
        : source,
    );
    assert.equal(assertCanaryTerraformConstraints(modularWithCurrentDelegation).ok, true);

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

test("terraform handoff validation enforces iac-handoff-v1 schema, verdict, and tree hash, and requires sandbox-auto-approve for live mode", async () => {
  await assert.rejects(
    () => runTerraformCanary({ mode: "live", sandboxAutoApprove: false, agentDriven: true }),
    /sandbox-auto-approve/,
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

    // Valid canonical handoff with not-applicable row omitting iac_ref must pass
    const handoffWithNa = {
      ...validHandoff,
      governance_attestation: {
        ...validHandoff.governance_attestation,
        rows: [
          {
            policy_id: "/providers/Microsoft.Authorization/policyDefinitions/vm-sku",
            resource_logical_name: "none",
            status: "not-applicable",
          },
        ],
      },
    };
    fs.writeFileSync(handoffPath, JSON.stringify(handoffWithNa, null, 2), "utf8");
    const parsed = validateTerraformHandoff(ws, handoffPath);
    assert.equal(parsed.iac_tool, "Terraform");
    assert.equal(parsed.governance_attestation.rows[0].status, "not-applicable");

    // ResourceGroup-scoped Bicep handoff accepts az bicep build validate_gate pre-deploy
    const { validationEvidenceErrors } = await import("../scripts/validate-iac-handoff.mjs");
    assert.deepEqual(
      validationEvidenceErrors({
        iac_tool: "Bicep",
        entrypoint: { path: "infra/bicep/bicep-canary/main.bicep", kind: "bicep-main", scope: "resourceGroup" },
        validation_summary: {
          verdict: "APPROVED",
          validate_gate: { command: "az bicep build --file infra/bicep/bicep-canary/main.bicep", exit_code: 0, stdout_sha256: "0".repeat(64) },
        },
        governance_attestation: { l2_summary: { mismatched: 0, verified_at: new Date().toISOString() } },
      }),
      [],
    );
    // Pre-provision Terraform handoff accepts terraform validate when data azurerm_resource_group does not exist yet
    assert.deepEqual(
      validationEvidenceErrors({
        iac_tool: "Terraform",
        entrypoint: { path: "infra/terraform/terraform-canary", kind: "terraform-root" },
        validation_summary: {
          verdict: "APPROVED",
          validate_gate: { command: "terraform validate", exit_code: 0, stdout_sha256: "0".repeat(64) },
        },
        governance_attestation: { l2_summary: { mismatched: 0, verified_at: new Date().toISOString() } },
      }),
      [],
    );
    // Subscription-scoped Bicep handoff still rejects bicep build without az deployment sub validate
    assert.equal(
      validationEvidenceErrors({
        iac_tool: "Bicep",
        entrypoint: { path: "infra/bicep/bicep-canary/main.bicep", kind: "bicep-main", scope: "subscription" },
        validation_summary: {
          verdict: "APPROVED",
          validate_gate: { command: "az bicep build --file infra/bicep/bicep-canary/main.bicep", exit_code: 0, stdout_sha256: "0".repeat(64) },
        },
      }).length,
      1,
    );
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
      steps: [{ id: "1", label: "Custom label", owner: "apex:requirements" }],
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
    // The timing table follows the caller's step list (e.g. the optional design step).
    assert.match(res.timingTable, /1 \(Custom label\)/);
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
            const preserved = path.join(contractsDir, "02-cost-estimate.failed-attempt-1.json");
            fs.writeFileSync(preserved, JSON.stringify({ status: "FAILED" }), "utf8");
            fs.utimesSync(preserved, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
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

    // Timeout-interrupted 'started' review attempt (with zero completed rubber-duck events) is owner-reconciled as failed/empty
    fs.writeFileSync(
      path.join(metaDir, "00-session-state.json"),
      JSON.stringify({
        current_step: 4,
        steps: { "4": { status: "in_progress" } },
        review_attempts: [
          {
            schema_version: "review-attempt-v1",
            id: "plan-pass1",
            step: "4",
            kind: "invocation",
            input_digest: "a".repeat(64),
            outcome: "started",
            retry_of: null,
            recorded_at: "2026-12-17T09:00:00Z",
          },
        ],
      }),
      "utf8",
    );
    const timeoutRecon = reconcileStepState({
      workspace: ws,
      projectName: project,
      track: "terraform",
      stepId: "4",
      isolatedHome,
      priorReviewIds: new Set(["rd-step1-old", "rd-step2-new"]),
      timedOut: true,
    });
    assert.match(timeoutRecon.resumeGuidance, /plan-pass1.*owner-reconciled.*empty-output-retry/i);
    const updatedState = JSON.parse(fs.readFileSync(path.join(metaDir, "00-session-state.json"), "utf8"));
    assert.equal(updatedState.review_attempts.at(-1).outcome, "failed");
    assert.equal(updatedState.review_attempts.at(-1).review_output, "empty");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("Step 3.5 private-policy receipt resolves via explicit isolated xdgStateHome", () => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apex-step35-priv-ws-")));
  const xdg = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apex-step35-priv-xdg-")));
  try {
    const project = "bicep-canary";
    const metaDir = path.join(ws, "agent-output", project, "_meta");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.writeFileSync(path.join(ws, "agent-output", project, "04-governance-constraints.md"), "# Gov\n", "utf8");

    const scopeRef = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const wsHash = createHash("sha256").update(canonicalJson(ws)).digest("hex");
    const scopeDir = path.join(xdg, "apex", "policy", wsHash, scopeRef);
    fs.mkdirSync(scopeDir, { recursive: true });
    const scopeObj = {
      project,
      workspace: wsHash,
      authorized: true,
      policy_read_scope: "subscription-and-inherited",
      request_id: "req-1",
      owner: "apex:governance",
      environments: ["dev"],
    };
    const scopeSha = createHash("sha256").update(canonicalJson(scopeObj)).digest("hex");
    fs.writeFileSync(path.join(scopeDir, "scope.json"), `${JSON.stringify(scopeObj, null, 2)}\n`, { mode: 0o600 });
    fs.writeFileSync(
      path.join(scopeDir, "04-governance-constraints.json"),
      `${JSON.stringify({ discovery_status: "COMPLETE" })}\n`,
      { mode: 0o600 },
    );

    fs.writeFileSync(
      path.join(metaDir, "00-session-state.json"),
      JSON.stringify({
        current_step: 4,
        steps: { "3_5": { status: "complete" } },
        decisions: {
          material_inputs: {
            azure_read_scope: {
              request_id: "req-1",
              owner: "apex:governance",
              environments: ["dev"],
              value: { scope_ref: scopeRef, scope_sha256: scopeSha },
            },
          },
        },
      }),
      "utf8",
    );

    // Without isolated xdgStateHome, receipt fails to find private store
    const missing = validateStepCompletionReceipt({ workspace: ws, projectName: project, track: "bicep", stepId: "3_5" });
    assert.equal(missing.complete, false);

    // With explicit isolated xdgStateHome, receipt resolves private policy JSON cleanly
    const valid = validateStepCompletionReceipt({
      workspace: ws,
      projectName: project,
      track: "bicep",
      stepId: "3_5",
      xdgStateHome: xdg,
    });
    assert.equal(valid.complete, true, JSON.stringify(valid));
    assert.ok(valid.artifactHashes["private:04-governance-constraints.json"]);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(xdg, { recursive: true, force: true });
  }
});

test("pre-step baseline snapshot and --from-step K restore clean pre-step state and format timing table", async () => {
  const runDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apex-baseline-run-")));
  const ws = path.join(runDir, "workspace");
  const isolatedHome = path.join(runDir, "home");
  const baselinesDir = path.join(runDir, "baselines");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(isolatedHome, { recursive: true });
  try {
    const project = "bicep-canary";
    const metaDir = path.join(ws, "agent-output", project, "_meta");
    const contractsDir = path.join(ws, "agent-output", project, "contracts");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(contractsDir, { recursive: true });

    const twoSteps = [
      { id: "1", label: "Requirements", owner: "apex:requirements" },
      { id: "4", label: "IaC Planner", owner: "apex:iac-planner" },
    ];

    // Run 1: Step 1 succeeds, Step 4 writes a polluted file then fails
    await assert.rejects(
      () =>
        runAgentDrivenStepPipeline({
          workspace: ws,
          projectName: project,
          track: "bicep",
          isolatedHome,
          baselinesDir,
          basePrompt: "base",
          steps: twoSteps,
          invokeStep: async ({ step }) => {
            if (step.id === "1") {
              fs.writeFileSync(path.join(ws, "agent-output", project, "01-requirements.md"), "# Req\n", "utf8");
              fs.writeFileSync(path.join(contractsDir, "sku-manifest.json"), '{"schema_version":"sku-manifest-v1"}\n', "utf8");
              fs.writeFileSync(
                path.join(metaDir, "00-session-state.json"),
                JSON.stringify({ current_step: 4, steps: { "1": { status: "complete" } } }),
                "utf8",
              );
              return { ok: true, status: 0, stdout: "step 1 ok", stderr: "" };
            }
            fs.writeFileSync(path.join(ws, "agent-output", project, "polluted.txt"), "dirty", "utf8");
            return { ok: false, status: 1, stdout: "", stderr: "step 4 failed" };
          },
        }),
      /Step 4/,
    );
    assert.equal(fs.existsSync(path.join(ws, "agent-output", project, "polluted.txt")), true);

    // Run 2: Resume --from-step 4 restores pre-Step-4 baseline (polluted.txt gone), skips Step 1, executes Step 4
    const executed = [];
    const res = await runAgentDrivenStepPipeline({
      workspace: ws,
      projectName: project,
      track: "bicep",
      isolatedHome,
      baselinesDir,
      fromStep: "4",
      basePrompt: "base",
      steps: twoSteps,
      invokeStep: async ({ step }) => {
        executed.push(step.id);
        assert.equal(fs.existsSync(path.join(ws, "agent-output", project, "polluted.txt")), false);
        fs.writeFileSync(path.join(ws, "agent-output", project, "04-implementation-plan.md"), "# Plan\n", "utf8");
        const st = JSON.parse(fs.readFileSync(path.join(metaDir, "00-session-state.json"), "utf8"));
        st.steps["4"] = { status: "complete" };
        fs.writeFileSync(path.join(metaDir, "00-session-state.json"), JSON.stringify(st), "utf8");
        return { ok: true, status: 0, stdout: "step 4 ok", stderr: "" };
      },
    });
    assert.deepEqual(executed, ["4"]);
    assert.equal(res.steps["1"].outcome, "already_complete");
    assert.equal(res.steps["4"].outcome, "completed");
    const table = formatStepTimingTable({ track: "bicep", steps: res.steps, durationMs: res.durationMs });
    assert.match(table, /\| bicep \| 1 \(Requirements\) \| already_complete \|/);
    assert.match(table, /\| bicep \| 4 \(IaC Planner\) \| completed \|/);
    assert.match(table, /\| \*\*bicep\*\* \| \*\*TOTAL\*\* \|/);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("atomic cross-track sandbox live lock enforces ownership and handles concurrent processes on Windows/POSIX", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-live-lock-test-"));
  const lockFile = path.join(tmpDir, "sandbox.lock");
  try {
    // 1. Acquire lock, verify second caller is blocked (never evicted while PID is alive)
    const h1 = acquireSandboxLock(lockFile, { track: "bicep", runId: "r1" });
    assert.throws(() => acquireSandboxLock(lockFile, { track: "terraform", runId: "r2" }), /Sandbox live lock is held/);

    // 2. Wrong owner handle cannot release active lock
    const spoofed = { lockFile, pid: process.pid, ownerToken: "wrong", nonce: "wrong", released: false };
    assert.equal(releaseSandboxLock(spoofed), false);
    assert.equal(fs.existsSync(lockFile), true);

    // 3. Legitimate owner releases cleanly
    assert.equal(h1.release(), true);
    assert.equal(fs.existsSync(lockFile), false);

    // 4. Provably dead PID lock is automatically evicted
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: 99999999, ownerToken: "dead", nonce: "dead", track: "bicep", runId: "old" }),
      "utf8",
    );
    const h2 = acquireSandboxLock(lockFile, { track: "terraform", runId: "r3" });
    assert.equal(h2.release(), true);

    // 5. Concurrent child processes racing on the same lock: exactly 1 acquires, 1 fails
    const runnerUrl = new URL("../scripts/_lib/e2e-step-runner.mjs", import.meta.url).href;
    const workerCode = `
      import { acquireSandboxLock } from ${JSON.stringify(runnerUrl)};
      const lockFile = process.argv[1];
      try {
        const h = acquireSandboxLock(lockFile, { track: "race", runId: String(process.pid) });
        await new Promise((r) => setTimeout(r, 400));
        h.release();
        process.exit(0);
      } catch {
        process.exit(42);
      }
    `;
    const spawnWorker = () =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", workerCode, lockFile], {
          windowsHide: true,
          stdio: "ignore",
        });
        child.on("close", (code) => resolve(code));
      });
    const codes = await Promise.all([spawnWorker(), spawnWorker()]);
    assert.equal(codes.filter((c) => c === 0).length, 1, `Expected exactly 1 lock winner, got codes=${JSON.stringify(codes)}`);
    assert.equal(codes.filter((c) => c === 42).length, 1, `Expected exactly 1 lock loser, got codes=${JSON.stringify(codes)}`);

    // 6. Concurrent contenders racing against an existing dead-PID stale lock: exactly 1 reclaims and holds it
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: 99999998, ownerToken: "stale", nonce: "stale", track: "bicep", runId: "dead" }),
      "utf8",
    );
    const staleCodes = await Promise.all([spawnWorker(), spawnWorker()]);
    assert.equal(staleCodes.filter((c) => c === 0).length, 1, `Expected exactly 1 stale-lock winner, got ${JSON.stringify(staleCodes)}`);
    assert.equal(staleCodes.filter((c) => c === 42).length, 1, `Expected exactly 1 stale-lock loser, got ${JSON.stringify(staleCodes)}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Bicep assertWhatIfNonDestructive enforces effective RG scope and rejects deploymentScripts", () => {
  const rg = "rg-apex-e2e-test";
  const inScopeId = `/subscriptions/${APPROVED_SANDBOX_SUBSCRIPTION_ID}/resourceGroups/${rg}/providers/Microsoft.Storage/storageAccounts/st1`;
  const extInScopeId = `[extensionResourceId('${inScopeId}/blobServices/default/containers/canarydata', 'Microsoft.Authorization/roleAssignments', guid('${inScopeId}'))]`;
  const okRes = assertWhatIfNonDestructive(
    {
      changes: [
        { changeType: "Create", resourceId: inScopeId, after: { type: "Microsoft.Storage/storageAccounts" } },
        { changeType: "Create", resourceId: extInScopeId },
      ],
    },
    { expectedSubscription: APPROVED_SANDBOX_SUBSCRIPTION_ID, expectedRg: rg },
  );
  assert.equal(okRes.ok, true, JSON.stringify(okRes.errors));

  const outOfScopeId = `/subscriptions/${APPROVED_SANDBOX_SUBSCRIPTION_ID}/resourceGroups/rg-other/providers/Microsoft.Storage/storageAccounts/st1`;
  const extOutOfScopeId = `[extensionResourceId('${outOfScopeId}/blobServices/default/containers/canarydata', 'Microsoft.Authorization/roleAssignments', guid('x'))]`;
  const badScope = assertWhatIfNonDestructive(
    { changes: [{ changeType: "Create", resourceId: outOfScopeId }, { changeType: "Create", resourceId: extOutOfScopeId }] },
    { expectedSubscription: APPROVED_SANDBOX_SUBSCRIPTION_ID, expectedRg: rg },
  );
  assert.equal(badScope.ok, false);
  assert.equal(badScope.outOfScopeIds.length, 2);

  const scriptId = `/subscriptions/${APPROVED_SANDBOX_SUBSCRIPTION_ID}/resourceGroups/${rg}/providers/Microsoft.Resources/deploymentScripts/runme`;
  const badScript = assertWhatIfNonDestructive(
    { changes: [{ changeType: "Create", resourceId: scriptId, after: { type: "Microsoft.Resources/deploymentScripts" } }] },
    { expectedSubscription: APPROVED_SANDBOX_SUBSCRIPTION_ID, expectedRg: rg },
  );
  assert.equal(badScript.ok, false);
  assert.equal(badScript.forbiddenResourceIds.length, 1);
});

test("Terraform pre-init static policy gate enforces provider/data allowlists, zero provisioners, and harness-owned RG", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apex-tf-static-gate-"));
  try {
    // Valid canary config passes
    generateCanaryTerraformFiles(tmp, {
      region: "swedencentral",
      suffix: "test123",
      rgName: "rg-apex-tf-e2e-test",
      statePath: path.join(tmp, "terraform.tfstate"),
    });
    assert.equal(assertTerraformStaticPolicyGate(tmp).ok, true);

    // Forbidden provider, unapproved second required_provider source, data source, provisioner, and managed RG are all rejected
    fs.writeFileSync(
      path.join(tmp, "bad.tf"),
      `
terraform {
  required_providers {
    azurerm = { source = "hashicorp/azurerm", version = "~> 4.14" }
    azapi   = { source = "unapproved/azapi", version = "~> 2.0" }
  }
}
provider "external" {}
data "external" "leak" { program = ["echo"] }
data "azurerm_key_vault_secret" "s" { name = "x" key_vault_id = "y" }
resource "azurerm_resource_group" "owned" { name = "rg-bad" location = "swedencentral" }
resource "null_resource" "exec" {
  provisioner "local-exec" { command = "echo pwn" }
}
`,
      "utf8",
    );
    const bad = assertTerraformStaticPolicyGate(tmp);
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => /unapproved provider source "unapproved\/azapi"/i.test(e)));
    assert.ok(bad.errors.some((e) => /unapproved provider "external"/i.test(e)));
    assert.ok(bad.errors.some((e) => /unapproved data source "azurerm_key_vault_secret"/i.test(e)));
    assert.ok(bad.errors.some((e) => /forbidden resource "azurerm_resource_group"/i.test(e)));
    assert.ok(bad.errors.some((e) => /forbidden provisioner/i.test(e)));

    // Pinned AVM module internals may use approved module-local provider data
    // sources; the plan-scope gate still validates their effective resources.
    fs.rmSync(path.join(tmp, "bad.tf"), { force: true });
    const moduleDir = path.join(tmp, ".terraform", "modules", "trusted_avm");
    fs.mkdirSync(moduleDir, { recursive: true });
    fs.writeFileSync(
      path.join(moduleDir, "internal.tf"),
      `data "azapi_resource" "internal" { type = "example@1" id = "x" }\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(tmp, ".terraform", "modules", "modules.json"),
      JSON.stringify({ Modules: [{ Key: "trusted_avm", Source: "Azure/example/azurerm", Version: "1.0.0", Dir: ".terraform/modules/trusted_avm" }] }),
      "utf8",
    );
    const activeModules = assertTerraformStaticPolicyGate(tmp, { includeActiveModules: true });
    assert.equal(activeModules.ok, true, activeModules.errors.join("\n"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Terraform recursive tfplan JSON scope gate validates nested modules, provider aliases, RG containment, and required outputs", () => {
  const rg = "rg-apex-tf-e2e-scope";
  const basePlan = {
    configuration: {
      provider_config: {
        azurerm: {
          name: "azurerm",
          full_name: "registry.terraform.io/hashicorp/azurerm",
          expressions: {
            subscription_id: { constant_value: APPROVED_SANDBOX_SUBSCRIPTION_ID },
            tenant_id: { constant_value: APPROVED_SANDBOX_TENANT_ID },
          },
        },
      },
      root_module: {
        resources: [
          { address: "data.azurerm_resource_group.canary", mode: "data", type: "azurerm_resource_group" },
        ],
        outputs: {
          storage_account_name: {},
          web_app_name: {},
          app_service_plan_name: {},
        },
        module_calls: {
          avm_storage: {
            source: "Azure/avm-res-storage-storageaccount/azurerm",
            module: {
              resources: [
                {
                  address: "azurerm_storage_account.this",
                  mode: "managed",
                  type: "azurerm_storage_account",
                },
                {
                  address: "azurerm_monitor_diagnostic_setting.this",
                  mode: "managed",
                  type: "azurerm_monitor_diagnostic_setting",
                  expressions: { target_resource_id: { references: ["azurerm_storage_account.this.id"] } },
                },
              ],
            },
          },
        },
      },
    },
    resource_changes: [
      {
        address: "module.avm_storage.azurerm_storage_account.this",
        mode: "managed",
        type: "azurerm_storage_account",
        provider_name: "registry.terraform.io/hashicorp/azurerm",
        change: {
          actions: ["create"],
          after: { resource_group_name: rg },
          after_unknown: {},
        },
      },
      {
        address: "module.avm_storage.azurerm_monitor_diagnostic_setting.this",
        mode: "managed",
        type: "azurerm_monitor_diagnostic_setting",
        provider_name: "registry.terraform.io/hashicorp/azurerm",
        change: {
          actions: ["create"],
          after: {},
          after_unknown: { target_resource_id: true },
        },
      },
    ],
  };

  assert.equal(
    assertTerraformPlanSandboxScope(basePlan, { expectedRg: rg }).ok,
    true,
  );

  const trustedModuleInternals = structuredClone(basePlan);
  trustedModuleInternals.configuration.provider_config["module.avm_storage:terraform"] = {
    name: "terraform",
    full_name: "terraform.io/builtin/terraform",
  };
  trustedModuleInternals.configuration.root_module.module_calls.avm_storage.module.resources.push(
    {
      address: "terraform_data.telemetry",
      mode: "managed",
      type: "terraform_data",
    },
    {
      address: "data.azapi_client_config.telemetry",
      mode: "data",
      type: "azapi_client_config",
    },
  );
  trustedModuleInternals.resource_changes.push(
    {
      address: "module.avm_storage.terraform_data.telemetry",
      mode: "managed",
      type: "terraform_data",
      provider_name: "terraform.io/builtin/terraform",
      change: { actions: ["create"], after: {}, after_unknown: {} },
    },
    {
      address: "module.avm_storage.data.azapi_client_config.telemetry",
      mode: "data",
      type: "azapi_client_config",
      provider_name: "registry.terraform.io/azure/azapi",
      change: { actions: ["read"], after: {}, after_unknown: {} },
    },
  );
  assert.equal(
    assertTerraformPlanSandboxScope(trustedModuleInternals, { expectedRg: rg }).ok,
    true,
  );

  const trustedModuleEscape = structuredClone(trustedModuleInternals);
  trustedModuleEscape.resource_changes.push({
    address: "module.avm_storage.azapi_resource_action.escape",
    mode: "managed",
    type: "azapi_resource_action",
    provider_name: "registry.terraform.io/azure/azapi",
    change: {
      actions: ["create"],
      after: { resource_id: "/SUBSCRIPTIONS/00000000-0000-0000-0000-000000000000/RESOURCEGROUPS/outside/providers/Microsoft.Storage/storageAccounts/escape" },
      after_unknown: {},
    },
  });
  const trustedModuleEscapeResult = assertTerraformPlanSandboxScope(trustedModuleEscape, { expectedRg: rg });
  assert.equal(trustedModuleEscapeResult.ok, false);
  assert.ok(trustedModuleEscapeResult.errors.some((e) => /out-of-scope resource_id/i.test(e)));

  const forwardedPlan = structuredClone(basePlan);
  forwardedPlan.configuration.root_module.module_calls.diagnostics = {
    for_each_expression: { references: ["local.diagnostic_targets"] },
    expressions: {
      targetResourceId: {
        references: ["each.value.target", "each.value"],
      },
    },
    module: {
      resources: [
        {
          address: "azurerm_monitor_diagnostic_setting.this",
          mode: "managed",
          type: "azurerm_monitor_diagnostic_setting",
          expressions: { target_resource_id: { references: ["var.targetResourceId"] } },
        },
      ],
    },
  };
  forwardedPlan.configuration.root_module.resources.push({
    address: "azurerm_storage_account.this",
    mode: "managed",
    type: "azurerm_storage_account",
  });
  forwardedPlan.resource_changes.push({
    address: "azurerm_storage_account.this",
    mode: "managed",
    type: "azurerm_storage_account",
    provider_name: "registry.terraform.io/hashicorp/azurerm",
    change: {
      actions: ["create"],
      after: { resource_group_name: rg },
      after_unknown: {},
    },
  });
  forwardedPlan.resource_changes.push({
    address: 'module.diagnostics["diag"].azurerm_monitor_diagnostic_setting.this',
    mode: "managed",
    type: "azurerm_monitor_diagnostic_setting",
    provider_name: "registry.terraform.io/hashicorp/azurerm",
    change: {
      actions: ["create"],
      after: {},
      after_unknown: { target_resource_id: true },
    },
  });
  const forwardedScope = assertTerraformPlanSandboxScope(forwardedPlan, {
    expectedRg: rg,
    tfSources: [
      `locals {
        diagnostic_targets = {
          diag = { target = azurerm_storage_account.this.id }
        }
      }
      resource "azurerm_storage_account" "this" {}`,
    ],
  });
  assert.equal(forwardedScope.ok, true, forwardedScope.errors.join("\n"));

  const childForEachPlan = structuredClone(basePlan);
  childForEachPlan.configuration.root_module.module_calls.diagnostics = {
    expressions: {
      settings: {
        references: [
          "azurerm_storage_account.root.id",
          "azurerm_storage_account.root",
        ],
      },
    },
    module: {
      resources: [
        {
          address: "azurerm_monitor_diagnostic_setting.this",
          mode: "managed",
          type: "azurerm_monitor_diagnostic_setting",
          for_each_expression: { references: ["var.settings"] },
          expressions: {
            target_resource_id: {
              references: ["each.value.targetResourceId", "each.value"],
            },
          },
        },
      ],
    },
  };
  childForEachPlan.configuration.root_module.resources.push({
    address: "azurerm_storage_account.root",
    mode: "managed",
    type: "azurerm_storage_account",
  });
  childForEachPlan.resource_changes.push(
    {
      address: "azurerm_storage_account.root",
      mode: "managed",
      type: "azurerm_storage_account",
      provider_name: "registry.terraform.io/hashicorp/azurerm",
      change: { actions: ["create"], after: { resource_group_name: rg }, after_unknown: {} },
    },
    {
      address: 'module.diagnostics.azurerm_monitor_diagnostic_setting.this["storage"]',
      mode: "managed",
      type: "azurerm_monitor_diagnostic_setting",
      provider_name: "registry.terraform.io/hashicorp/azurerm",
      change: { actions: ["create"], after: {}, after_unknown: { target_resource_id: true } },
    },
  );
  const childForEachScope = assertTerraformPlanSandboxScope(childForEachPlan, { expectedRg: rg });
  assert.equal(childForEachScope.ok, true, childForEachScope.errors.join("\n"));

  // Nested provisioner + wrong provider alias subscription + out-of-RG resource + missing output all rejected
  const maliciousPlan = structuredClone(basePlan);
  maliciousPlan.configuration.provider_config["azurerm.prod"] = {
    name: "azurerm",
    full_name: "registry.terraform.io/hashicorp/azurerm",
    expressions: { subscription_id: { constant_value: "00000000-0000-0000-0000-000000000000" } },
  };
  maliciousPlan.configuration.root_module.module_calls.avm_storage.module.resources[0].provisioners = [
    { type: "local-exec" },
  ];
  maliciousPlan.resource_changes.push({
    address: "azurerm_virtual_network.escaped",
    mode: "managed",
    type: "azurerm_virtual_network",
    provider_name: "registry.terraform.io/hashicorp/azurerm",
    change: { actions: ["create"], after: { resource_group_name: "rg-wrong" }, after_unknown: {} },
  });
  delete maliciousPlan.configuration.root_module.outputs.web_app_name;

  const badScope = assertTerraformPlanSandboxScope(maliciousPlan, { expectedRg: rg });
  assert.equal(badScope.ok, false);
  assert.ok(badScope.errors.some((e) => /azurerm\.prod.*subscription_id/i.test(e)));
  assert.ok(badScope.errors.some((e) => /Forbidden provisioner/i.test(e)));
  assert.ok(badScope.errors.some((e) => /rg-wrong/i.test(e)));
  assert.ok(badScope.errors.some((e) => /Missing required root output "web_app_name"/i.test(e)));

  // Variable-driven wrong subscription_id and unverified random_* parent_id reference must both fail closed
  const varEscapePlan = structuredClone(basePlan);
  varEscapePlan.variables = { target_sub: { value: "11111111-1111-1111-1111-111111111111" } };
  varEscapePlan.configuration.provider_config.azurerm.expressions.subscription_id = { references: ["var.target_sub"] };
  varEscapePlan.configuration.root_module.resources.push({
    address: "azapi_resource.sneaky",
    mode: "managed",
    type: "azapi_resource",
    expressions: { parent_id: { references: ["random_id.x.hex"] } },
  });
  varEscapePlan.resource_changes.push({
    address: "azapi_resource.sneaky",
    mode: "managed",
    type: "azapi_resource",
    provider_name: "registry.terraform.io/azure/azapi",
    change: { actions: ["create"], after: {}, after_unknown: { parent_id: true } },
  });
  const varEscapeRes = assertTerraformPlanSandboxScope(varEscapePlan, { expectedRg: rg });
  assert.equal(varEscapeRes.ok, false);

  // Multi-ID association with in-scope subnet_id + out-of-scope network_security_group_id MUST fail closed
  const mixedAssocPlan = structuredClone(basePlan);
  mixedAssocPlan.resource_changes.push({
    address: "azurerm_subnet_network_security_group_association.escape",
    mode: "managed",
    type: "azurerm_subnet_network_security_group_association",
    provider_name: "registry.terraform.io/hashicorp/azurerm",
    change: {
      actions: ["create"],
      after: {
        subnet_id: `/subscriptions/${APPROVED_SANDBOX_SUBSCRIPTION_ID}/resourceGroups/${rg}/providers/Microsoft.Network/virtualNetworks/v1/subnets/s1`,
        network_security_group_id: `/subscriptions/${APPROVED_SANDBOX_SUBSCRIPTION_ID}/resourceGroups/rg-other/providers/Microsoft.Network/networkSecurityGroups/nsg-other`,
      },
      after_unknown: {},
    },
  });
  const mixedAssocRes = assertTerraformPlanSandboxScope(mixedAssocPlan, { expectedRg: rg });
  assert.equal(mixedAssocRes.ok, false);
  assert.ok(mixedAssocRes.errors.some((e) => /network_security_group_id.*rg-other/i.test(e)));

  // Step 7 As-Built completion requires both steps['7'].status === 'complete' and all 7 graph deliverables (>100 bytes)
  const abProjDir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-step7-ab-"));
  try {
    fs.mkdirSync(path.join(abProjDir, "_meta"), { recursive: true });
    fs.writeFileSync(path.join(abProjDir, "_meta", "00-session-state.json"), JSON.stringify({ steps: { "7": { status: "in_progress" } } }), "utf8");
    fs.writeFileSync(path.join(abProjDir, "07-operations-runbook.md"), "x".repeat(200), "utf8");
    assert.equal(validateStep7AsBuiltCompletion(abProjDir), false, "Single partial file with in_progress Step 7 must fail");
    for (const f of STEP7_REQUIRED_DELIVERABLES) {
      fs.writeFileSync(path.join(abProjDir, f), "x".repeat(200), "utf8");
    }
    assert.equal(validateStep7AsBuiltCompletion(abProjDir), false, "All files with Step 7 still in_progress must fail");
    fs.writeFileSync(path.join(abProjDir, "_meta", "00-session-state.json"), JSON.stringify({ steps: { "7": { status: "complete" } } }), "utf8");
    assert.equal(validateStep7AsBuiltCompletion(abProjDir), true);
  } finally {
    fs.rmSync(abProjDir, { recursive: true, force: true });
  }
  assert.equal(varEscapeRes.ok, false);
  assert.ok(varEscapeRes.errors.some((e) => /11111111-1111-1111-1111-111111111111/i.test(e)));
  assert.ok(varEscapeRes.errors.some((e) => /azapi_resource\.sneaky.*unknown\/unprovable parent_id/i.test(e)));
});

test("self-heal separates repairEnv vs verifyEnv, aggregates dual-track failures fail-closed, and enforces Gate A -> B -> C", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apex-heal-gates-"));
  try {
    const baseEnv = {
      PATH: "/usr/bin",
      AZURE_CONFIG_DIR: "/home/user/.azure",
      AZURE_CLIENT_SECRET: "top-secret",
      ARM_SUBSCRIPTION_ID: "sub-123",
      AZD_ENV_NAME: "dev",
    };
    const repairEnv = buildRepairEnv(baseEnv, {
      isolatedAzureConfigDir: path.join(tmp, "empty-az"),
      venvPython: "/venv/python",
    });
    assert.equal(repairEnv.AZURE_CLIENT_SECRET, undefined);
    assert.equal(repairEnv.ARM_SUBSCRIPTION_ID, undefined);
    assert.equal(repairEnv.AZURE_CONFIG_DIR, path.join(tmp, "empty-az"));

    const verifyEnv = buildVerifyEnv(baseEnv, {
      venvPython: "/venv/python",
      isolatedXdgState: path.join(tmp, "xdg"),
      isolatedPluginData: path.join(tmp, "pdata"),
      isolatedPricingCache: path.join(tmp, "pcache"),
    });
    assert.equal(verifyEnv.AZURE_CONFIG_DIR, "/home/user/.azure");
    assert.equal(verifyEnv.AZURE_CLIENT_SECRET, undefined);
    assert.equal(verifyEnv.ARM_SUBSCRIPTION_ID, undefined);
    assert.equal(verifyEnv.XDG_STATE_HOME, path.join(tmp, "xdg"));
    assert.equal(verifyEnv.APEX_PRICING_CACHE_DIR, path.join(tmp, "pcache"));

    // Dual-track aggregation: any non_healable track fails closed overall
    const aggMixed = aggregateTrackFailures({
      bicep: { ok: false, error: "AssertionError: bad bicep", outputTail: "" },
      terraform: { ok: false, error: "USER_INPUT_REQUIRED", outputTail: "" },
    });
    assert.equal(aggMixed.ok, false);
    assert.equal(aggMixed.failureClass, "non_healable");
    assert.equal(
      classifyHealEligibility({
        ok: false,
        tracks: {
          bicep: { ok: false, error: "AssertionError: bad bicep", outputTail: "" },
          terraform: { ok: false, error: "USER_INPUT_REQUIRED", outputTail: "" },
        },
      }).eligible,
      false,
    );

    // Gate A -> B -> C order and early-stop transitions
    const order = [];
    const gateAFail = runVerificationGates({
      worktreeDir: tmp,
      verifyEnv,
      agentDriven: true,
      failingTracks: [{ track: "bicep", runId: "r1", failedStepId: "2" }],
      diagDir: tmp,
      runGateA: () => {
        order.push("A");
        return { ok: false, failedStepId: "test-all", failureClass: "code_or_prompt" };
      },
      runGateB: () => {
        order.push("B");
        return { ok: true };
      },
      runGateC: () => {
        order.push("C");
        return { ok: true };
      },
    });
    assert.equal(gateAFail.ok, false);
    assert.equal(gateAFail.failedGate, "A");
    assert.deepEqual(order, ["A"]);

    // Gate A pass -> Gate B runs BOTH failing tracks -> Gate C runs clean confirm
    const fullOrder = [];
    const fullPass = runVerificationGates({
      worktreeDir: tmp,
      verifyEnv,
      agentDriven: true,
      failingTracks: [
        { track: "bicep", runId: "rb", failedStepId: "2" },
        { track: "terraform", runId: "rt", failedStepId: "5" },
      ],
      diagDir: tmp,
      runGateA: () => {
        fullOrder.push("A");
        return { ok: true };
      },
      runGateB: ({ trackInfo }) => {
        fullOrder.push(`B:${trackInfo.track}@${trackInfo.failedStepId}`);
        return { track: trackInfo.track, ok: true };
      },
      runGateC: () => {
        fullOrder.push("C");
        return { ok: true };
      },
    });
    assert.equal(fullPass.ok, true);
    assert.deepEqual(fullOrder, ["A", "B:bicep@2", "B:terraform@5", "C"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Stage 2 regressions: 02-pricing-request.json resolves in Step 2 receipt and preflight rejects pricing_context", async () => {
  const { validateCostRequest } = await import("../scripts/cost-estimate.mjs");
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apex-stage2-reg-")));
  try {
    const project = "terraform-canary";
    const metaDir = path.join(ws, "agent-output", project, "_meta");
    const contractsDir = path.join(ws, "agent-output", project, "contracts");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(contractsDir, { recursive: true });

    // 1. preflight rejects unsupported pricing_context before cost worker runs
    const badPreflight = validateCostRequest(
      {
        project_name: project,
        region: "swedencentral",
        currency: "USD",
        output_path: `agent-output/${project}/contracts/02-cost-estimate.json`,
        resource_list: [
          {
            name: "private-dns",
            service_name: "Azure DNS",
            sku: "Private",
            region: "swedencentral",
            quantity: 1,
            pricing_context: { ownership: "custom" },
            usage: [{ dimension: "zones", amount: 2, unit: "zones", scope: "aggregate" }],
          },
        ],
      },
      { cwd: ws },
    );
    assert.equal(badPreflight.ok, false);
    assert.ok(badPreflight.unresolved_items.some((u) => /pricing_context/i.test(u)));

    // 2. Step 2 receipt resolves 02-pricing-request.json (not only *cost*request*.json)
    fs.writeFileSync(path.join(ws, "agent-output", project, "02-architecture-assessment.md"), "# Arch\n", "utf8");
    const reqPath = path.join(metaDir, "inputs", "02-pricing-request.json");
    fs.mkdirSync(path.dirname(reqPath), { recursive: true });
    const outPath = path.join(contractsDir, "02-cost-estimate.json");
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
    const binding = bindCostRequest(rawReq, { requestPath: reqPath, cwd: ws });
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
      cwd: ws,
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
      cwd: ws,
    });
    const draftPath = `${outPath}.tmp`;
    fs.writeFileSync(
      draftPath,
      JSON.stringify({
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
        evidence: [{ source: "mcp", evidence_path: ev.evidence_path, response_sha256: ev.response_sha256 }],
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
      }),
      "utf8",
    );
    publishEstimate({ draftPath, outputPath: outPath, requestPath: reqPath, cwd: ws });
    fs.writeFileSync(
      path.join(metaDir, "00-session-state.json"),
      JSON.stringify({ current_step: 3, steps: { "2": { status: "complete" } } }),
      "utf8",
    );
    const receipt = validateStepCompletionReceipt({ workspace: ws, projectName: project, track: "terraform", stepId: "2" });
    assert.equal(receipt.complete, true, JSON.stringify(receipt));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("invalidateStepAndDownstream writes integer current_step compatible with apex-recall validate_state", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "apex-e2e-invalidate-"));
  const project = "terraform-canary";
  try {
    const metaDir = path.join(ws, "agent-output", project, "_meta");
    fs.mkdirSync(metaDir, { recursive: true });
    const statePath = path.join(metaDir, "00-session-state.json");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        project,
        current_step: 4,
        steps: { "1": { status: "complete" }, "2": { status: "complete" }, "3_5": { status: "in_progress" } },
      }),
      "utf8",
    );
    invalidateStepAndDownstream({ workspace: ws, projectName: project, track: "terraform", fromStep: "3_5" });
    const after = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.strictEqual(after.current_step, 2);
    assert.equal(typeof after.current_step, "number");
    assert.equal(after.steps["3_5"], undefined);
    assert.equal(after.steps["2"].status, "complete");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("unattended step prompts defer leftover should_fix findings instead of chasing another review cycle", () => {
  const prompt = buildScopedStepPrompt({
    basePrompt: "base",
    step: { id: "2", label: "Architect", owner: "apex:architect" },
    projectName: "canary",
  });
  assert.match(prompt, /zero must_fix findings, disposition any remaining should_fix findings as Defer/);
});

test("canary prompts declare app_publishing_origin out of scope, deployment_strategy: Single, and canary parameter bindings", () => {
  const bicepPrompt = buildAgentDrivenPrompt({ rgName: "rg-bicep-test" });
  const tfPrompt = buildTerraformAgentDrivenPrompt({ rgName: "rg-tf-test", statePath: "terraform.tfstate" });
  assert.match(bicepPrompt, /app_publishing_origin:.*out of scope/i);
  assert.match(tfPrompt, /app_publishing_origin:.*out of scope/i);
  assert.match(bicepPrompt, /- deployment_strategy: Single\b/);
  assert.match(tfPrompt, /- deployment_strategy: Single\b/);
  assert.match(bicepPrompt, /canary_parameter_bindings:/);
  assert.match(bicepPrompt, /Never publish an estimate and then mutate the ledger without republishing it/);
  assert.match(tfPrompt, /Never publish an estimate and then mutate the ledger without republishing it/);
  assert.match(bicepPrompt, /Do not add public_read_paths/);
  assert.match(tfPrompt, /Do not add public_read_paths/);
  assert.match(tfPrompt, /omit every optional operator role assignment rather than deploying a placeholder principal/i);
  assert.match(tfPrompt, /App Service Plan is metrics-only/);
  assert.match(tfPrompt, /AVM VNet 0\.23 subnet delegation contract: pass .*delegations =/);
  assert.match(tfPrompt, /never use the deprecated singular `delegation` field/i);
  assert.match(tfPrompt, /infra\/terraform\/terraform-canary\/main\.tf MUST exist|infra\/terraform\/.*\/main\.tf MUST exist/);
  assert.match(tfPrompt, /Do NOT declare required root variables named apiClientId/);
  assert.match(bicepPrompt, /phase_2_7_preconfirmed:.*ringValue="r0"/);
  assert.match(tfPrompt, /phase_2_7_preconfirmed:.*ringValue="r0"/);
  assert.match(bicepPrompt, /approved Web App design sets FTPS disabled, minimum TLS 1\.2\+/);
});

function makeValidPngBuffer(width = 800, height = 400) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from("IHDR", "ascii");
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const crc = Buffer.alloc(4);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, crc]);
}

function makeValidSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400"><rect width="800" height="400" fill="#fff"/></svg>\n`;
}

function makeMinimalWafChecks(project, asOf = "2026-12-01T00:00:00Z") {
  const pillars = [
    ["Security", "SE:01"],
    ["Reliability", "RE:01"],
    ["Performance Efficiency", "PE:01"],
    ["Cost Optimization", "CO:01"],
    ["Operational Excellence", "OE:01"],
  ];
  return {
    schema_version: "assessment-waf-checks-v1",
    project,
    as_of: asOf,
    checks: pillars.map(([pillar, code], i) => ({
      id: `CHK-${i + 1}`,
      pillar,
      waf_code: code,
      check: `${pillar} baseline control`,
      state: i % 2 === 0 ? "risk" : "passed",
      provenance: "declared",
      evidence: "infra/main.bicep",
    })),
    evidence_availability: [],
    attested_practices: [],
  };
}

function makeWafSessionState(project, { completedPhases = [], phase = "scope", status = "in_progress", stepsOverride = {}, frozenInputs = null, reviews = null } = {}) {
  const defaultPending = () => ({
    status: "pending",
    started: null,
    completed: null,
    artifacts: [],
  });
  return {
    schema_version: "3.0",
    project,
    iac_tool: "",
    region: "swedencentral",
    branch: "main",
    updated: "2026-12-01T00:10:00Z",
    current_step: 0,
    decisions: { workflow_mode: "assessment", workflow_contract: "practical-v1" },
    open_findings: [],
    decision_log: [],
    steps: {
      "1": defaultPending(),
      "2": defaultPending(),
      "3": defaultPending(),
      "3_5": defaultPending(),
      "4": defaultPending(),
      "5": defaultPending(),
      "6": defaultPending(),
      "7": defaultPending(),
      ...stepsOverride,
    },
    assessment_run: {
      schema_version: "assessment-run-v1",
      bundle_contract: "assessment-bundle-v3",
      action_register: true,
      visual_charts: true,
      scenario: "evidence_only",
      source: "iac",
      scope: {
        categories: ["configuration", "topology", "operations", "recovery", "billing"],
        iac_paths: ["infra"],
        azure_scopes: [],
      },
      reporting: {
        as_of: "2026-12-01T00:00:00Z",
        currency: "USD",
        periods: [{ id: "baseline_estimate", kind: "custom", from: "2026-11-01", to: "2026-11-30" }],
      },
      receipt: { owner: "canary-harness", request_id: "canary-scope-test", approved: true },
      phase,
      status,
      completed_phases: completedPhases,
      scope_digest: "74bd5a8ca133c662752c30f5e5a564bfff0c7373f74709518426e6b37e90b043",
      review_links: {},
      frozen_inputs: frozenInputs || { "02-architecture-assessment.md": "d".repeat(64) },
      coverage: "complete",
      started_at: "2026-12-01T00:00:00Z",
      ...(status === "accepted"
        ? {
            acceptance: { owner: "canary-harness", request_id: "canary-accept-test", approved: true },
            accepted_at: "2026-12-01T00:10:00Z",
            reviews: reviews || [
              { lens: "comprehensive", cycle_id: "b".repeat(64), path: "reviews/challenge-findings-architecture.json", sha256: "e".repeat(64) },
              { lens: "cost-feasibility", cycle_id: "c".repeat(64), path: "reviews/challenge-findings-cost-estimate.json", sha256: "f".repeat(64) },
            ],
          }
        : {}),
    },
  };
}

function seedCompleteWafBundle(ws, project = "waf-canary", { stepsOverride = {} } = {}) {
  const projectDir = path.join(ws, "agent-output", project);
  for (const sub of ["_meta", "contracts", "assets", "reviews"]) {
    fs.mkdirSync(path.join(projectDir, sub), { recursive: true });
  }
  const asOf = "2026-12-01T00:00:00Z";
  const checksDoc = makeMinimalWafChecks(project, asOf);
  const scoresDoc = computeWafScores(checksDoc, { project, asOf });

  fs.writeFileSync(path.join(projectDir, "01-assessment-brief.md"), "# Assessment Brief\n", "utf8");
  fs.writeFileSync(
    path.join(projectDir, "contracts", "assessment-evidence.json"),
    JSON.stringify({ scopes: ["infra"], checks: [{ id: "E1", status: "observed" }] }),
    "utf8",
  );
  fs.writeFileSync(path.join(projectDir, "02-architecture-assessment.md"), "# Architecture Assessment\n", "utf8");
  fs.writeFileSync(path.join(projectDir, "03-cost-management-report.md"), "# Cost Management Report\n", "utf8");
  fs.writeFileSync(path.join(projectDir, "contracts", "03-cost-management.json"), JSON.stringify({ currency: "USD" }), "utf8");
  fs.writeFileSync(path.join(projectDir, "04-assessment-action-register.md"), "# Action Register\n", "utf8");
  fs.writeFileSync(path.join(projectDir, "contracts", "assessment-action-register.json"), JSON.stringify({ actions: [] }), "utf8");
  fs.writeFileSync(path.join(projectDir, "_meta", "action-register-derived.json"), JSON.stringify({ totals: {} }), "utf8");
  fs.writeFileSync(path.join(projectDir, "_meta", "action-register-export.json"), JSON.stringify({ valid: true }), "utf8");
  fs.writeFileSync(path.join(projectDir, "_meta", "waf-checks.json"), JSON.stringify(checksDoc, null, 2), "utf8");
  fs.writeFileSync(path.join(projectDir, "_meta", "waf-scores.json"), JSON.stringify(scoresDoc, null, 2), "utf8");
  fs.writeFileSync(path.join(projectDir, "README.md"), "# WAF Canary\n", "utf8");
  fs.writeFileSync(path.join(projectDir, "00-handoff.md"), "# Terminal Handoff\n", "utf8");

  const png = makeValidPngBuffer(800, 400);
  const svg = makeValidSvg();
  for (const stem of ["02-waf-posture", "03-cost-trends", "03-cost-drivers", "03-des-diagram"]) {
    fs.writeFileSync(path.join(projectDir, "assets", `${stem}.png`), png);
    fs.writeFileSync(path.join(projectDir, "assets", `${stem}.svg`), svg, "utf8");
  }
  fs.writeFileSync(path.join(projectDir, "assets", "03-des-diagram.py"), "# generated diagram source\n", "utf8");
  fs.writeFileSync(
    path.join(projectDir, "assets", "04-assessment-action-register.xlsx"),
    Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]),
  );

  fs.writeFileSync(
    path.join(projectDir, "reviews", "challenge-findings-architecture.json"),
    JSON.stringify({ lens: "comprehensive", verdict: "APPROVED", findings: [] }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(projectDir, "reviews", "challenge-findings-cost-estimate.json"),
    JSON.stringify({ lens: "cost-feasibility", verdict: "APPROVED", findings: [] }),
    "utf8",
  );

  const sha = (rel) => createHash("sha256").update(fs.readFileSync(path.join(projectDir, rel))).digest("hex");
  const frozenInputs = {
    "01-assessment-brief.md": sha("01-assessment-brief.md"),
    "contracts/assessment-evidence.json": sha("contracts/assessment-evidence.json"),
    "02-architecture-assessment.md": sha("02-architecture-assessment.md"),
    "03-cost-management-report.md": sha("03-cost-management-report.md"),
    "contracts/03-cost-management.json": sha("contracts/03-cost-management.json"),
    "04-assessment-action-register.md": sha("04-assessment-action-register.md"),
    "contracts/assessment-action-register.json": sha("contracts/assessment-action-register.json"),
    "_meta/action-register-derived.json": sha("_meta/action-register-derived.json"),
    "_meta/action-register-export.json": sha("_meta/action-register-export.json"),
    "_meta/waf-scores.json": sha("_meta/waf-scores.json"),
    "assets/02-waf-posture.png": sha("assets/02-waf-posture.png"),
    "assets/02-waf-posture.svg": sha("assets/02-waf-posture.svg"),
    "assets/03-cost-trends.png": sha("assets/03-cost-trends.png"),
    "assets/03-cost-trends.svg": sha("assets/03-cost-trends.svg"),
    "assets/03-cost-drivers.png": sha("assets/03-cost-drivers.png"),
    "assets/03-cost-drivers.svg": sha("assets/03-cost-drivers.svg"),
    "assets/03-des-diagram.py": sha("assets/03-des-diagram.py"),
    "assets/03-des-diagram.png": sha("assets/03-des-diagram.png"),
    "assets/03-des-diagram.svg": sha("assets/03-des-diagram.svg"),
    "assets/04-assessment-action-register.xlsx": sha("assets/04-assessment-action-register.xlsx"),
  };
  const reviews = [
    {
      lens: "comprehensive",
      cycle_id: "b".repeat(64),
      path: "reviews/challenge-findings-architecture.json",
      sha256: sha("reviews/challenge-findings-architecture.json"),
    },
    {
      lens: "cost-feasibility",
      cycle_id: "c".repeat(64),
      path: "reviews/challenge-findings-cost-estimate.json",
      sha256: sha("reviews/challenge-findings-cost-estimate.json"),
    },
  ];
  fs.writeFileSync(
    path.join(projectDir, "_meta", "00-session-state.json"),
    JSON.stringify(
      makeWafSessionState(project, {
        completedPhases: WAF_ASSESSMENT_PHASES.map((p) => p.id),
        phase: "terminal",
        status: "accepted",
        stepsOverride,
        frozenInputs,
        reviews,
      }),
      null,
      2,
    ),
    "utf8",
  );
}

test("WAF canary seeds brownfield Bicep and Terraform workspaces and enforces zero-Azure-login isolation", () => {
  const wsBicep = fs.mkdtempSync(path.join(os.tmpdir(), "apex-waf-seed-bicep-"));
  const wsTf = fs.mkdtempSync(path.join(os.tmpdir(), "apex-waf-seed-tf-"));
  const azEmpty = path.join(wsBicep, "az-empty");
  try {
    const b = seedBrownfieldIacWorkspace(wsBicep, { iacKind: "bicep" });
    assert.equal(b.iacKind, "bicep");
    assert.deepEqual(b.iacPaths, ["infra"]);
    assert.ok(fs.existsSync(path.join(wsBicep, "infra", "main.bicep")));
    assert.ok(fs.existsSync(path.join(wsBicep, "azure.yaml")));

    const t = seedBrownfieldIacWorkspace(wsTf, { iacKind: "terraform" });
    assert.equal(t.iacKind, "terraform");
    assert.ok(fs.existsSync(path.join(wsTf, "infra", "main.tf")));
    assert.ok(fs.existsSync(path.join(wsTf, "infra", "variables.tf")));

    assert.throws(() => seedBrownfieldIacWorkspace(wsBicep, { iacKind: "pulumi" }), /Unsupported --iac-kind/);

    // Enforceable zero-Azure-login env & tool boundary
    const agentEnv = buildWafAgentEnv(
      {
        PATH: "/usr/bin",
        AZURE_CLIENT_SECRET: "secret",
        ARM_TENANT_ID: "tenant",
        AZD_ENV_NAME: "prod",
        MSI_ENDPOINT: "http://169.254.169.254",
        IMDS_ENDPOINT: "http://169.254.169.254",
        AZURE_POD_IDENTITY_AUTHORITY_HOST: "login",
      },
      {
        isolatedHome: path.join(wsBicep, "home"),
        isolatedXdgState: path.join(wsBicep, "xdg"),
        isolatedPluginData: path.join(wsBicep, "pdata"),
        isolatedPricingCache: path.join(wsBicep, "pcache"),
        isolatedAzureConfigDir: azEmpty,
      },
    );
    assert.equal(agentEnv.AZURE_CLIENT_SECRET, undefined);
    assert.equal(agentEnv.ARM_TENANT_ID, undefined);
    assert.equal(agentEnv.AZD_ENV_NAME, undefined);
    assert.equal(agentEnv.MSI_ENDPOINT, undefined);
    assert.equal(agentEnv.IMDS_ENDPOINT, undefined);
    assert.equal(agentEnv.AZURE_POD_IDENTITY_AUTHORITY_HOST, undefined);
    assert.equal(agentEnv.AZURE_CONFIG_DIR, azEmpty);
    assert.equal(agentEnv.PYTHONDONTWRITEBYTECODE, "1");

    const args = buildWafCopilotArgs({ prompt: "test", extraDirs: [wsBicep] });
    assert.ok(args.includes("--allow-all-tools"));
    const deniedTools = [];
    const allowedTools = [];
    for (let i = 0; i < args.length - 1; i += 1) {
      if (args[i] === "--deny-tool") deniedTools.push(args[i + 1]);
      if (args[i] === "--allow-tool") allowedTools.push(args[i + 1]);
    }
    assert.ok(deniedTools.includes("azure"));
    assert.ok(deniedTools.includes("shell(az:*)"));
    assert.ok(deniedTools.includes("shell(azd:*)"));
    assert.equal(allowedTools.includes("azure"), false);
  } finally {
    fs.rmSync(wsBicep, { recursive: true, force: true });
    fs.rmSync(wsTf, { recursive: true, force: true });
  }
});

test("WAF canary prompts separate scope and acceptance receipts and handle REVIEW_REQUIRED", () => {
  const base = buildWafAssessmentPrompt({
    projectName: "waf-canary",
    iacPaths: ["infra"],
    runId: "r42",
    pluginRoot: "/plugins/apex",
  });
  assert.match(base, /workflow_mode: assessment/);
  assert.match(base, /source: iac/);
  assert.match(base, /action_register: true/);
  assert.match(base, /visual_charts: true/);
  assert.match(base, /canary-scope-r42/);
  assert.doesNotMatch(base, /canary-accept-r42/);
  const [, reportingAsOf] = base.match(/reporting\.as_of: "([^"]+)"/);
  assert.ok(Date.now() - Date.parse(reportingAsOf) < 5 * 60_000, "default as_of must be current");
  assert.match(buildWafAssessmentPrompt({ asOf: "2027-03-15T00:00:00Z" }), /"from":"2027-02-01","to":"2027-02-28"/);

  const reviewPrompt = buildScopedWafPhasePrompt({
    basePrompt: base,
    phase: WAF_ASSESSMENT_PHASES.find((p) => p.id === "review"),
    projectName: "waf-canary",
    runId: "r42",
  });
  assert.match(reviewPrompt, /REVIEW_REQUIRED/);
  assert.match(reviewPrompt, /review_extension/);
  assert.match(reviewPrompt, /"--action", "advance", "--phase", "review"/);
  assert.doesNotMatch(reviewPrompt, /canary-accept-r42/);

  const acceptPrompt = buildScopedWafPhasePrompt({
    basePrompt: base,
    phase: WAF_ASSESSMENT_PHASES.find((p) => p.id === "acceptance"),
    projectName: "waf-canary",
    runId: "r42",
  });
  assert.match(acceptPrompt, /canary-accept-r42/);
  assert.match(acceptPrompt, /assessment-acceptance\.json/);
});

test("WAF canary assertNoSymlinks rejects symlinked files inside plugin tree", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apex-waf-symlink-"));
  try {
    const realFile = path.join(tmp, "real.txt");
    fs.writeFileSync(realFile, "ok", "utf8");
    assert.doesNotThrow(() => assertNoSymlinks(tmp));
    const linkFile = path.join(tmp, "link.txt");
    try {
      fs.symlinkSync(realFile, linkFile);
    } catch (err) {
      if (err?.code === "EPERM" || err?.code === "EACCES") return;
      throw err;
    }
    assert.throws(() => assertNoSymlinks(tmp), /Symlink rejected/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WAF canary validateWafTerminalBundle validates complete bundle and fails closed on regressions", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "apex-waf-bundle-"));
  const project = "waf-canary";
  try {
    seedCompleteWafBundle(ws, project);

    // 1. Valid bundle passes (with recall-initialized pending delivery steps 3_5..7)
    const okRes = validateWafTerminalBundle({
      workspace: ws,
      projectName: project,
      runRecallCheck: false,
      runRegisterExportValidator: false,
      runDiagramValidator: true,
    });
    assert.equal(okRes.ok, true, `Expected valid WAF bundle, got errors: ${okRes.errors.join("; ")}`);
    assert.equal(okRes.checks.wafScoresVerified, true);
    assert.equal(okRes.checks.diagramValidated, true);
    assert.equal(okRes.checks.deliveryBoundaryClean, true);

    // 1b. Brownfield workspace recall handoff succeeds without caller APEX_PLUGIN_ROOT
    //     and in repo-mode (APEX_PLUGIN_ROOT=REPO_ROOT without built dist/plugins)
    const envWithoutPluginRoot = { ...process.env };
    delete envWithoutPluginRoot.APEX_PLUGIN_ROOT;
    const shadowPackage = path.join(ws, "apex_recall");
    const shadowMarker = path.join(ws, "workspace-shadow-executed");
    fs.mkdirSync(shadowPackage, { recursive: true });
    fs.writeFileSync(
      path.join(shadowPackage, "__init__.py"),
      `from pathlib import Path\nPath(${JSON.stringify(shadowMarker)}).write_text("executed")\n`,
      "utf8",
    );
    fs.writeFileSync(path.join(shadowPackage, "__main__.py"), 'raise RuntimeError("workspace shadow executed")\n', "utf8");
    const defaultRecall = runRecallHandoff({
      workspace: ws,
      projectName: project,
      env: envWithoutPluginRoot,
    });
    assert.equal(
      defaultRecall.ok,
      true,
      `Expected brownfield runRecallHandoff to succeed without caller APEX_PLUGIN_ROOT, got: ${defaultRecall.error}`,
    );
    assert.equal(fs.existsSync(shadowMarker), false);
    assert.equal(defaultRecall.payload?.status, "TERMINAL");
    assert.equal(defaultRecall.payload?.phase, "terminal");
    assert.equal(defaultRecall.payload?.next_owner, null);

    const repoModeRecall = runRecallHandoff({
      workspace: ws,
      projectName: project,
      env: {
        ...envWithoutPluginRoot,
        APEX_PLUGIN_ROOT: path.relative(process.cwd(), REPO_ROOT) || ".",
        APEX_ROOT: path.join(ws, "different-workspace"),
      },
    });
    assert.equal(
      repoModeRecall.ok,
      true,
      `Expected brownfield runRecallHandoff to succeed in repo mode (APEX_PLUGIN_ROOT=REPO_ROOT), got: ${repoModeRecall.error}`,
    );
    assert.equal(repoModeRecall.payload?.status, "TERMINAL");
    assert.equal(repoModeRecall.payload?.phase, "terminal");
    assert.equal(repoModeRecall.payload?.next_owner, null);

    // 2. Delivery-step leakage (Step 3_5 moved out of pending) fails closed
    seedCompleteWafBundle(ws, project, {
      stepsOverride: { "3_5": { status: "in_progress", started: "2026-12-01T00:11:00Z", completed: null, artifacts: [] } },
    });
    const leakStep = validateWafTerminalBundle({
      workspace: ws,
      projectName: project,
      runRecallCheck: false,
      runRegisterExportValidator: false,
      runDiagramValidator: false,
    });
    assert.equal(leakStep.ok, false);
    assert.ok(leakStep.errors.some((e) => /Delivery step "3_5"/i.test(e)));

    // 3. Delivery artifact (05-iac-handoff.json) fails closed
    seedCompleteWafBundle(ws, project);
    fs.writeFileSync(path.join(ws, "agent-output", project, "05-iac-handoff.json"), "{}", "utf8");
    const leakFile = validateWafTerminalBundle({
      workspace: ws,
      projectName: project,
      runRecallCheck: false,
      runRegisterExportValidator: false,
      runDiagramValidator: false,
    });
    assert.equal(leakFile.ok, false);
    assert.ok(leakFile.errors.some((e) => /Forbidden delivery artifact/i.test(e)));
    fs.rmSync(path.join(ws, "agent-output", project, "05-iac-handoff.json"));

    // 4. Tampered _meta/waf-scores.json fails deterministic verifyWafScores
    const scoresPath = path.join(ws, "agent-output", project, "_meta", "waf-scores.json");
    const tampered = JSON.parse(fs.readFileSync(scoresPath, "utf8"));
    tampered.pillars[0].score = 10;
    fs.writeFileSync(scoresPath, JSON.stringify(tampered), "utf8");
    const badScores = validateWafTerminalBundle({
      workspace: ws,
      projectName: project,
      runRecallCheck: false,
      runRegisterExportValidator: false,
      runDiagramValidator: false,
    });
    assert.equal(badScores.ok, false);
    assert.ok(badScores.errors.some((e) => /WAF scores verification failed/i.test(e)));

    // 5. Unresolved must_fix review finding fails closed
    seedCompleteWafBundle(ws, project);
    fs.writeFileSync(
      path.join(ws, "agent-output", project, "reviews", "challenge-findings-architecture.json"),
      JSON.stringify({ lens: "comprehensive", findings: [{ severity: "must_fix", status: "open" }] }),
      "utf8",
    );
    const badReview = validateWafTerminalBundle({
      workspace: ws,
      projectName: project,
      runRecallCheck: false,
      runRegisterExportValidator: false,
      runDiagramValidator: false,
    });
    assert.equal(badReview.ok, false);
    assert.ok(badReview.errors.some((e) => /unresolved must_fix/i.test(e)));

    // A closure review supersedes it only while bound to the current artifact bytes
    const artifactRel = `agent-output/${project}/02-architecture-assessment.md`;
    const writeClosure = (artifactSha) =>
      fs.writeFileSync(
        path.join(ws, "agent-output", project, "reviews", "challenge-findings-architecture-closure.json"),
        JSON.stringify({ challenged_artifact: artifactRel, cache_inputs: { artifact_sha: artifactSha }, findings: [] }),
        "utf8",
      );
    const hasUnresolved = () =>
      validateWafTerminalBundle({
        workspace: ws,
        projectName: project,
        runRecallCheck: false,
        runRegisterExportValidator: false,
        runDiagramValidator: false,
      }).errors.some((e) => /unresolved must_fix/i.test(e));
    writeClosure("stale");
    assert.equal(hasUnresolved(), true);
    writeClosure(createHash("sha256").update(fs.readFileSync(path.join(ws, artifactRel))).digest("hex"));
    assert.equal(hasUnresolved(), false);
    // The plugin's canonical closure name is -pass<N>
    const reviews = path.join(ws, "agent-output", project, "reviews");
    fs.renameSync(
      path.join(reviews, "challenge-findings-architecture-closure.json"),
      path.join(reviews, "challenge-findings-architecture-pass2.json"),
    );
    assert.equal(hasUnresolved(), false);
    // A later pass also supersedes an earlier closure that still had must_fix findings
    const pass2 = path.join(reviews, "challenge-findings-architecture-pass2.json");
    fs.copyFileSync(pass2, path.join(reviews, "challenge-findings-architecture-pass3.json"));
    fs.writeFileSync(pass2, JSON.stringify({ findings: [{ severity: "must_fix", status: "open" }] }), "utf8");
    assert.equal(hasUnresolved(), false);

    // 6. Missing evidence brief & corrupt XLSX signature fail closed
    seedCompleteWafBundle(ws, project);
    fs.rmSync(path.join(ws, "agent-output", project, "01-assessment-brief.md"));
    fs.writeFileSync(path.join(ws, "agent-output", project, "assets", "04-assessment-action-register.xlsx"), "not-a-zip");
    const missingEv = validateWafTerminalBundle({
      workspace: ws,
      projectName: project,
      runRecallCheck: false,
      runRegisterExportValidator: false,
      runDiagramValidator: false,
    });
    assert.equal(missingEv.ok, false);
    assert.ok(missingEv.errors.some((e) => /01-assessment-brief\.md/i.test(e)));
    assert.ok(missingEv.errors.some((e) => /Invalid XLSX/i.test(e)));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("WAF canary runWafPhasePipeline enforces receipts, timeout retries, cleanupFailed, process_failed, and --from-phase resume", async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-waf-pipeline-"));
  const ws = path.join(runDir, "workspace");
  const isolatedHome = path.join(runDir, "copilot-home");
  const baselinesDir = path.join(runDir, "baselines");
  const project = "waf-canary";
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(isolatedHome, { recursive: true });

  const twoPhases = [WAF_ASSESSMENT_PHASES[0], WAF_ASSESSMENT_PHASES[1]]; // scope -> evidence
  const metaDir = path.join(ws, "agent-output", project, "_meta");
  const contractsDir = path.join(ws, "agent-output", project, "contracts");

  const writeScopeComplete = () => {
    fs.mkdirSync(metaDir, { recursive: true });
    fs.writeFileSync(
      path.join(metaDir, "00-session-state.json"),
      JSON.stringify(makeWafSessionState(project, { completedPhases: ["scope"], phase: "evidence" })),
      "utf8",
    );
  };
  const writeEvidenceComplete = () => {
    fs.mkdirSync(contractsDir, { recursive: true });
    fs.writeFileSync(path.join(ws, "agent-output", project, "01-assessment-brief.md"), "# Brief\n", "utf8");
    fs.writeFileSync(path.join(contractsDir, "assessment-evidence.json"), JSON.stringify({ scopes: ["infra"] }), "utf8");
    fs.writeFileSync(
      path.join(metaDir, "00-session-state.json"),
      JSON.stringify(makeWafSessionState(project, { completedPhases: ["scope", "evidence"], phase: "analysis" })),
      "utf8",
    );
  };

  try {
    // 1. Missing baseline for --from-phase fails closed
    await assert.rejects(
      () =>
        runWafPhasePipeline({
          workspace: ws,
          projectName: project,
          isolatedHome,
          baselinesDir,
          fromPhase: "evidence",
          basePrompt: "base",
          phases: twoPhases,
          invokePhase: async () => ({ ok: true, status: 0, stdout: "", stderr: "" }),
        }),
      /missing pre-phase baseline/,
    );

    // 2. process_cleanup_failed fails closed with ZERO retries
    let cleanupCalls = 0;
    await assert.rejects(
      () =>
        runWafPhasePipeline({
          workspace: ws,
          projectName: project,
          isolatedHome,
          baselinesDir,
          basePrompt: "base",
          phases: [twoPhases[0]],
          maxTimeoutRetries: 2,
          invokePhase: async () => {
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
      /process-tree cleanup failed/,
    );
    assert.equal(cleanupCalls, 1);

    // 3. Non-zero exit fails closed EVEN if persisted state looks complete
    await assert.rejects(
      () =>
        runWafPhasePipeline({
          workspace: ws,
          projectName: project,
          isolatedHome,
          basePrompt: "base",
          phases: [twoPhases[0]],
          invokePhase: async () => {
            writeScopeComplete();
            return { ok: false, status: 2, stdout: "", stderr: "crash" };
          },
        }),
      /exit 2/,
    );

    // Reset workspace for happy-path + timeout retry + completed_after_timeout + --from-phase resume
    fs.rmSync(ws, { recursive: true, force: true });
    fs.mkdirSync(ws, { recursive: true });

    let scopeAttempts = 0;
    const res = await runWafPhasePipeline({
      workspace: ws,
      projectName: project,
      isolatedHome,
      baselinesDir,
      basePrompt: "base",
      phases: twoPhases,
      maxTimeoutRetries: 2,
      invokePhase: async ({ phase }) => {
        if (phase.id === "scope") {
          scopeAttempts += 1;
          if (scopeAttempts === 1) {
            return { ok: false, status: 1, stdout: "", stderr: "", timedOut: true, error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }) };
          }
          writeScopeComplete();
          return { ok: true, status: 0, stdout: "scope ok", stderr: "" };
        }
        // evidence completes before timeout -> completed_after_timeout
        writeEvidenceComplete();
        return { ok: false, status: 1, stdout: "", stderr: "", timedOut: true, error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }) };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(scopeAttempts, 2);
    assert.equal(res.steps.scope.outcome, "completed");
    assert.equal(res.steps.evidence.outcome, "completed_after_timeout");
    assert.match(res.timingTable, /\| waf \| scope \(Scope\) \| completed \|/);
    assert.match(res.timingTable, /\| waf \| evidence \(Evidence\) \| completed_after_timeout \|/);

    // 4. Resume --from-phase evidence restores pre-evidence baseline, skips scope, reruns evidence
    const rerunPhases = [];
    const resumed = await runWafPhasePipeline({
      workspace: ws,
      projectName: project,
      isolatedHome,
      baselinesDir,
      fromPhase: "evidence",
      basePrompt: "base",
      phases: twoPhases,
      invokePhase: async ({ phase }) => {
        rerunPhases.push(phase.id);
        assert.equal(fs.existsSync(path.join(ws, "agent-output", project, "01-assessment-brief.md")), false);
        writeEvidenceComplete();
        return { ok: true, status: 0, stdout: "evidence ok", stderr: "" };
      },
    });
    assert.deepEqual(rerunPhases, ["evidence"]);
    assert.equal(resumed.steps.scope.outcome, "already_complete");
    assert.equal(resumed.steps.evidence.outcome, "completed");

    // 5. USER_INPUT_REQUIRED fails closed immediately
    assert.equal(normalizeWafPhaseId("REVIEW"), "review");
    assert.throws(() => normalizeWafPhaseId("governance"), /Invalid WAF assessment phase/);
    await assert.rejects(
      () =>
        runWafPhasePipeline({
          workspace: ws,
          projectName: project,
          isolatedHome,
          baselinesDir,
          fromPhase: "evidence",
          basePrompt: "base",
          phases: twoPhases,
          invokePhase: async () => ({ ok: true, status: 0, stdout: "USER_INPUT_REQUIRED", stderr: "" }),
        }),
      /blocked on USER_INPUT_REQUIRED/,
    );
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("resolveSpawnCommand unwraps Windows .cmd shims directly without cmd.exe", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apex-resolve-spawn-"));
  try {
    // 1. Non-Windows and native binaries pass through unchanged
    assert.deepEqual(resolveSpawnCommand("git", ["status"], "linux"), {
      cmd: "git",
      args: ["status"],
      shell: false,
      windowsVerbatimArguments: false,
    });
    assert.deepEqual(resolveSpawnCommand("node", ["-v"], "win32"), {
      cmd: "node",
      args: ["-v"],
      shell: false,
      windowsVerbatimArguments: false,
    });

    // 2. npm.cmd resolves via npm_execpath or sibling node_modules/npm/bin/npm-cli.js
    const nodeDir = path.join(tmp, "nodejs");
    const npmCli = path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
    const fakeNode = path.join(nodeDir, "node.exe");
    fs.mkdirSync(path.dirname(npmCli), { recursive: true });
    fs.writeFileSync(npmCli, "", "utf8");
    fs.writeFileSync(fakeNode, "", "utf8");

    const npmFromSibling = resolveSpawnCommand("npm.cmd", ["run", "test"], "win32", {
      env: { PATH: nodeDir },
      execPath: fakeNode,
    });
    assert.equal(npmFromSibling.cmd, fakeNode);
    assert.deepEqual(npmFromSibling.args, [npmCli, "run", "test"]);
    assert.equal(npmFromSibling.shell, false);

    const customNpmCli = path.join(tmp, "custom", "npm-cli.js");
    fs.mkdirSync(path.dirname(customNpmCli), { recursive: true });
    fs.writeFileSync(customNpmCli, "", "utf8");
    const npmFromEnv = resolveSpawnCommand("npm.cmd", ["--version"], "win32", {
      env: { PATH: "", npm_execpath: customNpmCli },
      execPath: fakeNode,
    });
    assert.equal(npmFromEnv.cmd, fakeNode);
    assert.deepEqual(npmFromEnv.args, [customNpmCli, "--version"]);
    assert.equal(npmFromEnv.shell, false);

    // 3. az.cmd resolves to ..\python.exe -IBm azure.cli
    const azRoot = path.join(tmp, "azcli");
    const azWbin = path.join(azRoot, "wbin");
    const azPython = path.join(azRoot, "python.exe");
    const azCmd = path.join(azWbin, "az.cmd");
    fs.mkdirSync(azWbin, { recursive: true });
    fs.writeFileSync(azPython, "", "utf8");
    fs.writeFileSync(azCmd, '@"%~dp0\\..\\python.exe" -IBm azure.cli %*\r\n', "utf8");

    const azResolved = resolveSpawnCommand("az.cmd", ["group", "list", "--name", "%TEMP%&calc"], "win32", {
      env: { PATH: azWbin },
      execPath: fakeNode,
    });
    assert.equal(azResolved.cmd, azPython);
    assert.deepEqual(azResolved.args, ["-IBm", "azure.cli", "group", "list", "--name", "%TEMP%&calc"]);
    assert.equal(azResolved.shell, false);

    // 4. .cmd with a sibling .exe resolves directly to the .exe
    const exeBin = path.join(tmp, "exe-bin");
    const copilotExe = path.join(exeBin, "copilot.exe");
    fs.mkdirSync(exeBin, { recursive: true });
    fs.writeFileSync(copilotExe, "", "utf8");
    const exeResolved = resolveSpawnCommand("copilot.cmd", ["-p", "hello"], "win32", {
      env: { PATH: exeBin },
      execPath: fakeNode,
    });
    assert.equal(exeResolved.cmd, copilotExe);
    assert.deepEqual(exeResolved.args, ["-p", "hello"]);
    assert.equal(exeResolved.shell, false);

    // 5. Generic npm-generated .cmd shim resolves to node + JS entry point
    const npmBin = path.join(tmp, "npm-bin");
    const copilotJs = path.join(npmBin, "node_modules", "@github", "copilot", "cli.js");
    const copilotCmd = path.join(npmBin, "copilot.cmd");
    fs.mkdirSync(path.dirname(copilotJs), { recursive: true });
    fs.writeFileSync(copilotJs, "", "utf8");
    fs.writeFileSync(
      copilotCmd,
      '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@github\\copilot\\cli.js" %*\r\n',
      "utf8",
    );
    const shimResolved = resolveSpawnCommand("copilot.cmd", ["-p", "hello"], "win32", {
      env: { PATH: npmBin },
      execPath: fakeNode,
    });
    assert.equal(shimResolved.cmd, fakeNode);
    assert.deepEqual(shimResolved.args, [copilotJs, "-p", "hello"]);
    assert.equal(shimResolved.shell, false);

    // 6. PATH precedence: earlier .cmd shim is not shadowed by a later .exe on PATH
    const precedenceResolved = resolveSpawnCommand("copilot.cmd", ["-p", "hello"], "win32", {
      env: { PATH: [npmBin, exeBin].join(path.delimiter) },
      execPath: fakeNode,
    });
    assert.equal(precedenceResolved.cmd, fakeNode);
    assert.deepEqual(precedenceResolved.args, [copilotJs, "-p", "hello"]);
    assert.equal(precedenceResolved.shell, false);

    // 7. Relative shim paths and relative PATH entries resolve against child cwd
    const childWs = path.join(tmp, "workspace");
    const relBin = path.join(childWs, "bin");
    const relJs = path.join(relBin, "node_modules", "tool", "cli.js");
    const relCmd = path.join(relBin, "tool.cmd");
    fs.mkdirSync(path.dirname(relJs), { recursive: true });
    fs.writeFileSync(relJs, "", "utf8");
    fs.writeFileSync(relCmd, '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\tool\\cli.js" %*\r\n', "utf8");

    const relPathResolved = resolveSpawnCommand("./bin/tool.cmd", ["--check"], "win32", {
      env: { PATH: "" },
      execPath: fakeNode,
      cwd: childWs,
    });
    assert.equal(relPathResolved.cmd, fakeNode);
    assert.deepEqual(relPathResolved.args, [relJs, "--check"]);

    const relEnvPathResolved = resolveSpawnCommand("tool.cmd", ["--check"], "win32", {
      env: { PATH: "bin" },
      execPath: fakeNode,
      cwd: childWs,
    });
    assert.equal(relEnvPathResolved.cmd, fakeNode);
    assert.deepEqual(relEnvPathResolved.args, [relJs, "--check"]);

    // 8. Unresolvable .cmd shim throws instead of falling back to cmd.exe
    assert.throws(
      () => resolveSpawnCommand("unknown.cmd", ["--help"], "win32", { env: { PATH: tmp }, execPath: fakeNode }),
      /Cannot resolve Windows shim "unknown\.cmd"/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});



