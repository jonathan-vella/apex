import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  captureMcpResponse,
  captureMcpResponsesBatch,
  executePricingQueryBatch,
  executePricingQueryLifecycle,
} from "../scripts/cost-estimate.mjs";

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
