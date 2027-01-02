import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hashTree } from "../build-plugins.mjs";
import { validateEstimate } from "../cost-estimate.mjs";
import { resolveContractPath } from "./project-paths.mjs";

export const DEFAULT_STEP_TIMEOUT_MS = 4_500_000; // 75 minutes per step (Step 2 pricing + reviews)
export const DEFAULT_MAX_TIMEOUT_RETRIES = 2;
export const DEFAULT_SANDBOX_LIVE_LOCK = path.join(os.tmpdir(), "apex-e2e-sandbox-live.lock");

export const CANARY_STEPS = [
  { id: "1", label: "Requirements", owner: "apex:requirements" },
  { id: "2", label: "Architect", owner: "apex:architect" },
  { id: "3_5", label: "Governance", owner: "apex:governance" },
  { id: "4", label: "IaC Planner", owner: "apex:iac-planner" },
  { id: "5", label: "CodeGen", owner: "apex:codegen" },
];

export const CANARY_STEPS_WITH_DESIGN = [
  { id: "1", label: "Requirements", owner: "apex:requirements" },
  { id: "2", label: "Architect", owner: "apex:architect" },
  { id: "3", label: "Design", owner: "apex:design" },
  { id: "3_5", label: "Governance", owner: "apex:governance" },
  { id: "4", label: "IaC Planner", owner: "apex:iac-planner" },
  { id: "5", label: "CodeGen", owner: "apex:codegen" },
];

export function normalizeStepId(stepId) {
  if (stepId == null || stepId === "") return null;
  const raw = String(stepId).trim().replace(".", "_");
  const valid = CANARY_STEPS_WITH_DESIGN.find((s) => s.id === raw);
  if (!valid) {
    throw new Error(
      `Invalid step "${stepId}". Expected one of: ${CANARY_STEPS_WITH_DESIGN.map((s) => s.id).join(", ")} (or 3.5).`,
    );
  }
  return valid.id;
}

function isPidDefinitelyDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err?.code === "ESRCH";
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function listPosixDescendants(rootPid) {
  const res = spawnSync("ps", ["-eo", "pid=,ppid="], {
    encoding: "utf8",
    timeout: 5_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (res.error || res.status !== 0 || !res.stdout) return [];
  const childrenByParent = new Map();
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    if (!childrenByParent.has(ppid)) childrenByParent.set(ppid, []);
    childrenByParent.get(ppid).push(pid);
  }
  const descendants = [];
  const queue = [...(childrenByParent.get(rootPid) ?? [])];
  const seen = new Set([rootPid]);
  while (queue.length > 0) {
    const pid = queue.shift();
    if (seen.has(pid)) continue;
    seen.add(pid);
    descendants.push(pid);
    for (const childPid of childrenByParent.get(pid) ?? []) {
      if (!seen.has(childPid)) queue.push(childPid);
    }
  }
  return descendants;
}

function findOnPath(fileName, env = process.env, cwd = process.cwd()) {
  const baseDir = cwd ?? process.cwd();
  if (path.isAbsolute(fileName) || /[\\/]/.test(fileName)) {
    const candidate = path.resolve(baseDir, fileName);
    return fs.existsSync(candidate) ? candidate : null;
  }
  const rawPath = env?.PATH ?? env?.Path ?? "";
  for (const rawDir of rawPath.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    const candidate = path.resolve(baseDir, dir, fileName);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function resolveNpmCliJs(shimPath, env, execPath) {
  const candidates = [];
  if (env?.npm_execpath && /npm-cli\.js$/i.test(env.npm_execpath)) {
    candidates.push(env.npm_execpath);
  }
  candidates.push(path.join(path.dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js"));
  if (shimPath) {
    candidates.push(path.join(path.dirname(shimPath), "node_modules", "npm", "bin", "npm-cli.js"));
  }
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

function resolveNpmCmdShimTarget(shimPath) {
  if (!shimPath || !fs.existsSync(shimPath)) return null;
  const content = fs.readFileSync(shimPath, "utf8");
  const match = /(?:%dp0%|%~dp0%)[\\/]([^"\r\n]+\.(?:m?js|cjs))/i.exec(content);
  if (!match) return null;
  const target = path.resolve(path.dirname(shimPath), match[1].replaceAll("\\", "/"));
  return fs.existsSync(target) ? target : null;
}

/**
 * Resolves a command + args for cross-OS execution without `shell: true` or `cmd.exe`
 * (avoiding Node DEP0190 and shell command injection on Windows `.cmd`/`.bat` shims).
 */
export function resolveSpawnCommand(
  cmd,
  args = [],
  platform = process.platform,
  { env = process.env, execPath = process.execPath, cwd = process.cwd() } = {},
) {
  const isWinCmd = platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
  if (!isWinCmd) {
    return { cmd, args, shell: false, windowsVerbatimArguments: false };
  }

  const shimPath = findOnPath(cmd, env, cwd);
  if (shimPath) {
    const sameDirExe = shimPath.replace(/\.(cmd|bat)$/i, ".exe");
    if (fs.existsSync(sameDirExe)) {
      return { cmd: sameDirExe, args, shell: false, windowsVerbatimArguments: false };
    }
  } else {
    const exeSibling = cmd.replace(/\.(cmd|bat)$/i, ".exe");
    const resolvedExe = findOnPath(exeSibling, env, cwd);
    if (resolvedExe) {
      return { cmd: resolvedExe, args, shell: false, windowsVerbatimArguments: false };
    }
  }

  const baseName = path.basename(cmd).toLowerCase();

  if (baseName === "npm.cmd") {
    const npmCliJs = resolveNpmCliJs(shimPath, env, execPath);
    if (npmCliJs) {
      return { cmd: execPath, args: [npmCliJs, ...args], shell: false, windowsVerbatimArguments: false };
    }
  }

  if (baseName === "az.cmd" && shimPath) {
    const azPython = path.resolve(path.dirname(shimPath), "..", "python.exe");
    if (fs.existsSync(azPython)) {
      return {
        cmd: azPython,
        args: ["-IBm", "azure.cli", ...args],
        shell: false,
        windowsVerbatimArguments: false,
      };
    }
  }

  const jsEntry = resolveNpmCmdShimTarget(shimPath);
  if (jsEntry) {
    return { cmd: execPath, args: [jsEntry, ...args], shell: false, windowsVerbatimArguments: false };
  }

  throw new Error(`Cannot resolve Windows shim "${cmd}" to a native executable without cmd.exe.`);
}

/**
 * Spawns a command and terminates its entire process tree on timeout (including
 * descendants that created their own process group/session on POSIX), awaiting
 * bounded exit verification so retries never overlap surviving processes.
 */
export function runProcessTreeSafe(
  cmd,
  args,
  { cwd, env, timeoutMs = DEFAULT_STEP_TIMEOUT_MS, killGraceMs = 10_000 } = {},
) {
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const resolved = resolveSpawnCommand(cmd, args, process.platform, {
      env: env ?? process.env,
      cwd: cwd ?? process.cwd(),
    });
    const child = spawn(resolved.cmd, resolved.args, {
      cwd,
      env,
      shell: false,
      detached: !isWin,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    let cleanupFailed = false;
    let cleanupError = null;
    let spawnErr = null;
    let settled = false;
    let graceTimer = null;

    const finalize = (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      const error = cleanupFailed
        ? Object.assign(
            new Error(`spawn ${cmd} ETIMEDOUT after ${timeoutMs}ms (process-tree cleanup failed: ${cleanupError})`),
            { code: "ETIMEDOUT", cleanupFailed: true },
          )
        : timedOut
          ? Object.assign(new Error(`spawn ${cmd} ETIMEDOUT after ${timeoutMs}ms`), { code: "ETIMEDOUT" })
          : spawnErr;
      const ok = !timedOut && !cleanupFailed && !error && code === 0;
      resolve({
        ok,
        status: code ?? 1,
        stdout,
        stderr,
        error,
        timedOut,
        cleanupFailed,
      });
    };

    const killTree = () => {
      if (!child.pid) return;
      if (isWin) {
        const tk = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          windowsHide: true,
          encoding: "utf8",
          timeout: 15_000,
        });
        // taskkill exit code 128 means the process was not found (already exited)
        const tkFailed = Boolean(tk.error) || (tk.status !== 0 && tk.status !== 128);
        if (tkFailed) {
          try {
            child.kill("SIGKILL");
          } catch {
            /* Best-effort fallback. */
          }
          if (isPidAlive(child.pid)) {
            cleanupFailed = true;
            cleanupError = tk.error?.message || `taskkill exited ${tk.status}`;
          }
        }
      } else {
        const descendants = listPosixDescendants(child.pid);
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (err) {
          if (err?.code !== "ESRCH") {
            try {
              child.kill("SIGKILL");
            } catch {
              /* Best-effort fallback. */
            }
          }
        }
        // Kill any descendants that created a separate process group or session
        const allPids = new Set([...descendants, ...listPosixDescendants(child.pid)]);
        for (const pid of allPids) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            /* Already exited. */
          }
        }
        const survivors = [child.pid, ...allPids].filter((pid) => isPidAlive(pid));
        if (survivors.length > 0) {
          cleanupFailed = true;
          cleanupError = `surviving pids: ${survivors.join(", ")}`;
        }
      }

      // Bounded grace timer so a stuck/unkillable descendant never hangs the promise forever
      graceTimer = setTimeout(() => {
        if (isPidAlive(child.pid)) {
          cleanupFailed = true;
          cleanupError = cleanupError || `child pid ${child.pid} did not exit within ${killGraceMs}ms`;
        }
        finalize(1);
      }, killGraceMs);
    };

    const timer =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killTree();
          }, timeoutMs)
        : null;

    child.stdout?.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      spawnErr = err;
    });

    child.on("close", (code) => {
      finalize(code);
    });
  });
}

