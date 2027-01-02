import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BUILT_CORE = path.join(REPO_ROOT, "dist", "plugins", "plugins", "apex");
const PROTOCOL_VERSION = "2026-07-28";

// Keep __pycache__ out of dist/plugins so its digest still matches the build sidecar.
process.env.PYTHONDONTWRITEBYTECODE = "1";

const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "apex-phase4-matrix", version: "0.1.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

function startBuiltPluginMcp({ pluginData, xdgState, extraEnv = {} }) {
  const entry = path.join(BUILT_CORE, "server", "dist", "index.mjs");
  assert.ok(fs.existsSync(entry), `Built plugin MCP entry missing: ${entry} (run npm run build:plugins first)`);

  const child = spawn(process.execPath, [entry], {
    cwd: BUILT_CORE,
    env: {
      ...process.env,
      PLUGIN_ROOT: BUILT_CORE,
      APEX_PLUGIN_ROOT: BUILT_CORE,
      PLUGIN_DATA: pluginData,
      APEX_PLUGIN_DATA: pluginData,
      XDG_STATE_HOME: xdgState,
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });

  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let nextId = 0;

  async function request(method, params = {}) {
    const id = ++nextId;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const line = await Promise.race([
      lines.next(),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error(`Timeout waiting for ${method}\nstderr:\n${stderr}`)), 30_000).unref();
      }),
    ]);
    if (line.done) throw new Error(`Server closed stdout during ${method}\nstderr:\n${stderr}`);
    const response = JSON.parse(line.value);
    assert.equal(response.id, id);
    if (response.error) throw new Error(`${method} error: ${JSON.stringify(response.error)}`);
    return response.result;
  }

  return {
    request,
    close: () => {
      child.stdin.end();
      child.kill();
    },
  };
}

