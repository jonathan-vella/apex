import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { hashTree } from "../scripts/build-plugins.mjs";
import {
  buildGitAuthEnv,
  publishPlugins,
  redactSecrets,
  validateTagMatchesVersion,
} from "../scripts/publish-plugin.mjs";
import { bumpSemver, extractChangelogSection, promoteChangelog, releasePlugin } from "../scripts/release-plugin.mjs";

function cleanGitEnv() {
  const env = { ...process.env };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  ]) {
    delete env[key];
  }
  return env;
}

function git(args, cwd) {
  const res = spawnSync("git", args, { cwd, env: cleanGitEnv(), encoding: "utf8", shell: false, windowsHide: true });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed:\n${res.stdout}\n${res.stderr}`);
  return (res.stdout || "").trim();
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
}

function createTempReleaseRepo({ version = "1.5.1", unreleased = "### Added\n\n- Automated plugin publishing." } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apex-release-test-"));
  const remoteDir = path.join(root, "origin.git");
  const workDir = path.join(root, "work");
  fs.mkdirSync(remoteDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  git(["init", "--bare", "--initial-branch=main", remoteDir], root);
  git(["init", "--initial-branch=main"], workDir);
  git(["config", "user.name", "Release Tester"], workDir);
  git(["config", "user.email", "release-tester@example.com"], workDir);
  git(["remote", "add", "origin", remoteDir], workDir);

  writeJson(path.join(workDir, "package.json"), { name: "apex", version });
  writeJson(path.join(workDir, "package-lock.json"), { name: "apex", version, packages: { "": { name: "apex", version } } });
  for (const pName of ["apex", "apex-diagrams", "apex-rfi-rfp", "apex-ops"]) {
    writeJson(path.join(workDir, `plugins/${pName}/plugin.json`), { name: pName, version });
  }
  writeJson(path.join(workDir, ".github/plugin/marketplace.json"), {
    name: "apex-plugins",
    metadata: { version },
    plugins: [
      { name: "apex", version, source: "plugins/apex" },
      { name: "apex-diagrams", version, source: "plugins/apex-diagrams" },
      { name: "apex-rfi-rfp", version, source: "plugins/apex-rfi-rfp" },
      { name: "apex-ops", version, source: "plugins/apex-ops" },
    ],
  });
  writeJson(path.join(workDir, "tools/mcp-servers/apex-mcp/package.json"), { name: "@apex/apex-mcp", version });
  writeJson(path.join(workDir, "tools/mcp-servers/apex-mcp/package-lock.json"), {
    name: "@apex/apex-mcp",
    version,
    packages: { "": { name: "@apex/apex-mcp", version } },
  });
  fs.writeFileSync(
    path.join(workDir, "CHANGELOG.md"),
    `# Changelog\n\n## [Unreleased]\n\n${unreleased ? `${unreleased}\n\n` : ""}## [${version}] - 2026-12-11\n\n- Previous release.\n`,
    "utf8",
  );

  git(["add", "-A"], workDir);
  git(["commit", "-m", "initial"], workDir);
  git(["push", "-u", "origin", "main"], workDir);
  return { root, remoteDir, workDir };
}

test("bumpSemver handles patch, minor, major, explicit semver, and rejects invalid inputs", () => {
  assert.equal(bumpSemver("1.5.1", "patch"), "1.5.2");
  assert.equal(bumpSemver("1.5.1", "minor"), "1.6.0");
  assert.equal(bumpSemver("1.5.1", "major"), "2.0.0");
  assert.equal(bumpSemver("1.5.1", "2.3.4"), "2.3.4");
  assert.throws(() => bumpSemver("1.5.1", "1.5.1"), /matches current version/);
  assert.throws(() => bumpSemver("1.5.1", "invalid"), /Invalid bump specifier/);
});

