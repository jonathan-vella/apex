import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildAndPublishEstimate, fetchCatalogForRequest } from "../scripts/_lib/deterministic-pricer.mjs";
import { validateCatalogNextPageLink } from "../scripts/_lib/retail-catalog.mjs";
import { validateCostRequest } from "../scripts/cost-estimate.mjs";

function makeTempWorkspace(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apex-det-pricing-")));
  const cacheDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apex-det-cache-")));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });
  const projDir = path.join(dir, "agent-output", "fulcrum");
  const contractsDir = path.join(projDir, "contracts");
  const metaDir = path.join(projDir, "_meta");
  fs.mkdirSync(contractsDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });
  return { dir, cacheDir, projDir, contractsDir, metaDir };
}

function makeItem(overrides) {
  return {
    currencyCode: "USD",
    tierMinimumUnits: 0,
    retailPrice: 0.1,
    unitPrice: 0.1,
    armRegionName: "swedencentral",
    location: "SE Central",
    effectiveStartDate: "2024-01-01T00:00:00Z",
    meterId: "m-default",
    meterName: "Default Meter",
    productId: "p-1",
    skuId: "s-1",
    productName: "Default Product",
    skuName: "Standard",
    serviceName: "Azure App Service",
    serviceId: "svc-1",
    serviceFamily: "Compute",
    unitOfMeasure: "1 Hour",
    type: "Consumption",
    isPrimaryMeterRegion: true,
    armSkuName: "",
    ...overrides,
  };
}

function makePageResponse(items, nextPageLink = null, currency = "USD") {
  const payload = JSON.stringify({
    BillingCurrency: currency,
    CustomerEntityId: "Default",
    CustomerEntityType: "Retail",
    Items: items,
    NextPageLink: nextPageLink,
    Count: items.length,
  });
  return {
    ok: true,
    status: 200,
    headers: new Map(),
    arrayBuffer: async () => Buffer.from(payload, "utf8"),
  };
}

function fulcrumCatalogItems() {
  return [
    // 1. App Service P0v3 Linux + Windows (ambiguous unless operating_system: linux or selection)
    makeItem({
      serviceName: "Azure App Service",
      productName: "Azure App Service Premium v3 Plan - Linux",
      skuName: "P0v3",
      armSkuName: "Azure_App_Service_Premium_v3_Plan_Linux_P0_v3",
      meterId: "m-asp-linux",
      meterName: "P0 v3 App",
      unitOfMeasure: "1 Hour",
      retailPrice: 0.08,
    }),
    makeItem({
      serviceName: "Azure App Service",
      productName: "Azure App Service Premium v3 Plan - Windows",
      skuName: "P0v3",
      armSkuName: "Azure_App_Service_Premium_v3_Plan_Windows_P0_v3",
      meterId: "m-asp-win",
      meterName: "P0 v3 App",
      unitOfMeasure: "1 Hour",
      retailPrice: 0.15,
    }),
    // 2. Application Gateway WAF v2 (Fixed + CU-hours)
    makeItem({
      serviceName: "Application Gateway",
      productName: "Application Gateway WAF v2",
      skuName: "Standard",
      meterId: "m-agw-fixed",
      meterName: "Standard Fixed Cost",
      unitOfMeasure: "1 Hour",
      retailPrice: 0.443,
    }),
    makeItem({
      serviceName: "Application Gateway",
      productName: "Application Gateway WAF v2",
      skuName: "Standard",
      meterId: "m-agw-cu",
      meterName: "Standard Capacity Units",
      unitOfMeasure: "1 Hour",
      retailPrice: 0.0144,
    }),
    // 3. Cosmos DB Serverless (1M RUs + Data Stored)
    makeItem({
      serviceName: "Azure Cosmos DB",
      productName: "Azure Cosmos DB serverless",
      skuName: "RUs",
      meterId: "m-cosmos-ru",
      meterName: "1M RUs",
      unitOfMeasure: "1M",
      retailPrice: 0.25,
    }),
    makeItem({
      serviceName: "Azure Cosmos DB",
      productName: "Azure Cosmos DB",
      skuName: "RUs",
      meterId: "m-cosmos-gb",
      meterName: "Data Stored",
      unitOfMeasure: "1 GB/Month",
      retailPrice: 0.25,
    }),
    // 4. Blob Storage Hot LRS (3-band tiered data stored + read/write ops)
    makeItem({
      serviceName: "Storage",
      productName: "Blob Storage",
      skuName: "Hot LRS",
      meterId: "m-blob-gb",
      meterName: "Hot LRS Data Stored",
      unitOfMeasure: "1 GB/Month",
      tierMinimumUnits: 0,
      retailPrice: 0.0184,
    }),
    makeItem({
      serviceName: "Storage",
      productName: "Blob Storage",
      skuName: "Hot LRS",
      meterId: "m-blob-gb",
      meterName: "Hot LRS Data Stored",
      unitOfMeasure: "1 GB/Month",
      tierMinimumUnits: 51200,
      retailPrice: 0.017664,
    }),
    makeItem({
      serviceName: "Storage",
      productName: "Blob Storage",
      skuName: "Hot LRS",
      meterId: "m-blob-read",
      meterName: "Hot Read Operations",
      unitOfMeasure: "10K",
      retailPrice: 0.004,
    }),
    makeItem({
      serviceName: "Storage",
      productName: "Blob Storage",
      skuName: "Hot LRS",
      meterId: "m-blob-write",
      meterName: "Hot Write Operations",
      unitOfMeasure: "10K",
      retailPrice: 0.05,
    }),
    // 5. Container Registry Premium
    makeItem({
      serviceName: "Container Registry",
      productName: "Container Registry",
      skuName: "Premium",
      meterId: "m-acr",
      meterName: "Premium Registry Unit",
      unitOfMeasure: "1/Day",
      retailPrice: 1.667,
    }),
    // 6. VM Standard_B2s Linux (+ Spot row that must be auto-excluded)
    makeItem({
      serviceName: "Virtual Machines",
      productName: "Virtual Machines BS Series",
      skuName: "B2s",
      armSkuName: "Standard_B2s",
      meterId: "m-vm-linux",
      meterName: "B2s",
      unitOfMeasure: "1 Hour",
      retailPrice: 0.0416,
    }),
    makeItem({
      serviceName: "Virtual Machines",
      productName: "Virtual Machines BS Series",
      skuName: "B2s Spot",
      armSkuName: "Standard_B2s",
      meterId: "m-vm-spot",
      meterName: "B2s Spot",
      unitOfMeasure: "1 Hour",
      retailPrice: 0.009,
    }),
    // 7. Key Vault Standard
    makeItem({
      serviceName: "Key Vault",
      productName: "Key Vault",
      skuName: "Standard",
      meterId: "m-kv",
      meterName: "Operations",
      unitOfMeasure: "10K",
      retailPrice: 0.03,
    }),
    // 8. Private Endpoints (Global)
    makeItem({
      serviceName: "Virtual Network",
      armRegionName: "Global",
      productName: "Virtual Network Private Link",
      skuName: "Standard",
      meterId: "m-pe-hr",
      meterName: "Standard Private Endpoint",
      unitOfMeasure: "1 Hour",
      retailPrice: 0.01,
    }),
    makeItem({
      serviceName: "Virtual Network",
      armRegionName: "Global",
      productName: "Virtual Network Private Link",
      skuName: "Standard",
      meterId: "m-pe-gb",
      meterName: "Standard Data Processed - Ingress",
      unitOfMeasure: "1 GB",
      retailPrice: 0.01,
    }),
    // 9. Private DNS Zones (empty armRegionName)
    makeItem({
      serviceName: "Azure DNS",
      armRegionName: "",
      productName: "Azure DNS",
      skuName: "Private",
      meterId: "m-dns-zone",
      meterName: "Private Zone",
      unitOfMeasure: "1",
      tierMinimumUnits: 0,
      retailPrice: 0.5,
    }),
    makeItem({
      serviceName: "Azure DNS",
      armRegionName: "",
      productName: "Azure DNS",
      skuName: "Private",
      meterId: "m-dns-zone",
      meterName: "Private Zone",
      unitOfMeasure: "1",
      tierMinimumUnits: 25,
      retailPrice: 0.1,
    }),
    makeItem({
      serviceName: "Azure DNS",
      armRegionName: "",
      productName: "Azure DNS",
      skuName: "Private",
      meterId: "m-dns-q",
      meterName: "Private Queries",
      unitOfMeasure: "1M",
      retailPrice: 0.4,
    }),
    // 10. NAT Gateway (Global)
    makeItem({
      serviceName: "NAT Gateway",
      armRegionName: "Global",
      productName: "NAT Gateway",
      skuName: "Standard",
      meterId: "m-nat-hr",
      meterName: "Standard Gateway",
      unitOfMeasure: "1 Hour",
      retailPrice: 0.045,
    }),
    makeItem({
      serviceName: "NAT Gateway",
      armRegionName: "Global",
      productName: "NAT Gateway",
      skuName: "Standard",
      meterId: "m-nat-gb",
      meterName: "Standard Data Processed",
      unitOfMeasure: "1 GB",
      retailPrice: 0.045,
    }),
    // 11. Public IPs
    makeItem({
      serviceName: "Virtual Network",
      productName: "IP Addresses",
      skuName: "Standard",
      meterId: "m-pip",
      meterName: "Standard IPv4 Static Public IP",
      unitOfMeasure: "1 Hour",
      retailPrice: 0.005,
    }),
    // 12. Managed Disk E4 LRS
    makeItem({
      serviceName: "Storage",
      productName: "Standard SSD Managed Disks",
      skuName: "E4 LRS",
      meterId: "m-disk",
      meterName: "E4 LRS Disk",
      unitOfMeasure: "1/Month",
      retailPrice: 2.4,
    }),
    // 13. Log Analytics (tiered 0-5 GB free + >5 GB paid)
    makeItem({
      serviceName: "Log Analytics",
      productName: "Log Analytics",
      skuName: "PerGB2018",
      meterId: "m-la",
      meterName: "Analytics Logs Data Ingestion",
      unitOfMeasure: "1 GB",
      tierMinimumUnits: 0,
      retailPrice: 0,
    }),
    makeItem({
      serviceName: "Log Analytics",
      productName: "Log Analytics",
      skuName: "PerGB2018",
      meterId: "m-la",
      meterName: "Analytics Logs Data Ingestion",
      unitOfMeasure: "1 GB",
      tierMinimumUnits: 5,
      retailPrice: 2.99,
    }),
    // Companion Bandwidth egress
    makeItem({
      serviceName: "Bandwidth",
      productName: "Bandwidth",
      skuName: "Standard",
      meterId: "m-bw",
      meterName: "Standard Data Transfer Out",
      unitOfMeasure: "1 GB",
      tierMinimumUnits: 0,
      retailPrice: 0.087,
    }),
  ];
}

