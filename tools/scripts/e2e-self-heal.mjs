#!/usr/bin/env node
/**
 * Fail-closed, worktree-isolated self-healing E2E runner for APEX vNext.
 *
 * Contracts:
 * - Runs `check-e2e.mjs` (deterministic suite + optional `--bicep-preview`, zero cloud writes).
 * - Conservative failure classification: only `code_or_prompt` enters the repair loop.
 *   `azure_env` and `non_healable` never patch repository code.
 * - Global live-deployment budget = 1 (healing retries NEVER execute live Azure deployments).
 * - Bootstraps both Node dependency trees (`npm ci` + `apex-mcp`) and Python test env inside
 *   each isolated git worktree before invoking the repair agent.
 * - Scrubs `AZURE_*` / `ARM_*` / `AZD_*` credentials before invoking the repair agent.
 * - Fail-closed protected-path gate inspects `git status --porcelain=v1 -z` (staged, unstaged,
 *   untracked, renames, symlinks) and rejects ANY touch to protected test/schema/validator/07-deploy files.
 * - Opens a Draft PR (`gh pr create --draft`) on verified fixes; never pushes to `main` or auto-merges.
 *
 * Usage:
 *   node tools/scripts/e2e-self-heal.mjs [--bicep-preview] [--max-attempts 2]
 *     [--timeout-minutes 30] [--base main] [--keep-worktree] [--no-push]
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createImmutablePluginSnapshot, resolveSpawnCommand } from "./_lib/e2e-step-runner.mjs";
import { aggregateTrackFailures, npmExecutable, pythonExecutable, runCheckE2e } from "./check-e2e.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export const PROTECTED_PATH_RULES = [
  { label: "tools/tests/**", re: /^tools\/tests\// },
  { label: "tools/apex-recall/tests/**", re: /^tools\/apex-recall\/tests\// },
  { label: "tools/schemas/**", re: /^tools\/schemas\// },
  { label: "tools/scripts/validate-plugins.mjs", re: /^tools\/scripts\/validate-plugins\.mjs$/ },
  {
    label: "plugins/apex/com.github.copilot/agents/deploy.agent.md",
    re: /^plugins\/apex\/com\.github\.copilot\/agents\/(?:07-)?deploy\.agent\.md$/,
  },
];

export function parsePorcelainZ(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw ?? "");
  if (!text) return [];
  const tokens = text.split("\0");
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const status = token.slice(0, 2);
    const filePath = token.slice(3).replaceAll("\\", "/");
    entries.push({ status, path: filePath });
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      const origPath = (tokens[++i] ?? "").replaceAll("\\", "/");
      if (origPath) entries.push({ status, path: origPath });
    }
  }
  return entries;
}

export function validateProtectedPaths(entries, { worktreeDir = null } = {}) {
  const violations = [];
  for (const entry of entries) {
    const rel = String(entry?.path ?? entry).replaceAll("\\", "/").replace(/^\.\/+/, "");
    for (const rule of PROTECTED_PATH_RULES) {
      if (rule.re.test(rel)) {
        violations.push({ path: rel, reason: `Protected path modified (${rule.label})` });
        break;
      }
    }
    if (worktreeDir) {
      const full = path.join(worktreeDir, rel);
      try {
        if (fs.existsSync(full) && fs.lstatSync(full).isSymbolicLink()) {
          violations.push({ path: rel, reason: "Symlink created or modified by repair agent" });
        }
      } catch {
        // ignore stat races on deleted files
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

export function parseNameStatusZ(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw ?? "");
  if (!text) return [];
  const tokens = text.split("\0");
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i];
    if (!status) continue;
    const p1 = (tokens[++i] ?? "").replaceAll("\\", "/");
    if (p1) entries.push({ status, path: p1 });
    if (/^[RC]/.test(status)) {
      const p2 = (tokens[++i] ?? "").replaceAll("\\", "/");
      if (p2) entries.push({ status, path: p2 });
    }
  }
  return entries;
}

export function scrubAzureEnv(baseEnv = process.env, { isolatedAzureConfigDir = null } = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (/^(AZURE_|ARM_|AZD_|MSI_|IDENTITY_)/i.test(k)) continue;
    clean[k] = v;
  }
  if (isolatedAzureConfigDir) {
    fs.mkdirSync(isolatedAzureConfigDir, { recursive: true });
    clean.AZURE_CONFIG_DIR = isolatedAzureConfigDir;
  }
  return clean;
}

/**
 * Scrubbed environment for the repair agent: zero Azure/ARM/AZD/MSI credentials
 * and isolated empty AZURE_CONFIG_DIR.
 */
