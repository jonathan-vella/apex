import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

export const PRICING_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const stableJson = (value) =>
  JSON.stringify(value, (_, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
export const digestObject = (value) => sha256(stableJson(value));

// The Retail Prices API returns NextPageLink with an explicit ":443" that URL normalization drops.
export const isSamePageLink = (link, pageUrl) => URL.canParse(link) && new URL(link).href === pageUrl;

export function rawPageBytes(page) {
  const bytes =
    page.raw_response_base64 === undefined
      ? Buffer.from(page.raw_response, "utf8")
      : Buffer.from(page.raw_response_base64, "base64");
  if (
    (page.raw_response_base64 !== undefined && bytes.toString("base64") !== page.raw_response_base64) ||
    bytes.toString("utf8") !== page.raw_response
  )
    throw new Error("Raw page byte encoding mismatch");
  return bytes;
}

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export function renameSyncAtomic(src, dst, maxAttempts = 8) {
  let lastErr;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (error) {
      lastErr = error;
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(error?.code)) {
        throw error;
      }
      Atomics.wait(SLEEP_BUF, 0, 0, Math.min(200, 15 * (attempt + 1)));
    }
  }
  throw lastErr;
}

function syncDirectory(directory) {
  if (process.platform === "win32") return;
  const fd = fs.openSync(directory, "r");
  try {
    fs.fsyncSync(fd);
  } catch (error) {
    if (!["EINVAL", "EPERM", "EBADF"].includes(error?.code)) throw error;
  } finally {
    fs.closeSync(fd);
  }
}

export function safePath(target) {
  const resolved = path.resolve(target);
  let current = path.parse(resolved).root;
  for (const part of resolved.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error("Pricing paths must not contain symlinks");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return resolved;
}

export function resolvePricingWorkspacePath(target, cwd = process.cwd()) {
  const directory = path.resolve(cwd);
  const reference = target.replaceAll("\\", "/");
  if (path.isAbsolute(target)) return path.normalize(target);
  if (reference.startsWith("agent-output/")) {
    let ancestor = directory;
    while (path.dirname(ancestor) !== ancestor) {
      if (path.basename(ancestor) === "agent-output") return path.resolve(path.dirname(ancestor), target);
      ancestor = path.dirname(ancestor);
    }
  }
  if (
    !path.isAbsolute(target) &&
    (directory === PRICING_ROOT || directory.startsWith(`${PRICING_ROOT}${path.sep}`)) &&
    /^(tools|\.github)\//.test(reference)
  )
    return path.resolve(PRICING_ROOT, target);
  return path.resolve(directory, target);
}

export function readSnapshot(target, reader, cwd = process.cwd()) {
  const filename = safePath(resolvePricingWorkspacePath(target, cwd));
  if (reader) {
    const bytes = Buffer.from(reader(target));
    return { path: filename, reference: target, bytes, sha256: sha256(bytes), reader, cwd };
  }
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error("Pricing input must be a regular file");
    const bytes = fs.readFileSync(fd);
    return { path: filename, bytes, sha256: sha256(bytes) };
  } finally {
    fs.closeSync(fd);
  }
}

export function assertSnapshots(snapshots) {
  for (const snapshot of snapshots) {
    if (readSnapshot(snapshot.reference ?? snapshot.path, snapshot.reader, snapshot.cwd).sha256 !== snapshot.sha256)
      throw new Error("Pricing source changed during validation");
  }
}

export function writeExclusive(target, bytes) {
  const filename = safePath(target);
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const staging = `${filename}.${randomUUID()}.pending`;
  const fd = fs.openSync(staging, "wx", 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.linkSync(staging, filename);
    syncDirectory(path.dirname(filename));
  } catch (error) {
    try {
      fs.closeSync(fd);
    } catch {
      /* Already closed after sync. */
    }
    throw error;
  } finally {
    fs.unlinkSync(staging);
  }
}

export function evidenceDirectoryPath(output) {
  const parent = path.dirname(path.resolve(output));
  const target = path.basename(parent) === "pricing-evidence" ? parent : path.join(parent, "pricing-evidence");
  return safePath(target);
}

export function evidenceDirectory(output) {
  const directory = evidenceDirectoryPath(output);
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}

