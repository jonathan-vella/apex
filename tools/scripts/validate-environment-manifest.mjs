#!/usr/bin/env node
/**
 * Environment Manifest Validator (environment-manifest-v1)
 *
 * Validates agent-output/{project}/04-environment-manifest.json — the
 * out-of-tree record of per-environment values (subscriptionId, tenant,
 * deployer object ID, existing app reg object IDs, principal IDs, alert
 * emails, budget) that the deploy agents (07b/07t) resolve at run time.
 *
 * Schema-side checks (Ajv 2020-12, hard-fail):
 *   - All fields per tools/schemas/environment-manifest.schema.json
 *
 * Semantic checks (hard-fail unless marked WARN):
 *   1. At least one environment defined.
 *   2. Each environment has subscription_id + tenant_id + primary_region.
 *   3. If --redact is passed, emit a SHA256-prefixed redacted view to
 *      stdout instead of the raw manifest (used by CI to render safe diffs).
 *
 * Usage:
 *   node tools/scripts/validate-environment-manifest.mjs
 *   node tools/scripts/validate-environment-manifest.mjs <path-or-glob>
 *   node tools/scripts/validate-environment-manifest.mjs <path> --redact
 */

import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { globSync } from "node:fs";
import { Reporter } from "./_lib/reporter.mjs";
import { readJson } from "./_lib/json.mjs";
import { loadValidator } from "./_lib/ajv-validator.mjs";
import { resolveSchemaPath } from "./_lib/schema-loader.mjs";

const ROOT = path.resolve(process.env.APEX_ROOT || process.cwd());
const SCHEMA_PATH = resolveSchemaPath("environment-manifest.schema.json");

function hashPrefix(value) {
  if (!value) return value;
  return `sha256:${crypto.createHash("sha256").update(value).digest("hex").slice(0, 12)}…`;
}

function redactManifest(data) {
  const rules = data.redaction_rules ?? { redact_object_ids: true, redact_emails: true };
  const out = JSON.parse(JSON.stringify(data));
  for (const [envName, env] of Object.entries(out.environments ?? {})) {
    if (rules.redact_subscription_id) env.subscription_id = hashPrefix(env.subscription_id);
    if (rules.redact_object_ids !== false) {
      if (env.deployer_object_id) env.deployer_object_id = hashPrefix(env.deployer_object_id);
      if (env.kv_admin_object_id) env.kv_admin_object_id = hashPrefix(env.kv_admin_object_id);
      for (const [k, v] of Object.entries(env.existing_app_reg_object_ids ?? {})) {
        env.existing_app_reg_object_ids[k] = hashPrefix(v);
      }
      for (const [k, v] of Object.entries(env.principal_ids ?? {})) {
        env.principal_ids[k] = hashPrefix(v);
      }
    }
    if (rules.redact_emails !== false && Array.isArray(env.alert_emails)) {
      env.alert_emails = env.alert_emails.map((e) => hashPrefix(e));
    }
    out.environments[envName] = env;
  }
  return out;
}

function defaultGlobs() {
  return ["agent-output/*/04-environment-manifest.json", "agent-output/*/contracts/04-environment-manifest.json"];
}

export function validateEnvironmentManifests({ root = ROOT, patterns = [], redact = false, quiet = false } = {}) {
  const workspaceRoot = path.resolve(root);
  const validate = loadValidator(SCHEMA_PATH);
  const explicit = Array.isArray(patterns) && patterns.length > 0;
  const activePatterns = explicit ? patterns : defaultGlobs();
  const errors = [];
  const results = [];

  let files = [];
  for (const pat of activePatterns) {
    const matched = globSync(pat, { cwd: workspaceRoot }).map((m) => path.resolve(workspaceRoot, m));
    if (explicit && matched.length === 0) {
      errors.push({ file: pat, message: "Explicit target matched no files; use an artifact path" });
    }
    files = files.concat(matched);
  }
  files = [...new Set(files)];

  for (const filePath of files) {
    const fileRel = path.relative(workspaceRoot, filePath).split(path.sep).join("/");
    let data;
    try {
      data = readJson(filePath);
    } catch (err) {
      errors.push({ file: fileRel, message: `Invalid JSON: ${err.message}` });
      continue;
    }
    if (!validate(data)) {
      for (const err of validate.errors) {
        errors.push({ file: fileRel, message: `${err.instancePath || "/"}: ${err.message}` });
      }
      continue;
    }
    const envs = Object.keys(data.environments ?? {});
    if (envs.length === 0) {
      errors.push({ file: fileRel, message: "environments must contain at least one environment entry" });
      continue;
    }
    let envErrors = 0;
    for (const [envName, env] of Object.entries(data.environments ?? {})) {
      for (const reqField of ["subscription_id", "tenant_id", "primary_region"]) {
        if (typeof env?.[reqField] !== "string" || !env[reqField].trim()) {
          errors.push({ file: fileRel, message: `environments.${envName}.${reqField} must be a non-empty string` });
          envErrors++;
        }
      }
    }
    if (envErrors > 0) continue;
    results.push({
      file: fileRel,
      environments: envs,
      ...(redact ? { redacted: redactManifest(data) } : {}),
    });
  }

  return {
    ok: errors.length === 0,
    files: files.map((f) => path.relative(workspaceRoot, f).split(path.sep).join("/")),
    results,
    errors,
    errorCount: errors.length,
    quiet,
  };
}

function main() {
  const r = new Reporter("Environment Manifest Validator");
  r.header();
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes("--help")) {
    console.log(
      "Usage: validate-environment-manifest.mjs [artifact-path-or-glob ...] [--redact]\nNo paths: scan project manifests.",
    );
    return;
  }
  const redact = rawArgs.includes("--redact");
  const args = rawArgs.filter((a) => a !== "--redact");
  const res = validateEnvironmentManifests({ root: ROOT, patterns: args, redact });

  if (res.files.length === 0 && res.errors.length === 0) {
    r.info("(no 04-environment-manifest.json files found)");
    r.summary();
    r.exitOnError("No environment manifests selected");
    return;
  }

  for (const item of res.results) {
    r.tick();
    r.ok(item.file, `environment-manifest (${item.environments.length} envs: ${item.environments.join(", ")})`);
    if (redact && item.redacted) {
      console.log(JSON.stringify(item.redacted, null, 2));
    }
  }
  for (const err of res.errors) {
    r.tick();
    r.error(err.file, err.message);
  }

  r.summary();
  r.exitOnError("Environment manifest validation passed");
}

if (
  !globalThis.__APEX_MCP_BUNDLED__ &&
  process.argv[1] &&
  path.basename(process.argv[1]) === "validate-environment-manifest.mjs" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