function makeMockFetcher(catalogItems, counter = { calls: 0 }) {
  return async (url) => {
    counter.calls++;
    const u = new URL(url.href ?? String(url));
    const filter = u.searchParams.get("$filter") ?? "";
    const clauses = filter.split(/\s+and\s+/i).map((c) => {
      const m = c.trim().match(/^([A-Za-z0-9]+)\s+eq\s+'((?:''|[^'])*)'$/i);
      return m ? [m[1], m[2].replaceAll("''", "'")] : null;
    }).filter(Boolean);
    const matched = catalogItems.filter((row) =>
      clauses.every(([k, v]) => (k === "priceType" ? row.type === v : row[k] === v)),
    );
    return makePageResponse(matched, null, u.searchParams.get("currencyCode") ?? "USD");
  };
}

test("deterministic 2-call engine prices full 13-resource Project Fulcrum fixture with 24h cache reuse and excludeFreeTierGrant", async (t) => {
  const { dir, cacheDir, contractsDir, metaDir } = makeTempWorkspace(t);
  const reqPath = path.join(metaDir, "cost-request.json");
  const outPath = path.join(contractsDir, "02-cost-estimate.json");
  const requestPayload = {
    project_name: "fulcrum",
    region: "swedencentral",
    currency: "USD",
    budget_tier: "standard",
    output_path: "agent-output/fulcrum/contracts/02-cost-estimate.json",
    resource_list: [
      { name: "app-service-plan", service_name: "App Service", sku: "P0v3", region: "swedencentral", quantity: 1, operating_system: "linux" },
      {
        name: "application-gateway",
        service_name: "Application Gateway",
        sku: "WAF_v2",
        region: "swedencentral",
        quantity: 1,
        usage: [
          { dimension: "hours", amount: 730, unit: "hours", scope: "per-instance" },
          { dimension: "cu_hours", amount: 1095, unit: "cu_hours", scope: "aggregate" },
        ],
      },
      {
        name: "cosmos-db",
        service_name: "Cosmos DB",
        sku: "Serverless",
        region: "swedencentral",
        quantity: 1,
        usage: [
          { dimension: "request_units", amount: 5000000, unit: "request_units", scope: "aggregate" },
          { dimension: "storage_gb", amount: 10, unit: "GB", scope: "aggregate" },
        ],
      },
      {
        name: "storage-account",
        service_name: "Storage",
        sku: "Standard_LRS",
        region: "swedencentral",
        quantity: 1,
        usage: [
          { dimension: "capacity_gb", amount: 100, unit: "GB", scope: "aggregate" },
          { dimension: "read_operations", amount: 100000, unit: "operations", scope: "aggregate" },
          { dimension: "write_operations", amount: 50000, unit: "operations", scope: "aggregate" },
          { dimension: "egress_gb", amount: 0, unit: "GB", zero_usage_confirmed: true, scope: "aggregate" },
        ],
      },
      { name: "container-registry", service_name: "Azure Container Registry", sku: "Premium", region: "swedencentral", quantity: 1, usage: { dimension: "days", amount: 30, unit: "days", scope: "per-instance" } },
      { name: "ops-runner-vm", service_name: "Virtual Machines", sku: "Standard_B2s", region: "swedencentral", quantity: 1, operating_system: "linux" },
      { name: "key-vault", service_name: "Key Vault", sku: "Standard", region: "swedencentral", quantity: 1, usage: { dimension: "operations", amount: 50000, unit: "operations", scope: "aggregate" } },
      {
        name: "private-endpoints",
        service_name: "Private Link",
        sku: "Standard",
        region: "swedencentral",
        quantity: 5,
        usage: [
          { dimension: "hours", amount: 730, unit: "hours", scope: "per-instance" },
          { dimension: "processed_gb", amount: 50, unit: "GB", scope: "aggregate" },
        ],
      },
      {
        name: "private-dns-zones",
        service_name: "Azure DNS",
        sku: "Private",
        region: "swedencentral",
        quantity: 5,
        usage: [
          { dimension: "zones", amount: 1, unit: "zones", scope: "per-instance" },
          { dimension: "queries", amount: 1000000, unit: "queries", scope: "aggregate" },
        ],
      },
      {
        name: "nat-gateway",
        service_name: "NAT Gateway",
        sku: "Standard",
        region: "swedencentral",
        quantity: 1,
        usage: [
          { dimension: "hours", amount: 730, unit: "hours", scope: "per-instance" },
          { dimension: "processed_gb", amount: 20, unit: "GB", scope: "aggregate" },
        ],
      },
      {
        name: "public-ips",
        service_name: "Virtual Network",
        product_name: "IP Addresses",
        sku: "Standard",
        region: "swedencentral",
        quantity: 2,
        usage: { dimension: "hours", amount: 730, unit: "hours", scope: "per-instance" },
      },
      { name: "ops-runner-disk", service_name: "Managed Disks", sku: "E4 LRS", region: "swedencentral", quantity: 1 },
      { name: "log-analytics", service_name: "Log Analytics", sku: "PerGB2018", region: "swedencentral", quantity: 1, usage: { dimension: "storage_gb", amount: 15, unit: "GB", scope: "aggregate" } },
    ],
  };
  fs.writeFileSync(reqPath, `${JSON.stringify(requestPayload, null, 2)}\n`, "utf8");

  const counter = { calls: 0 };
  const fetcher = makeMockFetcher(fulcrumCatalogItems(), counter);

  // Call 1: fetch_catalog
  const cat = await fetchCatalogForRequest({ requestPath: reqPath, cacheDir, fetcher, cwd: dir });
  assert.equal(cat.ok, true, JSON.stringify(cat));
  assert.equal(cat.unresolved.length, 0, JSON.stringify(cat.unresolved));
  assert.equal(cat.needs_selection.length, 0, JSON.stringify(cat.needs_selection));
  assert.equal(cat.cache_hits, 0);
  assert.ok(cat.http_calls > 0 && cat.http_calls <= 15);
  const laMatched = cat.matched.find((m) => m.line_name === "log-analytics");
  assert.equal(laMatched.has_free_tier_grant, true);

  // Call 2: build_and_publish (with explicit exclude_free_tier_grant on auto-matched Log Analytics)
  const pub = buildAndPublishEstimate({
    requestPath: reqPath,
    selections: [
      {
        request_line_sha256: laMatched.request_line_sha256,
        dimension: "storage_gb",
        exclude_free_tier_grant: true,
        free_grant_exclusion_reason: "Shared subscription 5 GB Log Analytics free tier assumed consumed elsewhere",
      },
    ],
    cwd: dir,
  });
  assert.equal(pub.estimate.status, "COMPLETE");
  assert.equal(pub.estimate.resources.length, 13);
  assert.equal(pub.estimate.data_source, "Azure Retail Prices API");
  const laRes = pub.estimate.resources.find((r) => r.name === "log-analytics");
  assert.equal(laRes.monthly_cost, 44.85); // 15 * 2.99 (free 5 GB band excluded)

  // Second run in a fresh output path hits 24h cache with 0 HTTP calls!
  const req2Path = path.join(metaDir, "cost-request-r2.json");
  const out2Path = path.join(contractsDir, "02-cost-estimate-r2.json");
  fs.writeFileSync(req2Path, `${JSON.stringify({ ...requestPayload, output_path: "agent-output/fulcrum/contracts/02-cost-estimate-r2.json" }, null, 2)}\n`, "utf8");
  const callsBefore = counter.calls;
  const cat2 = await fetchCatalogForRequest({ requestPath: req2Path, outputPath: out2Path, cacheDir, fetcher, cwd: dir });
  assert.equal(cat2.ok, true, JSON.stringify(cat2));
  assert.equal(cat2.http_calls, 0);
  assert.equal(counter.calls, callsBefore);
  assert.equal(cat2.cache_hits, cat2.queries_planned);

  // A planted draft symlink is refused, never written through (skipped where symlinks are unavailable)
  const victim = path.join(os.tmpdir(), `apex-victim-${process.pid}.txt`);
  fs.writeFileSync(victim, "keep", "utf8");
  t.after(() => fs.rmSync(victim, { force: true }));
  let linked = true;
  try {
    fs.symlinkSync(victim, `${out2Path}.tmp`, "file");
  } catch {
    linked = false;
  }
  if (linked) {
    assert.throws(() => buildAndPublishEstimate({ requestPath: req2Path, outputPath: out2Path, cwd: dir }), /link/i);
    assert.equal(fs.readFileSync(victim, "utf8"), "keep");
    fs.unlinkSync(`${out2Path}.tmp`);
  }

  const pub2 = buildAndPublishEstimate({ requestPath: req2Path, outputPath: out2Path, cwd: dir });
  assert.equal(pub2.estimate.status, "COMPLETE");
  // Shared ledger preserves req1's 14 outbound calls while cat2 made 0 new HTTP calls
  // (confirmed-zero Storage egress no longer plans a redundant Bandwidth query)
  assert.equal(pub2.estimate.direct_api_calls_used, 14);
  const laRes2 = pub2.estimate.resources.find((r) => r.name === "log-analytics");
  assert.equal(laRes2.monthly_cost, 29.9); // 10 * 2.99 (free 5 GB band included when not excluded)
});