export function acquirePricingLock(target) {
  const filename = safePath(target);
  let fd;
  try {
    fd = fs.openSync(filename, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const snapshot = readSnapshot(filename);
    let owner;
    try {
      owner = JSON.parse(snapshot.bytes);
    } catch (cause) {
      throw new Error("Unrecognized pricing lock; preserve it for owner recovery", { cause });
    }
    if (owner.schema_version !== "pricing-lock-v1" || !Number.isInteger(owner.pid) || owner.pid <= 0 || !owner.token)
      throw new Error("Invalid pricing lock owner; existing file preserved", { cause: error });
    try {
      process.kill(owner.pid, 0);
      throw new Error("Pricing operation already has a live owner", { cause: error });
    } catch (probe) {
      if (probe.code !== "ESRCH") throw probe;
    }
    const recoveryPath = `${filename}.recover`;
    const recovery = fs.openSync(recoveryPath, "wx", 0o600);
    try {
      if (readSnapshot(filename).sha256 !== snapshot.sha256)
        throw new Error("Pricing lock ownership changed", { cause: error });
      fs.unlinkSync(filename);
      fd = fs.openSync(filename, "wx", 0o600);
    } finally {
      fs.closeSync(recovery);
      fs.unlinkSync(recoveryPath);
    }
  }
  const owner = {
    schema_version: "pricing-lock-v1",
    pid: process.pid,
    token: randomUUID(),
    created_at: new Date().toISOString(),
  };
  fs.writeFileSync(fd, JSON.stringify(owner));
  fs.fsyncSync(fd);
  return { fd, filename, token: owner.token };
}

export function releasePricingLock(lock) {
  if (process.platform === "win32") {
    let shouldUnlink = false;
    try {
      const owner = JSON.parse(readSnapshot(lock.filename).bytes);
      shouldUnlink =
        owner.schema_version === "pricing-lock-v1" && owner.token === lock.token && owner.pid === process.pid;
    } finally {
      fs.closeSync(lock.fd);
    }
    if (shouldUnlink) {
      try {
        fs.unlinkSync(lock.filename);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    return;
  }
  try {
    const owner = JSON.parse(readSnapshot(lock.filename).bytes);
    if (owner.schema_version === "pricing-lock-v1" && owner.token === lock.token && owner.pid === process.pid)
      fs.unlinkSync(lock.filename);
  } finally {
    fs.closeSync(lock.fd);
  }
}

export function withLedger(output, operation) {
  const directory = evidenceDirectory(output);
  const filename = path.join(directory, "request-ledger.json");
  const lock = `${filename}.lock`;
  const ownership = acquirePricingLock(lock);
  try {
    const ledger = fs.existsSync(filename)
      ? JSON.parse(readSnapshot(filename).bytes)
      : { schema_version: "pricing-request-ledger-v1", attempts: [] };
    if (ledger.schema_version !== "pricing-request-ledger-v1" || !Array.isArray(ledger.attempts))
      throw new Error("Invalid pricing request ledger");
    const result = operation(ledger, directory);
    const staging = `${filename}.${randomUUID()}.pending`;
    const fd = fs.openSync(staging, "wx", 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(ledger, null, 2)}\n`);
      fs.fsyncSync(fd);
    } catch (error) {
      try {
        fs.closeSync(fd);
      } catch {
        /* Already closed. */
      }
      try {
        fs.unlinkSync(staging);
      } catch {
        /* Best-effort cleanup. */
      }
      throw error;
    }
    fs.closeSync(fd);
    try {
      renameSyncAtomic(staging, filename);
    } catch (error) {
      try {
        fs.unlinkSync(staging);
      } catch {
        /* Best-effort cleanup. */
      }
      throw error;
    }
    syncDirectory(directory);
    return result;
  } finally {
    releasePricingLock(ownership);
  }
}

function isFailedOffloadNoticeAttempt(attempt, cwd) {
  if (!attempt?.evidence_path || attempt.state !== "error") return false;
  try {
    const saved = JSON.parse(readSnapshot(attempt.evidence_path, undefined, cwd).bytes);
    if (saved.status !== "FAILED" || saved.failure !== "INVALID_OR_ERROR_RESPONSE" || !saved.raw_path) return false;
    const savedRaw = readSnapshot(saved.raw_path, undefined, cwd).bytes.toString("utf8");
    return Boolean(parseOffloadPath(savedRaw));
  } catch {
    return false;
  }
}

export function reserveQuery({
  output,
  query,
  call_id,
  source = "mcp",
  retry_of = null,
  remaining_requests = 20,
  request_binding_path,
  cwd = process.cwd(),
}) {
  if (!call_id || typeof call_id !== "string" || !["mcp", "direct"].includes(source))
    throw new Error("Native call identity and supported source are required");
  return withLedger(output, (ledger) => {
    let binding;
    let maxBudget = 20;
    if (request_binding_path) {
      const snapshot = readSnapshot(request_binding_path, undefined, cwd);
      const record = JSON.parse(snapshot.bytes);
      if (
        record.schema_version !== "pricing-request-binding-v1" ||
        digestObject(record.request_snapshot) !== record.request_sha256
      )
        throw new Error("Invalid immutable preflight request binding");
      binding = { request_binding_path, request_binding_sha256: snapshot.sha256 };
      if (record.request_snapshot?.budget_tier === "portfolio") maxBudget = 60;
    }
    if (ledger.budget_tier === "portfolio") maxBudget = 60;
    else if (maxBudget === 60) ledger.budget_tier = "portfolio";
    if (!Number.isInteger(remaining_requests) || remaining_requests < 1 || remaining_requests > maxBudget)
      throw new Error("Invalid remaining pricing request allowance");
    ledger.external_requests_used ??= maxBudget - remaining_requests;
    const query_hash = digestObject(query);
    const existing = ledger.attempts.find((attempt) => attempt.call_id === call_id);
    if (existing) {
      if (
        existing.query_hash !== query_hash ||
        existing.source !== source ||
        (binding &&
          (existing.request_binding_path !== binding.request_binding_path ||
            existing.request_binding_sha256 !== binding.request_binding_sha256))
      )
        throw new Error("Call identity or authoritative request binding conflict");
      return structuredClone(existing);
    }
    const prior = ledger.attempts.filter((attempt) => attempt.query_hash === query_hash && attempt.source === source);
    if (prior.length) {
      const previous = prior.at(-1);
      const retryableError =
        previous.state === "error" &&
        ([408, 429, 500, 502, 503, 504].includes(previous.http_status) ||
          previous.failure_stage === "fetch" ||
          isFailedOffloadNoticeAttempt(previous, cwd));
      const maxRetriesForSource =
        source === "direct" &&
        ([408, 429, 500, 502, 503, 504].includes(previous.http_status) || previous.failure_stage === "fetch")
          ? 2
          : 1;
      if (!retry_of || previous.call_id !== retry_of || prior.length > maxRetriesForSource || !retryableError)
        throw new Error("Unchanged query already reserved; replay evidence or resolve its existing reservation");
    }
    const outboundCount = ledger.attempts.filter((a) => a.source !== "cache").length;
    if (outboundCount + ledger.external_requests_used >= maxBudget)
      throw new Error("Shared pricing request budget exhausted");
    const attempt = {
      call_id,
      source,
      query,
      query_hash,
      state: "planned",
      planned_at: new Date().toISOString(),
      ...(retry_of ? { retry_of } : {}),
      ...binding,
    };
    ledger.attempts.push(attempt);
    return structuredClone(attempt);
  });
}

export function updateAttempt(output, callId, changes) {
  return withLedger(output, (ledger) => {
    const attempt = ledger.attempts.find((entry) => entry.call_id === callId);
    if (!attempt) throw new Error("Query must be reserved before issue/capture");
    if (changes.state === "issued" && attempt.state !== "planned") throw new Error("Query already issued");
    Object.assign(attempt, changes);
    return structuredClone(attempt);
  });
}

function resolveBatchQueryPath(directory, callId, rawQueryPath, cwd) {
  if (rawQueryPath) {
    const resolved = safePath(path.isAbsolute(rawQueryPath) ? rawQueryPath : path.resolve(cwd, rawQueryPath));
    const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
    const dirPrefix = norm(directory.endsWith(path.sep) ? directory : `${directory}${path.sep}`);
    if (!norm(resolved).startsWith(dirPrefix)) {
      throw new Error(`Batch query path must remain inside pricing evidence directory: ${rawQueryPath}`);
    }
    return resolved;
  }
  const safeId = callId.replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^\.+/, "") || "query";
  return safePath(path.join(directory, `${safeId}-query.json`));
}

const DISPATCH_FILTER_FIELDS = [
  "serviceName",
  "armRegionName",
  "armSkuName",
  "productName",
  "skuName",
  "meterName",
  "priceType",
];

function parseConjunctiveFilterClauses(filter) {
  if (typeof filter !== "string" || !filter.trim() || filter.length > 500 || [...filter].some((c) => c.charCodeAt(0) < 32)) {
    throw new Error("Invalid query field: filter");
  }
  const parsed = {};
  for (const rawClause of filter.split(/\s+and\s+/i)) {
    const clause = rawClause.trim();
    const match = clause.match(/^([A-Za-z][A-Za-z0-9]*)\s+eq\s+'((?:''|[^'])*)'$/i);
    if (!match) {
      throw new Error(`Unsupported or unsafe OData filter clause: ${clause}`);
    }
    const [, field, rawVal] = match;
    if (!DISPATCH_FILTER_FIELDS.includes(field)) {
      throw new Error(`Unsupported OData filter field: ${field}`);
    }
    const value = rawVal.replaceAll("''", "'");
    if (Object.hasOwn(parsed, field) && parsed[field] !== value) {
      throw new Error(`Contradictory OData filter field: ${field}`);
    }
    parsed[field] = value;
  }
  return parsed;
}

export function buildCanonicalDispatchParameters(query) {
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    throw new Error("query must be an object");
  }
  const effective = {};
  for (const field of DISPATCH_FILTER_FIELDS) {
    if (typeof query[field] === "string" && query[field].trim()) {
      effective[field] = query[field].trim();
    }
  }
  if (Object.hasOwn(query, "filter") && query.filter !== undefined) {
    const parsedFilter = parseConjunctiveFilterClauses(query.filter);
    for (const [field, value] of Object.entries(parsedFilter)) {
      if (Object.hasOwn(effective, field) && effective[field] !== value) {
        throw new Error(`Query field '${field}' contradicts filter clause`);
      }
      effective[field] = value;
    }
  }
  const filter = DISPATCH_FILTER_FIELDS.filter((field) => Object.hasOwn(effective, field))
    .map((field) => `${field} eq '${effective[field].replaceAll("'", "''")}'`)
    .join(" and ");
  const currency = typeof query.currencyCode === "string" && query.currencyCode.trim() ? query.currencyCode.trim() : "USD";
  return {
    canonicalFilter: filter,
    dispatchParameters: { currency, filter },
  };
}

export function prepareQueriesBatch({
  output,
  items,
  source = "mcp",
  remaining_requests = 20,
  request_binding_path,
  cwd = process.cwd(),
}) {
  if (!Array.isArray(items) || items.length === 0)
    throw new Error("prepare_queries requires a non-empty queries array");
  if (!["mcp", "direct"].includes(source))
    throw new Error("Unsupported pricing query source");
  const normalizedBatchItems = items.map((item) => {
    if (!item || typeof item !== "object") throw new Error("Each batch query entry must be an object");
    if (!item.call_id || typeof item.call_id !== "string" || !item.call_id.trim())
      throw new Error("Each batch query entry requires a non-empty call_id");
    if (!item.query || typeof item.query !== "object" || Array.isArray(item.query))
      throw new Error(`Batch query '${item.call_id}' requires a query object`);
    const { dispatchParameters } = buildCanonicalDispatchParameters(item.query);
    return { ...item, dispatch_parameters: dispatchParameters };
  });
  const seenCallIds = new Set();
  const seenQueryHashes = new Set();
  for (const item of normalizedBatchItems) {
    if (seenCallIds.has(item.call_id)) throw new Error(`Duplicate call_id in batch: '${item.call_id}'`);
    seenCallIds.add(item.call_id);
    const qh = digestObject(item.query);
    if (seenQueryHashes.has(qh)) throw new Error(`Duplicate query in batch for call_id '${item.call_id}'`);
    seenQueryHashes.add(qh);
  }

  return withLedger(output, (ledger, directory) => {
    let binding;
    let maxBudget = 20;
    if (request_binding_path) {
      const snapshot = readSnapshot(request_binding_path, undefined, cwd);
      const record = JSON.parse(snapshot.bytes);
      if (
        record.schema_version !== "pricing-request-binding-v1" ||
        digestObject(record.request_snapshot) !== record.request_sha256
      )
        throw new Error("Invalid immutable preflight request binding");
      binding = { request_binding_path, request_binding_sha256: snapshot.sha256 };
      if (record.request_snapshot?.budget_tier === "portfolio") maxBudget = 60;
    }
    if (ledger.budget_tier === "portfolio") maxBudget = 60;
    else if (maxBudget === 60) ledger.budget_tier = "portfolio";
    if (!Number.isInteger(remaining_requests) || remaining_requests < 1 || remaining_requests > maxBudget)
      throw new Error("Invalid remaining pricing request allowance");
    ledger.external_requests_used ??= maxBudget - remaining_requests;

    // Pass 1: Pure validation before any disk or ledger mutation.
    const planned = [];
    const seenQueryPaths = new Set();
    const normPath = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
    let newReservations = 0;
    for (const item of normalizedBatchItems) {
      const query_hash = digestObject(item.query);
      const query_path = resolveBatchQueryPath(directory, item.call_id, item.query_path ?? null, cwd);
      const pathKey = normPath(query_path);
      if (seenQueryPaths.has(pathKey)) {
        throw new Error(`Duplicate resolved query_path in batch for '${item.call_id}': ${query_path}`);
      }
      seenQueryPaths.add(pathKey);
      if (fs.existsSync(query_path)) {
        const existingQuery = JSON.parse(readSnapshot(query_path, undefined, cwd).bytes);
        if (digestObject(existingQuery) !== query_hash) {
          throw new Error(`Existing query file content conflict at ${query_path}`);
        }
      }
      const existing = ledger.attempts.find((attempt) => attempt.call_id === item.call_id);
      if (existing) {
        if (
          existing.query_hash !== query_hash ||
          existing.source !== source ||
          (binding &&
            (existing.request_binding_path !== binding.request_binding_path ||
              existing.request_binding_sha256 !== binding.request_binding_sha256))
        ) {
          throw new Error(`Call identity or authoritative request binding conflict for '${item.call_id}'`);
        }
        planned.push({ item, query_hash, query_path, existing });
        continue;
      }
      const prior = ledger.attempts.filter((attempt) => attempt.query_hash === query_hash && attempt.source === source);
      if (prior.length) {
        const previous = prior.at(-1);
        const retryableError =
          previous.state === "error" &&
          ([408, 429, 500, 502, 503, 504].includes(previous.http_status) ||
            isFailedOffloadNoticeAttempt(previous, cwd));
        if (!item.retry_of || previous.call_id !== item.retry_of || prior.length !== 1 || !retryableError) {
          throw new Error(
            `Unchanged query already reserved for '${item.call_id}'; replay evidence or resolve its existing reservation`,
          );
        }
      }
      newReservations += 1;
      planned.push({ item, query_hash, query_path, existing: null });
    }

    if (ledger.attempts.length + ledger.external_requests_used + newReservations > maxBudget) {
      throw new Error("Shared pricing request budget exhausted");
    }

    // Pass 2: Write missing query files; clean up only newly created files if a write fails before ledger commit.
    const createdFiles = [];
    const now = new Date().toISOString();
    const results = [];
    const portablePath = (filename) => path.relative(cwd, filename).replaceAll(path.sep, "/");
    try {
      for (const entry of planned) {
        if (!fs.existsSync(entry.query_path)) {
          writeExclusive(entry.query_path, `${JSON.stringify(entry.item.query, null, 2)}\n`);
          createdFiles.push(entry.query_path);
        }
      }
    } catch (error) {
      for (const f of createdFiles) {
        try {
          fs.unlinkSync(f);
        } catch {
          /* Best-effort cleanup of uncommitted batch query files. */
        }
      }
      throw error;
    }

    for (const entry of planned) {
      let attempt;
      let dispatch = false;
      if (entry.existing) {
        attempt = entry.existing;
        if (attempt.state === "planned") {
          attempt.state = "issued";
          attempt.issued_at = now;
          dispatch = true;
        }
      } else {
        attempt = {
          call_id: entry.item.call_id,
          source,
          query: entry.item.query,
          query_hash: entry.query_hash,
          state: "issued",
          planned_at: now,
          issued_at: now,
          ...(entry.item.retry_of ? { retry_of: entry.item.retry_of } : {}),
          ...binding,
        };
        ledger.attempts.push(attempt);
        dispatch = true;
      }
      results.push({
        call_id: attempt.call_id,
        query_path: portablePath(entry.query_path),
        dispatch,
        dispatch_parameters: entry.item.dispatch_parameters,
        attempt: structuredClone(attempt),
      });
    }

    return {
      prepared: results,
      dispatchable_call_ids: results.filter((r) => r.dispatch).map((r) => r.call_id),
      already_issued_call_ids: results.filter((r) => !r.dispatch).map((r) => r.call_id),
      counts: ledgerCounts(ledger),
      remaining_requests: Math.max(0, maxBudget - ledger.attempts.length - ledger.external_requests_used),
    };
  });
}

export function ledgerCounts(ledger) {
  const outbound = ledger.attempts.filter((attempt) => attempt.source !== "cache");
  return {
    issued_requests: outbound.filter((attempt) => attempt.issued_confirmed).length,
    unknown_reservations: outbound.filter((attempt) => !attempt.issued_confirmed).length,
    reserved_requests: outbound.length,
    cache_imports: ledger.attempts.filter((attempt) => attempt.source === "cache").length,
  };
}

export function decodePricingResponse(bytes) {
  const buffer = Buffer.from(bytes);
  const text = buffer.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(buffer)) throw new Error("Invalid native response UTF-8 bytes");
  let value = JSON.parse(text);
  for (let depth = 0; depth < 6; depth++) {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Invalid pricing response wrapper");
    if (value.isError || value.error || (value.status !== undefined && value.status !== 200))
      throw new Error("Native pricing response reports an error");
    if (value.truncated || value.isTruncated || value.partial || value.hasMore || value.NextPageLink)
      throw new Error("Incomplete pricing response");
    if (Array.isArray(value.Items)) return value.Items;
    if (Array.isArray(value.prices)) return value.prices;
    if (Array.isArray(value.results)) return value.results;
    if (Array.isArray(value.data)) return value.data;
    if (value.results) {
      value = value.results;
      continue;
    }
    if (value.result) {
      value = value.result;
      continue;
    }
    if (Array.isArray(value.content)) {
      const texts = value.content.filter((part) => part.type === "text");
      if (texts.length !== 1 || value.content.length !== 1) throw new Error("Ambiguous native response content");
      value = JSON.parse(texts[0].text);
      continue;
    }
    throw new Error("Unsupported pricing response wrapper");
  }
  throw new Error("Pricing response wrapper nesting exceeds limit");
}

export function capturedPricingEnvelope(bytes) {
  const buffer = Buffer.from(bytes);
  const text = buffer.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(buffer)) throw new Error("Invalid native response UTF-8 bytes");
  let value = JSON.parse(text);
  for (let depth = 0; depth < 6; depth++) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid native pricing envelope");
    if (Array.isArray(value.content)) {
      if (value.content.length !== 1 || value.content[0]?.type !== "text")
        throw new Error("Ambiguous native pricing response content");
      value = JSON.parse(value.content[0].text);
      continue;
    }
    if (value.result) {
      value = value.result;
      continue;
    }
    if (value.status !== undefined || value.results || Array.isArray(value.Items) || Array.isArray(value.prices) || Array.isArray(value.data))
      return value;
    throw new Error("Unsupported native pricing failure envelope");
  }
  throw new Error("Native pricing envelope nesting exceeds limit");
}

export const METER_FIELDS = [
  "meterId",
  "meterName",
  "serviceName",
  "productName",
  "skuName",
  "armSkuName",
  "armRegionName",
  "currencyCode",
  "type",
  "unitOfMeasure",
  "tierMinimumUnits",
  "effectiveStartDate",
  "retailPrice",
];

export function normalizeMeter(row) {
  const normalized = { ...row, armRegionName: row.armRegionName ?? row.region, type: row.type ?? row.priceType };
  if (normalized.tierMinimumUnits === undefined && /^(1\s*\/?\s*)?hours?$/i.test(row.unitOfMeasure ?? ""))
    normalized.tierMinimumUnits = null;
  for (const field of METER_FIELDS) {
    if (["retailPrice", "tierMinimumUnits"].includes(field)) {
      if (
        field === "tierMinimumUnits" &&
        normalized[field] === null &&
        /^(1\s*\/?\s*)?hours?$/i.test(row.unitOfMeasure ?? "")
      )
        continue;
      if (typeof normalized[field] !== "number" || !Number.isFinite(normalized[field]) || normalized[field] < 0)
        throw new Error(`Missing or invalid native meter ${field}`);
    } else if (
      typeof normalized[field] !== "string" ||
      (!normalized[field] && !["armRegionName", "armSkuName"].includes(field))
    ) {
      throw new Error(`Missing native meter ${field}`);
    }
  }
  if (!Number.isFinite(Date.parse(normalized.effectiveStartDate))) throw new Error("Invalid meter effective date");
  const base = Object.fromEntries(METER_FIELDS.map((field) => [field, normalized[field]]));
  if (normalized.type === "Reservation" && typeof row.reservationTerm === "string" && row.reservationTerm.trim()) {
    base.reservationTerm = row.reservationTerm.trim();
  }
  return base;
}

const OFFLOAD_NOTICE_RE = /^Output too large to read at once \([^)]+\)\. Saved to:\s*([^\r\n]+)/;

