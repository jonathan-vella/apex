#!/usr/bin/env node
/**
 * Parallel full-workflow agent-driven preview runner (Bicep + Terraform).
 *
 * Builds `dist/plugins` once into an immutable temp snapshot with verified digest,
 * runs Bicep and Terraform `--mode preview --agent-driven --skip-build --plugin-dir <snapshot>`
 * concurrently, asserts completed agent-driven step receipts, emits structured per-track
 * results + a combined timing table, and preserves failing run directories.
 *
 * Usage:
 *   node tools/scripts/e2e-preview-parallel.mjs [--tracks bicep,terraform] [--region swedencentral]
 *     [--plugin-dir <dir>] [--skip-build] [--report <path>] [--keep-workspace]
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  CANARY_STEPS,
  createImmutablePluginSnapshot,
  formatStepTimingTable,
  resolveSpawnCommand,
  runProcessTreeSafe,
  verifyPluginDirectoryDigest,
} from "./_lib/e2e-step-runner.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BUILT_PLUGINS_DIR = path.join(REPO_ROOT, "dist", "plugins");
const DEFAULT_TRACKS = ["bicep", "terraform"];
const VALID_TRACKS = new Set(DEFAULT_TRACKS);

export function parseTracksOption(raw) {
  if (!raw) return [...DEFAULT_TRACKS];
  const list = (Array.isArray(raw) ? raw : String(raw).split(","))
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (list.length === 0) return [...DEFAULT_TRACKS];
  for (const t of list) {
    if (!VALID_TRACKS.has(t)) {
      throw new Error(`Invalid track "${t}". Expected bicep, terraform, or bicep,terraform.`);
    }
  }
  return [...new Set(list)];
}

export function assertAgentDrivenReceipts(trackReport, trackName) {
  if (!trackReport || trackReport.ok !== true) {
    return { ok: false, reason: trackReport?.error || `${trackName} track failed` };
  }
  if (trackReport.agentDriven !== true) {
    return { ok: false, reason: `${trackName} track did not execute in --agent-driven mode` };
  }
  const steps = trackReport.steps;
  if (!steps || typeof steps !== "object") {
    return { ok: false, reason: `${trackName} track missing agent-driven step receipts` };
  }
  for (const step of CANARY_STEPS) {
    const rep = steps[step.id];
    if (!rep || rep.ok !== true) {
      return {
        ok: false,
        reason: `${trackName} track missing completed receipt for Step ${step.id} (${step.label})`,
      };
    }
  }
  return { ok: true, reason: null };
}

function runBuildPlugins(cwd, env) {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const resolved = resolveSpawnCommand(npm, ["run", "build:plugins"]);
  const res = spawnSync(resolved.cmd, resolved.args, {
    cwd,
    env,
    encoding: "utf8",
    shell: resolved.shell,
    windowsVerbatimArguments: resolved.windowsVerbatimArguments,
    windowsHide: true,
    timeout: 180_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  if (res.error || res.status !== 0) {
    throw new Error(
      `npm run build:plugins failed (exit ${res.status}):\n${res.stdout ?? ""}\n${res.stderr ?? ""}${res.error ? `\n${res.error.message}` : ""}`,
    );
  }
}

export async function runParallelPreview({
  cwd = REPO_ROOT,
  env = process.env,
  tracks = DEFAULT_TRACKS,
  region = "swedencentral",
  pluginDir = null,
  skipBuild = false,
  keepWorkspace = false,
  reportPath = null,
  timeoutMs = 60 * 60 * 1000,
} = {}) {
  const selectedTracks = parseTracksOption(tracks);
  const runId = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const workDir = path.join(os.tmpdir(), "apex-e2e-parallel", `run-${runId}`);
  fs.mkdirSync(workDir, { recursive: true });

  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  let snapshotDir = null;
  let pluginDigest = null;
  let createdSnapshot = false;

  try {
    if (pluginDir) {
      const verified = verifyPluginDirectoryDigest(pluginDir);
      snapshotDir = fs.realpathSync(path.resolve(pluginDir));
      pluginDigest = verified.sha256;
    } else {
      const builtDir = path.join(cwd, "dist", "plugins");
      if (!skipBuild) {
        runBuildPlugins(cwd, env);
      }
      const snap = createImmutablePluginSnapshot(builtDir, path.join(workDir, "plugin-snapshot"));
      snapshotDir = snap.snapshotDir;
      pluginDigest = snap.sha256;
      createdSnapshot = true;
    }

    const trackPromises = selectedTracks.map(async (track) => {
      const script =
        track === "terraform"
          ? path.join(cwd, "tools", "scripts", "e2e-terraform-canary.mjs")
          : path.join(cwd, "tools", "scripts", "e2e-bicep-canary.mjs");
      const trackReportFile = path.join(workDir, `${track}-report.json`);
      const args = [
        script,
        "--mode",
        "preview",
        "--agent-driven",
        "--skip-build",
        "--region",
        region,
        "--plugin-dir",
        snapshotDir,
        "--report",
        trackReportFile,
        ...(keepWorkspace ? ["--keep-workspace"] : []),
      ];

      const trackStart = Date.now();
      const res = await runProcessTreeSafe(process.execPath, args, {
        cwd,
        env,
        timeoutMs,
      });
      const durationMs = Date.now() - trackStart;

      let parsedReport = null;
      if (fs.existsSync(trackReportFile)) {
        try {
          parsedReport = JSON.parse(fs.readFileSync(trackReportFile, "utf8"));
        } catch {
          parsedReport = null;
        }
      }

      const combinedOutput = `${res.stdout ?? ""}\n${res.stderr ?? ""}${res.error ? `\n${res.error.message}` : ""}`.trim();
      const receiptCheck = res.ok
        ? assertAgentDrivenReceipts(parsedReport, track)
        : { ok: false, reason: parsedReport?.error || `Exit ${res.status}` };

      const ok = Boolean(res.ok && receiptCheck.ok);
      return [
        track,
        {
          track,
          ok,
          exitCode: res.status ?? (ok ? 0 : 1),
          durationMs,
          runId: parsedReport?.runId ?? null,
          runDir: parsedReport?.runDir ?? null,
          stateFile: parsedReport?.stateFile ?? null,
          failedStepId: parsedReport?.failedStepId ?? null,
          pluginDigest: parsedReport?.pluginDigest ?? pluginDigest,
          installedPluginDigest: parsedReport?.installedPluginDigest ?? null,
          steps: parsedReport?.steps ?? null,
          error: ok ? null : receiptCheck.reason,
          outputTail: combinedOutput.slice(-4000),
        },
      ];
    });

    const entries = await Promise.all(trackPromises);
    const tracksMap = Object.fromEntries(entries);
    const allOk = Object.values(tracksMap).every((t) => t.ok);
    const totalDurationMs = Date.now() - t0;

    const timingTable = formatStepTimingTable(
      selectedTracks.map((t) => ({
        track: t,
        steps: tracksMap[t]?.steps || {},
        durationMs: tracksMap[t]?.durationMs ?? 0,
      })),
    );

    const summary = {
      schemaVersion: "apex-e2e-parallel-preview-v1",
      ok: allOk,
      runId,
      startedAt,
      durationMs: totalDurationMs,
      region,
      pluginDigest,
      tracks: tracksMap,
      timingTable,
    };

    if (reportPath) {
      const abs = path.resolve(reportPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    }

    return summary;
  } finally {
    if (createdSnapshot && !keepWorkspace) {
      try {
        fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
      } catch {
        // best-effort temp cleanup
      }
    }
  }
}

if (
  !globalThis.__APEX_MCP_BUNDLED__ &&
  process.argv[1] &&
  path.basename(process.argv[1]) === "e2e-preview-parallel.mjs" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { values } = parseArgs({
    options: {
      tracks: { type: "string", default: "bicep,terraform" },
      region: { type: "string", default: "swedencentral" },
      "plugin-dir": { type: "string" },
      "skip-build": { type: "boolean", default: false },
      "keep-workspace": { type: "boolean", default: false },
      report: { type: "string" },
      "timeout-minutes": { type: "string", default: "60" },
    },
  });

  try {
    const timeoutMinutes = Number(values["timeout-minutes"]);
    const summary = await runParallelPreview({
      tracks: values.tracks,
      region: values.region,
      pluginDir: values["plugin-dir"] ?? null,
      skipBuild: values["skip-build"],
      keepWorkspace: values["keep-workspace"],
      reportPath: values.report ?? null,
      timeoutMs: (Number.isFinite(timeoutMinutes) && timeoutMinutes > 0 ? timeoutMinutes : 60) * 60 * 1000,
    });
    if (summary.timingTable) {
      console.error(`\n${summary.timingTable}\n`);
    }
    console.log(JSON.stringify(summary, null, 2));
    process.exit(summary.ok ? 0 : 1);
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
    process.exit(1);
  }
}
