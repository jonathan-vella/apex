import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { renderAssessmentActionRegister } from "../../scripts/assessment-action-register.mjs";
import { buildCostRequest, normalizeCostCollection } from "../../scripts/assessment-cost.mjs";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function writeEvidence(root, rel, payload) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  fs.writeFileSync(full, text, "utf8");
  return sha256(Buffer.from(text, "utf8"));
}

function buildFixture(root, { asOf, finance, reporting }) {
  const wafRel = "evidence/waf.json";
  const wafSha = writeEvidence(root, wafRel, {
    findings: [{ id: "F-001", pillars: ["Security"], title: "Enable private endpoint for storage", severity: "High" }],
    no_recurring_changes: [
      { action_id: "ACT-001", rationale: "Configuration hardening with no recurring Azure cost delta." },
    ],
  });

  const evidence_refs = [
    { id: "ev-waf", path: wafRel, sha256: wafSha, collected_at: asOf, kind: "waf" },
  ];
  const bases = [
    {
      id: "basis-unpriced",
      source_type: "unpriced",
      currency: null,
      period: "N/A",
      normalization: "none",
      cost_view: null,
      tax: "excluded",
      licensing: "n/a",
      region: "swedencentral",
      assumptions: ["Unquantified synthetic fixture action."],
    },
  ];
  const resources = [];
  let actionFinance = {
    kind: "unquantified",
    basis_id: "basis-unpriced",
    rationale: "Synthetic unquantified recommendation; no customer costs inferred.",
    assumptions: ["Authorized billing and sizing evidence unavailable."],
    confidence: "Unknown",
    missing_inputs: ["Authorized billing and sizing evidence unavailable."],
    ledger: [],
  };

  if (finance) {
    const scope = reporting?.scope || "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/fixture";
    const scopes = Array.isArray(reporting?.scopes) ? reporting.scopes : [scope];
    const currency = reporting?.currency || "USD";
    const costType = reporting?.cost_type || "ActualCost";
    const metric = reporting?.metric || "PreTaxCost";
    const groupBy = reporting?.group_by || ["ServiceName", "ResourceId"];
    const rawPeriods = Array.isArray(reporting?.periods) && reporting.periods.length > 0
      ? reporting.periods
      : [{ id: "previous_month", kind: "closed_month", from: "2026-10-01", to: "2026-10-31" }];
    const periods = rawPeriods.map((p) => ({ ...p, kind: p.kind || "closed_month" }));
    const p0 = periods[0];
    const resourceId = `${scopes[0]}/providers/Microsoft.Web/serverfarms/plan-fixture`;

    const actualReq = {
      id: `scope1-${p0.id}`,
      scope: scopes[0],
      operation: p0.kind === "forecast" ? "forecast" : "query",
      period: p0,
      cost_type: costType,
      metric,
      granularity: "Daily",
      group_by: p0.kind === "forecast" ? [] : groupBy,
      ...(reporting?.currency ? { expected_currency: reporting.currency } : {}),
    };
    const { request_path: reqPath } = buildCostRequest(actualReq, { approvedScopes: scopes, asOf });

    const actualCollectionObj = {
      source: "azure-cost-management",
      collected_at: asOf,
      request: actualReq,
      pages: [
        {
          request_path: reqPath,
          status_code: 200,
          body: {
            properties: {
              columns: [
                { name: metric, type: "Number" },
                { name: "UsageDate", type: "Number" },
                ...groupBy.map((name) => ({ name, type: "String" })),
                { name: "Currency", type: "String" },
              ],
              rows: [
                [
                  100,
                  Number(p0.from.slice(0, 10).replaceAll("-", "")),
                  ...groupBy.map((name) => (name === "ResourceId" ? resourceId : "Azure App Service")),
                  currency,
                ],
              ],
              nextLink: null,
            },
          },
        },
      ],
    };
    const actualCollectionRel = "evidence/actual-collection.json";
    const actualCollectionSha = writeEvidence(root, actualCollectionRel, actualCollectionObj);
    const actualProvenance = {
      path: actualCollectionRel,
      sha256: actualCollectionSha,
      collected_at: asOf,
      source: "azure-cost-management",
    };
    const normalizedEvidence = normalizeCostCollection(actualCollectionObj, {
      approvedScopes: scopes,
      asOf,
      provenance: actualProvenance,
    });

    const advisorObservedRel = "evidence/advisor-observed.json";
    const advisorObservedSha = writeEvidence(root, advisorObservedRel, {
      source: "azure-monitor-utilization",
      collected_at: asOf,
      scope: actualReq.scope,
      observations: [{ resource_id: resourceId, data: { cpu_p95_pct: 12 } }],
    });

    const advisorSavingRel = "evidence/advisor-saving.json";
    const advisorSavingSha = writeEvidence(root, advisorSavingRel, {
      source: "azure-advisor",
      collected_at: asOf,
      scope: actualReq.scope,
      period: actualReq.period,
      cost_type: actualReq.cost_type,
      metric: actualReq.metric,
      currency,
      resource_ids: [resourceId],
      reduction_fraction: "0.25",
      method: "baseline_fraction",
      basis: {
        rationale: "Observed P95 CPU utilization of 12% supports 25% SKU reduction.",
        evidence_refs: [
          {
            path: advisorObservedRel,
            sha256: advisorObservedSha,
            collected_at: asOf,
            source: "azure-monitor-utilization",
          },
        ],
      },
    });

    const costRel = "contracts/03-cost-management.json";
    const costSha = writeEvidence(root, costRel, {
      schema_version: "1.0",
      as_of: reporting?.as_of || asOf,
      generated_at: asOf,
      status: "complete",
      scopes,
      periods,
      evidence: [normalizedEvidence],
      estimates: [],
      opportunities: [
        {
          id: "OPP-001",
          description: "Right-size underutilized App Service plan based on Advisor and utilization evidence.",
          baseline_evidence_id: actualReq.id,
          resource_ids: [resourceId],
          currency,
          reduction_fraction: "0.25",
          amount: "25",
          method: "baseline_fraction",
          provenance: {
            path: advisorSavingRel,
            sha256: advisorSavingSha,
            collected_at: asOf,
            source: "azure-advisor",
          },
        },
      ],
      exclusions: [],
      allocation_notes: ["Synthetic closed-month actual billing and Advisor savings fixture."],
      gaps: [],
    });

    const inventoryRel = "evidence/inventory.json";
    const inventorySha = writeEvidence(root, inventoryRel, {
      resources: [
        { id: resourceId, name: "plan-fixture", type: "Microsoft.Web/serverfarms", count: 1 },
      ],
    });
    evidence_refs.push(
      { id: "ev-inv", path: inventoryRel, sha256: inventorySha, collected_at: asOf, kind: "inventory" },
      { id: "ev-cost", path: costRel, sha256: costSha, collected_at: asOf, kind: "cost" },
    );
    resources.push({
      id: resourceId,
      name: "plan-fixture",
      type: "Microsoft.Web/serverfarms",
      count: 1,
      evidence_id: "ev-inv",
      locator: "/resources/0",
    });
    bases.push({
      id: "basis-actual",
      source_type: "actual_closed_month",
      currency,
      period: `${p0.from}/${p0.to}`,
      normalization: "closed calendar month",
      cost_view: costType,
      tax: metric,
      licensing: "payg",
      region: "swedencentral",
      assumptions: ["Synthetic closed-month actual cost basis."],
    });
    actionFinance = {
      kind: "savings",
      basis_id: "basis-actual",
      rationale: "Right-sizing underutilized App Service plan saves 25% of observed monthly spend.",
      assumptions: ["Observed utilization supports 25% SKU reduction."],
      confidence: "High",
      opportunity: { evidence_id: "ev-cost", opportunity_id: "OPP-001" },
      ledger: [],
    };
  }

  const data = {
    schema_version: "action-register-v1",
    project: path.basename(root),
    generated_at: asOf,
    as_of: asOf,
    source: "azure",
    scopes: ["/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/fixture"],
    evidence_refs,
    findings: [
      { id: "F-001", evidence_id: "ev-waf", locator: "/findings/0", pillars: ["Security"] },
    ],
    resources,
    bases,
    actions: [
      {
        id: "ACT-001",
        category: "Security and access",
        task: "Disable public network access on storage account",
        pillars: ["Security"],
        finding_ids: ["F-001"],
        resource_ids: resources.map((r) => r.id),
        priority: "High",
        priority_rationale: "Addresses high-severity network exposure finding.",
        impact: "High",
        impact_rationale: "Eliminates public data-plane exposure.",
        effort: "Low",
        effort_rationale: "Single Bicep property update.",
        dependencies: [],
        applicability: finance ? "unconditional" : "unknown",
        status: "Proposed",
        comments: "",
        notes: ["Synthetic assessment action register fixture."],
        target_window: "Week 1",
        window_rationale: "Low effort, high security impact.",
        finance: actionFinance,
      },
    ],
    scenarios: [
      {
        id: "SCN-001",
        name: "Baseline remediation",
        proposed: true,
        conditions: ["Approve security remediation scope."],
        selections: [{ action_id: "ACT-001", included: Boolean(finance), reason: "Core security finding." }],
      },
    ],
    coverage: finance
      ? { status: "assessed", reason: "Synthetic full assessment coverage." }
      : { status: "partial", reason: "Synthetic unquantified recommendation; no customer costs inferred." },
    assumptions: ["Synthetic test fixture generated for apex-recall assessment tests."],
  };

  const inputPath = path.join(root, "contracts", "assessment-action-register.json");
  return {
    data,
    save() {
      fs.mkdirSync(path.dirname(inputPath), { recursive: true });
      fs.writeFileSync(inputPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
      return inputPath;
    },
  };
}

const [root, encodedRequest, asOf, finance, encodedPlan] = process.argv.slice(2);
const request = JSON.parse(encodedRequest);
const reporting = finance && encodedPlan ? { ...JSON.parse(encodedPlan), scopes: request.scope.azure_scopes } : null;
const { data, save } = buildFixture(root, { asOf, finance: Boolean(finance), reporting });
data.source = request.source;
data.scopes = request.scope.azure_scopes;
data.as_of = request.reporting.as_of;
data.generated_at = asOf;
const input = save();
const result = renderAssessmentActionRegister({ root, input, asOf, overwrite: true });
if (!result.valid) throw new Error(result.errors.join("; "));
console.log(JSON.stringify(result));
