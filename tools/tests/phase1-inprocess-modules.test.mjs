import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const RUNTIME_MODULES = [
  "../scripts/validate-challenger-findings.mjs",
  "../scripts/evaluate-risk-authorization.mjs",
  "../scripts/record-review.mjs",
  "../scripts/cost-estimate.mjs",
  "../scripts/requirements-discovery.mjs",
  "../scripts/render-sku-manifest-md.mjs",
  "../scripts/derive-sku-allowlist.mjs",
  "../scripts/validate-iac-handoff.mjs",
  "../scripts/assessment-cost.mjs",
  "../scripts/assessment-action-register.mjs",
  "../scripts/validate-challenge-findings-decisions.mjs",
  "../scripts/check-h2-order.mjs",
  "../scripts/validate-iac-contract.mjs",
  "../scripts/validate-iac-contract-consistency.mjs",
  "../scripts/validate-policy-property-map.mjs",
  "../scripts/format-bicep-tree.mjs",
];

test("all 16 Phase 1 runtime modules import cleanly in-process from an arbitrary non-repo cwd", async () => {
  const originalCwd = process.cwd();
  const foreignCwd = fs.mkdtempSync(path.join(os.tmpdir(), "apex-foreign-cwd-"));
  try {
    process.chdir(foreignCwd);
    for (const modPath of RUNTIME_MODULES) {
      const mod = await import(modPath);
      assert.ok(mod && typeof mod === "object", `Expected module object for ${modPath}`);
    }
  } finally {
    process.chdir(originalCwd);
    fs.rmSync(foreignCwd, { recursive: true, force: true });
  }
});

test("in-process runtime helpers operate against an injected brownfield workspaceRoot", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "apex-phase1-brownfield-"));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  const projDir = path.join(ws, "agent-output", "demo");
  fs.mkdirSync(path.join(projDir, "contracts"), { recursive: true });

  // 1. check-h2-order in-process
  const { checkH2Order } = await import("../scripts/check-h2-order.mjs");
  const reqFile = path.join(projDir, "01-requirements.md");
  fs.writeFileSync(reqFile, "# Requirements\n\n## Wrong Heading\n", "utf8");
  const h2Res = checkH2Order({ project: "demo", artifact: "01-requirements.md", root: ws });
  assert.equal(h2Res.status, "MISMATCH");
  assert.equal(h2Res.exitCode, 1);

  // 2. derive-sku-allowlist in-process (pure projection + processProject with injected root)
  const { deriveProjection, runDeriveSkuAllowlist } = await import("../scripts/derive-sku-allowlist.mjs");
  const gov = {
    policies: [
      {
        effect: "Deny",
        resource_type: "Microsoft.Storage/storageAccounts",
        property_path: "Microsoft.Storage/storageAccounts/sku.name",
        allowed_values: ["Standard_GRS", "Standard_ZRS"],
      },
    ],
  };
  const proj = deriveProjection(gov);
  assert.ok(proj === null || typeof proj === "object");
  const allowlistRes = runDeriveSkuAllowlist({ project: "demo", root: ws, quiet: true });
  assert.equal(allowlistRes.mutated, 0);

  // 3. validate-iac-contract / consistency / policy-property-map / handoff with injected empty workspace
  const { validateIacContracts } = await import("../scripts/validate-iac-contract.mjs");
  const { validateIacContractConsistency } = await import("../scripts/validate-iac-contract-consistency.mjs");
  const { validatePolicyPropertyMaps } = await import("../scripts/validate-policy-property-map.mjs");
  const { validateIacHandoffs } = await import("../scripts/validate-iac-handoff.mjs");
  const { validateDecisionSidecars } = await import("../scripts/validate-challenge-findings-decisions.mjs");

  assert.equal(validateIacContracts({ root: ws }).ok, true);
  assert.equal(validateIacContractConsistency({ root: ws }).ok, true);
  assert.equal(validatePolicyPropertyMaps({ root: ws }).ok, true);
  assert.equal(validateIacHandoffs({ root: ws }).ok, true);
  assert.equal(validateDecisionSidecars({ all: true, root: ws, quiet: true }).ok, true);

  // 4. format-bicep-tree handles empty directory and missing directory cleanly without bash
  const { formatBicepTree } = await import("../scripts/format-bicep-tree.mjs");
  const emptyBicepDir = path.join(ws, "infra", "bicep", "demo");
  fs.mkdirSync(emptyBicepDir, { recursive: true });
  const fmtEmpty = formatBicepTree({ projectDir: emptyBicepDir, workspaceRoot: ws, check: true });
  assert.equal(fmtEmpty.ok, true);
  assert.equal(fmtEmpty.fileCount, 0);

  // 5. cost-estimate imports renderManifest in-process (no spawnSync)
  const costSource = fs.readFileSync(new URL("../scripts/cost-estimate.mjs", import.meta.url), "utf8");
  assert.ok(!costSource.includes("spawnSync"), "cost-estimate.mjs must not use spawnSync");
});

