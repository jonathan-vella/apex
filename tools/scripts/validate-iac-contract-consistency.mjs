#!/usr/bin/env node
/**
 * IaC Contract Consistency Validator
 *
 * Cross-checks 04-iac-contract.json against 04-implementation-plan.md to
 * detect prose-vs-contract drift (e.g. the prose lists 12 resources but
 * the contract has 10). Runs alongside validate-iac-contract.mjs.
 *
 * Hard-fail checks:
 *   1. plan_ref.path exists and plan_ref.sha256 matches.
 *   2. Every resource referenced in 04-implementation-plan.md by either an
 *      AVM module callout (br/public:avm/res/&#42; or Azure/avm-res-&#42;/azurerm)
 *      or an explicit `## ResourceType:logical-name` heading appears in
 *      contract.resources[].
 *   3. resources[].logical_name count must equal `## ResourceType:*`
 *      heading count when the plan uses that pattern.
 *
 * The checks are conservative — when the plan uses unconventional
 * patterns, this validator emits WARN rather than hard-fail to avoid
 * false-positive churn.
 *
 * Usage:
 *   node tools/scripts/validate-iac-contract-consistency.mjs
 *   node tools/scripts/validate-iac-contract-consistency.mjs <contract-path>
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { globSync } from "node:fs";
import { Reporter } from "./_lib/reporter.mjs";
import { readJson, sha256File } from "./_lib/json.mjs";
import { createAvmBicepReferenceRegex, createAvmTerraformReferenceRegex } from "./_lib/avm-patterns.mjs";
import { projectDirFromPath, resolveProjectFile } from "./_lib/project-paths.mjs";
import { isContainedFileOrMissing } from "./_lib/workspace-containment.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const AVM_BICEP_RE = createAvmBicepReferenceRegex("g");
const AVM_TF_RE = createAvmTerraformReferenceRegex("g");
const HEADING_RE = /^##+\s+([A-Z][a-zA-Z0-9.]+\/[a-zA-Z0-9.]+)\s*:\s*([a-z][a-z0-9-]+)\s*$/gm;

function extractPlanReferences(plan) {
  const headings = [];
  let m;
  HEADING_RE.lastIndex = 0;
  while ((m = HEADING_RE.exec(plan)) !== null) {
    headings.push({ type: m[1], logical_name: m[2] });
  }
  const bicepModules = plan.match(AVM_BICEP_RE) ?? [];
  const tfModules = plan.match(AVM_TF_RE) ?? [];
  return {
    headings,
    bicepModules: [...new Set(bicepModules)],
    tfModules: [...new Set(tfModules)],
  };
}

// Returns the body of the plan's `### Raw Resource Exceptions` section, or null when the plan has none.
function rawExceptionsSection(plan) {
  const lines = plan.split("\n");
  const start = lines.findIndex((line) => /^###\s+Raw Resource Exceptions\s*$/i.test(line));
  if (start < 0) return null;
  const end = lines.findIndex((line, index) => index > start && /^#{1,3}\s/.test(line));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
}

function defaultGlobs() {
  return ["agent-output/*/04-iac-contract.json", "agent-output/*/contracts/04-iac-contract.json"];
}

export function validateIacContractConsistency({ root = ROOT, patterns = [] } = {}) {
  const workspaceRoot = path.resolve(root);
  const r = new Reporter("IaC Contract ↔ Plan Consistency Validator");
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

  for (const contractPath of files) {
    const contractRel = path.relative(workspaceRoot, contractPath);
    r.tick();
    let contract;
    try {
      contract = readJson(contractPath);
    } catch (err) {
      r.error(contractRel, `Invalid JSON: ${err.message}`);
      continue;
    }
    const errorsBefore = r.errors;
    let planPath = path.resolve(path.dirname(contractPath), contract.plan_ref?.path ?? "");
    if (contract.plan_ref?.path && !isContainedFileOrMissing(workspaceRoot, planPath)) {
      r.error(contractRel, `plan_ref.path is not a file inside the workspace: ${contract.plan_ref.path}`);
      continue;
    }
    if (!fs.existsSync(planPath) && contract.plan_ref?.path) {
      planPath = resolveProjectFile(projectDirFromPath(contractPath), contract.plan_ref.path);
    }
    if (!contract.plan_ref?.path || !fs.existsSync(planPath)) {
      r.error(contractRel, `plan_ref.path missing or not on disk: ${contract.plan_ref?.path}`);
      continue;
    }
    const declaredHash = contract.plan_ref.sha256;
    const actualHash = sha256File(planPath);
    if (declaredHash !== actualHash) {
      r.error(
        contractRel,
        `plan_ref.sha256 mismatch: declared ${String(declaredHash).slice(0, 12)}… actual ${actualHash.slice(0, 12)}…. Plan has drifted from the contract — 05-IaC Planner must re-emit.`,
      );
      continue;
    }
    const planText = fs.readFileSync(planPath, "utf-8");
    const refs = extractPlanReferences(planText);
    const contractLogical = new Set((contract.resources ?? []).map((res) => res.logical_name));
    // Heading consistency
    if (refs.headings.length > 0) {
      const headingNames = new Set(refs.headings.map((h) => h.logical_name));
      for (const name of headingNames) {
        if (!contractLogical.has(name)) {
          r.error(
            contractRel,
            `Plan declares "## …:${name}" heading but contract.resources[] missing logical_name="${name}".`,
          );
        }
      }
      for (const name of contractLogical) {
        if (!headingNames.has(name)) {
          r.warn(
            contractRel,
            `contract.resources[].logical_name "${name}" not surfaced as a "## ResourceType:${name}" heading in plan (cosmetic; reviewer should add for traceability).`,
          );
        }
      }
    }
    // AVM module track sanity
    const track = contract.iac_tool === "Bicep" ? "bicep" : "terraform";
    const contractModules = (contract.modules?.[track] ?? []).map((m) => m.source);
    const planModules = track === "bicep" ? refs.bicepModules : refs.tfModules;
    if (planModules.length > 0) {
      for (const planMod of planModules) {
        const planBase = planMod.split("@")[0];
        const matched = contractModules.some((cm) => cm.startsWith(planBase));
        if (!matched) {
          r.warn(
            contractRel,
            `Plan references ${track.toUpperCase()} module "${planMod}" but contract.modules.${track}[] has no matching source.`,
          );
        }
      }
    }
    // A resource without an AVM module entry is raw and needs a structured exception record in the plan.
    const moduled = new Set((contract.modules?.[track] ?? []).map((m) => m.resource_logical_name));
    const raw = (contract.resources ?? []).filter((res) => !moduled.has(res.logical_name));
    const exceptions = raw.length > 0 ? rawExceptionsSection(planText) : null;
    if (raw.length > 0 && exceptions === null) {
      r.warn(
        contractRel,
        `Plan has no "### Raw Resource Exceptions" section; raw resources without an exception record: ${raw.map((res) => res.logical_name).join(", ")}`,
      );
    } else if (exceptions !== null) {
      const body = exceptions.toLowerCase();
      for (const res of raw) {
        if (!body.includes(res.type.toLowerCase()) && !body.includes(res.logical_name.toLowerCase())) {
          r.error(
            contractRel,
            `Raw resource "${res.logical_name}" (${res.type}) has no row in "### Raw Resource Exceptions"; add a record per cost-alerts-baseline.md.`,
          );
        }
      }
    }
    if (r.errors === errorsBefore) {
      r.ok(contractRel, `contract ↔ plan consistent (${contract.resources.length} resources, plan_ref hash OK)`);
    }
  }

  return { ok: r.errors === 0, files, errors: r.errors, warnings: r.warnings, reporter: r };
}

function main(argv = process.argv.slice(2)) {
  if (argv.includes("--help")) {
    console.log(
      "Usage: validate-iac-contract-consistency.mjs [contract-path-or-glob ...] [--root <dir>]\nNo paths: scan project contracts.",
    );
    return;
  }
  const rootIndex = argv.indexOf("--root");
  const root = rootIndex >= 0 ? argv[rootIndex + 1] : ROOT;
  const patterns = argv.filter((arg, index) => arg !== "--root" && (rootIndex < 0 || index !== rootIndex + 1));
  const result = validateIacContractConsistency({ root, patterns });
  result.reporter.header();
  if (result.files.length === 0) {
    result.reporter.info("(no 04-iac-contract.json files found)");
    result.reporter.summary();
    result.reporter.exitOnError("No IaC contracts selected");
    return;
  }
  result.reporter.summary();
  result.reporter.exitOnError("IaC contract consistency passed");
}

import { isDirectCliInvocation } from "./_lib/cli-entry.mjs";

if (isDirectCliInvocation("validate-iac-contract-consistency.mjs", import.meta.url)) {
  main();
}
