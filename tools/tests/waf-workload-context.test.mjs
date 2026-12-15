import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadValidator } from "../scripts/_lib/ajv-validator.mjs";
import { computeWafScores, validateWafChecks, verifyWafScores } from "../scripts/assessment-waf-scores.mjs";
import { exportWafReviewCsv, parseCsv } from "../scripts/export-waf-review-csv.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SESSION_SCHEMA_PATH = path.join(REPO_ROOT, "tools", "schemas", "session-state.schema.json");
const WAF_CHECKS_SCHEMA_PATH = path.join(REPO_ROOT, "tools", "schemas", "assessment-waf-checks.schema.json");

test("assessmentWorkloadContext $defs compiles in AJV and matches across session-state and waf-checks schemas", () => {
  const sessionSchema = JSON.parse(fs.readFileSync(SESSION_SCHEMA_PATH, "utf8"));
  const wafChecksSchema = JSON.parse(fs.readFileSync(WAF_CHECKS_SCHEMA_PATH, "utf8"));

  assert.ok(sessionSchema.$defs?.assessmentWorkloadContext, "session-state.schema.json missing assessmentWorkloadContext");
  assert.ok(wafChecksSchema.$defs?.assessmentWorkloadContext, "assessment-waf-checks.schema.json missing assessmentWorkloadContext");
  assert.deepEqual(
    wafChecksSchema.$defs.assessmentWorkloadContext,
    sessionSchema.$defs.assessmentWorkloadContext,
    "assessmentWorkloadContext $defs drifted between session-state.schema.json and assessment-waf-checks.schema.json",
  );

  // Both schemas must compile cleanly via the single-file AJV loader.
  assert.equal(typeof loadValidator(SESSION_SCHEMA_PATH), "function");
  assert.equal(typeof loadValidator(WAF_CHECKS_SCHEMA_PATH), "function");
});

test("waf-checks with workload_context and context_basis validates and computes exact scores", () => {
  const checksDoc = {
    schema_version: "assessment-waf-checks-v1",
    project: "ctx-lab-sample",
    as_of: "2026-12-15T10:00:00.000Z",
    workload_context: {
      environment_tier: "lab_poc",
      lifecycle: "ephemeral",
      expected_lifespan_months: 2,
      criticality: "low",
      operating_schedule: "business_hours",
      data_sensitivity: "internal",
      accepted_tradeoffs: ["single-instance compute", "no 1-3yr commitments"],
    },
    checks: [
      {
        id: "CO-01",
        pillar: "Cost Optimization",
        state: "not_applicable",
        check: "1-year Reserved Instance or Savings Plan commitment",
        evidence: "_meta/advisor-defender-evidence.json",
        waf_code: "CO:05",
        context_basis: "workload_context.lifecycle=ephemeral (2 months) makes 1-3yr commitments inapplicable",
      },
      {
        id: "CO-02",
        pillar: "Cost Optimization",
        state: "passed",
        check: "Monthly cost budget configured",
        evidence: "_meta/controls-evidence.json",
        waf_code: "CO:04",
      },
      {
        id: "CO-03",
        pillar: "Cost Optimization",
        state: "passed",
        check: "No orphaned disks or unassociated public IPs",
        evidence: "_meta/quick-wins.json",
        waf_code: "CO:07",
      },
      {
        id: "RE-01",
        pillar: "Reliability",
        state: "intentional_tradeoff",
        check: "Single-instance App Service Plan without zone redundancy",
        evidence: "_meta/controls-evidence.json",
        waf_code: "RE:05",
        context_basis: "workload_context.environment_tier=lab_poc with accepted single-instance trade-off",
      },
      {
        id: "RE-02",
        pillar: "Reliability",
        state: "passed",
        check: "Automated SQL backups enabled",
        evidence: "_meta/diagnostics-recovery-evidence.json",
        waf_code: "RE:09",
      },
    ],
  };

  validateWafChecks(checksDoc);
  const scores = computeWafScores(checksDoc);
  verifyWafScores(checksDoc, scores);

  const costPillar = scores.pillars.find((p) => p.pillar === "Cost Optimization");
  assert.equal(costPillar.status, "scored");
  assert.equal(costPillar.score, 10); // not_applicable CO-01 excluded from denominator
  assert.equal(costPillar.passed_checks, 2);
  assert.equal(costPillar.risk_checks, 0);

  const relPillar = scores.pillars.find((p) => p.pillar === "Reliability");
  assert.equal(relPillar.status, "scored");
  assert.equal(relPillar.score, 7.5); // (1.0 + 0.5) / 2 * 10 = 7.5
  assert.equal(relPillar.intentional_tradeoff_checks, 1);

  // Invalid workload_context must be rejected by schema validation.
  assert.throws(
    () =>
      validateWafChecks({
        ...checksDoc,
        workload_context: { environment_tier: "not-a-valid-tier" },
      }),
    /Invalid waf-checks\.json/,
  );
});

test("export-waf-review-csv appends context_basis into Note when present", () => {
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "apex-waf-csv-ctx-")));
  const metaDir = path.join(tmpDir, "_meta");
  fs.mkdirSync(metaDir, { recursive: true });
  fs.writeFileSync(
    path.join(metaDir, "waf-checks.json"),
    JSON.stringify(
      {
        schema_version: "assessment-waf-checks-v1",
        project: "csv-ctx-sample",
        as_of: "2026-12-15T10:00:00.000Z",
        checks: [
          {
            id: "SE-01",
            pillar: "Security",
            state: "risk",
            check: "Public RDP port 3389 open to Internet",
            evidence: "_meta/scalar-topology.json",
            waf_code: "SE:06",
            context_basis: "Baseline security floor enforced regardless of lab_poc tier",
            notes: "Restrict NSG source prefix.",
          },
          {
            id: "SE-02",
            pillar: "Security",
            state: "passed",
            check: "HTTPS enforced",
            evidence: "_meta/controls-evidence.json",
            waf_code: "SE:07",
          },
        ],
      },
      null,
      2,
    ),
  );

  const { csv } = exportWafReviewCsv({ projectDir: tmpDir });
  const rows = parseCsv(csv);
  const seRow = rows.find((r) => r[1] === "SE-01 - Public RDP port 3389 open to Internet");
  assert.ok(seRow, "Expected SE-01 recommendation row in CSV export");
  assert.match(seRow[9], /Context basis: Baseline security floor enforced regardless of lab_poc tier/);
  assert.match(seRow[9], /Restrict NSG source prefix\./);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
