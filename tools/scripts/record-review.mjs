#!/usr/bin/env node
/**
 * Persist independently returned one-shot review JSON from attributed SDK events.
 * Usage: record-review.mjs --events /absolute/events.jsonl --worker-id ID --parent-id root|ID --output PATH
 */
import fs from "node:fs";
import { isDirectCliInvocation } from "./_lib/cli-entry.mjs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import {
  cacheInputs,
  findingId,
  isRecordedReviewer,
  mutableInputProblem,
  STRUCTURED_REVIEWER,
  validateReview,
} from "./validate-challenger-findings.mjs";
import { reviewCompatibility } from "./_lib/review-compatibility.mjs";
import { checkH2Order } from "./check-h2-order.mjs";
import {
  isPrivatePolicyReference,
  resolvePrivatePolicyReference,
  requiredPrivateReviewInputs,
} from "./_lib/project-paths.mjs";

const nonempty = (value) => typeof value === "string" && value.trim().length > 0;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const ACTIVE_REVIEW_LENSES = new Set([
  "comprehensive",
  "security-governance",
  "architecture-reliability",
  "cost-feasibility",
  "governance-reconciliation",
]);
const ACTIVE_ARTIFACT_TYPES = new Set([
  "requirements",
  "architecture",
  "implementation-plan",
  "governance-constraints",
  "cost-estimate",
  "iac-code",
  "design-adr",
  "deployment-preview",
]);
const requireEvidence = (condition, message) => {
  if (!condition) throw new Error(message);
};

function exactly(events, type) {
  const matches = events.filter((event) => event.type === type);
  requireEvidence(matches.length === 1, `Exactly one ${type} is required`);
  return matches[0];
}

function isCompleteReviewEntry(entry) {
  if (!object(entry)) return false;
  if (Object.keys(entry).some((key) => key !== key.trim())) return false;
  return (
    entry.schema_version === "1.0" &&
    nonempty(entry.challenged_artifact) &&
    ACTIVE_ARTIFACT_TYPES.has(entry.artifact_type) &&
    ACTIVE_REVIEW_LENSES.has(entry.review_focus) &&
    Number.isInteger(entry.pass_number) &&
    entry.pass_number > 0 &&
    ["APPROVED", "NEEDS_REVISION", "BLOCKED"].includes(entry.overall_assessment) &&
    Array.isArray(entry.findings) &&
    (!Object.hasOwn(entry, "cache_inputs") || object(entry.cache_inputs))
  );
}

function isCompleteReviewDoc(doc) {
  if (!object(doc)) return false;
  if (Array.isArray(doc.batch_results)) {
    return doc.batch_results.length > 0 && doc.batch_results.every(isCompleteReviewEntry);
  }
  return isCompleteReviewEntry(doc);
}

export function parseReviewJson(content) {
  const parsed = extractReviewJson(content);
  // Drop a review_execution that claims no provenance identity; the recorder stamps its own.
  for (const entry of [parsed, ...(Array.isArray(parsed.batch_results) ? parsed.batch_results : [])]) {
    const claimed = entry?.review_execution;
    if (["reviewer", "worker_id", "parent_id", "completed_at"].every((key) => claimed?.[key] === undefined)) {
      delete entry?.review_execution;
    }
  }
  return parsed;
}

function extractReviewJson(content) {
  requireEvidence(nonempty(content), "Final JSON response is empty");
  const trimmed = content.trim();
  try {
    const parsed = JSON.parse(trimmed);
    requireEvidence(object(parsed), "Final response must be a JSON object");
    return parsed;
  } catch {
    // Fall back to extracting a single unambiguous fenced or embedded JSON object.
  }
  const candidates = [];
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of trimmed.matchAll(fenceRegex)) {
    try {
      const parsed = JSON.parse(match[1].trim());
      if (object(parsed)) candidates.push(parsed);
    } catch {
      // Ignore non-JSON fences.
    }
  }
  if (candidates.length === 0) {
    let depth = 0;
    let start = -1;
    let inString = false;
    let escaped = false;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") {
        if (depth === 0) start = i;
        depth++;
      } else if (ch === "}" && depth > 0) {
        depth--;
        if (depth === 0 && start !== -1) {
          try {
            const parsed = JSON.parse(trimmed.slice(start, i + 1));
            if (object(parsed)) candidates.push(parsed);
          } catch {
            // Continue scanning.
          }
          start = -1;
        }
      }
    }
  }
  if (candidates.length > 1) {
    const complete = candidates.filter(isCompleteReviewDoc);
    if (complete.length === 1) return complete[0];
  }
  requireEvidence(
    candidates.length === 1,
    candidates.length > 1
      ? "Final response must contain one unambiguous JSON review object"
      : "Final response must be one raw JSON object without Markdown fences or prose",
  );
  return candidates[0];
}

function stripHexWhitespace(value) {
  if (typeof value !== "string") return value;
  const compact = value.replace(/\s+/g, "");
  return /^[0-9a-f]{64}$/i.test(compact) ? compact : value;
}

export function normalizeReviewDoc(doc, input, root) {
  const entries = Array.isArray(doc.batch_results) ? doc.batch_results : [doc];
  for (const entry of entries) {
    if (!object(entry)) continue;
    // Constant field that low-tier reviewers omit; a wrong value still fails validation.
    if (!Object.hasOwn(entry, "schema_version")) entry.schema_version = "1.0";
    if (
      nonempty(entry.challenged_artifact) &&
      nonempty(input?.artifact_path) &&
      path.resolve(root, entry.challenged_artifact) === path.resolve(root, input.artifact_path)
    ) {
      entry.challenged_artifact = input.artifact_path;
    }
    if (object(input?.cache_inputs) && !Object.hasOwn(entry, "cache_inputs")) {
      entry.cache_inputs = structuredClone(input.cache_inputs);
    } else if (object(entry.cache_inputs)) {
      for (const [k, v] of Object.entries(entry.cache_inputs)) {
        if (/(?:_sha|_hash)$/.test(k) && typeof v === "string") {
          entry.cache_inputs[k] = stripHexWhitespace(v);
        }
      }
    }
    if (Array.isArray(input?.supporting_inputs) && !Object.hasOwn(entry, "supporting_inputs")) {
      entry.supporting_inputs = structuredClone(input.supporting_inputs);
    } else if (Array.isArray(entry.supporting_inputs)) {
      for (const item of entry.supporting_inputs) {
        if (object(item) && typeof item.sha256 === "string") {
          item.sha256 = stripHexWhitespace(item.sha256);
        }
      }
    }
    if (!Array.isArray(entry.findings)) continue;
    for (const finding of entry.findings) {
      if (!object(finding)) continue;
      if (typeof finding.traces_to === "string") {
        finding.traces_to = finding.traces_to.trim() ? [finding.traces_to] : [];
      }
      if (
        object(finding.suggested_fix) &&
        nonempty(finding.suggested_fix.artifact_path) &&
        nonempty(input?.artifact_path) &&
        path.resolve(root, finding.suggested_fix.artifact_path) === path.resolve(root, input.artifact_path)
      ) {
        finding.suggested_fix.artifact_path = input.artifact_path;
      }
      if (nonempty(finding.category) && nonempty(finding.claim) && nonempty(finding.artifact_section)) {
        finding.id = findingId(finding);
      }
    }
    for (const [field, severity] of [
      ["must_fix_count", "must_fix"],
      ["should_fix_count", "should_fix"],
      ["suggestion_count", "suggestion"],
    ]) {
      entry[field] = entry.findings.filter((finding) => object(finding) && finding.severity === severity).length;
    }
  }
}

