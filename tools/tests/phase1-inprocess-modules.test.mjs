import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { sanitizedGitEnv, inspectRepo } from "../scripts/apex-onboard.mjs";
import { executePhysicalCostPlan } from "../scripts/collect-assessment-cost.mjs";
import { globContainedFiles, isWithinRoot } from "../scripts/_lib/workspace-containment.mjs";
import { formatBicepTree } from "../scripts/format-bicep-tree.mjs";
import { validateIacSecurityBaseline } from "../scripts/validate-iac-security-baseline.mjs";

const STAMPER = fileURLToPath(new URL("../scripts/stamp-sku-manifest-commit.mjs", import.meta.url));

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
  const emptyBicepDir = path.join(ws, "infra", "bicep", "demo");
  fs.mkdirSync(emptyBicepDir, { recursive: true });
  const fmtEmpty = formatBicepTree({ projectDir: emptyBicepDir, workspaceRoot: ws, check: true });
  assert.equal(fmtEmpty.ok, true);
  assert.equal(fmtEmpty.fileCount, 0);

  // 5. cost-estimate imports renderManifest in-process (no spawnSync)
  const costSource = fs.readFileSync(new URL("../scripts/cost-estimate.mjs", import.meta.url), "utf8");
  assert.ok(!costSource.includes("spawnSync"), "cost-estimate.mjs must not use spawnSync");
});

test("format-bicep-tree hands Bicep only files inside the project", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apex-fmt-"));
  const previous = process.env.NODE_OPTIONS;
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
    fs.rmSync(base, { recursive: true, force: true });
  });
  const project = path.join(base, "project");
  const outside = path.join(base, "outside");
  fs.mkdirSync(project);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(project, "main.bicep"), "param a string\n");
  fs.writeFileSync(path.join(outside, "external.bicep"), "param b string\n");
  fs.symlinkSync(outside, path.join(project, "linked"), "junction");

  // Node stands in for the Bicep CLI: the preload logs the arguments and exits.
  const log = path.join(base, "calls.json");
  const stub = path.join(base, "stub.cjs");
  fs.writeFileSync(stub, `const args = process.argv.slice(2);
require("fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args.includes("--stdout")) process.stdout.write("param a string\\n");
process.exit(0);`);
  process.env.NODE_OPTIONS = `--require ${JSON.stringify(stub.split(path.sep).join("/"))}`;

  const main = path.join(project, "main.bicep");
  const calls = () => fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(formatBicepTree({ projectDir: project, bicepBin: process.execPath }).ok, true);
  assert.deepEqual(calls(), [[main]]);

  const ugly = path.join(project, "ugly.bicep");
  fs.writeFileSync(ugly, "param   a string\n");
  fs.rmSync(log);
  const checked = formatBicepTree({ projectDir: project, bicepBin: process.execPath, check: true });
  assert.equal(checked.exitCode, 1);
  assert.deepEqual(checked.driftedFiles, ["ugly.bicep"]);
  assert.deepEqual(calls(), [[main, "--stdout"], [ugly, "--stdout"]]);
  assert.equal(fs.readFileSync(ugly, "utf8"), "param   a string\n");
});

test("contract validators refuse references outside the workspace", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apex-refs-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const ws = path.join(base, "ws");
  const contractDir = path.join(ws, "agent-output", "demo");
  fs.mkdirSync(contractDir, { recursive: true });
  const outside = path.join(base, "outside.md");
  fs.writeFileSync(outside, "# Plan\n", "utf8");
  const sha256 = createHash("sha256").update("# Plan\n").digest("hex");
  fs.writeFileSync(
    path.join(contractDir, "04-iac-contract.json"),
    JSON.stringify({ iac_tool: "Bicep", plan_ref: { path: "../../../outside.md", sha256 }, resources: [] }),
  );
  const { validateIacContractConsistency } = await import("../scripts/validate-iac-contract-consistency.mjs");
  assert.equal(validateIacContractConsistency({ root: ws }).errors, 1);
});

