import fs from "node:fs";
import path from "node:path";
import {
  bindCostRequest,
  meterMatchesRequest,
  normalizeQueryGroupService,
  normalizeStorageProductName,
  pricingRequestSnapshot,
  publishEstimate,
  resolveWorkspacePath,
  serviceMatchesLine,
  serviceRecipe,
  skuMatchesNative,
  validateCostRequest,
} from "../cost-estimate.mjs";
import {
  digestObject,
  evidenceDirectory,
  METER_FIELDS,
  normalizeMeter,
  readSnapshot,
  sha256,
  stableJson,
  withLedger,
  writeExclusive,
} from "./pricing-evidence.mjs";
import { fetchRetailCatalogQuery, validateCatalogQuery } from "./retail-catalog.mjs";

const HOURS_PER_MONTH = 730;
const DAYS_PER_MONTH = 365 / 12;

function meterIdentity(meter) {
  return stableJson({
    ...Object.fromEntries(
      METER_FIELDS.filter((f) => !["tierMinimumUnits", "retailPrice"].includes(f)).map((f) => [f, meter[f]]),
    ),
    ...(meter.reservationTerm ? { reservationTerm: meter.reservationTerm } : {}),
  });
}

function unitConversionForDimension(nativeUnit, dimension, usageUnit) {
  const native = String(nativeUnit ?? "").trim();
  const dim = String(dimension ?? "").trim();
  const u = String(usageUnit ?? dim).trim();

  if (/^(1\s*\/?\s*)?hours?$/i.test(native)) {
    if (dim === "cu_hours" || u === "cu_hours") {
      return { native_unit: native, usage_unit: "cu_hours", units_per_native_unit: 1, reason: "1:1 CU-hour" };
    }
    if (dim === "hours" || u === "hours" || !dim) {
      return { native_unit: native, usage_unit: "hours", units_per_native_unit: 1, reason: "1:1 hourly" };
    }
    return null;
  }
  if (/^(1\s*\/\s*)?days?$/i.test(native)) {
    if (dim === "days" || u === "days" || !dim) {
      return { native_unit: native, usage_unit: "days", units_per_native_unit: 1, reason: "1:1 daily" };
    }
    return null;
  }
  if (/^(1\s*\/\s*)?months?$/i.test(native)) {
    const monthlyUnits = ["months", "protected_instances", "circuits", "zones", "monitored_resources", "monitored-resources", "alert_rules", "time_series", "resources"];
    if (monthlyUnits.includes(u) || monthlyUnits.includes(dim)) {
      return { native_unit: native, usage_unit: monthlyUnits.includes(u) ? u : dim, units_per_native_unit: 1, reason: "1:1 monthly" };
    }
    if (!dim || dim === "months") {
      return { native_unit: native, usage_unit: "months", units_per_native_unit: 1, reason: "1:1 monthly" };
    }
    return null;
  }
  if (/^(1\s*)?GB(\s*\/\s*Month)?$/.test(native)) {
    const gbUnits = ["GB", "capacity_gb", "storage_gb", "vault_storage_gb", "ingress_gb", "egress_gb", "processed_gb", "ingested_gb", "ingestion_gb"];
    if (gbUnits.includes(u) || gbUnits.includes(dim)) {
      const targetUnit = gbUnits.includes(u) ? u : dim;
      return { native_unit: native, usage_unit: targetUnit, units_per_native_unit: 1, reason: "1:1 GB" };
    }
    return null;
  }
  if (native === "1") {
    if (["zones", "months", "protected_instances", "circuits"].includes(u) || dim === "zones") {
      return { native_unit: native, usage_unit: u || dim, units_per_native_unit: 1, reason: "1:1 unit" };
    }
    return null;
  }
  if (["operations", "requests", "queries", "tokens", "request_units", "emails", "activity_runs"].includes(dim) ||
      ["operations", "requests", "queries", "tokens", "request_units", "emails", "activity_runs"].includes(u) ||
      ["read_operations", "write_operations", "list_operations"].includes(dim)) {
    const targetUnit = ["read_operations", "write_operations", "list_operations"].includes(dim) ? "operations" : (
      ["operations", "requests", "queries", "tokens", "request_units", "emails", "activity_runs"].includes(u) ? u : dim
    );
    if (/^(?:1K\b|1,?000(?!,?\d))/i.test(native)) {
      return { native_unit: native, usage_unit: targetUnit, units_per_native_unit: 1000, reason: "1K operations per native unit" };
    }
    if (/^(?:10K\b|10,?000(?!,?\d))/i.test(native)) {
      return { native_unit: native, usage_unit: targetUnit, units_per_native_unit: 10000, reason: "10K operations per native unit" };
    }
    if (/^(?:1M\b|1,?000,?000(?!,?\d))/i.test(native)) {
      return { native_unit: native, usage_unit: targetUnit, units_per_native_unit: 1000000, reason: "1M units per native unit" };
    }
  }
  return null;
}

