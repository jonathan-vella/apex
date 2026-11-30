#!/usr/bin/env node
/**
 * Cross-platform batch Bicep formatter (replaces bash-only format-bicep-tree.sh).
 *
 * Usage:
 *   node tools/scripts/format-bicep-tree.mjs <project-dir> [--check]
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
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

function runBicepFormat(pattern, { bicepBin = "bicep" } = {}) {
  const res = spawnSync(bicepBin, ["format", "--pattern", pattern], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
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
  return { exitCode: 0, error: null };
}

/**
 * Format (or `--check`) all `.bicep` files under `projectDir`.
 *
 * @param {object} options
 * @param {string} options.projectDir - Directory containing `.bicep` files.
 * @param {string} [options.workspaceRoot] - Optional workspace root for realpath containment.
 * @param {boolean} [options.check=false] - When true, verify formatting in a temp snapshot without mutating source.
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

  if (check) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "apex-bicep-fmt-"));
    try {
      const snapshotDir = path.join(tmpRoot, "snapshot");
      fs.cpSync(absDir, snapshotDir, { recursive: true });
      const pattern = `${snapshotDir.split(path.sep).join("/")}/**/*.bicep`;
      const formatted = runBicepFormat(pattern, { bicepBin });
      if (formatted.exitCode !== 0) {
        return { ok: false, exitCode: formatted.exitCode, fileCount: files.length, driftedFiles: [], message: formatted.error };
      }
      const driftedFiles = [];
      for (const origFile of files) {
        const rel = path.relative(absDir, origFile);
        const snapFile = path.join(snapshotDir, rel);
        if (!fs.existsSync(snapFile) || !fs.readFileSync(origFile).equals(fs.readFileSync(snapFile))) {
          driftedFiles.push(rel.split(path.sep).join("/"));
        }
      }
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
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  const pattern = `${absDir.split(path.sep).join("/")}/**/*.bicep`;
  const formatted = runBicepFormat(pattern, { bicepBin });
  if (formatted.exitCode !== 0) {
    return { ok: false, exitCode: formatted.exitCode, fileCount: files.length, driftedFiles: [], message: formatted.error };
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

if (!globalThis.__APEX_MCP_BUNDLED__ && process.argv[1] && path.basename(process.argv[1]) === "format-bicep-tree.mjs" && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