test("project and artifact helpers reject traversal and canonical-check final output paths", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "apex-project-paths-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "apex-project-outside-"));
  t.after(() => {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  const { resolveProjectDirectory, resolveProjectFile, validateProjectIdentifier } =
    await import("../scripts/_lib/project-paths.mjs");
  for (const invalid of ["../escape", "/absolute", "C:\\absolute", "nested/project", "nested\\project", "."]) {
    assert.throws(() => validateProjectIdentifier(invalid), /Invalid project identifier/);
    assert.throws(() => resolveProjectDirectory(ws, invalid), /Invalid project identifier/);
  }
  assert.equal(validateProjectIdentifier("demo.project-1_test"), "demo.project-1_test");
  const projectA = path.join(ws, "agent-output", "alpha");
  const projectB = path.join(ws, "agent-output", "beta");
  fs.mkdirSync(projectA, { recursive: true });
  fs.mkdirSync(projectB, { recursive: true });
  fs.writeFileSync(path.join(projectA, "inside.json"), "{}\n", "utf8");
  fs.writeFileSync(path.join(projectB, "outside.json"), "{}\n", "utf8");
  assert.equal(resolveProjectFile(projectA, "inside.json"), path.join(projectA, "inside.json"));
  assert.throws(
    () => resolveProjectFile(projectA, path.join(projectB, "outside.json")),
    /Evidence reference targets a different project|escapes workspace root/,
  );
  assert.throws(() => resolveProjectFile(projectA, "../beta/outside.json"), /escapes workspace root/);

  const { renderSkuManifestFile } = await import("../scripts/render-sku-manifest-md.mjs");
  fs.writeFileSync(
    path.join(ws, "input.json"),
    JSON.stringify({ project: "demo", current_revision: 1, environments: [], services: [] }),
    "utf8",
  );
  assert.throws(
    () =>
      renderSkuManifestFile({
        inPath: path.join(ws, "input.json"),
        outPath: path.join(outside, "escape.md"),
        root: ws,
      }),
    /escapes workspace root/,
  );

  const linkedOut = path.join(ws, "linked-out");
  fs.symlinkSync(outside, linkedOut, process.platform === "win32" ? "junction" : "dir");
  assert.throws(
    () =>
      renderSkuManifestFile({
        inPath: path.join(ws, "input.json"),
        outPath: path.join(linkedOut, "escape.md"),
        root: ws,
      }),
    /Symbolic links and junctions/,
  );

  const { runDeriveSkuAllowlist } = await import("../scripts/derive-sku-allowlist.mjs");
  assert.throws(() => runDeriveSkuAllowlist({ project: "../escape", root: ws, quiet: true }), /Invalid project identifier/);
  assert.throws(() => runDeriveSkuAllowlist({ project: "nested\\project", root: ws, quiet: true }), /Invalid project identifier/);
  const linkedRoot = `${ws}-link`;
  fs.symlinkSync(ws, linkedRoot, process.platform === "win32" ? "junction" : "dir");
  t.after(() => fs.rmSync(linkedRoot, { force: true }));
  assert.throws(
    () => runDeriveSkuAllowlist({ project: "alpha", root: linkedRoot, quiet: true }),
    /symbolic link or junction/,
  );
});

test("private-review Python validation clears PYTHON environment and trusts only bundled script imports", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "apex-private-python-"));
  const pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), "apex-private-plugin-"));
  const hostile = fs.mkdtempSync(path.join(os.tmpdir(), "apex-private-hostile-"));
  const oldRoot = process.env.APEX_PLUGIN_ROOT;
  const oldPythonPath = process.env.PYTHONPATH;
  const oldPythonInspect = process.env.PYTHONINSPECT;
  t.after(() => {
    if (oldRoot === undefined) delete process.env.APEX_PLUGIN_ROOT;
    else process.env.APEX_PLUGIN_ROOT = oldRoot;
    if (oldPythonPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = oldPythonPath;
    if (oldPythonInspect === undefined) delete process.env.PYTHONINSPECT;
    else process.env.PYTHONINSPECT = oldPythonInspect;
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(pluginRoot, { recursive: true, force: true });
    fs.rmSync(hostile, { recursive: true, force: true });
  });

  const trustedDir = path.join(pluginRoot, "server", "python");
  fs.mkdirSync(trustedDir, { recursive: true });
  const marker = path.join(ws, "private-validation.json");
  fs.writeFileSync(path.join(hostile, "hostile_only.py"), "raise RuntimeError('hostile PYTHONPATH import')\n", "utf8");
  fs.writeFileSync(
    path.join(trustedDir, "discover.py"),
    [
      "import json, os, pathlib, sys",
      "assert not any(k.upper().startswith('PYTHON') for k in os.environ)",
      "assert sys.flags.isolated == 1 and sys.flags.no_site == 1 and sys.flags.dont_write_bytecode == 1",
      "assert pathlib.Path(os.environ['APEX_ROOT']).resolve() == pathlib.Path.cwd().resolve()",
      "try:",
      "    import hostile_only",
      "except ModuleNotFoundError:",
      "    pass",
      "else:",
      "    raise AssertionError('hostile import was available')",
      "pathlib.Path(sys.argv[sys.argv.index('--out') + 1]).write_text(json.dumps({'trusted': True}), encoding='utf-8')",
    ].join("\n"),
    "utf8",
  );
  process.env.APEX_PLUGIN_ROOT = path.relative(process.cwd(), pluginRoot) || ".";
  process.env.PYTHONPATH = hostile;
  process.env.PYTHONINSPECT = "1";

  const { runPrivateGovernanceValidation } = await import("../scripts/_lib/project-paths.mjs");
  const result = runPrivateGovernanceValidation({
    root: ws,
    project: "demo",
    subscriptionId: "00000000-0000-0000-0000-000000000000",
    outputPath: marker,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, "utf8")), { trusted: true });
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