function sha256File(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function findNonEmptyCandidate(workspace, relCandidates) {
  for (const rel of relCandidates) {
    const abs = path.join(workspace, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile() && fs.statSync(abs).size > 0) {
      return { rel: rel.replaceAll("\\", "/"), abs };
    }
  }
  return null;
}

function resolveOriginalPricingRequestPath(workspace, projectName, estimateAbs, parsedEstimate) {
  const projectDir = path.join(workspace, "agent-output", projectName);
  const evidenceDir = path.join(path.dirname(estimateAbs), "pricing-evidence");
  const expectedReqHash = typeof parsedEstimate?.request_sha256 === "string" ? parsedEstimate.request_sha256 : null;

  // Find candidate original request files under _meta/ (most recent first)
  const searchDirs = [
    path.join(projectDir, "_meta"),
    path.join(projectDir, "_meta", "inputs"),
    path.join(projectDir, "contracts"),
    projectDir,
  ];
  const jsonFiles = [];
  for (const dir of searchDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      if (!/(?:cost|pricing).*request/i.test(name)) continue;
      const abs = path.join(dir, name);
      const stat = fs.statSync(abs);
      if (stat.isFile() && stat.size > 0) jsonFiles.push({ abs, mtimeMs: stat.mtimeMs });
    }
  }
  jsonFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);

  // Prefer exact match whose sha256 binds to request-<origSha>-<estimate.request_sha256>.json
  if (expectedReqHash && fs.existsSync(evidenceDir)) {
    for (const { abs } of jsonFiles) {
      const origSha = sha256File(abs);
      const shortBinding = path.join(evidenceDir, `request-${origSha.slice(0, 16)}-${expectedReqHash.slice(0, 16)}.json`);
      const legacyBinding = path.join(evidenceDir, `request-${origSha}-${expectedReqHash}.json`);
      if (fs.existsSync(shortBinding) || fs.existsSync(legacyBinding)) return abs;
    }
  }

  // Fallback: match by resolved output_path
  const norm = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  const targetOut = norm(estimateAbs);
  for (const { abs } of jsonFiles) {
    const raw = readJsonIfExists(abs);
    if (typeof raw?.output_path === "string") {
      const resolvedOut = path.isAbsolute(raw.output_path)
        ? raw.output_path
        : path.resolve(workspace, raw.output_path);
      if (norm(resolvedOut) === targetOut) return abs;
    }
  }
  return null;
}

function findMatchingCostEstimate(workspace, projectName) {
  const projectDir = path.join(workspace, "agent-output", projectName);
  const dirs = [
    { dir: path.join(projectDir, "contracts"), prefix: `agent-output/${projectName}/contracts` },
    { dir: projectDir, prefix: `agent-output/${projectName}` },
  ];
  const candidates = [];
  for (const { dir, prefix } of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      // Preserved failed attempts are evidence, never the authoritative estimate.
      if (!/^02-cost-estimate(?:[-a-z0-9._]*)?\.json$/i.test(name) || /failed-attempt/i.test(name)) continue;
      const abs = path.join(dir, name);
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size === 0) continue;
      candidates.push({ rel: `${prefix}/${name}`, abs, mtimeMs: stat.mtimeMs });
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (candidates.length === 0) return { found: null, validationError: null };

  // Validate only the most recent authoritative estimate so a stale older file cannot mask a broken current one
  const latest = candidates[0];
  const parsed = readJsonIfExists(latest.abs);
  if (!parsed || parsed.status !== "COMPLETE") {
    return {
      found: null,
      validationError: `${latest.rel} has status=${parsed?.status ?? "unreadable"} (expected COMPLETE)`,
    };
  }
  const requestPath = resolveOriginalPricingRequestPath(workspace, projectName, latest.abs, parsed);
  if (!requestPath) {
    return {
      found: null,
      validationError: `${latest.rel} has no matching persisted original pricing request under agent-output/${projectName}/_meta/`,
    };
  }
  const validation = validateEstimate(parsed, { cwd: workspace, requestPath });
  if (!validation.ok) {
    return {
      found: null,
      validationError: `${latest.rel} failed validateEstimate: ${validation.errors.slice(0, 3).join("; ")}`,
    };
  }
  return { found: latest, validationError: null };
}

