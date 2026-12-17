import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquirePricingLock,
  digestObject,
  evidenceDirectory,
  evidenceDirectoryPath,
  ledgerCounts,
  rawPageBytes,
  readSnapshot,
  releasePricingLock,
  renameSyncAtomic,
  reserveQuery,
  safePath,
  updateAttempt,
  withLedger,
  writeExclusive,
} from "./pricing-evidence.mjs";

const ENDPOINT = "https://prices.azure.com/api/retail/prices";
const FILTERS = ["serviceName", "armSkuName", "armRegionName", "productName", "skuName", "meterName", "priceType"];
const QUERY_KEYS = [...FILTERS, "currencyCode"];
const MAX_PAGES = 4;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const NETWORK_BLOCK_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

export function validateCatalogQuery(query, options = {}) {
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    throw new Error("query must be an object");
  }
  for (const [key, value] of Object.entries(query)) {
    if (
      !QUERY_KEYS.includes(key) ||
      typeof value !== "string" ||
      value.length > 200 ||
      [...value].some((c) => c.charCodeAt(0) < 32)
    ) {
      throw new Error(`Invalid catalog query field: ${key}`);
    }
  }
  const allowedPriceTypes = options.allowReservation ? ["Consumption", "Reservation"] : ["Consumption"];
  if (
    !query.serviceName?.trim() ||
    !allowedPriceTypes.includes(query.priceType) ||
    !/^[A-Z]{3}$/.test(query.currencyCode ?? "")
  ) {
    throw new Error("Explicit serviceName, valid priceType, and 3-letter currencyCode are required");
  }
}

export function buildRetailCatalogUrl(query, options = {}) {
  validateCatalogQuery(query, options);
  const url = new URL(ENDPOINT);
  url.searchParams.set(
    "$filter",
    FILTERS.filter((key) => Object.hasOwn(query, key))
      .map((key) => `${key} eq '${query[key].replaceAll("'", "''")}'`)
      .join(" and "),
  );
  url.searchParams.set("currencyCode", query.currencyCode);
  return url;
}

export function validateCatalogPage(body, query) {
  if (!body || typeof body !== "object" || !Array.isArray(body.Items)) {
    throw new Error("Invalid Retail Prices API payload");
  }
  if (body.BillingCurrency !== query.currencyCode) {
    throw new Error("Returned currency differs from requested currency");
  }
  if (body.NextPageLink !== null && typeof body.NextPageLink !== "string") {
    throw new Error("Missing pagination termination metadata");
  }
  for (const row of body.Items) {
    if (!row || typeof row !== "object") throw new Error("Invalid meter row");
    if (row.currencyCode !== query.currencyCode || row.type !== query.priceType) {
      throw new Error("Returned meter currency or priceType differs from query");
    }
    if (typeof row.retailPrice !== "number" || !Number.isFinite(row.retailPrice) || row.retailPrice < 0) {
      throw new Error("Invalid retailPrice");
    }
    if (typeof row.tierMinimumUnits !== "number" || !Number.isFinite(row.tierMinimumUnits) || row.tierMinimumUnits < 0) {
      throw new Error("Missing or invalid tierMinimumUnits");
    }
    for (const key of ["meterId", "productName", "skuName", "meterName", "unitOfMeasure", "effectiveStartDate"]) {
      if (typeof row[key] !== "string" || !row[key]) throw new Error(`Missing meter field: ${key}`);
    }
    for (const key of FILTERS.filter((k) => k !== "priceType" && Object.hasOwn(query, k))) {
      if (row[key] !== query[key]) throw new Error(`Returned meter does not match ${key}`);
    }
  }
}

