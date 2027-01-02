import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ALL_MODULES,
  applyOnboarding,
  CUSTOM_ROLE_ACTIONS,
  CUSTOM_ROLE_NAME,
  DEFAULT_PLUGINS_REF,
  loadRepoDefaults,
  mergeLefthookYaml,
  planOnboarding,
  sanitizedGitEnv,
  validateRepoDefaults,
} from "../scripts/apex-onboard.mjs";

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-onboard-test-"));
  const env = sanitizedGitEnv();
  spawnSync("git", ["init", "-b", "main"], { cwd: dir, env, encoding: "utf8" });
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, env, encoding: "utf8" });
  spawnSync("git", ["config", "user.name", "Test User"], { cwd: dir, env, encoding: "utf8" });
  return dir;
}

test("onboards fresh private repo with all 5 modules and is idempotent on re-run", () => {
  const dir = makeTempRepo();
  try {
    const opts = {
      workspace: dir,
      modules: ALL_MODULES,
      mgId: "mg-corp-prod",
      iacTool: "bicep",
      defaultRegion: "swedencentral",
      namingPrefix: "contoso",
      probeGh: false,
      inspection: {
        workspace: dir,
        isGitRepo: true,
        defaultBranch: "main",
        visibility: "private",
        actionsCanCreatePr: true,
        detectedIac: "bicep",
        lefthookInstalled: true,
        existing: {},
      },
    };

    const plan1 = planOnboarding(opts);
    assert.equal(plan1.ok, true);
    const res1 = applyOnboarding(plan1);
    assert.equal(res1.ok, true);
    assert.equal(res1.written.length, 11);

    // Second run must be a pure no-op
    const plan2 = planOnboarding(opts);
    const res2 = applyOnboarding(plan2);
    assert.equal(res2.ok, true);
    assert.equal(res2.written.length, 0);
    assert.equal(res2.unchanged.length, 11);

    // Verify .apex/defaults.json loads and validates cleanly
    const loaded = loadRepoDefaults(dir);
    assert.equal(loaded.found, true);
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.defaults?.iac_tool, "bicep");
    assert.equal(loaded.defaults?.default_region, "swedencentral");
    assert.equal(loaded.defaults?.management_group_id, "mg-corp-prod");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("enforces least-privilege custom RBAC role, SHA-pinned actions, and fail-closed OIDC", () => {
  const dir = makeTempRepo();
  try {
    assert.equal(CUSTOM_ROLE_ACTIONS.length, 7);
    for (const action of CUSTOM_ROLE_ACTIONS) {
      assert.match(action, /\/read$/i, `Action must be read-only: ${action}`);
      assert.doesNotMatch(action, /\*/, `Action must not contain wildcards: ${action}`);
    }

    const plan = planOnboarding({
      workspace: dir,
      modules: ["governance-baseline", "ci-iac-validation"],
      mgId: "mg-platform",
      iacTool: "both",
      probeGh: false,
      inspection: {
        workspace: dir,
        isGitRepo: true,
        defaultBranch: "main",
        visibility: "private",
        actionsCanCreatePr: true,
        detectedIac: "both",
        lefthookInstalled: true,
        existing: {},
      },
    });
    applyOnboarding(plan);

    const wf = fs.readFileSync(path.join(dir, ".github/workflows/apex-governance-baseline.yml"), "utf8");
    assert.match(wf, /^permissions:\s*\{\}/m, "Top-level permissions must be {}");
    assert.match(wf, /allow-no-subscriptions:\s*true/, "azure/login must set allow-no-subscriptions: true");
    assert.match(wf, /cron:\s*'0 4 \*\/3 \* \*'/, "Schedule must run every 3 days (< 7d TTL)");
    assert.match(wf, /gh pr create/, "Workflow must use built-in gh pr create");
    assert.match(DEFAULT_PLUGINS_REF, /^[0-9a-f]{40}$/i, "DEFAULT_PLUGINS_REF must be a 40-char commit SHA");
    for (const m of wf.matchAll(/uses:\s+([^\s#]+)/g)) {
      const ref = m[1];
      assert.match(ref, /@[0-9a-f]{40}$/i, `Every workflow action must be pinned by 40-char SHA: ${ref}`);
    }

    assert.throws(
      () =>
        planOnboarding({
          workspace: dir,
          modules: ["governance-baseline"],
          pluginsRef: "v1.4.3",
          probeGh: false,
          inspection: {
            workspace: dir,
            isGitRepo: true,
            defaultBranch: "main",
            visibility: "private",
            actionsCanCreatePr: true,
            detectedIac: "bicep",
            lefthookInstalled: true,
            existing: {},
          },
        }),
      /40-character hexadecimal commit SHA/,
    );
    const unpinnedPlan = planOnboarding({
      workspace: dir,
      modules: ["governance-baseline"],
      pluginsRef: "v1.4.3",
      allowUnpinnedPluginsRef: true,
      probeGh: false,
      inspection: {
        workspace: dir,
        isGitRepo: true,
        defaultBranch: "main",
        visibility: "private",
        actionsCanCreatePr: true,
        detectedIac: "bicep",
        lefthookInstalled: true,
        existing: {},
      },
    });
    assert.equal(unpinnedPlan.ok, true);
    assert.ok(unpinnedPlan.warnings.some((w) => /unpinned pluginsRef/i.test(w)));

    const sh = fs.readFileSync(path.join(dir, "scripts/setup-apex-governance-oidc.sh"), "utf8");
    assert.match(sh, new RegExp(CUSTOM_ROLE_NAME));
    assert.doesNotMatch(sh, /--role\s+"?(?:Reader|Contributor|Owner)"?/i, "Must never assign built-in Reader/Contributor/Owner");
    assert.match(sh, /-F "deployment_branch_policy\[protected_branches\]=false"/, "Must send boolean policy fields via -F");
    assert.match(sh, /federated-credential show/, "Must check/update existing federated credential without swallowing errors");

    const ps1 = fs.readFileSync(path.join(dir, "scripts/setup-apex-governance-oidc.ps1"), "utf8");
    assert.match(ps1, new RegExp(CUSTOM_ROLE_NAME));
    assert.doesNotMatch(ps1, /--role\s+"?(?:Reader|Contributor|Owner)"?/i);
    assert.match(ps1, /\$LASTEXITCODE -ne 0/, "PowerShell bootstrap must check $LASTEXITCODE for native commands");
    assert.match(ps1, /-F "deployment_branch_policy\[protected_branches\]=false"/);

    const ciWf = fs.readFileSync(path.join(dir, ".github/workflows/apex-iac-validate.yml"), "utf8");
    assert.match(ciWf, /hashicorp\/setup-terraform@[0-9a-f]{40}/i, "Terraform CI job must install Terraform via SHA-pinned action");

    // Branch trust mode omits `environment: apex-governance` so workflow matches federated subject
    const branchPlan = planOnboarding({
      workspace: dir,
      modules: ["governance-baseline"],
      mgId: "mg-platform",
      oidcTrustMode: "branch",
      probeGh: false,
      inspection: {
        workspace: dir,
        isGitRepo: true,
        defaultBranch: "main",
        visibility: "private",
        actionsCanCreatePr: true,
        detectedIac: "bicep",
        lefthookInstalled: true,
        existing: {},
      },
    });
    const branchWf = branchPlan.files.find((f) => f.path === ".github/workflows/apex-governance-baseline.yml")?.content || "";
    assert.doesNotMatch(branchWf, /environment:\s*apex-governance/);
    assert.match(branchWf, /gh api "repos\/\$\{REPO\}" --jq '\.private'/, "Workflow must recheck live repo visibility before push");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("blocks governance-baseline on public repositories unless explicitly overridden", () => {
  const dir = makeTempRepo();
  try {
    const publicInspection = {
      workspace: dir,
      isGitRepo: true,
      defaultBranch: "main",
      visibility: "public",
      actionsCanCreatePr: true,
      detectedIac: "bicep",
      lefthookInstalled: true,
      existing: {},
    };
    const blocked = planOnboarding({
      workspace: dir,
      modules: ["governance-baseline"],
      probeGh: false,
      inspection: publicInspection,
    });
    assert.equal(blocked.ok, false);
    assert.ok(blocked.blockers.length > 0);
    assert.equal(blocked.files.length, 0);

    const overridden = planOnboarding({
      workspace: dir,
      modules: ["governance-baseline"],
      allowPublicRepo: true,
      probeGh: false,
      inspection: publicInspection,
    });
    assert.equal(overridden.ok, true);
    assert.equal(overridden.files.length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("preserves existing user lefthook.yml and .gitignore entries and enforces Windows-safe lefthook rules", () => {
  const dir = makeTempRepo();
  try {
    fs.writeFileSync(
      path.join(dir, "lefthook.yml"),
      "pre-commit:\n  commands:\n    my-custom-lint:\n      run: npm run lint\n",
      "utf8",
    );
    fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\ndist/\n", "utf8");

    const plan = planOnboarding({
      workspace: dir,
      modules: ["git-hooks", "repo-hygiene"],
      iacTool: "terraform",
      probeGh: false,
      inspection: {
        workspace: dir,
        isGitRepo: true,
        defaultBranch: "main",
        visibility: "private",
        detectedIac: "terraform",
        lefthookInstalled: true,
        existing: {},
      },
    });
    applyOnboarding(plan);

    const lh = fs.readFileSync(path.join(dir, "lefthook.yml"), "utf8");
    assert.match(lh, /my-custom-lint:/);
    assert.match(lh, /apex-secret-guard:/);
    assert.match(lh, /apex-terraform-lint:/);
    for (const line of lh.split("\n")) {
      if (/^\s+run:/.test(line)) {
        assert.doesNotMatch(line, /"/, `lefthook run entry must not contain double quotes (Windows): ${line}`);
      }
    }

    const gi = fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
    assert.match(gi, /^node_modules\/$/m);
    assert.match(gi, /# BEGIN APEX MANAGED/);

    // Re-merging lefthook with a different IaC tool updates only the managed block
    const updated = mergeLefthookYaml(lh, "bicep");
    assert.match(updated, /my-custom-lint:/);
    assert.match(updated, /apex-bicep-lint:/);
    assert.doesNotMatch(updated, /apex-terraform-lint:/);

    // Existing pre-commit with scripts (no commands:) must NOT append a duplicate top-level pre-commit key
    const scriptsOnly = "pre-commit:\n  scripts:\n    'check.sh':\n      runner: bash\n";
    const mergedScripts = mergeLefthookYaml(scriptsOnly, "bicep");
    assert.equal((mergedScripts.match(/^pre-commit:/gm) || []).length, 1);
    assert.match(mergedScripts, /scripts:/);
    assert.match(mergedScripts, /commands:/);
    assert.match(mergedScripts, /apex-bicep-lint:/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("staged-content secret guard and repo Copilot hook block sensitive writes", () => {
  const dir = makeTempRepo();
  try {
    const plan = planOnboarding({
      workspace: dir,
      modules: ["git-hooks", "copilot-hooks"],
      iacTool: "bicep",
      probeGh: false,
      inspection: {
        workspace: dir,
        isGitRepo: true,
        defaultBranch: "main",
        visibility: "private",
        detectedIac: "bicep",
        lefthookInstalled: true,
        existing: {},
      },
    });
    applyOnboarding(plan);

    // 1. Staged-content secret guard catches raw rule_evidence AND renames to .env
    const gitEnv = sanitizedGitEnv();
    fs.writeFileSync(path.join(dir, "leak.json"), '{"rule_evidence": {"raw": []}}\n', "utf8");
    spawnSync("git", ["add", "leak.json"], { cwd: dir, env: gitEnv, encoding: "utf8" });
    const guardFail = spawnSync(process.execPath, ["scripts/hooks/apex-secret-guard.mjs"], { cwd: dir, env: gitEnv, encoding: "utf8" });
    assert.equal(guardFail.status, 1);
    assert.match(guardFail.stderr, /rule_evidence/);

    // Commit a benign file, then rename it to .env to verify rename (R) filter catches it
    spawnSync("git", ["reset", "HEAD", "leak.json"], { cwd: dir, env: gitEnv, encoding: "utf8" });
    fs.unlinkSync(path.join(dir, "leak.json"));
    fs.writeFileSync(path.join(dir, "sample.txt"), "hello\n", "utf8");
    spawnSync("git", ["add", "sample.txt"], { cwd: dir, env: gitEnv, encoding: "utf8" });
    spawnSync("git", ["commit", "-m", "add sample"], { cwd: dir, env: gitEnv, encoding: "utf8" });
    spawnSync("git", ["mv", "sample.txt", ".env"], { cwd: dir, env: gitEnv, encoding: "utf8" });
    const renameFail = spawnSync(process.execPath, ["scripts/hooks/apex-secret-guard.mjs"], { cwd: dir, env: gitEnv, encoding: "utf8" });
    assert.equal(renameFail.status, 1);
    assert.match(renameFail.stderr, /\.env/);

    // 2. Repo Copilot hook blocks writing .env across toolArgs, JSON-string tool_args, tool_input, and toolCalls[].args
    for (const payload of [
      { toolName: "create", toolArgs: { path: ".env.local" } },
      { toolName: "create", tool_args: JSON.stringify({ filePath: "secrets/subscription-1.json" }) },
      { toolName: "create", tool_input: { file_path: "certs/private.key" } },
      { toolCalls: [{ name: "create", args: { path: ".env" } }] },
    ]) {
      const denyRes = spawnSync(process.execPath, ["scripts/hooks/apex-copilot-guard.mjs"], {
        cwd: dir,
        input: JSON.stringify(payload),
        encoding: "utf8",
      });
      assert.equal(denyRes.status, 0);
      assert.equal(JSON.parse(denyRes.stdout).permissionDecision, "deny");
    }

    const allowRes = spawnSync(process.execPath, ["scripts/hooks/apex-copilot-guard.mjs"], {
      cwd: dir,
      input: JSON.stringify({ toolName: "create", toolArgs: { path: "infra/main.bicep" } }),
      encoding: "utf8",
    });
    assert.equal(allowRes.status, 0);
    assert.equal(allowRes.stdout.trim(), "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses to plan writes through a junction or symlink in the target repo", () => {
  const dir = makeTempRepo();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "apex-onboard-outside-"));
  try {
    fs.symlinkSync(outside, path.join(dir, "scripts"), process.platform === "win32" ? "junction" : "dir");
    const plan = planOnboarding({
      workspace: dir,
      modules: ["git-hooks"],
      probeGh: false,
      inspection: { workspace: dir, isGitRepo: true, defaultBranch: "main", visibility: "private", detectedIac: "bicep", lefthookInstalled: true, existing: {} },
    });
    assert.equal(plan.ok, false);
    assert.ok(plan.blockers.some((b) => b.startsWith("scripts/hooks/apex-secret-guard.mjs:")));
    assert.equal(applyOnboarding(plan).ok, false);
    assert.deepEqual(fs.readdirSync(outside), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("empty modules selection opts into zero modules and repo-hygiene re-run preserves existing defaults", () => {
  const dir = makeTempRepo();
  try {
    const emptyPlan = planOnboarding({
      workspace: dir,
      modules: [],
      probeGh: false,
      inspection: { workspace: dir, isGitRepo: true, defaultBranch: "main", visibility: "private", detectedIac: "bicep", lefthookInstalled: true, existing: {} },
    });
    assert.equal(emptyPlan.ok, true);
    assert.equal(emptyPlan.files.length, 0);

    // Write customized .apex/defaults.json and re-run repo-hygiene without repeating flags
    const first = planOnboarding({
      workspace: dir,
      modules: ["repo-hygiene"],
      iacTool: "terraform",
      defaultRegion: "westeurope",
      namingPrefix: "acme",
      mgId: "mg-acme",
      mandatoryTags: { costCenter: "42" },
      policySourceMode: "target-verified",
      probeGh: false,
      inspection: { workspace: dir, isGitRepo: true, defaultBranch: "main", visibility: "private", detectedIac: "bicep", lefthookInstalled: true, existing: {} },
    });
    applyOnboarding(first);

    const rerun = planOnboarding({
      workspace: dir,
      modules: ["repo-hygiene"],
      probeGh: false,
      inspection: { workspace: dir, isGitRepo: true, defaultBranch: "main", visibility: "private", detectedIac: "bicep", lefthookInstalled: true, existing: {} },
    });
    applyOnboarding(rerun);
    const loaded = loadRepoDefaults(dir);
    assert.equal(loaded.defaults?.iac_tool, "terraform");
    assert.equal(loaded.defaults?.default_region, "westeurope");
    assert.equal(loaded.defaults?.naming_prefix, "acme");
    assert.equal(loaded.defaults?.management_group_id, "mg-acme");
    assert.deepEqual(loaded.defaults?.mandatory_tags, { costCenter: "42" });
    assert.equal(loaded.defaults?.policy_source_mode, "target-verified");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadRepoDefaults does not read through a linked .apex folder", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-defaults-link-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "apex-defaults-outside-"));
  try {
    fs.writeFileSync(path.join(outside, "defaults.json"), "outside-secret");
    fs.symlinkSync(outside, path.join(dir, ".apex"), "junction");
    const loaded = loadRepoDefaults(dir);
    assert.equal(loaded.defaults, null);
    assert.match(loaded.errors[0], /Refusing to read/);
    assert.doesNotMatch(loaded.errors[0], /outside-secret/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("validateRepoDefaults rejects invalid schema values", () => {
  assert.ok(validateRepoDefaults({ schema_version: "wrong", iac_tool: "pulumi", default_region: "Bad Region!" }).length >= 3);
  assert.deepEqual(
    validateRepoDefaults({ schema_version: "repo-defaults-v1", iac_tool: "bicep", default_region: "swedencentral" }),
    [],
  );
});

test("rejects management-group Bash and PowerShell metacharacters at onboarding boundaries", () => {
  const baseDefaults = {
    schema_version: "repo-defaults-v1",
    iac_tool: "bicep",
    default_region: "swedencentral",
  };
  for (const mgId of [
    "mg; touch pwned",
    'mg"$(touch pwned)"',
    "mg$();echo-pwned",
    "mg`Write-Error pwned`",
    "mg\nWrite-Host pwned",
    "mg.",
    "mg-corp.",
    "../outside",
    "mg\\outside",
  ]) {
    assert.ok(validateRepoDefaults({ ...baseDefaults, management_group_id: mgId }).length > 0, mgId);
    assert.throws(
      () =>
        planOnboarding({
          modules: ["governance-baseline"],
          mgId,
          probeGh: false,
          inspection: {
            workspace: process.cwd(),
            isGitRepo: true,
            defaultBranch: "main",
            visibility: "private",
            detectedIac: "bicep",
            lefthookInstalled: true,
            existing: {},
          },
        }),
      /Invalid management_group_id/,
      mgId,
    );
  }

  const plan = planOnboarding({
    modules: ["governance-baseline"],
    mgId: "mg.corp-(prod)_1",
    probeGh: false,
    inspection: {
      workspace: process.cwd(),
      isGitRepo: true,
      defaultBranch: "main",
      visibility: "private",
      detectedIac: "bicep",
      lefthookInstalled: true,
      existing: {},
    },
  });
  const bash = plan.files.find((file) => file.path === "scripts/setup-apex-governance-oidc.sh")?.content;
  const powershell = plan.files.find((file) => file.path === "scripts/setup-apex-governance-oidc.ps1")?.content;
  assert.match(bash, /MG_ID='mg\.corp-\(prod\)_1'/);
  assert.match(powershell, /\[string\]\$ManagementGroupId = 'mg\.corp-\(prod\)_1'/);
  assert.match(bash, /Invalid management group identifier/);
  assert.match(powershell, /ValidatePattern\('\^\(\?:\[A-Za-z0-9\]/);
});

test("committed governance baseline never bypasses corp-policy-v1 private-evidence gate", () => {
  const dir = makeTempRepo();
  try {
    const gzPath = path.join(dir, ".github/data/governance-policy-baseline.json.gz");
    fs.mkdirSync(path.dirname(gzPath), { recursive: true });
    // Copy a real gzipped governance baseline fixture (not a placeholder string)
    fs.copyFileSync(path.resolve("plugins/apex/server/data/alz-corp-policy-baseline.json.gz"), gzPath);

    const init = spawnSync(
      "python",
      ["-m", "apex_recall", "init", "demo-gate", "--json"],
      {
        cwd: dir,
        env: { ...process.env, PYTHONPATH: path.resolve("tools/apex-recall/src") },
        encoding: "utf8",
      },
    );
    assert.equal(init.status, 0, init.stderr);

    // Valid checkpoint invocation with positional step + sub_step must still reject a repo-local baseline
    const bind = spawnSync(
      "python",
      [
        "-m",
        "apex_recall",
        "checkpoint",
        "demo-gate",
        "2",
        "policy_feasibility",
        "--policy-feasibility",
        gzPath,
        "--json",
      ],
      {
        cwd: dir,
        env: { ...process.env, PYTHONPATH: path.resolve("tools/apex-recall/src") },
        encoding: "utf8",
      },
    );
    assert.notEqual(bind.status, 0, "Committed baseline inside repo must not satisfy corp-policy-v1 private checkpoint");
    const combinedOutput = `${bind.stdout || ""}\n${bind.stderr || ""}`;
    assert.doesNotMatch(combinedOutput, /unrecognized arguments|the following arguments are required/i, "Must exercise the gate, not fail argparse");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("converts a plain non-git folder into a Git repo with --init-git and stays idempotent", () => {
  const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-onboard-plain-"));
  try {
    // Without initGit, warns and does not create .git
    const warnPlan = planOnboarding({
      workspace: plainDir,
      modules: ["repo-hygiene"],
      probeGh: false,
    });
    assert.equal(warnPlan.ok, true);
    assert.equal(warnPlan.gitInit.needed, false);
    assert.ok(warnPlan.warnings.some((w) => /not a Git repository/i.test(w)));

    // With initGit + dryRun: plans git init without creating .git
    const initPlan = planOnboarding({
      workspace: plainDir,
      modules: ["repo-hygiene", "git-hooks"],
      initGit: true,
      defaultBranch: "main",
      probeGh: false,
    });
    assert.equal(initPlan.gitInit.needed, true);
    const dryRes = applyOnboarding(initPlan, { dryRun: true });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.gitInitPlanned, true);
    assert.equal(dryRes.gitInitialized, false);
    assert.equal(fs.existsSync(path.join(plainDir, ".git")), false);

    // Apply: creates .git on branch 'main' and writes files
    const applyRes = applyOnboarding(initPlan, { dryRun: false });
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.gitInitialized, true);
    assert.equal(fs.existsSync(path.join(plainDir, ".git")), true);
    const headBranch = spawnSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: plainDir, env: sanitizedGitEnv(), encoding: "utf8" }).stdout.trim();
    assert.equal(headBranch, "main");

    // Re-running with initGit on the now-initialized repo is a pure no-op
    const rerunPlan = planOnboarding({
      workspace: plainDir,
      modules: ["repo-hygiene", "git-hooks"],
      initGit: true,
      defaultBranch: "main",
      probeGh: false,
    });
    assert.equal(rerunPlan.gitInit.needed, false);
    const rerunRes = applyOnboarding(rerunPlan);
    assert.equal(rerunRes.gitInitialized, false);
    assert.equal(rerunRes.written.length, 0);
  } finally {
    fs.rmSync(plainDir, { recursive: true, force: true });
  }
});

test("plans lefthook install when available and warns with install hint when missing", () => {
  const dir = makeTempRepo();
  try {
    const missingPlan = planOnboarding({
      workspace: dir,
      modules: ["git-hooks"],
      probeGh: false,
      inspection: {
        workspace: dir,
        isGitRepo: true,
        defaultBranch: "main",
        visibility: "private",
        detectedIac: "bicep",
        lefthookInstalled: false,
        lefthookCommand: null,
        existing: {},
      },
    });
    assert.equal(missingPlan.lefthookInstall.planned, false);
    assert.ok(missingPlan.warnings.some((w) => /winget|brew|npm install -g lefthook/i.test(w)));

    const localLefthookEntry = path.resolve("node_modules/lefthook/bin/index.js");
    const hasLocal = fs.existsSync(localLefthookEntry);
    const availablePlan = planOnboarding({
      workspace: dir,
      modules: ["git-hooks"],
      probeGh: false,
      inspection: {
        workspace: dir,
        isGitRepo: true,
        defaultBranch: "main",
        visibility: "private",
        detectedIac: "bicep",
        lefthookInstalled: true,
        lefthookCommand: hasLocal ? { cmd: process.execPath, prefixArgs: [localLefthookEntry] } : { cmd: "lefthook", prefixArgs: [] },
        existing: {},
      },
    });
    assert.equal(availablePlan.lefthookInstall.planned, true);
    const dryRes = applyOnboarding(availablePlan, { dryRun: true });
    assert.equal(dryRes.lefthookInstallPlanned, true);
    assert.equal(dryRes.lefthookInstalledHooks, false);

    if (hasLocal) {
      const applyRes = applyOnboarding(availablePlan, { dryRun: false });
      assert.equal(applyRes.ok, true);
      assert.equal(applyRes.lefthookInstalledHooks, true);
      assert.equal(fs.existsSync(path.join(dir, ".git/hooks/pre-commit")), true);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("plans GitHub repo creation (private by default), implies git init, and enforces public-repo privacy guard", () => {
  const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-onboard-ghcreate-"));
  try {
    // Default visibility is private and implies gitInit on a plain folder
    const privPlan = planOnboarding({
      workspace: plainDir,
      modules: ["repo-hygiene", "governance-baseline"],
      createGithubRepo: true,
      probeGh: false,
    });
    assert.equal(privPlan.ok, true);
    assert.equal(privPlan.gitInit.needed, true);
    assert.equal(privPlan.githubRepoCreate.needed, true);
    assert.equal(privPlan.githubRepoCreate.visibility, "private");
    assert.equal(privPlan.githubRepoCreate.name, path.basename(plainDir));

    const dryRes = applyOnboarding(privPlan, { dryRun: true });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.githubRepoCreatePlanned, true);
    assert.equal(dryRes.githubRepoCreated, false);

    // Public visibility + governance-baseline must block without allowPublicRepo
    const pubBlocked = planOnboarding({
      workspace: plainDir,
      modules: ["governance-baseline"],
      createGithubRepo: true,
      repoVisibility: "public",
      probeGh: false,
    });
    assert.equal(pubBlocked.ok, false);
    assert.ok(pubBlocked.blockers.some((b) => /PUBLIC/i.test(b)));

    // Public visibility + governance-baseline + allowPublicRepo succeeds
    const pubAllowed = planOnboarding({
      workspace: plainDir,
      modules: ["governance-baseline"],
      createGithubRepo: true,
      repoVisibility: "public",
      allowPublicRepo: true,
      probeGh: false,
    });
    assert.equal(pubAllowed.ok, true);
    assert.equal(pubAllowed.githubRepoCreate.visibility, "public");

    // Existing remote skips repo creation
    const existingRemotePlan = planOnboarding({
      workspace: plainDir,
      modules: ["repo-hygiene"],
      createGithubRepo: true,
      probeGh: false,
      inspection: {
        workspace: plainDir,
        isGitRepo: true,
        remoteUrl: "https://github.com/org/existing.git",
        defaultBranch: "main",
        visibility: "private",
        detectedIac: "bicep",
        lefthookInstalled: true,
        existing: {},
      },
    });
    assert.equal(existingRemotePlan.githubRepoCreate.needed, false);

    // Invalid visibility throws
    assert.throws(
      () => planOnboarding({ workspace: plainDir, modules: ["repo-hygiene"], createGithubRepo: true, repoVisibility: "internal", probeGh: false }),
      /Invalid repoVisibility/,
    );
  } finally {
    fs.rmSync(plainDir, { recursive: true, force: true });
  }
});