test("ambiguous meter selection rejects missing or spoofed meter_id and succeeds with verified selection binding", async (t) => {
  const { dir, cacheDir, contractsDir, metaDir } = makeTempWorkspace(t);
  const reqPath = path.join(metaDir, "cost-ambig.json");
  fs.writeFileSync(
    reqPath,
    JSON.stringify({
      project_name: "fulcrum",
      region: "swedencentral",
      currency: "USD",
      output_path: "agent-output/fulcrum/contracts/02-cost-estimate.json",
      resource_list: [
        // No operating_system -> matches both Linux & Windows P0v3
        { name: "app-service-plan", service_name: "App Service", sku: "P0v3", region: "swedencentral", quantity: 1 },
      ],
    }),
    "utf8",
  );

  const fetcher = makeMockFetcher(fulcrumCatalogItems());
  const cat = await fetchCatalogForRequest({ requestPath: reqPath, cacheDir, fetcher, cwd: dir });
  assert.equal(cat.ok, true);
  assert.equal(cat.needs_selection.length, 1);
  assert.equal(cat.needs_selection[0].candidates.length, 2);

  // Missing selection must fail closed
  assert.throws(() => buildAndPublishEstimate({ requestPath: reqPath, selections: [], cwd: dir }), /Missing required meter selections/i);

  // Spoofed meter_id must fail closed
  assert.throws(
    () =>
      buildAndPublishEstimate({
        requestPath: reqPath,
        selections: [{ request_line_sha256: cat.needs_selection[0].request_line_sha256, dimension: "hours", meter_id: "m-fake" }],
        cwd: dir,
      }),
    /Invalid selection/i,
  );

  // Valid selection publishes cleanly with selection_binding_sha256
  const pub = buildAndPublishEstimate({
    requestPath: reqPath,
    selections: [{ request_line_sha256: cat.needs_selection[0].request_line_sha256, dimension: "hours", meter_id: "m-asp-linux" }],
    cwd: dir,
  });
  assert.equal(pub.estimate.status, "COMPLETE");
  assert.equal(pub.estimate.monthly_total, 58.4);
  assert.ok(pub.estimate.selection_binding_sha256);
});

test("rate-limit 429 retry succeeds, >4-page truncation fails closed, tampered cache refetches, and SSRF NextPageLink is rejected", async (t) => {
  const { dir, cacheDir, contractsDir, metaDir } = makeTempWorkspace(t);

  // 1. SSRF / discontinuous $skip / altered $top rejected
  const q = { serviceName: "Storage", armRegionName: "swedencentral", currencyCode: "USD", priceType: "Consumption" };
  const baseUrl = "https://prices.azure.com/api/retail/prices?%24filter=serviceName+eq+%27Storage%27+and+armRegionName+eq+%27swedencentral%27+and+priceType+eq+%27Consumption%27&currencyCode=USD";
  assert.throws(
    () => validateCatalogNextPageLink("https://evil.example/api/retail/prices?$skip=100", q, baseUrl, 100),
    /Unsafe, discontinuous, or query-changing/i,
  );
  assert.throws(
    () => validateCatalogNextPageLink(`${baseUrl}&%24skip=200`, q, baseUrl, 100),
    /Unsafe, discontinuous, or query-changing/i,
  );

  // 2. HTTP 429 on first try succeeds on retry
  const reqPath = path.join(metaDir, "cost-429.json");
  fs.writeFileSync(
    reqPath,
    JSON.stringify({
      project_name: "fulcrum",
      region: "swedencentral",
      currency: "USD",
      output_path: "agent-output/fulcrum/contracts/02-cost-estimate.json",
      resource_list: [
        { name: "app", service_name: "App Service", sku: "P0v3", region: "swedencentral", quantity: 1, operating_system: "linux" },
      ],
    }),
    "utf8",
  );
  let tries = 0;
  const flakyFetcher = async (url) => {
    tries++;
    if (tries === 1) return { ok: false, status: 429, headers: new Map([["retry-after", "0"]]), arrayBuffer: async () => Buffer.from("{}", "utf8") };
    return makeMockFetcher(fulcrumCatalogItems())(url);
  };
  const cat = await fetchCatalogForRequest({ requestPath: reqPath, cacheDir, fetcher: flakyFetcher, cwd: dir });
  assert.equal(cat.ok, true);
  assert.equal(tries, 2);

  // 3. Tampered cache file is ignored and refetched cleanly by another project sharing the cache
  for (const f of fs.readdirSync(cacheDir)) {
    if (f.endsWith(".json")) {
      const full = path.join(cacheDir, f);
      const doc = JSON.parse(fs.readFileSync(full, "utf8"));
      doc.pages[0].raw_response = doc.pages[0].raw_response.replace("0.08", "0.001");
      fs.writeFileSync(full, JSON.stringify(doc), "utf8");
    }
  }
  const proj2Contracts = path.join(dir, "agent-output", "proj2", "contracts");
  const proj2Meta = path.join(dir, "agent-output", "proj2", "_meta");
  fs.mkdirSync(proj2Contracts, { recursive: true });
  fs.mkdirSync(proj2Meta, { recursive: true });
  const req2 = path.join(proj2Meta, "cost-tamper.json");
  fs.writeFileSync(
    req2,
    JSON.stringify({
      project_name: "proj2",
      region: "swedencentral",
      currency: "USD",
      output_path: "agent-output/proj2/contracts/02-cost-estimate.json",
      resource_list: [
        { name: "app", service_name: "App Service", sku: "P0v3", region: "swedencentral", quantity: 1, operating_system: "linux" },
      ],
    }),
    "utf8",
  );
  const counter = { calls: 0 };
  const catRefetch = await fetchCatalogForRequest({
    requestPath: req2,
    cacheDir,
    fetcher: makeMockFetcher(fulcrumCatalogItems(), counter),
    cwd: dir,
  });
  assert.equal(catRefetch.ok, true, JSON.stringify(catRefetch));
  assert.equal(catRefetch.cache_hits, 0);
  assert.equal(counter.calls, 1);

  // 4. Network-blocked DNS failure surfaces network_blocked: true
  const proj3Contracts = path.join(dir, "agent-output", "proj3", "contracts");
  const proj3Meta = path.join(dir, "agent-output", "proj3", "_meta");
  fs.mkdirSync(proj3Contracts, { recursive: true });
  fs.mkdirSync(proj3Meta, { recursive: true });
  const req3 = path.join(proj3Meta, "cost-netblock.json");
  fs.writeFileSync(
    req3,
    JSON.stringify({
      project_name: "proj3",
      region: "swedencentral",
      currency: "USD",
      output_path: "agent-output/proj3/contracts/02-cost-estimate.json",
      resource_list: [
        { name: "app", service_name: "App Service", sku: "P0v3", region: "swedencentral", quantity: 1, operating_system: "linux" },
      ],
    }),
    "utf8",
  );
  const netBlockedCat = await fetchCatalogForRequest({
    requestPath: req3,
    cacheDir,
    bypassCache: true,
    fetcher: async () => {
      const e = new Error("getaddrinfo ENOTFOUND prices.azure.com");
      e.code = "ENOTFOUND";
      throw e;
    },
    cwd: dir,
  });
  assert.equal(netBlockedCat.ok, false);
  assert.equal(netBlockedCat.fetch_errors[0].network_blocked, true);

  // 5. rate-quote rejected cleanly with routing hint
  const rqPath = path.join(metaDir, "cost-rq.json");
  fs.writeFileSync(
    rqPath,
    JSON.stringify({
      project_name: "fulcrum",
      purpose: "rate-quote",
      region: "swedencentral",
      currency: "USD",
      output_path: "agent-output/fulcrum/contracts/02-rate-quote.json",
      resource_list: [
        { name: "app", service_name: "App Service", sku: "P0v3", region: "swedencentral", quantity: 1, meter_applicability: "hourly", native_unit: "1 Hour" },
      ],
    }),
    "utf8",
  );
  await assert.rejects(
    () => fetchCatalogForRequest({ requestPath: rqPath, cacheDir, fetcher: makeMockFetcher(fulcrumCatalogItems()), cwd: dir }),
    /use the legacy workflow for rate-quote/i,
  );
});

test("multi-page catalog with the API's explicit :443 NextPageLink publishes and reuses cache", async (t) => {
  const { dir, cacheDir, metaDir } = makeTempWorkspace(t);
  const reqPath = path.join(metaDir, "cost-paged.json");
  fs.writeFileSync(
    reqPath,
    JSON.stringify({
      project_name: "fulcrum",
      region: "swedencentral",
      currency: "USD",
      output_path: "agent-output/fulcrum/contracts/02-cost-estimate.json",
      resource_list: [
        { name: "app", service_name: "App Service", sku: "P0v3", region: "swedencentral", quantity: 1, operating_system: "linux" },
      ],
    }),
    "utf8",
  );
  const items = fulcrumCatalogItems().filter((row) => row.skuName === "P0v3");
  const fetcher = async (url) => {
    const next = new URL(url);
    if (next.searchParams.has("$skip")) return makePageResponse(items.slice(1));
    next.searchParams.set("$skip", "1");
    return makePageResponse(items.slice(0, 1), next.href.replace(".com/", ".com:443/"));
  };

  const cat = await fetchCatalogForRequest({ requestPath: reqPath, cacheDir, fetcher, cwd: dir });
  assert.equal(cat.ok, true, JSON.stringify(cat));
  assert.equal(cat.http_calls, 2);
  assert.equal(buildAndPublishEstimate({ requestPath: reqPath, cwd: dir }).estimate.status, "COMPLETE");

  const req2Path = path.join(metaDir, "cost-paged-r2.json");
  fs.writeFileSync(req2Path, fs.readFileSync(reqPath, "utf8").replace("02-cost-estimate.json", "02-cost-estimate-r2.json"), "utf8");
  const cached = await fetchCatalogForRequest({ requestPath: req2Path, cacheDir, fetcher, cwd: dir });
  assert.equal(cached.http_calls, 0);

  // A revised request with bypassCache must replay workspace evidence, not collide with the reserved call id.
  const req3Path = path.join(metaDir, "cost-paged-r3.json");
  fs.writeFileSync(req3Path, fs.readFileSync(reqPath, "utf8").replace("02-cost-estimate.json", "02-cost-estimate-r3.json"), "utf8");
  const bypassed = await fetchCatalogForRequest({ requestPath: req3Path, cacheDir, bypassCache: true, fetcher, cwd: dir });
  assert.equal(bypassed.ok, true, JSON.stringify(bypassed));
  assert.equal(bypassed.http_calls, 0);
});