function parseLeadingJsonObject(text) {
  const trimmed = String(text ?? "").trimStart();
  if (!trimmed.startsWith("{")) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        const parsed = JSON.parse(trimmed.slice(0, i + 1));
        return object(parsed) ? parsed : null;
      }
    }
  }
  return null;
}

export function parseReviewEnvelopeHeader(prompt) {
  if (typeof prompt !== "string") return null;
  const inlineMatch = prompt.match(/^APEX_REVIEW\r?\n/);
  if (inlineMatch) {
    try {
      const parsed = parseLeadingJsonObject(prompt.slice(inlineMatch[0].length));
      return parsed ? { kind: "inline", payload: parsed } : null;
    } catch {
      return null;
    }
  }
  const fileMatch = prompt.match(/^APEX_REVIEW_FILE\r?\n/);
  if (fileMatch) {
    try {
      const parsed = parseLeadingJsonObject(prompt.slice(fileMatch[0].length));
      return parsed ? { kind: "file", payload: parsed } : null;
    } catch {
      return null;
    }
  }
  return null;
}

function matchesRequest(prompt, requestId) {
  const header = parseReviewEnvelopeHeader(prompt);
  return Boolean(header && header.payload.request_id === requestId);
}

function loadVerifiedReviewFileEnvelope(envelope, root) {
  const allowedKeys = new Set([
    "request_id",
    "project_name",
    "step",
    "review_depth",
    "request_path",
    "request_sha256",
    "private_inputs",
    "instructions",
  ]);
  for (const key of Object.keys(envelope)) {
    requireEvidence(allowedKeys.has(key), `Unsupported APEX_REVIEW_FILE field: ${key}`);
  }
  requireEvidence(
    nonempty(envelope.request_id) &&
      nonempty(envelope.project_name) &&
      nonempty(envelope.step) &&
      ["default", "deep"].includes(envelope.review_depth) &&
      nonempty(envelope.request_path) &&
      /^[a-f0-9]{64}$/.test(envelope.request_sha256 ?? ""),
    "APEX_REVIEW_FILE requires request_id, project_name, step, review_depth, request_path, and 64-hex request_sha256",
  );
  const resolvedRoot = path.resolve(root);
  const realRoot = fs.realpathSync(root);
  let normalizedRequestPath = String(envelope.request_path).trim();
  if (path.isAbsolute(normalizedRequestPath)) {
    const candidate = path.resolve(normalizedRequestPath);
    const relFromResolved = path.relative(resolvedRoot, candidate);
    const relFromReal = path.relative(realRoot, candidate);
    const rel =
      relFromResolved !== "" && !relFromResolved.startsWith("..") && !path.isAbsolute(relFromResolved)
        ? relFromResolved
        : relFromReal;
    requireEvidence(
      rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel),
      "APEX_REVIEW_FILE request_path must be a normalized workspace-relative path",
    );
    normalizedRequestPath = rel.split(path.sep).join("/");
  } else {
    normalizedRequestPath = normalizedRequestPath.replace(/\\/g, "/");
  }
  requireEvidence(
    !path.isAbsolute(normalizedRequestPath) &&
      !normalizedRequestPath.includes("\\") &&
      !normalizedRequestPath.split("/").some((part) => ["", ".", ".."].includes(part)),
    "APEX_REVIEW_FILE request_path must be a normalized workspace-relative path",
  );
  let cursor = realRoot;
  for (const part of normalizedRequestPath.split("/")) {
    cursor = path.join(cursor, part);
    const stat = fs.lstatSync(cursor);
    requireEvidence(!stat.isSymbolicLink(), "APEX_REVIEW_FILE request_path must not traverse symlinks");
  }
  requireEvidence(fs.statSync(cursor).isFile(), "APEX_REVIEW_FILE request_path must be a regular file");
  const rawBytes = fs.readFileSync(cursor);
  const actualSha = createHash("sha256").update(rawBytes).digest("hex");
  requireEvidence(
    actualSha === envelope.request_sha256,
    "APEX_REVIEW_FILE request_sha256 does not match current request file bytes",
  );
  const input = JSON.parse(rawBytes.toString("utf8"));
  requireEvidence(object(input), "Saved review request file must contain one JSON object");
  requireEvidence(
    nonempty(input.project_name) &&
      cursor.startsWith(`${path.join(realRoot, "agent-output", input.project_name, "_meta")}${path.sep}`),
    "APEX_REVIEW_FILE request_path must reside under agent-output/<project_name>/_meta/",
  );
  requireEvidence(
    input.request_id === envelope.request_id &&
      input.project_name === envelope.project_name &&
      input.step === envelope.step &&
      input.review_depth === envelope.review_depth,
    "APEX_REVIEW_FILE header fields differ from the saved review request",
  );
  requireEvidence(
    !Object.hasOwn(input, "private_inputs"),
    "Saved review request must not persist literal private_inputs",
  );
  if (envelope.private_inputs !== undefined) {
    input.private_inputs = structuredClone(envelope.private_inputs);
  }
  return input;
}

function isReviewerTask(event) {
  return (
    event.type === "tool.execution_start" &&
    event.data?.toolName === "task" &&
    isRecordedReviewer(event.data.arguments?.agent_type)
  );
}

