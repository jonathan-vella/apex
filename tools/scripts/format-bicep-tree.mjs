#!/usr/bin/env node
/**
 * Cross-platform batch Bicep formatter (replaces bash-only format-bicep-tree.sh).
 *
 * Usage:
 *   node tools/scripts/format-bicep-tree.mjs <project-dir> [--check]
 */

import { spawnSync } from "node:child_process";
import "./_lib/safe-exec-path.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveContainedPath } from "./_lib/workspace-containment.mjs";

function listBicepFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listBicepFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith(".bicep")) out.push(full);
  }
  return out.sort();
}

// One listed file per call: a --pattern wildcard would let Bicep follow links out of the project.
function runBicepFormat(file, { bicepBin = "bicep", stdout = false } = {}) {
  const res = spawnSync(bicepBin, ["format", file, ...(stdout ? ["--stdout"] : [])], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) {
    if (res.error.code === "ENOENT") {
      return { exitCode: 127, error: `'${bicepBin}' CLI not found on PATH` };
    }
    return { exitCode: 1, error: res.error.message };
  }
  if (res.status !== 0) {
    return { exitCode: res.status ?? 1, error: (res.stderr || res.stdout || "bicep format failed").trim() };
  }
  return { exitCode: 0, error: null, output: res.stdout };
}

/**
 * Format (or `--check`) all `.bicep` files under `projectDir`.
 *
 * @param {object} options
 * @param {string} options.projectDir - Directory containing `.bicep` files.
 * @param {string} [options.workspaceRoot] - Optional workspace root for realpath containment.
 * @param {boolean} [options.check=false] - When true, report drift without writing any file.
 * @param {string} [options.bicepBin="bicep"] - Executable name or path for the Bicep CLI.
 */
export function formatBicepTree({ projectDir, workspaceRoot = null, check = false, bicepBin = "bicep" } = {}) {
  if (!projectDir || typeof projectDir !== "string") {
    return { ok: false, exitCode: 2, fileCount: 0, driftedFiles: [], message: "projectDir is required" };
  }

  let absDir;
  if (workspaceRoot) {
    const contained = resolveContainedPath(workspaceRoot, projectDir, { allowMissing: false });
    absDir = contained.realPath;
  } else {
    absDir = path.resolve(projectDir);
  }

  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    return { ok: false, exitCode: 2, fileCount: 0, driftedFiles: [], message: `project directory not found: ${projectDir}` };
  }

  const files = listBicepFiles(absDir);
  if (files.length === 0) {
    return {
      ok: true,
      exitCode: 0,
      fileCount: 0,
      driftedFiles: [],
      message: `No .bicep files found under ${absDir} — nothing to format.`,
    };
  }

  const driftedFiles = [];
  for (const file of files) {
    const formatted = runBicepFormat(file, { bicepBin, stdout: check });
    if (formatted.exitCode !== 0) {
      return { ok: false, exitCode: formatted.exitCode, fileCount: files.length, driftedFiles: [], message: formatted.error };
    }
    if (check && formatted.output !== fs.readFileSync(file, "utf8")) {
      driftedFiles.push(path.relative(absDir, file).split(path.sep).join("/"));
    }
  }

  if (check) {
    if (driftedFiles.length > 0) {
      return {
        ok: false,
        exitCode: 1,
        fileCount: files.length,
        driftedFiles,
        message: `format-bicep-tree: DRIFT (${driftedFiles.length}/${files.length} file(s) need formatting)`,
      };
    }
    return {
      ok: true,
      exitCode: 0,
      fileCount: files.length,
      driftedFiles: [],
      message: `format-bicep-tree: OK (${files.length} file(s) already formatted)`,
    };
  }

  return {
    ok: true,
    exitCode: 0,
    fileCount: files.length,
    driftedFiles: [],
    message: `format-bicep-tree: formatted ${files.length} file(s) under ${absDir}`,
  };
}

function main(argv = process.argv.slice(2)) {
  const check = argv.includes("--check");
  const positionals = argv.filter((a) => a !== "--check");
  if (positionals.length < 1 || argv.includes("--help")) {
    console.error("Usage: node tools/scripts/format-bicep-tree.mjs <project-dir> [--check]");
    return positionals.includes("--help") ? 0 : 2;
  }
  const result = formatBicepTree({ projectDir: positionals[0], check });
  if (result.ok) console.log(result.message);
  else console.error(`Error: ${result.message}`);
  return result.exitCode;
}

import { isDirectCliInvocation } from "./_lib/cli-entry.mjs";

if (isDirectCliInvocation("format-bicep-tree.mjs", import.meta.url)) {
  process.exit(main());
}