function isIncludedLogAnalyticsRetention(line, key, val) {
  return (
    key === "retention_days" &&
    normalizeQueryGroupService(line?.service_name ?? "") === "Log Analytics" &&
    typeof val === "number" &&
    Number.isFinite(val) &&
    val <= 31
  );
}

function lineUsageSpecs(line) {
  const raw = Array.isArray(line.usage) ? line.usage : line.usage ? [line.usage] : [];
  const specs = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object") continue;
    if (typeof entry.dimension === "string") {
      if (isIncludedLogAnalyticsRetention(line, entry.dimension, entry.amount)) continue;
      specs.push({
        usage_index: i,
        dimension: entry.dimension,
        amount: entry.amount,
        unit: entry.unit ?? entry.dimension,
        scope: entry.scope ?? "per-instance",
        meter_name: entry.meter_name ?? null,
        zero_usage_confirmed: entry.zero_usage_confirmed === true,
      });
    } else {
      for (const [key, val] of Object.entries(entry)) {
        if (["scope", "unit", "meter_name", "zero_usage_confirmed", "billable_days_per_month"].includes(key)) continue;
        if (isIncludedLogAnalyticsRetention(line, key, val)) continue;
        if (typeof val === "number" && Number.isFinite(val)) {
          specs.push({
            usage_index: i,
            dimension: key,
            amount: val,
            unit: entry.unit ?? key,
            scope: entry.scope ?? "per-instance",
            meter_name: entry.meter_name ?? null,
            zero_usage_confirmed: entry.zero_usage_confirmed === true,
          });
        }
      }
    }
  }
  if (specs.length === 0 && serviceRecipe(line) === null) {
    const svcLower = String(line.service_name ?? "").toLowerCase();
    const isFixedDisk =
      (svcLower.includes("managed disk") || /managed disks/i.test(line.product_name ?? "")) &&
      /^(?:E|P|S)\d+/i.test(String(line.sku ?? "").trim());
    specs.push({
      usage_index: null,
      dimension: isFixedDisk ? "months" : "hours",
      amount: isFixedDisk ? 1 : (line.hours_per_month ?? HOURS_PER_MONTH),
      unit: isFixedDisk ? "months" : "hours",
      scope: "per-instance",
      meter_name: null,
      implicit: true,
    });
  }
  return specs;
}

function isConfirmedZeroSpec(spec, line) {
  return spec.amount === 0 && spec.zero_usage_confirmed === true && line?.commitment?.type !== "reservation";
}

export function planCatalogQueries(normalizedLines, currency, queryOverrides = []) {
  const planned = new Map();
  const add = (query) => {
    const clean = Object.fromEntries(
      Object.entries(query).filter(([, v]) => typeof v === "string" && v.trim().length > 0),
    );
    validateCatalogQuery(clean, { allowReservation: clean.priceType === "Reservation" });
    const key = digestObject(clean);
    if (!planned.has(key)) planned.set(key, clean);
  };

  for (const line of normalizedLines) {
    const specs = lineUsageSpecs(line);
    if (specs.length > 0 && specs.every((s) => isConfirmedZeroSpec(s, line))) continue;
    const svc = normalizeQueryGroupService(line.service_name);
    const region = line.billing_region ?? line.region;
    const priceType = line.commitment?.type === "reservation" ? "Reservation" : "Consumption";
    const base = { serviceName: svc, currencyCode: currency, priceType };
    const sku = String(line.sku ?? "").trim();
    const svcLower = String(line.service_name ?? "").toLowerCase();

    if (svc === "Virtual Machines") {
      add({ ...base, armRegionName: region, armSkuName: sku });
    } else if (svc === "Azure App Service") {
      add({ ...base, armRegionName: region, skuName: sku });
    } else if (svc === "Application Gateway") {
      if (/^waf_?v2$/i.test(sku)) {
        add({ ...base, armRegionName: region, productName: "Application Gateway WAF v2" });
      } else if (/^standard_?v2$/i.test(sku)) {
        add({ ...base, armRegionName: region, productName: "Application Gateway Standard v2" });
      } else if (/^basic_?v2$/i.test(sku)) {
        add({ ...base, armRegionName: region, productName: "Application Gateway Basic v2" });
      } else {
        add({ ...base, armRegionName: region });
      }
    } else if (svc === "Azure Cosmos DB") {
      if (/^serverless$/i.test(sku)) {
        add({ ...base, armRegionName: region, productName: "Azure Cosmos DB serverless" });
        add({ ...base, armRegionName: region, productName: "Azure Cosmos DB", meterName: "Data Stored" });
      } else {
        add({ ...base, armRegionName: region, productName: "Azure Cosmos DB" });
      }
    } else if (svc === "Storage") {
      if (svcLower.includes("managed disk") || /managed disks/i.test(line.product_name ?? "") || /^(?:E|P|S)\d+/i.test(sku)) {
        add({ ...base, armRegionName: region, skuName: sku });
      } else {
        const effectiveProduct = normalizeStorageProductName(line.product_name, line.service_name) || "Blob Storage";
        add({ ...base, armRegionName: region, productName: effectiveProduct, skuName: sku.replace(/^Standard_/i, "Hot ").replace(/^Premium_/i, "Premium ") });
      }
    } else if (svc === "NAT Gateway") {
      add({ ...base, armRegionName: "Global", productName: "NAT Gateway" });
    } else if (svc === "Virtual Network") {
      if (/private\s+(?:link|endpoint)/i.test(`${line.service_name} ${line.name} ${line.product_name ?? ""}`)) {
        add({ ...base, armRegionName: "Global", productName: "Virtual Network Private Link" });
      } else if (/public\s*ip|ip\s*address/i.test(`${line.service_name} ${line.name} ${line.product_name ?? ""}`)) {
        add({ ...base, armRegionName: region, productName: "IP Addresses" });
      } else {
        add({ ...base, armRegionName: region });
      }
    } else if (svc === "Azure DNS") {
      const isPrivate = /private/i.test(`${line.service_name} ${line.name} ${line.sku} ${line.product_name ?? ""}`);
      add({ ...base, productName: "Azure DNS", ...(isPrivate ? { skuName: "Private" } : {}) });
    } else if (svc === "Container Registry") {
      add({ ...base, armRegionName: region, skuName: sku });
    } else if (svc === "Key Vault") {
      add({ ...base, armRegionName: region, skuName: sku });
    } else if (svc === "Log Analytics") {
      add({ ...base, armRegionName: region });
    } else {
      add({ ...base, armRegionName: region, ...(line.product_name ? { productName: line.product_name } : {}) });
    }

    if (specs.some((s) => s.dimension === "egress_gb" && !isConfirmedZeroSpec(s, line)) && usesCompanionBandwidthForEgress(line)) {
      add({ serviceName: "Bandwidth", armRegionName: region, currencyCode: currency, priceType: "Consumption" });
    }
  }

  for (const override of queryOverrides ?? []) {
    if (override && typeof override === "object") add(override);
  }
  return [...planned.values()];
}