test("record-review private mapping allows only omitted derived fields or native separators", async () => {
  const { privateInputsMatch } = await import("../scripts/record-review.mjs");
  const canonical = [{ reference: "apex-private-policy:x", read_path: "d/p", preview_read_path: "d/v", preview_sha256: "a" }];
  const [{ preview_sha256, ...omitted }] = canonical;
  assert.ok(privateInputsMatch(canonical, canonical));
  assert.ok(privateInputsMatch([omitted], canonical));
  const native = { ...omitted, read_path: path.join("d", "p"), preview_read_path: path.join("d", "v") };
  assert.ok(privateInputsMatch([native], canonical));
  const { reference, ...unreferenced } = omitted;
  assert.ok(privateInputsMatch([unreferenced], canonical));
  assert.ok(!privateInputsMatch([{ ...omitted, reference: "apex-private-policy:y" }], canonical));
  assert.ok(!privateInputsMatch([{ ...omitted, preview_sha256: "b" }], canonical));
  assert.ok(!privateInputsMatch([{ ...omitted, read_path: "q" }], canonical));
  assert.ok(!privateInputsMatch([], canonical));
});

test("record-review finds a private preview for a natively separated read path", async () => {
  const { privatePreviewPath } = await import("../scripts/record-review.mjs");
  const inputs = [{ read_path: "d/p.json", preview_read_path: "d/p.preview.md" }];
  assert.equal(privatePreviewPath(inputs, path.join("d", "p.json")), "d/p.preview.md");
  assert.equal(privatePreviewPath(inputs, path.join("d", "q.json")), null);
});

test("record-review accepts a past-EOF view only after the whole file was already read", async () => {
  const { viewedWholeFileEarlier } = await import("../scripts/record-review.mjs");
  const call = (id, viewRange) => [
    { type: "tool.execution_start", data: { toolCallId: id, toolName: "view", arguments: { path: "a.json", view_range: viewRange } } },
    { type: "tool.execution_complete", data: { toolCallId: id, success: true } },
  ];
  const failedStart = call("2", [150, 400])[0];
  const failedFinish = {
    data: { result: { content: "Invalid view_range: start line (150) is beyond the end of the file. The file has 36 lines." } },
  };
  const check = (earlier) => viewedWholeFileEarlier([...earlier, failedStart], failedStart, failedFinish);
  assert.equal(check(call("1", [1, 150])), true);
  assert.equal(check(call("1", undefined)), true);
  assert.equal(check(call("1", [1, 20])), false);
  assert.equal(check([]), false);
});

