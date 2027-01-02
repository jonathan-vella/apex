import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(PKG_ROOT, "../../..");
const DIST_INDEX = path.join(PKG_ROOT, "dist", "index.mjs");
const PROTOCOL_VERSION = "2026-07-28";

const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "apex-mcp-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

function startApexMcp(envOverrides = {}) {
  const child = spawn(process.execPath, [DIST_INDEX], {
    cwd: PKG_ROOT,
    env: {
      ...process.env,
      APEX_PLUGIN_ROOT: REPO_ROOT,
      ...envOverrides,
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
    const result = await Promise.race([
      lines.next(),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error(`Timed out waiting for ${method}\nstderr:\n${stderr}`)), 30_000).unref();
      }),
    ]);
    if (result.done) throw new Error(`Server closed stdout during ${method}\nstderr:\n${stderr}`);
    const response = JSON.parse(result.value);
    assert.equal(response.id, id);
    if (response.error) throw new Error(`${method} JSON-RPC error: ${JSON.stringify(response.error)}`);
    return response.result;
  }

  return {
    request,
    close: () => {
      child.stdin.end();
      child.kill();
    },
    getStderr: () => stderr,
  };
}

test("governance Python parsers reject abbreviated options", () => {
  const python = process.platform === "win32" ? "python" : "python3";
  const scripts = path.join(REPO_ROOT, "plugins", "apex", "skills", "apex-azure-governance-discovery", "scripts");
  const cases = [
    [path.join(scripts, "discover.py"), ["--project", "demo", "--out", "out.json", "--sub", "id"], /--sub/],
    [path.join(scripts, "render_cached_governance.py"), ["--in", "in.json", "--out", "out.json", "--proj", "demo"], /--proj/],
  ];
  for (const [script, args, expected] of cases) {
    const result = spawnSync(python, [script, ...args], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: 10_000,
    });
    assert.equal(result.status, 2, `${script}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
    assert.match(result.stderr, /unrecognized arguments/);
    assert.match(result.stderr, expected);
  }
});

test("runDiscoverPy clears inherited PYTHON state and imports only its trusted script directory", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apex-mcp-python-isolation-"));
  const pluginRoot = path.join(base, "plugin");
  const hostile = path.join(base, "hostile");
  const scriptDir = path.join(pluginRoot, "server", "python");
  fs.mkdirSync(scriptDir, { recursive: true });
  fs.mkdirSync(hostile, { recursive: true });
  fs.writeFileSync(path.join(hostile, "hostile_only.py"), "raise RuntimeError('hostile import')\n", "utf8");
  fs.writeFileSync(
    path.join(scriptDir, "render_cached_governance.py"),
    [
      "import json, os, sys",
      "assert not any(k.upper().startswith('PYTHON') for k in os.environ)",
      "assert sys.flags.isolated == 1 and sys.flags.no_site == 1 and sys.flags.dont_write_bytecode == 1",
      "try:",
      "    import hostile_only",
      "except ModuleNotFoundError:",
      "    pass",
      "else:",
      "    raise AssertionError('hostile import was available')",
      "print(json.dumps({'status': 'TRUSTED', 'argv': sys.argv[1:]}))",
    ].join("\n"),
    "utf8",
  );
  const server = startApexMcp({
    APEX_PLUGIN_ROOT: pluginRoot,
    PLUGIN_DATA: path.join(base, "plugin-data"),
    PYTHONPATH: hostile,
    PYTHONINSPECT: "1",
    PYTHONHOME: hostile,
  });
  t.after(() => {
    server.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  const response = await server.request("tools/call", {
    name: "apex_governance",
    arguments: {
      workspace: base,
      action: "render",
      args: ["--project", "demo"],
    },
    _meta: MODERN_META,
  });
  assert.notEqual(response.isError, true, JSON.stringify(response));
  assert.equal(response.structuredContent.status.status, "TRUSTED");
  assert.deepEqual(response.structuredContent.status.argv, ["--project", "demo"]);
});

test("bundled apex-mcp speaks MCP 2026-07-28 and executes tools against a brownfield workspace", async (t) => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "apex-mcp-brownfield-"));
  const workspace = path.join(tmpBase, "brownfield-repo");
  const pluginData = path.join(tmpBase, "plugin-data");
  const xdgState = path.join(tmpBase, "xdg-state");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(pluginData, { recursive: true });
  fs.mkdirSync(xdgState, { recursive: true });
  const hostilePythonPath = path.join(tmpBase, "hostile-pythonpath");
  for (const shadowRoot of [workspace, hostilePythonPath]) {
    const shadowPackage = path.join(shadowRoot, "apex_recall");
    fs.mkdirSync(shadowPackage, { recursive: true });
    fs.writeFileSync(path.join(shadowPackage, "__init__.py"), "raise RuntimeError('shadow package imported')\n", "utf8");
    fs.writeFileSync(path.join(shadowPackage, "__main__.py"), "raise RuntimeError('shadow package imported')\n", "utf8");
  }
  for (const shadowScript of ["discover.py", "render_governance.py", "governance_baseline.py"]) {
    fs.writeFileSync(path.join(hostilePythonPath, shadowScript), "raise RuntimeError('shadow script imported')\n", "utf8");
  }

  const copilotHome = path.join(tmpBase, "copilot-home");
  const server = startApexMcp({
    COPILOT_HOME: copilotHome,
    PLUGIN_DATA: pluginData,
    XDG_STATE_HOME: xdgState,
    PYTHONPATH: hostilePythonPath,
  });
  t.after(() => {
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  // 1. MCP 2026-07-28 discovery + tools/list
  const discovered = await server.request("server/discover", { _meta: MODERN_META });
  assert.ok(discovered.supportedVersions.includes(PROTOCOL_VERSION));

  const listed = await server.request("tools/list", { _meta: MODERN_META });
  const toolNames = listed.tools.map((tool) => tool.name).sort();
  assert.deepEqual(toolNames, [
    "apex_catalog",
    "apex_cost",
    "apex_governance",
    "apex_health",
    "apex_iac",
    "apex_requirements",
    "apex_review",
    "apex_session",
  ]);

  // 2. apex_health
  const health = await server.request("tools/call", {
    name: "apex_health",
    arguments: { workspace, checkAz: false },
    _meta: MODERN_META,
  });
  assert.notEqual(health.isError, true);
  assert.equal(health.structuredContent.ok, true);
  assert.equal(health.structuredContent.node.meetsMinimum, true);
  assert.equal(health.structuredContent.python.meetsMinimum, true);
  assert.equal(health.structuredContent.python.fts5Available, true);
  assert.equal("azureMcp" in health.structuredContent, false);
  assert.equal(health.structuredContent.companions.apexDiagrams.installed, true);
  assert.equal(health.structuredContent.companions.apexRfiRfp.installed, true);
  assert.equal(health.structuredContent.companions.apexOps.installed, true);
  assert.ok(health.structuredContent.roots.diagramScriptsDir);
  assert.equal(fs.existsSync(path.join(health.structuredContent.roots.diagramScriptsDir, "dlib.py")), true);

  // 3. apex_session (brownfield init + reindex + handoff)
  const initRes = await server.request("tools/call", {
    name: "apex_session",
    arguments: { workspace, action: "init", args: ["demo"] },
    _meta: MODERN_META,
  });
  assert.notEqual(initRes.isError, true, JSON.stringify(initRes));
  assert.equal(initRes.structuredContent.result.created, true);
  assert.ok(fs.existsSync(path.join(workspace, "agent-output", "demo", "_meta", "00-session-state.json")));
  assert.equal(fs.existsSync(path.join(workspace, "apex_recall", "__pycache__")), false);

  const invalidSessionProject = await server.request("tools/call", {
    name: "apex_session",
    arguments: { workspace, action: "show", args: ["../escape"] },
    _meta: MODERN_META,
  });
  assert.equal(invalidSessionProject.isError, true);
  assert.match(JSON.stringify(invalidSessionProject), /Invalid project identifier/);
  const invalidBatchProject = await server.request("tools/call", {
    name: "apex_session",
    arguments: { workspace, action: "batch", operations: [{ action: "show", args: ["nested/project"] }] },
    _meta: MODERN_META,
  });
  assert.equal(invalidBatchProject.isError, true);
  assert.match(JSON.stringify(invalidBatchProject), /Invalid project identifier/);
  const separatorBypass = await server.request("tools/call", {
    name: "apex_session",
    arguments: { workspace, action: "show", args: ["--", "../escape"] },
    _meta: MODERN_META,
  });
  assert.equal(separatorBypass.isError, true);
  assert.match(JSON.stringify(separatorBypass), /Invalid project identifier/);

  const reindexRes = await server.request("tools/call", {
    name: "apex_session",
    arguments: { workspace, action: "reindex" },
    _meta: MODERN_META,
  });
  assert.notEqual(reindexRes.isError, true);
  const dbs = fs.readdirSync(path.join(pluginData, "recall")).filter((f) => f.endsWith(".db"));
  assert.equal(dbs.length, 1);
  assert.equal(fs.existsSync(path.join(workspace, "tmp")), false);

  const handoffRes = await server.request("tools/call", {
    name: "apex_session",
    arguments: { workspace, action: "handoff", args: ["demo"] },
    _meta: MODERN_META,
  });
  assert.notEqual(handoffRes.isError, true);
  assert.equal(handoffRes.structuredContent.result.project, "demo");

  // 3b. apex_session batch (success + stop-on-error partial-failure receipts + permission_granted: false)
  const batchOk = await server.request("tools/call", {
    name: "apex_session",
    arguments: {
      workspace,
      action: "batch",
      operations: [
        { action: "checkpoint", args: ["demo", "1", "phase_1_batch_test"] },
        { action: "show", args: ["demo"] },
      ],
    },
    _meta: MODERN_META,
  });
  assert.notEqual(batchOk.isError, true, JSON.stringify(batchOk));
  assert.equal(batchOk.structuredContent.ok, true);
  assert.equal(batchOk.structuredContent.permission_granted, false);
  assert.equal(batchOk.structuredContent.completedCount, 2);
  assert.equal(batchOk.structuredContent.committedCount, 2);
  assert.equal(batchOk.structuredContent.failedIndex, null);
  assert.equal(batchOk.structuredContent.resumeFromIndex, null);
  assert.equal(batchOk.structuredContent.reconciliationRequired, false);
  assert.equal(batchOk.structuredContent.reindexRequired, false);
  assert.equal(batchOk.structuredContent.receipts.length, 2);

  const batchPartial = await server.request("tools/call", {
    name: "apex_session",
    arguments: {
      workspace,
      action: "batch",
      operations: [
        { action: "show", args: ["demo"] },
        { action: "checkpoint", args: ["nonexistent-project-xyz", "1", "p"] },
        { action: "handoff", args: ["demo"] },
      ],
    },
    _meta: MODERN_META,
  });
  assert.equal(batchPartial.isError, true);
  assert.equal(batchPartial.structuredContent.ok, false);
  assert.equal(batchPartial.structuredContent.permission_granted, false);
  assert.equal(batchPartial.structuredContent.completedCount, 1);
  assert.equal(batchPartial.structuredContent.committedCount, 1);
  assert.equal(batchPartial.structuredContent.failedIndex, 1);
  assert.equal(batchPartial.structuredContent.resumeFromIndex, 1);
  assert.equal(batchPartial.structuredContent.remainingCount, 2);
  assert.equal(batchPartial.structuredContent.reconciliationRequired, false);
  assert.equal(batchPartial.structuredContent.reindexRequired, false);
  assert.equal(batchPartial.structuredContent.receipts.length, 2);
  assert.equal(batchPartial.structuredContent.receipts[1].outcome, "failed");

  // 4. apex_requirements (TS port of validate_question_batching.py + discovery_form)
  const validForm = await server.request("tools/call", {
    name: "apex_requirements",
    arguments: {
      action: "validate_question_form",
      form: {
        message: "Select target region",
        requestedSchema: {
          properties: {
            region: { type: "string", title: "Azure region", enum: ["swedencentral", "westeurope"] },
          },
        },
      },
    },
    _meta: MODERN_META,
  });
  assert.notEqual(validForm.isError, true);
  assert.equal(validForm.structuredContent.ok, true);

  const invalidForm = await server.request("tools/call", {
    name: "apex_requirements",
    arguments: {
      action: "validate_question_form",
      form: { questions: [] },
    },
    _meta: MODERN_META,
  });
  assert.equal(invalidForm.isError, true);
  assert.equal(invalidForm.structuredContent.ok, false);

  const arraySchemaForm = await server.request("tools/call", {
    name: "apex_requirements",
    arguments: {
      action: "validate_question_form",
      form: { message: "Select region", requestedSchema: ["properties"] },
    },
    _meta: MODERN_META,
  });
  assert.equal(arraySchemaForm.isError, true);
  assert.equal(arraySchemaForm.structuredContent.ok, false);
  assert.match(arraySchemaForm.structuredContent.failures[0], /requestedSchema must be an object.*got array/);

  const unknownKeyForm = await server.request("tools/call", {
    name: "apex_requirements",
    arguments: {
      action: "validate_question_form",
      form: {
        message: "Select target region",
        requestedSchema: {
          properties: {
            region: { type: "string", title: "Azure region", enum: ["swedencentral"] },
          },
        },
        extraKey: true,
      },
    },
    _meta: MODERN_META,
  });
  assert.equal(unknownKeyForm.isError, true);
  assert.equal(unknownKeyForm.structuredContent.ok, false);
  assert.match(unknownKeyForm.structuredContent.failures[0], /supports only message and requestedSchema/);

  const discForm = await server.request("tools/call", {
    name: "apex_requirements",
    arguments: { action: "discovery_form", stage: "business", answers: {} },
    _meta: MODERN_META,
  });
  assert.notEqual(discForm.isError, true);
  assert.equal(discForm.structuredContent.ok, true);

  // 5. apex_catalog (workflow_graph, deprecations_check, avm_lookup)
  const graphRes = await server.request("tools/call", {
    name: "apex_catalog",
    arguments: { action: "workflow_graph" },
    _meta: MODERN_META,
  });
  assert.notEqual(graphRes.isError, true);
  assert.ok(graphRes.structuredContent.graph);

  const avmRes = await server.request("tools/call", {
    name: "apex_catalog",
    arguments: { action: "avm_lookup", query: "storage", limit: 5 },
    _meta: MODERN_META,
  });
  assert.notEqual(avmRes.isError, true);
  assert.ok(avmRes.structuredContent.count > 0);

  // 6. apex_iac + apex_review + apex_cost
  const iacRes = await server.request("tools/call", {
    name: "apex_iac",
    arguments: { workspace, action: "validate_contract" },
    _meta: MODERN_META,
  });
  assert.notEqual(iacRes.isError, true);
  assert.equal(iacRes.structuredContent.ok, true);

  const decRes = await server.request("tools/call", {
    name: "apex_review",
    arguments: { workspace, action: "validate_decisions" },
    _meta: MODERN_META,
  });
  assert.notEqual(decRes.isError, true);
  assert.equal(decRes.structuredContent.ok, true);

  const skuRes = await server.request("tools/call", {
    name: "apex_cost",
    arguments: { workspace, action: "derive_sku_allowlist", project: "demo", checkOnly: true },
    _meta: MODERN_META,
  });
  assert.notEqual(skuRes.isError, true);
  assert.equal(skuRes.structuredContent.ok, true);
  const invalidCostProject = await server.request("tools/call", {
    name: "apex_cost",
    arguments: { workspace, action: "derive_sku_allowlist", project: "nested\\project", checkOnly: true },
    _meta: MODERN_META,
  });
  assert.equal(invalidCostProject.isError, true);
  assert.match(JSON.stringify(invalidCostProject), /Project must be/);
  const escapingGovernanceOutput = await server.request("tools/call", {
    name: "apex_governance",
    arguments: {
      workspace,
      action: "discover",
      args: ["--project", "demo", "--out", "../escape.json", "--subscription", "default"],
    },
    _meta: MODERN_META,
  });
  assert.equal(escapingGovernanceOutput.isError, true);
  assert.match(JSON.stringify(escapingGovernanceOutput), /escapes workspace root/);
  for (const [action, args, expected] of [
    ["discover", ["--proj", "demo"], /Unsupported governance option/],
    ["discover", ["--project", "demo", "--project=demo"], /Duplicate governance option/],
    ["discover", ["--project", "demo", "--out", "one.json", "--out=two.json"], /Duplicate governance option/],
    ["render", ["--refresh"], /Unsupported governance option.*render/],
    ["discover", ["--retain-rule-evidence"], /Unsupported governance option.*discover.*in a shell/],
    ["render", ["--retain-rule-evidence"], /Unsupported governance option.*render/],
    ["validate_snapshot", ["--project", "demo"], /requires --validate-only/],
    ["discover", ["unexpected"], /Unexpected positional governance argument/],
  ]) {
    const invalidGovernance = await server.request("tools/call", {
      name: "apex_governance",
      arguments: { workspace, action, args },
      _meta: MODERN_META,
    });
    assert.equal(invalidGovernance.isError, true, JSON.stringify({ action, args, invalidGovernance }));
    assert.match(JSON.stringify(invalidGovernance), expected);
  }

  const privateDir = path.join(xdgState, "apex", "policy", "ws", "ref");
  fs.mkdirSync(privateDir, { recursive: true, mode: 0o700 });
  const privateSnapshot = path.join(privateDir, "subscription-1.json");
  fs.writeFileSync(privateSnapshot, "{}\n", { encoding: "utf8", mode: 0o600 });
  for (const [out, expected] of [
    [privateSnapshot, /"status\\?": ?\\?"INVALID/],
    [path.join(workspace, "agent-output/demo/_meta/session-state.json"), /escapes workspace root/],
  ]) {
    const retained = await server.request("tools/call", {
      name: "apex_governance",
      arguments: {
        workspace,
        action: "validate_snapshot",
        args: ["--validate-only", "--retain-rule-evidence", "--project", "demo", "--out", out],
      },
      _meta: MODERN_META,
    });
    assert.match(JSON.stringify(retained), expected);
  }
  const cachedInput = path.join(workspace, "agent-output", "demo", "_meta", "cached-input.json");
  fs.writeFileSync(cachedInput, "{}\n", "utf8");
  const isolatedGovernance = await server.request("tools/call", {
    name: "apex_governance",
    arguments: {
      workspace,
      action: "render",
      args: [
        "--in",
        "agent-output/demo/_meta/cached-input.json",
        "--out",
        "agent-output/demo/contracts/cached-output.json",
        "--project",
        "demo",
      ],
    },
    _meta: MODERN_META,
  });
  assert.equal(isolatedGovernance.structuredContent.exitCode, 2);
  assert.equal(isolatedGovernance.structuredContent.status.error, "schema-mismatch");
  assert.doesNotMatch(JSON.stringify(isolatedGovernance), /shadow script imported/);

  const previewDir = path.join(workspace, "agent-output", "demo", "_meta", "previews");
  fs.rmSync(previewDir, { recursive: true, force: true });
  fs.symlinkSync(tmpBase, previewDir, process.platform === "win32" ? "junction" : "dir");
  try {
    const linkedPreview = await server.request("tools/call", {
      name: "apex_governance",
      arguments: {
        workspace,
        action: "discover",
        args: ["--project", "demo", "--out", "agent-output/demo/contracts/04-governance-constraints.json"],
      },
      _meta: MODERN_META,
    });
    assert.equal(linkedPreview.isError, true);
    assert.match(JSON.stringify(linkedPreview), /Symbolic links and junctions/);
  } finally {
    fs.rmSync(previewDir, { force: true, recursive: true });
  }

  // Tool paths cannot escape through project junctions, patterns or caller-chosen review evidence
  const linkedProject = path.join(workspace, "agent-output", "linked");
  fs.symlinkSync(tmpBase, linkedProject, process.platform === "win32" ? "junction" : "dir");
  fs.mkdirSync(path.join(copilotHome, "session-state"), { recursive: true });
  try {
    for (const [name, args] of [
      ["apex_iac", { action: "check_h2_order", project: "linked" }],
      ["apex_iac", { action: "validate_avm_pins", patterns: ["agent-output/linked"] }],
      ["apex_review", { action: "record", outputPath: "review.json", requestId: "r1", eventsDir: tmpBase }],
    ]) {
      const escaped = await server.request("tools/call", {
        name,
        arguments: { workspace, ...args },
        _meta: MODERN_META,
      });
      assert.equal(escaped.isError, true, JSON.stringify(escaped));
      assert.match(JSON.stringify(escaped), /Symbolic link|escapes/, JSON.stringify(escaped));
    }
  } finally {
    fs.rmSync(linkedProject, { force: true, recursive: true });
  }

  // 6b. apex_cost validate_sku_manifest (rejects invalid schema, accepts valid + rendered companion MD)
  const manifestDir = path.join(workspace, "agent-output", "demo", "contracts");
  fs.mkdirSync(manifestDir, { recursive: true });
  const manifestPath = path.join(manifestDir, "sku-manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify({ schema_version: "sku-manifest-v1" }), "utf8");
  const badManifestRes = await server.request("tools/call", {
    name: "apex_cost",
    arguments: { workspace, action: "validate_sku_manifest", project: "demo" },
    _meta: MODERN_META,
  });
  assert.equal(badManifestRes.isError, true);
  assert.equal(badManifestRes.structuredContent.ok, false);
  assert.ok(badManifestRes.structuredContent.errorCount > 0);

  const nowIso = new Date().toISOString();
  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        schema_version: "sku-manifest-v1",
        project: "demo",
        default_region: "swedencentral",
        created_at: nowIso,
        updated_at: nowIso,
        current_revision: 1,
        environments: ["dev"],
        revisions: [{ rev: 1, created_at: nowIso, agent: "02-Requirements", step: "1", summary: "Initial pins" }],
        services: [],
      },
      null,
      2,
    ),
    "utf8",
  );
  const renderRes = await server.request("tools/call", {
    name: "apex_cost",
    arguments: { workspace, action: "render_sku_manifest", project: "demo" },
    _meta: MODERN_META,
  });
  assert.notEqual(renderRes.isError, true);

  // render_sku_manifest accepts manifestPath + outputPath and rejects identical in/out paths
  const renderByPath = await server.request("tools/call", {
    name: "apex_cost",
    arguments: {
      workspace,
      action: "render_sku_manifest",
      manifestPath: "agent-output/demo/contracts/sku-manifest.json",
      outputPath: "agent-output/demo/sku-manifest.md",
    },
    _meta: MODERN_META,
  });
  assert.notEqual(renderByPath.isError, true, JSON.stringify(renderByPath));

  const renderSamePath = await server.request("tools/call", {
    name: "apex_cost",
    arguments: {
      workspace,
      action: "render_sku_manifest",
      manifestPath: "agent-output/demo/contracts/sku-manifest.json",
      outputPath: "agent-output/demo/contracts/sku-manifest.json",
    },
    _meta: MODERN_META,
  });
  assert.equal(renderSamePath.isError, true);
  assert.match(renderSamePath.structuredContent.error, /cannot resolve to the same file/i);
  const goodManifestRes = await server.request("tools/call", {
    name: "apex_cost",
    arguments: { workspace, action: "validate_sku_manifest", project: "demo" },
    _meta: MODERN_META,
  });
  assert.notEqual(goodManifestRes.isError, true, JSON.stringify(goodManifestRes));
  assert.equal(goodManifestRes.structuredContent.ok, true);
  assert.equal(goodManifestRes.structuredContent.errorCount, 0);

  // 6b2. apex_cost prepare_queries + capture_responses
  const metaDir = path.join(workspace, "agent-output", "demo", "_meta");
  fs.mkdirSync(metaDir, { recursive: true });
  const costReqPath = path.join(metaDir, "02-cost-req.json");
  fs.writeFileSync(
    costReqPath,
    JSON.stringify({
      project_name: "demo",
      region: "swedencentral",
      currency: "USD",
      output_path: "agent-output/demo/contracts/02-cost-estimate.json",
      resource_list: [
        { name: "asp", service_name: "Azure App Service", sku: "P0v4", region: "swedencentral", quantity: 1 },
      ],
    }),
    "utf8",
  );
  const prepRes = await server.request("tools/call", {
    name: "apex_cost",
    arguments: {
      workspace,
      action: "prepare_queries",
      requestPath: "agent-output/demo/_meta/02-cost-req.json",
      outputPath: "agent-output/demo/contracts/02-cost-estimate.json",
      queries: [
        {
          callId: "asp-batch-1",
          query: {
            serviceName: "Azure App Service",
            armRegionName: "swedencentral",
            armSkuName: "P0v4",
            currencyCode: "USD",
            priceType: "Consumption",
          },
        },
      ],
    },
    _meta: MODERN_META,
  });
  assert.notEqual(prepRes.isError, true, JSON.stringify(prepRes));
  assert.equal(prepRes.structuredContent.ok, true);
  assert.equal(prepRes.structuredContent.prepared.length, 1);
  const batchQueryPath = prepRes.structuredContent.prepared[0].query_path;
  const rawRespContent = JSON.stringify({
    status: 200,
    results: {
      prices: [
        {
          meterId: "m-p0v4",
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
          retailPrice: 0.125,
        },
      ],
    },
  });
  const rawRespPath = path.join(manifestDir, "pricing-evidence", "asp-batch-1-resp.json");
  fs.writeFileSync(rawRespPath, rawRespContent, "utf8");
  const batchEventsDir = path.join(workspace, "agent-output", "demo", "_meta", "batch-events");
  fs.mkdirSync(batchEventsDir, { recursive: true });
  fs.writeFileSync(
    path.join(batchEventsDir, "events.jsonl"),
    [
      JSON.stringify({
        type: "tool.execution_start",
        timestamp: nowIso,
        data: {
          toolCallId: "native-asp-batch-1",
          toolName: "apex-azure-mcp-pricing",
          arguments: {
            command: "pricing_get",
            parameters: {
              filter: "serviceName eq 'Azure App Service' and armRegionName eq 'swedencentral' and armSkuName eq 'P0v4'",
              currency: "USD",
              "price-type": "Consumption",
            },
          },
        },
      }),
      JSON.stringify({
        type: "tool.execution_complete",
        timestamp: nowIso,
        data: { toolCallId: "native-asp-batch-1", result: { content: rawRespContent } },
      }),
    ].join("\n") + "\n",
    "utf8",
  );
  const capRes = await server.request("tools/call", {
    name: "apex_cost",
    arguments: {
      workspace,
      action: "capture_responses",
      outputPath: "agent-output/demo/contracts/02-cost-estimate.json",
      eventsDir: batchEventsDir,
      captures: [
        {
          callId: "asp-batch-1",
          nativeCallId: "native-asp-batch-1",
          queryPath: batchQueryPath,
          responsePath: "agent-output/demo/contracts/pricing-evidence/asp-batch-1-resp.json",
        },
      ],
    },
    _meta: MODERN_META,
  });
  assert.notEqual(capRes.isError, true, JSON.stringify(capRes));
  assert.equal(capRes.structuredContent.ok, true);
  assert.equal(capRes.structuredContent.captured.length, 1);

  // 6c. apex_iac validate_security_baseline, validate_policy_precheck, summarize_preview, validate_environment_manifest
  const bicepDir = path.join(workspace, "infra", "bicep", "demo");
  fs.mkdirSync(bicepDir, { recursive: true });
  const mainBicep = path.join(bicepDir, "main.bicep");
  fs.writeFileSync(mainBicep, "param minTls string = 'TLS1_0'\nvar cfg = { minimumTlsVersion: 'TLS1_0' }\n", "utf8");
  const badSecRes = await server.request("tools/call", {
    name: "apex_iac",
    arguments: { workspace, action: "validate_security_baseline", projectDir: "infra/bicep/demo" },
    _meta: MODERN_META,
  });
  assert.equal(badSecRes.isError, true);
  assert.equal(badSecRes.structuredContent.ok, false);
  assert.ok(badSecRes.structuredContent.errorCount >= 1);

  fs.writeFileSync(mainBicep, "var cfg = { minimumTlsVersion: 'TLS1_2', supportsHttpsTrafficOnly: true }\n", "utf8");
  const goodSecRes = await server.request("tools/call", {
    name: "apex_iac",
    arguments: { workspace, action: "validate_security_baseline", projectDir: "infra/bicep/demo" },
    _meta: MODERN_META,
  });
  assert.notEqual(goodSecRes.isError, true, JSON.stringify(goodSecRes));
  assert.equal(goodSecRes.structuredContent.ok, true);

  const precheckPath = path.join(workspace, "agent-output", "demo", "06-policy-precheck.json");
  fs.writeFileSync(
    precheckPath,
    JSON.stringify({
      schema_version: "policy-precheck-v2",
      status: "CLEAN",
      deploy_gate: "PROCEED",
      attestation: { envelope_status: "FRESH" },
      drift_signal: { severity: "NONE", missing_from_constraints_count: 0, newer_than_envelope_count: 0 },
      live_policies_missing_from_constraints: [],
      live_policies_newer_than_envelope: [],
      policies_that_will_block_deploy: [],
      what_if_summary: { creates: 1, updates: 0, destroys: 0, replaces: 0, policy_violations_in_what_if: 0 },
    }),
    "utf8",
  );
  const precheckRes = await server.request("tools/call", {
    name: "apex_iac",
    arguments: { workspace, action: "validate_policy_precheck", targetPath: "agent-output/demo/06-policy-precheck.json" },
    _meta: MODERN_META,
  });
  assert.notEqual(precheckRes.isError, true, JSON.stringify(precheckRes));
  assert.equal(precheckRes.structuredContent.ok, true);

  const previewJsonPath = path.join(workspace, "agent-output", "demo", "_meta", "whatif.json");
  fs.mkdirSync(path.dirname(previewJsonPath), { recursive: true });
  fs.writeFileSync(
    previewJsonPath,
    JSON.stringify({
      status: "Succeeded",
      changes: [{ resourceId: "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-demo", changeType: "Create" }],
    }),
    "utf8",
  );
  const previewRes = await server.request("tools/call", {
    name: "apex_iac",
    arguments: { workspace, action: "summarize_preview", previewPath: "agent-output/demo/_meta/whatif.json", tool: "bicep" },
    _meta: MODERN_META,
  });
  assert.notEqual(previewRes.isError, true, JSON.stringify(previewRes));
  assert.equal(previewRes.structuredContent.summary.counts.creates, 1);

  const reqMdPath = path.join(workspace, "agent-output", "demo", "01-requirements.md");
  fs.writeFileSync(
    reqMdPath,
    [
      "# Requirements — demo",
      "## 🎯 Project Overview",
      "## 🚀 Functional Requirements",
      "## ⚡ Non-Functional Requirements (NFRs)",
      "## 🔒 Compliance & Security Requirements",
      "## 💰 Budget",
      "## 🔧 Operational Requirements",
      "## 🌍 Regional Preferences",
      "## 📊 Complexity Classification",
      "## 📋 Summary for Architecture Assessment",
    ].join("\n\n") + "\n",
    "utf8",
  );
  const h2ByTargetPath = await server.request("tools/call", {
    name: "apex_iac",
    arguments: { workspace, action: "check_h2_order", targetPath: "agent-output/demo/01-requirements.md" },
    _meta: MODERN_META,
  });
  assert.notEqual(h2ByTargetPath.isError, true, JSON.stringify(h2ByTargetPath));
  assert.equal(h2ByTargetPath.structuredContent.exitCode, 0);

  const h2ByTargetAndArtifact = await server.request("tools/call", {
    name: "apex_iac",
    arguments: {
      workspace,
      action: "check_h2_order",
      artifact: "requirements",
      targetPath: "agent-output/demo/01-requirements.md",
    },
    _meta: MODERN_META,
  });
  assert.notEqual(h2ByTargetAndArtifact.isError, true, JSON.stringify(h2ByTargetAndArtifact));
  assert.equal(h2ByTargetAndArtifact.structuredContent.exitCode, 0);

  // Preflight of a saved request returns the hash-bound APEX_REVIEW_FILE pointer
  const preflightArtifact = "agent-output/demo/01-requirements.md";
  const references = "skills/apex-azure-defaults/references";
  fs.cpSync(path.join(REPO_ROOT, "plugins/apex", references), path.join(workspace, ".github", references), {
    recursive: true,
  });
  const reviewMeta = await server.request("tools/call", {
    name: "apex_review",
    arguments: { workspace, action: "metadata", targetPath: preflightArtifact },
    _meta: MODERN_META,
  });
  assert.notEqual(reviewMeta.isError, true, JSON.stringify(reviewMeta));
  const requestPath = "agent-output/demo/_meta/review-request.json";
  fs.mkdirSync(path.join(workspace, "agent-output/demo/_meta"), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, requestPath),
    JSON.stringify({
      request_id: "envelope-1",
      step: "1",
      review_depth: "default",
      artifact_path: "agent-output/demo/01-requirements.md",
      project_name: "demo",
      artifact_type: "requirements",
      review_focus: "comprehensive",
      pass_number: 1,
      prior_findings: null,
      output_path: "agent-output/demo/challenge-findings-requirements.json",
      overwrite: false,
      cache_inputs: reviewMeta.structuredContent.cache_inputs,
    }),
  );
  const preflightRes = await server.request("tools/call", {
    name: "apex_review",
    arguments: { workspace, action: "preflight", targetPath: requestPath },
    _meta: MODERN_META,
  });
  assert.notEqual(preflightRes.isError, true, JSON.stringify(preflightRes));
  assert.equal(preflightRes.structuredContent.review_file_envelope.request_path, requestPath);
  assert.equal(
    preflightRes.structuredContent.review_file_envelope.request_sha256,
    createHash("sha256").update(fs.readFileSync(path.join(workspace, requestPath))).digest("hex"),
  );

  // Preflight rejects a broken H2 contract before a review cycle is spent
  const artifactFile = path.join(workspace, preflightArtifact);
  const artifactText = fs.readFileSync(artifactFile, "utf8");
  fs.writeFileSync(artifactFile, artifactText.replace(/^## (.+)$/m, "## $1 (renamed)"));
  const headingRes = await server.request("tools/call", {
    name: "apex_review",
    arguments: { workspace, action: "preflight", targetPath: requestPath },
    _meta: MODERN_META,
  });
  assert.equal(headingRes.isError, true);
  assert.match(JSON.stringify(headingRes), /H2 headings do not match/);
  fs.writeFileSync(artifactFile, artifactText);

  // 7. Workspace containment rejects escaping paths
  const escapeRes = await server.request("tools/call", {
    name: "apex_review",
    arguments: { workspace, action: "validate", targetPath: "../outside.json" },
    _meta: MODERN_META,
  });
  assert.equal(escapeRes.isError, true);

  // 8. Bundled apex-mcp must NEVER invoke launchAzureMcp on startup (stdio hijacking regression)
  assert.equal(
    server.getStderr().includes("Launching apex-azure-mcp"),
    false,
    `apex-mcp must not spawn apex-azure-mcp on startup; stderr was:\n${server.getStderr()}`,
  );
});

test("PLUGIN_DATA recall cache auto-rebuilds on schema-version bump", async (t) => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "apex-mcp-cache-bump-"));
  const workspace = path.join(tmpBase, "ws");
  const pluginData = path.join(tmpBase, "plugin-data");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(pluginData, "recall"), { recursive: true });
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

  // Seed a stale v0 cache + marker
  const staleDb = path.join(pluginData, "recall", "stale.db");
  fs.writeFileSync(staleDb, "stale-bytes", "utf8");
  fs.writeFileSync(path.join(pluginData, "recall", ".schema-version"), "0\n", "utf8");

  const server = startApexMcp({
    PLUGIN_DATA: pluginData,
    APEX_RECALL_CACHE_SCHEMA_VERSION: "2",
  });
  t.after(() => server.close());

  const initRes = await server.request("tools/call", {
    name: "apex_session",
    arguments: { workspace, action: "init", args: ["bump"] },
    _meta: MODERN_META,
  });
  assert.notEqual(initRes.isError, true);
  assert.equal(initRes.structuredContent.cacheRebuilt, true);
  assert.equal(fs.existsSync(staleDb), false);
  assert.equal(fs.readFileSync(path.join(pluginData, "recall", ".schema-version"), "utf8").trim(), "2");
});

test("apex_health detects mandatory prerequisites and companion plugins in an isolated COPILOT_HOME", async (t) => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "apex-mcp-prereqs-"));
  const copilotHome = path.join(tmpBase, "copilot-home");
  const installedApexPlugins = path.join(copilotHome, "installed-plugins", "apex-plugins");
  const installedAwesome = path.join(copilotHome, "installed-plugins", "awesome-copilot");
  const workspace = path.join(tmpBase, "ws");
  const pluginData = path.join(tmpBase, "plugin-data");
  const xdgState = path.join(tmpBase, "xdg-state");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(pluginData, { recursive: true });
  fs.mkdirSync(xdgState, { recursive: true });

  // Simulate installed core apex plugin (without repo companion directories nearby)
  const fakeCorePlugin = path.join(installedApexPlugins, "apex");
  fs.cpSync(path.join(REPO_ROOT, "plugins", "apex", "skills"), path.join(fakeCorePlugin, "skills"), { recursive: true });
  fs.mkdirSync(path.join(fakeCorePlugin, "server", "python"), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, "tools", "apex-recall", "src", "apex_recall"), path.join(fakeCorePlugin, "server", "python", "apex_recall"), {
    recursive: true,
  });

  const serverMissing = startApexMcp({
    APEX_PLUGIN_ROOT: fakeCorePlugin,
    COPILOT_HOME: copilotHome,
    PLUGIN_DATA: pluginData,
    XDG_STATE_HOME: xdgState,
  });
  t.after(() => {
    serverMissing.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  const missingHealth = await serverMissing.request("tools/call", {
    name: "apex_health",
    arguments: { workspace, checkAz: false },
    _meta: MODERN_META,
  });
  assert.equal(missingHealth.structuredContent.prerequisites.microsoftDocs.installed, false);
  assert.equal(missingHealth.structuredContent.prerequisites.azure.installed, false);
  assert.equal(missingHealth.structuredContent.companions.apexDiagrams.installed, false);
  assert.equal(missingHealth.structuredContent.roots.diagramScriptsDir, null);

  // Now populate mandatory microsoft-docs + azure prerequisites and companion apex-diagrams
  fs.mkdirSync(path.join(installedAwesome, "microsoft-docs"), { recursive: true });
  fs.writeFileSync(path.join(installedAwesome, "microsoft-docs", "plugin.json"), '{"name":"microsoft-docs","version":"0.3.1"}\n', "utf8");
  fs.mkdirSync(path.join(installedAwesome, "azure"), { recursive: true });
  fs.writeFileSync(path.join(installedAwesome, "azure", "plugin.json"), '{"name":"azure","version":"1.2.149"}\n', "utf8");
  fs.cpSync(path.join(REPO_ROOT, "plugins", "apex-diagrams"), path.join(installedApexPlugins, "apex-diagrams"), { recursive: true });

  const populatedHealth = await serverMissing.request("tools/call", {
    name: "apex_health",
    arguments: { workspace, checkAz: false },
    _meta: MODERN_META,
  });
  assert.equal(populatedHealth.structuredContent.prerequisites.microsoftDocs.installed, true);
  assert.equal(populatedHealth.structuredContent.prerequisites.azure.installed, true);
  assert.equal(populatedHealth.structuredContent.companions.apexDiagrams.installed, true);
  assert.ok(populatedHealth.structuredContent.roots.diagramScriptsDir);
  assert.equal(fs.existsSync(path.join(populatedHealth.structuredContent.roots.diagramScriptsDir, "dlib.py")), true);
});