export function requiredArtifactsForStep(stepId, { projectName, track }) {
  const base = `agent-output/${projectName}`;
  if (stepId === "1") {
    return [
      { key: "requirements", candidates: [`${base}/01-requirements.md`] },
      { key: "sku_manifest", candidates: [`${base}/contracts/sku-manifest.json`, `${base}/sku-manifest.json`] },
    ];
  }
  if (stepId === "2") {
    return [
      { key: "architecture", candidates: [`${base}/02-architecture-assessment.md`] },
      { key: "cost_estimate", costComplete: true },
    ];
  }
  if (stepId === "3") {
    return [
      {
        key: "design_diagram",
        candidates: [
          `${base}/assets/03-des-diagram.svg`,
          `${base}/03-des-diagram.svg`,
          `${base}/assets/03-des-diagram.py`,
          `${base}/03-des-diagram.py`,
          `${base}/assets/03-des-diagram.mmd`,
          `${base}/03-des-diagram.mmd`,
        ],
      },
    ];
  }
  if (stepId === "3_5") {
    return [
      { key: "governance_md", candidates: [`${base}/04-governance-constraints.md`] },
      { key: "governance_json", governanceContract: true },
    ];
  }
  if (stepId === "4") {
    return [{ key: "plan", candidates: [`${base}/04-implementation-plan.md`] }];
  }
  if (stepId === "5") {
    const entry =
      track === "terraform"
        ? `infra/terraform/${projectName}/main.tf`
        : `infra/bicep/${projectName}/main.bicep`;
    return [
      { key: "iac_entrypoint", candidates: [entry] },
      { key: "iac_handoff", candidates: [`${base}/05-iac-handoff.json`] },
    ];
  }
  return [];
}

/**
 * Validates whether a workflow step actually completed against persisted
 * 00-session-state.json and required non-empty artifacts (never trusts exit code 0 alone).
 */
export function validateStepCompletionReceipt({ workspace, projectName, track, stepId, xdgStateHome = null }) {
  const projectDir = path.join(workspace, "agent-output", projectName);
  const statePath = path.join(projectDir, "_meta", "00-session-state.json");
  const sessionState = readJsonIfExists(statePath);
  const stepRecord = sessionState?.steps?.[stepId] ?? null;
  const stepStatus = stepRecord?.status ?? "missing";
  const currentStep = sessionState?.current_step ?? null;

  const required = requiredArtifactsForStep(stepId, { projectName, track });
  const missingArtifacts = [];
  const artifactHashes = {};

  for (const spec of required) {
    if (spec.costComplete) {
      const { found, validationError } = findMatchingCostEstimate(workspace, projectName);
      if (!found) {
        missingArtifacts.push(
          validationError || `COMPLETE validated agent-output/${projectName}/[contracts/]02-cost-estimate*.json`,
        );
      } else {
        artifactHashes[found.rel] = sha256File(found.abs);
      }
    } else if (spec.governanceContract) {
      let contractPath = null;
      try {
        const resolved = resolveContractPath(projectDir, "04-governance-constraints.json", {
          stateHome: xdgStateHome,
        });
        if (resolved && fs.existsSync(resolved) && fs.statSync(resolved).isFile() && fs.statSync(resolved).size > 0) {
          contractPath = resolved;
        }
      } catch {
        contractPath = null;
      }
      if (!contractPath) {
        missingArtifacts.push(`agent-output/${projectName}/[contracts/]04-governance-constraints.json (or private policy store)`);
      } else {
        const key = contractPath.startsWith(workspace)
          ? path.relative(workspace, contractPath).replaceAll("\\", "/")
          : `private:04-governance-constraints.json`;
        artifactHashes[key] = sha256File(contractPath);
      }
    } else {
      const found = findNonEmptyCandidate(workspace, spec.candidates);
      if (!found) {
        missingArtifacts.push(spec.candidates[0]);
      } else {
        artifactHashes[found.rel] = sha256File(found.abs);
      }
    }
  }

  const stateComplete = stepStatus === "complete";
  return {
    complete: stateComplete && missingArtifacts.length === 0,
    stepId,
    stepStatus,
    stateComplete,
    currentStep,
    missingArtifacts,
    artifactHashes,
  };
}

export function canReuseFrozenStepReceipt(currentReceipt, frozenReport) {
  return Boolean(
    !currentReceipt?.complete &&
      currentReceipt?.stateComplete &&
      frozenReport?.receipt?.complete === true &&
      currentReceipt.missingArtifacts?.length > 0 &&
      currentReceipt.missingArtifacts.every(
        (missing) =>
          /failed validateEstimate:/i.test(missing) ||
          /has status=.*expected COMPLETE/i.test(missing) ||
          /has status=unreadable.*expected COMPLETE/i.test(missing),
      ),
  );
}

function collectEventsFiles(rootDir) {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  const results = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "events.jsonl") results.push(full);
    }
  };
  walk(rootDir);
  return results.sort();
}

export function summarizeEventsTelemetry(isolatedHome) {
  const files = collectEventsFiles(isolatedHome);
  let turnCount = 0;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let llmDurationMs = 0;
  const completedReviews = [];
  const inFlightSubagents = new Map();

  for (const file of files) {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      const d = ev.data || {};
      if (ev.type === "session.usage_record") {
        const u = d.usage || {};
        turnCount += 1;
        inputTokens += Number(u.inputTokens || 0);
        cachedInputTokens += Number(u.cacheReadTokens || 0);
        outputTokens += Number(u.outputTokens || 0);
        llmDurationMs += Number(u.duration || 0);
      } else if (ev.type === "subagent.started") {
        const cid = d.toolCallId || d.agentName;
        if (cid) inFlightSubagents.set(cid, { agentName: d.agentName || "unknown", toolCallId: cid });
      } else if (ev.type === "subagent.completed" || ev.type === "subagent.failed") {
        const cid = d.toolCallId || d.agentName;
        const started = cid ? inFlightSubagents.get(cid) : null;
        if (cid) inFlightSubagents.delete(cid);
        const agentName = d.agentName || started?.agentName || "unknown";
        if (ev.type === "subagent.completed" && /rubber-duck/i.test(agentName)) {
          completedReviews.push({ toolCallId: cid || null, agentName, timestamp: ev.timestamp || null });
        }
      }
    }
  }

  return {
    eventsFilesCount: files.length,
    turnCount,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    llmDurationMs,
    completedReviews,
    inFlightSubagents: [...inFlightSubagents.values()],
  };
}

export function summarizePricingLedger(workspace, projectName) {
  const projectDir = path.join(workspace, "agent-output", projectName);
  const candidates = [
    path.join(projectDir, "contracts", "pricing-evidence", "request-ledger.json"),
    path.join(projectDir, "pricing-evidence", "request-ledger.json"),
  ].filter((p) => fs.existsSync(p));
  candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  const ledgerPath = candidates[0] ?? null;
  const ledger = ledgerPath ? readJsonIfExists(ledgerPath) : null;
  if (!ledger || !Array.isArray(ledger.attempts)) {
    return { present: false, ledgerPath: null, reservedCount: 0, completedCount: 0, errorCount: 0, outstandingReservations: [] };
  }
  const attempts = ledger.attempts;
  const completedCount = attempts.filter((a) => a.state === "completed").length;
  const errorCount = attempts.filter((a) => a.state === "error").length;
  const outstandingReservations = attempts
    .filter((a) => !a.issued_confirmed && (a.state === "planned" || a.state === "issued"))
    .map((a) => ({ call_id: a.call_id, state: a.state, issued_at: a.issued_at ?? null }));
  return {
    present: true,
    ledgerPath: path.relative(workspace, ledgerPath).replaceAll("\\", "/"),
    reservedCount: attempts.length,
    completedCount,
    errorCount,
    outstandingReservations,
  };
}

/**
 * Reconciles persisted session state, step-scoped events.jsonl review completions,
 * and request-ledger.json pricing reservations before advancing or retrying a step.
 */