// An APEX_REVIEW prompt that names the request but is not followed by the JSON envelope.
function isMalformedDispatch(event, requestId) {
  if (!isReviewerTask(event)) return false;
  const prompt = event.data.arguments.prompt;
  return (
    typeof prompt === "string" &&
    /^APEX_REVIEW(?:_FILE)?\s/.test(prompt) &&
    !parseReviewEnvelopeHeader(prompt) &&
    prompt.split(/[\s"',:]+/).includes(requestId)
  );
}

function resolveReviewer(events, requestId) {
  const dispatches = events.filter(
    (event) => isReviewerTask(event) && matchesRequest(event.data.arguments.prompt, requestId),
  );
  if (dispatches.length === 0) {
    requireEvidence(
      !events.some((event) => isMalformedDispatch(event, requestId)),
      `Review dispatch for ${requestId} must be APEX_REVIEW followed by the preflighted JSON object; dispatch it again`,
    );
    const requests = events.filter(
      (event) => event.type === "user.message" && matchesRequest(event.data?.content, requestId),
    );
    const starts = events.filter(
      (event) =>
        event.type === "subagent.started" &&
        isRecordedReviewer(event.data?.agentName) &&
        event.data?.executionMode === "sync" &&
        event.data?.resumable === false &&
        nonempty(event.agentId) &&
        nonempty(event.data?.toolCallId) &&
        requests.some((request) => request.agentId === event.agentId),
    );
    requireEvidence(
      requests.length === 1 && starts.length === 1,
      "Request ID must identify exactly one review dispatch in --events",
    );
    return { workerId: starts[0].agentId, parentId: starts[0].data.parentId ?? "root" };
  }
  requireEvidence(dispatches.length === 1, "Request ID must identify exactly one review dispatch in --events");
  const dispatch = dispatches[0];
  const starts = events.filter(
    (event) =>
      event.type === "subagent.started" &&
      event.data?.toolCallId === dispatch.data.toolCallId &&
      event.data?.agentName === dispatch.data.arguments.agent_type &&
      nonempty(event.agentId),
  );
  requireEvidence(starts.length === 1, "Review dispatch must identify exactly one worker");
  return { workerId: starts[0].agentId, parentId: dispatch.agentId ?? "root" };
}

function parseEvents(eventsPath, { allowTrailingPartial = false } = {}) {
  requireEvidence(path.isAbsolute(eventsPath), "--events must be an absolute native events.jsonl path");
  const rawLines = fs.readFileSync(eventsPath, "utf8").split(/\r?\n/);
  const nonEmpty = rawLines.filter((line) => line.trim());
  const events = [];
  for (const [index, line] of nonEmpty.entries()) {
    try {
      const event = JSON.parse(line);
      requireEvidence(object(event), "not an event object");
      events.push(event);
    } catch (error) {
      if (allowTrailingPartial && index === nonEmpty.length - 1 && rawLines.at(-1)?.trim() === line.trim()) break;
      throw new Error(`Invalid event record ${index + 1}: ${error.message}`, { cause: error });
    }
  }
  return events;
}

// A session interrupted mid-review leaves a worker that never completes.
function isAbandonedReview(events, requestId) {
  let workerId;
  try {
    ({ workerId } = resolveReviewer(events, requestId));
  } catch {
    return false;
  }
  return !events.some((event) => event.type === "subagent.completed" && event.agentId === workerId);
}

function hasRequestCandidate(events, requestId) {
  const hasDispatch = events.some(
    (event) =>
      (isReviewerTask(event) && matchesRequest(event.data.arguments.prompt, requestId)) ||
      isMalformedDispatch(event, requestId),
  );
  if (hasDispatch) return true;
  const requests = events.filter(
    (event) => event.type === "user.message" && matchesRequest(event.data?.content, requestId),
  );
  return (
    requests.length > 0 &&
    events.some(
      (event) =>
        event.type === "subagent.started" &&
        isRecordedReviewer(event.data?.agentName) &&
        event.data?.executionMode === "sync" &&
        event.data?.resumable === false &&
        nonempty(event.agentId) &&
        nonempty(event.data?.toolCallId) &&
        requests.some((request) => request.agentId === event.agentId),
    )
  );
}

export function resolveEventsFromDir(eventsDir, requestId, { allowTrailingPartial = true } = {}) {
  requireEvidence(
    nonempty(eventsDir) && path.isAbsolute(eventsDir) && !eventsDir.split(/[\\/]/).includes(".."),
    "--events-dir must be a normalized absolute directory path",
  );
  requireEvidence(nonempty(requestId), "--events-dir requires --request-id");
  const dirStat = fs.lstatSync(eventsDir);
  requireEvidence(!dirStat.isSymbolicLink() && dirStat.isDirectory(), "--events-dir must be a real directory");
  const candidates = [];
  const direct = path.join(eventsDir, "events.jsonl");
  if (fs.existsSync(direct)) {
    const stat = fs.lstatSync(direct);
    requireEvidence(!stat.isSymbolicLink(), "Symlinked events.jsonl in --events-dir is forbidden");
    if (stat.isFile()) candidates.push(direct);
  }
  const entries = fs.readdirSync(eventsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  requireEvidence(entries.length <= 2000, "--events-dir exceeds bounded session scan limit");
  for (const entry of entries) {
    if (entry.name === "events.jsonl") continue;
    const childPath = path.join(eventsDir, entry.name);
    const childStat = fs.lstatSync(childPath);
    if (childStat.isSymbolicLink()) continue;
    if (!childStat.isDirectory()) continue;
    const nested = path.join(childPath, "events.jsonl");
    try {
      const nestedStat = fs.lstatSync(nested);
      requireEvidence(!nestedStat.isSymbolicLink(), "Symlinked nested events.jsonl in --events-dir is forbidden");
      if (nestedStat.isFile()) candidates.push(nested);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const found = [];
  for (const candidate of candidates) {
    const parsed = parseEvents(candidate, { allowTrailingPartial });
    if (hasRequestCandidate(parsed, requestId)) {
      found.push({ candidate, abandoned: isAbandonedReview(parsed, requestId) });
    }
  }
  const live = found.filter((entry) => !entry.abandoned);
  const matches = (live.length ? live : found).map((entry) => entry.candidate);
  requireEvidence(
    matches.length === 1,
    matches.length > 1
      ? `Ambiguous request ID ${requestId} matched multiple session logs in --events-dir`
      : `Request ID ${requestId} was not found in --events-dir`,
  );
  return matches[0];
}

function resolveRootHookDispatch(events, call) {
  const preStarts = events.filter(
    (event) =>
      event.type === "hook.start" &&
      event.data?.hookType === "preToolUse" &&
      (event.agentId ?? "root") === "root" &&
      Array.isArray(event.data?.input?.toolCalls) &&
      event.data.input.toolCalls.some((item) => item?.id === call),
  );
  const preStart = exactly(preStarts, "hook.start");
  const toolCalls = preStart.data.input.toolCalls.filter((item) => item?.id === call);
  requireEvidence(
    toolCalls.length === 1 && nonempty(preStart.data?.hookInvocationId),
    "Exactly one preToolUse toolCall record is required",
  );
  const preEnds = events.filter(
    (event) =>
      event.type === "hook.end" &&
      event.data?.hookType === "preToolUse" &&
      (event.agentId ?? "root") === "root" &&
      event.data?.hookInvocationId === preStart.data.hookInvocationId,
  );
  const preEnd = exactly(preEnds, "hook.end");
  const postStarts = events.filter(
    (event) =>
      event.type === "hook.start" &&
      event.data?.hookType === "postToolUse" &&
      (event.agentId ?? "root") === "root" &&
      event.data?.input?.toolCallId === call,
  );
  const postStart = exactly(postStarts, "hook.start");
  requireEvidence(nonempty(postStart.data?.hookInvocationId), "postToolUse hookInvocationId is required");
  const postEnds = events.filter(
    (event) =>
      event.type === "hook.end" &&
      event.data?.hookType === "postToolUse" &&
      (event.agentId ?? "root") === "root" &&
      event.data?.hookInvocationId === postStart.data.hookInvocationId,
  );
  const postEnd = exactly(postEnds, "hook.end");
  const callSpec = toolCalls[0];
  requireEvidence(
    preEnd.data?.success === true &&
      postEnd.data?.success === true &&
      callSpec?.name === "task" &&
      postStart.data?.input?.toolName === "task" &&
      isDeepStrictEqual(postStart.data?.input?.toolArgs, callSpec.args) &&
      postStart.data?.input?.toolResult?.resultType === "success",
    "Root hook dispatch and completion must match one successful task invocation",
  );
  return {
    args: callSpec.args,
    dispatchEvents: [preStart, preEnd, postStart, postEnd],
    orderedBounds: [preStart, preEnd, postStart, postEnd],
  };
}

// A view starting past EOF reads nothing new, provided an earlier successful view already covered the whole file.
export function viewedWholeFileEarlier(events, failedStart, failedFinish) {
  const beyondEnd = /^Invalid view_range: start line \(\d+\) is beyond the end of the file\. The file has (\d+) lines\./.exec(
    String(failedFinish.data?.result?.content ?? "").trim(),
  );
  const target = failedStart.data?.arguments?.path;
  if (failedStart.data?.toolName !== "view" || !target || !beyondEnd) return false;
  return events.slice(0, events.indexOf(failedStart)).some((start) => {
    if (start.type !== "tool.execution_start" || start.data?.toolName !== "view") return false;
    if (start.data.arguments?.path !== target) return false;
    const [first = 1, last = -1] = start.data.arguments.view_range ?? [];
    if (first !== 1 || (last !== -1 && last < Number(beyondEnd[1]))) return false;
    return events.some(
      (finish) =>
        finish.type === "tool.execution_complete" &&
        finish.data?.toolCallId === start.data.toolCallId &&
        finish.data.success === true &&
        !finish.data.error,
    );
  });
}

// A mistyped path reads nothing, provided the worker also read a file of that name successfully.
export function viewedSameNameElsewhere(events, failedStart, failedFinish) {
  const target = failedStart.data?.arguments?.path;
  const message = failedFinish.data?.error?.message ?? failedFinish.data?.result?.message;
  if (failedStart.data?.toolName !== "view" || !target || message !== "Path does not exist") return false;
  if (fs.existsSync(target)) return false;
  return events.some(
    (start) =>
      start.type === "tool.execution_start" &&
      start.data?.toolName === "view" &&
      path.basename(start.data.arguments?.path ?? "") === path.basename(target) &&
      events.some(
        (finish) =>
          finish.type === "tool.execution_complete" &&
          finish.data?.toolCallId === start.data.toolCallId &&
          finish.data.success === true &&
          !finish.data.error,
      ),
  );
}

export function extractReview(events, workerId, parentId, { root = process.cwd() } = {}) {
  requireEvidence(
    nonempty(workerId) && nonempty(parentId) && workerId !== parentId && workerId !== "root",
    "Exact distinct worker and parent identities are required",
  );
  const worker = events.filter((event) => event.agentId === workerId);
  const start = exactly(worker, "subagent.started");
  const configured = exactly(worker, "subagent.configured");
  const completed = exactly(worker, "subagent.completed");
  const reviewer = start.data?.agentName;
  const call = start.data?.toolCallId;
  const effectiveParent =
    start.data?.parentId ?? (parentId === "root" && start.data?.resumable === false ? "root" : undefined);
  const oneShotConfig =
    object(configured.data) &&
    (configured.data.multiTurn !== true || (start.data?.executionMode === "sync" && start.data?.resumable === false));
  requireEvidence(
    nonempty(call) &&
      isRecordedReviewer(reviewer) &&
      start.data.executionMode === "sync" &&
      effectiveParent === parentId &&
      oneShotConfig &&
      completed.data?.toolCallId === call &&
      nonempty(completed.timestamp) &&
      Number.isFinite(Date.parse(completed.timestamp)),
    "Attributed one-shot configuration, identity, parent, or completion is invalid",
  );
  const linked = events.filter((event) => event.data?.toolCallId === call);
  requireEvidence(
    exactly(linked, "subagent.started") === start && exactly(linked, "subagent.completed") === completed,
    "Dispatch must identify exactly one worker and completion",
  );
  const hasNativeTaskEvents = linked.some(
    (event) => event.type === "tool.execution_start" || event.type === "tool.execution_complete",
  );
  let args;
  let dispatch;
  let finished;
  let rootHookBounds = null;
  let parentBoundaryEvents;
  const dispatchError =
    "Exactly one successful matching parent task dispatch without caller overrides is required; " +
    "to retry, dispatch under a new request_id and omit model, reasoning_effort and context_tier";
  if (hasNativeTaskEvents || parentId !== "root") {
    dispatch = exactly(linked, "tool.execution_start");
    finished = exactly(linked, "tool.execution_complete");
    args = dispatch.data.arguments;
    requireEvidence(
      dispatch.data.toolName === "task" &&
        (dispatch.agentId ?? "root") === parentId &&
        object(args) &&
        args.agent_type === reviewer &&
        (!Object.hasOwn(args, "mode") || args.mode === "sync") &&
        !["model", "reasoning_effort", "context_tier"].some((key) => Object.hasOwn(args, key)) &&
        (finished.agentId ?? "root") === parentId &&
        finished.data.success === true,
      dispatchError,
    );
    parentBoundaryEvents = [finished];
  } else {
    requireEvidence(
      start.data?.parentId === undefined && start.data?.resumable === false,
      "Root buffered review dispatch requires one-shot root subagent telemetry",
    );
    const rootHook = resolveRootHookDispatch(events, call);
    args = rootHook.args;
    rootHookBounds = rootHook.orderedBounds;
    parentBoundaryEvents = rootHook.dispatchEvents;
    requireEvidence(
      object(args) &&
        args.agent_type === reviewer &&
        (!Object.hasOwn(args, "mode") || args.mode === "sync") &&
        !["model", "reasoning_effort", "context_tier"].some((key) => Object.hasOwn(args, key)),
      dispatchError,
    );
  }
  const envelopeHeader = parseReviewEnvelopeHeader(args.prompt);
  requireEvidence(
    Boolean(envelopeHeader),
    "Task prompt must be APEX_REVIEW or APEX_REVIEW_FILE followed by one JSON object",
  );
  const input =
    envelopeHeader.kind === "file"
      ? loadVerifiedReviewFileEnvelope(envelopeHeader.payload, root)
      : envelopeHeader.payload;
  requireEvidence(object(input), "Review input must be an object");
  requireEvidence(
    nonempty(input.request_id) && nonempty(input.step) && ["default", "deep"].includes(input.review_depth),
    "Review request_id, step and review_depth must be explicit",
  );
  const user = exactly(worker, "user.message");
  const turns = [];
  const turnIds = new Set();
  let active;
  for (const event of worker) {
    const data = event.data ?? {};
    if (event.type === "assistant.turn_start") {
      requireEvidence(
        !active &&
          nonempty(data.turnId) &&
          !turnIds.has(data.turnId) &&
          data.interactionId === user.data?.interactionId &&
          data.parentToolCallId === call,
        "Worker turns require unique linked identities without overlap",
      );
      turnIds.add(data.turnId);
      active = { start: event, responses: [] };
      turns.push(active);
    } else if (["assistant.message", "assistant.turn_end"].includes(event.type)) {
      requireEvidence(
        active &&
          data.turnId === active.start.data.turnId &&
          (event.type === "assistant.message"
            ? data.parentToolCallId === undefined || data.parentToolCallId === call
            : data.parentToolCallId === call) &&
          (event.type === "assistant.message"
            ? data.interactionId === user.data?.interactionId
            : data.interactionId === undefined || data.interactionId === user.data?.interactionId),
        "Worker interaction lacks exact linked identity or final response",
      );
      if (event.type === "assistant.message") active.responses.push(event);
      else {
        requireEvidence(active.responses.length > 0, "Completed worker turn lacks an assistant response");
        active.end = event;
        active = undefined;
      }
    }
  }
  requireEvidence(turns.length > 0 && !active, "Worker interaction has missing or incomplete turns");
  const turnStart = turns[0].start;
  const responses = worker.filter((event) => event.type === "assistant.message");
  const rawFinals = responses.filter(
    (event) => !event.data?.toolRequests || (Array.isArray(event.data.toolRequests) && !event.data.toolRequests.length),
  );
  const finals = rawFinals.length > 1 ? rawFinals.filter((event) => nonempty(event.data?.content)) : rawFinals;
  requireEvidence(finals.length === 1, "Exactly one unambiguous final assistant response is required");
  const response = finals[0];
  requireEvidence(
    user.data?.content === args.prompt &&
      nonempty(user.data.source) &&
      nonempty(user.data.parentAgentTaskId) &&
      nonempty(user.data.interactionId) &&
      nonempty(user.data.turnId) &&
      turnStart.data.turnId === user.data.turnId &&
      responses.every(
        (event) =>
          event.data.toolRequests === undefined ||
          (Array.isArray(event.data.toolRequests) && event.data.toolRequests.every((request) => object(request))),
      ),
    "Worker interaction lacks exact linked identity or final response",
  );
  // Parent task records can be flushed after the complete worker stream; root hook bounds wrap the worker stream live.
  const ordered = [
    start,
    configured,
    user,
    ...turns.flatMap((turn) => [turn.start, ...turn.responses, turn.end]),
    completed,
  ];
  const parentOrdered = rootHookBounds
    ? events.indexOf(rootHookBounds[0]) < events.indexOf(rootHookBounds[1]) &&
      events.indexOf(rootHookBounds[1]) < events.indexOf(start) &&
      events.indexOf(completed) < events.indexOf(rootHookBounds[2]) &&
      events.indexOf(rootHookBounds[2]) < events.indexOf(rootHookBounds[3])
    : events.indexOf(dispatch) < events.indexOf(finished);
  requireEvidence(
    ordered.every((event, index) => index === 0 || events.indexOf(ordered[index - 1]) < events.indexOf(event)) &&
      parentOrdered &&
      responses.at(-1) === response,
    "Dispatch, complete worker interaction, and completion must be ordered",
  );
  const delegate = (name) =>
    typeof name === "string" && /(?:^|[./_-])(task|write_agent|create_session|send_message)$/.test(name);
  requireEvidence(
    !events.some((event) => event.type === "subagent.started" && event.data?.parentId === workerId) &&
      !worker.some(
        (event) =>
          delegate(event.data?.toolName) ||
          event.data?.toolRequests?.some((request) =>
            delegate(request.name ?? request.toolName ?? request.function?.name),
          ),
      ),
    "Nested delegation is not allowed",
  );
  for (const event of [...worker, ...parentBoundaryEvents]) {
    if (event.type === "tool.execution_complete" && event !== finished) continue;
    requireEvidence(
      !/(?:^|[._])(?:error|failed|cancelled|aborted)$/.test(event.type) &&
        event.data?.success !== false &&
        !event.data?.error &&
        !event.data?.isError &&
        !event.data?.result?.isError &&
        !["failed", "cancelled", "aborted", "error"].includes(event.data?.status),
      "Review execution contains an error or failed operation",
    );
  }
  const toolEvents = worker.filter((event) =>
    ["tool.execution_start", "tool.execution_complete", "external_tool.requested", "external_tool.completed"].includes(
      event.type,
    ),
  );
  const recoveredReads = new Set();
  let correctedPrivateRead;
  for (const event of toolEvents) {
    const turn = turns.find(
      (candidate) =>
        events.indexOf(candidate.start) < events.indexOf(event) &&
        events.indexOf(event) < events.indexOf(candidate.end),
    );
    requireEvidence(
      turn &&
        (event.data?.turnId === undefined || event.data.turnId === turn.start.data.turnId) &&
        (event.data?.interactionId === undefined || event.data.interactionId === user.data.interactionId) &&
        (event.data?.parentToolCallId === undefined || event.data.parentToolCallId === call),
      "Worker tool activity must be linked to its completed turn",
    );
    const external = event.type.startsWith("external_tool.");
    const linkedTool = worker.filter((candidate) => candidate.data?.toolCallId === event.data?.toolCallId);
    const toolStart = exactly(linkedTool, external ? "external_tool.requested" : "tool.execution_start");
    const toolFinish = exactly(linkedTool, external ? "external_tool.completed" : "tool.execution_complete");
    const successful = (finish) =>
      finish.data?.success === true && !finish.data.error && !finish.data.isError && !finish.data.result?.isError;
    let recovered = false;
    if (!external && !successful(toolFinish)) {
      const readPath = toolStart.data?.arguments?.path;
      const message = toolFinish.data?.error?.message ?? toolFinish.data?.result?.message;
      const resultContent = typeof toolFinish.data?.result?.content === "string" ? toolFinish.data.result.content.trim() : "";
      const errorCode = toolFinish.data?.error?.code ?? toolFinish.data?.result?.code;
      const privateInput =
        nonempty(readPath) &&
        path.isAbsolute(readPath) &&
        Array.isArray(input.private_inputs) &&
        input.private_inputs.find(
          (entry) =>
            object(entry) &&
            nonempty(entry.read_path) &&
            path.isAbsolute(entry.read_path) &&
            path.basename(readPath) === path.basename(entry.read_path),
        );
      const notFoundMessages = new Set([
        "File not found",
        "Path does not exist",
        `File not found: ${readPath}`,
        `Path ${readPath} does not exist. Please provide a valid path.`,
        `ENOENT: no such file or directory, open '${readPath}'`,
      ]);
      const privateCorrection =
        privateInput &&
        (errorCode === undefined || ["failure", "ENOENT"].includes(errorCode)) &&
        (notFoundMessages.has(message) || notFoundMessages.has(resultContent)) &&
        (correctedPrivateRead === undefined || correctedPrivateRead === toolFinish.data.toolCallId);
      const retryPath = privateCorrection ? privateInput.read_path : readPath;
      const previewRetryPath =
        privateCorrection && nonempty(privateInput?.preview_read_path)
          ? privateInput.preview_read_path
          : Array.isArray(input.private_inputs) && nonempty(readPath)
            ? privatePreviewPath(input.private_inputs, readPath)
            : null;
      const isSearchTool = ["rg", "grep"].includes(toolStart.data?.toolName);
      const searchScope = toolStart.data?.arguments?.paths ?? toolStart.data?.arguments?.path ?? null;
      const validSearchScope =
        searchScope === null ||
        nonempty(searchScope) ||
        (Array.isArray(searchScope) && searchScope.length > 0 && searchScope.every(nonempty));
      const isViewRangeOrLargeError = (txt) =>
        txt === "view_range out of bounds" ||
        /^Invalid view_range\b/i.test(String(txt ?? "")) ||
        /^File too large\b/i.test(String(txt ?? ""));
      const recoveredView =
        toolStart.data?.toolName === "view" &&
        nonempty(readPath) &&
        (isViewRangeOrLargeError(message) || isViewRangeOrLargeError(resultContent) || privateCorrection) &&
        worker.some(
          (retry) =>
            retry.type === "tool.execution_start" &&
            retry.data?.toolName === "view" &&
            (samePath(retry.data?.arguments?.path, retryPath) ||
              (nonempty(previewRetryPath) && samePath(retry.data?.arguments?.path, previewRetryPath))) &&
            events.indexOf(retry) > events.indexOf(toolFinish) &&
            worker.some(
              (finish) =>
                finish.type === "tool.execution_complete" &&
                finish.data?.toolCallId === retry.data.toolCallId &&
                successful(finish) &&
                events.indexOf(finish) > events.indexOf(retry) &&
                events.indexOf(finish) < events.indexOf(response),
            ),
        );
      const recoveredSearch =
        isSearchTool &&
        validSearchScope &&
        typeof message === "string" &&
        /^(?:rg:\s*)?regex parse error\b/i.test(message.trim()) &&
        worker.some(
          (retry) =>
            retry.type === "tool.execution_start" &&
            ["rg", "grep"].includes(retry.data?.toolName) &&
            isDeepStrictEqual(retry.data?.arguments?.paths ?? retry.data?.arguments?.path ?? null, searchScope) &&
            events.indexOf(retry) > events.indexOf(toolFinish) &&
            worker.some(
              (finish) =>
                finish.type === "tool.execution_complete" &&
                finish.data?.toolCallId === retry.data.toolCallId &&
                successful(finish) &&
                events.indexOf(finish) > events.indexOf(retry) &&
                events.indexOf(finish) < events.indexOf(response),
            ),
        );
      recovered =
        Boolean(recoveredView || recoveredSearch) ||
        viewedWholeFileEarlier(worker, toolStart, toolFinish) ||
        viewedSameNameElsewhere(worker, toolStart, toolFinish);
      if (recovered) {
        recoveredReads.add(toolFinish.data.toolCallId);
        if (privateCorrection) correctedPrivateRead = toolFinish.data.toolCallId;
      }
    }
    requireEvidence(
      nonempty(event.data?.toolCallId) &&
        events.indexOf(turn.start) < events.indexOf(toolStart) &&
        events.indexOf(toolStart) < events.indexOf(toolFinish) &&
        events.indexOf(toolFinish) < events.indexOf(turn.end) &&
        (successful(toolFinish) || recovered),
      "Worker tool calls must complete successfully",
    );
  }
  const doc = parseReviewJson(response.data?.content);
  if (reviewer === STRUCTURED_REVIEWER && doc?.status === "FAILED") {
    requireEvidence(nonempty(doc.stage) && nonempty(doc.error), "Reviewer execution failure requires stage and error");
    throw new Error(`Reviewer execution failed at ${doc.stage}: ${doc.error}`);
  }
  requireEvidence(
    object(doc) && !Object.hasOwn(doc, "review_execution"),
    "Expected raw review JSON without provenance",
  );
  return {
    input,
    doc,
    execution: {
      reviewer,
      worker_id: workerId,
      parent_id: parentId,
      tool_call_id: call,
      completed_at: completed.timestamp,
      request_id: input.request_id,
      step: input.step,
      review_depth: input.review_depth,
      project_name: input.project_name,
      ...(recoveredReads.size ? { recovered_read_calls: [...recoveredReads] } : {}),
    },
  };
}

function outputPath(root, project, output) {
  requireEvidence(nonempty(project) && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(project), "Invalid project_name");
  requireEvidence(nonempty(output), "Missing output path");
  requireEvidence(!output.split(/[\\/]/).includes(".."), "Output traversal is forbidden");
  const resolved = path.resolve(root, output);
  const projectRoot = path.join(root, "agent-output", project);
  requireEvidence(
    resolved.startsWith(`${projectRoot}${path.sep}`) && resolved.endsWith(".json"),
    "Output must be JSON within agent-output/<project_name>/",
  );
  const relative = path.relative(root, resolved);
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    try {
      requireEvidence(!fs.lstatSync(current).isSymbolicLink(), "Output symlink escape is forbidden");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  requireEvidence(fs.statSync(path.dirname(resolved)).isDirectory(), "Output directory must already exist");
  return resolved;
}

const portablePath = (file) => (typeof file === "string" ? file.split(path.sep).join("/") : file);
const samePath = (a, b) => portablePath(a) === portablePath(b);

// Workers view private inputs with native separators; the mapping records "/".
export function privatePreviewPath(privateInputs, readPath) {
  return (
    privateInputs.find((entry) => object(entry) && samePath(entry.read_path, readPath))?.preview_read_path ?? null
  );
}

// A dispatch may omit the derived reference and preview digest (recomputed here)
// or use native path separators, never alter any other field.
export function privateInputsMatch(supplied, canonical) {
  const comparable = (entry) => {
    if (!object(entry)) return entry;
    const copy = { ...entry };
    for (const key of ["read_path", "preview_read_path"]) {
      if (Object.hasOwn(copy, key)) copy[key] = portablePath(copy[key]);
    }
    return copy;
  };
  return (
    Array.isArray(supplied) &&
    supplied.length === canonical.length &&
    canonical.every((entry, index) => {
      const expected = { ...entry };
      for (const key of ["reference", "preview_sha256"]) {
        if (!object(supplied[index]) || !Object.hasOwn(supplied[index], key)) delete expected[key];
      }
      return isDeepStrictEqual(comparable(supplied[index]), comparable(expected));
    })
  );
}

export function preflightReviewRequest(input, root = process.cwd()) {
  requireEvidence(object(input), "Review request must be an object");
  requireEvidence(
    /^[A-Za-z0-9_-]{1,100}$/.test(input.request_id ?? "") &&
      ["1", "2", "3", "3_5", "3.5", "4", "5", "6"].includes(input.step) &&
      ["default", "deep"].includes(input.review_depth),
    'Review request_id, step (string "1"-"6", "3_5" or "3.5") and review_depth ("default" or "deep") must be explicit',
  );
  for (const key of ["artifact_path", "project_name", "artifact_type", "output_path"]) {
    requireEvidence(nonempty(input[key]), `Missing review input ${key}`);
  }
  requireEvidence(ACTIVE_ARTIFACT_TYPES.has(input.artifact_type), "Unsupported review artifact type");
  requireEvidence(
    typeof input.overwrite === "boolean" &&
      (input.prior_findings === null || Array.isArray(input.prior_findings)) &&
      (input.prior_findings === null || input.prior_findings.every(object)) &&
      object(input.cache_inputs),
    "Review requires explicit overwrite, prior_findings and cache_inputs",
  );
  requireEvidence(
    !(Object.hasOwn(input, "batch_lenses") && Object.hasOwn(input, "lenses")),
    "Only one batch lens list is allowed",
  );
  const batch = Object.hasOwn(input, "batch_lenses") || Object.hasOwn(input, "lenses");
  const lenses = batch
    ? (input.lenses ?? input.batch_lenses)
    : [{ review_focus: input.review_focus, pass_number: input.pass_number }];
  requireEvidence(
    Array.isArray(lenses) &&
      lenses.length > 0 &&
      (!batch || (!Object.hasOwn(input, "review_focus") && !Object.hasOwn(input, "pass_number"))) &&
      lenses.every(
        (lens) =>
          object(lens) &&
          ACTIVE_REVIEW_LENSES.has(lens.review_focus) &&
          Number.isInteger(lens.pass_number) &&
          lens.pass_number > 0,
      ) &&
      new Set(lenses.map((lens) => `${lens.review_focus}:${lens.pass_number}`)).size === lenses.length,
    "Review lenses and pass numbers must be explicit and unambiguous",
  );
  const target = outputPath(root, input.project_name, input.output_path);
  requireEvidence(
    !isPrivatePolicyReference(input.artifact_path),
    "Private policy evidence must be supporting input; the review primary remains the public summary",
  );
  const artifact = path.resolve(root, input.artifact_path);
  requireEvidence(
    artifact.startsWith(`${path.resolve(root)}${path.sep}`) &&
      !input.artifact_path.split(/[\\/]/).includes("..") &&
      target !== artifact &&
      !target.startsWith(`${artifact}${path.sep}`),
    "Review artifact must remain in the workspace and output cannot be a reviewed input",
  );
  requireEvidence(!fs.existsSync(target) || input.overwrite === true, "Output exists without explicit overwrite:true");
  // The Step 2 gate accepts only this pairing; any other spends the review allowance on unusable evidence.
  const costDocument = path.join(root, "agent-output", input.project_name, "03-des-cost-estimate.md");
  if (input.step === "2" && input.artifact_type === "cost-estimate" && fs.existsSync(costDocument)) {
    requireEvidence(
      artifact === path.resolve(costDocument) &&
        /^challenge-findings-cost-estimate(-pass\d+)?\.json$/.test(path.basename(target)),
      "Step 2 cost review must use artifact_path 03-des-cost-estimate.md and output challenge-findings-cost-estimate.json (-pass<N> for closure)",
    );
  }
  // Fixing headings after review stales the receipt, so reject them before a review cycle is spent.
  if (fs.existsSync(artifact)) {
    const headings = checkH2Order({ filePath: artifact, root });
    requireEvidence(
      headings.status !== "MISMATCH",
      `Artifact H2 headings do not match the template; fix before review (expected "${headings.expected}" at position ${headings.missingAt})`,
    );
  }
  const expectedCache = cacheInputs(input.artifact_path, root, input.cache_inputs.reviewer);
  const cacheCompat = reviewCompatibility(input.cache_inputs, expectedCache, root);
  const mismatched = Object.keys(expectedCache).filter((key) => input.cache_inputs[key] !== expectedCache[key]);
  requireEvidence(
    input.cache_inputs.reviewer === STRUCTURED_REVIEWER &&
      (cacheCompat === "exact" || cacheCompat === "editorial-compatible"),
    "Dispatched cache snapshot does not match current artifact or reviewer contract bytes " +
      `(mismatched: ${mismatched.join(", ") || "reviewer"}; recopy cache_inputs exactly from apex_review metadata)`,
  );
  const privateInputs = [];
  if (input.supporting_inputs !== undefined) {
    requireEvidence(
      Array.isArray(input.supporting_inputs) && input.supporting_inputs.length > 0,
      "Invalid supporting inputs",
    );
    const seen = new Set();
    for (const support of input.supporting_inputs) {
      requireEvidence(
        object(support) && nonempty(support.path) && /^[a-f0-9]{64}$/.test(support.sha256 ?? ""),
        `Invalid supporting input record ${JSON.stringify(support)}; ` +
          "copy the {path, sha256} records returned by apex_review metadata supporting_inputs",
      );
      const privateInput = isPrivatePolicyReference(support.path);
      const resolved = privateInput
        ? resolvePrivatePolicyReference(root, support.path, input.project_name)
        : path.resolve(root, support.path);
      const mutableProblem = mutableInputProblem(support.path);
      requireEvidence(!mutableProblem, mutableProblem);
      requireEvidence(
        (privateInput || resolved.startsWith(`${path.resolve(root)}${path.sep}`)) &&
          !support.path.split(/[\\/]/).includes("..") &&
          !seen.has(resolved) &&
          resolved !== target,
        "Supporting input must be unique, immutable and within the workspace",
      );
      seen.add(resolved);
      requireEvidence(
        cacheInputs(support.path, root, input.cache_inputs.reviewer).artifact_sha === support.sha256,
        "supporting bytes changed",
      );
      if (privateInput) {
        // Forward slashes need no escaping when the root copies paths into the dispatch JSON.
        const previewPath = resolved.endsWith(".json") ? resolved.replace(/\.json$/, ".preview.md") : null;
        let previewEntry = {};
        if (previewPath && fs.existsSync(previewPath)) {
          const pStat = fs.lstatSync(previewPath);
          requireEvidence(
            !pStat.isSymbolicLink() &&
              pStat.isFile() &&
              (process.platform === "win32" || (pStat.mode & 0o077) === 0),
            "Private policy preview must be an owner-only regular file",
          );
          previewEntry = {
            preview_read_path: portablePath(previewPath),
            preview_sha256: createHash("sha256").update(fs.readFileSync(previewPath)).digest("hex"),
          };
        }
        privateInputs.push({
          reference: support.path,
          read_path: portablePath(resolved),
          ...previewEntry,
        });
      }
    }
  }
  const missingPrivate = requiredPrivateReviewInputs(
    root,
    input.project_name,
    input.artifact_type,
    input.artifact_path,
  ).filter(
    (expected) =>
      !input.supporting_inputs?.some((support) => support.path === expected.path && support.sha256 === expected.sha256),
  );
  requireEvidence(
    !missingPrivate.length,
    `Required private policy evidence must be frozen in supporting inputs; add to supporting_inputs: ${JSON.stringify(
      missingPrivate.map(({ path: reference, sha256 }) => ({ path: reference, sha256 })),
    )}`,
  );
  if (input.private_inputs !== undefined) {
    requireEvidence(
      privateInputsMatch(input.private_inputs, privateInputs),
      "Transient private read mapping must exactly match canonical preflight inputs",
    );
  }
  return {
    lenses,
    batch,
    output: target,
    attempt_inputs: [input.artifact_path, ...(input.supporting_inputs ?? []).map((support) => support.path)],
    ...(privateInputs.length ? { private_inputs: privateInputs } : {}),
  };
}

function checkReview(input, doc, root) {
  const { lenses, batch } = preflightReviewRequest(input, root);
  const expectedCache = cacheInputs(input.artifact_path, root, input.cache_inputs.reviewer);
  const cacheCompat = reviewCompatibility(input.cache_inputs, expectedCache, root);
  requireEvidence(
    isRecordedReviewer(input.cache_inputs.reviewer) &&
      input.cache_inputs.reviewer === doc.review_execution?.reviewer &&
      (cacheCompat === "exact" || cacheCompat === "editorial-compatible"),
    "Dispatched cache snapshot does not match current artifact or reviewer contract bytes",
  );
  const entries = batch ? doc.batch_results : [doc];
  requireEvidence(
    Array.isArray(entries) && entries.length === lenses.length && (batch || !Object.hasOwn(doc, "batch_results")),
    "Returned review does not match requested batch",
  );
  for (const [index, entry] of entries.entries()) {
    requireEvidence(
      object(entry) &&
        !Object.hasOwn(entry, "batch_results") &&
        (!batch || !Object.hasOwn(entry, "review_execution")) &&
        entry.challenged_artifact === input.artifact_path &&
        entry.artifact_type === input.artifact_type &&
        entry.review_focus === lenses[index].review_focus &&
        entry.pass_number === lenses[index].pass_number &&
        isDeepStrictEqual(entry.cache_inputs, input.cache_inputs) &&
        isDeepStrictEqual(entry.supporting_inputs, input.supporting_inputs),
      "Returned artifact, lens, pass, cache snapshot or supporting inputs differ from dispatch",
    );
    for (const key of ["request_id", "step", "review_depth", "project_name"]) {
      requireEvidence(!Object.hasOwn(entry, key) || entry[key] === input[key], `Returned ${key} differs from dispatch`);
    }
  }
  const errors = validateReview(doc, { root, verifyCurrent: true });
  requireEvidence(errors.length === 0, errors.join("\n"));
}

function hasFlushedParentCompletion(events, start) {
  const call = start.data.toolCallId;
  if (
    ["tool.execution_start", "tool.execution_complete"].every((type) =>
      events.some((event) => event.type === type && event.data?.toolCallId === call),
    )
  ) {
    return true;
  }
  if (start.data?.parentId !== undefined) return false;
  const postStart = events.find(
    (event) =>
      event.type === "hook.start" &&
      event.data?.hookType === "postToolUse" &&
      (event.agentId ?? "root") === "root" &&
      event.data?.input?.toolCallId === call &&
      nonempty(event.data?.hookInvocationId),
  );
  return Boolean(
    postStart &&
    events.some(
      (event) =>
        event.type === "hook.end" &&
        event.data?.hookType === "postToolUse" &&
        event.data?.hookInvocationId === postStart.data.hookInvocationId,
    ),
  );
}

function loadEventsWithFlushWait(eventsPath, workerId, { allowTrailingPartial = false } = {}) {
  let events = parseEvents(eventsPath, { allowTrailingPartial });
  const start = events.find(
    (event) =>
      event.agentId === workerId &&
      event.type === "subagent.started" &&
      event.data?.executionMode === "sync" &&
      event.data?.resumable === false &&
      nonempty(event.data?.toolCallId),
  );
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 25_000;
  if (start) {
    while (
      (!events.some((event) => event.agentId === workerId && event.type === "subagent.completed") ||
        !hasFlushedParentCompletion(events, start)) &&
      Date.now() < deadline
    ) {
      Atomics.wait(sleepBuf, 0, 0, 500);
      events = parseEvents(eventsPath, { allowTrailingPartial: true });
    }
  }
  while (allowTrailingPartial && Date.now() < deadline) {
    try {
      return parseEvents(eventsPath, { allowTrailingPartial: false });
    } catch {
      Atomics.wait(sleepBuf, 0, 0, 200);
    }
  }
  return parseEvents(eventsPath, { allowTrailingPartial: false });
}

/** Extract and atomically publish actual worker evidence; failures leave existing output untouched. */
export function recordReview({
  events: eventsPath,
  eventsDir,
  workerId,
  parentId,
  requestId,
  output,
  root = process.cwd(),
  refreshContractCache = false,
}) {
  requireEvidence(!refreshContractCache, "Review metadata cannot be refreshed after dispatch");
  requireEvidence(!(nonempty(eventsPath) && nonempty(eventsDir)), "Supply either --events or --events-dir, not both");
  if (nonempty(eventsDir)) {
    eventsPath = resolveEventsFromDir(eventsDir, requestId, { allowTrailingPartial: true });
  }
  requireEvidence(nonempty(eventsPath), "Explicit --events is required; newest-session discovery is not supported");
  root = fs.realpathSync(root);
  const events = parseEvents(eventsPath, { allowTrailingPartial: nonempty(eventsDir) });
  if (requestId !== undefined) {
    requireEvidence(nonempty(requestId), "Request ID must be nonempty");
    const resolved = resolveReviewer(events, requestId);
    requireEvidence(workerId === undefined || workerId === resolved.workerId, "Worker differs from request ID");
    requireEvidence(parentId === undefined || parentId === resolved.parentId, "Parent differs from request ID");
    workerId = resolved.workerId;
    parentId = resolved.parentId;
  }
  requireEvidence(nonempty(workerId) && nonempty(parentId), "Supply --request-id or both --worker-id and --parent-id");
  const ready = loadEventsWithFlushWait(eventsPath, workerId, { allowTrailingPartial: nonempty(eventsDir) });
  if (nonempty(eventsDir)) {
    requireEvidence(
      resolveEventsFromDir(eventsDir, requestId, { allowTrailingPartial: false }) === eventsPath,
      "Session log identity changed or became ambiguous while waiting for native records",
    );
  }
  if (requestId !== undefined) {
    const resolved = resolveReviewer(ready, requestId);
    requireEvidence(
      resolved.workerId === workerId && resolved.parentId === parentId,
      "Review identity changed while waiting for native records",
    );
  }
  const { input, doc, execution } = extractReview(ready, workerId, parentId, { root });
  requireEvidence(
    execution.reviewer === STRUCTURED_REVIEWER,
    "New recordings require rubber-duck; historical challenger-review-subagent receipts are read-only compatibility",
  );
  normalizeReviewDoc(doc, input, root);
  const target = outputPath(root, input.project_name, output);
  requireEvidence(
    outputPath(root, input.project_name, input.output_path) === target,
    "--output must equal dispatched output_path",
  );
  const artifact = path.resolve(root, input.artifact_path);
  requireEvidence(
    target !== artifact && !target.startsWith(`${artifact}${path.sep}`),
    "Output cannot be a reviewed input",
  );
  const before = fs.existsSync(target) ? fs.readFileSync(target) : null;
  requireEvidence(before === null || input.overwrite === true, "Output exists without explicit overwrite:true");
  doc.review_execution = execution;
  checkReview(input, doc, root);
  const scratch = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.scratch`);
  try {
    fs.writeFileSync(scratch, `${JSON.stringify(doc, null, 2)}\n`, { flag: "wx" });
    checkReview(input, JSON.parse(fs.readFileSync(scratch, "utf8")), root);
    outputPath(root, input.project_name, output);
    const current = fs.existsSync(target) ? fs.readFileSync(target) : null;
    requireEvidence(isDeepStrictEqual(current, before), "Output changed while recording review");
    if (input.overwrite) fs.renameSync(scratch, target);
    else {
      // Hard-link publication is atomic and unlike rename cannot clobber a racing writer.
      fs.linkSync(scratch, target);
      fs.unlinkSync(scratch);
    }
  } finally {
    if (fs.existsSync(scratch)) fs.unlinkSync(scratch);
  }
  return { output: target, review_execution: execution };
}

// Hash-bound APEX_REVIEW_FILE pointer for a saved request, or undefined when the file is not eligible.
export function reviewFileEnvelope(requestPath, root = process.cwd()) {
  try {
    const realRoot = fs.realpathSync(root);
    const rawBytes = fs.readFileSync(path.resolve(realRoot, requestPath));
    const input = JSON.parse(rawBytes.toString("utf8"));
    if (Object.hasOwn(input, "private_inputs")) return undefined;
    const envelope = {
      request_id: input.request_id,
      project_name: input.project_name,
      step: input.step,
      review_depth: input.review_depth,
      request_path: path.relative(realRoot, path.resolve(realRoot, requestPath)).replaceAll(path.sep, "/"),
      request_sha256: createHash("sha256").update(rawBytes).digest("hex"),
    };
    loadVerifiedReviewFileEnvelope(envelope, realRoot);
    return envelope;
  } catch {
    return undefined;
  }
}

export function runRecorder(argv = process.argv.slice(2)) {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        events: { type: "string" },
        "events-dir": { type: "string" },
        "worker-id": { type: "string" },
        "parent-id": { type: "string" },
        "request-id": { type: "string" },
        output: { type: "string" },
        preflight: { type: "boolean" },
        request: { type: "string" },
        help: { type: "boolean" },
      },
    });
    if (values.help) {
      console.log(
        "Usage: record-review.mjs (--events /absolute/events.jsonl | --events-dir /absolute/session-state) " +
          "--output PATH (--request-id ID | --worker-id ID --parent-id root|ID)\n" +
          "Read-only preflight: record-review.mjs --preflight --request request.json",
      );
      return 0;
    }
    if (values.preflight) {
      requireEvidence(
        nonempty(values.request) &&
          !["events", "events-dir", "output", "worker-id", "parent-id", "request-id"].some((key) => values[key]),
        "Preflight requires only --preflight --request",
      );
      const rawBytes = fs.readFileSync(values.request);
      const input = JSON.parse(rawBytes.toString("utf8"));
      const result = preflightReviewRequest(input);
      const fileEnvelope = reviewFileEnvelope(values.request);
      console.log(
        JSON.stringify({
          request_id: input.request_id,
          status: "preflight_passed",
          attempt_inputs: result.attempt_inputs,
          ...(fileEnvelope ? { review_file_envelope: fileEnvelope } : {}),
          permission_granted: false,
        }),
      );
      return 0;
    }
    requireEvidence(values.request === undefined, "--request requires --preflight");
    requireEvidence(nonempty(values.output), "Missing --output");
    requireEvidence(
      nonempty(values.events) || nonempty(values["events-dir"]),
      "Missing --events (or --events-dir with --request-id)",
    );
    console.log(
      JSON.stringify(
        recordReview({
          events: values.events,
          eventsDir: values["events-dir"],
          workerId: values["worker-id"],
          parentId: values["parent-id"],
          requestId: values["request-id"],
          output: values.output,
        }),
        null,
        2,
      ),
    );
    return 0;
  } catch (error) {
    console.error(`Review recording failed: ${error.message}`);
    return 1;
  }
}

if (isDirectCliInvocation("record-review.mjs", import.meta.url)) {
  process.exitCode = runRecorder();
}