export function isContainedTempOffloadFile(candidatePath) {
  if (typeof candidatePath !== "string" || !candidatePath.trim()) return null;
  try {
    const resolved = path.resolve(candidatePath.trim());
    if (!fs.existsSync(resolved)) return null;
    const realTarget = fs.realpathSync(resolved);
    const realTmp = fs.realpathSync(os.tmpdir());
    const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
    const tmpPrefix = norm(realTmp.endsWith(path.sep) ? realTmp : `${realTmp}${path.sep}`);
    if (!norm(realTarget).startsWith(tmpPrefix)) return null;
    if (!fs.statSync(realTarget).isFile()) return null;
    if (!/copilot-tool-output/i.test(path.basename(realTarget))) return null;
    return realTarget;
  } catch {
    return null;
  }
}

function parseOffloadPath(text) {
  if (typeof text !== "string") return null;
  const match = OFFLOAD_NOTICE_RE.exec(text);
  return match ? match[1].trim() : null;
}

function resolveOffloadedContent(content) {
  const offloadPath = parseOffloadPath(content);
  if (!offloadPath) return content;
  const safeTmp = isContainedTempOffloadFile(offloadPath);
  if (!safeTmp) return content;
  return fs.readFileSync(safeTmp, "utf8");
}

function discoverEventFiles(eventsDir) {
  const resolved = path.resolve(eventsDir || path.join(os.homedir(), ".copilot", "session-state"));
  if (!fs.existsSync(resolved)) throw new Error(`Events directory does not exist: ${resolved}`);
  const stat = fs.statSync(resolved);
  if (stat.isFile()) return [{ file: resolved, mtimeMs: stat.mtimeMs }];
  const found = [];
  const direct = path.join(resolved, "events.jsonl");
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    found.push({ file: direct, mtimeMs: fs.statSync(direct).mtimeMs });
  }
  for (const entry of fs.readdirSync(resolved, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(resolved, entry.name, "events.jsonl");
    if (fs.existsSync(candidate)) {
      const s = fs.statSync(candidate);
      if (s.isFile()) found.push({ file: candidate, mtimeMs: s.mtimeMs });
    }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function matchesPricingQuery(content, toolArgs, query, { requireArgs = false } = {}) {
  if (!query || typeof query !== "object") return true;
  const params = toolArgs?.parameters ?? toolArgs ?? null;
  if (requireArgs && (!params || typeof params !== "object")) return false;
  const p = params && typeof params === "object" ? params : {};
  const filterStr = typeof p.filter === "string" ? p.filter : "";
  const filterLower = filterStr.toLowerCase();
  const hasArg = (val) => typeof val === "string" && val.trim().length > 0;
  const matchField = (expectedRaw, dedicatedVal, { allowFilter = true } = {}) => {
    const expected = String(expectedRaw).toLowerCase();
    const hasDedicated = hasArg(dedicatedVal);
    const dedicatedMatch = hasDedicated && dedicatedVal.trim().toLowerCase() === expected;
    const filterMatch = allowFilter && Boolean(filterLower) && filterLower.includes(expected);
    if (hasDedicated && !dedicatedMatch) return false;
    if (requireArgs) return dedicatedMatch || filterMatch;
    if (filterLower && !hasDedicated && !filterMatch) return false;
    return true;
  };

  if (query.currencyCode) {
    const expected = String(query.currencyCode).toUpperCase();
    const hasCur = hasArg(p.currency);
    const inFilter = Boolean(filterLower) && filterLower.includes(expected.toLowerCase());
    if (hasCur && p.currency.trim().toUpperCase() !== expected) return false;
    if (requireArgs && !hasCur && !inFilter) return false;
  }
  if (query.priceType) {
    const expected = String(query.priceType).toLowerCase();
    const hasPt = hasArg(p["price-type"]);
    const inFilter = Boolean(filterLower) && filterLower.includes(expected);
    if (hasPt && p["price-type"].trim().toLowerCase() !== expected) return false;
    if (requireArgs && !hasPt && !inFilter) return false;
  }
  if (query.serviceName && !matchField(query.serviceName, p.service)) return false;
  if (query.armRegionName && !matchField(query.armRegionName, p.region)) return false;
  if (query.armSkuName && !matchField(query.armSkuName, p.sku)) return false;
  if (query.skuName && !matchField(query.skuName, null)) return false;
  if (query.productName && !matchField(query.productName, null)) return false;
  if (query.meterName && !matchField(query.meterName, null)) return false;
  if (query.filter) {
    const normFilter = (s) => String(s).trim().replace(/\s+/g, " ").toLowerCase();
    if (filterLower) {
      let canonicalFilterLower = null;
      try {
        canonicalFilterLower = normFilter(buildCanonicalDispatchParameters(query).canonicalFilter);
      } catch {
        canonicalFilterLower = null;
      }
      const actualLower = normFilter(filterStr);
      if (actualLower !== normFilter(query.filter) && actualLower !== canonicalFilterLower) return false;
    } else if (requireArgs) {
      return false;
    }
  }

  try {
    const parsed = JSON.parse(content);
    const rows =
      parsed?.results?.prices ??
      (Array.isArray(parsed?.results) ? parsed.results : undefined) ??
      parsed?.prices ??
      parsed?.data ??
      parsed?.Items;
    if (Array.isArray(rows) && rows.length > 0) {
      const rowMatches = (row) => {
        if (query.serviceName && row.serviceName && row.serviceName !== query.serviceName) return false;
        const rowRegion = row.armRegionName ?? row.region;
        if (query.armRegionName && rowRegion && rowRegion !== query.armRegionName) return false;
        if (query.currencyCode && row.currencyCode && row.currencyCode !== query.currencyCode) return false;
        if (query.armSkuName && row.armSkuName && row.armSkuName.toLowerCase() !== String(query.armSkuName).toLowerCase())
          return false;
        if (query.skuName && row.skuName && row.skuName.toLowerCase() !== String(query.skuName).toLowerCase())
          return false;
        if (query.productName && row.productName && row.productName.toLowerCase() !== String(query.productName).toLowerCase())
          return false;
        if (query.meterName && row.meterName && row.meterName.toLowerCase() !== String(query.meterName).toLowerCase())
          return false;
        return true;
      };
      if (!rows.some(rowMatches)) return false;
    }
  } catch {
    /* Let captureMcpResponse validate/record raw bytes even if error envelope. */
  }
  return true;
}

export function extractPricingResponseFromEvents({
  eventsDir,
  nativeCallId = null,
  query = null,
  issuedAt = null,
  strictQueryMatch = false,
} = {}) {
  const files = discoverEventFiles(eventsDir);
  if (!files.length) throw new Error("No events.jsonl files found under events directory");
  const minTs = issuedAt && Number.isFinite(Date.parse(issuedAt)) ? Date.parse(issuedAt) - 5000 : -Infinity;
  let best = null;
  for (const { file } of files) {
    const raw = fs.readFileSync(file, "utf8");
    const callMeta = new Map();
    for (const line of raw.split(/\r?\n/)) {
      if (!line) continue;
      if (!line.includes("tool.execution_complete") && !line.includes("pricing")) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.type === "hook.start" && ev.data?.input?.toolCallId) {
        callMeta.set(ev.data.input.toolCallId, {
          toolName: ev.data.input.toolName ?? "",
          toolArgs: ev.data.input.toolArgs ?? null,
        });
      } else if (ev.type === "tool.execution_start" && ev.data?.toolCallId) {
        callMeta.set(ev.data.toolCallId, {
          toolName: ev.data.toolName ?? "",
          toolArgs: ev.data.arguments ?? ev.data.toolArgs ?? null,
        });
      } else if (ev.type === "tool.execution_complete" && ev.data?.toolCallId) {
        const callId = ev.data.toolCallId;
        const rawContent = ev.data?.result?.content;
        if (typeof rawContent !== "string" || !rawContent.length) continue;
        const content = resolveOffloadedContent(rawContent);
        const meta = callMeta.get(callId);
        if (nativeCallId) {
          if (callId === nativeCallId) {
            if (strictQueryMatch) {
              const isPricingTool = Boolean(meta?.toolName && /pricing/i.test(meta.toolName));
              if (!isPricingTool) {
                throw new Error(
                  `Native call ID '${nativeCallId}' is missing pricing tool metadata (toolName=${meta?.toolName ?? "unknown"})`,
                );
              }
              if (query && !matchesPricingQuery(content, meta?.toolArgs, query, { requireArgs: true })) {
                throw new Error(
                  `Native call ID '${nativeCallId}' arguments or response do not match canonical query`,
                );
              }
            }
            return { native_call_id: callId, content, event_file: file, timestamp: ev.timestamp ?? ev.occurredAt ?? null };
          }
          continue;
        }
        const isPricingTool = Boolean(meta?.toolName && /pricing/i.test(meta.toolName));
        if (!isPricingTool) continue;
        const evTs = Date.parse(ev.timestamp ?? ev.occurredAt ?? "");
        if (Number.isFinite(evTs) && evTs < minTs) continue;
        if (!matchesPricingQuery(content, meta?.toolArgs, query)) continue;
        if (!best || (Number.isFinite(evTs) && evTs >= best.ts)) {
          best = {
            native_call_id: callId,
            content,
            event_file: file,
            timestamp: ev.timestamp ?? ev.occurredAt ?? null,
            ts: Number.isFinite(evTs) ? evTs : 0,
          };
        }
      }
    }
    if (best) return best;
  }
  throw new Error(
    nativeCallId
      ? `No tool.execution_complete event found for native call ID '${nativeCallId}'`
      : "No matching pricing tool.execution_complete event found in events directory",
  );
}

export function captureMcpResponse({
  output,
  query,
  call_id,
  native_call_id = call_id,
  response_path,
  response_bytes = null,
  cwd = process.cwd(),
}) {
  if (typeof native_call_id !== "string" || !native_call_id.trim())
    throw new Error("Actual native call identity is required");
  const snapshot =
    response_bytes !== null
      ? (() => {
          const bytes = Buffer.isBuffer(response_bytes) ? response_bytes : Buffer.from(String(response_bytes), "utf8");
          return { path: null, bytes, sha256: sha256(bytes) };
        })()
      : readSnapshot(response_path);
  const directory = evidenceDirectory(output);
  const filename = path.join(directory, `${snapshot.sha256}.raw`);
  const attempt = withLedger(output, (ledger) => {
    const entry = ledger.attempts.find((item) => item.call_id === call_id);
    if (!entry || entry.source !== "mcp" || entry.query_hash !== digestObject(query) || !entry.issued_at)
      throw new Error("Matching issued native query reservation required");
    if (ledger.attempts.some((item) => item.call_id !== call_id && item.native_call_id === native_call_id))
      throw new Error("Native tool call is already captured under another reservation");
    return structuredClone(entry);
  });
  if (
    attempt.request_binding_path &&
    readSnapshot(attempt.request_binding_path, undefined, cwd).sha256 !== attempt.request_binding_sha256
  )
    throw new Error("Immutable preflight request binding changed before capture");
  let recoveredFromOffloadSha256 = null;
  let upgradedNativeCallId = false;
  if (attempt.evidence_path) {
    const saved = JSON.parse(readSnapshot(attempt.evidence_path, undefined, cwd).bytes);
    if (saved.response_sha256 === snapshot.sha256 && saved.native_call_id === native_call_id) {
      return saved;
    }
    if (
      saved.response_sha256 === snapshot.sha256 &&
      saved.native_call_id === call_id &&
      native_call_id !== call_id
    ) {
      upgradedNativeCallId = true;
    } else {
      const isRecoverableOffloadNotice =
        saved.status === "FAILED" &&
        saved.failure === "INVALID_OR_ERROR_RESPONSE" &&
        saved.native_call_id === native_call_id &&
        saved.raw_path &&
        (() => {
          try {
            const savedRaw = readSnapshot(saved.raw_path, undefined, cwd).bytes.toString("utf8");
            return Boolean(parseOffloadPath(savedRaw));
          } catch {
            return false;
          }
        })();
      if (!isRecoverableOffloadNotice) {
        throw new Error("Native call identity cannot capture different bytes");
      }
      recoveredFromOffloadSha256 = saved.response_sha256;
    }
  }
  if (fs.existsSync(filename)) {
    if (readSnapshot(filename).sha256 !== snapshot.sha256) throw new Error("Existing evidence hash conflict");
  } else writeExclusive(filename, snapshot.bytes);
  let rows = [];
  let status = "FAILED";
  let failure = null;
  try {
    rows = decodePricingResponse(snapshot.bytes);
    status = rows.length ? "COMPLETE" : "EMPTY";
  } catch {
    failure = "INVALID_OR_ERROR_RESPONSE";
  }
  const evidencePath = path.join(directory, `${digestObject({ call_id, query })}.json`);
  const portablePath = (filename) => path.relative(cwd, filename).replaceAll(path.sep, "/");
  const evidence = {
    schema_version: "pricing-response-evidence-v1",
    status,
    source: "mcp",
    provenance: "caller-supplied-native-call",
    call_id,
    native_call_id,
    ...(attempt.request_binding_path
      ? {
          request_binding_path: attempt.request_binding_path,
          request_binding_sha256: attempt.request_binding_sha256,
        }
      : {}),
    query,
    query_hash: digestObject(query),
    queried_at: attempt.issued_at,
    captured_at: new Date().toISOString(),
    evidence_path: portablePath(evidencePath),
    raw_path: portablePath(filename),
    response_sha256: snapshot.sha256,
    normalized_rows: rows,
    meter_rows: rows.flatMap((row) => {
      try {
        const meter = normalizeMeter(row);
        return [{ row_sha256: digestObject(meter), meter }];
      } catch {
        return [];
      }
    }),
    failure,
    ...(recoveredFromOffloadSha256 ? { recovered_from_offload_notice_sha256: recoveredFromOffloadSha256 } : {}),
  };
  if (fs.existsSync(evidencePath)) {
    const saved = JSON.parse(readSnapshot(evidencePath).bytes);
    if (
      (recoveredFromOffloadSha256 && saved.response_sha256 === recoveredFromOffloadSha256) ||
      (upgradedNativeCallId && saved.response_sha256 === evidence.response_sha256 && saved.native_call_id === call_id)
    ) {
      if (upgradedNativeCallId) evidence.captured_at = saved.captured_at;
      const staging = `${evidencePath}.${randomUUID()}.pending`;
      writeExclusive(staging, `${JSON.stringify(evidence, null, 2)}\n`);
      renameSyncAtomic(staging, evidencePath);
      syncDirectory(path.dirname(evidencePath));
    } else if (
      saved.response_sha256 !== evidence.response_sha256 ||
      saved.query_hash !== evidence.query_hash ||
      saved.call_id !== call_id ||
      saved.native_call_id !== native_call_id
    ) {
      throw new Error("Existing capture must be preserved");
    } else {
      evidence.captured_at = saved.captured_at;
    }
  } else writeExclusive(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
  let http_status;
  try {
    http_status = capturedPricingEnvelope(snapshot.bytes).status;
  } catch {
    /* Invalid raw bytes are preserved. */
  }
  updateAttempt(output, call_id, {
    state: status === "FAILED" ? "error" : "completed",
    issued_confirmed: true,
    native_call_id,
    evidence_path: portablePath(evidencePath),
    response_sha256: snapshot.sha256,
    http_status,
  });
  return evidence;
}

export function captureMcpResponseFromEvents({
  output,
  query,
  call_id,
  events_dir = null,
  native_call_id = null,
  cwd = process.cwd(),
}) {
  const attempt = withLedger(output, (ledger) => {
    const entry = ledger.attempts.find((item) => item.call_id === call_id);
    if (!entry || entry.source !== "mcp" || entry.query_hash !== digestObject(query) || !entry.issued_at)
      throw new Error("Matching issued native query reservation required");
    return structuredClone(entry);
  });
  const extracted = extractPricingResponseFromEvents({
    eventsDir: events_dir,
    nativeCallId: native_call_id,
    query,
    issuedAt: attempt.issued_at,
    strictQueryMatch: Boolean(native_call_id),
  });
  return captureMcpResponse({
    output,
    query,
    call_id,
    native_call_id: extracted.native_call_id,
    response_bytes: Buffer.from(extracted.content, "utf8"),
    cwd,
  });
}

export function captureMcpResponsesBatch({ output, items, events_dir = null, cwd = process.cwd() }) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("capture_responses requires a non-empty captures array");
  }
  const seenCallIds = new Set();
  const seenNativeCallIds = new Set();
  for (const item of items) {
    if (!item || typeof item !== "object") throw new Error("Each capture entry must be an object");
    if (!item.call_id || typeof item.call_id !== "string" || !item.call_id.trim()) {
      throw new Error("Each capture entry requires a non-empty call_id");
    }
    if (!item.native_call_id || typeof item.native_call_id !== "string" || !item.native_call_id.trim()) {
      throw new Error(`Batch capture for '${item.call_id}' requires an exact native_call_id`);
    }
    if (!item.query || typeof item.query !== "object" || Array.isArray(item.query)) {
      throw new Error(`Batch capture for '${item.call_id}' requires a query object`);
    }
    if (seenCallIds.has(item.call_id)) throw new Error(`Duplicate call_id in capture batch: '${item.call_id}'`);
    seenCallIds.add(item.call_id);
    if (seenNativeCallIds.has(item.native_call_id)) {
      throw new Error(`Duplicate native_call_id in capture batch: '${item.native_call_id}'`);
    }
    seenNativeCallIds.add(item.native_call_id);
  }

  const captured = [];
  const failed = [];
  for (const item of items) {
    try {
      let evidence;
      if (item.response_path) {
        const snap = readSnapshot(item.response_path);
        const rawText = snap.bytes.toString("utf8");
        if (!matchesPricingQuery(rawText, null, item.query)) {
          throw new Error(`Response file for '${item.call_id}' does not match canonical query`);
        }
        if (events_dir && fs.existsSync(events_dir)) {
          const extracted = extractPricingResponseFromEvents({
            eventsDir: events_dir,
            nativeCallId: item.native_call_id,
            query: item.query,
            strictQueryMatch: true,
          });
          if (sha256(Buffer.from(extracted.content, "utf8")) !== snap.sha256) {
            throw new Error(`Response file hash for '${item.call_id}' does not match native call '${item.native_call_id}'`);
          }
        }
        evidence = captureMcpResponse({
          output,
          query: item.query,
          call_id: item.call_id,
          native_call_id: item.native_call_id,
          response_path: item.response_path,
          cwd,
        });
      } else {
        evidence = captureMcpResponseFromEvents({
          output,
          query: item.query,
          call_id: item.call_id,
          events_dir,
          native_call_id: item.native_call_id,
          cwd,
        });
      }
      if (evidence.status === "FAILED") {
        failed.push({ call_id: item.call_id, native_call_id: item.native_call_id, evidence, error: evidence.failure ?? "FAILED" });
      } else {
        captured.push({ call_id: item.call_id, native_call_id: item.native_call_id, evidence });
      }
    } catch (error) {
      failed.push({ call_id: item.call_id, native_call_id: item.native_call_id, error: error.message });
    }
  }
  return { ok: failed.length === 0, captured, failed };
}

