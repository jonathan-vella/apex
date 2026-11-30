#!/usr/bin/env node
/**
 * Stage (and optionally publish) the validated `dist/plugins/` marketplace payload
 * to `jonathan-vella/apex-plugins`.
 *
 * Usage:
 *   node tools/scripts/publish-plugin.mjs [--target-dir <dir>] [--push] [--tag v0.1.0]
 *
 * Defaults to dry-run staging only; requires explicit `--push` to push to GitHub.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPlugins } from "./build-plugins.mjs";
import { validateBuiltPlugins } from "./validate-plugins.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TARGET_REPO = "https://github.com/jonathan-vella/apex-plugins.git";

function runGit(args, cwd) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", shell: false, windowsHide: true });
  if (res.error || res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed:\n${res.stdout}\n${res.stderr}`);
  }
  return (res.stdout || "").trim();
}

export function publishPlugins({ push = false, tag = null } = {}) {
  const built = buildPlugins();
  const validation = validateBuiltPlugins({ builtDir: built.outputDir });
  if (!validation.ok) {
    throw new Error(`Refusing to publish invalid payload:\n${validation.errors.join("\n")}`);
  }

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-plugins-publish-"));
  try {
    runGit(["clone", "--depth", "1", TARGET_REPO, stageDir], REPO_ROOT);
    for (const entry of fs.readdirSync(stageDir)) {
      if (entry === ".git" || entry === ".archive" || entry === ".gitattributes" || entry === "LICENSE" || entry === "README.md") continue;
      fs.rmSync(path.join(stageDir, entry), { recursive: true, force: true });
    }
    fs.cpSync(built.outputDir, stageDir, { recursive: true });
    runGit(["add", "-A"], stageDir);
    const status = runGit(["status", "--short"], stageDir);
    if (!push) {
      return {
        mode: "dry-run",
        targetRepo: TARGET_REPO,
        sha256: built.sha256,
        fileCount: built.fileCount,
        stagedChanges: status ? status.split(/\r?\n/).length : 0,
      };
    }
    if (!status) {
      return { mode: "noop", targetRepo: TARGET_REPO, sha256: built.sha256, message: "No changes to publish." };
    }
    const version = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version;
    runGit(["commit", "-m", `release: publish apex-plugins v${version} (${built.sha256.slice(0, 12)})`], stageDir);
    runGit(["push", "origin", "HEAD:main"], stageDir);
    if (tag) {
      runGit(["tag", "-a", tag, "-m", `APEX Plugins ${tag}`], stageDir);
      runGit(["push", "origin", tag], stageDir);
    }
    return { mode: "published", targetRepo: TARGET_REPO, version, tag, sha256: built.sha256 };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

if (!globalThis.__APEX_MCP_BUNDLED__ && process.argv[1] && path.basename(process.argv[1]) === "publish-plugin.mjs" && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const push = argv.includes("--push");
  const tagIdx = argv.indexOf("--tag");
  const tag = tagIdx >= 0 ? argv[tagIdx + 1] : null;
  console.log(JSON.stringify(publishPlugins({ push, tag }), null, 2));
}
