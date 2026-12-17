#!/usr/bin/env node
// Lightweight CLI: verify that an artifact's H2 headings match the
// canonical sequence from tools/scripts/_lib/artifact-headings.mjs.
//
// Purpose: replace fragile inline `node -e '…'` H2 checks (and the
// shell-quoting traps they cause) with one stable file invocation.
//
// Usage:
//   node tools/scripts/check-h2-order.mjs <project> [artifact-filename]
//   node tools/scripts/check-h2-order.mjs <full/path/to/artifact.md>
//
// Examples:
//   node tools/scripts/check-h2-order.mjs test03
//     # defaults to 01-requirements.md
//   node tools/scripts/check-h2-order.mjs test03 04-implementation-plan.md
//   node tools/scripts/check-h2-order.mjs agent-output/test03/01-requirements.md
//
// Semantics:
//   - The artifact's H2 headings (in document order) must START WITH the
//     full required sequence for that artifact type.
//   - Extra trailing H2 headings (e.g. `## References`) are allowed.
//     This mirrors `tools/scripts/validate-artifacts.mjs` behaviour.
//   - Mismatch: print {expected, got, missingAt} JSON and exit 1.
//   - Match: print "OK: <artifact> H2 order matches template (<N> required, <M> total)" and exit 0.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ARTIFACT_HEADINGS } from "./_lib/artifact-headings.mjs";
import { extractH2Headings } from "./_lib/h2-parser.mjs";

const REPO_ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..");

// Companion Markdown deliverables produced by workflow steps that intentionally have no fixed H2 template sequence.
const UNTEMPLATED_MARKDOWN_ARTIFACTS = new Set([
  "02-evidence-summary.md",
  "03-des-sku-comparison.md",
  "sku-manifest.md",
]);

function resolveArtifact(arg1, arg2, root = REPO_ROOT) {
  if (!arg1) throw new Error("missing argument");

  // Form 2: explicit path
  if (arg1.includes("/") || arg1.includes("\\") || arg1.endsWith(".md")) {
    const filePath = path.isAbsolute(arg1) ? arg1 : path.join(root, arg1);
    const filename = path.basename(filePath);
    return { filePath, filename };
  }

  // Form 1: project [artifact-filename]
  const project = arg1;
  const filename = arg2 || "01-requirements.md";
  const filePath = path.join(root, "agent-output", project, filename);
  return { filePath, filename };
}

export function checkH2Order({ project = null, artifact = null, filePath: explicitPath = null, root = REPO_ROOT } = {}) {
  const workspaceRoot = path.resolve(root);
  const { filePath, filename } = explicitPath
    ? { filePath: path.resolve(workspaceRoot, explicitPath), filename: path.basename(explicitPath) }
    : resolveArtifact(project, artifact, workspaceRoot);

  const expected = ARTIFACT_HEADINGS[filename];
  if (!expected && !UNTEMPLATED_MARKDOWN_ARTIFACTS.has(filename)) {
    return {
      status: "ERROR",
      exitCode: 2,
      error: `no canonical H2 registry entry for "${filename}". Known artifacts: ${Object.keys(ARTIFACT_HEADINGS)
        .sort()
        .join(", ")}`,
    };
  }

  if (!fs.existsSync(filePath)) {
    return { status: "ERROR", exitCode: 2, error: `artifact not found at ${filePath}` };
  }

  const text = fs.readFileSync(filePath, "utf8");
  const got = extractH2Headings(text).map((h) => `## ${h}`);
  const relativeArtifact = path.relative(workspaceRoot, filePath).split(path.sep).join("/");

  if (!expected && UNTEMPLATED_MARKDOWN_ARTIFACTS.has(filename)) {
    if (!text.trim()) {
      return { status: "ERROR", exitCode: 2, error: `artifact is empty at ${filePath}` };
    }
    return {
      status: "OK",
      exitCode: 0,
      artifact: relativeArtifact,
      requiredCount: 0,
      totalCount: got.length,
    };
  }

  for (let i = 0; i < expected.length; i++) {
    if (got[i] !== expected[i]) {
      return {
        status: "MISMATCH",
        exitCode: 1,
        artifact: relativeArtifact,
        missingAt: i,
        expected: expected[i] ?? null,
        got: got[i] ?? null,
        fullExpected: expected,
        fullGot: got,
      };
    }
  }

  return {
    status: "OK",
    exitCode: 0,
    artifact: relativeArtifact,
    requiredCount: expected.length,
    totalCount: got.length,
  };
}

function main(argv = process.argv.slice(2)) {
  let root = REPO_ROOT;
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root") root = path.resolve(argv[++i]);
    else positionals.push(argv[i]);
  }
  const [arg1, arg2] = positionals;
  if (!arg1) {
    console.error(
      "error: missing argument\n" +
        "usage: node tools/scripts/check-h2-order.mjs [--root <dir>] <project> [artifact-filename]\n" +
        "       node tools/scripts/check-h2-order.mjs [--root <dir>] <path-to-artifact.md>",
    );
    return 2;
  }
  const result = checkH2Order({ project: arg1, artifact: arg2, root });
  if (result.status === "ERROR") {
    console.error(`error: ${result.error}`);
    return result.exitCode;
  }
  if (result.status === "MISMATCH") {
    const { exitCode: _exitCode, ...payload } = result;
    console.error(JSON.stringify(payload, null, 2));
    return 1;
  }
  console.log(
    `OK: ${result.artifact} H2 order matches template (${result.requiredCount} required, ${result.totalCount} total)`,
  );
  return 0;
}

import { isDirectCliInvocation } from "./_lib/cli-entry.mjs";

if (isDirectCliInvocation("check-h2-order.mjs", import.meta.url)) {
  process.exit(main());
}
