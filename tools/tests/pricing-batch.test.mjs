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
import { validateFailure, normalizeCapturedAttemptQuery, fetchRetailEvidence } from "../scripts/fetch-retail-price-evidence.mjs";
import { digestObject, buildCanonicalDispatchParameters } from "../scripts/_lib/pricing-evidence.mjs";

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

test("pricing-evidence decodes both @azure/mcp 3.x results.prices and 4.x results/data array envelopes", (t) => {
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
  executePricingQueryBatch({
    requestPath: reqPath,
    outputPath: outPath,
    items: [
      { callId: "v4-results-arr", query: qP0 },
      { callId: "v4-data-arr", query: qP1 },
    ],
    cwd: dir,
  });

  const rowP0 = {
    meterId: "meter-P0v4",
    meterName: "P0 v4 App",
    serviceName: "Azure App Service",
    productName: "Azure App Service Premium v4 Plan - Linux",
    skuName: "P0v4",
    armSkuName: "P0v4",
    armRegionName: "swedencentral",
    currencyCode: "USD",
    type: "Consumption",
    unitOfMeasure: "1 Hour",
    tierMinimumUnits: 0,
    effectiveStartDate: "2025-01-01T00:00:00Z",
    retailPrice: 0.1,
  };
  const rowP1 = {
    ...rowP0,
    meterId: "meter-P1v4",
    meterName: "P1 v4 App",
    skuName: "P1v4",
    armSkuName: "P1v4",
    retailPrice: 0.2,
  };
  const now = new Date().toISOString();
  const eventsDir = path.join(dir, "session-events-v4");
  writeEventsJsonl(eventsDir, [
    {
      type: "tool.execution_start",
      timestamp: now,
      data: {
        toolCallId: "nat-v4-results",
        toolName: "azure-pricing",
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
      type: "tool.execution_complete",
      timestamp: now,
      data: { toolCallId: "nat-v4-results", result: { content: JSON.stringify({ status: 200, results: [rowP0] }) } },
    },
    {
      type: "tool.execution_start",
      timestamp: now,
      data: {
        toolCallId: "nat-v4-data",
        toolName: "azure-pricing",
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
      data: { toolCallId: "nat-v4-data", result: { content: JSON.stringify({ status: 200, data: [rowP1] }) } },
    },
  ]);

  const captured = captureMcpResponsesBatch({
    output: outPath,
    events_dir: eventsDir,
    items: [
      { call_id: "v4-results-arr", native_call_id: "nat-v4-results", query: qP0 },
      { call_id: "v4-data-arr", native_call_id: "nat-v4-data", query: qP1 },
    ],
    cwd: dir,
  });
  assert.equal(captured.ok, true, JSON.stringify(captured));
  assert.equal(captured.captured.length, 2);
  assert.equal(captured.captured[0].evidence.normalized_rows[0].armSkuName, "P0v4");
  assert.equal(captured.captured[1].evidence.normalized_rows[0].armSkuName, "P1v4");
});

test("prepare_queries emits canonical dispatch_parameters (Consumption & Reservation) and rejects contradictory filter", () => {
  const c = buildCanonicalDispatchParameters({
    serviceName: "Azure App Service",
    armRegionName: "swedencentral",
    currencyCode: "USD",
    priceType: "Consumption",
  });
  assert.equal(c.dispatchParameters.currency, "USD");
  assert.equal(
    c.dispatchParameters.filter,
    "serviceName eq 'Azure App Service' and armRegionName eq 'swedencentral' and priceType eq 'Consumption'",
  );

  const r = buildCanonicalDispatchParameters({
    serviceName: "Virtual Machines",
    armRegionName: "swedencentral",
    armSkuName: "Standard_B2s",
    currencyCode: "USD",
    priceType: "Reservation",
  });
  assert.match(r.dispatchParameters.filter, /priceType eq 'Reservation'/);
  assert.match(r.dispatchParameters.filter, /armSkuName eq 'Standard_B2s'/);

  assert.throws(
    () =>
      buildCanonicalDispatchParameters({
        serviceName: "Storage",
        armRegionName: "swedencentral",
        currencyCode: "USD",
        priceType: "Consumption",
        filter: "serviceName eq 'Storage' and priceType eq 'Reservation'",
      }),
    /contradicts filter clause/i,
  );
});

test("preflight enforces V2 App Gateway cu_hours/no-processed_gb, preserves V1, and scopes fixed-monthly Managed Disks", (t) => {
  const { dir, contractsDir, metaDir } = makeTempWorkspace(t);
  const { reqPath } = writeRequest(metaDir, contractsDir, {
    resource_list: [
      {
        name: "agw-v2-bad",
        service_name: "Application Gateway",
        sku: "WAF_v2",
        region: "swedencentral",
        quantity: 1,
        usage: [
          { dimension: "hours", amount: 730, unit: "hours", scope: "per-instance" },
          { dimension: "processed_gb", amount: 50, unit: "GB", scope: "aggregate" },
          { dimension: "capacity_units", amount: 1.5, unit: "capacity_units", scope: "aggregate" },
        ],
      },
      {
        name: "disk-e4-bad",
        service_name: "Managed Disks",
        sku: "E4 LRS",
        region: "swedencentral",
        quantity: 1,
        usage: [{ dimension: "capacity_gb", amount: 32, unit: "GB", scope: "per-instance" }],
      },
    ],
  });
  const badRes = validateCostRequest(JSON.parse(fs.readFileSync(reqPath, "utf8")), { cwd: dir });
  assert.equal(badRes.ok, false);
  assert.ok(badRes.unresolved_items.some((e) => /Application Gateway v2.*processed_gb/i.test(e)));
  assert.ok(badRes.unresolved_items.some((e) => /replace average 'capacity_units' with explicit 'cu_hours'/i.test(e)));
  assert.ok(badRes.unresolved_items.some((e) => /fixed-size Managed Disk SKU 'E4 LRS'/i.test(e)));

  const { reqPath: okReqPath } = writeRequest(metaDir, contractsDir, {
    resource_list: [
      {
        name: "agw-v2-ok",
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
        name: "agw-v1-ok",
        service_name: "Application Gateway",
        sku: "WAF_Medium",
        region: "swedencentral",
        quantity: 1,
        usage: [
          { dimension: "hours", amount: 730, unit: "hours", scope: "per-instance" },
          { dimension: "processed_gb", amount: 50, unit: "GB", scope: "aggregate" },
        ],
      },
      {
        name: "disk-ultra-ok",
        service_name: "Managed Disks",
        sku: "Ultra Disk",
        region: "swedencentral",
        quantity: 1,
        usage: [{ dimension: "capacity_gb", amount: 128, unit: "GB", scope: "per-instance" }],
      },
    ],
  });
  const okRes = validateCostRequest(JSON.parse(fs.readFileSync(okReqPath, "utf8")), { cwd: dir });
  assert.equal(okRes.ok, true, JSON.stringify(okRes.unresolved_items));
});

test("loadExactEvidence ignores unrelated Reservation/missing-tier MCP rows, fails closed on hidden tier of selected meter, and publish aggregates component errors", (t) => {
  const { dir, contractsDir, metaDir } = makeTempWorkspace(t);
  const { reqPath, outPath } = writeRequest(metaDir, contractsDir, {
    resource_list: [
      {
        name: "app",
        service_name: "Azure App Service",
        sku: "P0v3",
        region: "swedencentral",
        quantity: 1,
        usage: { scope: "per-instance", hours: 730 },
      },
    ],
  });

  const qApp = {
    serviceName: "Azure App Service",
    armRegionName: "swedencentral",
    currencyCode: "USD",
    priceType: "Consumption",
  };
  const prep = executePricingQueryBatch({
    requestPath: reqPath,
    outputPath: outPath,
    items: [{ callId: "q-app-mixed", query: qApp }],
    cwd: dir,
  });
  assert.ok(prep.prepared[0].dispatch_parameters.filter.includes("priceType eq 'Consumption'"));

  const now = new Date().toISOString();
  const eventsDir = path.join(dir, "session-events");
  const mixedResp = JSON.stringify({
    status: 200,
    message: "Success",
    results: {
      prices: [
        // Unrelated Reservation row
        {
          serviceName: "Azure App Service",
          region: "swedencentral",
          armSkuName: "P0v3",
          skuName: "P0v3",
          productName: "Azure App Service Premium v3 Plan - Linux",
          meterName: "P0 v3 App",
          meterId: "meter-p0-ri",
          unitOfMeasure: "1 Hour",
          retailPrice: 400,
          currencyCode: "USD",
          type: "Reservation",
          reservationTerm: "1 Year",
          effectiveStartDate: "2024-01-01T00:00:00Z",
        },
        // Unrelated non-hourly row omitting tierMinimumUnits
        {
          serviceName: "Azure App Service",
          region: "swedencentral",
          armSkuName: "",
          skuName: "SSL",
          productName: "Azure App Service Certificates",
          meterName: "Standard SSL",
          meterId: "meter-ssl",
          unitOfMeasure: "1/Year",
          retailPrice: 69.99,
          currencyCode: "USD",
          type: "Consumption",
          effectiveStartDate: "2024-01-01T00:00:00Z",
        },
        // Valid Consumption hourly row we select
        {
          serviceName: "Azure App Service",
          region: "swedencentral",
          armSkuName: "P0v3",
          skuName: "P0v3",
          productName: "Azure App Service Premium v3 Plan - Linux",
          meterName: "P0 v3 App",
          meterId: "meter-p0-cons",
          unitOfMeasure: "1 Hour",
          retailPrice: 0.08,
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
        toolCallId: "nat-app-mixed",
        toolName: "apex-azure-mcp-pricing",
        arguments: { command: "pricing_get", parameters: prep.prepared[0].dispatch_parameters },
      },
    },
    { type: "tool.execution_complete", timestamp: now, data: { toolCallId: "nat-app-mixed", result: { content: mixedResp } } },
  ]);

  const cap = captureMcpResponsesBatch({
    output: outPath,
    events_dir: eventsDir,
    items: [{ call_id: "q-app-mixed", native_call_id: "nat-app-mixed", query: qApp }],
    cwd: dir,
  });
  assert.equal(cap.ok, true, JSON.stringify(cap));

  const evRel = (cap.captured[0].evidence_path ?? cap.captured[0].evidence?.evidence_path).replaceAll("\\", "/");
  const evObj = JSON.parse(fs.readFileSync(path.resolve(dir, evRel), "utf8"));
  const p0RowSha = evObj.meter_rows.find((r) => r.meter.meterId === "meter-p0-cons").row_sha256;
  const reqRaw = JSON.parse(fs.readFileSync(reqPath, "utf8"));
  const pre = validateCostRequest(reqRaw, { cwd: dir });
  const bind = bindCostRequest(reqRaw, { requestPath: reqPath, cwd: dir });
  const snap = pricingRequestSnapshot(pre.normalized);
  const appLineSha = digestObject(snap.lines[0]);

  // 1. Multi-component publish error aggregation: 2 bad components reported in one error
  const badDraft = path.join(contractsDir, "02-cost-estimate-multierr.json.tmp");
  fs.writeFileSync(
    badDraft,
    JSON.stringify({
      schema_version: "cost-estimate-v2",
      purpose: "monthly-estimate",
      status: "COMPLETE",
      project_name: "demo",
      region: "swedencentral",
      currency: "USD",
      resources: [
        {
          name: "app",
          service_name: "Azure App Service",
          sku: "P0v3",
          region: "swedencentral",
          quantity: 1,
          notes: "bad",
          components: [
            { unit_of_measure: "1 Hour", retail_price: -5 },
            { unit_of_measure: "1M", retail_price: 0.25 },
          ],
        },
      ],
    }),
    "utf8",
  );
  assert.throws(
    () => publishEstimate({ draftPath: badDraft, outputPath: outPath, requestPath: reqPath, cwd: dir }),
    (err) =>
      /app\.components\[0\]:.*nonnegative/i.test(err.message) &&
      /app\.components\[1\]:.*usage_amount/i.test(err.message) &&
      /Missing required field: optimization_notes/i.test(err.message),
  );

  // 2. Valid draft publishes cleanly despite unrelated Reservation & non-hourly rows in raw capture
  const goodDraft = path.join(contractsDir, "02-cost-estimate.json.tmp");
  fs.writeFileSync(
    goodDraft,
    JSON.stringify({
      schema_version: "cost-estimate-v2",
      purpose: "monthly-estimate",
      status: "COMPLETE",
      project_name: "demo",
      region: "swedencentral",
      currency: "USD",
      request_snapshot: snap,
      request_sha256: bind.request_sha256,
      evidence: [
        { source: "mcp", evidence_path: evRel, response_sha256: evObj.response_sha256, queried_at: evObj.queried_at },
      ],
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
          name: "app",
          service_name: "Azure App Service",
          sku: "P0v3",
          region: "swedencentral",
          quantity: 1,
          notes: "Linux P0v3",
          request_line_sha256: appLineSha,
          components: [
            {
              evidence_ref: { evidence_path: evRel, row_sha256: [p0RowSha] },
              product_name: "Azure App Service Premium v3 Plan - Linux",
              meter_name: "P0 v3 App",
              meter_id: "meter-p0-cons",
              billing_region: "swedencentral",
              unit_of_measure: "1 Hour",
              retail_price: 0.08,
              effective_start_date: "2024-01-01T00:00:00Z",
              usage_dimension: "hours",
              usage_scope: "per-instance",
              usage_amount: 730,
              unit_conversion: { native_unit: "1 Hour", usage_unit: "hours", units_per_native_unit: 1, reason: "1:1" },
            },
          ],
        },
      ],
    }),
    "utf8",
  );
  const pub = publishEstimate({ draftPath: goodDraft, outputPath: outPath, requestPath: reqPath, cwd: dir });
  assert.equal(pub.estimate.status, "COMPLETE");
  assert.equal(pub.estimate.monthly_total, 58.4);
});

test("fetchRetailEvidence inherits portfolio budget ceiling from verified ledger and rejects standard-to-portfolio escalation", async (t) => {
  const { dir, contractsDir, metaDir } = makeTempWorkspace(t);
  const { reqPath, outPath } = writeRequest(metaDir, contractsDir, {
    budget_tier: "standard",
    resource_list: [
      { name: "app", service_name: "Azure App Service", sku: "P0v3", region: "swedencentral", quantity: 1 },
    ],
  });
  const qApp = {
    serviceName: "Azure App Service",
    armRegionName: "swedencentral",
    currencyCode: "USD",
    priceType: "Consumption",
  };
  const prep = executePricingQueryBatch({
    requestPath: reqPath,
    outputPath: outPath,
    items: [{ callId: "q-std", query: qApp }],
    cwd: dir,
  });
  const now = new Date().toISOString();
  const eventsDir = path.join(dir, "session-events");
  writeEventsJsonl(eventsDir, [
    {
      type: "tool.execution_start",
      timestamp: now,
      data: {
        toolCallId: "nat-empty",
        toolName: "apex-azure-mcp-pricing",
        arguments: { command: "pricing_get", parameters: prep.prepared[0].dispatch_parameters },
      },
    },
    {
      type: "tool.execution_complete",
      timestamp: now,
      data: { toolCallId: "nat-empty", result: { content: JSON.stringify({ status: 200, results: { prices: [] } }) } },
    },
  ]);
  const cap = captureMcpResponsesBatch({
    output: outPath,
    events_dir: eventsDir,
    items: [{ call_id: "q-std", native_call_id: "nat-empty", query: qApp }],
    cwd: dir,
  });
  assert.equal(cap.ok, true);
  const evRel = (cap.captured[0].evidence_path ?? cap.captured[0].evidence?.evidence_path).replaceAll("\\", "/");
  const fbOut = path.join(contractsDir, "pricing-evidence", "fb-std.json");

  // Escalating a standard ledger to portfolio must fail
  await assert.rejects(
    () =>
      fetchRetailEvidence(
        {
          query: qApp,
          budget_tier: "portfolio",
          remaining_requests: 30,
          output_path: fbOut,
          mcp_failure: {
            kind: "empty_result",
            recorded_at: now,
            attempts: [{ evidence_path: evRel }],
          },
        },
        async () => {
          throw new Error("should not fetch");
        },
        { cwd: dir },
      ),
    /cannot escalate a standard ledger to portfolio/i,
  );
});

test("PR #636 review regressions: partial-filter hash preservation, WAF_v2 cu_hours with hours_per_month, null resources, and skipped-row ambiguity", (t) => {
  const { dir, contractsDir, metaDir } = makeTempWorkspace(t);

  // 1. Thread 2: partial query.filter preserves query hash across single-query reservation -> prepare_queries -> capture
  const { reqPath: pfReq, outPath: pfOut } = writeRequest(metaDir, contractsDir, {
    resource_list: [
    { name: "app", service_name: "Azure App Service", sku: "P0v3", region: "swedencentral", quantity: 1 },
    ],
  });
  const partialQuery = {
    serviceName: "Azure App Service",
    armRegionName: "swedencentral",
    currencyCode: "USD",
    priceType: "Consumption",
    filter: "serviceName eq 'Azure App Service' and armRegionName eq 'swedencentral'",
  };
  const evDir = path.join(contractsDir, "pricing-evidence");
  fs.mkdirSync(evDir, { recursive: true });
  const qPath = path.join(evDir, "q-partial-query.json");
  fs.writeFileSync(qPath, `${JSON.stringify(partialQuery, null, 2)}\n`, "utf8");
  executePricingQueryLifecycle({
    mode: "reserve-query",
    requestPath: pfReq,
    queryPath: qPath,
    outputPath: pfOut,
    callId: "q-partial",
    cwd: dir,
  });
  const prepPartial = executePricingQueryBatch({
    requestPath: pfReq,
    outputPath: pfOut,
    items: [{ callId: "q-partial", query: partialQuery }],
    cwd: dir,
  });
  assert.equal(prepPartial.prepared[0].attempt.query_hash, digestObject(partialQuery));
  assert.match(prepPartial.prepared[0].dispatch_parameters.filter, /priceType eq 'Consumption'/);

  const now = new Date().toISOString();
  const eventsDir = path.join(dir, "session-events-pr636");
  const p0Content = priceEnvelope({
    serviceName: "Azure App Service",
    armRegionName: "swedencentral",
    armSkuName: "P0v3",
    skuName: "P0v3",
    meterName: "P0 v3 App",
    retailPrice: 0.08,
  });
  writeEventsJsonl(eventsDir, [
    {
    type: "tool.execution_start",
    timestamp: now,
    data: {
      toolCallId: "nat-partial-1",
      toolName: "apex-azure-mcp-pricing",
      arguments: { command: "pricing_get", parameters: prepPartial.prepared[0].dispatch_parameters },
    },
    },
    { type: "tool.execution_complete", timestamp: now, data: { toolCallId: "nat-partial-1", result: { content: p0Content } } },
  ]);
  const capPartial = captureMcpResponsesBatch({
    output: pfOut,
    events_dir: eventsDir,
    items: [{ call_id: "q-partial", native_call_id: "nat-partial-1", query: partialQuery }],
    cwd: dir,
  });
  assert.equal(capPartial.ok, true, JSON.stringify(capPartial));

  // 2. Thread 4: COMPLETE draft with null resource and missing resources returns aggregated validation errors without TypeError
  const nullDraft = path.join(contractsDir, "02-cost-estimate-nullres.json.tmp");
  fs.writeFileSync(
    nullDraft,
    JSON.stringify({
    schema_version: "cost-estimate-v2",
    purpose: "monthly-estimate",
    status: "COMPLETE",
    project_name: "demo",
    region: "swedencentral",
    currency: "USD",
    resources: [null],
    }),
    "utf8",
  );
  assert.throws(
    () => publishEstimate({ draftPath: nullDraft, outputPath: pfOut, requestPath: pfReq, cwd: dir }),
    (err) =>
    err.name === "Error" &&
    /resources\[0\]: resource entry must be an object/i.test(err.message) &&
    /Missing required field: optimization_notes/i.test(err.message),
  );

  // 3. Thread 3 & Thread 1: WAF_v2 with hours_per_month=730, hours=730, cu_hours=1095 publishes cleanly;
  //    and skipped missing-tier row for same service/SKU/region/unit with different product/meter fails closed.
  const { dir: dir2, contractsDir: c2, metaDir: m2 } = makeTempWorkspace(t);
  const { reqPath: agwReq, outPath: agwOut } = writeRequest(m2, c2, {
    resource_list: [
    {
      name: "agw",
      service_name: "Application Gateway",
      sku: "WAF_v2",
      region: "swedencentral",
      quantity: 1,
      hours_per_month: 730,
      usage: [
        { dimension: "hours", amount: 730, unit: "hours", scope: "per-instance", meter_name: "Fixed Cost" },
        { dimension: "cu_hours", amount: 1095, unit: "cu_hours", scope: "aggregate", meter_name: "Capacity Units" },
      ],
    },
    ],
  });
  const qAgw = {
    serviceName: "Application Gateway",
    armRegionName: "swedencentral",
    currencyCode: "USD",
    priceType: "Consumption",
  };
  const prepAgw = executePricingQueryBatch({
    requestPath: agwReq,
    outputPath: agwOut,
    items: [{ callId: "q-agw", query: qAgw }],
    cwd: dir2,
  });
  const agwResp = JSON.stringify({
    status: 200,
    results: {
    prices: [
      {
        serviceName: "Application Gateway",
        region: "swedencentral",
        armSkuName: "WAF_v2",
        skuName: "WAF_v2",
        productName: "Application Gateway WAF v2",
        meterName: "Fixed Cost",
        meterId: "meter-agw-fixed",
        unitOfMeasure: "1 Hour",
        retailPrice: 0.443,
        tierMinimumUnits: 0,
        currencyCode: "USD",
        type: "Consumption",
        effectiveStartDate: "2024-01-01T00:00:00Z",
      },
      {
        serviceName: "Application Gateway",
        region: "swedencentral",
        armSkuName: "WAF_v2",
        skuName: "WAF_v2",
        productName: "Application Gateway WAF v2",
        meterName: "Capacity Units",
        meterId: "meter-agw-cu",
        unitOfMeasure: "1 Hour",
        retailPrice: 0.0144,
        tierMinimumUnits: 0,
        currencyCode: "USD",
        type: "Consumption",
        effectiveStartDate: "2024-01-01T00:00:00Z",
      },
    ],
    },
  });
  const evDir2 = path.join(dir2, "events-agw");
  writeEventsJsonl(evDir2, [
    {
    type: "tool.execution_start",
    timestamp: now,
    data: {
      toolCallId: "nat-agw-1",
      toolName: "apex-azure-mcp-pricing",
      arguments: { command: "pricing_get", parameters: prepAgw.prepared[0].dispatch_parameters },
    },
    },
    { type: "tool.execution_complete", timestamp: now, data: { toolCallId: "nat-agw-1", result: { content: agwResp } } },
  ]);
  const capAgw = captureMcpResponsesBatch({
    output: agwOut,
    events_dir: evDir2,
    items: [{ call_id: "q-agw", native_call_id: "nat-agw-1", query: qAgw }],
    cwd: dir2,
  });
  assert.equal(capAgw.ok, true, JSON.stringify(capAgw));
  const agwEvRel = (capAgw.captured[0].evidence_path ?? capAgw.captured[0].evidence?.evidence_path).replaceAll("\\", "/");
  const agwEvObj = JSON.parse(fs.readFileSync(path.resolve(dir2, agwEvRel), "utf8"));
  const fixedSha = agwEvObj.meter_rows.find((r) => r.meter.meterId === "meter-agw-fixed").row_sha256;
  const cuSha = agwEvObj.meter_rows.find((r) => r.meter.meterId === "meter-agw-cu").row_sha256;
  const agwRaw = JSON.parse(fs.readFileSync(agwReq, "utf8"));
  const preAgw = validateCostRequest(agwRaw, { cwd: dir2 });
  const bindAgw = bindCostRequest(agwRaw, { requestPath: agwReq, cwd: dir2 });
  const snapAgw = pricingRequestSnapshot(preAgw.normalized);
  const agwLineSha = digestObject(snapAgw.lines[0]);

  const agwDraft = path.join(c2, "02-cost-estimate.json.tmp");
  fs.writeFileSync(
    agwDraft,
    JSON.stringify({
    schema_version: "cost-estimate-v2",
    purpose: "monthly-estimate",
    status: "COMPLETE",
    project_name: "demo",
    region: "swedencentral",
    currency: "USD",
    request_snapshot: snapAgw,
    request_sha256: bindAgw.request_sha256,
    evidence: [
      { source: "mcp", evidence_path: agwEvRel, response_sha256: agwEvObj.response_sha256, queried_at: agwEvObj.queried_at },
    ],
    queried_at: agwEvObj.queried_at,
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
        name: "agw",
        service_name: "Application Gateway",
        sku: "WAF_v2",
        region: "swedencentral",
        quantity: 1,
        notes: "WAF v2 with explicit hours_per_month and cu_hours",
        request_line_sha256: agwLineSha,
        components: [
          {
            evidence_ref: { evidence_path: agwEvRel, row_sha256: [fixedSha] },
            product_name: "Application Gateway WAF v2",
            meter_name: "Fixed Cost",
            meter_id: "meter-agw-fixed",
            billing_region: "swedencentral",
            unit_of_measure: "1 Hour",
            retail_price: 0.443,
            effective_start_date: "2024-01-01T00:00:00Z",
            usage_index: 0,
            usage_dimension: "hours",
            usage_scope: "per-instance",
            usage_amount: 730,
            unit_conversion: { native_unit: "1 Hour", usage_unit: "hours", units_per_native_unit: 1, reason: "1:1" },
          },
          {
            evidence_ref: { evidence_path: agwEvRel, row_sha256: [cuSha] },
            product_name: "Application Gateway WAF v2",
            meter_name: "Capacity Units",
            meter_id: "meter-agw-cu",
            billing_region: "swedencentral",
            unit_of_measure: "1 Hour",
            retail_price: 0.0144,
            effective_start_date: "2024-01-01T00:00:00Z",
            usage_index: 1,
            usage_dimension: "cu_hours",
            usage_scope: "aggregate",
            usage_amount: 1095,
            unit_conversion: { native_unit: "1 Hour", usage_unit: "cu_hours", units_per_native_unit: 1, reason: "1:1 CU-hours" },
          },
        ],
      },
    ],
    }),
    "utf8",
  );
  const agwPub = publishEstimate({ draftPath: agwDraft, outputPath: agwOut, requestPath: agwReq, cwd: dir2 });
  assert.equal(agwPub.estimate.status, "COMPLETE");
  assert.equal(agwPub.estimate.monthly_total, 339.158);
});