test("promoteChangelog promotes Unreleased entries, extracts release notes, and rejects empty Unreleased", () => {
  const md = "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- Thing.\n\n## [1.5.1] - 2026-12-11\n\n- Old.\n";
  const next = promoteChangelog(md, "1.5.2", "2026-12-13");
  assert.match(next, /## \[Unreleased\]\n\n## \[1\.5\.2\] - 2026-12-13\n\n### Added\n\n- Thing\.\n\n## \[1\.5\.1\] - 2026-12-11/);
  assert.equal(extractChangelogSection(next, "1.5.2"), "### Added\n\n- Thing.");
  assert.equal(extractChangelogSection(next, "9.9.9"), "");

  const empty = "# Changelog\n\n## [Unreleased]\n\n## [1.5.1] - 2026-12-11\n";
  assert.throws(() => promoteChangelog(empty, "1.5.2", "2026-12-13"), /empty/);
});

test("releasePlugin creates release/vX.Y.Z branch, updates all manifests, and pushes branch", () => {
  const { root, remoteDir, workDir } = createTempReleaseRepo();
  try {
    const dry = releasePlugin({ bump: "patch", dryRun: true, repoRoot: workDir, today: "2026-12-13", skipValidation: true });
    assert.equal(dry.mode, "dry-run");
    assert.equal(dry.nextVersion, "1.5.2");
    assert.equal(dry.branch, "release/v1.5.2");
    assert.equal(JSON.parse(fs.readFileSync(path.join(workDir, "package.json"), "utf8")).version, "1.5.1");

    const pushed = releasePlugin({
      bump: "patch",
      push: true,
      createPr: false,
      repoRoot: workDir,
      today: "2026-12-13",
      skipValidation: true,
    });
    assert.equal(pushed.mode, "branch-pushed");
    assert.equal(pushed.tag, "v1.5.2");
    assert.equal(pushed.branch, "release/v1.5.2");
    assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], workDir), "release/v1.5.2");

    for (const rel of [
      "package.json",
      "package-lock.json",
      "plugins/apex/plugin.json",
      "plugins/apex-diagrams/plugin.json",
      "plugins/apex-rfi-rfp/plugin.json",
      "plugins/apex-ops/plugin.json",
      "tools/mcp-servers/apex-mcp/package.json",
      "tools/mcp-servers/apex-mcp/package-lock.json",
    ]) {
      assert.equal(JSON.parse(fs.readFileSync(path.join(workDir, rel), "utf8")).version, "1.5.2", rel);
    }
    const mkt = JSON.parse(fs.readFileSync(path.join(workDir, ".github/plugin/marketplace.json"), "utf8"));
    assert.equal(mkt.metadata.version, "1.5.2");
    assert.equal(mkt.plugins.length, 4);
    for (const entry of mkt.plugins) {
      assert.equal(entry.version, "1.5.2", entry.name);
    }
    assert.match(fs.readFileSync(path.join(workDir, "CHANGELOG.md"), "utf8"), /## \[1\.5\.2\] - 2026-12-13/);

    const remoteHeads = git(["--git-dir", remoteDir, "branch", "--list", "release/v1.5.2"], root);
    assert.match(remoteHeads, /release\/v1\.5\.2/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("releasePlugin preflight rejects existing remote tags, existing release branches, and diverged HEAD", () => {
  const { root, workDir } = createTempReleaseRepo();
  try {
    git(["tag", "-a", "v1.5.2", "-m", "existing"], workDir);
    git(["push", "origin", "refs/tags/v1.5.2"], workDir);
    git(["tag", "-d", "v1.5.2"], workDir);
    assert.throws(
      () => releasePlugin({ bump: "patch", dryRun: true, repoRoot: workDir, skipValidation: true }),
      /already exists on origin/,
    );

    git(["branch", "release/v1.6.0"], workDir);
    assert.throws(
      () => releasePlugin({ bump: "minor", dryRun: true, repoRoot: workDir, skipValidation: true }),
      /Release branch "release\/v1\.6\.0" already exists locally/,
    );

    fs.writeFileSync(path.join(workDir, "README.md"), "ahead\n", "utf8");
    git(["add", "README.md"], workDir);
    git(["commit", "-m", "ahead of origin/main"], workDir);
    assert.throws(
      () => releasePlugin({ bump: "major", dryRun: true, repoRoot: workDir, skipValidation: true }),
      /does not match origin\/main/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("publish-plugin guardrails validate tag parity, configure env auth, and redact secrets", () => {
  validateTagMatchesVersion("v1.5.1", "1.5.1");
  assert.throws(() => validateTagMatchesVersion("v1.5.2", "1.5.1"), /does not match/);
  assert.throws(() => validateTagMatchesVersion("1.5.1", "1.5.1"), /Invalid release tag/);

  const token = "ghp_secretTokenValue123456";
  const env = buildGitAuthEnv(token);
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.GIT_CONFIG_COUNT, "1");
  assert.equal(env.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
  assert.match(env.GIT_CONFIG_VALUE_0, /^AUTHORIZATION: basic /);

  const b64Header = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  const redacted = redactSecrets(`raw=${token} header=${b64Header}`, token);
  assert.equal(redacted.includes(token), false);
  assert.equal(redacted.includes(b64Header), false);
});

test("publish workflow enforces release identity before exposing the publish token", () => {
  const workflow = fs.readFileSync(path.join(import.meta.dirname, "../../.github/workflows/publish-plugin.yml"), "utf8");
  const identityCheck = workflow.indexOf("- name: Verify release identity");
  const publishStep = workflow.indexOf("- name: Publish plugin payload");
  assert.ok(identityCheck >= 0);
  assert.ok(publishStep > identityCheck);
  assert.match(workflow, /workflow_dispatch is validation-only; live publishing requires the approved release tag workflow/);
  assert.match(workflow, /Release tag '.+' does not match package\.json tag/);
  assert.match(workflow, /INPUT_TAG/);
  assert.match(
    workflow,
    /APEX_PLUGINS_PUBLISH_TOKEN: \$\{\{ github\.event_name == 'push' && secrets\.APEX_PLUGINS_PUBLISH_TOKEN \|\| '' \}\}/,
  );
});

test("publishPlugins pushes atomically, supports idempotent reruns, rejects conflicting tags, and redacts clone errors", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apex-publish-test-"));
  const targetBare = path.join(root, "apex-plugins.git");
  const seedDir = path.join(root, "seed");
  const sourceRepo = path.join(root, "source");
  const builtDir = path.join(root, "dist/plugins");

  try {
    fs.mkdirSync(targetBare, { recursive: true });
    fs.mkdirSync(seedDir, { recursive: true });
    fs.mkdirSync(sourceRepo, { recursive: true });
    fs.mkdirSync(builtDir, { recursive: true });

    writeJson(path.join(sourceRepo, "package.json"), { name: "apex", version: "1.5.1" });
    fs.writeFileSync(path.join(builtDir, "README.md"), "# APEX Plugins v1.5.1\n", "utf8");
    const initialHash = hashTree(builtDir).sha256;
    fs.writeFileSync(path.join(root, "dist/plugins.sha256"), `${initialHash}  plugins\n`, "utf8");

    git(["init", "--bare", "--initial-branch=main", targetBare], root);
    git(["init", "--initial-branch=main"], seedDir);
    git(["config", "user.name", "Seed"], seedDir);
    git(["config", "user.email", "seed@example.com"], seedDir);
    fs.writeFileSync(path.join(seedDir, "LICENSE"), "MIT\n", "utf8");
    git(["add", "-A"], seedDir);
    git(["commit", "-m", "init"], seedDir);
    git(["remote", "add", "origin", targetBare], seedDir);
    git(["push", "-u", "origin", "main"], seedDir);

    const passValidate = async () => ({ ok: true, errors: [] });

    // First publish pushes main and tag atomically
    const first = await publishPlugins({
      push: true,
      tag: "v1.5.1",
      builtDir,
      targetRepo: targetBare,
      repoRoot: sourceRepo,
      validate: passValidate,
    });
    assert.equal(first.mode, "published");
    assert.match(first.commitSha, /^[0-9a-f]{40}$/);

    // Identical rerun with same tag is an idempotent noop
    const rerun = await publishPlugins({
      push: true,
      tag: "v1.5.1",
      builtDir,
      targetRepo: targetBare,
      repoRoot: sourceRepo,
      validate: passValidate,
    });
    assert.equal(rerun.mode, "noop-already-tagged");
    assert.equal(rerun.commitSha, first.commitSha);

    // Changed content with same existing tag must fail fast
    fs.writeFileSync(path.join(builtDir, "README.md"), "# APEX Plugins v1.5.1 modified\n", "utf8");
    fs.writeFileSync(path.join(root, "dist/plugins.sha256"), `${hashTree(builtDir).sha256}  plugins\n`, "utf8");
    await assert.rejects(
      () =>
        publishPlugins({
          push: true,
          tag: "v1.5.1",
          builtDir,
          targetRepo: targetBare,
          repoRoot: sourceRepo,
          validate: passValidate,
        }),
      /Refusing to overwrite existing remote tag v1\.5\.1/,
    );

    // Failing clone with a token must never leak raw or base64 token in error output
    const fakeToken = "ghp_CloneFailureSecret98765";
    const badRemote = path.join(root, `missing-${fakeToken}.git`);
    await assert.rejects(
      () =>
        publishPlugins({
          push: false,
          tag: "v1.5.1",
          builtDir,
          targetRepo: badRemote,
          token: fakeToken,
          repoRoot: sourceRepo,
          validate: passValidate,
        }),
      (err) => {
        assert.equal(err.message.includes(fakeToken), false);
        return true;
      },
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