test("record-review forgives a mistyped view only when that file name was otherwise read", async () => {
  const { viewedSameNameElsewhere } = await import("../scripts/record-review.mjs");
  const call = (id, file) => [
    { type: "tool.execution_start", data: { toolCallId: id, toolName: "view", arguments: { path: file } } },
    { type: "tool.execution_complete", data: { toolCallId: id, success: true } },
  ];
  const failedStart = call("2", path.join("missing", "plan.md"))[0];
  const failedFinish = { data: { error: { message: "Path does not exist" } } };
  const check = (others) => viewedSameNameElsewhere([failedStart, ...others], failedStart, failedFinish);
  assert.equal(check(call("1", path.join("project", "plan.md"))), true);
  assert.equal(check(call("1", path.join("project", "other.md"))), false);
  assert.equal(check([]), false);
});

test("record-review events-dir prefers completed reviews and names malformed dispatch prompts", async (t) => {
  const { resolveEventsFromDir, recordReview } = await import("../scripts/record-review.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-review-dir-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, prompt, completed) => {
    const session = path.join(dir, name);
    fs.mkdirSync(session);
    const events = [
      {
        type: "tool.execution_start",
        data: { toolName: "task", toolCallId: name, arguments: { agent_type: "rubber-duck", prompt } },
      },
      { type: "subagent.started", agentId: `w-${name}`, data: { toolCallId: name, agentName: "rubber-duck" } },
      ...(completed ? [{ type: "subagent.completed", agentId: `w-${name}`, data: { toolCallId: name } }] : []),
    ];
    fs.writeFileSync(path.join(session, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n"));
    return path.join(session, "events.jsonl");
  };
  write("interrupted", 'APEX_REVIEW\n{"request_id":"r1"}', false);
  write("abandoned", 'APEX_REVIEW\n{"request_id":"r2"}', false);
  const finished = write("finished", 'APEX_REVIEW\n{"request_id":"r1"}', true);
  const malformed = write("malformed", "APEX_REVIEW parent preflight request_id r2 step 2", true);
  assert.equal(resolveEventsFromDir(dir, "r1"), finished);
  assert.equal(resolveEventsFromDir(dir, "r2"), malformed);
  assert.throws(
    () => recordReview({ eventsDir: dir, requestId: "r2", output: "out.json", root: dir }),
    /must be APEX_REVIEW followed by the preflighted JSON object/,
  );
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
  for (const claimed of [null, { status: "completed" }]) {
    assert.deepEqual(parseReviewJson(JSON.stringify({ ...completeReview, review_execution: claimed })), completeReview);
  }
  assert.ok("review_execution" in parseReviewJson(JSON.stringify({ review_execution: { reviewer: "x" } })));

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

test("checkH2Order accepts untemplated Step 2 companion Markdown artifacts while rejecting unknown or missing files", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { checkH2Order } = await import("../scripts/check-h2-order.mjs");

  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "apex-h2-untemplated-"));
  t.after(() => fs.rmSync(tmpWs, { recursive: true, force: true }));
  const projDir = path.join(tmpWs, "agent-output", "demo");
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, "03-des-sku-comparison.md"), "# SKU Comparison\n\n## Compute Options\n\n| SKU | Notes |\n", "utf8");

  const okRes = checkH2Order({ project: "demo", artifact: "03-des-sku-comparison.md", root: tmpWs });
  assert.equal(okRes.status, "OK");
  assert.equal(okRes.exitCode, 0);
  assert.equal(okRes.requiredCount, 0);
  assert.equal(okRes.totalCount, 1);

  const missingRes = checkH2Order({ project: "demo", artifact: "02-evidence-summary.md", root: tmpWs });
  assert.equal(missingRes.status, "ERROR");
  assert.equal(missingRes.exitCode, 2);

  const unknownRes = checkH2Order({ project: "demo", artifact: "99-unknown.md", root: tmpWs });
  assert.equal(unknownRes.status, "ERROR");
  assert.equal(unknownRes.exitCode, 2);
});

test("cost executor keeps URL metacharacters out of the shell command line", async () => {
  const { defaultHttpExecutor } = await import("../scripts/collect-assessment-cost.mjs");
  const url = "https://management.azure.com/x?api-version=1&$skiptoken=a|b";
  let seenArgs;
  let seenUrl;
  defaultHttpExecutor(url, null, (_cmd, args) => {
    seenArgs = args;
    seenUrl = fs.readFileSync(args[args.indexOf("--url") + 1].replace(/^"?@|"$/g, ""), "utf8");
    return { status: 1, stdout: "", stderr: "" };
  });
  assert.equal(seenUrl, url);
  assert.ok(seenArgs.every((arg) => !arg.includes("&")));
});