test("validateEstimate honors request_snapshot.budget_tier=portfolio and fetchRetailEvidence emits historical-import hint on prior direct collision", async (t) => {
  const { dir, contractsDir, metaDir } = makeTempWorkspace(t);
  const { validateEstimate } = await import("../scripts/cost-estimate.mjs");
  const now = new Date().toISOString();

  // 1. Top-level budget_tier omitted, request_snapshot.budget_tier === "portfolio": 21 requests must NOT fail 20-request ceiling
  const check = validateEstimate(
    {
      schema_version: "cost-estimate-v2",
      purpose: "monthly-estimate",
      status: "FAILED",
      project_name: "demo",
      region: "swedencentral",
      currency: "USD",
      monthly_total: null,
      yearly_total: null,
      request_snapshot: { budget_tier: "portfolio" },
      resources: [],
      optimization_notes: [],
      savings_status: "NOT_APPLICABLE",
      savings_reason: "test",
      eligible_strategies: [],
      data_source: "Azure MCP pricing_get",
      queried_at: now,
      confidence: "Low",
      unresolved_items: ["test"],
      mcp_calls_used: 13,
      direct_api_calls_used: 8,
      budget_exceeded: false,
    },
    { cwd: dir, legacyAudit: true },
  );
  assert.equal(
    check.errors.some((e) => /exceed ceiling of 20/i.test(e)),
    false,
    JSON.stringify(check.errors),
  );

  // 2. Prior completed direct fallback under req1 -> req2 reservation collision emits explicit historical-import hint
  const { reqPath: req1, outPath: out1 } = writeRequest(metaDir, contractsDir, {
    budget_tier: "portfolio",
    resource_list: [
      { name: "app", service_name: "Azure App Service", sku: "P0v3", region: "swedencentral", quantity: 1 },
    ],
  });
  const qApp = {
    serviceName: "Azure App Service",
    armRegionName: "swedencentral",
    currencyCode: "USD",
    priceType: "Consumption",
  };
  const prep1 = executePricingQueryBatch({
    requestPath: req1,
    outputPath: out1,
    items: [{ callId: "q1-empty", query: qApp }],
    cwd: dir,
  });
  const eventsDir = path.join(dir, "events-hist");
  writeEventsJsonl(eventsDir, [
    {
      type: "tool.execution_start",
      timestamp: now,
      data: {
        toolCallId: "nat-h1",
        toolName: "apex-azure-mcp-pricing",
        arguments: { command: "pricing_get", parameters: prep1.prepared[0].dispatch_parameters },
      },
    },
    {
      type: "tool.execution_complete",
      timestamp: now,
      data: { toolCallId: "nat-h1", result: { content: JSON.stringify({ status: 200, results: { prices: [] } }) } },
    },
  ]);
  const cap1 = captureMcpResponsesBatch({
    output: out1,
    events_dir: eventsDir,
    items: [{ call_id: "q1-empty", native_call_id: "nat-h1", query: qApp }],
    cwd: dir,
  });
  assert.equal(cap1.ok, true);
  const ev1Rel = (cap1.captured[0].evidence_path ?? cap1.captured[0].evidence?.evidence_path).replaceAll("\\", "/");
  const fb1Out = path.join(contractsDir, "pricing-evidence", "fb1.json");
  const mockRetailPage = JSON.stringify({
    BillingCurrency: "USD",
    CustomerEntityId: "Default",
    CustomerEntityType: "Retail",
    Items: [
      {
        currencyCode: "USD",
        tierMinimumUnits: 0,
        retailPrice: 0.08,
        unitPrice: 0.08,
        armRegionName: "swedencentral",
        location: "SE Central",
        effectiveStartDate: "2024-01-01T00:00:00Z",
        meterId: "m-1",
        meterName: "P0 v3 App",
        productId: "p-1",
        skuId: "s-1",
        productName: "Azure App Service Premium v3 Plan - Linux",
        skuName: "P0v3",
        serviceName: "Azure App Service",
        serviceId: "svc-1",
        serviceFamily: "Compute",
        unitOfMeasure: "1 Hour",
        type: "Consumption",
        isPrimaryMeterRegion: true,
        armSkuName: "P0v3",
      },
    ],
    NextPageLink: null,
    Count: 1,
  });
  const fb1Res = await fetchRetailEvidence(
    {
      query: qApp,
      budget_tier: "portfolio",
      remaining_requests: 50,
      output_path: fb1Out,
      mcp_failure: { kind: "empty_result", recorded_at: now, attempts: [{ evidence_path: ev1Rel }] },
    },
    async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from(mockRetailPage, "utf8") }),
    { cwd: dir },
  );
  assert.equal(fb1Res.status, "COMPLETE");

  // Second request with modified lines -> different request_binding_path, same direct query_hash
  const req2 = path.join(metaDir, "02-cost-estimate-request-r2.json");
  const out2 = path.join(contractsDir, "02-cost-estimate-r2.json");
  fs.writeFileSync(
    req2,
    JSON.stringify({
      project_name: "demo",
      region: "swedencentral",
      currency: "USD",
      budget_tier: "portfolio",
      output_path: "agent-output/demo/contracts/02-cost-estimate-r2.json",
      resource_list: [
        { name: "app", service_name: "Azure App Service", sku: "P0v3", region: "swedencentral", quantity: 2 },
      ],
    }),
    "utf8",
  );
  const q2 = {
    ...qApp,
    filter: "serviceName eq 'Azure App Service' and armRegionName eq 'swedencentral'",
  };
  const prep2 = executePricingQueryBatch({
    requestPath: req2,
    outputPath: out2,
    items: [{ callId: "q2-empty", query: q2 }],
    cwd: dir,
  });
  const now2 = new Date().toISOString();
  writeEventsJsonl(eventsDir, [
    {
      type: "tool.execution_start",
      timestamp: now2,
      data: {
        toolCallId: "nat-h2",
        toolName: "apex-azure-mcp-pricing",
        arguments: { command: "pricing_get", parameters: prep2.prepared[0].dispatch_parameters },
      },
    },
    {
      type: "tool.execution_complete",
      timestamp: now2,
      data: { toolCallId: "nat-h2", result: { content: JSON.stringify({ status: 200, results: { prices: [] } }) } },
    },
  ]);
  const cap2 = captureMcpResponsesBatch({
    output: out2,
    events_dir: eventsDir,
    items: [{ call_id: "q2-empty", native_call_id: "nat-h2", query: q2 }],
    cwd: dir,
  });
  assert.equal(cap2.ok, true);
  const ev2Rel = (cap2.captured[0].evidence_path ?? cap2.captured[0].evidence?.evidence_path).replaceAll("\\", "/");
  const fb2Out = path.join(contractsDir, "pricing-evidence", "fb2.json");

  await assert.rejects(
    () =>
      fetchRetailEvidence(
        {
          query: qApp,
          budget_tier: "portfolio",
          remaining_requests: 40,
          output_path: fb2Out,
          mcp_failure: {
            kind: "empty_result",
            recorded_at: new Date().toISOString(),
            attempts: [{ evidence_path: ev2Rel }],
          },
        },
        async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from(mockRetailPage, "utf8") }),
        { cwd: dir },
      ),
    (err) =>
      /with provenance: "historical-import"/i.test(err.message) &&
      err.result?.failure?.code === "PRIOR_DIRECT_EVIDENCE_EXISTS" &&
      Boolean(err.result?.failure?.prior_call_id) &&
      err.result?.failure?.prior_evidence_path?.endsWith("fb1.json"),
  );

  // 3. Same-input versioned retry (only output_path changed) recommends direct reuse WITHOUT historical-import
  const req3 = path.join(metaDir, "02-cost-estimate-request-r3.json");
  const out3 = path.join(contractsDir, "02-cost-estimate-r3.json");
  const req1Obj = JSON.parse(fs.readFileSync(req1, "utf8"));
  fs.writeFileSync(req3, JSON.stringify({ ...req1Obj, output_path: "agent-output/demo/contracts/02-cost-estimate-r3.json" }), "utf8");
  const q3 = {
    ...qApp,
    filter: "serviceName eq 'Azure App Service' and armRegionName eq 'swedencentral' and priceType eq 'Consumption'",
  };
  const prep3 = executePricingQueryBatch({
    requestPath: req3,
    outputPath: out3,
    items: [{ callId: "q3-empty", query: q3 }],
    cwd: dir,
  });
  const now3 = new Date().toISOString();
  writeEventsJsonl(eventsDir, [
    {
      type: "tool.execution_start",
      timestamp: now3,
      data: {
        toolCallId: "nat-h3",
        toolName: "apex-azure-mcp-pricing",
        arguments: { command: "pricing_get", parameters: prep3.prepared[0].dispatch_parameters },
      },
    },
    {
      type: "tool.execution_complete",
      timestamp: now3,
      data: { toolCallId: "nat-h3", result: { content: JSON.stringify({ status: 200, results: { prices: [] } }) } },
    },
  ]);
  const cap3 = captureMcpResponsesBatch({
    output: out3,
    events_dir: eventsDir,
    items: [{ call_id: "q3-empty", native_call_id: "nat-h3", query: q3 }],
    cwd: dir,
  });
  assert.equal(cap3.ok, true);
  const ev3Rel = (cap3.captured[0].evidence_path ?? cap3.captured[0].evidence?.evidence_path).replaceAll("\\", "/");
  const fb3Out = path.join(contractsDir, "pricing-evidence", "fb3.json");

  await assert.rejects(
    () =>
      fetchRetailEvidence(
        {
          query: qApp,
          budget_tier: "portfolio",
          remaining_requests: 35,
          output_path: fb3Out,
          mcp_failure: {
            kind: "empty_result",
            recorded_at: new Date().toISOString(),
            attempts: [{ evidence_path: ev3Rel }],
          },
        },
        async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from(mockRetailPage, "utf8") }),
        { cwd: dir },
      ),
    (err) =>
      /without provenance: "historical-import"/i.test(err.message) &&
      err.result?.failure?.code === "PRIOR_DIRECT_EVIDENCE_EXISTS" &&
      err.result?.failure?.prior_evidence_path?.endsWith("fb1.json"),
  );

  // 4. Standalone CLI main() forwards diagnostic, prior_call_id, and prior_evidence_path
  const { main: fetchMain } = await import("../scripts/fetch-retail-price-evidence.mjs");
  const cliReqPath = path.join(contractsDir, "pricing-evidence", "fb3-cli-req.json");
  const cliOutPath = path.join(contractsDir, "pricing-evidence", "fb3-cli-out.json");
  fs.writeFileSync(
    cliReqPath,
    JSON.stringify({
      query: qApp,
      budget_tier: "portfolio",
      remaining_requests: 35,
      output_path: cliOutPath,
      mcp_failure: { kind: "empty_result", recorded_at: new Date().toISOString(), attempts: [{ evidence_path: ev3Rel }] },
    }),
    "utf8",
  );
  const origErr = console.error;
  const origCwd = process.cwd();
  let cliStderr = "";
  console.error = (msg) => {
    cliStderr += String(msg);
  };
  try {
    process.chdir(dir);
    const code = await fetchMain(["--request", cliReqPath, "--output", cliOutPath]);
    assert.equal(code, 1);
  } finally {
    process.chdir(origCwd);
    console.error = origErr;
  }
  const cliJson = JSON.parse(cliStderr);
  assert.equal(cliJson.code, "PRIOR_DIRECT_EVIDENCE_EXISTS");
  assert.ok(cliJson.prior_call_id);
  assert.ok(cliJson.prior_evidence_path?.endsWith("fb1.json"));
  assert.match(cliJson.diagnostic, /without provenance: "historical-import"/i);

  // 5. If no COMPLETE bundle exists on disk, do NOT emit PRIOR_DIRECT_EVIDENCE_EXISTS
  fs.unlinkSync(fb1Out);
  const fb4Out = path.join(contractsDir, "pricing-evidence", "fb4.json");
  await assert.rejects(
    () =>
      fetchRetailEvidence(
        {
          query: qApp,
          budget_tier: "portfolio",
          remaining_requests: 35,
          output_path: fb4Out,
          mcp_failure: {
            kind: "empty_result",
            recorded_at: new Date().toISOString(),
            attempts: [{ evidence_path: ev3Rel }],
          },
        },
        async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from(mockRetailPage, "utf8") }),
        { cwd: dir },
      ),
    (err) => err.result?.failure?.code === "RETAIL_EVIDENCE_FAILED" && !err.result?.failure?.prior_evidence_path,
  );
});