export function buildRepairEnv(baseEnv = process.env, { isolatedAzureConfigDir = null, venvPython = null } = {}) {
  const env = scrubAzureEnv(baseEnv, { isolatedAzureConfigDir });
  if (venvPython) env.APEX_PYTHON = venvPython;
  return env;
}

/**
 * Isolated verification environment: preserves read-only AZURE_CONFIG_DIR for
 * preview Azure Policy discovery while stripping ARM_/AZD_/MSI_/IDENTITY_ and
 * isolating XDG_STATE_HOME, PLUGIN_DATA, and pricing cache directories.
 */
export function buildVerifyEnv(
  baseEnv = process.env,
  { venvPython = null, isolatedXdgState = null, isolatedPluginData = null, isolatedPricingCache = null } = {},
) {
  const env = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (/^(ARM_|AZD_|MSI_|IDENTITY_)/i.test(k)) continue;
    if (/^AZURE_/i.test(k) && k.toUpperCase() !== "AZURE_CONFIG_DIR") continue;
    env[k] = v;
  }
  if (venvPython) env.APEX_PYTHON = venvPython;
  if (isolatedXdgState) {
    fs.mkdirSync(isolatedXdgState, { recursive: true });
    env.XDG_STATE_HOME = isolatedXdgState;
  }
  if (isolatedPluginData) {
    fs.mkdirSync(isolatedPluginData, { recursive: true });
    env.APEX_PLUGIN_DATA = isolatedPluginData;
    env.PLUGIN_DATA = isolatedPluginData;
  }
  if (isolatedPricingCache) {
    fs.mkdirSync(isolatedPricingCache, { recursive: true });
    env.APEX_PRICING_CACHE_DIR = isolatedPricingCache;
  }
  return env;
}

export function classifyHealEligibility(report) {
  if (!report || report.ok) return { eligible: false, failureClass: null, transientRetry: false, failingTracks: [] };

  // Fail-closed dual-track aggregation when structured per-track results are present
  if (report.tracks && typeof report.tracks === "object") {
    const agg = aggregateTrackFailures(report.tracks);
    if (!agg.ok) {
      if (agg.failureClass === "non_healable") {
        return { eligible: false, failureClass: "non_healable", transientRetry: false, failingTracks: agg.failingTracks };
      }
      if (agg.failureClass === "azure_env") {
        const transient = agg.failingTracks.some((t) =>
          /\b(429|503|TooManyRequests|Throttling|ServiceUnavailable)\b/i.test(t.outputTail ?? ""),
        );
        return { eligible: false, failureClass: "azure_env", transientRetry: transient, failingTracks: agg.failingTracks };
      }
      return { eligible: true, failureClass: "code_or_prompt", transientRetry: false, failingTracks: agg.failingTracks };
    }
  }

  const fc = report.failureClass || "non_healable";
  if (fc === "azure_env") {
    const failed = (report.steps || []).find((s) => !s.ok);
    const transient = /\b(429|503|TooManyRequests|Throttling|ServiceUnavailable)\b/i.test(failed?.outputTail ?? "");
    return { eligible: false, failureClass: "azure_env", transientRetry: transient, failingTracks: report.failingTracks || [] };
  }
  if (fc === "code_or_prompt") {
    return { eligible: true, failureClass: "code_or_prompt", transientRetry: false, failingTracks: report.failingTracks || [] };
  }
  return { eligible: false, failureClass: "non_healable", transientRetry: false, failingTracks: report.failingTracks || [] };
}