for (const sku of ["Standard_ZRS Hot", "Hot Standard_ZRS"]) {
test(`zone-redundant Storage "${sku}" prices from General Block Blob v2`, async (t) => {
  const { dir, cacheDir, metaDir } = makeTempWorkspace(t);
  const reqPath = path.join(metaDir, "cost-zrs.json");
  fs.writeFileSync(
    reqPath,
    JSON.stringify({
      project_name: "fulcrum",
      region: "swedencentral",
      currency: "USD",
      output_path: "agent-output/fulcrum/contracts/02-cost-estimate.json",
      resource_list: [
        {
          name: "blob",
          service_name: "Storage",
          product_name: "StorageV2",
          sku,
          region: "swedencentral",
          quantity: 1,
          usage: [
            { dimension: "capacity_gb", amount: 100, unit: "GB", scope: "aggregate" },
            { dimension: "read_operations", amount: 0, unit: "operations", zero_usage_confirmed: true, scope: "aggregate" },
            { dimension: "write_operations", amount: 0, unit: "operations", zero_usage_confirmed: true, scope: "aggregate" },
          ],
        },
      ],
    }),
    "utf8",
  );
  const fetcher = async (url) => {
    const filter = new URL(url).searchParams.get("$filter");
    assert.match(filter, /productName eq 'General Block Blob v2'/);
    assert.match(filter, /skuName eq 'Hot ZRS'/);
    return makePageResponse([
      makeItem({
        serviceName: "Storage",
        productName: "General Block Blob v2",
        skuName: "Hot ZRS",
        meterName: "Hot ZRS Data Stored",
        unitOfMeasure: "1 GB/Month",
        retailPrice: 0.023,
        unitPrice: 0.023,
      }),
    ]);
  };

  await fetchCatalogForRequest({ requestPath: reqPath, cacheDir, fetcher, cwd: dir });
  const result = buildAndPublishEstimate({ requestPath: reqPath, cwd: dir });
  assert.equal(result.estimate.status, "COMPLETE", JSON.stringify(result));
});
}

test("matcher routes Private Link egress_gb to Private Link, supports Log Analytics ingested_gb, and filters DNS/Bandwidth duplicates", async (t) => {
  const { dir, cacheDir, contractsDir, metaDir } = makeTempWorkspace(t);
  const items = [
    ...fulcrumCatalogItems(),
    // Private Link Egress meter
    makeItem({
      serviceName: "Virtual Network",
      armRegionName: "Global",
      productName: "Virtual Network Private Link",
      skuName: "Standard",
      meterId: "m-pe-egress",
      meterName: "Standard Data Processed - Egress",
      unitOfMeasure: "1 GB",
      retailPrice: 0.01,
    }),
    // Duplicate Private DNS zone in Zone 1 (should be filtered out for empty-region Global Private DNS)
    makeItem({
      serviceName: "Azure DNS",
      armRegionName: "Zone 1",
      productName: "Azure DNS",
      skuName: "Private",
      meterId: "m-dns-zone",
      meterName: "Private Zone",
      unitOfMeasure: "1",
      tierMinimumUnits: 0,
      retailPrice: 0.5,
    }),
    // Bandwidth Data Transfer In (must be excluded from egress_gb)
    makeItem({
      serviceName: "Bandwidth",
      productName: "Rtn Preference: MGN",
      skuName: "Standard",
      meterId: "m-bw-in",
      meterName: "Standard Data Transfer In",
      unitOfMeasure: "1 GB",
      tierMinimumUnits: 0,
      retailPrice: 0,
    }),
  ];

  const reqPath = path.join(metaDir, "cost-edge.json");
  fs.writeFileSync(
    reqPath,
    JSON.stringify({
      project_name: "fulcrum",
      region: "swedencentral",
      currency: "USD",
      output_path: "agent-output/fulcrum/contracts/02-cost-estimate-edge.json",
      resource_list: [
        {
          name: "private-endpoints",
          service_name: "Private Link",
          sku: "Standard",
          region: "swedencentral",
          quantity: 5,
          usage: [
            { dimension: "hours", amount: 730, unit: "hours", scope: "per-instance" },
            { dimension: "ingress_gb", amount: 25, unit: "GB", scope: "aggregate" },
            { dimension: "egress_gb", amount: 25, unit: "GB", scope: "aggregate" },
          ],
        },
        {
          name: "private-dns-zones",
          service_name: "Azure DNS",
          sku: "Private",
          region: "swedencentral",
          quantity: 5,
          usage: [
            { dimension: "zones", amount: 1, unit: "zones", scope: "per-instance" },
            { dimension: "queries", amount: 1000000, unit: "queries", scope: "aggregate" },
          ],
        },
        {
          name: "log-analytics",
          service_name: "Log Analytics",
          sku: "Pay-as-you-go",
          region: "swedencentral",
          quantity: 1,
          usage: { dimension: "ingested_gb", amount: 15, unit: "GB", scope: "aggregate" },
        },
      ],
    }),
    "utf8",
  );

  const cat = await fetchCatalogForRequest({ requestPath: reqPath, cacheDir, fetcher: makeMockFetcher(items), cwd: dir });
  assert.equal(cat.ok, true, JSON.stringify(cat));
  assert.equal(cat.unresolved.length, 0, JSON.stringify(cat.unresolved));
  assert.equal(cat.needs_selection.length, 0, JSON.stringify(cat.needs_selection));
  // Private Link egress_gb must NOT plan an unused Bandwidth query (only 3 queries: Private Link, Azure DNS, Log Analytics)
  assert.equal(cat.queries_planned, 3);
  const peEgress = cat.matched.find((m) => m.line_name === "private-endpoints" && m.dimension === "egress_gb");
  assert.equal(peEgress?.meter_id, "m-pe-egress");
  const laMatch = cat.matched.find((m) => m.line_name === "log-analytics" && m.dimension === "ingested_gb");
  assert.equal(laMatch?.meter_id, "m-la");

  const pub = buildAndPublishEstimate({ requestPath: reqPath, cwd: dir });
  assert.equal(pub.estimate.status, "COMPLETE");
  assert.equal(pub.estimate.resources.length, 3);

  // Slug-named "private-endpoints" on service "Virtual Network" with an hourly meter_name stays on Private Link meters
  const slugReqPath = path.join(metaDir, "cost-pe-slug.json");
  fs.writeFileSync(
    slugReqPath,
    JSON.stringify({
      project_name: "fulcrum",
      region: "swedencentral",
      currency: "USD",
      output_path: "agent-output/fulcrum/contracts/02-cost-estimate-pe-slug.json",
      resource_list: [
        {
          name: "private-endpoints",
          service_name: "Virtual Network",
          sku: "Standard",
          region: "Global",
          quantity: 2,
          meter_name: "Standard Private Endpoint",
          usage: [
            { dimension: "hours", amount: 730, unit: "hours", scope: "per-instance" },
            { dimension: "ingress_gb", amount: 1, unit: "GB", scope: "aggregate" },
            { dimension: "egress_gb", amount: 1, unit: "GB", scope: "aggregate" },
          ],
        },
      ],
    }),
    "utf8",
  );
  const slugCat = await fetchCatalogForRequest({ requestPath: slugReqPath, cacheDir, fetcher: makeMockFetcher(items), cwd: dir });
  assert.equal(slugCat.ok, true, JSON.stringify(slugCat));
  assert.equal(slugCat.queries_planned, 1);
  assert.deepEqual(
    slugCat.unresolved.concat(slugCat.needs_selection),
    [],
    JSON.stringify(slugCat),
  );
  assert.equal(slugCat.matched.find((m) => m.dimension === "egress_gb")?.meter_id, "m-pe-egress");
  const slugPub = buildAndPublishEstimate({ requestPath: slugReqPath, cwd: dir });
  assert.equal(slugPub.estimate.status, "COMPLETE");

  // Public IP (Virtual Network / IP Addresses) with egress_gb MUST still plan Bandwidth and match Bandwidth egress
  const pipReqPath = path.join(metaDir, "cost-pip-egress.json");
  fs.writeFileSync(
    pipReqPath,
    JSON.stringify({
      project_name: "fulcrum",
      region: "swedencentral",
      currency: "USD",
      output_path: "agent-output/fulcrum/contracts/02-cost-estimate-pip.json",
      resource_list: [
        {
          name: "public-ips",
          service_name: "Virtual Network",
          product_name: "IP Addresses",
          sku: "Standard",
          region: "swedencentral",
          quantity: 1,
          usage: [
            { dimension: "hours", amount: 730, unit: "hours", scope: "per-instance" },
            { dimension: "egress_gb", amount: 10, unit: "GB", scope: "aggregate" },
          ],
        },
      ],
    }),
    "utf8",
  );
  const pipCat = await fetchCatalogForRequest({ requestPath: pipReqPath, cacheDir, fetcher: makeMockFetcher(items), cwd: dir });
  assert.equal(pipCat.ok, true, JSON.stringify(pipCat));
  assert.equal(pipCat.queries_planned, 2); // IP Addresses + Bandwidth
  assert.equal(pipCat.unresolved.length, 0);
  const pipEgress = pipCat.matched.find((m) => m.line_name === "public-ips" && m.dimension === "egress_gb");
  assert.equal(pipEgress?.meter_id, "m-bw");
  // Prior FAILED 02-cost-estimate*.json in project root is archived into _meta/archive/ on COMPLETE publish,
  // even when _meta/archive/ already contains a file with the same name (unique suffixed destination)
  const projRoot = path.join(dir, "agent-output", "fulcrum");
  const archiveDir = path.join(projRoot, "_meta", "archive");
  fs.mkdirSync(archiveDir, { recursive: true });
  fs.writeFileSync(path.join(archiveDir, "02-cost-estimate-r1.json"), JSON.stringify({ status: "FAILED", prev: 1 }), "utf8");
  const failedResidue = path.join(projRoot, "02-cost-estimate-r1.json");
  fs.writeFileSync(failedResidue, JSON.stringify({ status: "FAILED", prev: 2 }), "utf8");
  const pipPub = buildAndPublishEstimate({ requestPath: pipReqPath, cwd: dir });
  assert.equal(pipPub.estimate.status, "COMPLETE");
  assert.equal(fs.existsSync(failedResidue), false);
  assert.equal(fs.existsSync(path.join(archiveDir, "02-cost-estimate-r1.json")), true);
  assert.equal(fs.existsSync(path.join(archiveDir, "02-cost-estimate-r1-1.json")), true);
});