test("skuMatchesNative maps Application Gateway v2 and Cosmos DB Serverless catalog SKUs without overmatching", async () => {
  const { skuMatchesNative } = await import("../scripts/cost-estimate.mjs");

  // Application Gateway WAF_v2 / Standard_v2 / Basic_v2
  assert.equal(
    skuMatchesNative(
      "WAF_v2",
      { serviceName: "Application Gateway", productName: "Application Gateway WAF v2", skuName: "Standard", armSkuName: "" },
      "Application Gateway",
    ),
    true,
  );
  assert.equal(
    skuMatchesNative(
      "WAF_v2",
      { serviceName: "Application Gateway", productName: "Application Gateway WAF v2 - Discounted", skuName: "Standard", armSkuName: "Standard" },
      "Application Gateway",
    ),
    false,
  );
  assert.equal(
    skuMatchesNative(
      "WAF_v2",
      { serviceName: "Application Gateway", productName: "Application Gateway Standard v2", skuName: "Standard", armSkuName: "" },
      "Application Gateway",
    ),
    false,
  );
  assert.equal(
    skuMatchesNative(
      "Standard_v2",
      { serviceName: "Application Gateway", productName: "Application Gateway Standard v2", skuName: "Standard", armSkuName: "" },
      "Application Gateway",
    ),
    true,
  );
  assert.equal(
    skuMatchesNative(
      "Basic_v2",
      { serviceName: "Application Gateway", productName: "Application Gateway Basic v2", skuName: "Basic", armSkuName: "" },
      "Application Gateway",
    ),
    true,
  );

  // Azure Cosmos DB Serverless (RU + Data Stored)
  assert.equal(
    skuMatchesNative(
      "Serverless",
      { serviceName: "Azure Cosmos DB", productName: "Azure Cosmos DB serverless", skuName: "RUs", armSkuName: "", meterName: "1M RUs" },
      "Cosmos DB",
    ),
    true,
  );
  assert.equal(
    skuMatchesNative(
      "Serverless",
      { serviceName: "Azure Cosmos DB", productName: "Azure Cosmos DB", skuName: "RUs", armSkuName: "", meterName: "Data Stored" },
      "Cosmos DB",
    ),
    true,
  );
  assert.equal(
    skuMatchesNative(
      "Serverless",
      { serviceName: "Azure Cosmos DB", productName: "Azure Cosmos DB", skuName: "RUs", armSkuName: "", meterName: "100 RU/s" },
      "Cosmos DB",
    ),
    false,
  );
});
