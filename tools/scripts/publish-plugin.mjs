#!/usr/bin/env node
/**
 * Stage (and optionally publish) the validated `dist/plugins/` marketplace payload
 * to `jonathan-vella/apex-plugins`.
 *
 * Usage:
 *   node tools/scripts/publish-plugin.mjs [--built-dir <dir>] [--push] [--tag v1.5.1]
 *
 * Defaults to dry-run staging only; requires explicit `--push` to push to GitHub.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPlugins, hashTree } from "./build-plugins.mjs";
import { validateBuiltPlugins } from "./validate-plugins.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TARGET_REPO = "https://github.com/jonathan-vella/apex-plugins.git";
const SEMVER_TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const DEFAULT_CI_AUTHOR_NAME = "github-actions[bot]";
const DEFAULT_CI_AUTHOR_EMAIL = "41898282+github-actions[bot]@users.noreply.github.com";

export function redactSecrets(text, token) {
  let out = String(text ?? "");
  if (!token) return out;
  const b64Header = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  const b64Raw = Buffer.from(token, "utf8").toString("base64");
  for (const secret of [b64Header, b64Raw, token]) {
    if (secret) out = out.replaceAll(secret, "[REDACTED]");
  }
  return out;
}

const INHERITED_GIT_REPO_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
];

export function buildGitAuthEnv(token = "") {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const key of INHERITED_GIT_REPO_VARS) delete env[key];
  delete env.GIT_CONFIG_COUNT;
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)) delete env[key];
  }
  if (token) {
    const b64 = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraheader";
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${b64}`;
  }
  return env;
}

export function validateTagMatchesVersion(tag, version) {
  if (!tag) return;
  if (!SEMVER_TAG_RE.test(tag)) {
    throw new Error(`Invalid release tag "${tag}": expected semver tag like v${version}`);
  }
  const expected = `v${version}`;
  if (tag !== expected) {
    throw new Error(`Release tag "${tag}" does not match package.json version "${version}" (expected "${expected}")`);
  }
}

function runGit(args, cwd, { env = process.env, token = "", allowFail = false } = {}) {
  const res = spawnSync("git", args, { cwd, env, encoding: "utf8", shell: false, windowsHide: true });
  if (res.error || res.status !== 0) {
    if (allowFail) return { ok: false, stdout: (res.stdout || "").trim(), stderr: (res.stderr || "").trim() };
    const detail = `${res.stdout || ""}\n${res.stderr || ""}\n${res.error?.message || ""}`.trim();
    throw new Error(redactSecrets(`git ${args.join(" ")} failed:\n${detail}`, token));
  }
  return { ok: true, stdout: (res.stdout || "").trim(), stderr: (res.stderr || "").trim() };
}

function ensureGitIdentity(stageDir, env, token) {
  const name = runGit(["config", "--get", "user.name"], stageDir, { env, token, allowFail: true });
  const email = runGit(["config", "--get", "user.email"], stageDir, { env, token, allowFail: true });
  if (!name.ok || !name.stdout) {
    runGit(["config", "user.name", process.env.GIT_AUTHOR_NAME || DEFAULT_CI_AUTHOR_NAME], stageDir, { env, token });
  }
  if (!email.ok || !email.stdout) {
    runGit(["config", "user.email", process.env.GIT_AUTHOR_EMAIL || DEFAULT_CI_AUTHOR_EMAIL], stageDir, { env, token });
  }
}

function resolveRemoteTagSha(stageDir, tag, env, token) {
  const res = runGit(["ls-remote", "--tags", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`], stageDir, { env, token });
  if (!res.stdout) return null;
  const lines = res.stdout.split(/\r?\n/).filter(Boolean);
  const peeled = lines.find((l) => l.endsWith(`refs/tags/${tag}^{}`));
  const direct = lines.find((l) => l.endsWith(`refs/tags/${tag}`));
  const match = peeled || direct;
  return match ? match.split(/\s+/)[0] : null;
}

export async function publishPlugins({
  push = false,
  tag = null,
  builtDir = null,
  targetRepo = TARGET_REPO,
  token = process.env.APEX_PLUGINS_PUBLISH_TOKEN ?? "",
  repoRoot = REPO_ROOT,
  validate = validateBuiltPlugins,
} = {}) {
  const version = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")).version;
  validateTagMatchesVersion(tag, version);

  let outputDir;
  let sha256;
  let fileCount;
  if (builtDir) {
    outputDir = path.resolve(builtDir);
    if (!fs.existsSync(outputDir)) {
      throw new Error(`Built plugin directory not found: ${outputDir}`);
    }
    const hashed = hashTree(outputDir);
    sha256 = hashed.sha256;
    fileCount = hashed.files.length;
    const shaFile = path.join(path.dirname(outputDir), "plugins.sha256");
    if (path.basename(outputDir) === "plugins" && fs.existsSync(shaFile)) {
      const recorded = fs.readFileSync(shaFile, "utf8").trim().split(/\s+/)[0];
      if (recorded && recorded !== sha256) {
        throw new Error(`Built tree hash ${sha256} does not match ${shaFile} (${recorded})`);
      }
    }
  } else {
    const built = buildPlugins();
    outputDir = built.outputDir;
    sha256 = built.sha256;
    fileCount = built.fileCount;
  }

  const validation = await validate({ builtDir: outputDir });
  if (!validation.ok) {
    throw new Error(`Refusing to publish invalid payload:\n${validation.errors.join("\n")}`);
  }

  const gitEnv = buildGitAuthEnv(token);
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-plugins-publish-"));
  try {
    runGit(["clone", "--depth", "1", targetRepo, stageDir], repoRoot, { env: gitEnv, token });
    for (const entry of fs.readdirSync(stageDir)) {
      if (entry === ".git" || entry === ".gitattributes" || entry === "LICENSE") continue;
      fs.rmSync(path.join(stageDir, entry), { recursive: true, force: true });
    }
    fs.cpSync(outputDir, stageDir, { recursive: true });
    runGit(["add", "-A"], stageDir, { env: gitEnv, token });
    const status = runGit(["status", "--short"], stageDir, { env: gitEnv, token }).stdout;

    if (!push) {
      return {
        mode: "dry-run",
        targetRepo,
        version,
        tag,
        sha256,
        fileCount,
        stagedChanges: status ? status.split(/\r?\n/).length : 0,
      };
    }

    const headSha = runGit(["rev-parse", "HEAD"], stageDir, { env: gitEnv, token }).stdout;
    const remoteTagSha = tag ? resolveRemoteTagSha(stageDir, tag, gitEnv, token) : null;

    if (remoteTagSha) {
      if (!status && remoteTagSha === headSha) {
        return {
          mode: "noop-already-tagged",
          targetRepo,
          version,
          tag,
          sha256,
          commitSha: headSha,
          message: `No content changes and tag ${tag} already points to ${headSha}.`,
        };
      }
      throw new Error(
        `Refusing to overwrite existing remote tag ${tag} on ${targetRepo} (remote=${remoteTagSha}, stagedChanges=${status ? "yes" : "no"}).`,
      );
    }

    if (!status) {
      if (!tag) {
        return { mode: "noop", targetRepo, version, sha256, commitSha: headSha, message: "No changes to publish." };
      }
      ensureGitIdentity(stageDir, gitEnv, token);
      runGit(["tag", "-a", tag, "-m", `APEX Plugins ${tag}`], stageDir, { env: gitEnv, token });
      runGit(["push", "origin", `refs/tags/${tag}`], stageDir, { env: gitEnv, token });
      return { mode: "tagged-existing", targetRepo, version, tag, sha256, commitSha: headSha };
    }

    ensureGitIdentity(stageDir, gitEnv, token);
    runGit(["commit", "-m", `release: publish apex-plugins v${version} (${sha256.slice(0, 12)})`], stageDir, {
      env: gitEnv,
      token,
    });
    const commitSha = runGit(["rev-parse", "HEAD"], stageDir, { env: gitEnv, token }).stdout;

    if (tag) {
      runGit(["tag", "-a", tag, "-m", `APEX Plugins ${tag}`], stageDir, { env: gitEnv, token });
      runGit(["push", "--atomic", "origin", "HEAD:main", `refs/tags/${tag}`], stageDir, { env: gitEnv, token });
    } else {
      runGit(["push", "origin", "HEAD:main"], stageDir, { env: gitEnv, token });
    }

    return { mode: "published", targetRepo, version, tag, sha256, commitSha };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

if (
  !globalThis.__APEX_MCP_BUNDLED__ &&
  process.argv[1] &&
  path.basename(process.argv[1]) === "publish-plugin.mjs" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const argv = process.argv.slice(2);
  const push = argv.includes("--push");
  const tagIdx = argv.indexOf("--tag");
  const tag = tagIdx >= 0 ? argv[tagIdx + 1] : null;
  const builtDirIdx = argv.indexOf("--built-dir");
  const builtDir = builtDirIdx >= 0 ? argv[builtDirIdx + 1] : null;
  console.log(JSON.stringify(await publishPlugins({ push, tag, builtDir }), null, 2));
}