export function validateCatalogNextPageLink(link, query, previousUrl, previousItemsCount, options = {}) {
  const initial = buildRetailCatalogUrl(query, options);
  const candidate = new URL(link);
  const prior = new URL(previousUrl);
  const priorSkip = Number(prior.searchParams.get("$skip") ?? 0);
  const nextSkipRaw = candidate.searchParams.get("$skip") ?? "";
  const priorTop = prior.searchParams.get("$top");
  const nextTop = candidate.searchParams.get("$top");
  if (
    candidate.origin !== initial.origin ||
    candidate.pathname !== initial.pathname ||
    candidate.username ||
    candidate.password ||
    candidate.hash ||
    candidate.searchParams.get("$filter") !== initial.searchParams.get("$filter") ||
    candidate.searchParams.get("currencyCode") !== query.currencyCode ||
    [...candidate.searchParams.keys()].some((k) => !["$filter", "currencyCode", "$skip", "$top"].includes(k)) ||
    [...candidate.searchParams.keys()].some((k) => candidate.searchParams.getAll(k).length !== 1) ||
    !/^\d+$/.test(nextSkipRaw) ||
    Number(nextSkipRaw) <= priorSkip ||
    (Number.isInteger(previousItemsCount) && previousItemsCount > 0 && Number(nextSkipRaw) !== priorSkip + previousItemsCount) ||
    priorTop !== nextTop ||
    (nextTop !== null && !/^\d+$/.test(nextTop))
  ) {
    throw new Error("Unsafe, discontinuous, or query-changing pagination link");
  }
  return candidate;
}

function assertNotSymlinkPath(targetPath) {
  let current = path.resolve(targetPath);
  const root = path.parse(current).root;
  while (current !== root) {
    try {
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink()) {
        throw new Error(`Cache path must not traverse a symlink: ${current}`);
      }
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    current = path.dirname(current);
  }
}

export function resolvePricingCacheDir(explicitDir = null) {
  const raw =
    explicitDir ||
    (process.env.APEX_PRICING_CACHE_DIR || "").trim() ||
    path.join(os.homedir(), ".apex", "pricing-cache");
  const resolved = path.resolve(raw);
  assertNotSymlinkPath(resolved);
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  return resolved;
}

function verifyCachedPages(pages, query, options = {}) {
  if (!Array.isArray(pages) || pages.length === 0 || pages.length > MAX_PAGES) return false;
  const now = options.now ?? Date.now();
  const ttlMs = options.cacheTtlMs ?? CACHE_TTL_MS;
  const initial = buildRetailCatalogUrl(query, options);
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    if (!page || typeof page.raw_response !== "string" || typeof page.url !== "string") return false;
    const digest = createHash("sha256").update(rawPageBytes(page)).digest("hex");
    if (digest !== page.response_sha256) return false;
    const age = now - Date.parse(page.queried_at);
    if (!Number.isFinite(age) || age < 0 || age > ttlMs) return false;
    const body = JSON.parse(page.raw_response);
    validateCatalogPage(body, query);
    if (i === 0 && page.url !== initial.href) return false;
    if (i < pages.length - 1) {
      if (body.NextPageLink !== pages[i + 1].url) return false;
      validateCatalogNextPageLink(body.NextPageLink, query, page.url, body.Items.length, options);
    } else if (body.NextPageLink !== null) {
      return false;
    }
  }
  return true;
}