test("validateIacSecurityBaseline rejects NSG Allow rules targeting AzurePlatformDNS/IMDS/LKM and permits Deny or literal 168.63.129.16", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { validateIacSecurityBaseline } = await import("../scripts/validate-iac-security-baseline.mjs");

  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "apex-nsg-plat-tag-"));
  t.after(() => fs.rmSync(tmpWs, { recursive: true, force: true }));
  const tfDir = path.join(tmpWs, "infra", "terraform", "demo");
  const bicepDir = path.join(tmpWs, "infra", "bicep", "demo");
  fs.mkdirSync(tfDir, { recursive: true });
  fs.mkdirSync(bicepDir, { recursive: true });

  // 1. Terraform dynamic map with AzurePlatformDNS -> Allow MUST fail
  fs.writeFileSync(
    path.join(tfDir, "network.tf"),
    `locals {\n  nsg_rules = {\n    dns = { priority = 110, destination = "AzurePlatformDNS" }\n  }\n}\nresource "azurerm_network_security_group" "x" {\n  security_rule {\n    access = "Allow"\n    destination_address_prefix = "AzurePlatformDNS"\n  }\n}\n`,
    "utf8",
  );
  // 2. Bicep securityRule with AzurePlatformDNS -> Allow MUST fail
  fs.writeFileSync(
    path.join(bicepDir, "network.bicep"),
    `resource nsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = {\n  name: 'nsg1'\n  properties: {\n    securityRules: [\n      { name: 'dns', properties: { access: 'Allow', destinationAddressPrefix: 'AzurePlatformDNS' } }\n    ]\n  }\n}\n`,
    "utf8",
  );
  const badRes = validateIacSecurityBaseline({ root: tmpWs });
  assert.equal(badRes.ok, false);
  assert.ok(badRes.violations.some((v) => v.file.endsWith("network.tf") && /SecurityRuleInvalidAccessType/i.test(v.message)));
  assert.ok(badRes.violations.some((v) => v.file.endsWith("network.bicep") && /SecurityRuleInvalidAccessType/i.test(v.message)));

  // 3. Multi-rule NSGs with adjacent Allow rules, Bicep '''...''' multiline strings, Terraform <<EOF heredocs,
  // descriptions containing braces / "access = 'Allow'" prose, comments mentioning 'AzurePlatformDNS', and blank-line azure.yaml MUST pass
  fs.writeFileSync(
    path.join(tfDir, "network.tf"),
    `# Do not use 'AzurePlatformDNS' with Allow; use literal '168.63.129.16'\nlocals {\n  note = <<EOF\nNever say "AzurePlatformDNS" here\nEOF\n}\nresource "azurerm_network_security_group" "x" {\n  security_rule {\n    name = "allow-wireserver-dns"\n    access = "Allow"\n    destination_address_prefix = "168.63.129.16"\n  }\n  security_rule {\n    name = "deny-imds"\n    description = "Azure rejects access = 'Allow' on IMDS { } }"\n    access = "Deny"\n    destination_address_prefix = "AzurePlatformIMDS"\n  }\n}\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(bicepDir, "network.bicep"),
    `// Avoid 'AzurePlatformDNS' with Allow; use '168.63.129.16'\nvar platformImdsTag = 'AzurePlatformIMDS'\nvar script = '''\necho "don't use AzurePlatformDNS"\n'''\nresource nsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = {\n  name: 'nsg1'\n  properties: {\n    securityRules: [\n      { name: 'allow-https', properties: { access: 'Allow', destinationAddressPrefix: 'VirtualNetwork' } }\n      { name: 'deny-imds', properties: { description: 'Blocks } } metadata where access: Allow fails', access: 'Deny', destinationAddressPrefix: platformImdsTag } }\n    ]\n  }\n}\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(bicepDir, "azure.yaml"),
    `\uFEFFname: proj\ninfra:\n  provider: bicep\n\n  path: .\n`,
    "utf8",
  );
  const okRes = validateIacSecurityBaseline({ root: tmpWs });
  assert.equal(okRes.ok, true, JSON.stringify(okRes.violations));

  // 4. Repo-root azure.yaml, nested layers[].path masking '../escape', provider mismatch, or '${replace(url, "/*", "")}' before Allow+AzurePlatformDNS MUST fail closed
  fs.writeFileSync(path.join(tmpWs, "azure.yaml"), "name: root-app\ninfra:\n  provider: bicep\n  path: ./infra\n", "utf8");
  fs.writeFileSync(
    path.join(bicepDir, "azure.yaml"),
    "name: proj\ninfra:\n  provider: terraform\n  layers:\n    - name: base\n      path: .\n  path: ../escape\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(bicepDir, "network.bicep"),
    `var clean = 'prefix-\${replace('a', '/*', '')}'\nvar badDnsTag = 'AzurePlatformDNS'\nresource nsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = {\n  name: 'nsg1'\n  properties: {\n    securityRules: [\n      { name: 'bad-dns', properties: { access: 'Allow', destinationAddressPrefix: badDnsTag } }\n    ]\n  }\n}\n`,
    "utf8",
  );
  const badAzdRes = validateIacSecurityBaseline({ root: tmpWs });
  assert.equal(badAzdRes.ok, false);
  assert.ok(badAzdRes.violations.some((v) => v.file === "azure.yaml" && /Repo-root azure\.yaml is prohibited/i.test(v.message)));
  assert.ok(badAzdRes.violations.some((v) => v.file.endsWith("infra/bicep/demo/azure.yaml") && /invalid infra\.path/i.test(v.message)));
  assert.ok(badAzdRes.violations.some((v) => v.file.endsWith("infra/bicep/demo/azure.yaml") && /declares infra\.provider 'terraform'/i.test(v.message)));
  assert.ok(badAzdRes.violations.some((v) => v.file.endsWith("network.bicep") && /SecurityRuleInvalidAccessType/i.test(v.message)));

  // 5. Linked IaC is reported, never silently skipped
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "apex-linked-iac-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.symlinkSync(outside, path.join(bicepDir, "linked"), "junction");
  const linkedRes = validateIacSecurityBaseline({ root: tmpWs });
  assert.ok(linkedRes.violations.some((v) => v.file === "infra/bicep/demo/linked"));

  // A linked scan root is reported and never followed
  fs.writeFileSync(path.join(outside, "external.bicep"), "param x string\n");
  const linkedWs = fs.mkdtempSync(path.join(os.tmpdir(), "apex-linked-root-"));
  t.after(() => fs.rmSync(linkedWs, { recursive: true, force: true }));
  fs.symlinkSync(outside, path.join(linkedWs, "infra"), "junction");
  for (const projectDir of [null, "infra"]) {
    const rootRes = validateIacSecurityBaseline({ root: linkedWs, projectDir });
    assert.ok(rootRes.violations.some((v) => v.file === "infra"));
    assert.deepEqual(rootRes.files, []);
  }
});

