#!/usr/bin/env node
/**
 * End-to-end install & MCP 2026-07-28 smoke test against the BUILT plugin payload (`dist/plugins/`).
 *
 * Uses a fresh temp `COPILOT_HOME` so the developer's own Copilot configuration is never touched:
 *   1. `copilot plugin marketplace add <dist/plugins>`
 *   2. `copilot plugin install apex-core@apex-plugins` and `apex-rfi-rfp@apex-plugins`
 *   3. Starts `apex-mcp` exactly as declared in `plugins/apex-core/mcp.json` with `${PLUGIN_ROOT}`
 *      and `${PLUGIN_DATA}` pointing to the installed/temp directories.
 *   4. Sends MCP 2026-07-28 `server/discover`, `tools/list`, `apex_health`, `apex_catalog`, and
 *      `apex_session init` against a zero-APEX brownfield temp workspace.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BUILT_DIR = path.join(REPO_ROOT, "dist/plugins");
const PROTOCOL_VERSION = "2026-07-28";
const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "apex-plugin-smoke", version: "0.1.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

function runCmd(cmd, args, env) {
  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    env,
    shell: false,
    windowsHide: true,
    timeout: 180_000,
  });
  if (res.error || res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
  return `${res.stdout}${res.stderr}`.trim();
}

export async function runPluginInstallSmoke({ builtDir = BUILT_DIR } = {}) {
  const mktRoot = fs.realpathSync(path.resolve(builtDir));
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "apex-plugin-smoke-"));
  const home = path.join(sandbox, "home");
  const copilotHome = path.join(home, ".copilot");
  const pluginData = path.join(sandbox, "plugin-data");
  const workspace = path.join(sandbox, "brownfield-ws");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(pluginData, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  const cliEnv = {
    ...process.env,
    HOME: home,
    ...(process.platform === "win32" ? { USERPROFILE: home } : {}),
    COPILOT_HOME: copilotHome,
    COPILOT_AUTO_UPDATE: "false",
  };

  try {
    runCmd("copilot", ["plugin", "marketplace", "add", mktRoot], cliEnv);
    runCmd("copilot", ["plugin", "install", "apex-core@apex-plugins"], cliEnv);
    runCmd("copilot", ["plugin", "install", "apex-rfi-rfp@apex-plugins"], cliEnv);
    const listOut = runCmd("copilot", ["plugin", "list"], cliEnv);
    assert.ok(listOut.includes("apex-core@apex-plugins"), `apex-core missing from plugin list:\n${listOut}`);
    assert.ok(listOut.includes("apex-rfi-rfp@apex-plugins"), `apex-rfi-rfp missing from plugin list:\n${listOut}`);

    // Launch apex-mcp exactly as declared in plugins/apex-core/mcp.json
    const coreRoot = path.join(mktRoot, "plugins", "apex-core");
    const mcpJson = JSON.parse(fs.readFileSync(path.join(coreRoot, "mcp.json"), "utf8"));
    const cfg = mcpJson.mcpServers["apex-mcp"];
    const expand = (v) => v.replaceAll("${PLUGIN_ROOT}", coreRoot).replaceAll("${PLUGIN_DATA}", pluginData);

    const child = spawn(expand(cfg.command), cfg.args.map(expand), {
      cwd: expand(cfg.cwd || coreRoot),
      env: {
        ...process.env,
        PLUGIN_ROOT: coreRoot,
        PLUGIN_DATA: pluginData,
        HOME: home,
        ...(process.platform === "win32" ? { USERPROFILE: home } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (c) => {
      stderr += c;
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let nextId = 0;
    const request = async (method, params = {}) => {
      const id = ++nextId;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      const line = await Promise.race([
        lines.next(),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`Timeout waiting for ${method}\n${stderr}`)), 30_000).unref()),
      ]);
      if (line.done) throw new Error(`Server closed stdout during ${method}\n${stderr}`);
      const resp = JSON.parse(line.value);
      assert.equal(resp.id, id);
      if (resp.error) throw new Error(`${method} error: ${JSON.stringify(resp.error)}`);
      return resp.result;
    };

    try {
      const disc = await request("server/discover", { _meta: MODERN_META });
      assert.ok(disc.supportedVersions.includes(PROTOCOL_VERSION));

      const tools = await request("tools/list", { _meta: MODERN_META });
      assert.equal(tools.tools.length, 8);

      const health = await request("tools/call", {
        name: "apex_health",
        arguments: { workspace, checkAz: false },
        _meta: MODERN_META,
      });
      assert.equal(health.structuredContent.ok, true);

      const catalog = await request("tools/call", {
        name: "apex_catalog",
        arguments: { action: "workflow_graph" },
        _meta: MODERN_META,
      });
      assert.equal(catalog.structuredContent.ok, true);

      const session = await request("tools/call", {
        name: "apex_session",
        arguments: { workspace, action: "init", args: ["smoke-proj"] },
        _meta: MODERN_META,
      });
      assert.equal(session.structuredContent.ok, true);
      assert.ok(fs.existsSync(path.join(workspace, "agent-output", "smoke-proj", "_meta", "00-session-state.json")));

      return {
        ok: true,
        installed: ["apex-core@apex-plugins", "apex-rfi-rfp@apex-plugins"],
        protocolVersion: PROTOCOL_VERSION,
        tools: tools.tools.map((t) => t.name).sort(),
      };
    } finally {
      child.stdin.end();
      child.kill();
    }
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

if (!globalThis.__APEX_MCP_BUNDLED__ && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await runPluginInstallSmoke();
  console.log(JSON.stringify(result, null, 2));
}