export function reconcileStepState({
  workspace,
  projectName,
  track,
  stepId,
  isolatedHome,
  xdgStateHome = null,
  priorReviewIds = new Set(),
  timedOut = false,
}) {
  const receipt = validateStepCompletionReceipt({ workspace, projectName, track, stepId, xdgStateHome });
  const events = summarizeEventsTelemetry(isolatedHome);
  const pricingLedger = summarizePricingLedger(workspace, projectName);
  const stepReviews = events.completedReviews.filter((r) => !r.toolCallId || !priorReviewIds.has(r.toolCallId));

  const reconciledTimeoutAttemptIds = [];
  if (timedOut && stepReviews.length === 0 && !receipt.complete) {
    const statePath = path.join(workspace, "agent-output", projectName, "_meta", "00-session-state.json");
    const sessionState = readJsonIfExists(statePath);
    if (sessionState && Array.isArray(sessionState.review_attempts)) {
      const latestById = new Map();
      for (const att of sessionState.review_attempts) {
        if (att && typeof att.id === "string") latestById.set(att.id, att);
      }
      const stepStr = String(stepId).replace("_", ".");
      for (const [attId, latest] of latestById.entries()) {
        if (
          (String(latest.step) === String(stepId) || String(latest.step) === stepStr) &&
          latest.outcome === "started" &&
          ["invocation", "empty-output-retry", "publication-retry"].includes(latest.kind)
        ) {
          sessionState.review_attempts.push({
            ...latest,
            outcome: "failed",
            review_output: "empty",
            recorded_at: new Date().toISOString(),
          });
          reconciledTimeoutAttemptIds.push(attId);
        }
      }
      if (reconciledTimeoutAttemptIds.length > 0) {
        sessionState.updated = new Date().toISOString();
        fs.writeFileSync(statePath, `${JSON.stringify(sessionState, null, 2)}\n`, "utf8");
      }
    }
  }

  const notes = [];
  if (receipt.complete) {
    notes.push(`Step ${stepId} is already COMPLETE in persisted state; do not repeat or re-dispatch.`);
  } else {
    notes.push(
      `Resuming Step ${stepId} after interruption (persisted step status: ${receipt.stepStatus}; missing: ${receipt.missingArtifacts.join(", ") || "none"}).`,
    );
    if (reconciledTimeoutAttemptIds.length > 0) {
      notes.push(
        `Harness timeout terminated the prior process tree before reviewer output arrived; review attempt(s) [${reconciledTimeoutAttemptIds.join(", ")}] have been owner-reconciled in 00-session-state.json as outcome="failed", review_output="empty". Dispatch the replacement review via --attempt-kind empty-output-retry --retry-of <attemptId> without regenerating unchanged artifacts.`,
      );
    }
    if (stepReviews.length > 0) {
      const ids = stepReviews.map((r) => r.toolCallId || r.agentName).join(", ");
      notes.push(
        `Detected ${stepReviews.length} completed rubber-duck review(s) in this step's session events (toolCallIds: ${ids}) — reconcile via apex_session(action="show") and apex_review(action="record"/"validate") using these exact IDs before ever dispatching a new review.`,
      );
    }
    if (events.inFlightSubagents.length > 0) {
      const active = events.inFlightSubagents.map((s) => `${s.agentName}(${s.toolCallId})`).join(", ");
      notes.push(
        `Interrupted in-flight subagent(s): ${active}. Inspect persisted workspace artifacts and session state before repeating their work.`,
      );
    }
    if (pricingLedger.present && pricingLedger.reservedCount > 0) {
      notes.push(
        `Pricing ledger (${pricingLedger.ledgerPath}) has ${pricingLedger.reservedCount} reservation(s) (${pricingLedger.completedCount} completed, ${pricingLedger.outstandingReservations.length} outstanding: ${pricingLedger.outstandingReservations.map((r) => r.call_id).join(", ") || "none"}). Reuse completed evidence and never redispatch already_issued_call_ids.`,
      );
    }
  }

  return {
    receipt,
    events,
    stepReviews,
    pricingLedger,
    resumeGuidance: notes.join("\n"),
  };
}

export const REVIEW_RETRY_PREAUTHORIZATION = `- Unattended canary owner pre-authorization: if a rubber-duck invocation returns prose instead of raw JSON or fails recording on unchanged artifact bytes, or if correcting review findings to restore facts already supplied in this prompt changes the cycle's material scope, you are explicitly authorized by the user/owner to exercise contract-permitted retry or record a bounded +1 call review_extension (--review-extension) on that cycle so the review completes in this invocation.`;

export function buildScopedStepPrompt({ basePrompt, step, projectName, reconciliation = null }) {
  const lines = [
    basePrompt,
    "",
    `## Step-Scoped Execution Boundary (MANDATORY)`,
    `- Execute ONLY Step ${step.id} (${step.label}, owner ${step.owner}) for project "${projectName}". Once Step ${step.id} is marked complete in 00-session-state.json, update 00-handoff.md and README.md to match, then stop.`,
    `- Do NOT advance into later workflow steps in this invocation (subsequent steps run in their own bounded invocations).`,
    `- Start by inspecting current state with apex_session(action="show", args=["${projectName}"]) so you resume cleanly from persisted artifacts and decisions without repeating completed work.`,
    `- Every rubber-duck task prompt MUST include the full Strict Reviewer Constraints (read every supporting_inputs file via view; use preview_read_path for large private policy snapshots) and Strict Output Contract (return ONLY one raw JSON object starting with { and ending with } — zero prose or Markdown fences) from rubber-duck-review-contract.md.`,
    `${REVIEW_RETRY_PREAUTHORIZATION} Once apex_review(action="record") and apex_review(action="validate") pass with overall_assessment="APPROVED" and zero must_fix findings, disposition any remaining should_fix findings as Defer (owner pre-authorized; do not open further repair or re-review cycles for them), apply the pre-authorized gate approval and complete Step ${step.id} immediately without blocking on optional suggestion notes.`,
  ];
  if (step.id === "4") {
    lines.push(
      `- Record deployment_strategy="Single" via apex_session(action="decide") if empty, and forward deployment_strategy="Single", budget_monthly_usd, canary_parameter_bindings, and nsg_platform_service_tags verbatim into your apex:iac-planner delegation prompt.`,
    );
  }
  if (step.id === "5") {
    lines.push(
      `- Forward all canary_parameter_bindings, resource_group pre-provision validate_gate rules, and nsg_platform_service_tags verbatim into your apex:codegen delegation prompt, and ensure the validated Step 5 handoff is written at the exact project-root path agent-output/${projectName}/05-iac-handoff.json.`,
    );
  }
  if (reconciliation && !reconciliation.receipt.complete) {
    lines.push("", "## Post-Interruption Reconciliation Context", reconciliation.resumeGuidance);
  }
  return lines.join("\n");
}

export function isTimeoutResult(res) {
  if (!res) return false;
  return res.timedOut === true || res.error?.code === "ETIMEDOUT";
}