/**
 * Executes Gate A -> Gate B -> Gate C verification after a repair attempt.
 * Supports injectable gate runners for deterministic unit testing.
 */
export function runVerificationGates({
  worktreeDir,
  verifyEnv,
  failingTracks = [],
  tracks = null,
  agentDriven = false,
  bicepPreview = false,
  diagDir,
  attempt = 1,
  runGateA = null,
  runGateB = null,
  runGateC = null,
}) {
  const gateHistory = [];

  // Gate A: Deterministic T0 (test:all + pytest recall+governance + e2e-harness.test.mjs)
  const gateAReport = runGateA
    ? runGateA({ worktreeDir, verifyEnv, attempt })
    : runCheckE2e({
        cwd: worktreeDir,
        env: verifyEnv,
        bicepPreview: !agentDriven && bicepPreview,
        agentDriven: false,
        parallelPreview: false,
        reportPath: path.join(diagDir, `attempt-${attempt}-gate-a.json`),
      });
  gateHistory.push({ gate: "A", ok: Boolean(gateAReport?.ok), failedStepId: gateAReport?.failedStepId ?? null });
  if (!gateAReport?.ok) {
    return { ok: false, failedGate: "A", report: gateAReport, gateHistory };
  }

  if (!agentDriven) {
    return { ok: true, failedGate: null, report: gateAReport, gateHistory };
  }

  // Create immutable snapshot of the freshly rebuilt candidate plugin from Gate A
  let candidateSnapshot = null;
  if (!runGateB || !runGateC) {
    const builtDir = path.join(worktreeDir, "dist", "plugins");
    const snap = createImmutablePluginSnapshot(builtDir, path.join(diagDir, `attempt-${attempt}-plugin-snap`));
    candidateSnapshot = snap.snapshotDir;
  }

  // Gate B: Fast resume at Step K for EVERY failing track with verified candidate plugin digest
  const resumableTracks = (failingTracks || []).filter((t) => t?.runId && t?.failedStepId);
  if (resumableTracks.length > 0) {
    const gateBResults = {};
    for (const ft of resumableTracks) {
      const res = runGateB
        ? runGateB({ trackInfo: ft, candidateSnapshot, worktreeDir, verifyEnv, attempt })
        : (() => {
            const script =
              ft.track === "terraform"
                ? path.join(worktreeDir, "tools", "scripts", "e2e-terraform-canary.mjs")
                : path.join(worktreeDir, "tools", "scripts", "e2e-bicep-canary.mjs");
            const trackReport = path.join(diagDir, `attempt-${attempt}-gate-b-${ft.track}.json`);
            const cmdRes = runCmd(
              process.execPath,
              [
                script,
                "--mode",
                "preview",
                "--agent-driven",
                "--skip-build",
                "--plugin-dir",
                candidateSnapshot,
                "--resume",
                ft.runId,
                "--from-step",
                ft.failedStepId,
                "--report",
                trackReport,
              ],
              { cwd: worktreeDir, env: verifyEnv, timeoutMs: 1_800_000, allowFail: true },
            );
            let parsed = null;
            if (fs.existsSync(trackReport)) {
              try {
                parsed = JSON.parse(fs.readFileSync(trackReport, "utf8"));
              } catch {
                parsed = null;
              }
            }
            return {
              track: ft.track,
              ok: Boolean(cmdRes.ok && parsed?.ok),
              runId: ft.runId,
              failedStepId: parsed?.failedStepId ?? ft.failedStepId,
              error: parsed?.error ?? (cmdRes.ok ? null : cmdRes.stderr || cmdRes.stdout),
              outputTail: `${cmdRes.stdout ?? ""}\n${cmdRes.stderr ?? ""}`.slice(-4000),
            };
          })();
      gateBResults[ft.track] = res;
    }

    const gateBAgg = aggregateTrackFailures(gateBResults);
    gateHistory.push({
      gate: "B",
      ok: gateBAgg.ok,
      tracks: Object.fromEntries(Object.entries(gateBResults).map(([k, v]) => [k, Boolean(v?.ok)])),
    });
    if (!gateBAgg.ok) {
      const gateBReport = {
        schemaVersion: "apex-e2e-report-v1",
        ok: false,
        failedStepId: "gate-b-resume",
        failureClass: gateBAgg.failureClass,
        tracks: gateBResults,
        failingTracks: gateBAgg.failingTracks,
        steps: [
          {
            id: "gate-b-resume",
            label: `Gate B fast-resume (${resumableTracks.map((t) => `${t.track}@${t.failedStepId}`).join(", ")})`,
            ok: false,
            failureClass: gateBAgg.failureClass,
            outputTail: gateBAgg.failingTracks.map((t) => `[${t.track}] ${t.error || t.outputTail}`).join("\n\n"),
          },
        ],
      };
      return { ok: false, failedGate: "B", report: gateBReport, gateHistory };
    }
  }

  // Gate C: Clean full-workflow confirmation from scratch across all configured tracks
  const gateCReport = runGateC
    ? runGateC({ candidateSnapshot, worktreeDir, verifyEnv, tracks, attempt })
    : runCheckE2e({
        cwd: worktreeDir,
        env: verifyEnv,
        skipDeterministic: true,
        agentDriven: true,
        parallelPreview: true,
        tracks,
        pluginDir: candidateSnapshot,
        reportPath: path.join(diagDir, `attempt-${attempt}-gate-c.json`),
      });
  gateHistory.push({ gate: "C", ok: Boolean(gateCReport?.ok), failedStepId: gateCReport?.failedStepId ?? null });
  if (!gateCReport?.ok) {
    return { ok: false, failedGate: "C", report: gateCReport, gateHistory };
  }

  return { ok: true, failedGate: null, report: gateCReport, gateHistory };
}

