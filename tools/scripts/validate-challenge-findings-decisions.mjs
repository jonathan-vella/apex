#!/usr/bin/env node
/**
 * validate-challenge-findings-decisions.mjs
 *
 * Post-write validator for `challenge-findings-*-decisions.json` artifacts
 * (issue #425, audit follow-up). Validates the per-finding decision
 * sidecar against the permissive v1 schema. Agents call this with the
 * artifact path; CI may scan `agent-output/**` and validate every match.
 *
 * Usage:
 *   node tools/scripts/validate-challenge-findings-decisions.mjs <file>
 *   node tools/scripts/validate-challenge-findings-decisions.mjs --all
 *
 * Exit codes:
 *   0 — valid
 *   1 — schema violation (details printed)
 *   2 — usage / file error
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadValidator as compileSchemaFile } from "./_lib/ajv-validator.mjs";
import { loadSchema } from "./_lib/schema-loader.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");

function loadValidator(options = {}) {
  return compileSchemaFile(loadSchema("challenge-findings-decisions.schema.json", options));
}

function validateFile(validate, file, { root = ROOT, quiet = false } = {}) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (!quiet) console.error(`❌ ${path.relative(root, file)}: cannot read or parse JSON — ${err.message}`);
    return false;
  }
  const ok = validate(data);
  if (ok) {
    if (!quiet) console.log(`✅ ${path.relative(root, file)}: valid`);
    return true;
  }
  if (!quiet) {
    console.error(`❌ ${path.relative(root, file)}: schema violation`);
    for (const err of validate.errors ?? []) {
      console.error(`   - ${err.instancePath || "/"}: ${err.message}`);
    }
  }
  return false;
}

function* walkDecisionsFiles(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walkDecisionsFiles(full);
    } else if (
      entry.isFile() &&
      entry.name.startsWith("challenge-findings-") &&
      entry.name.endsWith("-decisions.json")
    ) {
      yield full;
    }
  }
}

export function validateDecisionSidecars({ files = [], all = false, root = ROOT, schema = null, quiet = false } = {}) {
  const workspaceRoot = path.resolve(root);
  const validate = loadValidator({ schema });
  const targets = [];
  if (all) {
    const base = path.join(workspaceRoot, "agent-output");
    for (const f of walkDecisionsFiles(base)) targets.push(f);
  } else {
    for (const f of files) targets.push(path.resolve(workspaceRoot, f));
  }
  const results = targets.map((file) => ({
    file,
    valid: validateFile(validate, file, { root: workspaceRoot, quiet }),
    errors: validate.errors ? [...validate.errors] : [],
  }));
  return { ok: results.every((r) => r.valid), results };
}

function main(argv = process.argv.slice(2)) {
  if (argv.length === 0) {
    console.error("usage: validate-challenge-findings-decisions.mjs <file> | --all [--root <dir>]");
    return 2;
  }
  let root = ROOT;
  let all = false;
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root") root = path.resolve(argv[++i]);
    else if (argv[i] === "--all") all = true;
    else files.push(argv[i]);
  }
  const { ok, results } = validateDecisionSidecars({ files, all, root });
  if (all && results.length === 0) {
    console.log("validate-challenge-findings-decisions: no decision sidecars found under agent-output/");
    return 0;
  }
  return ok ? 0 : 1;
}

// Export internals for fixture-based unit tests.
export { loadValidator, validateFile };

const invokedAsScript = !globalThis.__APEX_MCP_BUNDLED__ && process.argv[1] && path.basename(process.argv[1]) === "validate-challenge-findings-decisions.mjs" && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedAsScript) {
  process.exit(main());
}