test("built release candidate executes full brownfield lifecycle & three-store isolation", async (t) => {
  const tmpBase = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "apex-phase4-lifecycle-")));
  const wsA = path.join(tmpBase, "worktree-a");
  const wsB = path.join(tmpBase, "worktree-b");
  const pluginData = path.join(tmpBase, "plugin-data");
  const xdgState = path.join(tmpBase, "xdg-state");
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  fs.mkdirSync(pluginData, { recursive: true });
  fs.mkdirSync(xdgState, { recursive: true });

  const server = startBuiltPluginMcp({ pluginData, xdgState });
  t.after(() => {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  const disc = await server.request("server/discover", { _meta: MODERN_META });
  assert.ok(disc.supportedVersions.includes(PROTOCOL_VERSION));

  // 1. Seed a delivery project in brownfield worktree-a (zero APEX repo files)
  const projDir = path.join(wsA, "agent-output", "finops-app");
  fs.mkdirSync(path.join(projDir, "_meta"), { recursive: true });
  const stateFile = path.join(projDir, "_meta", "00-session-state.json");
  fs.writeFileSync(
    stateFile,
    `${JSON.stringify(
      {
        schema_version: "session-state-v3",
        project: "finops-app",
        current_step: 1,
        steps: {
          "1": { name: "Requirements", status: "in_progress", started: "2026-11-30T00:00:00Z" },
          "2": { name: "Architecture", status: "pending" },
        },
        decisions: {},
        decision_log: [],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  fs.writeFileSync(path.join(projDir, "01-requirements.md"), "# Requirements\n", "utf8");

  // 2. Missing challenger sidecar MUST refuse Step 1 completion (exit 2)
  const blocked = await server.request("tools/call", {
    name: "apex_session",
    arguments: { workspace: wsA, action: "complete_step", args: ["finops-app", "1"] },
    _meta: MODERN_META,
  });
  assert.equal(blocked.isError, true);
  assert.equal(blocked.structuredContent.exitCode, 2);
  assert.equal(blocked.structuredContent.result.error, "challenger_findings_missing");

  // 3. Audited challenger skip advances Step 1 -> Step 2 cleanly
  const trans = await server.request("tools/call", {
    name: "apex_session",
    arguments: {
      workspace: wsA,
      action: "transition",
      args: [
        "finops-app",
        "--from-step",
        "1",
        "--to-step",
        "2",
        "--complete",
        "--allow-missing-challenger",
        "--challenger-skip-reason",
        "phase4 lifecycle fixture",
      ],
    },
    _meta: MODERN_META,
  });
  assert.notEqual(trans.isError, true, JSON.stringify(trans));
  assert.equal(trans.structuredContent.result.to_step, "2");

  // 4. policy-source tenant scope (on init-created practical-v1 project) persists privately in XDG_STATE_HOME
  const initPolicyProj = await server.request("tools/call", {
    name: "apex_session",
    arguments: { workspace: wsA, action: "init", args: ["policy-demo"] },
    _meta: MODERN_META,
  });
  assert.notEqual(initPolicyProj.isError, true, JSON.stringify(initPolicyProj));

  // Verify bundled official ALZ Corp policy baseline resolves and hash-binds cleanly
  const assumedCorp = await server.request("tools/call", {
    name: "apex_session",
    arguments: {
      workspace: wsA,
      action: "policy_source",
      args: [
        "policy-demo",
        "--assumed-corp",
        "--owner",
        "architect",
        "--request-id",
        "req-phase4-corp-1",
        "--environment",
        "dev",
      ],
    },
    _meta: MODERN_META,
  });
  assert.notEqual(assumedCorp.isError, true, JSON.stringify(assumedCorp));
  assert.equal(assumedCorp.structuredContent.result.policy_source, "assumed-corp");

  const tenantPolicy = await server.request("tools/call", {
    name: "apex_session",
    arguments: {
      workspace: wsA,
      action: "policy_source",
      args: [
        "policy-demo",
        "--tenant",
        "11111111-2222-3333-4444-555555555555",
        "--subscription",
        "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        "--authorize-policy-read",
        "--owner",
        "architect",
        "--request-id",
        "req-phase4-1",
        "--environment",
        "dev",
      ],
    },
    _meta: MODERN_META,
  });
  assert.notEqual(tenantPolicy.isError, true, JSON.stringify(tenantPolicy));

  const showScope = await server.request("tools/call", {
    name: "apex_session",
    arguments: { workspace: wsA, action: "policy_source", args: ["policy-demo", "--show-private-scope"] },
    _meta: MODERN_META,
  });
  assert.notEqual(showScope.isError, true);
  const scopeFile = fs.realpathSync.native(showScope.structuredContent.result.scope_file);
  const realXdg = fs.realpathSync.native(xdgState);
  const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  assert.ok(norm(scopeFile).startsWith(norm(realXdg)), `Expected ${scopeFile} inside ${realXdg}`);

  // 5. Corrupt primary state -> recover-state restores from backup
  fs.writeFileSync(stateFile, "{corrupted", "utf8");
  const recovered = await server.request("tools/call", {
    name: "apex_session",
    arguments: {
      workspace: wsA,
      action: "recover_state",
      args: ["finops-app", "--reason", "phase4 corruption test"],
    },
    _meta: MODERN_META,
  });
  assert.notEqual(recovered.isError, true, JSON.stringify(recovered));
  assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).project, "finops-app");

  // 6. Per-worktree isolation: second worktree gets its own distinct FTS5 cache under PLUGIN_DATA/recall/
  const reindexA = await server.request("tools/call", {
    name: "apex_session",
    arguments: { workspace: wsA, action: "reindex" },
    _meta: MODERN_META,
  });
  assert.notEqual(reindexA.isError, true);

  const initB = await server.request("tools/call", {
    name: "apex_session",
    arguments: { workspace: wsB, action: "init", args: ["other-app"] },
    _meta: MODERN_META,
  });
  assert.notEqual(initB.isError, true);

  const reindexB = await server.request("tools/call", {
    name: "apex_session",
    arguments: { workspace: wsB, action: "reindex" },
    _meta: MODERN_META,
  });
  assert.notEqual(reindexB.isError, true);

  const dbs = fs.readdirSync(path.join(pluginData, "recall")).filter((f) => f.endsWith(".db"));
  assert.equal(dbs.length, 2, `Expected 2 isolated worktree DBs, found: ${dbs.join(", ")}`);
  assert.equal(fs.existsSync(path.join(wsA, "tmp")), false);
  assert.equal(fs.existsSync(path.join(wsB, "tmp")), false);

  // 7. Offline catalog + IaC + brownfield apex_review metadata & preflight on built payload
  const graph = await server.request("tools/call", {
    name: "apex_catalog",
    arguments: { action: "workflow_graph" },
    _meta: MODERN_META,
  });
  assert.equal(graph.structuredContent.ok, true);

  const iac = await server.request("tools/call", {
    name: "apex_iac",
    arguments: { workspace: wsA, action: "validate_handoff" },
    _meta: MODERN_META,
  });
  assert.equal(iac.structuredContent.ok, true);

  // Review preflight requires template H2 headings; the placeholder is restored for the MISMATCH checks below.
  const requirementsDoc = path.join(wsA, "agent-output", "finops-app", "01-requirements.md");
  const placeholder = fs.readFileSync(requirementsDoc, "utf8");
  fs.copyFileSync(
    path.join(BUILT_CORE, "skills", "apex-azure-artifacts", "templates", "01-requirements.template.md"),
    requirementsDoc,
  );

  // Regression: brownfield apex_review(metadata) + apex_review(preflight) must resolve one-shot-review.md & checklists from PLUGIN_ROOT
  const metaRes = await server.request("tools/call", {
    name: "apex_review",
    arguments: {
      workspace: wsA,
      action: "metadata",
      targetPath: "agent-output/finops-app/01-requirements.md",
    },
    _meta: MODERN_META,
  });
  assert.notEqual(metaRes.isError, true, JSON.stringify(metaRes));
  assert.equal(metaRes.structuredContent.ok, true);
  assert.equal(metaRes.structuredContent.cache_inputs.reviewer, "rubber-duck");

  const preflightRes = await server.request("tools/call", {
    name: "apex_review",
    arguments: {
      workspace: wsA,
      action: "preflight",
      payload: {
        request_id: "req-phase4-review-1",
        step: "1",
        review_depth: "default",
        artifact_path: "agent-output/finops-app/01-requirements.md",
        project_name: "finops-app",
        artifact_type: "requirements",
        review_focus: "comprehensive",
        pass_number: 1,
        output_path: "agent-output/finops-app/challenge-findings-requirements.json",
        overwrite: false,
        prior_findings: null,
        cache_inputs: metaRes.structuredContent.cache_inputs,
      },
    },
    _meta: MODERN_META,
  });
  assert.notEqual(preflightRes.isError, true, JSON.stringify(preflightRes));
  assert.equal(preflightRes.structuredContent.ok, true);

  // Regression: a mistranscribed hash must name the field so the root can recopy it
  const truncatedRes = await server.request("tools/call", {
    name: "apex_review",
    arguments: {
      workspace: wsA,
      action: "preflight",
      payload: {
        request_id: "req-phase4-review-2",
        step: "1",
        review_depth: "default",
        artifact_path: "agent-output/finops-app/01-requirements.md",
        project_name: "finops-app",
        artifact_type: "requirements",
        review_focus: "comprehensive",
        pass_number: 1,
        output_path: "agent-output/finops-app/challenge-findings-requirements.json",
        overwrite: false,
        prior_findings: null,
        cache_inputs: {
          ...metaRes.structuredContent.cache_inputs,
          artifact_sha: metaRes.structuredContent.cache_inputs.artifact_sha.slice(4),
        },
      },
    },
    _meta: MODERN_META,
  });
  assert.equal(truncatedRes.isError, true);
  assert.match(JSON.stringify(truncatedRes), /mismatched: artifact_sha;/);

  // Regression: bundled server/scripts/record-review.mjs --preflight must run record-review's own CLI (not imported validate-challenger-findings)
  const reqFile = path.join(wsA, "agent-output", "finops-app", "_meta", "test-review-request.json");
  fs.writeFileSync(
    reqFile,
    `${JSON.stringify(
      {
        request_id: "req-phase4-review-1",
        step: "1",
        review_depth: "default",
        artifact_path: "agent-output/finops-app/01-requirements.md",
        project_name: "finops-app",
        artifact_type: "requirements",
        review_focus: "comprehensive",
        pass_number: 1,
        output_path: "agent-output/finops-app/challenge-findings-requirements.json",
        overwrite: false,
        prior_findings: null,
        cache_inputs: metaRes.structuredContent.cache_inputs,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  const { spawnSync } = await import("node:child_process");
  const recCli = spawnSync(
    process.execPath,
    [path.join(BUILT_CORE, "server", "scripts", "record-review.mjs"), "--preflight", "--request", reqFile],
    {
      cwd: wsA,
      env: { ...process.env, APEX_PLUGIN_ROOT: BUILT_CORE, PLUGIN_ROOT: BUILT_CORE },
      encoding: "utf8",
      shell: false,
      windowsHide: true,
    },
  );
  assert.equal(recCli.status, 0, `record-review.mjs --preflight failed:\nstdout: ${recCli.stdout}\nstderr: ${recCli.stderr}`);

  // Regression: a Step 2 cost review the gate can never accept is rejected before it spends the review allowance
  const costDoc = path.join(wsA, "agent-output", "finops-app", "03-des-cost-estimate.md");
  const costJson = path.join(wsA, "agent-output", "finops-app", "02-cost-estimate.json");
  fs.mkdirSync(path.join(wsA, "agent-output", "finops-app", "reviews"), { recursive: true });
  fs.writeFileSync(costDoc, "# Cost\n", "utf8");
  fs.writeFileSync(costJson, "{}\n", "utf8");
  const { preflightReviewRequest } = await import("../scripts/record-review.mjs");
  const costRequest = {
    ...JSON.parse(fs.readFileSync(reqFile, "utf8")),
    step: "2",
    artifact_path: "agent-output/finops-app/02-cost-estimate.json",
    artifact_type: "cost-estimate",
    review_focus: "cost-feasibility",
    output_path: "agent-output/finops-app/reviews/challenge-findings-cost-feasibility.json",
  };
  assert.throws(() => preflightReviewRequest(costRequest, wsA), /must use artifact_path 03-des-cost-estimate\.md/);
  // Regression: bundled server/scripts/cost-estimate.mjs --help runs cleanly with zero node_modules
  const costCli = spawnSync(
    process.execPath,
    [path.join(BUILT_CORE, "server", "scripts", "cost-estimate.mjs"), "--help"],
    {
      cwd: wsA,
      env: { ...process.env, APEX_PLUGIN_ROOT: BUILT_CORE, PLUGIN_ROOT: BUILT_CORE },
      encoding: "utf8",
      shell: false,
      windowsHide: true,
    },
  );
  assert.equal(costCli.status, 0, `cost-estimate.mjs --help failed:\n${costCli.stderr}`);
  assert.ok(costCli.stdout.includes("preflight --request"));

  fs.writeFileSync(requirementsDoc, placeholder, "utf8");

  // Regression: apex_iac(check_h2_order) accepts path-only artifact without project
  const h2ByPath = await server.request("tools/call", {
    name: "apex_iac",
    arguments: {
      workspace: wsA,
      action: "check_h2_order",
      artifact: "agent-output/finops-app/01-requirements.md",
    },
    _meta: MODERN_META,
  });
  assert.equal(h2ByPath.structuredContent.status, "MISMATCH");

  // Regression: pricing-evidence writeExclusive + withLedger work on Windows without EPERM fsync
  const { writeExclusive, withLedger, evidenceDirectoryPath } = await import("../scripts/_lib/pricing-evidence.mjs");
  const { buildCompactSummary } = await import("../scripts/cost-estimate.mjs");
  const pricingOut = path.join(wsA, "agent-output", "finops-app", "_meta", "pricing", "probe-estimate.json");
  const nestedEvidenceOut = path.join(
    wsA,
    "agent-output",
    "finops-app",
    "_meta",
    "pricing",
    "pricing-evidence",
    "probe-retail-evidence.json",
  );
  assert.equal(evidenceDirectoryPath(nestedEvidenceOut), evidenceDirectoryPath(pricingOut));
  writeExclusive(pricingOut, Buffer.from('{"ok":true}\n', "utf8"));
  assert.equal(JSON.parse(fs.readFileSync(pricingOut, "utf8")).ok, true);
  withLedger(pricingOut, (ledger) => {
    ledger.attempts.push({ call_id: "probe-1" });
  });
  for (let i = 0; i < 6; i++) {
    withLedger(pricingOut, (ledger) => {
      ledger.attempts[0].seq = i;
    });
  }
  withLedger(pricingOut, (ledger) => {
    assert.equal(ledger.attempts.length, 1);
    assert.equal(ledger.attempts[0].seq, 5);
  });
  const compact = buildCompactSummary(
    {
      purpose: "monthly-estimate",
      status: "FAILED",
      region: "swedencentral",
      currency: "USD",
      monthly_total: 0,
      yearly_total: 0,
      resources: [],
      unresolved_items: ["test"],
      savings_status: "none",
      confidence: "none",
      mcp_calls_used: 0,
      budget_exceeded: false,
    },
    pricingOut,
    wsA,
  );
  assert.ok(compact.includes("file_path: agent-output/finops-app/_meta/pricing/probe-estimate.json"));

  // Regression: bundled server/scripts/cost-estimate.mjs reserve-query resolves request binding relative to brownfield cwd (not PLUGIN_ROOT)
  const reqPath = path.join(wsA, "agent-output", "finops-app", "_meta", "pricing", "probe-request.json");
  const queryPath = path.join(wsA, "agent-output", "finops-app", "_meta", "pricing", "probe-query.json");
  const outPath = path.join(wsA, "agent-output", "finops-app", "_meta", "pricing", "probe-out.json");
  fs.writeFileSync(
    reqPath,
    JSON.stringify({
      purpose: "monthly-estimate",
      project_name: "finops-app",
      region: "swedencentral",
      currency: "USD",
      output_path: outPath,
      resource_list: [
        {
          name: "ACA test",
          service_name: "Azure Container Apps",
          sku: "Consumption",
          region: "swedencentral",
          quantity: 1,
          usage: { scope: "aggregate", vcpu_seconds: 1000, gib_seconds: 2000, requests: 100 },
        },
      ],
    }),
    "utf8",
  );
  fs.writeFileSync(
    queryPath,
    JSON.stringify({
      serviceName: "Azure Container Apps",
      armRegionName: "swedencentral",
      currencyCode: "USD",
      priceType: "Consumption",
    }),
    "utf8",
  );
  const reserveCli = spawnSync(
    process.execPath,
    [
      path.join(BUILT_CORE, "server", "scripts", "cost-estimate.mjs"),
      "reserve-query",
      "--request",
      reqPath,
      "--query",
      queryPath,
      "--output",
      outPath,
      "--call-id",
      "probe-call-1",
    ],
    {
      cwd: wsA,
      env: { ...process.env, APEX_PLUGIN_ROOT: BUILT_CORE, PLUGIN_ROOT: BUILT_CORE },
      encoding: "utf8",
      shell: false,
      windowsHide: true,
    },
  );
  assert.equal(reserveCli.status, 0, `cost-estimate.mjs reserve-query failed:\nstdout: ${reserveCli.stdout}\nstderr: ${reserveCli.stderr}`);

  // Regression: issue-query + capture-response --events-dir extracts exact tool.execution_complete bytes & real toolCallId
  const issueCli = spawnSync(
    process.execPath,
    [
      path.join(BUILT_CORE, "server", "scripts", "cost-estimate.mjs"),
      "issue-query",
      "--request",
      reqPath,
      "--query",
      queryPath,
      "--output",
      outPath,
      "--call-id",
      "probe-call-1",
    ],
    {
      cwd: wsA,
      env: { ...process.env, APEX_PLUGIN_ROOT: BUILT_CORE, PLUGIN_ROOT: BUILT_CORE },
      encoding: "utf8",
      shell: false,
      windowsHide: true,
    },
  );
  assert.equal(issueCli.status, 0, `cost-estimate.mjs issue-query failed:\n${issueCli.stderr}`);

  const fakeEventsDir = path.join(wsA, "_fake-events", "sess-1");
  fs.mkdirSync(fakeEventsDir, { recursive: true });
  const nowIso = new Date().toISOString();
  const pricingPayload = JSON.stringify({
    status: 200,
    message: "Success",
    results: {
      prices: [
        {
          armSkuName: "",
          skuName: "Standard",
          productName: "Azure Container Apps",
          serviceName: "Azure Container Apps",
          region: "swedencentral",
          retailPrice: 0.000024,
          currencyCode: "USD",
          unitOfMeasure: "1 Second",
          priceType: "Consumption",
          effectiveStartDate: "2022-06-01T00:00:00+00:00",
          meterName: "Standard vCPU Active Usage",
          meterId: "4ea1c35d-d999-57d0-88f2-e689d3475fcd",
        },
      ],
    },
  });
  fs.writeFileSync(
    path.join(fakeEventsDir, "events.jsonl"),
    [
      JSON.stringify({
        type: "hook.start",
        data: {
          input: {
            toolCallId: "call_real_native_123",
            toolName: "azure-pricing",
            toolArgs: {
              command: "pricing_get",
              parameters: {
                filter: "serviceName eq 'Azure Container Apps' and armRegionName eq 'swedencentral'",
                "price-type": "Consumption",
                currency: "USD",
              },
            },
          },
        },
        timestamp: nowIso,
      }),
      JSON.stringify({
        type: "tool.execution_complete",
        data: {
          toolCallId: "call_real_native_123",
          success: true,
          result: { content: pricingPayload },
        },
        timestamp: nowIso,
      }),
    ].join("\n") + "\n",
    "utf8",
  );
  const captureRes = await server.request("tools/call", {
    name: "apex_cost",
    arguments: {
      workspace: wsA,
      action: "capture_response",
      queryPath: "agent-output/finops-app/_meta/pricing/probe-query.json",
      outputPath: "agent-output/finops-app/_meta/pricing/probe-out.json",
      callId: "probe-call-1",
      eventsDir: path.join(wsA, "_fake-events"),
    },
    _meta: MODERN_META,
  });
  assert.notEqual(captureRes.isError, true, JSON.stringify(captureRes));
  assert.equal(captureRes.structuredContent.ok, true);
  assert.equal(captureRes.structuredContent.evidence.native_call_id, "call_real_native_123");
  assert.equal(captureRes.structuredContent.evidence.status, "COMPLETE");

  // Regression: apex_cost(preflight) creates and returns request_binding_path/request_binding_sha256
  const mcpPreflight = await server.request("tools/call", {
    name: "apex_cost",
    arguments: {
      workspace: wsA,
      action: "preflight",
      requestPath: "agent-output/finops-app/_meta/pricing/probe-request.json",
    },
    _meta: MODERN_META,
  });
  assert.notEqual(mcpPreflight.isError, true, JSON.stringify(mcpPreflight));
  assert.ok(mcpPreflight.structuredContent.request_binding_path);
  assert.ok(mcpPreflight.structuredContent.request_binding_sha256);

  // Regression: apex_cost(validate_estimate) forwards requestPath instead of failing with missing requestPath
  const mcpValEst = await server.request("tools/call", {
    name: "apex_cost",
    arguments: {
      workspace: wsA,
      action: "validate_estimate",
      targetPath: "agent-output/finops-app/_meta/pricing/probe-estimate.json",
      requestPath: "agent-output/finops-app/_meta/pricing/probe-request.json",
    },
    _meta: MODERN_META,
  });
  assert.equal(
    mcpValEst.structuredContent.errors.some((e) => e.includes("Independent original requestPath is required")),
    false,
    JSON.stringify(mcpValEst.structuredContent),
  );

  // Regression: serviceRecipe supports Virtual Network Public IP (hours) and Private Endpoint aggregate processed_gb
  const { validateCostRequest } = await import("../scripts/cost-estimate.mjs");
  const netPreflight = validateCostRequest(
    {
      purpose: "monthly-estimate",
      project_name: "finops-app",
      region: "swedencentral",
      currency: "USD",
      output_path: path.join(wsA, "agent-output", "finops-app", "_meta", "pricing", "net-probe-out.json"),
      resource_list: [
        {
          name: "managed-standard-static-egress-ip-dev",
          service_name: "Virtual Network",
          sku: "Standard",
          region: "swedencentral",
          quantity: 1,
          usage: [{ dimension: "hours", amount: 730, unit: "hours", scope: "aggregate" }],
        },
        {
          name: "data-private-endpoints-dev",
          service_name: "Virtual Network",
          product_name: "Virtual Network Private Link",
          sku: "Standard",
          region: "swedencentral",
          billing_region: "uksouth",
          quantity: 3,
          usage: [
            { dimension: "hours", amount: 2190, unit: "hours", scope: "aggregate" },
            { dimension: "processed_gb", amount: 1301, unit: "GiB", scope: "aggregate" },
          ],
        },
      ],
    },
    { cwd: wsA },
  );
  assert.equal(netPreflight.ok, true, JSON.stringify(netPreflight.unresolved_items));

  // Regression: validateEstimate honors explicit billing_region (e.g. uksouth Private Link catalog for swedencentral deployment)
  const serverChunksDir = path.join(BUILT_CORE, "server", "chunks");
  const chunkText = fs.existsSync(serverChunksDir)
    ? fs
        .readdirSync(serverChunksDir)
        .filter((f) => f.endsWith(".mjs"))
        .map((f) => fs.readFileSync(path.join(serverChunksDir, f), "utf8"))
        .join("\n")
    : "";
  const costEstimateSrc = `${fs.readFileSync(path.join(BUILT_CORE, "server", "scripts", "cost-estimate.mjs"), "utf8")}\n${chunkText}`;
  assert.ok(
    costEstimateSrc.includes("first.armRegionName !== (input.billing_region ?? input.region)"),
    "Built cost-estimate.mjs + shared chunks must allow explicit input.billing_region during publication validation",
  );

  // Regression: apex_cost(capture_response) dereferences Copilot host temp offload files, allows temp responsePath, and recovers failed offload-notice captures
  const offloadTmpFile = path.join(os.tmpdir(), `9999999999999-copilot-tool-output-phase4-${Date.now()}.txt`);
  fs.writeFileSync(offloadTmpFile, pricingPayload, "utf8");
  try {
    const offloadCallId = "probe-call-offload-1";
    const reserveOffload = spawnSync(
      process.execPath,
      [
        path.join(BUILT_CORE, "server", "scripts", "cost-estimate.mjs"),
        "reserve-query",
        "--request",
        reqPath,
        "--query",
        queryPath,
        "--output",
        outPath,
        "--call-id",
        offloadCallId,
        "--retry-of",
        "probe-call-1",
      ],
      { cwd: wsA, env: { ...process.env, APEX_PLUGIN_ROOT: BUILT_CORE, PLUGIN_ROOT: BUILT_CORE }, encoding: "utf8", shell: false, windowsHide: true },
    );
    // Reserve with a distinct query to test offload capture cleanly
    const offloadQueryPath = path.join(wsA, "agent-output", "finops-app", "_meta", "pricing", "probe-offload-query.json");
    fs.writeFileSync(
      offloadQueryPath,
      JSON.stringify({
        serviceName: "Azure Container Apps",
        armRegionName: "swedencentral",
        skuName: "Standard",
        currencyCode: "USD",
        priceType: "Consumption",
      }),
      "utf8",
    );
    const resOff = spawnSync(
      process.execPath,
      [
        path.join(BUILT_CORE, "server", "scripts", "cost-estimate.mjs"),
        "reserve-query",
        "--request",
        reqPath,
        "--query",
        offloadQueryPath,
        "--output",
        outPath,
        "--call-id",
        offloadCallId,
      ],
      { cwd: wsA, env: { ...process.env, APEX_PLUGIN_ROOT: BUILT_CORE, PLUGIN_ROOT: BUILT_CORE }, encoding: "utf8", shell: false, windowsHide: true },
    );
    assert.equal(resOff.status, 0, resOff.stderr);
    const issOff = spawnSync(
      process.execPath,
      [
        path.join(BUILT_CORE, "server", "scripts", "cost-estimate.mjs"),
        "issue-query",
        "--request",
        reqPath,
        "--query",
        offloadQueryPath,
        "--output",
        outPath,
        "--call-id",
        offloadCallId,
      ],
      { cwd: wsA, env: { ...process.env, APEX_PLUGIN_ROOT: BUILT_CORE, PLUGIN_ROOT: BUILT_CORE }, encoding: "utf8", shell: false, windowsHide: true },
    );
    assert.equal(issOff.status, 0, issOff.stderr);

    // First simulate a prior FAILED capture of the offload notice string
    const noticeFile = path.join(wsA, "agent-output", "finops-app", "_meta", "pricing", "offload-notice.txt");
    fs.writeFileSync(
      noticeFile,
      `Output too large to read at once (38.9 KB). Saved to: ${offloadTmpFile}\nPreview:\n{"status":200`,
      "utf8",
    );
    const failedCap = await server.request("tools/call", {
      name: "apex_cost",
      arguments: {
        workspace: wsA,
        action: "capture_response",
        queryPath: "agent-output/finops-app/_meta/pricing/probe-offload-query.json",
        outputPath: "agent-output/finops-app/_meta/pricing/probe-out.json",
        callId: offloadCallId,
        nativeCallId: "call_offload_native_456",
        responsePath: "agent-output/finops-app/_meta/pricing/offload-notice.txt",
      },
      _meta: MODERN_META,
    });
    assert.equal(failedCap.structuredContent.evidence.status, "FAILED");

    // Also verify reserve-query --retry-of permits a single capture-loss replacement when prior capture was a failed offload notice
    const retryOffload = spawnSync(
      process.execPath,
      [
        path.join(BUILT_CORE, "server", "scripts", "cost-estimate.mjs"),
        "reserve-query",
        "--request",
        reqPath,
        "--query",
        offloadQueryPath,
        "--output",
        outPath,
        "--call-id",
        `${offloadCallId}-replacement`,
        "--retry-of",
        offloadCallId,
      ],
      { cwd: wsA, env: { ...process.env, APEX_PLUGIN_ROOT: BUILT_CORE, PLUGIN_ROOT: BUILT_CORE }, encoding: "utf8", shell: false, windowsHide: true },
    );
    assert.equal(retryOffload.status, 0, `offload replacement retry failed:\n${retryOffload.stderr}`);

    // Now recover via direct temp offload responsePath (outside workspace, inside os.tmpdir())
    const recoveredCap = await server.request("tools/call", {
      name: "apex_cost",
      arguments: {
        workspace: wsA,
        action: "capture_response",
        queryPath: "agent-output/finops-app/_meta/pricing/probe-offload-query.json",
        outputPath: "agent-output/finops-app/_meta/pricing/probe-out.json",
        callId: offloadCallId,
        nativeCallId: "call_offload_native_456",
        responsePath: offloadTmpFile,
      },
      _meta: MODERN_META,
    });
    assert.notEqual(recoveredCap.isError, true, JSON.stringify(recoveredCap));
    assert.equal(recoveredCap.structuredContent.ok, true);
    assert.equal(recoveredCap.structuredContent.evidence.status, "COMPLETE");
    assert.ok(recoveredCap.structuredContent.evidence.recovered_from_offload_notice_sha256);

    // Regression: same-bytes capture with placeholder native_call_id === call_id can upgrade in place to real native_call_id
    const upgradeCallId = `${offloadCallId}-replacement`;
    const issUpgrade = spawnSync(
      process.execPath,
      [
        path.join(BUILT_CORE, "server", "scripts", "cost-estimate.mjs"),
        "issue-query",
        "--request",
        reqPath,
        "--query",
        offloadQueryPath,
        "--output",
        outPath,
        "--call-id",
        upgradeCallId,
      ],
      { cwd: wsA, env: { ...process.env, APEX_PLUGIN_ROOT: BUILT_CORE, PLUGIN_ROOT: BUILT_CORE }, encoding: "utf8", shell: false, windowsHide: true },
    );
    assert.equal(issUpgrade.status, 0, issUpgrade.stderr);
    const placeholderCap = await server.request("tools/call", {
      name: "apex_cost",
      arguments: {
        workspace: wsA,
        action: "capture_response",
        queryPath: "agent-output/finops-app/_meta/pricing/probe-offload-query.json",
        outputPath: "agent-output/finops-app/_meta/pricing/probe-out.json",
        callId: upgradeCallId,
        responsePath: offloadTmpFile,
        eventsDir: path.join(wsA, "_empty-events-none"),
      },
      _meta: MODERN_META,
    });
    assert.equal(placeholderCap.structuredContent.ok, true);
    assert.equal(placeholderCap.structuredContent.evidence.native_call_id, upgradeCallId);
    const upgradedCap = await server.request("tools/call", {
      name: "apex_cost",
      arguments: {
        workspace: wsA,
        action: "capture_response",
        queryPath: "agent-output/finops-app/_meta/pricing/probe-offload-query.json",
        outputPath: "agent-output/finops-app/_meta/pricing/probe-out.json",
        callId: upgradeCallId,
        nativeCallId: "call_real_upgraded_789",
        responsePath: offloadTmpFile,
      },
      _meta: MODERN_META,
    });
    assert.notEqual(upgradedCap.isError, true, JSON.stringify(upgradedCap));
    assert.equal(upgradedCap.structuredContent.ok, true);
    assert.equal(upgradedCap.structuredContent.evidence.native_call_id, "call_real_upgraded_789");
    void reserveOffload;
  } finally {
    if (fs.existsSync(offloadTmpFile)) fs.unlinkSync(offloadTmpFile);
  }

  // Regression: built pricing-guidance.md and cost-estimate-subagent.agent.md authorize single_non_hourly_missing_tier_metadata
  const builtGuidance = fs.readFileSync(
    path.join(BUILT_CORE, "skills", "apex-azure-defaults", "references", "pricing-guidance.md"),
    "utf8",
  );
  assert.ok(builtGuidance.includes("single_non_hourly_missing_tier_metadata"));
  assert.ok(builtGuidance.includes('budget_tier: "portfolio"'));
  assert.ok(builtGuidance.includes("exclude_free_tier_grant"));
  assert.ok(builtGuidance.includes("--retry-transient"));
  const builtCostAgent = fs.readFileSync(
    path.join(BUILT_CORE, "com.github.copilot", "agents", "cost-estimate-subagent.agent.md"),
    "utf8",
  );
  assert.ok(builtCostAgent.includes("single_non_hourly_missing_tier_metadata"));
  assert.ok(builtCostAgent.includes('budget_tier: "portfolio"'));

  // Regression: exclude_free_tier_grant prices shared-grant tiered meters (e.g. Log Analytics 0/5 GB) on conservative gross-paid basis
  const { computeComponentCost } = await import("../scripts/cost-estimate.mjs");
  const laBands = [
    { tierMinimumUnits: 0, retailPrice: 0 },
    { tierMinimumUnits: 5, retailPrice: 2.76 },
  ];
  const freeIncluded = computeComponentCost({
    usage_amount: 3,
    usage_scope: "aggregate",
    unit_conversion: { native_unit: "1 GB", usage_unit: "GB", units_per_native_unit: 1, reason: "1:1" },
    tier_bands: laBands,
  });
  assert.equal(freeIncluded, 0);
  const grossPaid = computeComponentCost({
    usage_amount: 3,
    usage_scope: "aggregate",
    unit_conversion: { native_unit: "1 GB", usage_unit: "GB", units_per_native_unit: 1, reason: "1:1" },
    tier_bands: laBands,
    exclude_free_tier_grant: true,
    free_grant_exclusion_reason: "Billing-account 5 GB shared allowance remaining entitlement is unknown",
  });
  assert.equal(Math.round(grossPaid * 100) / 100, 8.28);

  // Regression: bundled fetch-retail-price-evidence.mjs --help exposes --retry-transient
  const fetchHelp = spawnSync(
    process.execPath,
    [path.join(BUILT_CORE, "server", "scripts", "fetch-retail-price-evidence.mjs"), "--help"],
    { cwd: wsA, env: { ...process.env, APEX_PLUGIN_ROOT: BUILT_CORE, PLUGIN_ROOT: BUILT_CORE }, encoding: "utf8", shell: false, windowsHide: true },
  );
  assert.equal(fetchHelp.status, 0, fetchHelp.stderr);
  assert.ok(fetchHelp.stdout.includes("--retry-transient"));

  // Regression: server/python/discover.py imports render_governance cleanly and resolves az via shutil.which
  assert.equal(fs.existsSync(path.join(BUILT_CORE, "server", "python", "render_governance.py")), true);
  const builtDiscover = fs.readFileSync(path.join(BUILT_CORE, "server", "python", "discover.py"), "utf8");
  assert.ok(builtDiscover.includes('shutil.which("az")'));
  const discoverHelp = spawnSync(
    process.platform === "win32" ? "python" : "python3",
    [path.join(BUILT_CORE, "server", "python", "discover.py"), "--help"],
    { cwd: wsA, encoding: "utf8", shell: false, windowsHide: true },
  );
  assert.equal(discoverHelp.status, 0, `discover.py --help failed:\n${discoverHelp.stderr}`);

  // Regression: private_rule_output accepts a private store outside Git on both POSIX and Windows
  const privRuleOut = path.join(xdgState, "apex", "policy", "probe-priv-rule.json");
  fs.mkdirSync(path.dirname(privRuleOut), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(path.dirname(privRuleOut), 0o700);
  const privRuleProbe = spawnSync(
    process.platform === "win32" ? "python" : "python3",
    [
      "-c",
      `import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); import discover; discover.private_rule_output(Path(sys.argv[2])); print("PRIV_OK")`,
      path.join(BUILT_CORE, "server", "python"),
      privRuleOut,
    ],
    { cwd: wsA, encoding: "utf8", shell: false, windowsHide: true },
  );
  assert.equal(privRuleProbe.status, 0, `discover.private_rule_output failed:\n${privRuleProbe.stderr}`);
  assert.ok(privRuleProbe.stdout.includes("PRIV_OK"));

  // Regression: governance-constraints and subnet-plan schemas are shipped in server/schemas/
  for (const schemaName of [
    "governance-constraints.schema.json",
    "governance-baseline.schema.json",
    "subnet-plan.schema.json",
    "deployment-preview.schema.json",
    "iac-contract.schema.json",
    "iac-handoff.schema.json",
  ]) {
    assert.equal(fs.existsSync(path.join(BUILT_CORE, "server", "schemas", schemaName)), true, `Missing schema ${schemaName}`);
  }

  // Regression: built record-review & apex-mcp resolve discover.py from APEX_PLUGIN_ROOT (not workspace .github/skills)
  const builtRecorderChunksDir = path.join(BUILT_CORE, "server", "chunks");
  const builtRecorderChunks = fs.existsSync(builtRecorderChunksDir)
    ? fs
        .readdirSync(builtRecorderChunksDir)
        .filter((f) => f.endsWith(".mjs"))
        .map((f) => fs.readFileSync(path.join(builtRecorderChunksDir, f), "utf8"))
        .join("\n")
    : "";
  const builtRecorder = `${fs.readFileSync(path.join(BUILT_CORE, "server", "scripts", "record-review.mjs"), "utf8")}\n${builtRecorderChunks}`;
  assert.ok(builtRecorder.includes("resolveDiscoverScript"), "Bundled record-review.mjs + chunks must resolve discover.py via resolveDiscoverScript");
  const builtPractical = fs.readFileSync(path.join(BUILT_CORE, "server", "python", "apex_recall", "practical.py"), "utf8");
  assert.ok(builtPractical.includes("is_private_store"), "Bundled practical.py must not mutate private-store 04-governance-constraints.json");

  // Regression: apex_iac(validate_policy_map) resolves globSync relative to workspaceRoot (not process.cwd())
  const polMapRes = await server.request("tools/call", {
    name: "apex_iac",
    arguments: {
      workspace: wsA,
      action: "validate_policy_map",
    },
    _meta: MODERN_META,
  });
  assert.equal(polMapRes.structuredContent.ok, true);

  // Regression: practical.action_readiness supports non-invalidating releases_hold records scoped to environments
  const holdReleaseProbe = spawnSync(
    process.platform === "win32" ? "python" : "python3",
    [
      "-c",
      `import sys; sys.path.insert(0, sys.argv[1]); from apex_recall.practical import action_readiness; ` +
        `data = {"decisions": {"material_inputs": {` +
        `"target_policy_hold": {"input_id": "target_policy_hold", "owner": "user", "request_id": "r1", "environments": ["dev", "prod"], "value": {"blocked_actions": ["plan-complete", "code-complete", "deploy"], "release_condition": "verify target policy"}},` +
        `"target_policy_hold_release_dev": {"input_id": "target_policy_hold_release_dev", "owner": "user", "request_id": "r2", "environments": ["dev"], "value": {"releases_hold": "target_policy_hold", "released_actions": ["plan-complete", "code-complete"]}}` +
        `}}}; ` +
        `assert action_readiness(data, "plan-complete", ["dev"])["status"] == "current"; ` +
        `assert action_readiness(data, "code-complete", ["dev"])["status"] == "current"; ` +
        `assert action_readiness(data, "deploy", ["dev"])["status"] == "blocked"; ` +
        `assert action_readiness(data, "plan-complete", ["prod"])["status"] == "blocked"; ` +
        `print("HOLD_RELEASE_OK")`,
      path.join(BUILT_CORE, "server", "python"),
    ],
    { cwd: wsA, encoding: "utf8", shell: false, windowsHide: true },
  );
  assert.equal(holdReleaseProbe.status, 0, `hold release probe failed:\n${holdReleaseProbe.stderr}`);
  assert.ok(holdReleaseProbe.stdout.includes("HOLD_RELEASE_OK"));

  // Regression (v1.1.2): grant_phase allows binding policy_source/azure_read_scope captured under the same approval request_id
  const policyBindProbe = spawnSync(
    process.platform === "win32" ? "python" : "python3",
    [
      "-c",
      `import sys; sys.path.insert(0, sys.argv[1]); from apex_recall.practical import grant_phase; ` +
        `data = {"decisions": {"workflow_contract": "practical-v1", "material_inputs": {` +
        `"arch_auth": {"input_id": "arch_auth", "owner": "user", "request_id": "gate-1", "environments": ["dev"], "value": {"ok": True}},` +
        `"policy_source": {"input_id": "policy_source", "owner": "user", "request_id": "gate-1", "environments": ["dev"], "value": {"kind": "target"}},` +
        `"azure_read_scope": {"input_id": "azure_read_scope", "owner": "user", "request_id": "gate-1", "environments": ["dev"], "value": {"policy_read_scope": "subscription-and-inherited"}},` +
        `"other_input": {"input_id": "other_input", "owner": "user", "request_id": "gate-1", "environments": ["dev"], "value": {"x": 1}}` +
        `}}}; ` +
        `grant_phase(data, "2", {"request_id": "gate-1", "input_ids": ["arch_auth"], "environments": ["dev"]}); ` +
        `grant_phase(data, "2", {"request_id": "gate-1", "input_ids": ["arch_auth", "policy_source", "azure_read_scope"], "environments": ["dev"]}); ` +
        `failed = False\n` +
        `try:\n` +
        `  grant_phase(data, "2", {"request_id": "gate-1", "input_ids": ["arch_auth", "policy_source", "azure_read_scope", "other_input"], "environments": ["dev"]})\n` +
        `except ValueError:\n` +
        `  failed = True\n` +
        `assert failed, "Non-policy expansion with same request_id must still fail"; ` +
        `print("POLICY_BIND_OK")`,
      path.join(BUILT_CORE, "server", "python"),
    ],
    { cwd: wsA, encoding: "utf8", shell: false, windowsHide: true },
  );
  assert.equal(policyBindProbe.status, 0, `policy bind probe failed:\n${policyBindProbe.stderr}`);
  assert.ok(policyBindProbe.stdout.includes("POLICY_BIND_OK"));

  // Regression: apex_iac(check_h2_order) accepts path-like artifact even when project is also provided
  const h2Both = await server.request("tools/call", {
    name: "apex_iac",
    arguments: {
      workspace: wsA,
      action: "check_h2_order",
      project: "finops-app",
      artifact: "agent-output/finops-app/01-requirements.md",
    },
    _meta: MODERN_META,
  });
  assert.equal(h2Both.structuredContent.status, "MISMATCH");

  // Regression (v1.1.0): apex_health exposes verified pluginVersion
  const expectedPluginVersion = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "tools", "mcp-servers", "apex-mcp", "package.json"), "utf8"),
  ).version;
  const healthRes = await server.request("tools/call", {
    name: "apex_health",
    arguments: { workspace: wsA },
    _meta: MODERN_META,
  });
  assert.equal(healthRes.structuredContent.pluginVersion, expectedPluginVersion);

  // Regression (v1.1.0): apex_review annotations are non-readonly and record validates mutual exclusion / requestId
  const toolsList = await server.request("tools/list", { _meta: MODERN_META });
  const reviewTool = toolsList.tools.find((t) => t.name === "apex_review");
  assert.equal(reviewTool.annotations.readOnlyHint, false);
  assert.equal(reviewTool.annotations.idempotentHint, false);
  const badRecordBoth = await server.request("tools/call", {
    name: "apex_review",
    arguments: {
      workspace: wsA,
      action: "record",
      outputPath: "agent-output/finops-app/reviews/out.json",
      eventsPath: path.join(wsA, "e.jsonl"),
      eventsDir: path.join(wsA, "_fake-events"),
      requestId: "req-1",
    },
    _meta: MODERN_META,
  });
  assert.equal(badRecordBoth.isError, true);
  const badRecordNoReqId = await server.request("tools/call", {
    name: "apex_review",
    arguments: {
      workspace: wsA,
      action: "record",
      outputPath: "agent-output/finops-app/reviews/out.json",
      eventsDir: path.join(wsA, "_fake-events"),
    },
    _meta: MODERN_META,
  });
  assert.equal(badRecordNoReqId.isError, true);

  // Regression (v1.1.0): apex_cost reserve_query + issue_query in-process on second brownfield workspace wsB + containment checks
  const pricingDirB = path.join(wsB, "agent-output", "other-app", "_meta", "pricing");
  fs.mkdirSync(pricingDirB, { recursive: true });
  const reqPathB = path.join(pricingDirB, "req-b.json");
  const queryPathB = path.join(pricingDirB, "query-b.json");
  const outPathB = path.join(pricingDirB, "out-b.json");
  fs.writeFileSync(
    reqPathB,
    JSON.stringify({
      purpose: "monthly-estimate",
      project_name: "other-app",
      region: "swedencentral",
      currency: "USD",
      output_path: outPathB,
      resource_list: [
        {
          name: "ACA B",
          service_name: "Azure Container Apps",
          sku: "Consumption",
          region: "swedencentral",
          quantity: 1,
          usage: { scope: "aggregate", vcpu_seconds: 1000, gib_seconds: 2000, requests: 100 },
        },
      ],
    }),
    "utf8",
  );
  fs.writeFileSync(
    queryPathB,
    JSON.stringify({
      serviceName: "Azure Container Apps",
      armRegionName: "swedencentral",
      currencyCode: "USD",
      priceType: "Consumption",
    }),
    "utf8",
  );
  const mcpReserveB = await server.request("tools/call", {
    name: "apex_cost",
    arguments: {
      workspace: wsB,
      action: "reserve_query",
      requestPath: "agent-output/other-app/_meta/pricing/req-b.json",
      queryPath: "agent-output/other-app/_meta/pricing/query-b.json",
      outputPath: "agent-output/other-app/_meta/pricing/out-b.json",
      callId: "wsb-call-1",
    },
    _meta: MODERN_META,
  });
  assert.notEqual(mcpReserveB.isError, true, JSON.stringify(mcpReserveB));
  assert.equal(mcpReserveB.structuredContent.attempt.state, "planned");

  const mcpIssueB = await server.request("tools/call", {
    name: "apex_cost",
    arguments: {
      workspace: wsB,
      action: "issue_query",
      requestPath: "agent-output/other-app/_meta/pricing/req-b.json",
      queryPath: "agent-output/other-app/_meta/pricing/query-b.json",
      outputPath: "agent-output/other-app/_meta/pricing/out-b.json",
      callId: "wsb-call-1",
    },
    _meta: MODERN_META,
  });
  assert.notEqual(mcpIssueB.isError, true, JSON.stringify(mcpIssueB));
  assert.equal(mcpIssueB.structuredContent.attempt.state, "issued");

  // Regression (v1.1.3): Storage line with egress_gb authorizes Bandwidth query reservation & deployment-to-native SKU matching
  const { skuMatchesNative } = await import("../scripts/cost-estimate.mjs");
  assert.equal(skuMatchesNative("Standard_LRS", { skuName: "Hot LRS", armSkuName: "" }, "Storage"), true);
  assert.equal(skuMatchesNative("Standard_LRS", { skuName: "Hot GRS", armSkuName: "" }, "Storage"), false);
  assert.equal(skuMatchesNative("Standard_LRS", { skuName: "Premium LRS", armSkuName: "" }, "Storage"), false);
  assert.equal(skuMatchesNative("Standard secrets", { skuName: "Standard", armSkuName: "" }, "Key Vault"), true);
  assert.equal(skuMatchesNative("PerGB2018 Analytics Logs", { skuName: "Per GB", armSkuName: "" }, "Log Analytics"), true);
  assert.equal(skuMatchesNative("Standard Private Endpoint", { skuName: "Standard", armSkuName: "" }, "Virtual Network"), true);
  assert.equal(skuMatchesNative("Static metric alerts", { skuName: "Metric Alerts", armSkuName: "" }, "Azure Monitor"), true);
  assert.equal(skuMatchesNative("Static metric alerts", { skuName: "Log Alerts", armSkuName: "" }, "Azure Monitor"), false);
  assert.equal(skuMatchesNative("Consumption", { skuName: "Standard", armSkuName: "" }, "Azure Container Apps"), true);

  const storageReqPathB = path.join(pricingDirB, "req-storage-b.json");
  const bwQueryPathB = path.join(pricingDirB, "query-bw-b.json");
  const storageOutPathB = path.join(pricingDirB, "out-storage-b.json");
  fs.writeFileSync(
    storageReqPathB,
    JSON.stringify({
      purpose: "monthly-estimate",
      project_name: "other-app",
      region: "swedencentral",
      currency: "USD",
      output_path: storageOutPathB,
      resource_list: [
        {
          name: "storage-data (dev, swedencentral)",
          service_name: "Storage Account",
          sku: "Standard_LRS",
          region: "swedencentral",
          quantity: 1,
          usage: [
            { dimension: "capacity_gb", amount: 15, unit: "GB", scope: "aggregate" },
            { dimension: "read_operations", amount: 100000, unit: "operations", scope: "aggregate" },
            { dimension: "write_operations", amount: 10000, unit: "operations", scope: "aggregate" },
            { dimension: "egress_gb", amount: 5, unit: "GB", scope: "aggregate" },
          ],
        },
      ],
    }),
    "utf8",
  );
  fs.writeFileSync(
    bwQueryPathB,
    JSON.stringify({
      serviceName: "Bandwidth",
      armRegionName: "swedencentral",
      currencyCode: "USD",
      priceType: "Consumption",
    }),
    "utf8",
  );
  const mcpReserveBw = await server.request("tools/call", {
    name: "apex_cost",
    arguments: {
      workspace: wsB,
      action: "reserve_query",
      requestPath: "agent-output/other-app/_meta/pricing/req-storage-b.json",
      queryPath: "agent-output/other-app/_meta/pricing/query-bw-b.json",
      outputPath: "agent-output/other-app/_meta/pricing/out-storage-b.json",
      callId: "wsb-bw-call-1",
    },
    _meta: MODERN_META,
  });
  assert.notEqual(mcpReserveBw.isError, true, JSON.stringify(mcpReserveBw));
  assert.equal(mcpReserveBw.structuredContent.attempt.state, "planned");

  // Containment: nested mcp_failure.attempts[].evidence_path escaping wsB must be rejected
  const escapeFallbackReq = path.join(pricingDirB, "escape-fallback.json");
  fs.writeFileSync(
    escapeFallbackReq,
    JSON.stringify({
      query: { serviceName: "Key Vault", armRegionName: "swedencentral", priceType: "Consumption", currencyCode: "USD" },
      remaining_requests: 5,
      mcp_failure: {
        kind: "empty_result",
        recorded_at: new Date().toISOString(),
        attempts: [{ evidence_path: path.join(wsA, "agent-output", "finops-app", "01-requirements.md") }],
      },
    }),
    "utf8",
  );
  const escapeFallbackRes = await server.request("tools/call", {
    name: "apex_cost",
    arguments: {
      workspace: wsB,
      action: "fetch_fallback",
      requestPath: "agent-output/other-app/_meta/pricing/escape-fallback.json",
      outputPath: "agent-output/other-app/_meta/pricing/escape-out.json",
    },
    _meta: MODERN_META,
  });
  assert.equal(escapeFallbackRes.isError, true);

  // Regression (v1.1.0): bundled pretool-guard.mjs enforces APEX-scoped, project-aware advisory guardrail
  const guardScript = path.join(BUILT_CORE, "server", "scripts", "pretool-guard.mjs");
  const runGuard = (payload) => {
    const res = spawnSync(process.execPath, [guardScript], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      shell: false,
      windowsHide: true,
    });
    assert.equal(res.status, 0, `pretool-guard exited nonzero: ${res.stderr}`);
    return res.stdout.trim() ? JSON.parse(res.stdout.trim()) : null;
  };
  // 1. Non-APEX repo: always allow mutating cloud commands
  const nonApexDir = path.join(tmpBase, "non-apex-repo");
  fs.mkdirSync(nonApexDir, { recursive: true });
  assert.equal(
    runGuard({ toolName: "powershell", toolArgs: { command: "az deployment sub create --location swedencentral" }, cwd: nonApexDir }),
    null,
  );
  // 2. Read-only & what-if in APEX repo: always allow
  assert.equal(
    runGuard({ toolName: "powershell", toolArgs: { command: "az account show" }, cwd: wsA }),
    null,
  );
  assert.equal(
    runGuard({ toolName: "bash", toolArgs: { command: "az deployment group what-if -g rg-dev -f main.bicep" }, cwd: wsA }),
    null,
  );
  // 3. Mutating command in APEX repo (Step 6 not active) — both camelCase and snake_case + chained commands denied
  const denyCamel = runGuard({
    hook_event_name: "PreToolUse",
    tool_name: "RunCommand",
    tool_input: { command: "az deployment sub create --location swedencentral" },
    tool_profile: {
      name: "shell",
      input: { command: "az deployment sub create --location swedencentral" },
    },
    cwd: wsA,
  });
  assert.equal(denyCamel?.decision, "deny");
  assert.ok(denyCamel?.reason?.includes("finops-app"));
  assert.deepEqual(Object.keys(denyCamel).sort(), ["decision", "reason"]);
  const denySnakeChained = runGuard({
    hook_event_name: "PreToolUse",
    tool_name: "RunCommand",
    tool_input: { command: "echo hi && az group delete -n rg-dev --yes" },
    tool_profile: {
      name: "shell",
      input: { command: "echo hi && az group delete -n rg-dev --yes" },
    },
    cwd: path.join(wsA, "agent-output", "finops-app"),
  });
  assert.equal(denySnakeChained?.decision, "deny");
  // Copilot App / SDK toolCalls[] shape + Windows \\?\ extended cwd prefix
  const denyToolCalls = runGuard({
    cwd: process.platform === "win32" ? `\\\\?\\${wsA}` : wsA,
    toolCalls: [
      {
        id: "call_1",
        name: "powershell",
        args: { command: "az group delete --name rg-nonexistent --yes" },
        tool_profile: {
          name: "shell",
          input: { command: "az group delete --name rg-nonexistent --yes" },
        },
      },
    ],
  });
  assert.equal(denyToolCalls?.permissionDecision, "deny");
  assert.equal(denyToolCalls?.hookSpecificOutput?.permissionDecision, "deny");
  // 4. Multi-project isolation (v2 + v1 state layouts): Project A Step 6 active must NOT authorize Project B or ambiguous target
  const multiWs = path.join(tmpBase, "multi-proj");
  const projA = path.join(multiWs, "agent-output", "proj-a", "_meta");
  const projB = path.join(multiWs, "agent-output", "proj-b");
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  fs.writeFileSync(path.join(projA, "00-session-state.json"), JSON.stringify({ steps: { "6": { status: "in_progress" } } }), "utf8");
  fs.writeFileSync(path.join(projB, "00-session-state.json"), JSON.stringify({ steps: { "6": { status: "pending" } } }), "utf8");
  assert.equal(
    runGuard({ toolName: "powershell", toolArgs: { command: "az deployment group create -f infra/bicep/proj-a/main.bicep" }, cwd: multiWs }),
    null,
  );
  const denyProjB = runGuard({
    toolName: "powershell",
    toolArgs: { command: "az deployment group create -f infra/bicep/proj-b/main.bicep" },
    cwd: multiWs,
  });
  assert.equal(denyProjB?.permissionDecision, "deny");
  const denyAmbiguous = runGuard({
    toolName: "powershell",
    toolArgs: { command: "terraform apply -auto-approve" },
    cwd: multiWs,
  });
  assert.equal(denyAmbiguous?.permissionDecision, "deny");
  assert.ok(denyAmbiguous?.permissionDecisionReason?.includes("ambiguous"));
});

test("built release candidate is collision-free with microsoft/azure-skills and delegates reviews to rubber-duck", () => {
  const mcp = JSON.parse(fs.readFileSync(path.join(BUILT_CORE, "mcp.json"), "utf8"));
  const serverNames = Object.keys(mcp.mcpServers).sort();
  assert.deepEqual(serverNames, ["apex-mcp"]);
  assert.equal("apex-azure-mcp" in mcp.mcpServers, false);
  assert.equal("azure" in mcp.mcpServers, false);
  assert.equal("azure-mcp" in mcp.mcpServers, false);

  assert.equal(
    fs.existsSync(path.join(BUILT_CORE, "com.github.copilot", "agents", "challenger-review-subagent.agent.md")),
    false,
  );
  const architect = fs.readFileSync(
    path.join(BUILT_CORE, "com.github.copilot", "agents", "architect.agent.md"),
    "utf8",
  );
  assert.ok(architect.includes("rubber-duck"), "architect should delegate reviews to rubber-duck");
  assert.equal(architect.includes("challenger-review-subagent"), false);

  // Single user-invocable entry point: `apex.agent.md` (name: APEX), all other 12 agents hidden, 09-diagnose retired
  const agentsDir = path.join(BUILT_CORE, "com.github.copilot", "agents");
  const agents = fs.readdirSync(agentsDir).filter((f) => f.endsWith(".agent.md")).sort();
  assert.equal(agents.length, 13);
  assert.equal(agents.includes("apex.agent.md"), true);
  assert.equal(agents.includes("01-orchestrator.agent.md"), false);
  assert.equal(agents.includes("09-diagnose.agent.md"), false);
  for (const f of agents) {
    const text = fs.readFileSync(path.join(agentsDir, f), "utf8");
    if (f === "apex.agent.md") {
      assert.match(text, /^name:\s*APEX\s*$/m);
      assert.match(text, /^user-invocable:\s*true\s*$/m);
    } else {
      assert.match(text, /^user-invocable:\s*false\s*$/m, `${f} must be hidden (user-invocable: false)`);
    }
  }
});