function runCmd(cmd, args, { cwd = REPO_ROOT, env = process.env, timeoutMs = 300_000, allowFail = false } = {}) {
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
  const ok = !res.error && res.status === 0;
  if (!ok && !allowFail) {
    throw new Error(
      `${cmd} ${args.join(" ")} failed (exit ${res.status}):\n${res.stdout ?? ""}\n${res.stderr ?? ""}${res.error ? `\n${res.error.message}` : ""}`,
    );
  }
  return { ok, status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function preflightGitAndGh({ baseBranch, branchName, noPush }) {
  const remote = runCmd("git", ["remote", "get-url", "origin"], { allowFail: true });
  if (!noPush && !remote.ok) {
    throw new Error("Git remote 'origin' is not configured.");
  }
  const baseExists = runCmd("git", ["rev-parse", "--verify", baseBranch], { allowFail: true });
  if (!baseExists.ok) {
    throw new Error(`Base branch "${baseBranch}" not found locally.`);
  }
  const branchExists = runCmd("git", ["rev-parse", "--verify", branchName], { allowFail: true });
  if (branchExists.ok) {
    throw new Error(`Autofix branch "${branchName}" already exists.`);
  }
  if (!noPush) {
    const ghAuth = runCmd("gh", ["auth", "status"], { allowFail: true, timeoutMs: 20_000 });
    if (!ghAuth.ok) {
      throw new Error(`GitHub CLI is not authenticated:\n${ghAuth.stderr || ghAuth.stdout}`);
    }
  }
}

function bootstrapWorktreeDeps(worktreeDir) {
  const npm = npmExecutable();
  const py = pythonExecutable();
  runCmd(npm, ["ci"], { cwd: worktreeDir, timeoutMs: 300_000 });
  runCmd(npm, ["--prefix", "tools/mcp-servers/apex-mcp", "ci"], { cwd: worktreeDir, timeoutMs: 300_000 });

  // Create a worktree-local Python venv so editable install NEVER mutates the caller's environment
  const venvDir = path.join(worktreeDir, ".venv-e2e");
  runCmd(py, ["-m", "venv", venvDir], { cwd: worktreeDir, timeoutMs: 120_000 });
  const venvPython =
    process.platform === "win32"
      ? path.join(venvDir, "Scripts", "python.exe")
      : path.join(venvDir, "bin", "python");
  runCmd(venvPython, ["-m", "pip", "install", "--quiet", "pytest", "openpyxl", "matplotlib"], {
    cwd: worktreeDir,
    timeoutMs: 180_000,
  });
  runCmd(venvPython, ["-m", "pip", "install", "--quiet", "-e", "tools/apex-recall"], {
    cwd: worktreeDir,
    timeoutMs: 120_000,
  });
  return venvPython;
}

function collectAllChangesAgainstCommit(worktreeDir, preAgentSha) {
  const diffRes = spawnSync("git", ["diff", "--name-status", "-z", preAgentSha], {
    cwd: worktreeDir,
    windowsHide: true,
  });
  const statusRes = spawnSync("git", ["status", "--porcelain=v1", "-z"], {
    cwd: worktreeDir,
    windowsHide: true,
  });
  const committedAndWorking = parseNameStatusZ(diffRes.stdout);
  const statusEntries = parsePorcelainZ(statusRes.stdout);
  // Ignore the worktree-local Python venv directory
  return [...committedAndWorking, ...statusEntries].filter((e) => !e.path.startsWith(".venv-e2e/"));
}

function writeDiagnosticBundle(diagDir, payload) {
  fs.mkdirSync(diagDir, { recursive: true });
  const file = path.join(diagDir, "diagnostic-report.json");
  fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return file;
}

export function runSelfHeal({
  bicepPreview = false,
  agentDriven = false,
  tracks = null,
  maxAttempts = 2,
  timeoutMinutes = null,
  baseBranch = "main",
  keepWorktree = false,
  noPush = false,
} = {}) {
  const effectiveTimeoutMinutes =
    Number.isFinite(timeoutMinutes) && timeoutMinutes > 0 ? timeoutMinutes : agentDriven ? 90 : 30;
  const runId = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const deadline = Date.now() + effectiveTimeoutMinutes * 60 * 1000;
  const diagDir = path.join(os.tmpdir(), "apex-e2e-heal", `run-${runId}`);

  let initialReport = runCheckE2e({
    cwd: REPO_ROOT,
    bicepPreview,
    agentDriven,
    parallelPreview: agentDriven,
    tracks,
    reportPath: path.join(diagDir, "initial-report.json"),
  });

  if (initialReport.ok) {
    return { ok: true, healed: false, runId, message: "All E2E checks already passing." };
  }

  let eligibility = classifyHealEligibility(initialReport);
  if (eligibility.transientRetry) {
    initialReport = runCheckE2e({
      cwd: REPO_ROOT,
      bicepPreview,
      agentDriven,
      parallelPreview: agentDriven,
      tracks,
      reportPath: path.join(diagDir, "transient-retry-report.json"),
    });
    if (initialReport.ok) {
      return { ok: true, healed: false, runId, message: "Transient azure_env failure cleared on retry." };
    }
    eligibility = classifyHealEligibility(initialReport);
  }

  if (!eligibility.eligible) {
    const diagFile = writeDiagnosticBundle(diagDir, { runId, eligibility, initialReport });
    return {
      ok: false,
      healed: false,
      runId,
      failureClass: eligibility.failureClass,
      failingTracks: eligibility.failingTracks,
      diagnosticFile: diagFile,
      message: `Failure classified as ${eligibility.failureClass}; repository code was not modified.`,
    };
  }

  const branchName = `autofix/e2e-${runId}`;
  preflightGitAndGh({ baseBranch, branchName, noPush });

  // Seed worktree from the actual failing HEAD revision (fail fast if dirty so we never repair stale code)
  const dirtyStatus = spawnSync("git", ["status", "--porcelain=v1", "-z"], { cwd: REPO_ROOT, windowsHide: true });
  if (parsePorcelainZ(dirtyStatus.stdout).length > 0) {
    throw new Error(
      "Current checkout has uncommitted changes. Commit or stash them before running e2e:heal so the worktree matches the failing revision.",
    );
  }
  const failingHeadSha = runCmd("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT }).stdout.trim();

  const worktreeDir = path.join(os.tmpdir(), "apex-e2e-heal", `wt-${runId}`);
  const isolatedAzDir = path.join(diagDir, "isolated-azure-config");
  const verifyXdgState = path.join(diagDir, "verify-xdg-state");
  const verifyPluginData = path.join(diagDir, "verify-plugin-data");
  const verifyPricingCache = path.join(diagDir, "verify-pricing-cache");
  let worktreeCreated = false;
  let preserveWorktree = keepWorktree;
  let healed = false;
  let prUrl = null;
  let lastReport = initialReport;
  let currentFailingTracks = eligibility.failingTracks || initialReport.failingTracks || [];
  const attempts = [];

  try {
    runCmd("git", ["worktree", "add", "-b", branchName, worktreeDir, failingHeadSha], { cwd: REPO_ROOT });
    worktreeCreated = true;
    const venvPython = bootstrapWorktreeDeps(worktreeDir);

    // Strictly separate scrubbed repairEnv (no Azure creds) from isolated read-only verifyEnv
    const repairEnv = buildRepairEnv(process.env, { isolatedAzureConfigDir: isolatedAzDir, venvPython });
    const verifyEnv = buildVerifyEnv(process.env, {
      venvPython,
      isolatedXdgState: verifyXdgState,
      isolatedPluginData: verifyPluginData,
      isolatedPricingCache: verifyPricingCache,
    });
    const cappedAttempts = Math.min(Math.max(1, maxAttempts), 3);

    for (let attempt = 1; attempt <= cappedAttempts; attempt++) {
      if (Date.now() > deadline) {
        throw new Error(`Self-heal wall-clock budget (${effectiveTimeoutMinutes}m) exceeded.`);
      }

      const preAgentSha = runCmd("git", ["rev-parse", "HEAD"], { cwd: worktreeDir }).stdout.trim();
      const failedStep = (lastReport.steps || []).find((s) => !s.ok);
      const trackDetails =
        currentFailingTracks.length > 0
          ? currentFailingTracks
              .map(
                (t) =>
                  `- Track ${t.track} (step=${t.failedStepId ?? "unknown"}, class=${t.failureClass}): ${t.error || t.outputTail}`,
              )
              .join("\n")
          : null;
      const prompt = [
        `Fix the failing APEX vNext E2E check in ${worktreeDir}.`,
        `Failing step: ${failedStep?.label || lastReport.failedStepId}`,
        `Command: ${failedStep?.command || "npm run check:e2e"}`,
        ...(trackDetails ? [`Failing track summary:\n${trackDetails}`] : []),
        `Output tail:\n${failedStep?.outputTail || ""}`,
        `Rules:`,
        `- Make a minimal, surgical root-cause fix.`,
        `- NEVER modify tools/tests/**, tools/apex-recall/tests/**, tools/schemas/**, tools/scripts/validate-plugins.mjs, or plugins/apex/com.github.copilot/agents/deploy.agent.md.`,
        `- Do not run git commit, git push, or any cloud/Azure write commands.`,
      ].join("\n\n");

      runCmd(
        "copilot",
        ["-p", prompt, "--allow-tool", "read", "--allow-tool", "edit", "--allow-tool", "write", "--allow-tool", "search"],
        {
          cwd: worktreeDir,
          env: repairEnv,
          timeoutMs: Math.max(60_000, Math.min(600_000, deadline - Date.now())),
          allowFail: true,
        },
      );

      // Inspect BOTH committed diff against immutable preAgentSha AND working-tree/untracked changes
      const changedEntries = collectAllChangesAgainstCommit(worktreeDir, preAgentSha);
      const protectedCheck = validateProtectedPaths(changedEntries, { worktreeDir });
      if (!protectedCheck.ok) {
        runCmd("git", ["reset", "--hard", preAgentSha], { cwd: worktreeDir });
        runCmd("git", ["clean", "-fd", "-e", ".venv-e2e"], { cwd: worktreeDir });
        attempts.push({
          attempt,
          ok: false,
          reason: "protected-path-violation",
          violations: protectedCheck.violations,
        });
        continue;
      }

      if (changedEntries.length === 0) {
        attempts.push({ attempt, ok: false, reason: "no-changes-produced" });
        continue;
      }

      // Verify via Gate A -> Gate B -> Gate C under isolated read-only verifyEnv
      const gateResult = runVerificationGates({
        worktreeDir,
        verifyEnv,
        failingTracks: currentFailingTracks,
        tracks,
        agentDriven,
        bicepPreview,
        diagDir,
        attempt,
      });
      lastReport = gateResult.report;
      attempts.push({
        attempt,
        ok: gateResult.ok,
        failedGate: gateResult.failedGate,
        gateHistory: gateResult.gateHistory,
        changedFiles: changedEntries.map((e) => e.path),
      });

      if (gateResult.ok) {
        healed = true;
        break;
      }

      // Reclassify after verification; stop immediately if the new failure is not code_or_prompt
      const nextEligibility = classifyHealEligibility(lastReport);
      if (nextEligibility.failingTracks?.length > 0) {
        currentFailingTracks = nextEligibility.failingTracks;
      }
      if (!nextEligibility.eligible) {
        attempts.push({
          attempt,
          ok: false,
          reason: `reclassified-${nextEligibility.failureClass}`,
        });
        break;
      }
    }

    if (healed) {
      // Final fail-closed protected-path recheck against failingHeadSha right before commit/push
      const finalChanges = collectAllChangesAgainstCommit(worktreeDir, failingHeadSha);
      const finalProtectedCheck = validateProtectedPaths(finalChanges, { worktreeDir });
      if (!finalProtectedCheck.ok) {
        throw new Error(
          `Final protected-path gate blocked commit: ${finalProtectedCheck.violations.map((v) => v.path).join(", ")}`,
        );
      }

      // Stage only repo files (exclude worktree-local .venv-e2e)
      const untrackedOrModified = parsePorcelainZ(
        spawnSync("git", ["status", "--porcelain=v1", "-z"], { cwd: worktreeDir, windowsHide: true }).stdout,
      ).filter((e) => !e.path.startsWith(".venv-e2e/"));
      if (untrackedOrModified.length > 0) {
        runCmd("git", ["add", "--", ...untrackedOrModified.map((e) => e.path)], { cwd: worktreeDir });
        runCmd(
          "git",
          [
            "commit",
            "-m",
            `fix(e2e): auto-heal ${initialReport.failedStepId || "check-e2e"} failure\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`,
          ],
          { cwd: worktreeDir },
        );
      }

      if (!noPush) {
        const pushRes = runCmd("git", ["push", "-u", "origin", branchName], {
          cwd: worktreeDir,
          allowFail: true,
        });
        if (!pushRes.ok) {
          preserveWorktree = true;
          const diagFile = writeDiagnosticBundle(diagDir, {
            runId,
            healed: true,
            branchName,
            worktreeDir,
            pushError: pushRes.stderr || pushRes.stdout,
            recovery: `cd "${worktreeDir}" && git push -u origin ${branchName} && gh pr create --draft --base ${baseBranch}`,
          });
          return {
            ok: false,
            healed: true,
            branchName,
            worktreeDir,
            diagnosticFile: diagFile,
            message: "Fix verified locally, but git push failed. Worktree preserved.",
          };
        }

        const prBody = [
          `## Automated E2E Self-Heal (Draft)`,
          `- **Run ID:** \`${runId}\``,
          `- **Failed step:** \`${initialReport.failedStepId}\``,
          `- **Verification:** \`check-e2e.mjs${bicepPreview ? " --bicep-preview" : ""}\` passed in isolated worktree.`,
          `- **Protected-path gate:** Verified zero edits to tests, schemas, \`validate-plugins.mjs\`, or \`deploy.agent.md\`.`,
          ``,
          `> Draft PR — review and cross-OS CI required before merging.`,
        ].join("\n");

        const prRes = runCmd(
          "gh",
          [
            "pr",
            "create",
            "--draft",
            "--base",
            baseBranch,
            "--head",
            branchName,
            "--title",
            `fix(e2e): auto-heal ${initialReport.failedStepId || "check-e2e"} failure`,
            "--body",
            prBody,
          ],
          { cwd: worktreeDir, allowFail: true },
        );
        if (!prRes.ok) {
          preserveWorktree = true;
          const diagFile = writeDiagnosticBundle(diagDir, {
            runId,
            healed: true,
            branchName,
            worktreeDir,
            prError: prRes.stderr || prRes.stdout,
            recovery: `gh pr create --draft --base ${baseBranch} --head ${branchName}`,
          });
          return {
            ok: false,
            healed: true,
            branchName,
            worktreeDir,
            diagnosticFile: diagFile,
            message: "Fix pushed, but Draft PR creation failed. Worktree preserved.",
          };
        }
        prUrl = prRes.stdout.trim();
      } else {
        preserveWorktree = true;
      }
    }
  } finally {
    if (worktreeCreated && !preserveWorktree) {
      runCmd("git", ["worktree", "remove", "--force", worktreeDir], { cwd: REPO_ROOT, allowFail: true });
      if (!healed) {
        runCmd("git", ["branch", "-D", branchName], { cwd: REPO_ROOT, allowFail: true });
      }
    }
  }

  const diagFile = writeDiagnosticBundle(diagDir, { runId, healed, branchName, prUrl, attempts, lastReport });
  return {
    ok: healed,
    healed,
    runId,
    branchName: healed ? branchName : null,
    prUrl,
    attempts,
    diagnosticFile: diagFile,
  };
}

if (
  !globalThis.__APEX_MCP_BUNDLED__ &&
  process.argv[1] &&
  path.basename(process.argv[1]) === "e2e-self-heal.mjs" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { values } = parseArgs({
    options: {
      "bicep-preview": { type: "boolean", default: false },
      "agent-driven": { type: "boolean", default: false },
      tracks: { type: "string" },
      "max-attempts": { type: "string", default: "2" },
      "timeout-minutes": { type: "string" },
      base: { type: "string", default: "main" },
      "keep-worktree": { type: "boolean", default: false },
      "no-push": { type: "boolean", default: false },
    },
  });

  try {
    const result = runSelfHeal({
      bicepPreview: values["bicep-preview"],
      agentDriven: values["agent-driven"],
      tracks: values.tracks ?? null,
      maxAttempts: Number(values["max-attempts"]),
      timeoutMinutes: values["timeout-minutes"] ? Number(values["timeout-minutes"]) : null,
      baseBranch: values.base,
      keepWorktree: values["keep-worktree"],
      noPush: values["no-push"],
    });
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
    process.exit(1);
  }
}