test("matcher handles semicolon-separated PE/DNS meter_name, list_operations, monitored_resources, and workspace-evidence replay", async (t) => {
  const { dir, cacheDir, metaDir } = makeTempWorkspace(t);
  const items = [
    ...fulcrumCatalogItems(),
    makeItem({
      serviceName: "Storage",
      productName: "Blob Storage",
      skuName: "Hot LRS",
      meterId: "m-blob-list",
      meterName: "LRS List and Create Container Operations",
      unitOfMeasure: "10K",
      retailPrice: 0.05,
    }),
    makeItem({
      serviceName: "Virtual Network",
      armRegionName: "Global",
      productName: "Virtual Network Private Link",
      skuName: "Standard",
      meterId: "m-pe-egress",
      meterName: "Standard Data Processed - Egress",
      unitOfMeasure: "1 GB",
      retailPrice: 0.01,
    }),
    makeItem({
      serviceName: "Azure Monitor",
      productName: "Azure Monitor",
      skuName: "Metric Alerts",
      meterId: "m-mon-alert",
      meterName: "Metric Alert Rules",
      unitOfMeasure: "1/Month",
      retailPrice: 0.1,
    }),
  ];

  const req1Path = path.join(metaDir, "cost-r1.json");
  const req1Payload = {
    project_name: "fulcrum",
    region: "swedencentral",
    currency: "USD",
    output_path: "agent-output/fulcrum/contracts/02-cost-estimate.json",
    resource_list: [
      {
        name: "storage-account",
        service_name: "Storage",
        sku: "Standard_LRS",
        region: "swedencentral",
        quantity: 1,
        usage: [
          { dimension: "capacity_gb", amount: 5, unit: "GB", scope: "aggregate" },
          { dimension: "read_operations", amount: 10000, unit: "operations", scope: "aggregate" },
          { dimension: "write_operations", amount: 5000, unit: "operations", scope: "aggregate" },
          { dimension: "list_operations", amount: 1000, unit: "operations", scope: "aggregate" },
          { dimension: "egress_gb", amount: 0, unit: "GB", zero_usage_confirmed: true, scope: "aggregate" },
        ],
      },
      {
        name: "dev-two-private-endpoints",
        service_name: "Virtual Network",
        sku: "Standard Private Endpoint",
        product_name: "Virtual Network Private Link",
        region: "swedencentral",
        quantity: 2,
        meter_name: "Standard Private Endpoint;Standard Data Processed - Ingress;Standard Data Processed - Egress",
        usage: [
          { dimension: "hours", amount: 730, unit: "hours", scope: "per-instance" },
          { dimension: "ingress_gb", amount: 1, unit: "GB", scope: "aggregate" },
          { dimension: "egress_gb", amount: 1, unit: "GB", scope: "aggregate" },
        ],
      },
      {
        name: "dev-project-private-dns",
        service_name: "Azure DNS",
        sku: "Private DNS",
        region: "swedencentral",
        quantity: 1,
        meter_name: "Private Zone;Private Queries",
        usage: [
          { dimension: "zones", amount: 2, unit: "zones", scope: "aggregate" },
          { dimension: "queries", amount: 100000, unit: "queries", scope: "aggregate" },
        ],
      },
      {
        name: "metric-alerts",
        service_name: "Azure Monitor",
        sku: "Metric Alerts",
        region: "swedencentral",
        quantity: 1,
        usage: [{ dimension: "monitored_resources", amount: 3, unit: "monitored_resources", scope: "aggregate", evaluation_frequency: "5m" }],
      },
    ],
  };
  fs.writeFileSync(req1Path, JSON.stringify(req1Payload), "utf8");

  const counter1 = { calls: 0 };
  const cat1 = await fetchCatalogForRequest({
    requestPath: req1Path,
    cacheDir,
    fetcher: makeMockFetcher(items, counter1),
    cwd: dir,
  });
  assert.equal(cat1.ok, true, JSON.stringify(cat1));
  assert.equal(cat1.unresolved.length, 0, JSON.stringify(cat1.unresolved));
  assert.equal(cat1.needs_selection.length, 0, JSON.stringify(cat1.needs_selection));
  assert.equal(cat1.matched.find((m) => m.dimension === "list_operations")?.meter_id, "m-blob-list");
  assert.equal(cat1.matched.find((m) => m.line_name === "dev-two-private-endpoints" && m.dimension === "hours")?.meter_id, "m-pe-hr");
  assert.equal(cat1.matched.find((m) => m.line_name === "dev-two-private-endpoints" && m.dimension === "ingress_gb")?.meter_id, "m-pe-gb");
  assert.equal(cat1.matched.find((m) => m.line_name === "dev-two-private-endpoints" && m.dimension === "egress_gb")?.meter_id, "m-pe-egress");
  assert.equal(cat1.matched.find((m) => m.line_name === "dev-project-private-dns" && m.dimension === "zones")?.meter_id, "m-dns-zone");
  assert.equal(cat1.matched.find((m) => m.line_name === "dev-project-private-dns" && m.dimension === "queries")?.meter_id, "m-dns-q");
  assert.equal(cat1.matched.find((m) => m.line_name === "metric-alerts" && m.dimension === "monitored_resources")?.meter_id, "m-mon-alert");

  const pub1 = buildAndPublishEstimate({ requestPath: req1Path, cwd: dir });
  assert.equal(pub1.estimate.status, "COMPLETE");
  assert.equal(pub1.estimate.resources.length, 4);

  // Repaired request r2 with different request_sha256 & binding must replay workspace contracts/pricing-evidence/catalog-*.json
  // without accessing external cacheDir or issuing any HTTP calls.
  const emptyExternalCache = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apex-empty-cache-")));
  t.after(() => fs.rmSync(emptyExternalCache, { recursive: true, force: true }));
  const req2Path = path.join(metaDir, "cost-r2.json");
  const req2Payload = {
    ...req1Payload,
    output_path: "agent-output/fulcrum/contracts/02-cost-estimate-r2.json",
    assumptions: ["Repaired request reusing workspace catalog evidence"],
  };
  fs.writeFileSync(req2Path, JSON.stringify(req2Payload), "utf8");

  const cat2 = await fetchCatalogForRequest({
    requestPath: req2Path,
    cacheDir: emptyExternalCache,
    cacheOnly: true,
    fetcher: async () => {
      throw new Error("Unexpected HTTP call during workspace-evidence replay");
    },
    cwd: dir,
  });
  assert.equal(cat2.ok, true, JSON.stringify(cat2));
  assert.equal(cat2.http_calls, 0);
  assert.equal(cat2.cache_hits, cat2.queries_planned);
  assert.equal(cat2.unresolved.length, 0, JSON.stringify(cat2.unresolved));
  assert.equal(cat2.needs_selection.length, 0, JSON.stringify(cat2.needs_selection));

  // cacheOnly=true must fail closed without issuing HTTP calls when a query is missing from workspace/cache
  const wsMiss = makeTempWorkspace(t);
  const missReq = path.join(wsMiss.metaDir, "cost-miss.json");
  fs.writeFileSync(missReq, JSON.stringify(req1Payload), "utf8");
  let missHttpCalls = 0;
  const catMiss = await fetchCatalogForRequest({
    requestPath: missReq,
    cacheDir: wsMiss.cacheDir,
    cacheOnly: true,
    fetcher: async () => {
      missHttpCalls++;
      throw new Error("HTTP must not be called in cacheOnly mode");
    },
    cwd: wsMiss.dir,
  });
  assert.equal(catMiss.ok, false);
  assert.equal(missHttpCalls, 0);
  assert.match(catMiss.fetch_errors[0].error, /cacheOnly=true/i);

  const pub2 = buildAndPublishEstimate({ requestPath: req2Path, cwd: dir });
  assert.equal(pub2.estimate.status, "COMPLETE");
  assert.equal(pub2.estimate.direct_api_calls_used, 4);
  assert.equal(pub2.estimate.monthly_total, pub1.estimate.monthly_total);

  // Two confirmed-zero egress_gb lines sharing a tiered Bandwidth meter (free 0-100 GB band + paid >100 GB band)
  // must NOT trigger aggregate tiered free-band splitting, and Log Analytics ingestion_gb must match cleanly.
  const ws3 = makeTempWorkspace(t);
  const tieredItems = [
    ...items.filter((i) => i.meterId !== "m-bw"),
    makeItem({
      serviceName: "Bandwidth",
      productName: "Bandwidth",
      skuName: "Standard",
      meterId: "m-bw-tiered",
      meterName: "Standard Data Transfer Out",
      unitOfMeasure: "1 GB",
      tierMinimumUnits: 0,
      retailPrice: 0,
    }),
    makeItem({
      serviceName: "Bandwidth",
      productName: "Bandwidth",
      skuName: "Standard",
      meterId: "m-bw-tiered",
      meterName: "Standard Data Transfer Out",
      unitOfMeasure: "1 GB",
      tierMinimumUnits: 100,
      retailPrice: 0.087,
    }),
  ];
  const req3Path = path.join(ws3.metaDir, "cost-r3-zero-bw.json");
  fs.writeFileSync(
    req3Path,
    JSON.stringify({
      project_name: "fulcrum",
      region: "swedencentral",
      currency: "USD",
      output_path: "agent-output/fulcrum/contracts/02-cost-estimate-r3.json",
      resource_list: [
        {
          name: "storage-account",
          service_name: "Storage",
          sku: "Standard_LRS",
          region: "swedencentral",
          quantity: 1,
          usage: [
            { dimension: "capacity_gb", amount: 5, unit: "GB", scope: "aggregate" },
            { dimension: "read_operations", amount: 10000, unit: "operations", scope: "aggregate" },
            { dimension: "write_operations", amount: 5000, unit: "operations", scope: "aggregate" },
            { dimension: "egress_gb", amount: 0, unit: "GB", zero_usage_confirmed: true, scope: "aggregate" },
          ],
        },
        {
          name: "app-bandwidth",
          service_name: "Bandwidth",
          sku: "Data Transfer Out",
          region: "swedencentral",
          quantity: 1,
          usage: { dimension: "egress_gb", amount: 0, unit: "GB", zero_usage_confirmed: true, scope: "aggregate" },
        },
        {
          name: "dev-log-analytics",
          service_name: "Log Analytics",
          sku: "PerGB2018",
          region: "swedencentral",
          quantity: 1,
          usage: { ingestion_gb: 1, scope: "aggregate" },
        },
      ],
    }),
    "utf8",
  );
  const cat3 = await fetchCatalogForRequest({
    requestPath: req3Path,
    cacheDir: ws3.cacheDir,
    bypassCache: true,
    fetcher: makeMockFetcher(tieredItems),
    cwd: ws3.dir,
  });
  assert.equal(cat3.ok, true, JSON.stringify(cat3));
  assert.equal(cat3.unresolved.length, 0, JSON.stringify(cat3.unresolved));
  const pub3 = buildAndPublishEstimate({ requestPath: req3Path, cwd: ws3.dir });
  assert.equal(pub3.estimate.status, "COMPLETE");
  assert.equal(pub3.estimate.resources.length, 3);
});