function isPrivateLinkLine(line) {
  const lineGroup = normalizeQueryGroupService(line.service_name);
  return (
    /private\s*(?:link|endpoint)/i.test(`${line.service_name ?? ""} ${line.product_name ?? ""}`) ||
    (lineGroup === "Virtual Network" && /private\s*(?:link|endpoint)/i.test(String(line.name ?? "")))
  );
}

function usesCompanionBandwidthForEgress(line) {
  if (isPrivateLinkLine(line)) return false;
  const lineGroup = normalizeQueryGroupService(line.service_name);
  if (lineGroup === "Virtual Network" && /peering/i.test(`${line.product_name ?? ""} ${line.meter_name ?? ""} ${line.name ?? ""}`)) {
    return false;
  }
  return true;
}

function matchMetersForSpec(line, spec, allCatalogEntries) {
  const expectedPriceType = line.commitment?.type === "reservation" ? "Reservation" : "Consumption";
  const lineGroup = normalizeQueryGroupService(line.service_name);
  const isPrivateLink = isPrivateLinkLine(line);
  const companionBandwidth = spec.dimension === "egress_gb" && usesCompanionBandwidthForEgress(line);
  const allowSpot = /\bspot\b/i.test(`${line.sku ?? ""} ${line.name ?? ""}`);
  const allowDevTest = /\bdev\/?test\b/i.test(`${line.sku ?? ""} ${line.name ?? ""}`);
  const osLower = typeof line.operating_system === "string" ? line.operating_system.trim().toLowerCase() : null;

  const grouped = new Map();
  for (const entry of allCatalogEntries) {
    for (const meter of entry.meters) {
      if (meter.type !== expectedPriceType) continue;
      if (!allowSpot && /\b(spot|low priority)\b/i.test(`${meter.skuName} ${meter.meterName} ${meter.productName}`)) continue;
      if (!allowDevTest && /\bdev\/?test\b/i.test(`${meter.productName} ${meter.meterName}`)) continue;
      if (companionBandwidth) {
        if (normalizeQueryGroupService(meter.serviceName) !== "Bandwidth") continue;
        if (/\btransfer\s+in\b/i.test(meter.meterName)) continue;
      } else {
        if (!serviceMatchesLine(meter, line.service_name)) continue;
        if (!skuMatchesNative(line.sku, meter, line.service_name)) continue;
        if (
          isPrivateLink &&
          !/private\s*(?:link|endpoint)/i.test(`${meter.productName} ${meter.meterName}`)
        ) {
          continue;
        }
        if (
          lineGroup === "Azure DNS" &&
          /private/i.test(`${line.service_name ?? ""} ${line.sku ?? ""} ${line.name ?? ""}`) &&
          meter.armRegionName !== ""
        ) {
          continue;
        }
      }
      const expectedProduct = normalizeStorageProductName(line.product_name, line.service_name);
      if (expectedProduct && !companionBandwidth && meter.productName !== expectedProduct) continue;
      const applyLineMeterFilter =
        Boolean(line.meter_name) &&
        !companionBandwidth &&
        !(
          isPrivateLinkLine(line) &&
          (spec.dimension === "ingress_gb" || spec.dimension === "egress_gb") &&
          !/ingress|egress|data\s*processed/i.test(line.meter_name)
        );
      if (spec.meter_name) {
        if (!meterMatchesRequest(spec.meter_name, meter.meterName)) continue;
      } else if (applyLineMeterFilter && !meterMatchesRequest(line.meter_name, meter.meterName)) {
        continue;
      }
      if (osLower === "linux" && /\bwindows\b/i.test(meter.productName)) continue;
      if (osLower === "windows" && !/\bwindows\b/i.test(meter.productName)) continue;

      // Dimension-specific meter-name refinement for common multi-meter services
      if (spec.dimension === "read_operations" && !/\bread\b/i.test(meter.meterName)) continue;
      if (spec.dimension === "write_operations" && !/\bwrite\b/i.test(meter.meterName)) continue;
      if (spec.dimension === "list_operations" && !/\blist\b/i.test(meter.meterName)) continue;
      if (spec.dimension === "cu_hours" && !/\bcapacity\s*unit/i.test(meter.meterName)) continue;
      if (spec.dimension === "hours" && lineGroup === "Application Gateway" && /\bcapacity\s*unit/i.test(meter.meterName)) continue;
      if (spec.dimension === "ingress_gb" && /\begress\b/i.test(meter.meterName)) continue;
      if (spec.dimension === "egress_gb" && /\bingress\b/i.test(meter.meterName)) continue;

      const conv = unitConversionForDimension(meter.unitOfMeasure, spec.dimension, spec.unit);
      if (!conv) continue;

      const idKey = meterIdentity(meter);
      if (!grouped.has(idKey)) {
        grouped.set(idKey, {
          identity: idKey,
          evidencePath: entry.relativeEvidencePath,
          conversion: conv,
          bands: [],
        });
      }
      const group = grouped.get(idKey);
      if (group.evidencePath === entry.relativeEvidencePath) {
        group.bands.push(meter);
      }
    }
  }

  const candidates = [...grouped.values()].map((group) => {
    const sorted = [...group.bands].sort((a, b) => a.tierMinimumUnits - b.tierMinimumUnits);
    const first = sorted[0];
    return {
      identity: group.identity,
      evidence_path: group.evidencePath,
      meter_id: first.meterId,
      service_name: first.serviceName,
      product_name: first.productName,
      sku_name: first.skuName,
      meter_name: first.meterName,
      arm_region_name: first.armRegionName,
      unit_of_measure: first.unitOfMeasure,
      retail_price: first.retailPrice,
      effective_start_date: first.effectiveStartDate,
      tier_count: sorted.length,
      has_free_tier_grant: sorted.length > 1 && sorted[0].retailPrice === 0,
      unit_conversion: group.conversion,
      row_sha256: sorted.map((m) => digestObject(m)),
      tier_bands: sorted.length > 1 ? sorted.map((m) => ({ tierMinimumUnits: m.tierMinimumUnits, retailPrice: m.retailPrice })) : null,
    };
  });

  const isManagedDisk =
    String(line.service_name ?? "").toLowerCase().includes("managed disk") ||
    /managed disks/i.test(line.product_name ?? "") ||
    /^(?:E|P|S)\d+/i.test(String(line.sku ?? "").trim());
  const expectedProduct = normalizeStorageProductName(line.product_name, line.service_name);
  if (candidates.length > 1 && lineGroup === "Storage" && !companionBandwidth && !isManagedDisk && !expectedProduct) {
    const blobStorageCandidates = candidates.filter((c) => c.product_name === "Blob Storage");
    if (blobStorageCandidates.length > 0) return blobStorageCandidates;
  }
  return candidates;
}