function clearDirContents(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir)) {
    fs.rmSync(path.join(dir, entry), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export function captureStepBaseline({ baselinesDir, stepId, workspace, xdgStateHome = null }) {
  if (!baselinesDir) return null;
  const canonical = normalizeStepId(stepId);
  const snapDir = path.join(baselinesDir, `before-${canonical}`);
  fs.rmSync(snapDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(snapDir, { recursive: true });
  if (workspace && fs.existsSync(workspace)) {
    fs.cpSync(workspace, path.join(snapDir, "workspace"), { recursive: true });
  }
  if (xdgStateHome && fs.existsSync(xdgStateHome)) {
    fs.cpSync(xdgStateHome, path.join(snapDir, "xdg-state"), { recursive: true });
  }
  return snapDir;
}

export function restoreStepBaseline({ baselinesDir, stepId, workspace, xdgStateHome = null }) {
  if (!baselinesDir) return { restored: false, baselinePath: null };
  const canonical = normalizeStepId(stepId);
  const snapDir = path.join(baselinesDir, `before-${canonical}`);
  const wsSnap = path.join(snapDir, "workspace");
  if (!fs.existsSync(wsSnap)) return { restored: false, baselinePath: null };

  fs.mkdirSync(workspace, { recursive: true });
  clearDirContents(workspace);
  fs.cpSync(wsSnap, workspace, { recursive: true });

  if (xdgStateHome) {
    fs.mkdirSync(xdgStateHome, { recursive: true });
    clearDirContents(xdgStateHome);
    const xdgSnap = path.join(snapDir, "xdg-state");
    if (fs.existsSync(xdgSnap)) {
      fs.cpSync(xdgSnap, xdgStateHome, { recursive: true });
    }
  }
  return { restored: true, baselinePath: snapDir };
}

export function invalidateStepAndDownstream({ workspace, projectName, track, fromStep, steps = CANARY_STEPS }) {
  const canonical = normalizeStepId(fromStep);
  const fromIdx = steps.findIndex((s) => s.id === canonical);
  if (fromIdx < 0) return;

  const projectDir = path.join(workspace, "agent-output", projectName);
  const statePath = path.join(projectDir, "_meta", "00-session-state.json");
  const sessionState = readJsonIfExists(statePath);
  if (sessionState && typeof sessionState === "object") {
    if (sessionState.steps && typeof sessionState.steps === "object") {
      for (let i = fromIdx; i < steps.length; i++) {
        delete sessionState.steps[steps[i].id];
      }
    }
    const prevStepId = fromIdx > 0 ? steps[fromIdx - 1].id : null;
    const stepIdToInt = { "1": 1, "2": 2, "3": 3, "3_5": 3, "4": 4, "5": 5 };
    sessionState.current_step = prevStepId ? (stepIdToInt[prevStepId] ?? 0) : 0;
    delete sessionState.completed_at;
    fs.writeFileSync(statePath, `${JSON.stringify(sessionState, null, 2)}\n`, "utf8");
  }

  for (let i = fromIdx; i < steps.length; i++) {
    const stepId = steps[i].id;
    for (const spec of requiredArtifactsForStep(stepId, { projectName, track })) {
      if (spec.costComplete) {
        for (const dir of [path.join(projectDir, "contracts"), projectDir]) {
          if (!fs.existsSync(dir)) continue;
          for (const name of fs.readdirSync(dir)) {
            if (/^02-cost-estimate(?:[-a-z0-9._]*)?\.json$/i.test(name)) {
              fs.rmSync(path.join(dir, name), { force: true });
            }
          }
        }
      } else if (Array.isArray(spec.candidates)) {
        for (const rel of spec.candidates) {
          fs.rmSync(path.join(workspace, rel), { force: true });
        }
      }
    }
    if (stepId === "5") {
      const iacDir = path.join(workspace, "infra", track === "terraform" ? "terraform" : "bicep", projectName);
      if (fs.existsSync(iacDir)) {
        fs.rmSync(iacDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  }
}

function formatDurationShort(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "0.0s";
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs - mins * 60;
  return `${mins}m${rem.toFixed(0).padStart(2, "0")}s`;
}

export function formatStepTimingTable(tracksInput, steps = CANARY_STEPS) {
  const tracks = Array.isArray(tracksInput) ? tracksInput : [tracksInput];
  const stepDefs = Array.isArray(steps) && steps.length > 0 ? steps : CANARY_STEPS;
  const header =
    "| Track | Step | Outcome | Wall | LLM | Turns | Tokens (in/cached/out) | Reviews | Retries | Pricing |";
  const sep = "|---|---|---|---:|---:|---:|---:|---:|---:|---:|";
  const rows = [header, sep];

  for (const item of tracks) {
    if (!item) continue;
    const trackLabel = item.track || "canary";
    const stepsMap = item.steps || {};
    let totalWall = 0;
    let totalLlm = 0;
    let totalTurns = 0;
    let totalIn = 0;
    let totalCached = 0;
    let totalOut = 0;
    let totalReviews = 0;
    let totalRetries = 0;

    for (const def of stepDefs) {
      const rep = stepsMap[def.id];
      if (!rep) continue;
      const t = rep.timing || {};
      const wallMs = Number(t.wallMs ?? rep.durationMs ?? 0);
      const llmMs = Number(t.llmDurationMs ?? 0);
      const turns = Number(t.turnCount ?? 0);
      const inTok = Number(t.inputTokens ?? 0);
      const cachedTok = Number(t.cachedInputTokens ?? 0);
      const outTok = Number(t.outputTokens ?? 0);
      const reviews = Number(t.completedReviews ?? 0);
      const retries = Number(t.timeoutRetries ?? 0);
      const ledger = t.pricingLedger || rep.pricingLedger;
      const pricingStr = ledger?.present ? `${ledger.completedCount}/${ledger.reservedCount}` : "-";

      totalWall += wallMs;
      totalLlm += llmMs;
      totalTurns += turns;
      totalIn += inTok;
      totalCached += cachedTok;
      totalOut += outTok;
      totalReviews += reviews;
      totalRetries += retries;

      rows.push(
        `| ${trackLabel} | ${def.id} (${def.label}) | ${rep.outcome || "unknown"} | ${formatDurationShort(wallMs)} | ${formatDurationShort(llmMs)} | ${turns} | ${inTok}/${cachedTok}/${outTok} | ${reviews} | ${retries} | ${pricingStr} |`,
      );
    }

    rows.push(
      `| **${trackLabel}** | **TOTAL** | - | **${formatDurationShort(item.durationMs ?? totalWall)}** | **${formatDurationShort(totalLlm)}** | **${totalTurns}** | **${totalIn}/${totalCached}/${totalOut}** | **${totalReviews}** | **${totalRetries}** | - |`,
    );
  }

  return rows.join("\n");
}

/**
 * Executes Steps 1 -> 2 -> 3.5 -> 4 -> 5 in separate bounded step-scoped
 * invocations with validated completion receipts and reconciliation-first
 * bounded retry on transient timeouts.
 */
export async function runAgentDrivenStepPipeline({
  workspace,
  projectName,
  track,
  isolatedHome,
  xdgStateHome = null,
  baselinesDir = null,
  fromStep = null,
  basePrompt,
  steps = CANARY_STEPS,
  stepTimeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  maxTimeoutRetries = DEFAULT_MAX_TIMEOUT_RETRIES,
  invokeStep,
  onStepUpdate = null,
  completedStepReports = null,
}) {
  if (typeof invokeStep !== "function") {
    throw new Error("runAgentDrivenStepPipeline requires an invokeStep function");
  }

  const canonicalFromStep = normalizeStepId(fromStep);
  const fromIdx = canonicalFromStep ? steps.findIndex((s) => s.id === canonicalFromStep) : -1;
  if (canonicalFromStep) {
    if (baselinesDir) {
      restoreStepBaseline({ baselinesDir, stepId: canonicalFromStep, workspace, xdgStateHome });
    }
    invalidateStepAndDownstream({ workspace, projectName, track, fromStep: canonicalFromStep, steps });
  }

  const pipelineStart = Date.now();
  const stepReports = {};
  let prevUsage = summarizeEventsTelemetry(isolatedHome);

  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx];
    const currentReceipt = validateStepCompletionReceipt({
      workspace,
      projectName,
      track,
      stepId: step.id,
      xdgStateHome,
    });
    const priorReport = completedStepReports?.[step.id] ?? null;
    const canReuseFrozenReceipt = !canonicalFromStep && canReuseFrozenStepReceipt(currentReceipt, priorReport);
    const preReceipt = canReuseFrozenReceipt ? priorReport.receipt : currentReceipt;
    if (fromIdx >= 0 && idx < fromIdx && !preReceipt.complete) {
      throw new Error(
        `Cannot resume from Step ${canonicalFromStep}: prerequisite Step ${step.id} (${step.label}) is not complete (status=${preReceipt.stepStatus}, missing=${preReceipt.missingArtifacts.join(", ") || "none"}).`,
      );
    }
    if (preReceipt.complete) {
      if (canonicalFromStep && step.id === canonicalFromStep) {
        throw new Error(
          `Step ${canonicalFromStep} (${step.label}) was still marked complete after invalidation; refusing false already_complete pass.`,
        );
      }
      stepReports[step.id] = canReuseFrozenReceipt
        ? {
            ...priorReport,
            stepId: step.id,
            label: step.label,
            ok: true,
            receipt: preReceipt,
            currentReceipt,
            frozenReceipt: true,
          }
        : {
            stepId: step.id,
            label: step.label,
            ok: true,
            outcome: "already_complete",
            durationMs: 0,
            timing: {
              wallMs: 0,
              llmDurationMs: 0,
              turnCount: 0,
              inputTokens: 0,
              cachedInputTokens: 0,
              outputTokens: 0,
              completedReviews: 0,
              timeoutRetries: 0,
              pricingLedger: summarizePricingLedger(workspace, projectName),
            },
            attempts: [],
            receipt: preReceipt,
          };
      if (onStepUpdate) onStepUpdate(stepReports);
      continue;
    }

    if (baselinesDir) {
      captureStepBaseline({ baselinesDir, stepId: step.id, workspace, xdgStateHome });
    }

    const priorReviewIds = new Set(
      prevUsage.completedReviews.map((r) => r.toolCallId).filter(Boolean),
    );
    const attempts = [];
    let reconciliation = null;
    let stepPassed = false;
    let finalOutcome = "failed";
    let lastError = null;
    const stepStart = Date.now();

    for (let attemptNum = 1; attemptNum <= maxTimeoutRetries + 1; attemptNum++) {
      const prompt = buildScopedStepPrompt({ basePrompt, step, projectName, reconciliation });
      const attemptStart = Date.now();
      const res = await invokeStep({ step, attempt: attemptNum, prompt, timeoutMs: stepTimeoutMs });
      const attemptDurationMs = Date.now() - attemptStart;
      const combinedOut = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;

      const timedOut = isTimeoutResult(res);
      reconciliation = reconcileStepState({
        workspace,
        projectName,
        track,
        stepId: step.id,
        isolatedHome,
        xdgStateHome,
        priorReviewIds,
        timedOut,
      });
      const blockedOnUser = /USER_INPUT_REQUIRED/i.test(combinedOut);

      const deltaUsage = {
        turnCount: Math.max(0, reconciliation.events.turnCount - prevUsage.turnCount),
        inputTokens: Math.max(0, reconciliation.events.inputTokens - prevUsage.inputTokens),
        cachedInputTokens: Math.max(0, reconciliation.events.cachedInputTokens - prevUsage.cachedInputTokens),
        outputTokens: Math.max(0, reconciliation.events.outputTokens - prevUsage.outputTokens),
        llmDurationMs: Math.max(0, reconciliation.events.llmDurationMs - prevUsage.llmDurationMs),
      };
      prevUsage = reconciliation.events;

      attempts.push({
        attempt: attemptNum,
        ok: Boolean(res.ok),
        exitCode: res.status ?? (res.ok ? 0 : 1),
        timedOut,
        error: res.error?.message ?? null,
        durationMs: attemptDurationMs,
        usage: deltaUsage,
        stepStatusAfter: reconciliation.receipt.stepStatus,
        missingArtifactsAfter: reconciliation.receipt.missingArtifacts,
        stepReviews: reconciliation.stepReviews,
        pricingLedger: reconciliation.pricingLedger,
        stdoutTail: String(res.stdout ?? "").slice(-8_000),
        stderrTail: String(res.stderr ?? "").slice(-4_000),
      });

      if (blockedOnUser) {
        finalOutcome = "blocked_user_input";
        lastError = `Agent-driven canary Step ${step.id} (${step.label}) blocked on USER_INPUT_REQUIRED.`;
        break;
      }

      // If process-tree cleanup failed after timeout, fail closed without retrying to prevent overlapping descendants
      if (res.cleanupFailed || res.error?.cleanupFailed) {
        finalOutcome = "process_cleanup_failed";
        lastError = `Agent-driven canary Step ${step.id} (${step.label}) timed out and process-tree cleanup failed: ${res.error?.message ?? "unknown"}`;
        break;
      }

      // Non-timeout process failure MUST fail closed even if persisted state looks complete
      if (!res.ok && !timedOut) {
        finalOutcome = "process_failed";
        const errSuffix = res.error?.message ? `\n${res.error.message}` : "";
        lastError = `Agent-driven copilot -p failed in Step ${step.id} (${step.label}, exit ${res.status}):\n${res.stderr || res.stdout}${errSuffix}`;
        break;
      }

      // Accept validated completion receipt on clean exit or timeout-after-completion
      if (reconciliation.receipt.complete) {
        stepPassed = true;
        finalOutcome = timedOut ? "completed_after_timeout" : "completed";
        break;
      }

      if (timedOut && attemptNum <= maxTimeoutRetries) {
        finalOutcome = "retrying_after_timeout";
        continue;
      }

      if (timedOut) {
        finalOutcome = "timeout_exhausted";
        lastError = `Agent-driven canary Step ${step.id} (${step.label}) timed out after ${attemptNum} attempt(s) (status=${reconciliation.receipt.stepStatus}, missing=${reconciliation.receipt.missingArtifacts.join(", ") || "none"}).`;
      } else {
        finalOutcome = "incomplete_receipt";
        lastError = `Agent-driven canary Step ${step.id} (${step.label}) exited 0 without valid completion receipt (status=${reconciliation.receipt.stepStatus}, missing=${reconciliation.receipt.missingArtifacts.join(", ") || "none"}).`;
      }
      break;
    }

    const wallMs = Date.now() - stepStart;
    const stepTiming = {
      wallMs,
      llmDurationMs: attempts.reduce((acc, a) => acc + Number(a.usage?.llmDurationMs || 0), 0),
      turnCount: attempts.reduce((acc, a) => acc + Number(a.usage?.turnCount || 0), 0),
      inputTokens: attempts.reduce((acc, a) => acc + Number(a.usage?.inputTokens || 0), 0),
      cachedInputTokens: attempts.reduce((acc, a) => acc + Number(a.usage?.cachedInputTokens || 0), 0),
      outputTokens: attempts.reduce((acc, a) => acc + Number(a.usage?.outputTokens || 0), 0),
      completedReviews: reconciliation?.stepReviews?.length ?? 0,
      timeoutRetries: attempts.filter((a, i) => a.timedOut && i < attempts.length - 1).length,
      pricingLedger: reconciliation?.pricingLedger ?? null,
    };

    stepReports[step.id] = {
      stepId: step.id,
      label: step.label,
      ok: stepPassed,
      outcome: finalOutcome,
      durationMs: wallMs,
      timing: stepTiming,
      attempts,
      receipt: reconciliation?.receipt ?? preReceipt,
      pricingLedger: reconciliation?.pricingLedger ?? null,
    };
    if (onStepUpdate) onStepUpdate(stepReports);

    if (!stepPassed) {
      const err = new Error(lastError || `Agent-driven canary failed at Step ${step.id}`);
      err.stepReports = stepReports;
      err.failedStepId = step.id;
      throw err;
    }
  }

  const totalDurationMs = Date.now() - pipelineStart;
  const finalUsage = summarizeEventsTelemetry(isolatedHome);
  return {
    ok: true,
    durationMs: totalDurationMs,
    steps: stepReports,
    timingTable: formatStepTimingTable({ track, steps: stepReports, durationMs: totalDurationMs }, steps),
    totals: {
      turnCount: finalUsage.turnCount,
      inputTokens: finalUsage.inputTokens,
      cachedInputTokens: finalUsage.cachedInputTokens,
      outputTokens: finalUsage.outputTokens,
      llmDurationMs: finalUsage.llmDurationMs,
    },
  };
}

/**
 * Atomic, ownership-verified cross-track sandbox live lock.
 * Never blindly evicts a live or uncertain owner on a wall-clock timer;
 * requires provably dead PID (ESRCH) or explicit forceUnlock=true.
 */
export function inspectSandboxLock(lockFile = DEFAULT_SANDBOX_LIVE_LOCK) {
  if (!fs.existsSync(lockFile)) return { exists: false, parsed: null, pidDead: false };
  try {
    const raw = fs.readFileSync(lockFile, "utf8").trim();
    const parsed = JSON.parse(raw);
    const pid = Number(parsed?.pid);
    const pidDead = Number.isInteger(pid) && pid > 0 && isPidDefinitelyDead(pid);
    return { exists: true, raw, parsed, pidDead };
  } catch {
    return { exists: true, raw: null, parsed: null, pidDead: false };
  }
}

export function acquireSandboxLock(
  lockFile = DEFAULT_SANDBOX_LIVE_LOCK,
  { track = "unknown", runId = "unknown", forceUnlock = false } = {},
) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const ownerToken = randomBytes(12).toString("hex");
  const nonce = randomBytes(8).toString("hex");
  const payload = `${JSON.stringify({
    pid: process.pid,
    ownerToken,
    nonce,
    track,
    runId,
    hostname: os.hostname(),
    startedAt: new Date().toISOString(),
  })}\n`;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      try {
        fs.writeFileSync(fd, payload, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      const handle = {
        lockFile,
        pid: process.pid,
        ownerToken,
        nonce,
        released: false,
        release() {
          return releaseSandboxLock(handle);
        },
      };
      return handle;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      const info = inspectSandboxLock(lockFile);
      if (!info.exists) continue;
      if (info.pidDead || forceUnlock) {
        // Serialize stale-lock reclamation with an exclusive guard file so two contenders
        // can never both unlink and clobber a freshly acquired live lock.
        const reclaimFile = `${lockFile}.reclaim`;
        let reclaimFd = null;
        try {
          reclaimFd = fs.openSync(reclaimFile, "wx");
          fs.closeSync(reclaimFd);
          reclaimFd = null;
          const latest = inspectSandboxLock(lockFile);
          if (latest.exists && (latest.pidDead || forceUnlock)) {
            fs.unlinkSync(lockFile);
          }
        } catch (reclaimErr) {
          if (reclaimErr?.code !== "EEXIST") {
            // best-effort: retry open("wx") on lockFile
          } else {
            // Another contender is actively reclaiming; back off briefly before retrying
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
          }
        } finally {
          if (reclaimFd !== null) {
            try {
              fs.closeSync(reclaimFd);
            } catch {
              // ignore
            }
          }
          try {
            if (fs.existsSync(reclaimFile)) fs.unlinkSync(reclaimFile);
          } catch {
            // ignore
          }
        }
        continue;
      }
      const ownerDesc = info.parsed
        ? `pid=${info.parsed.pid} track=${info.parsed.track ?? "unknown"} runId=${info.parsed.runId ?? "unknown"} startedAt=${info.parsed.startedAt ?? "unknown"}`
        : "unparseable/uncertain owner";
      throw new Error(
        `Sandbox live lock is held (${ownerDesc}) at ${lockFile}. Wait for the active live deploy/teardown to finish, or pass --force-unlock if the owner is confirmed dead.`,
      );
    }
  }
  throw new Error(`Unable to acquire atomic sandbox live lock after retries: ${lockFile}`);
}

export function releaseSandboxLock(handle) {
  if (!handle || handle.released) return false;
  handle.released = true;
  if (!fs.existsSync(handle.lockFile)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(handle.lockFile, "utf8").trim());
    if (
      parsed?.ownerToken !== handle.ownerToken ||
      parsed?.nonce !== handle.nonce ||
      Number(parsed?.pid) !== handle.pid
    ) {
      return false;
    }
    fs.unlinkSync(handle.lockFile);
    return true;
  } catch {
    return false;
  }
}

export function verifyPluginDirectoryDigest(pluginDir, expectedSha256 = null) {
  const absDir = path.resolve(pluginDir);
  if (!fs.existsSync(path.join(absDir, "plugins", "apex", "plugin.json"))) {
    throw new Error(`Built plugin missing at ${absDir} (expected plugins/apex/plugin.json).`);
  }
  const tree = hashTree(absDir);
  let targetSha = expectedSha256;
  const sidecarPath = `${absDir}.sha256`;
  if (!targetSha && fs.existsSync(sidecarPath)) {
    const firstToken = fs.readFileSync(sidecarPath, "utf8").trim().split(/\s+/)[0];
    if (/^[a-f0-9]{64}$/i.test(firstToken)) targetSha = firstToken;
  }
  if (targetSha && tree.sha256.toLowerCase() !== targetSha.toLowerCase()) {
    throw new Error(
      `Plugin directory digest mismatch for ${absDir}: actual=${tree.sha256}, expected=${targetSha}`,
    );
  }
  return { sha256: tree.sha256, fileCount: tree.files.length };
}

export function createImmutablePluginSnapshot(sourceBuiltDir, snapshotParentDir) {
  const verified = verifyPluginDirectoryDigest(sourceBuiltDir);
  const snapshotDir = path.join(snapshotParentDir, `plugins-${verified.sha256.slice(0, 12)}`);
  fs.rmSync(snapshotDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(snapshotParentDir, { recursive: true });
  fs.cpSync(sourceBuiltDir, snapshotDir, { recursive: true });
  const snapTree = hashTree(snapshotDir);
  if (snapTree.sha256 !== verified.sha256) {
    throw new Error(
      `Immutable plugin snapshot digest mismatch after copy: source=${verified.sha256}, snapshot=${snapTree.sha256}`,
    );
  }
  fs.writeFileSync(`${snapshotDir}.sha256`, `${snapTree.sha256}  plugins\n`, "utf8");
  return { snapshotDir: fs.realpathSync(snapshotDir), sha256: snapTree.sha256, fileCount: snapTree.files.length };
}

export function ensureIsolatedCopilotCache(isolatedHome, env) {
  env.COPILOT_CACHE_HOME = path.join(isolatedHome, "copilot-cache");
  fs.mkdirSync(env.COPILOT_CACHE_HOME, { recursive: true });
  return env.COPILOT_CACHE_HOME;
}

// --model rather than COPILOT_MODEL: managed settings override the environment variable.
export function modelArgs(env = process.env) {
  return env.APEX_E2E_MODEL ? ["--model", env.APEX_E2E_MODEL] : [];
}

export function materializeMarketplaceForE2E(sourceDir, destinationDir, expectedDigest) {
  fs.rmSync(destinationDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(path.dirname(destinationDir), { recursive: true });
  fs.cpSync(sourceDir, destinationDir, { recursive: true });
  const verification = verifyPluginDirectoryDigest(destinationDir, expectedDigest);
  if (verification.sha256 !== expectedDigest) {
    throw new Error(`Materialized marketplace digest mismatch: source=${expectedDigest}, materialized=${verification.sha256}`);
  }
  return { marketplaceDir: fs.realpathSync(destinationDir), sha256: verification.sha256 };
}

export function verifyInstalledPluginDigests({
  pluginDir,
  installedPluginDir,
  expectedMarketplaceDigest,
  expectedPluginSubtreeDigest,
}) {
  const source = verifyPluginDirectoryDigest(pluginDir, expectedMarketplaceDigest);
  const installed = fs.realpathSync(installedPluginDir);
  if (!fs.existsSync(path.join(installed, "plugin.json"))) {
    throw new Error(`Installed APEX plugin missing at ${installed}`);
  }
  const installedTree = hashTree(installed);
  if (installedTree.sha256 !== expectedPluginSubtreeDigest) {
    throw new Error(
      `Installed APEX plugin digest changed: installed=${installedTree.sha256}, expected=${expectedPluginSubtreeDigest}`,
    );
  }
  return {
    marketplaceDigest: source.sha256,
    pluginSubtreeDigest: installedTree.sha256,
  };
}

export function installAndVerifyPlugin({
  pluginDir,
  isolatedHome,
  cwd,
  env,
  expectedDigest = null,
  coreOnly = false,
  skipUpstreamPrerequisites = false,
}) {
  const realPluginDir = fs.realpathSync(path.resolve(pluginDir));
  const { sha256: marketplaceDigest } = verifyPluginDirectoryDigest(realPluginDir, expectedDigest);
  const expectedSubtreeDigest = hashTree(path.join(realPluginDir, "plugins", "apex")).sha256;
  const materializedMarketplaceDir = path.join(isolatedHome, "candidate-marketplace");

  // Wipe any previously installed plugins in isolatedHome so fresh candidate bytes are guaranteed
  const installedPluginsRoot = path.join(isolatedHome, "installed-plugins");
  if (fs.existsSync(installedPluginsRoot)) {
    fs.rmSync(installedPluginsRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  fs.mkdirSync(isolatedHome, { recursive: true });
  const materializedMarketplace = materializeMarketplaceForE2E(
    realPluginDir,
    materializedMarketplaceDir,
    marketplaceDigest,
  ).marketplaceDir;
  ensureIsolatedCopilotCache(isolatedHome, env);

  const runCopilot = (args) => {
    const res = spawnSync("copilot", args, {
      cwd,
      env,
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: 180_000,
    });
    if (res.error || res.status !== 0) {
      throw new Error(
        `copilot ${args.join(" ")} failed (exit ${res.status}):\n${res.stdout ?? ""}\n${res.stderr ?? ""}${res.error ? `\n${res.error.message}` : ""}`,
      );
    }
  };

  const prerequisiteVersions = {};
  if (!skipUpstreamPrerequisites) {
    for (const prereqSpec of ["microsoft-docs@awesome-copilot", "azure@awesome-copilot"]) {
      runCopilot(["plugin", "install", prereqSpec]);
      const pName = prereqSpec.split("@")[0];
      const pRoot = path.join(isolatedHome, "installed-plugins", "awesome-copilot", pName);
      for (const rel of ["plugin.json", ".github/plugin/plugin.json", ".plugin/plugin.json"]) {
        const mf = path.join(pRoot, rel);
        if (fs.existsSync(mf)) {
          prerequisiteVersions[prereqSpec] = readJsonIfExists(mf)?.version ?? "installed";
          break;
        }
      }
    }
  }

  // Re-adding an existing marketplace in a resumed isolatedHome is fine if already present
  const addRes = spawnSync("copilot", ["plugin", "marketplace", "add", materializedMarketplace], {
    cwd,
    env,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: 120_000,
  });
  if (addRes.error || (addRes.status !== 0 && !/already (registered|exists)/i.test(`${addRes.stdout}\n${addRes.stderr}`))) {
    throw new Error(
      `copilot plugin marketplace add failed (exit ${addRes.status}):\n${addRes.stdout ?? ""}\n${addRes.stderr ?? ""}`,
    );
  }

  const ownedPluginNames = coreOnly
    ? ["apex"]
    : ["apex", "apex-diagrams", "apex-rfi-rfp", "apex-ops"];
  const companionDigests = {};
  for (const pName of ownedPluginNames) {
    runCopilot(["plugin", "install", `${pName}@apex-plugins`]);
    const expDigest = hashTree(path.join(realPluginDir, "plugins", pName)).sha256;
    const candDirs = [
      path.join(isolatedHome, "installed-plugins", "apex-plugins", pName),
      path.join(materializedMarketplace, "plugins", pName),
    ];
    const matDir = candDirs.find((p) => fs.existsSync(path.join(p, "plugin.json")));
    if (!matDir) {
      throw new Error(`Installed plugin directory not found for ${pName} in ${JSON.stringify(candDirs)}`);
    }
    const actDigest = hashTree(matDir).sha256;
    if (actDigest !== expDigest) {
      throw new Error(`Installed ${pName} digest mismatch: installed=${actDigest}, candidate=${expDigest}`);
    }
    companionDigests[pName] = actDigest;
  }

  const installedCandidates = [
    path.join(isolatedHome, "installed-plugins", "apex-plugins", "apex"),
    path.join(materializedMarketplace, "plugins", "apex"),
  ];
  const installedDir = installedCandidates.find((p) => fs.existsSync(path.join(p, "plugin.json")));
  if (!installedDir) {
    throw new Error(`Installed plugin directory not found in ${JSON.stringify(installedCandidates)}`);
  }

  return {
    installedDir,
    materializedMarketplaceDir,
    marketplaceDigest,
    pluginSubtreeDigest: expectedSubtreeDigest,
    companionDigests,
    prerequisiteVersions,
    coreOnly,
  };
}