export function verifyCapturedFailure(failure, readEvidenceFile, cwd = process.cwd(), expectedLedgerPath) {
  const snapshots = [];
  const derivedAttempts = [];
  let latestQueriedAt = -Infinity;
  for (const attempt of failure?.attempts ?? []) {
    if (!attempt.evidence_path) throw new Error("Fallback requires exact captured native failure evidence");
    const read = (reference) => readSnapshot(reference, readEvidenceFile, cwd);
    const metadata = read(attempt.evidence_path);
    snapshots.push(metadata);
    const capture = JSON.parse(metadata.bytes);
    if (
      capture.schema_version !== "pricing-response-evidence-v1" ||
      capture.source !== "mcp" ||
      capture.provenance !== "caller-supplied-native-call" ||
      !capture.call_id ||
      !capture.native_call_id ||
      capture.query_hash !== digestObject(capture.query)
    )
      throw new Error("Invalid captured native failure provenance");
    const isCompleteMcpFailureKind =
      failure.kind === "missing_tier_metadata" || failure.kind === "single_non_hourly_missing_tier_metadata";
    if (
      (failure.kind === "empty_result" && capture.status !== "EMPTY") ||
      (isCompleteMcpFailureKind && capture.status !== "COMPLETE") ||
      (failure.kind !== "empty_result" && !isCompleteMcpFailureKind && capture.status !== "FAILED")
    )
      throw new Error("Captured native result does not establish the claimed failure kind");
    const raw = read(capture.raw_path);
    snapshots.push(raw);
    if (raw.sha256 !== capture.response_sha256) throw new Error("Captured failure byte hash mismatch");
    const envelope = capturedPricingEnvelope(raw.bytes);
    if (
      (attempt.response !== undefined &&
        stableJson(JSON.parse(raw.bytes)) !== stableJson(attempt.response) &&
        stableJson(envelope) !== stableJson(attempt.response)) ||
      ((attempt.query !== undefined || attempt.parameters !== undefined) &&
        digestObject(attempt.query ?? attempt.parameters) !== capture.query_hash)
    )
      throw new Error("Fallback failure differs from actual captured native response/query");
    const ledgerReference = path.join(path.dirname(attempt.evidence_path), "request-ledger.json");
    if (
      expectedLedgerPath &&
      resolvePricingWorkspacePath(ledgerReference, cwd) !== resolvePricingWorkspacePath(expectedLedgerPath, cwd)
    )
      throw new Error("Native failure and direct fallback must share one request ledger scope");
    const ledgerSnapshot = read(ledgerReference);
    snapshots.push(ledgerSnapshot);
    const ledger = JSON.parse(ledgerSnapshot.bytes);
    const issued = ledger.attempts?.find((item) => item.call_id === capture.call_id);
    if (
      !issued?.issued_at ||
      issued.query_hash !== capture.query_hash ||
      issued.native_call_id !== capture.native_call_id ||
      issued.response_sha256 !== capture.response_sha256 ||
      issued.issued_at !== capture.queried_at ||
      !["completed", "error"].includes(issued.state)
    )
      throw new Error("Captured failure lacks matching issued ledger entry");
    const queried = Date.parse(capture.queried_at);
    if (
      !Number.isFinite(queried) ||
      !Number.isFinite(Date.parse(capture.captured_at)) ||
      Date.parse(capture.captured_at) < queried ||
      queried > Date.now() ||
      Date.parse(capture.captured_at) > Date.now()
    )
      throw new Error("Captured failure timestamps are invalid or future-dated");
    latestQueriedAt = Math.max(latestQueriedAt, queried);
    const canonicalQuery =
      Object.hasOwn(capture.query, "serviceName") &&
      Object.hasOwn(capture.query, "currencyCode") &&
      Object.hasOwn(capture.query, "priceType");
    const nativeStatus = envelope.status ?? issued.http_status;
    if (attempt.http_status !== undefined && attempt.http_status !== nativeStatus)
      throw new Error(
        "Claimed HTTP status contradicts captured native response; authentication failures cannot authorize fallback",
      );
    derivedAttempts.push({
      evidence_path: attempt.evidence_path,
      ...(canonicalQuery ? { query: capture.query } : { parameters: capture.query }),
      response: envelope,
      ...(nativeStatus === undefined ? {} : { http_status: nativeStatus }),
      ...(failure.kind === "transient_exhausted"
        ? {
            error:
              typeof envelope.message === "string"
                ? envelope.message
                : typeof envelope.error === "string"
                  ? envelope.error
                  : "Captured retryable native pricing failure",
          }
        : {}),
    });
  }
  if (!snapshots.length) throw new Error("Captured MCP failure is required");
  snapshots.failure = {
    ...failure,
    recorded_at: failure.recorded_at ?? new Date(latestQueriedAt).toISOString(),
    captured_recorded_at: new Date(latestQueriedAt).toISOString(),
    attempts: derivedAttempts,
  };
  return snapshots;
}