test("IaC security baseline catches bracketed literals", (t) => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "apex-bracketed-"));
  t.after(() => fs.rmSync(tmpWs, { recursive: true, force: true }));
  const tfDir = path.join(tmpWs, "infra", "terraform", "demo");
  fs.mkdirSync(tfDir, { recursive: true });
  fs.writeFileSync(
    path.join(tfDir, "main.tf"),
    `resource "x" "y" {\n  public_network_access_enabled = (true)\n  https_only = ((false))\n  min_tls_version = ("1.0") # old\n  https_only = ((false) == false)\n  https_only = (false) == false\n}\n`,
  );
  assert.deepEqual(validateIacSecurityBaseline({ root: tmpWs }).violations.map((v) => v.line), [2, 3, 4]);
});

test("SKU manifest stamper does not write through a linked project folder", (t) => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "apex-stamp-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "apex-stamp-outside-"));
  t.after(() => {
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const env = sanitizedGitEnv();
  const git = (...args) =>
    execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { cwd: tmpWs, env });
  const projectDir = path.join(tmpWs, "agent-output", "demo");
  fs.mkdirSync(projectDir, { recursive: true });
  git("init", "-q");
  for (const rev of [1, 2]) {
    fs.writeFileSync(path.join(projectDir, "sku-manifest.json"), `{"revisions":[{"rev":${rev}}]}`);
    git("add", ".");
    git("commit", "-qm", `rev ${rev}`);
  }
  fs.rmSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(outside, "sku-manifest.json"), '{"revisions":[{"rev":2}]}');
  fs.symlinkSync(outside, projectDir, "junction");

  execFileSync(process.execPath, [STAMPER], { cwd: tmpWs, env });
  assert.equal(fs.readFileSync(path.join(outside, "sku-manifest.json"), "utf8"), '{"revisions":[{"rev":2}]}');
});