function catalogSessionPath(workspaceRoot, requestPath, requestSha) {
  const dir = path.dirname(resolveWorkspacePath(requestPath, workspaceRoot));
  return path.join(dir, `catalog-session-${requestSha.slice(0, 12)}.json`);
}

export async function fetchCatalogForRequest({
  requestPath,
  outputPath = null,
  bypassCache = false,
  cacheOnly = false,
  queryOverrides = [],
  cacheDir = null,
  cacheTtlMs = undefined,
  fetcher = fetch,
  cwd = process.cwd(),
}) {
  const resolvedRequest = resolveWorkspacePath(requestPath, cwd);
  const raw = JSON.parse(readSnapshot(resolvedRequest, undefined, cwd).bytes);
  const preflight = validateCostRequest(raw, { cwd });
  if (!preflight.ok) {
    return { ok: false, preflight_errors: preflight.unresolved_items };
  }
  if (preflight.normalized.purpose === "rate-quote") {
    throw new Error("fetch_catalog supports monthly-estimate and candidate_sets requests; use the legacy workflow for rate-quote");
  }
  const effectiveOutput = outputPath
    ? resolveWorkspacePath(outputPath, cwd)
    : preflight.normalized.output_path;
  const binding = bindCostRequest(raw, { requestPath: resolvedRequest, cwd });
  const snapshot = pricingRequestSnapshot(preflight.normalized);
  const requestSha = digestObject(snapshot);
  const queries = planCatalogQueries(preflight.normalized.lines, preflight.normalized.currency, queryOverrides);

  const catalogEntries = [];
  let cacheHits = 0;
  let httpCalls = 0;
  const fetchErrors = [];

  for (const query of queries) {
    try {
      const res = await fetchRetailCatalogQuery({
        query,
        outputPath: effectiveOutput,
        requestBindingPath: binding.request_binding_path,
        remainingRequests: preflight.normalized.remaining_requests,
        budgetTier: preflight.normalized.budget_tier ?? "standard",
        bypassCache,
        cacheOnly,
        cacheDir,
        cacheTtlMs,
        fetcher,
        cwd,
      });
      if (res.cacheHit) cacheHits++;
      httpCalls += res.httpCalls;
      const meters = res.evidence.pages.flatMap((p) => JSON.parse(p.raw_response).Items.map(normalizeMeter));
      catalogEntries.push({
        query,
        evidence: res.evidence,
        relativeEvidencePath: res.relativeEvidencePath,
        meters,
      });
    } catch (err) {
      fetchErrors.push({
        query,
        error: err.message,
        network_blocked: Boolean(err.networkBlocked),
      });
    }
  }

  const matched = [];
  const needsSelection = [];
  const unresolved = [];

  for (const line of snapshot.lines) {
    const lineSha = digestObject(line);
    const specs = lineUsageSpecs(line);
    for (const spec of specs) {
      const key = {
        line_name: line.name,
        request_line_sha256: lineSha,
        usage_index: spec.usage_index,
        dimension: spec.dimension,
        amount: spec.amount,
        scope: spec.scope,
      };
      if (isConfirmedZeroSpec(spec, line)) {
        matched.push({ ...key, unit: spec.unit, confirmed_zero: true, selected: null });
        continue;
      }
      const candidates = matchMetersForSpec(line, spec, catalogEntries);
      if (candidates.length === 1) {
        matched.push({ ...key, selected: candidates[0] });
      } else if (candidates.length > 1) {
        needsSelection.push({ ...key, candidates });
      } else {
        unresolved.push({ ...key, service_name: line.service_name, sku: line.sku, region: line.region });
      }
    }
  }

  const sessionFile = catalogSessionPath(cwd, resolvedRequest, requestSha);
  const sessionDoc = {
    schema_version: "pricing-catalog-session-v1",
    request_path: path.relative(cwd, resolvedRequest).replaceAll("\\", "/"),
    output_path: path.relative(cwd, effectiveOutput).replaceAll("\\", "/"),
    request_sha256: requestSha,
    request_binding_path: binding.request_binding_path,
    request_binding_sha256: binding.request_binding_sha256,
    created_at: new Date().toISOString(),
    evidence_files: catalogEntries.map((e) => ({
      source: e.evidence.source,
      evidence_path: e.relativeEvidencePath,
      response_sha256: e.evidence.pages[0]?.response_sha256,
      queried_at: e.evidence.queried_at,
    })),
    matched,
    needs_selection: needsSelection,
    unresolved,
    fetch_errors: fetchErrors,
  };
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, `${JSON.stringify(sessionDoc, null, 2)}\n`, "utf8");

  return {
    ok: fetchErrors.length === 0,
    session_path: path.relative(cwd, sessionFile).replaceAll("\\", "/"),
    request_sha256: requestSha,
    queries_planned: queries.length,
    cache_hits: cacheHits,
    http_calls: httpCalls,
    matched: matched.map((m) =>
      m.confirmed_zero
        ? {
            line_name: m.line_name,
            request_line_sha256: m.request_line_sha256,
            usage_index: m.usage_index,
            dimension: m.dimension,
            confirmed_zero: true,
            meter_id: null,
            product_name: null,
            meter_name: null,
            unit_of_measure: m.unit ?? m.dimension,
            retail_price: 0,
            has_free_tier_grant: false,
          }
        : {
            line_name: m.line_name,
            request_line_sha256: m.request_line_sha256,
            usage_index: m.usage_index,
            dimension: m.dimension,
            meter_id: m.selected.meter_id,
            product_name: m.selected.product_name,
            meter_name: m.selected.meter_name,
            unit_of_measure: m.selected.unit_of_measure,
            retail_price: m.selected.retail_price,
            has_free_tier_grant: m.selected.has_free_tier_grant,
          },
    ),
    needs_selection: needsSelection.map((n) => ({
      line_name: n.line_name,
      request_line_sha256: n.request_line_sha256,
      usage_index: n.usage_index,
      dimension: n.dimension,
      candidates: n.candidates.map((c) => ({
        meter_id: c.meter_id,
        product_name: c.product_name,
        sku_name: c.sku_name,
        meter_name: c.meter_name,
        arm_region_name: c.arm_region_name,
        unit_of_measure: c.unit_of_measure,
        retail_price: c.retail_price,
        tier_count: c.tier_count,
        has_free_tier_grant: c.has_free_tier_grant,
      })),
    })),
    unresolved,
    fetch_errors: fetchErrors,
  };
}

