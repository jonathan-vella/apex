#!/usr/bin/env node
/**
 * Policy Property Map Validator (policy-property-map-v1, L1m)
 *
 * Validates agent-output/{project}/04-policy-property-map.json — the
 * machine-readable governance compliance matrix emitted alongside
 * 04-implementation-plan.md by Step 4 (05-IaC Planner).
 *
 * Schema-side checks (Ajv 2020-12, hard-fail):
 *   - All fields per tools/schemas/policy-property-map.schema.json
 *
 * Semantic checks (hard-fail unless marked WARN):
 *   1. policy_id values unique within the file.
 *   2. Every Deny-effect policy from 04-governance-constraints.json (when
 *      file exists alongside) is represented in policies[]. Missing Deny
 *      policies are CRITICAL because L1m exists precisely to attest Deny
 *      coverage even in light governance mode.
 *   3. governance_depth=light may omit rationale for non-Deny entries, but
 *      Deny entries MUST have rationale + evidence_required regardless.
 *   4. constraints_ref.sha256 matches the actual file content when the
 *      referenced 04-governance-constraints.json exists on disk.
 *
 * Usage:
 *   node tools/scripts/validate-policy-property-map.mjs
 *   node tools/scripts/validate-policy-property-map.mjs <path-or-glob>
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { globSync } from "node:fs";
import { loadValidator } from "./_lib/ajv-validator.mjs";
import { Reporter } from "./_lib/reporter.mjs";
import { readJson, sha256File } from "./_lib/json.mjs";
import {
  isPrivatePolicyReference,
  projectDirFromPath,
  resolveContractPath,
  resolvePrivatePolicyReference,
  resolveProjectFile,
} from "./_lib/project-paths.mjs";
import { loadSchema } from "./_lib/schema-loader.mjs";
import { isContainedFileOrMissing } from "./_lib/workspace-containment.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function resolveJsonPointer(doc, pointer) {
  if (!pointer || pointer === "/") return doc;
  const parts = pointer
    .replace(/^#/, "")
    .split("/")
    .slice(1)
    .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current = doc;
  for (const part of parts) {
    if (current == null || typeof current !== "object") return undefined;
    current = Array.isArray(current) ? current[Number(part)] : current[part];
  }
  return current;
}

function resolvePrivatePolicyId(policyId, root, cache) {
  if (!isPrivatePolicyReference(policyId)) return policyId;
  const hashIdx = policyId.indexOf("#");
  if (hashIdx === -1) return policyId;
  const baseUri = policyId.slice(0, hashIdx);
  const pointer = policyId.slice(hashIdx + 1);
  try {
    const file = resolvePrivatePolicyReference(root, baseUri);
    let doc = cache.get(file);
    if (!doc) {
      doc = readJson(file);
      cache.set(file, doc);
    }
    const resolved = resolveJsonPointer(doc, pointer);
    return typeof resolved === "string" && resolved.trim() ? resolved : policyId;
  } catch {
    return policyId;
  }
}

function checkUniquePolicyIds(data, fileRel, r) {
  const seen = new Set();
  for (const p of data.policies ?? []) {
    const key = JSON.stringify([
      p.policy_id ?? "",
      p.policy_definition_reference_id ?? "",
      p.assignment_id ?? "",
      p.target_resource ?? "",
      p.target_property?.resource_type ?? "",
      p.target_property?.property_path ?? "",
      p.target_property?.expected_value ?? null,
      p.evidence_required ?? "",
    ]);
    if (seen.has(key)) {
      r.error(fileRel, `Duplicate policies[].policy_id: "${p.policy_id}"`);
    }
    seen.add(key);
  }
}

function checkDenyCoverage(data, fileRel, r, root = ROOT) {
  const fileDir = path.dirname(path.join(root, fileRel));
  const pdir = projectDirFromPath(fileDir);
  let sibling = path.join(fileDir, "04-governance-constraints.json");
  if (!fs.existsSync(sibling)) sibling = resolveContractPath(pdir, "04-governance-constraints.json");
  if (!fs.existsSync(sibling)) {
    r.info(fileRel, "(no sibling 04-governance-constraints.json — skipping Deny coverage check)");
    return;
  }
  let constraints;
  try {
    constraints = readJson(sibling);
  } catch (err) {
    r.error(fileRel, `cannot parse 04-governance-constraints.json: ${err.message}`);
    return;
  }
  // governance-constraints schema places policies under different shapes
  // across versions; tolerate both flat .policies[] and nested forms.
  const denyIds = new Set();
  const flat = constraints.policies ?? constraints.effective_policies ?? constraints.findings;
  if (!Array.isArray(flat)) {
    r.error(fileRel, "Governance source must contain a policies, effective_policies or findings array");
    return;
  }
  for (const entry of flat) {
    const effect = entry?.effect ?? entry?.policyEffect;
    const id = entry?.policy_id ?? entry?.policyDefinitionId ?? entry?.id;
    if (typeof effect === "string" && effect.toLowerCase() === "deny") {
      if (typeof id !== "string" || !id.trim()) r.error(fileRel, "Deny policy has no usable identifier");
      else denyIds.add(id);
    }
  }
  if (denyIds.size === 0) {
    r.info(fileRel, "(no Deny-effect policies in 04-governance-constraints.json)");
    return;
  }
  const privateCache = new Map([[sibling, constraints]]);
  const mapped = new Set(
    (data.policies ?? [])
      .filter((policy) => typeof policy.effect === "string" && policy.effect.toLowerCase() === "deny")
      .map((policy) => resolvePrivatePolicyId(policy.policy_id, root, privateCache)),
  );
  for (const id of denyIds) {
    if (!mapped.has(id)) {
      r.error(
        fileRel,
        `Deny-effect policy "${id}" present in 04-governance-constraints.json is missing from policies[] as Deny. L1m MUST cover every Deny policy regardless of governance_depth.`,
      );
    }
  }
}

function checkDenyEnrichment(data, fileRel, r) {
  for (const p of data.policies ?? []) {
    if (typeof p.effect !== "string" || p.effect.toLowerCase() !== "deny") continue;
    if (!p.evidence_required) {
      r.error(fileRel, `Deny policy "${p.policy_id}" missing evidence_required (mandatory for Deny entries).`);
    }
    if (data.governance_depth === "full" && !p.rationale) {
      r.error(fileRel, `Deny policy "${p.policy_id}" missing rationale (mandatory when governance_depth="full").`);
    }
  }
}

function checkPolicyStatus(data, fileRel, r) {
  for (const p of data.policies ?? []) {
    if (p.status === "not-applicable" && !p.not_applicable_reason?.trim()) {
      r.error(fileRel, `Policy "${p.policy_id}" is not-applicable but has no not_applicable_reason.`);
    }
    if (p.status !== "not-applicable" && p.not_applicable_reason !== undefined) {
      r.error(fileRel, `Policy "${p.policy_id}" has not_applicable_reason but status is not not-applicable.`);
    }
    if (p.status === "unsatisfiable") {
      r.error(
        fileRel,
        `Policy "${p.policy_id}" is unsatisfiable: no plan shape satisfies it; return to 04g-Governance via Refresh Governance.`,
      );
    }
    if (p.status === "pending") r.warn(fileRel, `Policy "${p.policy_id}" is still pending.`);
  }
}

function checkConstraintsRefHash(data, fileRel, r, root = ROOT) {
  const ref = data.constraints_ref;
  if (!ref || !ref.sha256) return;
  const fileDir = path.dirname(path.join(root, fileRel));
  const pdir = projectDirFromPath(fileDir);
  let refPath = null;
  if (isPrivatePolicyReference(ref.path)) {
    try {
      refPath = resolvePrivatePolicyReference(root, ref.path);
    } catch {
      refPath = null;
    }
  } else {
    refPath = path.resolve(fileDir, ref.path);
    if (!isContainedFileOrMissing(root, refPath)) {
      r.error(fileRel, `constraints_ref.path is not a file inside the workspace: ${ref.path}`);
      return;
    }
    if (!fs.existsSync(refPath)) refPath = resolveProjectFile(pdir, ref.path);
    if (!fs.existsSync(refPath)) refPath = resolveContractPath(pdir, path.basename(ref.path));
  }
  if (!refPath || !fs.existsSync(refPath)) {
    // Hard fail — the L0 governance constraints file is the basis for the
    // L1 policy-property-map; if missing the chain is broken.
    r.error(
      fileRel,
      `constraints_ref.path not found on disk: ${ref.path}. Re-run Step 3.5 governance discovery to regenerate 04-governance-constraints.json before proceeding.`,
    );
    return;
  }
  const actual = sha256File(refPath);
  if (actual !== ref.sha256) {
    r.error(
      fileRel,
      `constraints_ref.sha256 mismatch: declared ${ref.sha256.slice(0, 12)}… actual ${actual.slice(0, 12)}…`,
    );
  }
}

function defaultGlobs() {
  return ["agent-output/*/04-policy-property-map.json", "agent-output/*/contracts/04-policy-property-map.json"];
}

export function validatePolicyPropertyMaps({ root = ROOT, patterns = [], schema = null } = {}) {
  const workspaceRoot = path.resolve(root);
  const r = new Reporter("Policy Property Map Validator (L1m)");
  const validate = loadValidator(loadSchema("policy-property-map.schema.json", { schema }));
  const effectivePatterns = patterns.length > 0 ? patterns : defaultGlobs();

  let files = [];
  for (const pat of effectivePatterns) {
    const matched = globSync(pat, { cwd: workspaceRoot }).map((m) => path.resolve(workspaceRoot, m));
    if (patterns.length > 0 && matched.length === 0) {
      r.error(pat, "Explicit target matched no files; use an artifact path");
    }
    files = files.concat(matched);
  }
  files = [...new Set(files)];

  for (const filePath of files) {
    const fileRel = path.relative(workspaceRoot, filePath);
    r.tick();
    let data;
    try {
      data = readJson(filePath);
    } catch (err) {
      r.error(fileRel, `Invalid JSON: ${err.message}`);
      continue;
    }
    if (!validate(data)) {
      for (const err of validate.errors) {
        r.error(fileRel, `${err.instancePath || "/"}: ${err.message}`);
      }
      continue;
    }
    const errorsBefore = r.errors;
    checkUniquePolicyIds(data, fileRel, r);
    checkDenyCoverage(data, fileRel, r, workspaceRoot);
    checkDenyEnrichment(data, fileRel, r);
    checkPolicyStatus(data, fileRel, r);
    checkConstraintsRefHash(data, fileRel, r, workspaceRoot);
    if (r.errors === errorsBefore) {
      r.ok(fileRel, `policy-property-map (${data.policies.length} policies, depth=${data.governance_depth})`);
    }
  }

  return { ok: r.errors === 0, files, errors: r.errors, warnings: r.warnings, reporter: r };
}

function main(argv = process.argv.slice(2)) {
  if (argv.includes("--help")) {
    console.log(
      "Usage: validate-policy-property-map.mjs [artifact-path-or-glob ...] [--root <dir>]\nNo paths: scan project policy maps. Explicit unmatched targets fail.",
    );
    return;
  }
  const rootIndex = argv.indexOf("--root");
  const root = rootIndex >= 0 ? argv[rootIndex + 1] : ROOT;
  const patterns = argv.filter((arg, index) => arg !== "--root" && (rootIndex < 0 || index !== rootIndex + 1));
  const result = validatePolicyPropertyMaps({ root, patterns });
  result.reporter.header();
  if (result.files.length === 0) {
    result.reporter.info("(no 04-policy-property-map.json files found)");
    result.reporter.summary();
    result.reporter.exitOnError("No policy property maps selected");
    return;
  }
  result.reporter.summary();
  result.reporter.exitOnError("Policy property map validation passed");
}

import { isDirectCliInvocation } from "./_lib/cli-entry.mjs";

if (isDirectCliInvocation("validate-policy-property-map.mjs", import.meta.url)) {
  main();
}
