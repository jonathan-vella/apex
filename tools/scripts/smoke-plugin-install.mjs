#!/usr/bin/env node
/**
 * End-to-end install & MCP 2026-07-28 smoke test against the BUILT plugin payload (`dist/plugins/`).
 *
 * Uses a fresh temp `COPILOT_HOME` so the developer's own Copilot configuration is never touched:
 *   1. `copilot plugin marketplace add <dist/plugins>`
 *   2. `copilot plugin install apex@apex-plugins`
 *   3. Copies ONLY the materialized `installed-plugins/apex-plugins/apex` subtree into an isolated
 *      `installed-plugins/awesome-copilot/apex` directory (with zero adjacent marketplace-root files
 *      or repo `node_modules`) to simulate external-marketplace installation via `github/awesome-copilot`.
 *   4. Starts `apex-mcp` from the isolated installed subtree (`${PLUGIN_ROOT}`), verifying MCP 2026-07-28
 *      `server/discover`, `tools/list`, `apex_health` (`roots.diagramScriptsDir` inside `<installed>`),
 *      `apex_catalog`, and `apex_session init`.
 *   5. Verifies `pretool-guard.mjs` (allow outside `agent-output/` + deny unapproved cloud write inside
 *      `smoke-proj`) and `apex-onboard.mjs --dry-run --json` from the isolated installed subtree.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { hashTree } from "./build-plugins.mjs";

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

export async function runPluginInstallSmoke({ builtDir = BUILT_DIR, skipCli = false } = {}) {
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
    if (!skipCli) {
      runCmd("copilot", ["plugin", "marketplace", "add", mktRoot], cliEnv);
      const allPlugins = [
        "apex@apex-plugins",
        "apex-diagrams@apex-plugins",
        "apex-rfi-rfp@apex-plugins",
        "apex-ops@apex-plugins",
      ];
      for (const pSpec of allPlugins) {
        const installOut = runCmd("copilot", ["plugin", "install", pSpec], cliEnv);
        assert.match(installOut, /Installed \d+ skills?|installed successfully/i, `Unexpected install output for ${pSpec}:\n${installOut}`);
      }
      const listOut = runCmd("copilot", ["plugin", "list"], cliEnv);
      for (const pSpec of allPlugins) {
        assert.ok(listOut.includes(pSpec), `${pSpec} missing from plugin list:\n${listOut}`);
      }
    }

    // Resolve installed subtree (copied into COPILOT_HOME for remote marketplaces, or loaded live from
    // plugins/apex for local directory marketplaces) and isolate ONLY plugins/apex/ under a temp
    // awesome-copilot layout outside the repo (zero adjacent marketplace files or ancestor node_modules).
    const installedCandidates = skipCli
      ? [path.join(mktRoot, "plugins", "apex")]
      : [
          path.join(copilotHome, "installed-plugins", "apex-plugins", "apex"),
          path.join(home, ".copilot", "installed-plugins", "apex-plugins", "apex"),
          path.join(mktRoot, "plugins", "apex"),
        ];
    const materializedDir = installedCandidates.find((p) => fs.existsSync(path.join(p, "plugin.json")));
    assert.ok(
      materializedDir,
      `Installed plugin directory not found in ${JSON.stringify(installedCandidates)}`,
    );
    assert.ok(fs.existsSync(path.join(materializedDir, "LICENSE")), "Plugin subtree missing LICENSE");
    assert.ok(fs.existsSync(path.join(materializedDir, "README.md")), "Plugin subtree missing README.md");

    const isolatedHome = path.join(sandbox, "isolated-host");
    const coreRoot = path.join(isolatedHome, ".copilot", "installed-plugins", "awesome-copilot", "apex");
    fs.mkdirSync(path.dirname(coreRoot), { recursive: true });
    fs.cpSync(materializedDir, coreRoot, { recursive: true });
    const realCoreRoot = fs.realpathSync(coreRoot);
    const installedDigestBeforeRuntime = hashTree(realCoreRoot).sha256;

    // Launch apex-mcp from the isolated installed subtree exactly as declared in plugins/apex/mcp.json
    const mcpJson = JSON.parse(fs.readFileSync(path.join(realCoreRoot, "mcp.json"), "utf8"));
    const cfg = mcpJson.mcpServers["apex-mcp"];
    const expand = (v) => v.replaceAll("${PLUGIN_ROOT}", realCoreRoot).replaceAll("${PLUGIN_DATA}", pluginData);

    const child = spawn(expand(cfg.command), cfg.args.map(expand), {
      cwd: expand(cfg.cwd || realCoreRoot),
      env: {
        ...process.env,
        PLUGIN_ROOT: realCoreRoot,
        PLUGIN_DATA: pluginData,
        COPILOT_HOME: path.join(isolatedHome, ".copilot"),
        APEX_DIAGRAMS_ROOT: "",
        APEX_RFI_PLUGIN_ROOT: "",
        HOME: isolatedHome,
        ...(process.platform === "win32" ? { USERPROFILE: isolatedHome } : {}),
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
      // In isolated awesome-copilot/apex layout (zero companion plugins installed), diagramScriptsDir is null and fallback is mermaid
      assert.equal(health.structuredContent.roots.diagramScriptsDir, null);
      assert.equal(health.structuredContent.companions.apexDiagrams.installed, false);
      assert.equal(health.structuredContent.companions.apexDiagrams.fallbackDiagramTool, "mermaid");
      assert.equal(health.structuredContent.prerequisites.microsoftDocs.required, true);
      assert.equal(health.structuredContent.prerequisites.azure.required, true);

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

      const hooksJson = JSON.parse(fs.readFileSync(path.join(realCoreRoot, "hooks.json"), "utf8"));
      assert.equal(hooksJson.$schema, "https://agent-plugins.org/schemas/1.1.0/hooks.schema.json");
      assert.equal(hooksJson.hooks.PreToolUse.length, 1);
      assert.equal(fs.existsSync(path.join(realCoreRoot, "com.github.copilot", "hooks", "hooks.json")), true);

      // Verify pretool-guard.mjs from isolated installed subtree (allow outside agent-output/, deny inside smoke-proj)
      const guardScript = path.join(realCoreRoot, "server", "scripts", "pretool-guard.mjs");
      const nonApexWs = path.join(sandbox, "plain-non-apex-ws");
      fs.mkdirSync(nonApexWs, { recursive: true });

      const guardAllow = spawnSync(
        process.execPath,
        [guardScript],
        {
          cwd: nonApexWs,
          input: JSON.stringify({ cwd: nonApexWs, toolName: "bash", toolArgs: { command: "azd up" } }),
          encoding: "utf8",
          windowsHide: true,
        },
      );
      assert.equal(guardAllow.status, 0, guardAllow.stderr);
      assert.equal((guardAllow.stdout || "").trim(), "");

      const guardDeny = spawnSync(
        process.execPath,
        [guardScript],
        {
          cwd: workspace,
          input: JSON.stringify({
            hook_event_name: "PreToolUse",
            cwd: workspace,
            tool_name: "RunCommand",
            tool_input: { cmd: "not-used" },
            tool_profile: {
              name: "shell",
              input: { command: "azd provision" },
            },
          }),
          encoding: "utf8",
          windowsHide: true,
        },
      );
      assert.equal(guardDeny.status, 0, guardDeny.stderr);
      assert.deepEqual(Object.keys(JSON.parse(guardDeny.stdout)).sort(), ["decision", "reason"]);
      assert.equal(JSON.parse(guardDeny.stdout).decision, "deny");

      // Verify bundled apex-onboard.mjs dry-run from isolated installed subtree
      const onboardScript = path.join(realCoreRoot, "server", "scripts", "apex-onboard.mjs");
      const onboardTarget = path.join(sandbox, "onboard-target-ws");
      fs.mkdirSync(onboardTarget, { recursive: true });
      const onboardRes = spawnSync(
        process.execPath,
        [onboardScript, "--workspace", onboardTarget, "--init-git", "--no-gh-probe", "--dry-run", "--json"],
        { cwd: onboardTarget, encoding: "utf8", windowsHide: true },
      );
      assert.equal(onboardRes.status, 0, onboardRes.stderr);
      const onboardJson = JSON.parse(onboardRes.stdout);
      assert.equal(onboardJson.ok, true);
      assert.equal(onboardJson.dryRun, true);
      assert.ok(onboardJson.written.some((w) => w.path === ".github/workflows/apex-governance-baseline.yml"));
      assert.equal(
        hashTree(realCoreRoot).sha256,
        installedDigestBeforeRuntime,
        "Installed plugin bytes changed during MCP/hook/onboarding smoke",
      );

      return {
        ok: true,
        mode: skipCli ? "isolated-bundle" : "copilot-cli",
        installed: ["apex@apex-plugins"],
        isolatedPluginRoot: realCoreRoot,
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

if (!globalThis.__APEX_MCP_BUNDLED__ && process.argv[1] && path.basename(process.argv[1]) === "smoke-plugin-install.mjs" && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const skipCli = argv.includes("--skip-cli");
  const builtDirIdx = argv.indexOf("--built-dir");
  const builtDir = builtDirIdx >= 0 && argv[builtDirIdx + 1] ? argv[builtDirIdx + 1] : BUILT_DIR;
  const result = await runPluginInstallSmoke({ builtDir, skipCli });
  console.log(JSON.stringify(result, null, 2));
}