function readVerifiedCacheEntry(cacheDir, query, options = {}) {
  const queryHash = digestObject(query);
  const cacheFile = path.join(cacheDir, `${queryHash}.json`);
  try {
    const st = fs.lstatSync(cacheFile);
    if (st.isSymbolicLink() || !st.isFile()) return null;
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    if (
      parsed?.schema_version !== "retail-catalog-cache-v1" ||
      digestObject(parsed.query) !== queryHash ||
      !verifyCachedPages(parsed.pages, query, options)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function readVerifiedWorkspaceEvidence(evDir, query, options = {}) {
  const queryHash = digestObject(query);
  const prefix = `catalog-${queryHash.slice(0, 16)}-`;
  let entries;
  try {
    entries = fs.readdirSync(evDir);
  } catch {
    return null;
  }
  const skipResolved = options.skipPath ? path.resolve(options.skipPath) : null;
  let newest = null;
  let newestTs = -Infinity;
  for (const name of entries) {
    if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
    const candidatePath = path.join(evDir, name);
    if (skipResolved && path.resolve(candidatePath) === skipResolved) continue;
    try {
      const st = fs.lstatSync(candidatePath);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const parsed = JSON.parse(fs.readFileSync(candidatePath, "utf8"));
      if (
        parsed?.schema_version !== "retail-catalog-evidence-v1" ||
        parsed?.status !== "COMPLETE" ||
        parsed?.query_hash !== queryHash ||
        digestObject(parsed.query) !== queryHash ||
        !verifyCachedPages(parsed.pages, query, options)
      ) {
        continue;
      }
      const ts = Date.parse(parsed.pages[0].queried_at);
      if (ts >= newestTs) {
        newestTs = ts;
        newest = parsed;
      }
    } catch {
      continue;
    }
  }
  return newest;
}

function writeCacheEntryAtomic(cacheDir, query, pages) {
  const queryHash = digestObject(query);
  const cacheFile = path.join(cacheDir, `${queryHash}.json`);
  const lock = acquirePricingLock(`${cacheFile}.lock`);
  try {
    assertNotSymlinkPath(cacheFile);
    const tmpFile = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
    const payload = {
      schema_version: "retail-catalog-cache-v1",
      query,
      query_hash: queryHash,
      cached_at: new Date().toISOString(),
      pages,
    };
    fs.writeFileSync(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSyncAtomic(tmpFile, cacheFile);
  } finally {
    releasePricingLock(lock);
  }
}

async function paceOutboundRequest(cacheDir, minDelayMs) {
  if (!minDelayMs || minDelayMs <= 0) return;
  const paceFile = path.join(cacheDir, ".pace");
  const lock = acquirePricingLock(`${paceFile}.lock`);
  let waitMs = 0;
  try {
    const now = Date.now();
    let last = 0;
    if (fs.existsSync(paceFile)) {
      last = Number(fs.readFileSync(paceFile, "utf8").trim()) || 0;
    }
    const earliest = last + minDelayMs;
    waitMs = Math.max(0, earliest - now);
    fs.writeFileSync(paceFile, String(Math.max(now, earliest)), "utf8");
  } finally {
    releasePricingLock(lock);
  }
  if (waitMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

function isNetworkBlockedError(cause) {
  const code = cause?.code ?? cause?.cause?.code;
  if (code && NETWORK_BLOCK_CODES.has(String(code))) return true;
  const msg = String(cause?.message ?? "");
  return /ENOTFOUND|ECONNREFUSED|certificate|self-signed|proxy|407/i.test(msg);
}

function parseRetryAfterMs(response, retryPass) {
  const header = response?.headers?.get?.("retry-after") ?? response?.headers?.["retry-after"];
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs) && secs >= 0 && secs <= 30) return Math.round(secs * 1000);
  }
  return Math.min(4000, 1000 * 2 ** (retryPass - 1));
}

export async function fetchRetailCatalogQuery({
  query,
  outputPath,
  requestBindingPath,
  remainingRequests = 20,
  budgetTier = "standard",
  bypassCache = false,
  cacheOnly = false,
  cacheDir = null,
  cacheTtlMs = CACHE_TTL_MS,
  minDelayMs = null,
  fetcher = fetch,
  cwd = process.cwd(),
}) {
  if (cacheOnly && bypassCache) {
    throw new Error("cacheOnly and bypassCache cannot both be true");
  }
  const allowReservation = query?.priceType === "Reservation";
  const queryOpts = { allowReservation };
  const initial = buildRetailCatalogUrl(query, queryOpts);
  safePath(outputPath);
  const evDir = evidenceDirectory(outputPath);
  const queryHash = digestObject(query);
  const ledgerPath = path.join(evDir, "request-ledger.json");
  const bindingSnapshot = readSnapshot(path.resolve(cwd, requestBindingPath));
  const bindingRel = path.relative(cwd, bindingSnapshot.path).replaceAll("\\", "/");
  const bundlePath = path.join(evDir, `catalog-${queryHash.slice(0, 16)}-${bindingSnapshot.sha256.slice(0, 8)}.json`);
  const relBundlePath = path.relative(cwd, bundlePath).replaceAll("\\", "/");

  // If this exact catalog bundle was already written in this evidence dir for the current binding, reuse it cleanly.
  if (fs.existsSync(bundlePath)) {
    const existing = JSON.parse(readSnapshot(bundlePath).bytes);
    if (
      existing?.schema_version === "retail-catalog-evidence-v1" &&
      existing?.status === "COMPLETE" &&
      existing?.query_hash === queryHash &&
      existing?.request_binding_sha256 === bindingSnapshot.sha256
    ) {
      return { evidence: existing, evidencePath: bundlePath, relativeEvidencePath: relBundlePath, cacheHit: true, httpCalls: 0 };
    }
  }

  let resolvedCacheDir = null;
  const getCacheDir = () => {
    if (!resolvedCacheDir) resolvedCacheDir = resolvePricingCacheDir(cacheDir);
    return resolvedCacheDir;
  };

  // 1. Reuse verified workspace evidence from a prior request in this workspace, then fall back to the 24h local catalog cache.
  if (!bypassCache) {
    const cached =
      readVerifiedWorkspaceEvidence(evDir, query, { ...queryOpts, cacheTtlMs, skipPath: bundlePath }) ??
      readVerifiedCacheEntry(getCacheDir(), query, { ...queryOpts, cacheTtlMs });
    if (cached) {
      const evidence = {
        schema_version: "retail-catalog-evidence-v1",
        status: "COMPLETE",
        source: "cache",
        cached: true,
        data_source: "Azure Retail Prices API",
        query,
        query_hash: queryHash,
        queried_at: cached.pages[0].queried_at,
        pages: cached.pages,
        attempts: [],
        requests_used: 0,
        ledger_path: path.relative(cwd, ledgerPath).replaceAll("\\", "/"),
        request_binding_path: bindingRel,
        request_binding_sha256: bindingSnapshot.sha256,
      };
      withLedger(outputPath, (ledger) => {
        if (budgetTier === "portfolio") ledger.budget_tier = "portfolio";
        const cacheCallId = `cache-${queryHash.slice(0, 12)}-${bindingSnapshot.sha256.slice(0, 8)}`;
        if (!ledger.attempts.some((a) => a.call_id === cacheCallId)) {
          ledger.attempts.push({
            call_id: cacheCallId,
            source: "cache",
            query,
            query_hash: queryHash,
            state: "completed",
            planned_at: new Date().toISOString(),
            issued_at: cached.pages[0].queried_at,
            issued_confirmed: true,
            evidence_path: relBundlePath,
            request_binding_path: bindingRel,
            request_binding_sha256: bindingSnapshot.sha256,
          });
        }
      });
      if (!fs.existsSync(bundlePath)) {
        writeExclusive(bundlePath, `${JSON.stringify(evidence, null, 2)}\n`);
      }
      return { evidence, evidencePath: bundlePath, relativeEvidencePath: relBundlePath, cacheHit: true, httpCalls: 0 };
    }
  }

  if (cacheOnly) {
    throw new Error("cacheOnly=true: no verified workspace evidence or cached catalog entry found for query");
  }

  // 2. Live fetch from official Azure Retail Prices API with pacing, retry-after backoff, and ledger reservation.
  const liveCacheDir = getCacheDir();
  const effectiveDelayMs = minDelayMs ?? (fetcher === fetch ? 250 : 0);
  const pages = [];
  const attempts = [];
  let next = initial;
  let httpCalls = 0;
  const maxRetries = 2;

  for (let pageIdx = 0; pageIdx < MAX_PAGES; pageIdx++) {
    let pageBody = null;
    const baseCallId = `cat-${queryHash.slice(0, 12)}-p${pageIdx}`;
    for (let retryPass = 0; retryPass <= maxRetries; retryPass++) {
      const callId = retryPass === 0 ? baseCallId : `${baseCallId}-r${retryPass}`;
      const retryOf = retryPass === 0 ? undefined : retryPass === 1 ? baseCallId : `${baseCallId}-r${retryPass - 1}`;
      const pageQuery = { ...query, page_url: next.href };
      const reservation = reserveQuery({
        output: outputPath,
        query: pageQuery,
        call_id: callId,
        retry_of: retryOf,
        source: "direct",
        request_binding_path: bindingRel,
        remaining_requests: remainingRequests,
        cwd,
      });
      if (reservation.state === "completed" && reservation.evidence_path) {
        const replay = JSON.parse(readSnapshot(path.resolve(cwd, reservation.evidence_path)).bytes);
        if (createHash("sha256").update(rawPageBytes(replay)).digest("hex") !== replay.response_sha256) {
          throw new Error("Saved catalog page hash mismatch");
        }
        pageBody = JSON.parse(replay.raw_response);
        validateCatalogPage(pageBody, query);
        pages.push(replay);
        attempts.push({
          call_id: callId,
          url: next.href,
          state: "completed",
          http_status: 200,
          issued_at: reservation.issued_at ?? replay.queried_at,
          evidence_path: reservation.evidence_path,
        });
        break;
      }
      if (reservation.state === "error") {
        attempts.push({
          call_id: callId,
          url: next.href,
          state: "error",
          ...(reservation.http_status ? { http_status: reservation.http_status } : {}),
          ...(reservation.issued_at ? { issued_at: reservation.issued_at } : {}),
          ...(reservation.evidence_path ? { evidence_path: reservation.evidence_path } : {}),
        });
        continue;
      }

      const issuedAt = new Date().toISOString();
      updateAttempt(outputPath, callId, { state: "issued", issued_at: issuedAt });
      await paceOutboundRequest(liveCacheDir, effectiveDelayMs);
      httpCalls++;

      let response;
      try {
        response = await fetcher(next, { redirect: "error", signal: AbortSignal.timeout(25000) });
      } catch (fetchErr) {
        updateAttempt(outputPath, callId, {
          state: "error",
          issued_confirmed: true,
          failure_stage: "fetch",
        });
        const netBlocked = isNetworkBlockedError(fetchErr);
        const isTransientTimeout =
          !netBlocked &&
          (fetchErr?.name === "TimeoutError" ||
            fetchErr?.name === "AbortError" ||
            /timed?\s*out|aborted|ECONNRESET|ETIMEDOUT|socket hang up/i.test(String(fetchErr?.message ?? "")));
        if (isTransientTimeout && retryPass < maxRetries) {
          attempts.push({
            call_id: callId,
            url: next.href,
            state: "error",
            failure_stage: "fetch",
            issued_at: issuedAt,
          });
          const backoffMs = fetcher === fetch ? Math.min(4000, 1000 * (retryPass + 1)) : 0;
          if (backoffMs > 0) await new Promise((resolve) => setTimeout(resolve, backoffMs));
          continue;
        }
        const wrapped = new Error(
          `Retail Prices API fetch failed (${fetchErr.message}). If outbound HTTPS to prices.azure.com is blocked by corporate proxy/firewall, fall back to the azure MCP pricing tool (pricing_get).`,
        );
        wrapped.networkBlocked = netBlocked;
        wrapped.cause = fetchErr;
        throw wrapped;
      }

      const status = response?.status ?? 200;
      const rawBytes = response.arrayBuffer
        ? Buffer.from(await response.arrayBuffer())
        : Buffer.from(await response.text(), "utf8");
      const rawText = rawBytes.toString("utf8");
      const responseSha = createHash("sha256").update(rawBytes).digest("hex");
      const pageFile = path.join(evDir, `${callId}.page.json`);
      const relPageFile = path.relative(cwd, pageFile).replaceAll("\\", "/");
      const pageRecord = {
        url: next.href,
        queried_at: issuedAt,
        raw_response: rawText,
        response_sha256: responseSha,
        raw_encoding: "utf8",
      };

      if (status === 429 || status === 503) {
        if (!fs.existsSync(pageFile)) writeExclusive(pageFile, `${JSON.stringify(pageRecord, null, 2)}\n`);
        updateAttempt(outputPath, callId, {
          state: "error",
          issued_confirmed: true,
          http_status: status,
          evidence_path: relPageFile,
        });
        attempts.push({
          call_id: callId,
          url: next.href,
          state: "error",
          http_status: status,
          issued_at: issuedAt,
          evidence_path: relPageFile,
        });
        if (retryPass < maxRetries) {
          const backoffMs = fetcher === fetch ? parseRetryAfterMs(response, retryPass + 1) : 0;
          if (backoffMs > 0) await new Promise((resolve) => setTimeout(resolve, backoffMs));
          continue;
        }
        throw new Error(`Retail Prices API rate-limited/unavailable (HTTP ${status}) after ${maxRetries} retries`);
      }

      if (!response.ok || status !== 200) {
        updateAttempt(outputPath, callId, {
          state: "error",
          issued_confirmed: true,
          http_status: status,
        });
        const err = new Error(`Retail Prices API returned HTTP ${status}`);
        if (status === 407) err.networkBlocked = true;
        throw err;
      }

      pageBody = JSON.parse(rawText);
      validateCatalogPage(pageBody, query);
      if (!fs.existsSync(pageFile)) writeExclusive(pageFile, `${JSON.stringify(pageRecord, null, 2)}\n`);
      updateAttempt(outputPath, callId, {
        state: "completed",
        issued_confirmed: true,
        http_status: 200,
        evidence_path: relPageFile,
        response_sha256: responseSha,
      });
      pages.push(pageRecord);
      attempts.push({
        call_id: callId,
        url: next.href,
        state: "completed",
        http_status: 200,
        issued_at: issuedAt,
        evidence_path: relPageFile,
      });
      break;
    }

    if (!pageBody) throw new Error("Failed to obtain Retail Prices API page");
    if (pageBody.NextPageLink === null) {
      next = null;
      break;
    }
    if (pageIdx === MAX_PAGES - 1) {
      throw new Error(
        `Incomplete catalog pagination (> ${MAX_PAGES} pages) for ${query.serviceName} (${query.armRegionName ?? "any"}); narrow query with productName/skuName/armSkuName`,
      );
    }
    next = validateCatalogNextPageLink(pageBody.NextPageLink, query, next.href, pageBody.Items.length, queryOpts);
  }

  // Only cache complete, non-empty catalogs.
  const totalItems = pages.reduce((sum, p) => sum + JSON.parse(p.raw_response).Items.length, 0);
  if (totalItems > 0) {
    try {
      writeCacheEntryAtomic(liveCacheDir, query, pages);
    } catch {
      // Cache write failure is non-fatal; project evidence is still written durably.
    }
  }

  const evidence = {
    schema_version: "retail-catalog-evidence-v1",
    status: "COMPLETE",
    source: "direct",
    cached: false,
    data_source: "Azure Retail Prices API",
    query,
    query_hash: queryHash,
    queried_at: pages[0].queried_at,
    pages,
    attempts,
    requests_used: attempts.length,
    ledger_path: path.relative(cwd, ledgerPath).replaceAll("\\", "/"),
    request_binding_path: bindingRel,
    request_binding_sha256: bindingSnapshot.sha256,
  };
  if (!fs.existsSync(bundlePath)) {
    writeExclusive(bundlePath, `${JSON.stringify(evidence, null, 2)}\n`);
  }
  return {
    evidence,
    evidencePath: bundlePath,
    relativeEvidencePath: relBundlePath,
    cacheHit: false,
    httpCalls,
    ledgerCounts: withLedger(outputPath, (l) => ledgerCounts(l)),
  };
}