test("offline pricing replay fixtures run with 0 HTTP calls and fail closed on unexpected network access", async (t) => {
  const fixturesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "pricing-replay");
  const fixtureFiles = fs.readdirSync(fixturesDir).filter((f) => f.endsWith(".json")).sort();
  assert.ok(fixtureFiles.length >= 1, "Expected at least one pricing replay fixture");

  for (const file of fixtureFiles) {
    const fixture = JSON.parse(fs.readFileSync(path.join(fixturesDir, file), "utf8"));
    const { dir, cacheDir } = makeTempWorkspace(t);
    const projName = fixture.request.project_name;
    const metaDir = path.join(dir, "agent-output", projName, "_meta");
    const contractsDir = path.join(dir, "agent-output", projName, "contracts");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(contractsDir, { recursive: true });
    const reqPath = path.join(metaDir, `seed-${file}`);
    fs.writeFileSync(reqPath, JSON.stringify(fixture.request), "utf8");

    // 1. Seed isolated cache from fixture catalog_items (in-memory mock, zero real network)
    const seedCat = await fetchCatalogForRequest({
      requestPath: reqPath,
      cacheDir,
      fetcher: makeMockFetcher(fixture.catalog_items),
      cwd: dir,
    });
    assert.equal(seedCat.ok, true, `${file} seed failed: ${JSON.stringify(seedCat)}`);

    // 2. Replay in a fresh project workspace against the seeded cache with fail-closed 0-HTTP guard
    const replayWs = makeTempWorkspace(t);
    const replayMeta = path.join(replayWs.dir, "agent-output", projName, "_meta");
    const replayContracts = path.join(replayWs.dir, "agent-output", projName, "contracts");
    fs.mkdirSync(replayMeta, { recursive: true });
    fs.mkdirSync(replayContracts, { recursive: true });
    const replayReqPath = path.join(replayMeta, `replay-${file}`);
    fs.writeFileSync(replayReqPath, JSON.stringify(fixture.request), "utf8");

    let unexpectedHttpCalls = 0;
    const replayCat = await fetchCatalogForRequest({
      requestPath: replayReqPath,
      cacheDir,
      cacheOnly: true,
      fetcher: async (url) => {
        unexpectedHttpCalls += 1;
        throw new Error(`Fail-closed offline replay blocked unexpected HTTP request: ${url}`);
      },
      cwd: replayWs.dir,
    });
    assert.equal(unexpectedHttpCalls, 0, `${file} must make 0 HTTP calls`);
    assert.equal(replayCat.ok, true, `${file} replay failed: ${JSON.stringify(replayCat)}`);
    assert.equal(replayCat.http_calls, 0);
    assert.equal(replayCat.unresolved.length, 0, `${file} unresolved: ${JSON.stringify(replayCat.unresolved)}`);
    assert.equal(replayCat.needs_selection.length, 0, `${file} needs_selection: ${JSON.stringify(replayCat.needs_selection)}`);

    const pub = buildAndPublishEstimate({ requestPath: replayReqPath, cwd: replayWs.dir });
    assert.equal(pub.estimate.status, fixture.expected.status);
    assert.equal(pub.estimate.resources.length, fixture.expected.resource_count);
    assert.ok(pub.estimate.monthly_total > 0, `${file} expected positive monthly_total`);
  }
});