test("record-review tolerates trailing instructions after APEX_REVIEW_FILE JSON and whitespace-split hex SHAs", async () => {
  const { parseReviewEnvelopeHeader, normalizeReviewDoc } = await import("../scripts/record-review.mjs");

  const withTrailing =
    'APEX_REVIEW_FILE\r\n{"request_id":"req-1","project_name":"demo","step":"1","review_depth":"default","request_path":"agent-output/demo/_meta/req.json","request_sha256":"' +
    "a".repeat(64) +
    '"}\n\nReturn raw JSON only.';
  const parsed = parseReviewEnvelopeHeader(withTrailing);
  assert.equal(parsed?.kind, "file");
  assert.equal(parsed?.payload?.request_id, "req-1");

  const badPrompt = "Please review this file:\n{}";
  assert.equal(parseReviewEnvelopeHeader(badPrompt), null);

  const sha = "e516d411c2cd96941464eda8c85a028cb9c3fa546ef790e7ffed3d932b359bfa";
  const doc = {
    challenged_artifact: "agent-output/demo/01-requirements.md",
    cache_inputs: {
      artifact_sha: `${sha.slice(0, 63)} ${sha.slice(63)}`,
      artifact_hash: `${sha.slice(0, 32)}\n${sha.slice(32)}`,
    },
    supporting_inputs: [{ path: "agent-output/demo/_meta/a.json", sha256: `${sha.slice(0, 10)} ${sha.slice(10)}` }],
    findings: [],
  };
  normalizeReviewDoc(doc, { artifact_path: "agent-output/demo/01-requirements.md" }, process.cwd());
  assert.equal(doc.cache_inputs.artifact_sha, sha);
  assert.equal(doc.cache_inputs.artifact_hash, sha);
  assert.equal(doc.supporting_inputs[0].sha256, sha);

  // Non-hex or wrong-length strings must NOT be mutated into valid SHAs
  const badDoc = {
    challenged_artifact: "agent-output/demo/01-requirements.md",
    cache_inputs: { artifact_sha: "not a sha" },
    findings: [],
  };
  normalizeReviewDoc(badDoc, { artifact_path: "agent-output/demo/01-requirements.md" }, process.cwd());
  assert.equal(badDoc.cache_inputs.artifact_sha, "not a sha");
});

test("renderHandoff selects deployment-complete gate for unnumbered As-Built owner (blocked and authorized)", async () => {
  const { renderHandoff } = await import("../scripts/render-session-handoff.mjs");
  const baseView = {
    project: "demo",
    session: {
      steps: { 1: { status: "complete" }, 6: { status: "complete" }, 7: { status: "pending" } },
      effective_reviews: {},
      risk_authorizations: {},
      gate_readiness: {
        "plan-complete": { status: "ready" },
        "deployment-complete": { status: "blocked", error: "Deployment not verified" },
      },
    },
  };
  assert.throws(
    () => renderHandoff(baseView, { owner: "As-Built", operation: "generate as-built docs" }),
    /Requested deployment-complete gate is blocked/i,
  );
  const readyView = structuredClone(baseView);
  readyView.session.gate_readiness["deployment-complete"] = { status: "ready" };
  const rendered = renderHandoff(readyView, { owner: "As-Built", operation: "generate as-built docs" });
  assert.match(rendered, /Next owner: As-Built/);
});

test("record-review parseReviewJson resolves self-corrected malformed draft but still rejects two complete review objects", async () => {
  const { parseReviewJson } = await import("../scripts/record-review.mjs");
  const completeReview = {
    schema_version: "1.0",
    challenged_artifact: "agent-output/bicep-canary/02-architecture-assessment.md",
    artifact_type: "architecture",
    review_focus: "comprehensive",
    pass_number: 1,
    overall_assessment: "APPROVED",
    risk_level: "low",
    findings: [],
    cache_inputs: { artifact_sha: "a".repeat(64) },
  };
  const malformedDraft = {
    schema_version: "1.0",
    challenged_artifact: "agent-output/bicep-canary/02-architecture-assessment.md",
    artifact_type: "architecture",
    review_focus: "comprehensive",
    pass_number: 1,
    overall_assessment: "APPROVED",
    risk_level: "low",
    findings: [],
    " cache_inputs": null,
  };
  const selfCorrected = `${JSON.stringify(malformedDraft)}\n\nCorrection: that last key was malformed. The corrected, complete object follows.\n\n${JSON.stringify(completeReview)}`;
  assert.deepEqual(parseReviewJson(selfCorrected), completeReview);

  const conflictingSecond = { ...completeReview, overall_assessment: "NEEDS_REVISION" };
  const ambiguous = `${JSON.stringify(completeReview)}\n\n${JSON.stringify(conflictingSecond)}`;
  assert.throws(
    () => parseReviewJson(ambiguous),
    /Final response must contain one unambiguous JSON review object/,
  );

  // BLOCKED and cache_inputs-omitting reviews are valid complete forms: must not be silently dropped
  const blockedReview = { ...completeReview, overall_assessment: "BLOCKED" };
  assert.throws(
    () => parseReviewJson(`${JSON.stringify(blockedReview)}\n\n${JSON.stringify(completeReview)}`),
    /Final response must contain one unambiguous JSON review object/,
  );
  const { cache_inputs: _omitted, ...cacheOmittingReview } = completeReview;
  assert.throws(
    () => parseReviewJson(`${JSON.stringify({ ...cacheOmittingReview, overall_assessment: "NEEDS_REVISION" })}\n\n${JSON.stringify(completeReview)}`),
    /Final response must contain one unambiguous JSON review object/,
  );
  // Malformed draft followed by valid cache_inputs-omitting correction recovers cleanly
  assert.deepEqual(
    parseReviewJson(`${JSON.stringify(malformedDraft)}\n\nCorrection:\n\n${JSON.stringify(cacheOmittingReview)}`),
    cacheOmittingReview,
  );
});

