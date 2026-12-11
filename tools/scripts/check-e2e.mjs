#!/usr/bin/env node
/**
 * Unified deterministic end-to-end verification runner for APEX vNext.
 *
 * Runs:
 *   1. `npm run test:all` (Phase 1, MCP typecheck, plugin build/validate, MCP tests, Phase 4 lifecycle, smoke install)
 *   2. `python -m pytest tools/apex-recall/tests -q` (all 14 apex-recall Python suites)
 *   3. `node --test tools/tests/e2e-harness.test.mjs` (E2E harness unit & advisory hook tests)
 *   4. Optional `--bicep-preview` -> `node tools/scripts/e2e-bicep-canary.mjs --mode preview` (zero cloud writes)
 *
 * Usage:
 *   node tools/scripts/check-e2e.mjs [--bicep-preview] [--report <path>] [--skip-smoke]
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { resolveSpawnCommand } from "./_lib/e2e-step-runner.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TAIL_LIMIT = 4000;

export function tailText(text, maxChars = TAIL_LIMIT) {
  const s = String(text ?? "");
  return s.length <= maxChars ? s : `... (truncated ${s.length - maxChars} chars)\n${s.slice(-maxChars)}`;
}

export function pythonExecutable() {
  if (process.env.APEX_PYTHON) return process.env.APEX_PYTHON;
  return process.platform === "win32" ? "python" : "python3";
}

export function npmExecutable() {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

export function classifyCheckFailure(stepId, combinedOutput) {
  const text = String(combinedOutput ?? "");
  if (
    /\b(TooManyRequests|Throttling|ServiceUnavailable|429|503|AADSTS|QuotaExceeded|SubscriptionNotFound|AuthorizationFailed|RequestDisallowedByPolicy)\b/i.test(
      text,
    )
  ) {
    return "azure_env";
  }
  // Execution, environment, missing-tool, or timeout failures are not code bugs to auto-patch.
  if (
    /\b(ENOENT|ETIMEDOUT|EPERM|EACCES|No module named|command not found|is not recognized as|not installed on PATH)\b/i.test(
      text,
    )
  ) {
    return "non_healable";
  }
  if (
    stepId === "bicep-preview" &&
    /\b(USER_INPUT_REQUIRED|timeout waiting for copilot|empty model response|rate limit)\b/i.test(text)
  ) {
    return "non_healable";
  }
  if (
    /\b(AssertionError|ERR_ASSERTION|ERR_MODULE_NOT_FOUND|SyntaxError|TypeError|ReferenceError|TS\d{4}|BCP\d{3}|Schema validation failed|validate_handoff|H2 order|validate:plugins|not ok \d+|FAILED\s+tools\/)\b/.test(
      text,
    )
  ) {
    return "code_or_prompt";
  }
  return "non_healable";
}

function runStep({ id, label, cmd, args, cwd, env = process.env, timeoutMs = 600_000 }) {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const resolved = resolveSpawnCommand(cmd, args);
  const res = spawnSync(resolved.cmd, resolved.args, {
    cwd,
    env,
    encoding: "utf8",
    shell: resolved.shell,
    windowsVerbatimArguments: resolved.windowsVerbatimArguments,
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 20 * 1024 * 1024,
  });
  const durationMs = Date.now() - t0;
  const ok = !res.error && res.status === 0;
  const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}${res.error ? `\n${res.error.message}` : ""}`.trim();
  return {
    id,
    label,
    command: `${cmd} ${args.join(" ")}`,
    startedAt,
    durationMs,
    exitCode: res.status ?? (res.error ? 1 : 0),
    ok,
    failureClass: ok ? null : classifyCheckFailure(id, combined),
    outputTail: tailText(combined),
  };
}

export function runCheckE2e({
  cwd = REPO_ROOT,
  env = process.env,
  bicepPreview = false,
  skipSmoke = false,
  reportPath = null,
} = {}) {
  const npm = npmExecutable();
  const py = env.APEX_PYTHON || pythonExecutable();
  const steps = [];

  if (skipSmoke) {
    for (const script of [
      "test:phase1",
      "typecheck:mcp",
      "build:plugins",
      "validate:plugins",
      "test:mcp",
      "test:phase4",
    ]) {
      steps.push({ id: "test-all", label: `npm run ${script}`, cmd: npm, args: ["run", script] });
    }
  } else {
    steps.push({ id: "test-all", label: "npm run test:all", cmd: npm, args: ["run", "test:all"] });
  }

  steps.push(
    {
      id: "recall-pytest",
      label: "pytest tools/apex-recall/tests",
      cmd: py,
      args: ["-m", "pytest", "tools/apex-recall/tests", "-q"],
      timeoutMs: 1_200_000,
    },
    {
      id: "e2e-harness-unit",
      label: "node --test tools/tests/e2e-harness.test.mjs",
      cmd: process.execPath,
      args: ["--test", "tools/tests/e2e-harness.test.mjs"],
    },
  );

  if (bicepPreview) {
    steps.push({
      id: "bicep-preview",
      label: "e2e-bicep-canary (--mode preview)",
      cmd: process.execPath,
      args: ["tools/scripts/e2e-bicep-canary.mjs", "--mode", "preview"],
      timeoutMs: 1_200_000,
    });
  }

  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const results = [];
  let failedStep = null;

  for (const step of steps) {
    const result = runStep({ ...step, cwd, env });
    results.push(result);
    if (!result.ok) {
      failedStep = result;
      break;
    }
  }

  const report = {
    schemaVersion: "apex-e2e-report-v1",
    ok: !failedStep,
    cwd,
    startedAt,
    durationMs: Date.now() - t0,
    failureClass: failedStep ? failedStep.failureClass : null,
    failedStepId: failedStep ? failedStep.id : null,
    steps: results,
  };

  if (reportPath) {
    const abs = path.resolve(reportPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  return report;
}

if (
  !globalThis.__APEX_MCP_BUNDLED__ &&
  process.argv[1] &&
  path.basename(process.argv[1]) === "check-e2e.mjs" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { values } = parseArgs({
    options: {
      "bicep-preview": { type: "boolean", default: false },
      "skip-smoke": { type: "boolean", default: false },
      report: { type: "string" },
    },
  });

  const report = runCheckE2e({
    bicepPreview: values["bicep-preview"],
    skipSmoke: values["skip-smoke"],
    reportPath: values.report ?? null,
  });

  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}