test("confirmed-zero egress skips Bandwidth ambiguity, StorageV2 resolves to Blob Storage, and preflight aliases services & rejects unknown keys", async (t) => {
  const { dir, cacheDir, metaDir } = makeTempWorkspace(t);
  const { validateCostRequest } = await import("../scripts/cost-estimate.mjs");

  // 1. Unknown request line keys fail preflight generically (not just pricing_context)
  const badReq = {
    project_name: "fulcrum",
    region: "swedencentral",
    currency: "USD",
    output_path: "agent-output/fulcrum/contracts/02-cost-estimate-bad.json",
    resource_list: [
      {
        name: "web-plan",
        service_name: "App Service Plan",
        sku: "P0v4",
        region: "swedencentral",
        quantity: 1,
        operating_system: "linux",
        billing_hint: "dev workload",
      },
    ],
  };
  const badPreflight = validateCostRequest(badReq, { cwd: dir });
  assert.equal(badPreflight.ok, false);
  assert.ok(
    badPreflight.unresolved_items.some((msg) => /unsupported request key 'billing_hint'/i.test(msg)),
    JSON.stringify(badPreflight.unresolved_items),
  );

  // 2. Service aliases + StorageV2 + confirmed-zero Bandwidth with competing MGN/Internet meters
  const catalogItems = [
    makeItem({
      serviceName: "Azure App Service",
      productName: "Azure App Service Premium v4 Plan - Linux",
      skuName: "P0v4",
      meterId: "m-p0v4",
      meterName: "P0 v4 App",
      unitOfMeasure: "1 Hour",
      retailPrice: 0.082,
    }),
    // Both Blob Storage and General Block Blob v2 present in catalog
    makeItem({
      serviceName: "Storage",
      productName: "Blob Storage",
      skuName: "Hot LRS",
      meterId: "m-blob-gb",
      meterName: "Hot LRS Data Stored",
      unitOfMeasure: "1 GB/Month",
      retailPrice: 0.0184,
    }),
    makeItem({
      serviceName: "Storage",
      productName: "General Block Blob v2",
      skuName: "Hot LRS",
      meterId: "m-gbbv2-gb",
      meterName: "Hot LRS Data Stored",
      unitOfMeasure: "1 GB/Month",
      retailPrice: 0.0184,
    }),
    makeItem({
      serviceName: "Storage",
      productName: "Blob Storage",
      skuName: "Hot LRS",
      meterId: "m-blob-read",
      meterName: "Hot Read Operations",
      unitOfMeasure: "10K",
      retailPrice: 0.0044,
    }),
    makeItem({
      serviceName: "Storage",
      productName: "General Block Blob v2",
      skuName: "Hot LRS",
      meterId: "m-gbbv2-read",
      meterName: "Hot Read Operations",
      unitOfMeasure: "10K",
      retailPrice: 0.0044,
    }),
    makeItem({
      serviceName: "Storage",
      productName: "Blob Storage",
      skuName: "Hot LRS",
      meterId: "m-blob-write",
      meterName: "Hot Write Operations",
      unitOfMeasure: "10K",
      retailPrice: 0.055,
    }),
    makeItem({
      serviceName: "Storage",
      productName: "General Block Blob v2",
      skuName: "Hot LRS",
      meterId: "m-gbbv2-write",
      meterName: "Hot Write Operations",
      unitOfMeasure: "10K",
      retailPrice: 0.055,
    }),
    makeItem({
      serviceName: "Log Analytics",
      productName: "Log Analytics",
      skuName: "PerGB2018",
      meterId: "m-la",
      meterName: "Pay-as-you-go Data Ingestion",
      unitOfMeasure: "1 GB",
      retailPrice: 2.99,
    }),
    makeItem({
      serviceName: "Azure DNS",
      productName: "Azure DNS",
      skuName: "Private",
      armRegionName: "",
      meterId: "m-dns-zone",
      meterName: "Private Zone",
      unitOfMeasure: "1/Month",
      retailPrice: 0.5,
    }),
    makeItem({
      serviceName: "Azure DNS",
      productName: "Azure DNS",
      skuName: "Private",
      armRegionName: "",
      meterId: "m-dns-queries",
      meterName: "Private Queries",
      unitOfMeasure: "1M",
      retailPrice: 0.4,
    }),
    // Competing Bandwidth meters (MGN vs Internet routing) that would trigger needs_selection if queried
    makeItem({
      serviceName: "Bandwidth",
      productName: "Bandwidth",
      skuName: "Standard",
      meterId: "m-bw-mgn",
      meterName: "Standard Data Transfer Out - MGN",
      unitOfMeasure: "1 GB",
      retailPrice: 0.087,
    }),
    makeItem({
      serviceName: "Bandwidth",
      productName: "Bandwidth",
      skuName: "Standard",
      meterId: "m-bw-inet",
      meterName: "Standard Data Transfer Out - Internet",
      unitOfMeasure: "1 GB",
      retailPrice: 0.08,
    }),
  ];

  const reqPath = path.join(metaDir, "cost-friction-fixes.json");
  fs.writeFileSync(
    reqPath,
    JSON.stringify({
      project_name: "fulcrum",
      region: "swedencentral",
      currency: "USD",
      output_path: "agent-output/fulcrum/contracts/02-cost-estimate-fixes.json",
      resource_list: [
        {
          name: "app-plan",
          service_name: "App Service Plan",
          sku: "P0v4",
          region: "swedencentral",
          quantity: 1,
          operating_system: "linux",
        },
        {
          name: "storage-v2",
          service_name: "Storage Account",
          product_name: "StorageV2",
          sku: "Standard_LRS",
          region: "swedencentral",
          quantity: 1,
          usage: [
            { dimension: "capacity_gb", amount: 5, unit: "GB", scope: "aggregate" },
            { dimension: "read_operations", amount: 10000, unit: "operations", scope: "aggregate" },
            { dimension: "write_operations", amount: 5000, unit: "operations", scope: "aggregate" },
            { dimension: "egress_gb", amount: 0, unit: "GB", zero_usage_confirmed: true, scope: "aggregate" },
          ],
        },
        {
          name: "storage-default",
          service_name: "Storage",
          sku: "Standard_LRS",
          region: "swedencentral",
          quantity: 1,
          usage: [
            { dimension: "capacity_gb", amount: 5, unit: "GB", scope: "aggregate" },
            { dimension: "read_operations", amount: 10000, unit: "operations", scope: "aggregate" },
            { dimension: "write_operations", amount: 5000, unit: "operations", scope: "aggregate" },
            { dimension: "egress_gb", amount: 0, unit: "GB", zero_usage_confirmed: true, scope: "aggregate" },
          ],
        },
        {
          name: "zero-bandwidth",
          service_name: "Bandwidth",
          sku: "Data Transfer Out",
          region: "swedencentral",
          quantity: 1,
          usage: { dimension: "egress_gb", amount: 0, unit: "GB", zero_usage_confirmed: true, scope: "aggregate" },
        },
        {
          name: "law",
          service_name: "Log Analytics Workspace",
          sku: "PerGB2018",
          region: "swedencentral",
          quantity: 1,
          usage: { dimension: "ingested_gb", amount: 1, unit: "GB", scope: "aggregate" },
        },
        {
          name: "priv-dns",
          service_name: "Private DNS Zone",
          sku: "Private",
          region: "swedencentral",
          quantity: 1,
          usage: [
            { dimension: "zones", amount: 2, unit: "zones", scope: "aggregate" },
            { dimension: "queries", amount: 100000, unit: "queries", scope: "aggregate" },
          ],
        },
      ],
    }),
    "utf8",
  );

  const queriedUrls = [];
  const baseFetcher = makeMockFetcher(catalogItems);
  const trackingFetcher = async (url) => {
    queriedUrls.push(String(url));
    return baseFetcher(url);
  };

  const cat = await fetchCatalogForRequest({
    requestPath: reqPath,
    cacheDir,
    bypassCache: true,
    fetcher: trackingFetcher,
    cwd: dir,
  });
  assert.equal(cat.ok, true, JSON.stringify(cat));
  assert.equal(cat.unresolved.length, 0, JSON.stringify(cat.unresolved));
  assert.equal(cat.needs_selection.length, 0, JSON.stringify(cat.needs_selection));
  assert.equal(
    queriedUrls.some((u) => /Bandwidth/i.test(u)),
    false,
    `Confirmed-zero egress must not query Bandwidth API: ${JSON.stringify(queriedUrls)}`,
  );
  const zeroBwMatch = cat.matched.find((m) => m.line_name === "zero-bandwidth");
  assert.equal(zeroBwMatch?.confirmed_zero, true);

  const pub = buildAndPublishEstimate({ requestPath: reqPath, cwd: dir });
  assert.equal(pub.estimate.status, "COMPLETE");
  assert.equal(pub.estimate.resources.length, 6);
  const zeroBwRes = pub.estimate.resources.find((r) => r.name === "zero-bandwidth");
  assert.equal(zeroBwRes.monthly_cost, 0);

  // 3. Standalone zero-only Bandwidth request publishes COMPLETE with 0 HTTP calls and $0 total
  const wsZeroOnly = makeTempWorkspace(t);
  const zeroOnlyReq = path.join(wsZeroOnly.metaDir, "cost-zero-only.json");
  fs.writeFileSync(
    zeroOnlyReq,
    JSON.stringify({
      project_name: "fulcrum",
      region: "swedencentral",
      currency: "USD",
      output_path: "agent-output/fulcrum/contracts/02-cost-estimate-zero-only.json",
      resource_list: [
        {
          name: "zero-bandwidth",
          service_name: "Bandwidth",
          sku: "Data Transfer Out",
          region: "swedencentral",
          quantity: 1,
          usage: { dimension: "egress_gb", amount: 0, unit: "GB", zero_usage_confirmed: true, scope: "aggregate" },
        },
      ],
    }),
    "utf8",
  );
  const zeroCat = await fetchCatalogForRequest({
    requestPath: zeroOnlyReq,
    cacheDir: wsZeroOnly.cacheDir,
    bypassCache: true,
    fetcher: async (url) => {
      throw new Error(`Zero-only request must not call HTTP: ${url}`);
    },
    cwd: wsZeroOnly.dir,
  });
  assert.equal(zeroCat.ok, true, JSON.stringify(zeroCat));
  assert.equal(zeroCat.queries_planned, 0);
  assert.equal(zeroCat.http_calls, 0);
  assert.equal(zeroCat.matched[0]?.confirmed_zero, true);
  const zeroPub = buildAndPublishEstimate({ requestPath: zeroOnlyReq, cwd: wsZeroOnly.dir });
  assert.equal(zeroPub.estimate.status, "COMPLETE");
  assert.equal(zeroPub.estimate.monthly_total, 0);
  assert.equal(zeroPub.estimate.resources.length, 1);

  // 4. Reservation commitment with confirmed-zero hours must NOT skip catalog lookup or publish as $0
  const { planCatalogQueries } = await import("../scripts/_lib/deterministic-pricer.mjs");
  const { validateEstimate } = await import("../scripts/cost-estimate.mjs");
  const reservedQueries = planCatalogQueries(
    [
      {
        name: "reserved-vm",
        service_name: "Virtual Machines",
        sku: "Standard_D2s_v5",
        region: "swedencentral",
        quantity: 1,
        commitment: { type: "reservation", term: "1-year" },
        usage: { dimension: "hours", amount: 0, unit: "hours", zero_usage_confirmed: true, scope: "per-instance" },
      },
    ],
    "USD",
  );
  assert.equal(reservedQueries.length, 1, "Reservation line must not skip catalog query on confirmed-zero hours");
  assert.equal(reservedQueries[0].priceType, "Reservation");

  const fakeReservedEstimate = structuredClone(zeroPub.estimate);
  fakeReservedEstimate.request_snapshot.lines[0].commitment = { type: "reservation", term: "1-year" };
  const { digestObject } = await import("../scripts/_lib/pricing-evidence.mjs");
  fakeReservedEstimate.request_sha256 = digestObject(fakeReservedEstimate.request_snapshot);
  fakeReservedEstimate.resources[0].calculation_basis.request_line_sha256 = digestObject(
    fakeReservedEstimate.request_snapshot.lines[0],
  );
  const resValidation = validateEstimate(fakeReservedEstimate, { cwd: wsZeroOnly.dir });
  assert.equal(resValidation.ok, false);
  assert.ok(
    resValidation.errors.some((e) => /confirmed_zero component is not allowed for reservation commitments/i.test(e)),
    JSON.stringify(resValidation.errors),
  );
});

