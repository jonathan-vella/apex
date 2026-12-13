#!/usr/bin/env node
/**
 * One-step APEX plugin release preparation script.
 *
 * Usage:
 *   npm run release:plugin -- <patch|minor|major|X.Y.Z> [--dry-run] [--push]
 *
 * Preflights clean `main` synced with `origin/main`, git identity, tag uniqueness,
 * and non-empty `## [Unreleased]` in `CHANGELOG.md`, then bumps all plugin version
 * files, validates the built payload, commits `release: vX.Y.Z`, and creates an
 * annotated `vX.Y.Z` tag.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

export const VERSION_FILES = [
  "package.json",
  "package-lock.json",
  "plugins/apex/plugin.json",
  ".github/plugin/marketplace.json",
  "tools/mcp-servers/apex-mcp/package.json",
  "tools/mcp-servers/apex-mcp/package-lock.json",
  "CHANGELOG.md",
];

const INHERITED_GIT_REPO_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
];

function runCmd(cmd, args, cwd, { allowFail = false } = {}) {
  const env = { ...process.env };
  if (cmd === "git") {
    for (const key of INHERITED_GIT_REPO_VARS) delete env[key];
  }
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: "utf8",
    shell: process.platform === "win32" && cmd === "npm",
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    if (allowFail) return { ok: false, stdout: (res.stdout || "").trim(), stderr: (res.stderr || "").trim() };
    throw new Error(`${cmd} ${args.join(" ")} failed:\n${res.stdout || ""}\n${res.stderr || ""}\n${res.error?.message || ""}`.trim());
  }
  return { ok: true, stdout: (res.stdout || "").trim(), stderr: (res.stderr || "").trim() };
}

export function bumpSemver(current, spec) {
  const curMatch = SEMVER_RE.exec(String(current || "").trim());
  if (!curMatch) throw new Error(`Invalid current version "${current}"`);
  let major = Number(curMatch[1]);
  let minor = Number(curMatch[2]);
  let patch = Number(curMatch[3]);

  if (spec === "patch") return `${major}.${minor}.${patch + 1}`;
  if (spec === "minor") return `${major}.${minor + 1}.0`;
  if (spec === "major") return `${major + 1}.0.0`;
  if (SEMVER_RE.test(String(spec || "").trim())) {
    const next = String(spec).trim();
    if (next === current) throw new Error(`Target version "${next}" matches current version "${current}"`);
    return next;
  }
  throw new Error(`Invalid bump specifier "${spec}": expected patch, minor, major, or X.Y.Z`);
}

export function promoteChangelog(markdown, nextVersion, dateStr) {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const unreleasedRe = /^## \[Unreleased\][ \t]*\n/m;
  const match = unreleasedRe.exec(normalized);
  if (!match) {
    throw new Error('CHANGELOG.md is missing a "## [Unreleased]" heading');
  }
  const bodyStart = match.index + match[0].length;
  const rest = normalized.slice(bodyStart);
  const nextHeadingMatch = /^## \[/m.exec(rest);
  const unreleasedBody = (nextHeadingMatch ? rest.slice(0, nextHeadingMatch.index) : rest).trim();
  if (!unreleasedBody) {
    throw new Error('CHANGELOG.md "## [Unreleased]" section is empty; document release notes before tagging');
  }
  const afterUnreleased = nextHeadingMatch ? rest.slice(nextHeadingMatch.index) : "";
  const prefix = normalized.slice(0, match.index);
  const promoted = `## [Unreleased]\n\n## [${nextVersion}] - ${dateStr}\n\n${unreleasedBody}\n\n`;
  return `${prefix}${promoted}${afterUnreleased}`.replace(/\n{3,}/g, "\n\n");
}

function updateJsonFile(filePath, mutator) {
  const raw = fs.readFileSync(filePath, "utf8");
  const data = JSON.parse(raw);
  mutator(data);
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}${eol}`, "utf8");
}

export function updateVersionFiles(repoRoot, nextVersion, dateStr) {
  updateJsonFile(path.join(repoRoot, "package.json"), (d) => {
    d.version = nextVersion;
  });
  updateJsonFile(path.join(repoRoot, "package-lock.json"), (d) => {
    d.version = nextVersion;
    if (d.packages?.[""]) d.packages[""].version = nextVersion;
  });
  updateJsonFile(path.join(repoRoot, "plugins/apex/plugin.json"), (d) => {
    d.version = nextVersion;
  });
  updateJsonFile(path.join(repoRoot, ".github/plugin/marketplace.json"), (d) => {
    if (d.metadata) d.metadata.version = nextVersion;
    for (const p of d.plugins ?? []) p.version = nextVersion;
  });
  updateJsonFile(path.join(repoRoot, "tools/mcp-servers/apex-mcp/package.json"), (d) => {
    d.version = nextVersion;
  });
  updateJsonFile(path.join(repoRoot, "tools/mcp-servers/apex-mcp/package-lock.json"), (d) => {
    d.version = nextVersion;
    if (d.packages?.[""]) d.packages[""].version = nextVersion;
  });
  const changelogPath = path.join(repoRoot, "CHANGELOG.md");
  const nextChangelog = promoteChangelog(fs.readFileSync(changelogPath, "utf8"), nextVersion, dateStr);
  fs.writeFileSync(changelogPath, nextChangelog, "utf8");
}

export function releasePlugin({
  bump,
  dryRun = false,
  push = false,
  repoRoot = REPO_ROOT,
  today = new Date().toISOString().slice(0, 10),
  skipValidation = false,
} = {}) {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const currentVersion = rootPkg.version;
  const nextVersion = bumpSemver(currentVersion, bump);
  const tag = `v${nextVersion}`;

  const branch = runCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], repoRoot).stdout;
  if (branch !== "main") {
    throw new Error(`Releases must be cut from branch "main" (current branch: "${branch}")`);
  }
  const dirty = runCmd("git", ["status", "--porcelain"], repoRoot).stdout;
  if (dirty) {
    throw new Error(`Working tree is not clean; commit or stash changes first:\n${dirty}`);
  }

  runCmd("git", ["fetch", "--no-tags", "origin", "main"], repoRoot);
  const headSha = runCmd("git", ["rev-parse", "HEAD"], repoRoot).stdout;
  const originMainSha = runCmd("git", ["rev-parse", "origin/main"], repoRoot).stdout;
  if (headSha !== originMainSha) {
    throw new Error(`Local main (${headSha}) does not match origin/main (${originMainSha}); pull or rebase first`);
  }

  const gitName = runCmd("git", ["config", "--get", "user.name"], repoRoot, { allowFail: true });
  const gitEmail = runCmd("git", ["config", "--get", "user.email"], repoRoot, { allowFail: true });
  if (!gitName.ok || !gitName.stdout || !gitEmail.ok || !gitEmail.stdout) {
    throw new Error("Both git user.name and git user.email must be configured before cutting a release");
  }

  const localTag = runCmd("git", ["tag", "-l", tag], repoRoot).stdout;
  if (localTag === tag) {
    throw new Error(`Tag "${tag}" already exists locally`);
  }
  const remoteTag = runCmd("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`], repoRoot).stdout;
  if (remoteTag) {
    throw new Error(`Tag "${tag}" already exists on origin`);
  }

  // Validate CHANGELOG.md before touching any files.
  promoteChangelog(fs.readFileSync(path.join(repoRoot, "CHANGELOG.md"), "utf8"), nextVersion, today);

  const pushCommand = `git push --atomic origin refs/heads/main refs/tags/${tag}`;
  if (dryRun) {
    return {
      mode: "dry-run",
      currentVersion,
      nextVersion,
      tag,
      date: today,
      files: VERSION_FILES,
      nextPushCommand: pushCommand,
    };
  }

  updateVersionFiles(repoRoot, nextVersion, today);

  if (!skipValidation) {
    runCmd("npm", ["run", "build:plugins"], repoRoot);
    runCmd("npm", ["run", "validate:plugins"], repoRoot);
  }

  let committed = false;
  let tagged = false;
  try {
    runCmd("git", ["add", ...VERSION_FILES], repoRoot);
    runCmd("git", ["commit", "-m", `release: ${tag}`], repoRoot);
    committed = true;
    runCmd("git", ["tag", "-a", tag, "-m", `APEX ${tag}`], repoRoot);
    tagged = true;
    if (push) {
      runCmd("git", ["push", "--atomic", "origin", "refs/heads/main", `refs/tags/${tag}`], repoRoot);
    }
  } catch (err) {
    const recovery = [];
    if (tagged) recovery.push(`git tag -d ${tag}`);
    if (committed) recovery.push("git reset --hard HEAD~1");
    const suffix = recovery.length > 0 ? `\nRecovery: ${recovery.join(" && ")}` : "";
    throw new Error(`${err.message}${suffix}`);
  }

  return {
    mode: push ? "pushed" : "tagged-local",
    currentVersion,
    nextVersion,
    tag,
    date: today,
    files: VERSION_FILES,
    nextPushCommand: pushCommand,
  };
}

if (
  !globalThis.__APEX_MCP_BUNDLED__ &&
  process.argv[1] &&
  path.basename(process.argv[1]) === "release-plugin.mjs" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("--dry-run");
  const push = argv.includes("--push");
  const bump = argv.find((a) => !a.startsWith("--"));
  if (!bump) {
    console.error("Usage: npm run release:plugin -- <patch|minor|major|X.Y.Z> [--dry-run] [--push]");
    process.exit(1);
  }
  console.log(JSON.stringify(releasePlugin({ bump, dryRun, push }), null, 2));
}
