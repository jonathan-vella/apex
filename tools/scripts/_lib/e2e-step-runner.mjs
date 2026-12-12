import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { validateEstimate } from "../cost-estimate.mjs";
import { resolveContractPath } from "./project-paths.mjs";

export const DEFAULT_STEP_TIMEOUT_MS = 900_000; // 15 minutes per step
export const DEFAULT_MAX_TIMEOUT_RETRIES = 2;

export const CANARY_STEPS = [
  { id: "1", label: "Requirements", owner: "apex:requirements" },
  { id: "2", label: "Architect", owner: "apex:architect" },
  { id: "3_5", label: "Governance", owner: "apex:governance" },
  { id: "4", label: "IaC Planner", owner: "apex:iac-planner" },
  { id: "5", label: "CodeGen", owner: "apex:codegen" },
];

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

function quoteWinCmdArg(arg) {
  const s = String(arg);
  if (/[\r\n]/.test(s)) {
    throw new Error("Windows .cmd/.bat arguments cannot contain newline characters");
  }
  if (s === "") return '""';
  if (!/[\s"&|<>^()%!]/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/**
 * Resolves a command + args for cross-OS execution without `shell: true`
 * (avoiding Node DEP0190 on Windows `.cmd`/`.bat` shims).
 */
export function resolveSpawnCommand(cmd, args = [], platform = process.platform) {
  const isWinCmd = platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
  if (!isWinCmd) {
    return { cmd, args, shell: false, windowsVerbatimArguments: false };
  }
  const comSpec = process.env.ComSpec || "cmd.exe";
  const cmdLine = [quoteWinCmdArg(cmd), ...args.map(quoteWinCmdArg)].join(" ");
  return {
    cmd: comSpec,
    args: ["/d", "/s", "/c", `"${cmdLine}"`],
    shell: false,
    windowsVerbatimArguments: true,
  };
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
    const resolved = resolveSpawnCommand(cmd, args);
    const child = spawn(resolved.cmd, resolved.args, {
      cwd,
      env,
      shell: resolved.shell,
      windowsVerbatimArguments: resolved.windowsVerbatimArguments,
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
  const searchDirs = [path.join(projectDir, "_meta"), path.join(projectDir, "contracts"), projectDir];
  const jsonFiles = [];
  for (const dir of searchDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      if (!/cost.*request/i.test(name)) continue;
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
      if (!/^02-cost-estimate(?:[-a-z0-9._]*)?\.json$/i.test(name)) continue;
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
export function validateStepCompletionReceipt({ workspace, projectName, track, stepId }) {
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
        const resolved = resolveContractPath(projectDir, "04-governance-constraints.json");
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
  priorReviewIds = new Set(),
}) {
  const receipt = validateStepCompletionReceipt({ workspace, projectName, track, stepId });
  const events = summarizeEventsTelemetry(isolatedHome);
  const pricingLedger = summarizePricingLedger(workspace, projectName);
  const stepReviews = events.completedReviews.filter((r) => !r.toolCallId || !priorReviewIds.has(r.toolCallId));

  const notes = [];
  if (receipt.complete) {
    notes.push(`Step ${stepId} is already COMPLETE in persisted state; do not repeat or re-dispatch.`);
  } else {
    notes.push(
      `Resuming Step ${stepId} after interruption (persisted step status: ${receipt.stepStatus}; missing: ${receipt.missingArtifacts.join(", ") || "none"}).`,
    );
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

export function buildScopedStepPrompt({ basePrompt, step, projectName, reconciliation = null }) {
  const lines = [
    basePrompt,
    "",
    `## Step-Scoped Execution Boundary (MANDATORY)`,
    `- Execute ONLY Step ${step.id} (${step.label}, owner ${step.owner}) for project "${projectName}" and stop immediately once Step ${step.id} is marked complete in 00-session-state.json.`,
    `- Do NOT advance into later workflow steps in this invocation (subsequent steps run in their own bounded invocations).`,
    `- Start by inspecting current state with apex_session(action="show", args=["${projectName}"]) so you resume cleanly from persisted artifacts and decisions without repeating completed work.`,
  ];
  if (reconciliation && !reconciliation.receipt.complete) {
    lines.push("", "## Post-Interruption Reconciliation Context", reconciliation.resumeGuidance);
  }
  return lines.join("\n");
}

export function isTimeoutResult(res) {
  if (!res) return false;
  return res.timedOut === true || res.error?.code === "ETIMEDOUT";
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
  basePrompt,
  steps = CANARY_STEPS,
  stepTimeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  maxTimeoutRetries = DEFAULT_MAX_TIMEOUT_RETRIES,
  invokeStep,
  onStepUpdate = null,
}) {
  if (typeof invokeStep !== "function") {
    throw new Error("runAgentDrivenStepPipeline requires an invokeStep function");
  }

  const pipelineStart = Date.now();
  const stepReports = {};
  let prevUsage = summarizeEventsTelemetry(isolatedHome);

  for (const step of steps) {
    const preReceipt = validateStepCompletionReceipt({ workspace, projectName, track, stepId: step.id });
    if (preReceipt.complete) {
      stepReports[step.id] = {
        stepId: step.id,
        label: step.label,
        ok: true,
        outcome: "already_complete",
        durationMs: 0,
        attempts: [],
        receipt: preReceipt,
      };
      if (onStepUpdate) onStepUpdate(stepReports);
      continue;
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

      reconciliation = reconcileStepState({
        workspace,
        projectName,
        track,
        stepId: step.id,
        isolatedHome,
        priorReviewIds,
      });
      const timedOut = isTimeoutResult(res);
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

    stepReports[step.id] = {
      stepId: step.id,
      label: step.label,
      ok: stepPassed,
      outcome: finalOutcome,
      durationMs: Date.now() - stepStart,
      attempts,
      receipt: reconciliation?.receipt ?? preReceipt,
      pricingLedger: reconciliation?.pricingLedger ?? null,
    };
    if (onStepUpdate) onStepUpdate(stepReports);

    if (!stepPassed) {
      const err = new Error(lastError || `Agent-driven canary failed at Step ${step.id}`);
      err.stepReports = stepReports;
      throw err;
    }
  }

  const finalUsage = summarizeEventsTelemetry(isolatedHome);
  return {
    ok: true,
    durationMs: Date.now() - pipelineStart,
    steps: stepReports,
    totals: {
      turnCount: finalUsage.turnCount,
      inputTokens: finalUsage.inputTokens,
      cachedInputTokens: finalUsage.cachedInputTokens,
      outputTokens: finalUsage.outputTokens,
      llmDurationMs: finalUsage.llmDurationMs,
    },
  };
}
