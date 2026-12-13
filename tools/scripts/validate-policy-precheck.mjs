#!/usr/bin/env node
/**
 * Policy Precheck Output Validator
 *
 * Scans `agent-output/<project>/06-policy-precheck.json` files and
 * enforces the contract in
 * `.github/skills/apex-iac-common/references/policy-precheck-contract.md`.
 *
 * Errors are emitted when the file contains a contract contradiction
 * that would mislead a deploy agent. Warnings are emitted when the
 * file is in the legacy `policy-precheck-v1` shape — the file is still
 * usable but should be regenerated against the new contract so the
 * deterministic `deploy_gate` derivation runs.
 *
 * Specifically, this validator catches the exact ambiguity that
 * stalled the nordic-foods deploy on 2026-05-13:
 *
 *   status: "BLOCKED"
 *   policies_that_will_block_deploy: []
 *   what_if_summary.policy_violations_in_what_if: 0
 *   residual_drift_accepted_route.present: false
 *
 * Under the current body contract, BLOCKING drift independently requires
 * BLOCK+BLOCKED, even without listed violations. Unknown or malformed
 * evidence requires BLOCK+FAILED; otherwise the ordered drift/envelope
 * rules determine both the gate and status.
 *
 * Usage:
 *   node tools/scripts/validate-policy-precheck.mjs [--strict]
 *
 * Exit codes:
 *   0 — all checks pass (warnings allowed unless --strict)
 *   1 — one or more contract violations detected
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Reporter } from "./_lib/reporter.mjs";
import { parseArgs } from "node:util";
import { readPreviewEvidence } from "./summarize-deployment-preview.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(process.env.APEX_ROOT || process.cwd());

export function validatePolicyPrechecks({
  root = REPO_ROOT,
  patterns = [],
  strict = false,
  previewPath = null,
  expectedIdsPath = null,
  ignoredEvidencePath = null,
  tool = "bicep",
} = {}) {
  const workspaceRoot = path.resolve(root);
  const errors = [];
  const warnings = [];
  const passed = [];
  let preview = null;

  if (ignoredEvidencePath && !previewPath) {
    errors.push({ file: "(args)", message: "ignoredEvidencePath requires previewPath" });
    return { ok: false, files: [], passed, errors, warnings, errorCount: errors.length, warningCount: warnings.length };
  }
  if (previewPath) {
    try {
      if (!expectedIdsPath) throw new Error("previewPath requires expectedIdsPath from approved expanded bindings");
      preview = readPreviewEvidence(previewPath, tool, expectedIdsPath, ignoredEvidencePath ?? undefined);
    } catch (error) {
      errors.push({ file: String(previewPath), message: `Invalid preview evidence: ${error.message}` });
      return { ok: false, files: [], passed, errors, warnings, errorCount: errors.length, warningCount: warnings.length };
    }
  }

  const agentOutputDir = path.join(workspaceRoot, "agent-output");
  const explicit = Array.isArray(patterns) && patterns.length > 0;
  if (!explicit && !fs.existsSync(agentOutputDir)) {
    return { ok: true, files: [], passed, errors, warnings, errorCount: 0, warningCount: 0 };
  }

  const precheckFiles = explicit
    ? [
        ...new Set(
          patterns.flatMap((pattern) =>
            fs.globSync(pattern, { cwd: workspaceRoot }).map((m) => path.resolve(workspaceRoot, m)),
          ),
        ),
      ]
    : fs
        .readdirSync(agentOutputDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .flatMap((entry) => [
          path.join(agentOutputDir, entry.name, "06-policy-precheck.json"),
          path.join(agentOutputDir, entry.name, "contracts", "06-policy-precheck.json"),
        ])
        .filter((file) => fs.existsSync(file));

  if (precheckFiles.length === 0) {
    if (explicit) {
      errors.push({ file: patterns.join(", "), message: "Explicit target matched no files" });
    }
    return {
      ok: errors.length === 0,
      files: [],
      passed,
      errors,
      warnings,
      errorCount: errors.length,
      warningCount: warnings.length,
    };
  }

  for (const file of precheckFiles) {
    const relPath = path.relative(workspaceRoot, file).split(path.sep).join("/");
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, "utf-8"));
    } catch (e) {
      errors.push({ file: relPath, message: `Invalid JSON: ${e.message}` });
      continue;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      errors.push({ file: relPath, message: "Policy precheck must be a JSON object" });
      continue;
    }

    const status = data.status;
    const deployGate = data.deploy_gate;
    const schemaVersion = data.schema_version === undefined ? "policy-precheck-v1" : data.schema_version;
    if (!["policy-precheck-v1", "policy-precheck-v2"].includes(schemaVersion)) {
      errors.push({ file: relPath, message: `Unsupported schema_version: ${JSON.stringify(schemaVersion)}` });
      continue;
    }
    const blockers = Array.isArray(data.policies_that_will_block_deploy) ? data.policies_that_will_block_deploy : [];
    const reportedViolations = data.what_if_summary?.policy_violations_in_what_if;
    const whatIfViolations = schemaVersion === "policy-precheck-v2" ? reportedViolations : (reportedViolations ?? 0);
    const envelopeStatus = data.attestation?.envelope_status;
    const driftSeverity = data.drift_signal?.severity;
    const hasBlocker =
      blockers.length > 0 ||
      whatIfViolations > 0 ||
      (schemaVersion === "policy-precheck-v2" && driftSeverity === "BLOCKING");
    const driftAccepted = data.drift_signal?.accepted_by_residual_drift_policy === true;

    if (!status) {
      errors.push({ file: relPath, message: "Missing required field: status" });
      continue;
    }

    if (schemaVersion === "policy-precheck-v2") {
      let inconsistent = false;
      for (const [countKey, listKey] of [
        ["missing_from_constraints_count", "live_policies_missing_from_constraints"],
        ["newer_than_envelope_count", "live_policies_newer_than_envelope"],
      ]) {
        const count = data.drift_signal?.[countKey];
        if (
          !(status === "FAILED" && deployGate === "BLOCK") &&
          (!Number.isSafeInteger(count) || count < 0 || !Array.isArray(data[listKey]) || data[listKey].length !== count)
        ) {
          errors.push({ file: relPath, message: `${countKey} must match the retained ${listKey} records` });
          inconsistent = true;
        }
      }
      if (preview) {
        if (!preview.coverage.verified && deployGate === "PROCEED") {
          errors.push({ file: relPath, message: "Preview resource identities do not match approved expanded bindings" });
          inconsistent = true;
        }
        if (preview.counts.destroys || preview.counts.replaces || preview.diagnostics.length) {
          warnings.push({
            file: relPath,
            message: "Preview requires separate review; policy clearance does not approve changes or dismiss diagnostics",
          });
        }
        for (const key of ["creates", "updates", "destroys", "replaces"]) {
          if (data.what_if_summary?.[key] !== preview.counts[key]) {
            errors.push({ file: relPath, message: `${key} does not match structured preview evidence` });
            inconsistent = true;
          }
        }
        if (preview.verdict === "BLOCKED" && deployGate !== "BLOCK") {
          errors.push({ file: relPath, message: "Structured preview contains blocking diagnostics" });
          inconsistent = true;
        }
        if ((preview.counts.unknown || preview.potentialChanges.length) && deployGate === "PROCEED") {
          errors.push({
            file: relPath,
            message: "Unknown or incomplete preview expansion cannot establish a PROCEED gate",
          });
          inconsistent = true;
        }
        if (reportedViolations !== preview.policy_violations) {
          errors.push({ file: relPath, message: "Policy violation count does not match structured preview diagnostics" });
          inconsistent = true;
        }
      }
      if (inconsistent) continue;
      if (!deployGate) {
        errors.push({ file: relPath, message: "schema v2 requires deploy_gate (PROCEED|BLOCK)" });
        continue;
      }
      if (!["PROCEED", "BLOCK"].includes(deployGate)) {
        errors.push({ file: relPath, message: `deploy_gate must be PROCEED or BLOCK, got: ${deployGate}` });
        continue;
      }
      if (!["CLEAN", "INFORMATIONAL", "BLOCKED", "FAILED"].includes(status)) {
        errors.push({ file: relPath, message: `status must be CLEAN|INFORMATIONAL|BLOCKED|FAILED, got: ${status}` });
        continue;
      }
      const isStale = envelopeStatus === "STALE";
      const invalidEnvelope = !["FRESH", "STALE"].includes(envelopeStatus);
      const invalidEvidence =
        invalidEnvelope ||
        !["NONE", "INFORMATIONAL", "BLOCKING"].includes(driftSeverity) ||
        !Array.isArray(data.policies_that_will_block_deploy) ||
        !Number.isSafeInteger(whatIfViolations) ||
        whatIfViolations < 0 ||
        (data.drift_signal?.accepted_by_residual_drift_policy !== undefined &&
          typeof data.drift_signal.accepted_by_residual_drift_policy !== "boolean");
      if (invalidEnvelope && (status !== "FAILED" || deployGate !== "BLOCK")) {
        errors.push({
          file: relPath,
          message: "Missing or invalid envelope evidence requires status=FAILED and deploy_gate=BLOCK",
        });
        continue;
      }
      const expectedStatus =
        status === "FAILED" || invalidEvidence
          ? "FAILED"
          : hasBlocker
            ? "BLOCKED"
            : isStale || (driftSeverity === "INFORMATIONAL" && !driftAccepted)
              ? "INFORMATIONAL"
              : "CLEAN";
      const expectedGate = ["FAILED", "BLOCKED"].includes(expectedStatus) || isStale ? "BLOCK" : "PROCEED";
      if (deployGate !== expectedGate || status !== expectedStatus) {
        errors.push({
          file: relPath,
          message:
            `deploy_gate=${deployGate}, status=${status} contradicts derivation rules ` +
            `(invalidEvidence=${invalidEvidence}, driftSeverity=${driftSeverity}, ` +
            `blockers=${blockers.length}, whatIfViolations=${whatIfViolations}, envelopeStatus=${envelopeStatus}); ` +
            `expected deploy_gate=${expectedGate}, status=${expectedStatus}`,
        });
        continue;
      }
      passed.push({ file: relPath, schema_version: schemaVersion, deploy_gate: deployGate, status });
      continue;
    }

    if (status === "BLOCKED" && !hasBlocker) {
      errors.push({
        file: relPath,
        message: "status=BLOCKED but no blocking policies and no what-if violations (the contract contradiction)",
      });
      continue;
    }
    if ((status === "CLEAN" || deployGate === "PROCEED") && hasBlocker) {
      errors.push({
        file: relPath,
        message: "legacy result says CLEAN/PROCEED but blocking policies or what-if violations are listed",
      });
      continue;
    }
    if (status === "DRIFT") {
      warnings.push({
        file: relPath,
        message:
          "legacy status=DRIFT (schema v1). Regenerate against policy-precheck-v2 so deploy_gate is set deterministically.",
      });
      continue;
    }
    if (!["CLEAN", "DRIFT", "BLOCKED", "FAILED"].includes(status)) {
      errors.push({ file: relPath, message: `legacy status must be CLEAN|DRIFT|BLOCKED|FAILED, got: ${status}` });
      continue;
    }
    passed.push({ file: relPath, schema_version: schemaVersion, deploy_gate: deployGate ?? null, status });
  }

  return {
    ok: errors.length === 0 && (!strict || warnings.length === 0),
    files: precheckFiles.map((f) => path.relative(workspaceRoot, f).split(path.sep).join("/")),
    passed,
    errors,
    warnings,
    errorCount: errors.length,
    warningCount: warnings.length,
  };
}

function runCli() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      strict: { type: "boolean" },
      preview: { type: "string" },
      "expected-ids": { type: "string" },
      "ignored-evidence": { type: "string" },
      tool: { type: "string", default: "bicep" },
      help: { type: "boolean" },
    },
  });
  const strict = values.strict;
  if (values.help) {
    console.log(
      "Usage: validate-policy-precheck.mjs [path-or-glob] [--strict] [--preview raw.json --expected-ids ids.json --tool bicep|terraform [--ignored-evidence bound.json]]",
    );
    process.exit(0);
  }
  const r = new Reporter("Policy Precheck Output Validator");
  r.header();
  const res = validatePolicyPrechecks({
    root: REPO_ROOT,
    patterns: positionals,
    strict,
    previewPath: values.preview ?? null,
    expectedIdsPath: values["expected-ids"] ?? null,
    ignoredEvidencePath: values["ignored-evidence"] ?? null,
    tool: values.tool ?? "bicep",
  });
  for (const p of res.passed) {
    r.tick();
    r.ok(p.file, `${p.schema_version} OK (deploy_gate=${p.deploy_gate}, status=${p.status})`);
  }
  for (const w of res.warnings) {
    r.tick();
    r.warn(w.file, w.message);
  }
  for (const e of res.errors) {
    r.tick();
    r.error(e.file, e.message);
  }
  console.log(
    `\n──────────────────────────────────────────────────\n` +
      `Checked: ${r.checked} | Errors: ${r.errors} | Warnings: ${r.warnings}\n`,
  );
  if (r.errors > 0) {
    console.error("❌ Policy precheck contract violations detected.");
    process.exit(1);
  }
  if (strict && r.warnings > 0) {
    console.error("❌ --strict: warnings present.");
    process.exit(1);
  }
  console.log("✅ Policy precheck outputs satisfy the contract.\n");
  process.exit(0);
}

if (
  !globalThis.__APEX_MCP_BUNDLED__ &&
  process.argv[1] &&
  path.basename(process.argv[1]) === "validate-policy-precheck.mjs" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runCli();
}
