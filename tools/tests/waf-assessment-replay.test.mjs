import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BUILT_CORE = path.join(REPO_ROOT, "dist", "plugins", "plugins", "apex");
const BUILT_SCRIPTS = path.join(BUILT_CORE, "server", "scripts");
const BUILT_PYTHON = path.join(BUILT_CORE, "server", "python");
const FIXTURE_DIR = path.join(REPO_ROOT, "tools", "tests", "fixtures", "waf-assessment-replay");
const PROJECT = "waf-replay-sample";
const VALIDATE_AS_OF = "2026-11-11T18:00:00.000Z";
const PYTHON_CMD = process.platform === "win32" ? "python" : "python3";
const PROTOCOL_VERSION = "2026-07-28";

// Keep __pycache__ out of dist/plugins so its digest still matches the build sidecar.
process.env.PYTHONDONTWRITEBYTECODE = "1";

const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "apex-waf-replay", version: "0.1.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

function runCmd(cmd, args, { cwd, env } = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return res;
}

function startBuiltPluginMcp({ pluginData, xdgState }) {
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

test("built plugin replays sanitized legacy WAF assessment-bundle-v3 end-to-end", async (t) => {
  assert.ok(fs.existsSync(BUILT_CORE), `Built plugin missing: ${BUILT_CORE} (run npm run build:plugins first)`);
  assert.ok(fs.existsSync(FIXTURE_DIR), `WAF replay fixture missing: ${FIXTURE_DIR}`);

  const tmpBase = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "apex-waf-replay-")));
  const ws = path.join(tmpBase, "brownfield-ws");
  const projDir = path.join(ws, "agent-output", PROJECT);
  const pluginData = path.join(tmpBase, "plugin-data");
  const xdgState = path.join(tmpBase, "xdg-state");
  fs.mkdirSync(path.dirname(projDir), { recursive: true });
  fs.mkdirSync(pluginData, { recursive: true });
  fs.mkdirSync(xdgState, { recursive: true });
  fs.cpSync(FIXTURE_DIR, projDir, { recursive: true });

  t.after(() => {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  const pluginEnv = {
    PLUGIN_ROOT: BUILT_CORE,
    APEX_PLUGIN_ROOT: BUILT_CORE,
    PLUGIN_DATA: pluginData,
    APEX_PLUGIN_DATA: pluginData,
    XDG_STATE_HOME: xdgState,
  };

  // 1. Deterministic WAF pillar scoring parity (4 scored pillars + 1 not_assessed pillar)
  const recomputedScoresPath = path.join(projDir, "_meta", "waf-scores.recomputed.json");
  const computeRes = runCmd(
    process.execPath,
    [
      path.join(BUILT_SCRIPTS, "assessment-waf-scores.mjs"),
      "compute",
      "--checks",
      path.join(projDir, "_meta", "waf-checks.json"),
      "--out",
      recomputedScoresPath,
    ],
    { cwd: ws, env: pluginEnv },
  );
  assert.equal(computeRes.status, 0, `waf-scores compute failed:\n${computeRes.stderr}\n${computeRes.stdout}`);
  const expectedScores = JSON.parse(fs.readFileSync(path.join(projDir, "_meta", "waf-scores.json"), "utf8"));
  const actualScores = JSON.parse(fs.readFileSync(recomputedScoresPath, "utf8"));
  assert.equal(actualScores.project, expectedScores.project);
  assert.equal(actualScores.as_of, expectedScores.as_of);
  assert.equal(actualScores.pillars.length, 5);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(actualScores.pillars[i].pillar, expectedScores.pillars[i].pillar);
    assert.equal(actualScores.pillars[i].status, expectedScores.pillars[i].status);
    assert.equal(actualScores.pillars[i].score, expectedScores.pillars[i].score);
    assert.equal(actualScores.pillars[i].confidence, expectedScores.pillars[i].confidence);
    assert.equal(actualScores.pillars[i].passed_checks, expectedScores.pillars[i].passed_checks);
    assert.equal(actualScores.pillars[i].risk_checks, expectedScores.pillars[i].risk_checks);
    assert.equal(
      actualScores.pillars[i].intentional_tradeoff_checks,
      expectedScores.pillars[i].intentional_tradeoff_checks,
    );
    assert.equal(actualScores.pillars[i].unknown_checks, expectedScores.pillars[i].unknown_checks);
  }
  const costPillar = actualScores.pillars.find((p) => p.pillar === "Cost Optimization");
  assert.equal(costPillar.status, "not_assessed");
  assert.equal(costPillar.score, null);

  const verifyRes = runCmd(
    process.execPath,
    [
      path.join(BUILT_SCRIPTS, "assessment-waf-scores.mjs"),
      "verify",
      "--checks",
      path.join(projDir, "_meta", "waf-checks.json"),
      "--scores",
      path.join(projDir, "_meta", "waf-scores.json"),
    ],
    { cwd: ws, env: pluginEnv },
  );
  assert.equal(verifyRes.status, 0, `waf-scores verify failed:\n${verifyRes.stderr}\n${verifyRes.stdout}`);
  assert.equal(JSON.parse(verifyRes.stdout).valid, true);

  // 2. Cost Management contract validation against provenance files
  const costRes = runCmd(
    process.execPath,
    [
      path.join(BUILT_SCRIPTS, "assessment-cost.mjs"),
      "validate",
      "--input",
      path.join(projDir, "contracts", "03-cost-management.json"),
      "--as-of",
      VALIDATE_AS_OF,
      "--root",
      projDir,
    ],
    { cwd: ws, env: pluginEnv },
  );
  assert.equal(costRes.status, 0, `assessment-cost validate failed:\n${costRes.stderr}\n${costRes.stdout}`);
  assert.deepEqual(JSON.parse(costRes.stdout), { valid: true, errors: [] });

  // 3. Action Register validate -> render (Markdown + Excel) -> validate-export
  const registerInput = path.join(projDir, "contracts", "assessment-action-register.json");
  for (const op of ["validate", "render", "validate-export"]) {
    const args = [
      path.join(BUILT_SCRIPTS, "assessment-action-register.mjs"),
      op,
      "--input",
      registerInput,
      "--root",
      projDir,
      "--as-of",
      VALIDATE_AS_OF,
      ...(op === "render" ? ["--overwrite"] : []),
    ];
    const regRes = runCmd(process.execPath, args, { cwd: ws, env: pluginEnv });
    assert.equal(regRes.status, 0, `assessment-action-register ${op} failed:\n${regRes.stderr}\n${regRes.stdout}`);
    assert.equal(JSON.parse(regRes.stdout).valid, true);
  }
  const xlsxPath = path.join(projDir, "assets", "04-assessment-action-register.xlsx");
  assert.ok(fs.existsSync(xlsxPath) && fs.statSync(xlsxPath).size > 0, "Expected non-empty Action Register workbook");

  // 4. Microsoft WAF / WARP CSV export (regression guard: bundled CLI guard must not trigger waf-scores CLI)
  const csvPath = path.join(projDir, "assets", "04-microsoft-waf-review-export.csv");
  const csvRes = runCmd(
    process.execPath,
    [path.join(BUILT_SCRIPTS, "export-waf-review-csv.mjs"), "--project-dir", projDir, "--out", csvPath],
    { cwd: ws, env: pluginEnv },
  );
  assert.equal(csvRes.status, 0, `export-waf-review-csv failed:\n${csvRes.stderr}\n${csvRes.stdout}`);
  assert.equal(csvRes.stderr.includes("WAF scores error"), false, `Unexpected bundled CLI collision: ${csvRes.stderr}`);
  assert.equal(JSON.parse(csvRes.stdout).valid, true);
  const csvText = fs.readFileSync(csvPath, "utf8");
  const parseCsvRows = (text) => {
    const rows = [];
    let row = [];
    let field = "";
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i += 1;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(field);
        field = "";
      } else if (ch === "\r" || ch === "\n") {
        if (ch === "\r" && text[i + 1] === "\n") i += 1;
        row.push(field);
        if (row.some((cell) => cell !== "")) rows.push(row);
        row = [];
        field = "";
      } else {
        field += ch;
      }
    }
    if (field !== "" || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    return rows;
  };
  const csvRows = parseCsvRows(csvText);
  const headerIdx = csvRows.findIndex(
    (r) => r[0] === "Category" && r[1] === "Question" && r[2] === "Answers" && r[3] === "Selected Answer",
  );
  assert.ok(headerIdx >= 0, "Expected WARP CSV header row with Category,Question,Answers,Selected Answer");
  const selectedAnswerIdx = csvRows[headerIdx].indexOf("Selected Answer");
  const dataRows = csvRows.slice(headerIdx + 1);
  assert.ok(dataRows.length > 0, "Expected WARP CSV data rows");
  for (const row of dataRows) {
    assert.notEqual(
      (row[selectedAnswerIdx] ?? "").trim(),
      "None of the above.",
      `WARP CSV export must not fabricate 'None of the above.' in Selected Answer (row: ${JSON.stringify(row.slice(0, 4))})`,
    );
  }

  // 5. Visual charts renderer (WAF posture + cost trends + cost drivers)
  const chartRes = runCmd(
    PYTHON_CMD,
    [path.join(BUILT_PYTHON, "render-assessment-charts.py"), "--project-dir", projDir],
    { cwd: ws, env: pluginEnv },
  );
  assert.equal(chartRes.status, 0, `render-assessment-charts failed:\n${chartRes.stderr}\n${chartRes.stdout}`);
  const chartPayload = JSON.parse(chartRes.stdout);
  assert.equal(chartPayload.valid, true);
  for (const rel of [
    "assets/02-waf-posture.png",
    "assets/02-waf-posture.svg",
    "assets/03-cost-trends.png",
    "assets/03-cost-trends.svg",
    "assets/03-cost-drivers.png",
    "assets/03-cost-drivers.svg",
  ]) {
    const target = path.join(projDir, rel);
    assert.ok(fs.existsSync(target) && fs.statSync(target).size > 0, `Missing or empty chart: ${rel}`);
  }

  // 6. Existing-state diagram validator
  const diagRes = runCmd(
    PYTHON_CMD,
    [path.join(BUILT_PYTHON, "validate-assessment-diagram.py"), "--project-dir", projDir],
    { cwd: ws, env: pluginEnv },
  );
  assert.equal(diagRes.status, 0, `validate-assessment-diagram failed:\n${diagRes.stderr}\n${diagRes.stdout}`);
  const diagPayload = JSON.parse(diagRes.stdout);
  assert.equal(diagPayload.valid, true);
  assert.equal(diagPayload.diagram_count, 1);

  // 7. Built apex-mcp stdio server: assessment-bundle-v3 lifecycle start + report H2 checks
  const server = startBuiltPluginMcp({ pluginData, xdgState });
  t.after(() => server.close());

  const initRes = await server.request("tools/call", {
    name: "apex_session",
    arguments: { workspace: ws, action: "init", args: [PROJECT, "--json"] },
    _meta: MODERN_META,
  });
  assert.notEqual(initRes.isError, true, JSON.stringify(initRes));

  const startRes = await server.request("tools/call", {
    name: "apex_session",
    arguments: {
      workspace: ws,
      action: "assessment",
      args: [PROJECT, "--action", "start", "--request", `agent-output/${PROJECT}/_meta/assessment-scope.json`, "--json"],
    },
    _meta: MODERN_META,
  });
  assert.notEqual(startRes.isError, true, JSON.stringify(startRes));
  const showRes = await server.request("tools/call", {
    name: "apex_session",
    arguments: { workspace: ws, action: "show", args: [PROJECT, "--json"] },
    _meta: MODERN_META,
  });
  assert.notEqual(showRes.isError, true, JSON.stringify(showRes));
  const assessmentRun = showRes.structuredContent.result.session.assessment_run;
  assert.equal(assessmentRun.bundle_contract, "assessment-bundle-v3");
  assert.equal(assessmentRun.action_register, true);
  assert.equal(assessmentRun.phase, "requirements");

  for (const reportFile of [
    "02-architecture-assessment.md",
    "03-cost-management-report.md",
    "04-assessment-action-register.md",
  ]) {
    const h2Res = await server.request("tools/call", {
      name: "apex_iac",
      arguments: {
        workspace: ws,
        action: "check_h2_order",
        artifact: `agent-output/${PROJECT}/${reportFile}`,
      },
      _meta: MODERN_META,
    });
    assert.notEqual(h2Res.isError, true, `check_h2_order failed on ${reportFile}: ${JSON.stringify(h2Res)}`);
    assert.equal(
      h2Res.structuredContent.status,
      "OK",
      `Expected OK H2 order on ${reportFile}, got: ${JSON.stringify(h2Res.structuredContent)}`,
    );
  }
});
