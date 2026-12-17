#!/usr/bin/env node
/**
 * Zero-touch single-device interactive Copilot CLI sandbox launcher.
 *
 * Creates an isolated `COPILOT_HOME` + `PLUGIN_DATA` + `XDG_STATE_HOME` under os.tmpdir()
 * (never touching the user's global `~/.copilot`), installs mandatory prerequisites
 * (`microsoft-docs@awesome-copilot`, `azure@awesome-copilot`) plus the local `dist/plugins`
 * candidate (`apex`, and unless `--core-only` is passed: `apex-diagrams`, `apex-rfi-rfp`, `apex-ops`),
 * and launches an interactive `copilot` session in a clean temp workspace (or `--workspace <dir>`).
 *
 * Usage:
 *   npm run sandbox:cli
 *   npm run sandbox:cli -- --core-only
 *   npm run sandbox:cli -- --workspace C:\path\to\test-repo --keep
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isDirectCliInvocation } from "./_lib/cli-entry.mjs";
import { buildPlugins } from "./build-plugins.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BUILT_DIR = path.join(REPO_ROOT, "dist", "plugins");

function runCopilotSetup(args, env, cwd) {
  const res = spawnSync("copilot", args, {
    cwd,
    env,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: 180_000,
  });
  if (res.error || (res.status !== 0 && !/already (registered|exists)/i.test(`${res.stdout ?? ""}\n${res.stderr ?? ""}`))) {
    throw new Error(`copilot ${args.join(" ")} failed (exit ${res.status}):\n${res.stdout ?? ""}\n${res.stderr ?? ""}`);
  }
  return `${res.stdout ?? ""}${res.stderr ?? ""}`.trim();
}

export function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "core-only": { type: "boolean", default: false },
      "skip-build": { type: "boolean", default: false },
      keep: { type: "boolean", default: false },
      workspace: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    console.log(
      "Usage: node tools/scripts/launch-isolated-copilot.mjs [--core-only] [--skip-build] [--workspace <dir>] [--keep]",
    );
    return 0;
  }

  if (!values["skip-build"] || !fs.existsSync(path.join(BUILT_DIR, "plugins/apex/plugin.json"))) {
    console.log("Building dist/plugins...");
    buildPlugins({ outputDir: BUILT_DIR });
  }

  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), "apex-cli-sandbox-"));
  const copilotHome = path.join(sandboxRoot, "copilot-home");
  const pluginData = path.join(sandboxRoot, "plugin-data");
  const xdgState = path.join(sandboxRoot, "xdg-state");
  const workspace = values.workspace ? path.resolve(values.workspace) : path.join(sandboxRoot, "workspace");
  fs.mkdirSync(copilotHome, { recursive: true });
  fs.mkdirSync(pluginData, { recursive: true });
  fs.mkdirSync(xdgState, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  const realBuiltDir = fs.realpathSync(BUILT_DIR);
  const env = {
    ...process.env,
    COPILOT_HOME: copilotHome,
    COPILOT_AUTO_UPDATE: "false",
    PLUGIN_DATA: pluginData,
    APEX_PLUGIN_DATA: pluginData,
    XDG_STATE_HOME: xdgState,
    ...(!values["core-only"]
      ? {
          APEX_DIAGRAMS_ROOT: path.join(realBuiltDir, "plugins", "apex-diagrams"),
          APEX_RFI_PLUGIN_ROOT: path.join(realBuiltDir, "plugins", "apex-rfi-rfp"),
        }
      : {}),
  };

  try {
    console.log(`Isolated COPILOT_HOME: ${copilotHome}`);
    console.log("Installing mandatory prerequisites (microsoft-docs@awesome-copilot, azure@awesome-copilot)...");
    runCopilotSetup(["plugin", "install", "microsoft-docs@awesome-copilot"], env, workspace);
    runCopilotSetup(["plugin", "install", "azure@awesome-copilot"], env, workspace);

    runCopilotSetup(["plugin", "marketplace", "add", fs.realpathSync(BUILT_DIR)], env, workspace);
    const pluginsToInstall = values["core-only"]
      ? ["apex@apex-plugins"]
      : ["apex@apex-plugins", "apex-diagrams@apex-plugins", "apex-rfi-rfp@apex-plugins", "apex-ops@apex-plugins"];
    console.log(`Installing candidate plugins (${pluginsToInstall.join(", ")})...`);
    for (const p of pluginsToInstall) {
      runCopilotSetup(["plugin", "install", p], env, workspace);
    }
    console.log(runCopilotSetup(["plugin", "list"], env, workspace));
    console.log(`\nStarting interactive Copilot CLI in ${workspace} (your global ~/.copilot is untouched)...\n`);

    const interactive = spawnSync("copilot", [], {
      cwd: workspace,
      env,
      stdio: "inherit",
      shell: false,
    });
    return interactive.status ?? 0;
  } finally {
    if (values.keep) {
      console.log(`Retained sandbox directory: ${sandboxRoot}`);
    } else {
      fs.rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
}

if (isDirectCliInvocation("launch-isolated-copilot.mjs", import.meta.url)) {
  process.exit(main());
}