export function buildAndPublishEstimate({
  requestPath,
  outputPath = null,
  manifestPath = null,
  selections = [],
  overwrite = false,
  renderMarkdown = false,
  cwd = process.cwd(),
}) {
  const resolvedRequest = resolveWorkspacePath(requestPath, cwd);
  const raw = JSON.parse(readSnapshot(resolvedRequest, undefined, cwd).bytes);
  const preflight = validateCostRequest(raw, { cwd });
  if (!preflight.ok) {
    throw new Error(`Preflight failed: ${preflight.unresolved_items.join("; ")}`);
  }
  const effectiveOutput = outputPath
    ? resolveWorkspacePath(outputPath, cwd)
    : preflight.normalized.output_path;
  const snapshot = pricingRequestSnapshot(preflight.normalized);
  const requestSha = digestObject(snapshot);
  const sessionFile = catalogSessionPath(cwd, resolvedRequest, requestSha);
  if (!fs.existsSync(sessionFile)) {
    throw new Error(`Catalog session not found (${sessionFile}); run apex_cost(action="fetch_catalog") first`);
  }
  const session = JSON.parse(readSnapshot(sessionFile).bytes);
  if (session.request_sha256 !== requestSha) {
    throw new Error("Catalog session does not match current preflight request_sha256; re-run fetch_catalog");
  }

  const selectionList = Array.isArray(selections) ? selections : [];
  const findSelection = (item) =>
    selectionList.find(
      (sel) =>
        sel &&
        ((sel.request_line_sha256 && sel.request_line_sha256 === item.request_line_sha256) ||
          (!sel.request_line_sha256 && sel.line_name === item.line_name)) &&
        (sel.dimension === undefined || sel.dimension === item.dimension) &&
        (sel.usage_index === undefined || sel.usage_index === item.usage_index),
    );

  // Build resolved component map per line
  const componentsByLineSha = new Map();
  const usedEvidencePaths = new Set();
  const explicitSelectionRecords = [];
  const missingSelections = [];

  for (const m of session.matched) {
    if (m.confirmed_zero === true) {
      const comp = {
        confirmed_zero: true,
        usage_dimension: m.dimension,
        usage_scope: m.scope,
        usage_amount: 0,
        retail_price: 0,
        unit_of_measure: m.unit ?? m.dimension,
        ...(m.usage_index !== null && m.usage_index !== undefined ? { usage_index: m.usage_index } : {}),
      };
      if (!componentsByLineSha.has(m.request_line_sha256)) componentsByLineSha.set(m.request_line_sha256, []);
      componentsByLineSha.get(m.request_line_sha256).push(comp);
      continue;
    }
    const sel = findSelection(m);
    const chosen = m.selected;
    usedEvidencePaths.add(chosen.evidence_path);
    explicitSelectionRecords.push({
      request_line_sha256: m.request_line_sha256,
      usage_index: m.usage_index,
      dimension: m.dimension,
      meter_id: chosen.meter_id,
      product_name: chosen.product_name,
      selected_meter_identity: chosen.identity,
      resolution: "auto-matched",
    });
    const comp = buildComponentFromCandidate(m, chosen, sel, true);
    if (!componentsByLineSha.has(m.request_line_sha256)) componentsByLineSha.set(m.request_line_sha256, []);
    componentsByLineSha.get(m.request_line_sha256).push(comp);
  }

  for (const n of session.needs_selection) {
    const sel = findSelection(n);
    if (!sel || !sel.meter_id) {
      missingSelections.push(`${n.line_name} (${n.dimension}): ambiguous meter requires explicit selection by meter_id`);
      continue;
    }
    const matches = n.candidates.filter(
      (c) =>
        c.meter_id === sel.meter_id &&
        (!sel.product_name || c.product_name === sel.product_name) &&
        (sel.arm_region_name === undefined || c.arm_region_name === sel.arm_region_name),
    );
    if (matches.length !== 1) {
      throw new Error(
        `Invalid selection for '${n.line_name}' (${n.dimension}): meter_id '${sel.meter_id}' matched ${matches.length} candidates`,
      );
    }
    const chosen = matches[0];
    usedEvidencePaths.add(chosen.evidence_path);
    explicitSelectionRecords.push({
      request_line_sha256: n.request_line_sha256,
      usage_index: n.usage_index,
      dimension: n.dimension,
      meter_id: chosen.meter_id,
      product_name: chosen.product_name,
      selected_meter_identity: chosen.identity,
    });
    const comp = buildComponentFromCandidate(n, chosen, sel, true);
    if (!componentsByLineSha.has(n.request_line_sha256)) componentsByLineSha.set(n.request_line_sha256, []);
    componentsByLineSha.get(n.request_line_sha256).push(comp);
  }

  if (missingSelections.length > 0) {
    throw new Error(`Missing required meter selections: ${missingSelections.join("; ")}`);
  }

  const ledgerCountsSnapshot = withLedger(effectiveOutput, (ledger) => ({
    mcp: ledger.attempts.filter((a) => a.source === "mcp" && a.issued_confirmed).length,
    direct: ledger.attempts.filter((a) => a.source === "direct" && a.issued_confirmed).length,
    unknown: ledger.attempts.filter((a) => !a.issued_confirmed).length,
    external: ledger.external_requests_used ?? 0,
  }));

  const draftPath = `${effectiveOutput}.tmp`;
  const unresolvedList = [...(session.unresolved ?? []), ...(session.fetch_errors ?? [])];

  if (unresolvedList.length > 0) {
    const failedDraft = {
      schema_version: "cost-estimate-v2",
      purpose: preflight.normalized.purpose,
      status: "FAILED",
      project_name: preflight.normalized.project_name,
      region: preflight.normalized.region,
      currency: preflight.normalized.currency,
      budget_tier: preflight.normalized.budget_tier ?? "standard",
      request_snapshot: snapshot,
      request_sha256: requestSha,
      monthly_total: null,
      yearly_total: null,
      resources: [],
      optimization_notes: [],
      savings_status: "NOT_APPLICABLE",
      savings_reason: "Estimate failed due to unresolved catalog meters or fetch errors.",
      eligible_strategies: [],
      data_source: "Azure Retail Prices API",
      queried_at: session.evidence_files[0]?.queried_at ?? new Date().toISOString(),
      confidence: "Low",
      unresolved_items: unresolvedList.map((u) =>
        typeof u === "string" ? u : `${u.line_name ?? u.query?.serviceName ?? "unknown"}: ${u.error ?? "no matching catalog meter"}`,
      ),
      mcp_calls_used: ledgerCountsSnapshot.mcp,
      direct_api_calls_used: ledgerCountsSnapshot.direct + ledgerCountsSnapshot.external,
      budget_exceeded: false,
    };
    fs.writeFileSync(draftPath, `${JSON.stringify(failedDraft, null, 2)}\n`, "utf8");
    return publishEstimate({
      draftPath,
      outputPath: effectiveOutput,
      requestPath: resolvedRequest,
      ...(manifestPath ? { manifestPath: resolveWorkspacePath(manifestPath, cwd) } : {}),
      overwrite,
      renderMarkdown,
      cwd,
    });
  }

  let selectionBindingMeta = {};
  if (explicitSelectionRecords.length > 0) {
    const evDir = evidenceDirectory(effectiveOutput);
    const selBindingDoc = {
      schema_version: "pricing-selection-binding-v1",
      request_sha256: requestSha,
      selections: explicitSelectionRecords,
    };
    const selBytes = `${JSON.stringify(selBindingDoc, null, 2)}\n`;
    const selSha = sha256(Buffer.from(selBytes, "utf8"));
    const selPath = path.join(evDir, `selection-${selSha.slice(0, 16)}.json`);
    if (!fs.existsSync(selPath)) writeExclusive(selPath, selBytes);
    selectionBindingMeta = {
      selection_binding_path: path.relative(cwd, selPath).replaceAll("\\", "/"),
      selection_binding_sha256: selSha,
    };
  }

  const evidenceRefs = session.evidence_files.filter((e) => usedEvidencePaths.has(e.evidence_path));
  const resources = snapshot.lines.map((line) => {
    const lineSha = digestObject(line);
    const comps = componentsByLineSha.get(lineSha) ?? [];
    return {
      name: line.name,
      service_name: line.service_name,
      sku: line.sku,
      region: line.region,
      quantity: line.quantity,
      subscription: line.subscription ?? null,
      ...(line.decision_id !== undefined ? { decision_id: line.decision_id } : {}),
      ...(line.resource_id !== undefined ? { resource_id: line.resource_id } : {}),
      ...(line.charge_id !== undefined ? { charge_id: line.charge_id } : {}),
      notes: `${line.service_name} (${line.sku}) priced deterministically from Azure Retail Prices API`,
      request_line_sha256: lineSha,
      components: comps,
    };
  });

  const derivedConfidence = resources.some(
    (r) =>
      (r.components?.length ?? 0) > 1 ||
      r.components?.some((c) => c.confirmed_zero === true || Boolean(c.tier_bands) || Boolean(c.exclude_free_tier_grant)),
  )
    ? "Medium"
    : "High";

  const draft = {
    schema_version: "cost-estimate-v2",
    purpose: preflight.normalized.purpose,
    status: "COMPLETE",
    project_name: preflight.normalized.project_name,
    region: preflight.normalized.region,
    currency: preflight.normalized.currency,
    budget_tier: preflight.normalized.budget_tier ?? "standard",
    request_snapshot: snapshot,
    request_sha256: requestSha,
    ...selectionBindingMeta,
    evidence: evidenceRefs,
    queried_at: evidenceRefs[0]?.queried_at ?? new Date().toISOString(),
    data_source: "Azure Retail Prices API",
    confidence: derivedConfidence,
    savings_status: "NOT_APPLICABLE",
    savings_reason: "On-demand retail pricing estimate",
    eligible_strategies: [],
    unresolved_items: [],
    optimization_notes: [],
    mcp_calls_used: ledgerCountsSnapshot.mcp,
    direct_api_calls_used: ledgerCountsSnapshot.direct + ledgerCountsSnapshot.external,
    ...(ledgerCountsSnapshot.unknown > 0 ? { unknown_request_reservations: ledgerCountsSnapshot.unknown } : {}),
    budget_exceeded: false,
    resources,
  };

  fs.writeFileSync(draftPath, `${JSON.stringify(draft, null, 2)}\n`, "utf8");
  const published = publishEstimate({
    draftPath,
    outputPath: effectiveOutput,
    requestPath: resolvedRequest,
    ...(manifestPath ? { manifestPath: resolveWorkspacePath(manifestPath, cwd) } : {}),
    overwrite,
    renderMarkdown,
    cwd,
  });
  // Archive prior FAILED 02-cost-estimate*.json residue in the project root so Gate 2 transition never fails on step2_residue.
  if (published?.estimate?.status === "COMPLETE") {
    try {
      const projName = String(preflight.normalized.project_name ?? "").trim();
      const safeProjectSegment =
        projName.length > 0 &&
        projName !== "." &&
        projName !== ".." &&
        /^[A-Za-z0-9._-]+$/.test(projName);
      if (safeProjectSegment) {
        const projRoot = resolveWorkspacePath(path.join("agent-output", projName), cwd);
        if (fs.existsSync(projRoot) && !fs.lstatSync(projRoot).isSymbolicLink() && fs.statSync(projRoot).isDirectory()) {
          const archiveDir = resolveWorkspacePath(path.join("agent-output", projName, "_meta", "archive"), cwd);
          for (const entry of fs.readdirSync(projRoot)) {
            if (!/^02-cost-estimate.*\.json$/i.test(entry)) continue;
            const candidate = resolveWorkspacePath(path.join("agent-output", projName, entry), cwd);
            if (path.resolve(candidate) === path.resolve(effectiveOutput)) continue;
            try {
              if (fs.lstatSync(candidate).isSymbolicLink()) continue;
              const doc = JSON.parse(fs.readFileSync(candidate, "utf8"));
              if (doc?.status === "FAILED") {
                fs.mkdirSync(archiveDir, { recursive: true });
                let dest = resolveWorkspacePath(path.join("agent-output", projName, "_meta", "archive", entry), cwd);
                if (fs.existsSync(dest)) {
                  const stem = entry.replace(/\.json$/i, "");
                  let suffix = 1;
                  while (fs.existsSync(dest)) {
                    dest = resolveWorkspacePath(
                      path.join("agent-output", projName, "_meta", "archive", `${stem}-${suffix}.json`),
                      cwd,
                    );
                    suffix++;
                  }
                }
                fs.renameSync(candidate, dest);
              }
            } catch {
              // leave non-JSON, escaping, or unreadable files untouched
            }
          }
        }
      }
    } catch {
      // archiving residue is best-effort
    }
  }
  return published;
}