function plantedWorkspace(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apex-planted-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const ws = path.join(base, "ws");
  const outside = path.join(base, "outside");
  fs.mkdirSync(ws);
  fs.mkdirSync(outside);
  return { ws, outside };
}

test("validator globs reject matches that resolve outside the workspace", (t) => {
  const { ws, outside } = plantedWorkspace(t);
  fs.mkdirSync(path.join(ws, "agent-output"));
  fs.writeFileSync(path.join(outside, "handoff.json"), "{}");
  fs.symlinkSync(outside, path.join(ws, "agent-output", "demo"), "junction");
  assert.throws(() => globContainedFiles(ws, "agent-output/demo/*.json"), /symbolic link|outside/i);
  const linkedRoot = path.join(outside, "root");
  fs.symlinkSync(ws, linkedRoot, "junction");
  assert.throws(() => globContainedFiles(linkedRoot, "*.json"), /symbolic link/i);
});

test("containment accepts names that merely start with two dots", (t) => {
  const { ws } = plantedWorkspace(t);
  assert.equal(isWithinRoot(ws, path.join(ws, "..cache", "a.json")), true);
  assert.equal(isWithinRoot(ws, path.join(ws, "..", "a.json")), false);
});

test("cost collection does not write through a linked folder", (t) => {
  const { ws, outside } = plantedWorkspace(t);
  fs.symlinkSync(outside, path.join(ws, "_meta"), "junction");
  assert.throws(
    () =>
      executePhysicalCostPlan(
        { as_of: "2026-01-15T00:00:00Z", scopes: ["/subscriptions/00000000-0000-0000-0000-000000000000"] },
        {
          projectRoot: ws,
          collectedAt: "2026-01-15T00:00:00Z",
          executor: () => ({ status_code: 200, headers: {}, body: { properties: { columns: [], rows: [] } } }),
          sleep: () => {},
        },
      ),
    /link/i,
  );
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("repo inspection never runs a repository-local lefthook", (t) => {
  const { ws, outside } = plantedWorkspace(t);
  const marker = path.join(outside, "ran");
  const entry = path.join(ws, "node_modules", "lefthook", "bin");
  fs.mkdirSync(entry, { recursive: true });
  fs.writeFileSync(path.join(entry, "index.js"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");`);
  // A PATH entry inside the checkout, as npm adds for node_modules/.bin.
  const bin = path.join(ws, "bin");
  fs.mkdirSync(bin);
  fs.copyFileSync(process.execPath, path.join(bin, process.platform === "win32" ? "lefthook.exe" : "lefthook"));
  // The stand-in is node, so `lefthook version` would run this script if it were ever launched.
  fs.writeFileSync(path.join(ws, "version.js"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");`);
  const oldPath = process.env.PATH;
  process.env.PATH = bin;
  t.after(() => (process.env.PATH = oldPath));
  assert.equal(inspectRepo(ws, { probeGh: false }).lefthookCommand, null);
  assert.equal(fs.existsSync(marker), false);
});

test("scripts do not run executables planted in the current directory", { skip: process.platform !== "win32" }, (t) => {
  const { ws } = plantedWorkspace(t);
  fs.copyFileSync(process.execPath, path.join(ws, "apex-planted.exe"));
  const guard = new URL("../scripts/_lib/safe-exec-path.mjs", import.meta.url).href;
  const script = `await import(${JSON.stringify(guard)});
const { spawnSync } = await import("node:child_process");
process.stdout.write(spawnSync("apex-planted", ["--version"]).error?.code ?? "ran");`;
  const env = { ...process.env };
  delete env.NoDefaultCurrentDirectoryInExePath;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: ws, env, encoding: "utf8" });
  assert.equal(out, "ENOENT");
});

