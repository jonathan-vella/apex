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
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { resolveSpawnCommand } from "./_lib/e2e-step-runner.mjs";
import { parseTracksOption } from "./e2e-preview-parallel.mjs";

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
    (stepId === "bicep-preview" || stepId === "parallel-preview" || stepId === "bicep" || stepId === "terraform") &&
    /\b(USER_INPUT_REQUIRED|timeout waiting for copilot|empty model response|rate limit|process_cleanup_failed|timeout_exhausted)\b/i.test(
      text,
    )
  ) {
    return "non_healable";
  }
  if (
    /\b(AssertionError|ERR_ASSERTION|ERR_MODULE_NOT_FOUND|SyntaxError|TypeError|ReferenceError|TS\d{4}|BCP\d{3}|Schema validation failed|validate_handoff|H2 order|validate:plugins|not ok \d+|FAILED\s+(?:tools|plugins)\/|Canary Terraform static constraints failed|Compiled ARM template failed|Terraform handoff failed|static policy gate failed|sandbox scope gate|without valid completion receipt)\b/.test(
      text,
    )
  ) {
    return "code_or_prompt";
  }
  return "non_healable";
}

/**
 * Aggregates per-track preview outcomes fail-closed:
 * - Any `non_healable` track forces overall `non_healable` (0 repo edits).
 * - Otherwise, if any track is `code_or_prompt`, overall is `code_or_prompt` across all failing tracks.
 * - Otherwise, if all failing tracks are `azure_env`, overall is `azure_env`.
 */
export function aggregateTrackFailures(tracksMap = {}) {
  const failingTracks = [];
  for (const [trackName, info] of Object.entries(tracksMap || {})) {
    if (!info || info.ok) continue;
    const combined = `${info.error ?? ""}\n${info.outputTail ?? ""}`.trim();
    const fc = info.failureClass || classifyCheckFailure(trackName, combined);
    failingTracks.push({
      track: trackName,
      runId: info.runId ?? null,
      runDir: info.runDir ?? null,
      stateFile: info.stateFile ?? null,
      failedStepId: info.failedStepId ?? null,
      failureClass: fc,
      error: info.error ?? null,
      outputTail: tailText(combined),
    });
  }

  if (failingTracks.length === 0) {
    return { ok: true, failureClass: null, failingTracks: [] };
  }
  if (failingTracks.some((t) => t.failureClass === "non_healable")) {
    return { ok: false, failureClass: "non_healable", failingTracks };
  }
  if (failingTracks.some((t) => t.failureClass === "code_or_prompt")) {
    return { ok: false, failureClass: "code_or_prompt", failingTracks };
  }
  return { ok: false, failureClass: "azure_env", failingTracks };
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
  agentDriven = false,
  parallelPreview = false,
  tracks = null,
  skipSmoke = false,
  skipDeterministic = false,
  pluginDir = null,
  reportPath = null,
} = {}) {
  const npm = npmExecutable();
  const py = env.APEX_PYTHON || pythonExecutable();
  const steps = [];

  if (!skipDeterministic) {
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
        label: "pytest tools/apex-recall/tests + governance discovery",
        cmd: py,
        args: [
          "-m",
          "pytest",
          "tools/apex-recall/tests",
          "plugins/apex/skills/apex-azure-governance-discovery/scripts",
          "-q",
        ],
        timeoutMs: 1_200_000,
      },
      {
        id: "e2e-harness-unit",
        label: "node --test tools/tests/e2e-harness.test.mjs",
        cmd: process.execPath,
        args: ["--test", "tools/tests/e2e-harness.test.mjs"],
      },
    );
  }

  let parallelReportTemp = null;
  if (parallelPreview || agentDriven) {
    const selectedTracks = parseTracksOption(tracks);
    parallelReportTemp = path.join(os.tmpdir(), `apex-check-e2e-parallel-${Date.now().toString(36)}.json`);
    const parallelArgs = [
      "tools/scripts/e2e-preview-parallel.mjs",
      "--tracks",
      selectedTracks.join(","),
      "--skip-build",
      "--report",
      parallelReportTemp,
      ...(pluginDir ? ["--plugin-dir", pluginDir] : []),
    ];
    steps.push({
      id: "parallel-preview",
      label: `e2e-preview-parallel (--agent-driven --tracks ${selectedTracks.join(",")})`,
      cmd: process.execPath,
      args: parallelArgs,
      timeoutMs: 3_600_000,
    });
  } else if (bicepPreview) {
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
  let tracksSummary = null;
  let failingTracks = [];

  for (const step of steps) {
    const result = runStep({ ...step, cwd, env });
    if (step.id === "parallel-preview" && parallelReportTemp && fs.existsSync(parallelReportTemp)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(parallelReportTemp, "utf8"));
        tracksSummary = parsed?.tracks ?? null;
        if (tracksSummary) {
          const agg = aggregateTrackFailures(tracksSummary);
          failingTracks = agg.failingTracks;
          if (!result.ok) {
            result.failureClass = agg.failureClass || result.failureClass;
          }
          result.tracks = tracksSummary;
          result.timingTable = parsed?.timingTable ?? null;
        }
      } catch {
        // leave default classification
      } finally {
        try {
          fs.rmSync(parallelReportTemp, { force: true });
        } catch {
          // ignore
        }
      }
    }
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
    tracks: tracksSummary,
    failingTracks,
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
      "agent-driven": { type: "boolean", default: false },
      "parallel-preview": { type: "boolean", default: false },
      tracks: { type: "string" },
      "skip-smoke": { type: "boolean", default: false },
      "plugin-dir": { type: "string" },
      report: { type: "string" },
    },
  });

  const report = runCheckE2e({
    bicepPreview: values["bicep-preview"],
    agentDriven: values["agent-driven"],
    parallelPreview: values["parallel-preview"],
    tracks: values.tracks ?? null,
    skipSmoke: values["skip-smoke"],
    pluginDir: values["plugin-dir"] ?? null,
    reportPath: values.report ?? null,
  });

  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}