function buildComponentFromCandidate(item, chosen, sel, includeExplicitIdentity) {
  const comp = {
    evidence_ref: {
      evidence_path: chosen.evidence_path,
      row_sha256: chosen.row_sha256,
    },
    product_name: chosen.product_name,
    meter_name: chosen.meter_name,
    meter_id: chosen.meter_id,
    billing_region: chosen.arm_region_name,
    unit_of_measure: chosen.unit_of_measure,
    effective_start_date: chosen.effective_start_date,
    usage_dimension: item.dimension,
    usage_scope: item.scope,
    usage_amount: item.amount,
    unit_conversion: chosen.unit_conversion,
  };
  if (item.usage_index !== null && item.usage_index !== undefined) {
    comp.usage_index = item.usage_index;
  }
  if (chosen.tier_bands) {
    comp.tier_bands = chosen.tier_bands;
    if (sel?.exclude_free_tier_grant === true) {
      comp.exclude_free_tier_grant = true;
      comp.free_grant_exclusion_reason =
        sel.free_grant_exclusion_reason ?? "Shared free tier grant excluded by caller applicability selection";
    }
  } else {
    comp.retail_price = chosen.retail_price;
  }
  if (includeExplicitIdentity) {
    comp.selected_meter_identity = chosen.identity;
  }
  return comp;
}