test("validateEstimate allows Step 3.5/4/7 non-billing manifest revisions while still rejecting billing-input drift", async (t) => {
  const { dir, cacheDir, contractsDir, metaDir } = makeTempWorkspace(t);
  const { validateEstimate } = await import("../scripts/cost-estimate.mjs");

  const manifestRel = "agent-output/fulcrum/contracts/sku-manifest.json";
  const manifestAbs = path.join(dir, manifestRel);
  const baseManifest = {
    schema_version: "sku-manifest-v1",
    project: "fulcrum",
    default_region: "swedencentral",
    created_at: "2026-12-16T19:00:00Z",
    updated_at: "2026-12-16T19:00:00Z",
    current_revision: 2,
    environments: ["dev"],
    revisions: [
      { rev: 1, created_at: "2026-12-16T19:00:00Z", agent: "Requirements", step: "1", summary: "Initial pins" },
      { rev: 2, created_at: "2026-12-16T19:10:00Z", agent: "Architect", step: "2", summary: "Reviewed SKUs" },
    ],
    services: [
      {
        id: "app-plan",
        service: "App Service Plan",
        size: "P0v3",
        source: "user-pin",
        source_step: "1",
        last_modified_rev: 2,
        iac_logical_names: { bicep: "appPlan", terraform: "azurerm_service_plan.app" },
        capacity: { mode: "fixed", default: 1 },
        zonal: false,
        regions: ["swedencentral"],
        sla_target: "99.95%",
        commitment: { type: "on-demand" },
      },
    ],
  };
  fs.writeFileSync(manifestAbs, `${JSON.stringify(baseManifest, null, 2)}\n`, "utf8");

  const reqPath = path.join(metaDir, "manifest-cost-req.json");
  const outRel = "agent-output/fulcrum/contracts/02-cost-estimate.json";
  fs.writeFileSync(
    reqPath,
    JSON.stringify({
      project_name: "fulcrum",
      region: "swedencentral",
      currency: "USD",
      manifest_path: manifestRel,
      manifest_usage: {
        "app-plan": [{ dimension: "hours", amount: 730, unit: "hours", scope: "per-instance" }],
      },
      output_path: outRel,
    }),
    "utf8",
  );

  const cat = await fetchCatalogForRequest({
    requestPath: reqPath,
    cacheDir,
    fetcher: makeMockFetcher(fulcrumCatalogItems()),
    cwd: dir,
  });
  assert.equal(cat.ok, true, JSON.stringify(cat));
  const selections = cat.needs_selection.map((ns) => ({
    request_line_sha256: ns.request_line_sha256,
    dimension: ns.dimension,
    meter_id: "m-asp-linux",
  }));
  const pub = buildAndPublishEstimate({ requestPath: reqPath, selections, cwd: dir });
  assert.equal(pub.estimate.status, "COMPLETE");

  // 1. Append Step 3.5 / Step 4 revision, allowlist snapshot, iac_logical_names, and notes -> MUST PASS
  const step4Manifest = structuredClone(JSON.parse(fs.readFileSync(manifestAbs, "utf8")));
  step4Manifest.updated_at = "2026-12-16T20:00:00Z";
  step4Manifest.current_revision = 3;
  step4Manifest.revisions.push({
    rev: 3,
    created_at: "2026-12-16T20:00:00Z",
    agent: "IaC Planner",
    step: "4",
    summary: "Locked Terraform module addresses",
  });
  step4Manifest.sku_allowlist_snapshot = {
    discovered_at: "2026-12-16T19:45:00Z",
    source: "04-governance-constraints.json",
    allowed_skus: {},
  };
  step4Manifest.services[0].iac_logical_names.terraform = "azurerm_service_plan.main";
  step4Manifest.services[0].last_modified_rev = 3;
  step4Manifest.services[0].notes = "Step 4 logical name bound";
  fs.writeFileSync(manifestAbs, `${JSON.stringify(step4Manifest, null, 2)}\n`, "utf8");

  const estDoc = JSON.parse(fs.readFileSync(path.join(contractsDir, "02-cost-estimate.json"), "utf8"));
  const okVal = validateEstimate(estDoc, { cwd: dir, requestPath: reqPath });
  assert.equal(okVal.ok, true, `Expected Step 4 manifest revision append to pass: ${JSON.stringify(okVal.errors)}`);

  // 2. Mutating an actual billing input (size P0v3 -> P1v3) -> MUST FAIL CLOSED
  const driftedManifest = structuredClone(step4Manifest);
  driftedManifest.services[0].size = "P1v3";
  fs.writeFileSync(manifestAbs, `${JSON.stringify(driftedManifest, null, 2)}\n`, "utf8");
  const badVal = validateEstimate(estDoc, { cwd: dir, requestPath: reqPath });
  assert.equal(badVal.ok, false);
  assert.ok(
    badVal.errors.some((e) => /Original manifest billing inputs changed after preflight/i.test(e)),
    JSON.stringify(badVal.errors),
  );
});

test("Stage 2 regressions: timeout retries without Query-already-issued, Log Analytics retention_days<=31, PE aggregate hours guard, subscription:null, and Medium confidence", async (t) => {
  const { dir, cacheDir, metaDir } = makeTempWorkspace(t);
  const { validateCostRequest } = await import("../scripts/cost-estimate.mjs");

  // 1. Mixed single-object { hours: 730, ingress_gb: 1, scope: 'aggregate' } with quantity=2 fails preflight cleanly
  const badPe = validateCostRequest(
    {
      project_name: "fulcrum",
      region: "swedencentral",
      currency: "USD",
      output_path: "agent-output/fulcrum/contracts/02-cost-pe-bad.json",
      resource_list: [
        {
          name: "dev-two-private-endpoints",
          service_name: "Private Endpoint",
          sku: "Standard",
          region: "swedencentral",
          billing_region: "Global",
          quantity: 2,
          usage: { hours: 730, ingress_gb: 1, egress_gb: 1, scope: "aggregate" },
        },
      ],
    },
    { cwd: dir },
  );
  assert.equal(badPe.ok, false);
  assert.ok(badPe.unresolved_items.some((m) => /1 instance-month instead of 1460 aggregate hours/i.test(m)));

  // 2. Log Analytics retention_days > 31 fails preflight with actionable guidance
  const badLa = validateCostRequest(
    {
      project_name: "fulcrum",
      region: "swedencentral",
      currency: "USD",
      output_path: "agent-output/fulcrum/contracts/02-cost-la-bad.json",
      resource_list: [
        {
          name: "la",
          service_name: "Log Analytics",
          sku: "PerGB2018",
          region: "swedencentral",
          quantity: 1,
          usage: { ingested_gb: 1, retention_days: 90, scope: "aggregate" },
        },
      ],
    },
    { cwd: dir },
  );
  assert.equal(badLa.ok, false);
  assert.ok(badLa.unresolved_items.some((m) => /beyond 31 included days/i.test(m)));

  // 3. Transient timeout on fetch_catalog retries cleanly (both in-call and across second fetch_catalog invocation)
  // without 'Query already issued', handles Log Analytics retention_days: 30, preserves subscription: null, and emits Medium confidence
  const reqPath = path.join(metaDir, "stage2-reg.json");
  fs.writeFileSync(
    reqPath,
    JSON.stringify({
      project_name: "fulcrum",
      region: "swedencentral",
      currency: "USD",
      output_path: "agent-output/fulcrum/contracts/02-cost-stage2.json",
      resource_list: [
        {
          name: "la",
          service_name: "Log Analytics",
          sku: "PerGB2018",
          region: "swedencentral",
          quantity: 1,
          usage: { ingested_gb: 1, retention_days: 30, scope: "aggregate" },
        },
        {
          name: "pe",
          service_name: "Private Link",
          sku: "Standard",
          region: "swedencentral",
          billing_region: "Global",
          quantity: 2,
          subscription: "sub-hub",
          usage: [
            { dimension: "hours", amount: 730, unit: "hours", scope: "per-instance" },
            { dimension: "ingress_gb", amount: 1, unit: "GB", scope: "aggregate" },
            { dimension: "egress_gb", amount: 1, unit: "GB", scope: "aggregate" },
          ],
        },
      ],
    }),
    "utf8",
  );

  // First call: exhaust all 5 attempts with non-retryable fetch failure so ledger has error state on cat-...-p0,
  // then second call succeeds without throwing 'Query already issued'!
  let mode = "hard_fail_once";
  let callCount = 0;
  const mockItems = [
    ...fulcrumCatalogItems(),
    makeItem({
      serviceName: "Virtual Network",
      armRegionName: "Global",
      productName: "Virtual Network Private Link",
      skuName: "Standard",
      meterId: "m-pe-egress",
      meterName: "Standard Data Processed - Egress",
      unitOfMeasure: "1 GB",
      retailPrice: 0.01,
    }),
  ];
  const customFetcher = async (url) => {
    callCount += 1;
    if (mode === "hard_fail_once") {
      throw new Error("Upstream gateway reset");
    }
    if (mode === "transient_timeout_once" && callCount === 1) {
      const err = new Error("The operation was aborted due to timeout");
      err.name = "TimeoutError";
      throw err;
    }
    return makeMockFetcher(mockItems)(url);
  };

  const firstCat = await fetchCatalogForRequest({ requestPath: reqPath, cacheDir, bypassCache: true, fetcher: customFetcher, cwd: dir });
  assert.equal(firstCat.ok, false);

  mode = "transient_timeout_once";
  callCount = 0;
  const secondCat = await fetchCatalogForRequest({ requestPath: reqPath, cacheDir, bypassCache: true, fetcher: customFetcher, cwd: dir });
  assert.equal(secondCat.ok, true, JSON.stringify(secondCat));
  assert.equal(secondCat.unresolved.length, 0);

  const pub = buildAndPublishEstimate({ requestPath: reqPath, cwd: dir });
  assert.equal(pub.estimate.status, "COMPLETE");
  assert.equal(pub.estimate.confidence, "Medium");
  const laOut = pub.estimate.resources.find((r) => r.name === "la");
  const peOut = pub.estimate.resources.find((r) => r.name === "pe");
  assert.equal(laOut.subscription, null);
  assert.equal(peOut.subscription, "sub-hub");
});

test("request usage with output field names gets the request-shape hint", (t) => {
  const { dir, contractsDir } = makeTempWorkspace(t);
  const result = validateCostRequest(
    {
      project_name: "fulcrum",
      region: "swedencentral",
      output_path: path.join(contractsDir, "estimate.json"),
      resource_list: [
        {
          name: "plan",
          service_name: "Azure App Service",
          sku: "P0v4",
          region: "swedencentral",
          quantity: 1,
          usage: { usage_amount: 730, usage_dimension: "hours", usage_scope: "per-instance" },
        },
      ],
    },
    { cwd: dir },
  );
  assert.equal(result.ok, false);
  assert.match(result.unresolved_items.join("\n"), /usage\.scope, e\.g\. \{"dimension":"hours"/);
});


