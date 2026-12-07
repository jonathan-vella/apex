import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  bindCostRequest,
  captureMcpResponse,
  captureMcpResponsesBatch,
  executePricingQueryBatch,
  executePricingQueryLifecycle,
  pricingRequestSnapshot,
  publishEstimate,
  validateCostRequest,
} from "../scripts/cost-estimate.mjs";
import { validateFailure, normalizeCapturedAttemptQuery } from "../scripts/fetch-retail-price-evidence.mjs";
import { digestObject } from "../scripts/_lib/pricing-evidence.mjs";

function makeTempWorkspace(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apex-pricing-batch-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const contractsDir = path.join(dir, "agent-output", "demo", "contracts");
  const metaDir = path.join(dir, "agent-output", "demo", "_meta");
  fs.mkdirSync(contractsDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });
  return { dir, contractsDir, metaDir };
}

function writeRequest(metaDir, contractsDir, overrides = {}) {
  const reqPath = path.join(metaDir, "02-cost-estimate-request.json");
  const outPath = path.join(contractsDir, "02-cost-estimate.json");
  const payload = {
    project_name: "demo",
    region: "swedencentral",
    currency: "USD",
    output_path: "agent-output/demo/contracts/02-cost-estimate.json",
    resource_list: [
      { name: "asp-p0", service_name: "Azure App Service", sku: "P0v4", region: "swedencentral", quantity: 1 },
      { name: "asp-p1", service_name: "Azure App Service", sku: "P1v4", region: "swedencentral", quantity: 1 },
    ],
    ...overrides,
  };
  fs.writeFileSync(reqPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return { reqPath, outPath };
}

function priceEnvelope({ serviceName, armRegionName, armSkuName, skuName, meterName, retailPrice }) {
  return JSON.stringify({
    status: 200,
    results: {
      prices: [
        {
          meterId: `meter-${armSkuName}`,
          meterName,
          serviceName,
          productName: "Azure App Service Premium v4 Plan - Linux",
          skuName,
          armSkuName,
          armRegionName,
          currencyCode: "USD",
          type: "Consumption",
          unitOfMeasure: "1 Hour",
          tierMinimumUnits: 0,
          effectiveStartDate: "2025-01-01T00:00:00Z",
          retailPrice,
        },
      ],
    },
  });
}

function writeEventsJsonl(eventsDir, records) {
  fs.mkdirSync(eventsDir, { recursive: true });
  const file = path.join(eventsDir, "events.jsonl");
  fs.writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
  return file;
}

test("prepare_queries and capture_responses bind out-of-order parallel queries with same service and region accurately", (t) => {
  const { dir, contractsDir, metaDir } = makeTempWorkspace(t);
  const { reqPath, outPath } = writeRequest(metaDir, contractsDir);

  const qP0 = {
    serviceName: "Azure App Service",
    armRegionName: "swedencentral",
    armSkuName: "P0v4",
    currencyCode: "USD",
    priceType: "Consumption",
  };
  const qP1 = {
    serviceName: "Azure App Service",
    armRegionName: "swedencentral",
    armSkuName: "P1v4",
    currencyCode: "USD",
    priceType: "Consumption",
  };

  const prepared = executePricingQueryBatch({
    requestPath: reqPath,
    outputPath: outPath,
    items: [
      { callId: "asp-p0-r1", query: qP0 },
      { callId: "asp-p1-r1", query: qP1 },
    ],
    cwd: dir,
  });

  assert.equal(prepared.prepared.length, 2);
  assert.equal(prepared.remaining_requests, 18);
  assert.equal(prepared.prepared[0].attempt.state, "issued");
  assert.equal(prepared.prepared[1].attempt.state, "issued");
  assert.ok(fs.existsSync(path.join(dir, prepared.prepared[0].query_path)));
  assert.ok(fs.existsSync(path.join(dir, prepared.prepared[1].query_path)));

  // Out-of-order completions in events.jsonl: P1 completes before P0
  const eventsDir = path.join(dir, "session-events");
  const now = new Date().toISOString();
  writeEventsJsonl(eventsDir, [
    {
      type: "tool.execution_start",
      timestamp: now,
      data: {
        toolCallId: "native-p0",
        toolName: "apex-azure-mcp-pricing",
        arguments: {
          command: "pricing_get",
          parameters: {
            filter: "serviceName eq 'Azure App Service' and armRegionName eq 'swedencentral' and armSkuName eq 'P0v4'",
            currency: "USD",
            "price-type": "Consumption",
          },
        },
      },
    },
    {
      type: "tool.execution_start",
      timestamp: now,
      data: {
        toolCallId: "native-p1",
        toolName: "apex-azure-mcp-pricing",
        arguments: {
          command: "pricing_get",
          parameters: {
            filter: "serviceName eq 'Azure App Service' and armRegionName eq 'swedencentral' and armSkuName eq 'P1v4'",
            currency: "USD",
            "price-type": "Consumption",
          },
        },
      },
    },
    {
      type: "tool.execution_complete",
      timestamp: now,
      data: {
        toolCallId: "native-p1",
        result: {
          content: priceEnvelope({
            serviceName: "Azure App Service",
            armRegionName: "swedencentral",
            armSkuName: "P1v4",
            skuName: "P1v4",
            meterName: "P1 v4 App",
            retailPrice: 0.25,
          }),
        },
      },
    },
    {
      type: "tool.execution_complete",
      timestamp: now,
      data: {
        toolCallId: "native-p0",
        result: {
          content: priceEnvelope({
            serviceName: "Azure App Service",
            armRegionName: "swedencentral",
            armSkuName: "P0v4",
            skuName: "P0v4",
            meterName: "P0 v4 App",
            retailPrice: 0.125,
          }),
        },
      },
    },
  ]);

  // Swapped nativeCallId must fail strict argument/response verification
  const swapped = captureMcpResponsesBatch({
    output: outPath,
    events_dir: eventsDir,
    items: [
      { call_id: "asp-p0-r1", native_call_id: "native-p1", query: qP0 },
    ],
    cwd: dir,
  });
  assert.equal(swapped.ok, false);
  assert.equal(swapped.failed.length, 1);
  assert.match(swapped.failed[0].error, /do not match canonical query/i);

  // Missing native_call_id must be rejected up front
  assert.throws(
    () =>
      captureMcpResponsesBatch({
        output: outPath,
        events_dir: eventsDir,
        items: [{ call_id: "asp-p0-r1", native_call_id: "", query: qP0 }],
        cwd: dir,
      }),
    /exact native_call_id/i,
  );

  // Correct parallel capture binds exact responses even out-of-order
  const captured = captureMcpResponsesBatch({
    output: outPath,
    events_dir: eventsDir,
    items: [
      { call_id: "asp-p0-r1", native_call_id: "native-p0", query: qP0 },
      { call_id: "asp-p1-r1", native_call_id: "native-p1", query: qP1 },
    ],
    cwd: dir,
  });
  assert.equal(captured.ok, true, JSON.stringify(captured));
  assert.equal(captured.captured.length, 2);
  assert.equal(captured.captured[0].evidence.normalized_rows[0].armSkuName, "P0v4");
  assert.equal(captured.captured[1].evidence.normalized_rows[0].armSkuName, "P1v4");
});

test("prepare_queries enforces budget atomically, supports idempotent retry, single-item interop, and retryOf", (t) => {
  const { dir, contractsDir, metaDir } = makeTempWorkspace(t);
  const { reqPath, outPath } = writeRequest(metaDir, contractsDir, {
    recovery: { remaining_requests: 2 },
  });

  const qP0 = {
    serviceName: "Azure App Service",
    armRegionName: "swedencentral",
    armSkuName: "P0v4",
    currencyCode: "USD",
    priceType: "Consumption",
  };
  const qP1 = {
    serviceName: "Azure App Service",
    armRegionName: "swedencentral",
    armSkuName: "P1v4",
    currencyCode: "USD",
    priceType: "Consumption",
  };
  const qAll = {
    serviceName: "Azure App Service",
    armRegionName: "swedencentral",
    currencyCode: "USD",
    priceType: "Consumption",
  };

  // Batch exceeding remaining budget (3 > 2) fails before writing any query files or mutating ledger
  assert.throws(
    () =>
      executePricingQueryBatch({
        requestPath: reqPath,
        outputPath: outPath,
        items: [
          { callId: "c1", query: qP0 },
          { callId: "c2", query: qP1 },
          { callId: "c3", query: qAll },
        ],
        cwd: dir,
      }),
    /budget exhausted/i,
  );
  const evidenceDir = path.join(contractsDir, "pricing-evidence");
  assert.equal(fs.existsSync(path.join(evidenceDir, "c1-query.json")), false);

  // Interop: reserve a single item via legacy lifecycle, then promote + add sibling in one batch
  const singleQueryPath = path.join(evidenceDir, "c1-query.json");
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(singleQueryPath, `${JSON.stringify(qP0, null, 2)}\n`, "utf8");
  const singleRes = executePricingQueryLifecycle({
    mode: "reserve-query",
    requestPath: reqPath,
    queryPath: singleQueryPath,
    outputPath: outPath,
    callId: "c1",
    cwd: dir,
  });
  assert.equal(singleRes.state, "planned");

  const batch1 = executePricingQueryBatch({
    requestPath: reqPath,
    outputPath: outPath,
    items: [
      { callId: "c1", query: qP0 },
      { callId: "c2", query: qP1 },
    ],
    cwd: dir,
  });
  assert.equal(batch1.prepared[0].attempt.state, "issued");
  assert.equal(batch1.prepared[1].attempt.state, "issued");
  assert.deepEqual(batch1.dispatchable_call_ids, ["c1", "c2"]);
  assert.deepEqual(batch1.already_issued_call_ids, []);
  assert.equal(batch1.remaining_requests, 0);

  // Idempotent retry of the exact same batch marks entries dispatch:false so worker does not redispatch
  const batch2 = executePricingQueryBatch({
    requestPath: reqPath,
    outputPath: outPath,
    items: [
      { callId: "c1", query: qP0 },
      { callId: "c2", query: qP1 },
    ],
    cwd: dir,
  });
  assert.equal(batch2.prepared[0].attempt.issued_at, batch1.prepared[0].attempt.issued_at);
  assert.deepEqual(batch2.dispatchable_call_ids, []);
  assert.deepEqual(batch2.already_issued_call_ids, ["c1", "c2"]);
  assert.equal(batch2.remaining_requests, 0);

  // retryOf after a transient 503 error on a fresh workspace with budget headroom
  const { dir: dir2, contractsDir: c2, metaDir: m2 } = makeTempWorkspace(t);
  const { reqPath: req2, outPath: out2 } = writeRequest(m2, c2);
  executePricingQueryBatch({
    requestPath: req2,
    outputPath: out2,
    items: [{ callId: "try1", query: qP0 }],
    cwd: dir2,
  });
  const errEv = captureMcpResponse({
    output: out2,
    query: qP0,
    call_id: "try1",
    native_call_id: "nat-503",
    response_bytes: Buffer.from(JSON.stringify({ status: 503, error: "ServiceUnavailable" }), "utf8"),
    cwd: dir2,
  });
  assert.equal(errEv.status, "FAILED");

  const retryBatch = executePricingQueryBatch({
    requestPath: req2,
    outputPath: out2,
    items: [{ callId: "try2", query: qP0, retryOf: "try1" }],
    cwd: dir2,
  });
  assert.equal(retryBatch.prepared[0].attempt.retry_of, "try1");
  assert.equal(retryBatch.prepared[0].attempt.state, "issued");
  assert.deepEqual(retryBatch.dispatchable_call_ids, ["try2"]);
});

test("prepare_queries rejects colliding query paths and capture_responses enforces strict tool/arg/hash verification", (t) => {
  const { dir, contractsDir, metaDir } = makeTempWorkspace(t);
  const { reqPath, outPath } = writeRequest(metaDir, contractsDir);

  const qP0 = {
    serviceName: "Azure App Service",
    armRegionName: "swedencentral",
    armSkuName: "P0v4",
    currencyCode: "USD",
    priceType: "Consumption",
  };
  const qP1 = {
    serviceName: "Azure App Service",
    armRegionName: "swedencentral",
    armSkuName: "P1v4",
    currencyCode: "USD",
    priceType: "Consumption",
  };

  // Colliding sanitized filenames (a/b vs a:b -> a_b-query.json)
  assert.throws(
    () =>
      executePricingQueryBatch({
        requestPath: reqPath,
        outputPath: outPath,
        items: [
          { callId: "a/b", query: qP0 },
          { callId: "a:b", query: qP1 },
        ],
        cwd: dir,
      }),
    /Duplicate resolved query_path/i,
  );

  // Prepare validly and test strict event + response_path verification + split dedicated/filter params
  executePricingQueryBatch({
    requestPath: reqPath,
    outputPath: outPath,
    items: [
      { callId: "p0-split", query: qP0 },
      { callId: "p1-bad", query: qP1 },
    ],
    cwd: dir,
  });

  const eventsDir = path.join(dir, "session-events");
  const now = new Date().toISOString();
  const p0Content = priceEnvelope({
    serviceName: "Azure App Service",
    armRegionName: "swedencentral",
    armSkuName: "P0v4",
    skuName: "P0v4",
    meterName: "P0 v4 App",
    retailPrice: 0.125,
  });
  writeEventsJsonl(eventsDir, [
    // Split dedicated service/region/currency/price-type + meter-only filter (valid)
    {
      type: "tool.execution_start",
      timestamp: now,
      data: {
        toolCallId: "nat-split-ok",
        toolName: "apex-azure-mcp-pricing",
        arguments: {
          command: "pricing_get",
          parameters: {
            service: "Azure App Service",
            region: "swedencentral",
            currency: "USD",
            "price-type": "Consumption",
            filter: "armSkuName eq 'P0v4'",
          },
        },
      },
    },
    {
      type: "tool.execution_complete",
      timestamp: now,
      data: { toolCallId: "nat-split-ok", result: { content: p0Content } },
    },
    // Non-pricing tool call (must be rejected even with exact nativeCallId)
    {
      type: "tool.execution_start",
      timestamp: now,
      data: { toolCallId: "nat-wrong-tool", toolName: "view", arguments: {} },
    },
    {
      type: "tool.execution_complete",
      timestamp: now,
      data: { toolCallId: "nat-wrong-tool", result: { content: JSON.stringify({ status: 200, results: { prices: [] } }) } },
    },
    // Pricing tool with missing args & empty response (must be rejected in strict mode)
    {
      type: "tool.execution_start",
      timestamp: now,
      data: { toolCallId: "nat-no-args", toolName: "apex-azure-mcp-pricing", arguments: {} },
    },
    {
      type: "tool.execution_complete",
      timestamp: now,
      data: { toolCallId: "nat-no-args", result: { content: JSON.stringify({ status: 200, results: { prices: [] } }) } },
    },
  ]);

  // Reject non-pricing tool and missing-args empty response
  const bad1 = captureMcpResponsesBatch({
    output: outPath,
    events_dir: eventsDir,
    items: [{ call_id: "p1-bad", native_call_id: "nat-wrong-tool", query: qP1 }],
    cwd: dir,
  });
  assert.equal(bad1.ok, false);
  assert.match(bad1.failed[0].error, /missing pricing tool metadata/i);

  const bad2 = captureMcpResponsesBatch({
    output: outPath,
    events_dir: eventsDir,
    items: [{ call_id: "p1-bad", native_call_id: "nat-no-args", query: qP1 }],
    cwd: dir,
  });
  assert.equal(bad2.ok, false);
  assert.match(bad2.failed[0].error, /do not match canonical query/i);

  // Tampered response_path must be rejected against event hash when events_dir is present
  const respFile = path.join(contractsDir, "pricing-evidence", "tampered.json");
  fs.writeFileSync(respFile, p0Content.replace("0.125", "0.001"), "utf8");
  const badHash = captureMcpResponsesBatch({
    output: outPath,
    events_dir: eventsDir,
    items: [{ call_id: "p0-split", native_call_id: "nat-split-ok", query: qP0, response_path: respFile }],
    cwd: dir,
  });
  assert.equal(badHash.ok, false);
  assert.match(badHash.failed[0].error, /hash.*does not match native call/i);

  // Split dedicated + filter params succeed cleanly
  const okSplit = captureMcpResponsesBatch({
    output: outPath,
    events_dir: eventsDir,
    items: [{ call_id: "p0-split", native_call_id: "nat-split-ok", query: qP0 }],
    cwd: dir,
  });
  assert.equal(okSplit.ok, true, JSON.stringify(okSplit));
  assert.equal(okSplit.captured[0].evidence.normalized_rows[0].armSkuName, "P0v4");
});

test("validateFailure accepts strict conjunctive filter on captured MCP attempts and rejects unsafe/contradictory filters", () => {
  const now = new Date().toISOString();
  const baseQuery = {
    serviceName: "Storage",
    armRegionName: "swedencentral",
    productName: "Blob Storage",
    skuName: "Hot LRS",
    meterName: "Hot LRS Data Stored",
    priceType: "Consumption",
    currencyCode: "USD",
  };
  const multiBandResponse = {
    status: 200,
    results: {
      prices: [
        {
          serviceName: "Storage",
          region: "swedencentral",
          productName: "Blob Storage",
          skuName: "Hot LRS",
          meterName: "Hot LRS Data Stored",
          retailPrice: 0.0184,
          unitOfMeasure: "1 GB/Month",
        },
        {
          serviceName: "Storage",
          region: "swedencentral",
          productName: "Blob Storage",
          skuName: "Hot LRS",
          meterName: "Hot LRS Data Stored",
          retailPrice: 0.017664,
          unitOfMeasure: "1 GB/Month",
        },
      ],
    },
  };

  // Valid: captured MCP attempt has OData filter matching broader discovery
  assert.doesNotThrow(() =>
    validateFailure({
      query: baseQuery,
      mcp_failure: {
        kind: "missing_tier_metadata",
        recorded_at: now,
        attempts: [
          {
            query: {
              serviceName: "Storage",
              armRegionName: "swedencentral",
              priceType: "Consumption",
              currencyCode: "USD",
              filter: "serviceName eq 'Storage' and armRegionName eq 'swedencentral' and productName eq 'Blob Storage' and skuName eq 'Hot LRS'",
            },
            response: multiBandResponse,
          },
        ],
      },
    }),
  );

  // Valid: empty_result with exact matching filter
  assert.doesNotThrow(() =>
    validateFailure({
      query: {
        serviceName: "Virtual Network",
        armRegionName: "swedencentral",
        priceType: "Consumption",
        currencyCode: "USD",
      },
      mcp_failure: {
        kind: "empty_result",
        recorded_at: now,
        attempts: [
          {
            query: {
              serviceName: "Virtual Network",
              armRegionName: "swedencentral",
              priceType: "Consumption",
              currencyCode: "USD",
              filter: "serviceName eq 'Virtual Network' and armRegionName eq 'swedencentral'",
            },
            response: { status: 200, results: { prices: [] } },
          },
        ],
      },
    }),
  );

  // Reject: disjunctive 'or' in filter
  assert.throws(
    () =>
      normalizeCapturedAttemptQuery({
        serviceName: "Storage",
        priceType: "Consumption",
        currencyCode: "USD",
        filter: "serviceName eq 'Storage' or serviceName eq 'Key Vault'",
      }),
    /Unsupported or unsafe OData filter clause/i,
  );

  // Reject: extra/narrower meterName in filter authorizing different meter fallback
  assert.throws(
    () =>
      validateFailure({
        query: baseQuery,
        mcp_failure: {
          kind: "missing_tier_metadata",
          recorded_at: now,
          attempts: [
            {
              query: {
                serviceName: "Storage",
                armRegionName: "swedencentral",
                priceType: "Consumption",
                currencyCode: "USD",
                filter: "serviceName eq 'Storage' and meterName eq 'Other Meter'",
              },
              response: multiBandResponse,
            },
          ],
        },
      }),
    /does not match request\.query/i,
  );

  // Reject: filter contradicting structured field
  assert.throws(
    () =>
      normalizeCapturedAttemptQuery({
        serviceName: "Storage",
        armRegionName: "swedencentral",
        priceType: "Consumption",
        currencyCode: "USD",
        filter: "armRegionName eq 'westeurope'",
      }),
    /contradicts filter clause/i,
  );
});

test("prepare_queries maps App Service / ACR / NAT Gateway aliases and emits field-specific errors", (t) => {
  const { dir, contractsDir, metaDir } = makeTempWorkspace(t);
  const { reqPath, outPath } = writeRequest(metaDir, contractsDir, {
    resource_list: [
      { name: "app", service_name: "App Service", sku: "P0v3", quantity: 1, region: "swedencentral" },
      { name: "acr", service_name: "Azure Container Registry", sku: "Premium", quantity: 1, region: "swedencentral" },
      {
        name: "nat",
        service_name: "NAT Gateway",
        sku: "Standard",
        quantity: 1,
        region: "swedencentral",
        usage: [
          { dimension: "hours", amount: 730, unit: "hours", scope: "per-instance" },
          { dimension: "processed_gb", amount: 0, unit: "GB", zero_usage_confirmed: true, scope: "aggregate" },
        ],
      },
    ],
  });

  // Missing canonical serviceName gives explicit diagnostic
  assert.throws(
    () =>
      executePricingQueryBatch({
        requestPath: reqPath,
        outputPath: outPath,
        items: [{ callId: "bad-key", query: { service: "Azure App Service", region: "swedencentral", currency: "USD" } }],
        cwd: dir,
      }),
    /missing canonical 'serviceName'/i,
  );

  // Wrong currencyCode gives explicit diagnostic
  assert.throws(
    () =>
      executePricingQueryBatch({
        requestPath: reqPath,
        outputPath: outPath,
        items: [
          {
            callId: "bad-curr",
            query: { serviceName: "Azure App Service", armRegionName: "swedencentral", currencyCode: "EUR", priceType: "Consumption" },
          },
        ],
        cwd: dir,
      }),
    /currencyCode 'EUR' does not match preflight currency 'USD'/i,
  );

  // Aliased services + Virtual Network discovery for NAT Gateway succeed
  const ok = executePricingQueryBatch({
    requestPath: reqPath,
    outputPath: outPath,
    items: [
      { callId: "q-app", query: { serviceName: "Azure App Service", armRegionName: "swedencentral", currencyCode: "USD", priceType: "Consumption" } },
      { callId: "q-acr", query: { serviceName: "Container Registry", armRegionName: "swedencentral", currencyCode: "USD", priceType: "Consumption" } },
      { callId: "q-nat", query: { serviceName: "Virtual Network", armRegionName: "swedencentral", currencyCode: "USD", priceType: "Consumption" } },
    ],
    cwd: dir,
  });
  assert.equal(ok.prepared.length, 3);
});

test("NAT Gateway rejects non-NAT Virtual Network meters and versioned retry reuses same-request evidence preserving budget", (t) => {
  const { dir, contractsDir, metaDir } = makeTempWorkspace(t);
  const { reqPath: req1Path, outPath: out1Path } = writeRequest(metaDir, contractsDir, {
    resource_list: [
      {
        name: "nat",
        service_name: "NAT Gateway",
        sku: "Standard",
        quantity: 1,
        region: "swedencentral",
        usage: [
          { dimension: "hours", amount: 730, unit: "hours", scope: "per-instance" },
          { dimension: "processed_gb", amount: 0, unit: "GB", zero_usage_confirmed: true, scope: "aggregate" },
        ],
      },
    ],
  });

  const qVnet = {
    serviceName: "Virtual Network",
    armRegionName: "swedencentral",
    currencyCode: "USD",
    priceType: "Consumption",
  };
  executePricingQueryBatch({
    requestPath: req1Path,
    outputPath: out1Path,
    items: [{ callId: "q-vnet", query: qVnet }],
    cwd: dir,
  });

  const now = new Date().toISOString();
  const eventsDir = path.join(dir, "session-events");
  const mixedVnetResp = JSON.stringify({
    status: 200,
    message: "Success",
    results: {
      prices: [
        {
          serviceName: "Virtual Network",
          region: "swedencentral",
          armSkuName: "Standard",
          skuName: "Standard",
          productName: "Virtual Network Private Link",
          meterName: "Standard Private Endpoint",
          meterId: "meter-pl-1",
          unitOfMeasure: "1 Hour",
          retailPrice: 0.01,
          currencyCode: "USD",
          type: "Consumption",
          effectiveStartDate: "2024-01-01T00:00:00Z",
        },
        {
          serviceName: "Virtual Network",
          region: "swedencentral",
          armSkuName: "Standard",
          skuName: "Standard",
          productName: "Virtual Network NAT",
          meterName: "Standard NAT Gateway",
          meterId: "meter-nat-1",
          unitOfMeasure: "1 Hour",
          retailPrice: 0.045,
          tierMinimumUnits: 0,
          currencyCode: "USD",
          type: "Consumption",
          effectiveStartDate: "2024-01-01T00:00:00Z",
        },
        {
          serviceName: "Virtual Network",
          region: "swedencentral",
          armSkuName: "Standard",
          skuName: "Standard",
          productName: "Virtual Network NAT",
          meterName: "Standard Data Processed",
          meterId: "meter-nat-data-1",
          unitOfMeasure: "1 GB",
          retailPrice: 0.045,
          tierMinimumUnits: 0,
          currencyCode: "USD",
          type: "Consumption",
          effectiveStartDate: "2024-01-01T00:00:00Z",
        },
      ],
    },
  });
  writeEventsJsonl(eventsDir, [
    {
      type: "tool.execution_start",
      timestamp: now,
      data: {
        toolCallId: "nat-vnet-1",
        toolName: "apex-azure-mcp-pricing",
        arguments: {
          command: "pricing_get",
          parameters: { service: "Virtual Network", region: "swedencentral", currency: "USD", "price-type": "Consumption" },
        },
      },
    },
    { type: "tool.execution_complete", timestamp: now, data: { toolCallId: "nat-vnet-1", result: { content: mixedVnetResp } } },
  ]);

  const cap = captureMcpResponsesBatch({
    output: out1Path,
    events_dir: eventsDir,
    items: [{ call_id: "q-vnet", native_call_id: "nat-vnet-1", query: qVnet }],
    cwd: dir,
  });
  assert.equal(cap.ok, true);
  const evRel = (cap.captured[0].evidence_path ?? cap.captured[0].evidence?.evidence_path).replaceAll("\\", "/");

  // Versioned retry request (r2) with identical normalized lines and new output_path
  const req2Path = path.join(metaDir, "02-cost-estimate-request-r2.json");
  const out2Path = path.join(contractsDir, "02-cost-estimate-r2.json");
  const req1Raw = JSON.parse(fs.readFileSync(req1Path, "utf8"));
  const req2Payload = { ...req1Raw, output_path: "agent-output/demo/contracts/02-cost-estimate-r2.json" };
  fs.writeFileSync(req2Path, `${JSON.stringify(req2Payload, null, 2)}\n`, "utf8");
  const pre2 = validateCostRequest(req2Payload, { cwd: dir, requestPath: req2Path });
  assert.equal(pre2.ok, true);
  const bind2 = bindCostRequest(req2Payload, { requestPath: req2Path, cwd: dir });
  const snap2 = pricingRequestSnapshot(pre2.normalized);
  const natLine = snap2.lines[0];
  const natLineSha = digestObject(natLine);
  const evObj = JSON.parse(fs.readFileSync(path.resolve(dir, evRel), "utf8"));
  const plRowSha = evObj.meter_rows.find((r) => r.meter.meterId === "meter-pl-1").row_sha256;
  const natHrRowSha = evObj.meter_rows.find((r) => r.meter.meterId === "meter-nat-1").row_sha256;
  const natGbRowSha = evObj.meter_rows.find((r) => r.meter.meterId === "meter-nat-data-1").row_sha256;
  const evRef = {
    source: "mcp",
    evidence_path: evRel,
    response_sha256: evObj.response_sha256,
    queried_at: evObj.queried_at,
  };

  // 1. Cross-product attack: using Private Link Standard meter for NAT Gateway must fail
  const badDraft = path.join(contractsDir, "02-cost-estimate-r2-bad.json.tmp");
  fs.writeFileSync(
    badDraft,
    JSON.stringify({
      schema_version: "cost-estimate-v2",
      purpose: "monthly-estimate",
      status: "COMPLETE",
      project_name: "demo",
      region: "swedencentral",
      currency: "USD",
      request_snapshot: snap2,
      request_sha256: bind2.request_sha256,
      evidence: [evRef],
      monthly_total: 7.3,
      yearly_total: 87.6,
      queried_at: evObj.queried_at,
      data_source: "Azure MCP pricing_get",
      confidence: "High",
      savings_status: "NOT_APPLICABLE",
      savings_reason: "dev",
      eligible_strategies: [],
      unresolved_items: [],
      optimization_notes: [],
      mcp_calls_used: 1,
      direct_api_calls_used: 0,
      budget_exceeded: false,
      resources: [
        {
          name: "nat",
          service_name: "NAT Gateway",
          sku: "Standard",
          region: "swedencentral",
          quantity: 1,
          monthly_cost: 7.3,
          notes: "cross-product test",
          request_line_sha256: natLineSha,
          components: [
            {
              evidence_ref: { evidence_path: evRel, row_sha256: [plRowSha] },
              product_name: "Virtual Network Private Link",
              meter_name: "Standard Private Endpoint",
              meter_id: "meter-pl-1",
              billing_region: "swedencentral",
              unit_of_measure: "1 Hour",
              retail_price: 0.01,
              effective_start_date: "2024-01-01T00:00:00Z",
              usage_index: 0,
              usage_dimension: "hours",
              usage_scope: "per-instance",
              usage_amount: 730,
              unit_conversion: { native_unit: "1 Hour", usage_unit: "hours", units_per_native_unit: 1, reason: "1:1 hourly" },
              monthly_cost: 7.3,
            },
            {
              evidence_ref: { evidence_path: evRel, row_sha256: [natGbRowSha] },
              product_name: "Virtual Network NAT",
              meter_name: "Standard Data Processed",
              meter_id: "meter-nat-data-1",
              billing_region: "swedencentral",
              unit_of_measure: "1 GB",
              retail_price: 0.045,
              effective_start_date: "2024-01-01T00:00:00Z",
              usage_index: 1,
              usage_dimension: "processed_gb",
              usage_scope: "aggregate",
              usage_amount: 0,
              unit_conversion: { native_unit: "1 GB", usage_unit: "GB", units_per_native_unit: 1, reason: "1:1 GB" },
              monthly_cost: 0,
            },
          ],
        },
      ],
    }),
    "utf8",
  );
  assert.throws(
    () => publishEstimate({ draftPath: badDraft, outputPath: out2Path, requestPath: req2Path, cwd: dir }),
    /Component native service\/SKU\/billing region\/currency\/type\/unit mismatch/i,
  );

  // 2. Valid NAT meter published on versioned retry r2 reusing r1 evidence succeeds and preserves ledger count (1)
  const goodDraft = path.join(contractsDir, "02-cost-estimate-r2.json.tmp");
  fs.writeFileSync(
    goodDraft,
    JSON.stringify({
      schema_version: "cost-estimate-v2",
      purpose: "monthly-estimate",
      status: "COMPLETE",
      project_name: "demo",
      region: "swedencentral",
      currency: "USD",
      request_snapshot: snap2,
      request_sha256: bind2.request_sha256,
      evidence: [evRef],
      monthly_total: 32.85,
      yearly_total: 394.2,
      queried_at: evObj.queried_at,
      data_source: "Azure MCP pricing_get",
      confidence: "High",
      savings_status: "NOT_APPLICABLE",
      savings_reason: "dev",
      eligible_strategies: [],
      unresolved_items: [],
      optimization_notes: [],
      mcp_calls_used: 1,
      direct_api_calls_used: 0,
      budget_exceeded: false,
      resources: [
        {
          name: "nat",
          service_name: "NAT Gateway",
          sku: "Standard",
          region: "swedencentral",
          quantity: 1,
          monthly_cost: 32.85,
          notes: "valid NAT meter",
          request_line_sha256: natLineSha,
          components: [
            {
              evidence_ref: { evidence_path: evRel, row_sha256: [natHrRowSha] },
              product_name: "Virtual Network NAT",
              meter_name: "Standard NAT Gateway",
              meter_id: "meter-nat-1",
              billing_region: "swedencentral",
              unit_of_measure: "1 Hour",
              retail_price: 0.045,
              effective_start_date: "2024-01-01T00:00:00Z",
              usage_index: 0,
              usage_dimension: "hours",
              usage_scope: "per-instance",
              usage_amount: 730,
              unit_conversion: { native_unit: "1 Hour", usage_unit: "hours", units_per_native_unit: 1, reason: "1:1 hourly" },
              monthly_cost: 32.85,
            },
            {
              evidence_ref: { evidence_path: evRel, row_sha256: [natGbRowSha] },
              product_name: "Virtual Network NAT",
              meter_name: "Standard Data Processed",
              meter_id: "meter-nat-data-1",
              billing_region: "swedencentral",
              unit_of_measure: "1 GB",
              retail_price: 0.045,
              effective_start_date: "2024-01-01T00:00:00Z",
              usage_index: 1,
              usage_dimension: "processed_gb",
              usage_scope: "aggregate",
              usage_amount: 0,
              unit_conversion: { native_unit: "1 GB", usage_unit: "GB", units_per_native_unit: 1, reason: "1:1 GB" },
              monthly_cost: 0,
            },
          ],
        },
      ],
    }),
    "utf8",
  );
  const pub = publishEstimate({ draftPath: goodDraft, outputPath: out2Path, requestPath: req2Path, cwd: dir });
  assert.equal(pub.estimate.status, "COMPLETE");
  assert.equal(pub.estimate.mcp_calls_used, 1);
  assert.equal(pub.estimate.monthly_total, 32.85);
});
