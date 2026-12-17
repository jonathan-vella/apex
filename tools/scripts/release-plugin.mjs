#!/usr/bin/env node
/**
 * One-step APEX plugin release preparation script (PR-based for branch-protected `main`).
 *
 * Usage:
 *   npm run release:plugin -- <patch|minor|major|X.Y.Z> [--dry-run] [--push]
 *
 * Preflights a clean tree at `origin/main`, git identity, branch/tag uniqueness,
 * and non-empty `## [Unreleased]` in `CHANGELOG.md`, then creates `release/vX.Y.Z`,
 * bumps all plugin manifests/lockfiles + `CHANGELOG.md`, validates the built payload,
 * commits `release: vX.Y.Z`, and (with `--push`) pushes the branch and opens the PR.
 * Merging the PR to `main` automatically triggers `publish-plugin.yml`.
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
  "plugins/apex-diagrams/plugin.json",
  "plugins/apex-rfi-rfp/plugin.json",
  "plugins/apex-ops/plugin.json",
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

export function extractChangelogSection(markdown, version) {
  const normalized = String(markdown || "").replace(/\r\n/g, "\n");
  const escaped = String(version || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headingRe = new RegExp(`^## \\[${escaped}\\][^\\n]*\\n`, "m");
  const match = headingRe.exec(normalized);
  if (!match) return "";
  const rest = normalized.slice(match.index + match[0].length);
  const nextHeading = /^## \[/m.exec(rest);
  return (nextHeading ? rest.slice(0, nextHeading.index) : rest).trim();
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
  for (const pluginRel of [
    "plugins/apex/plugin.json",
    "plugins/apex-diagrams/plugin.json",
    "plugins/apex-rfi-rfp/plugin.json",
    "plugins/apex-ops/plugin.json",
  ]) {
    const pJson = path.join(repoRoot, pluginRel);
    if (fs.existsSync(pJson)) {
      updateJsonFile(pJson, (d) => {
        d.version = nextVersion;
      });
    }
  }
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
  createPr = true,
  repoRoot = REPO_ROOT,
  today = new Date().toISOString().slice(0, 10),
  skipValidation = false,
} = {}) {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const currentVersion = rootPkg.version;
  const nextVersion = bumpSemver(currentVersion, bump);
  const tag = `v${nextVersion}`;
  const releaseBranch = `release/${tag}`;

  const dirty = runCmd("git", ["status", "--porcelain"], repoRoot).stdout;
  if (dirty) {
    throw new Error(`Working tree is not clean; commit or stash changes first:\n${dirty}`);
  }

  runCmd("git", ["fetch", "--no-tags", "origin", "main"], repoRoot);
  const headSha = runCmd("git", ["rev-parse", "HEAD"], repoRoot).stdout;
  const originMainSha = runCmd("git", ["rev-parse", "origin/main"], repoRoot).stdout;
  if (headSha !== originMainSha) {
    throw new Error(`HEAD (${headSha}) does not match origin/main (${originMainSha}); sync with main first`);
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

  const localBranch = runCmd("git", ["branch", "--list", releaseBranch], repoRoot).stdout;
  if (localBranch) {
    throw new Error(`Release branch "${releaseBranch}" already exists locally`);
  }
  const remoteBranch = runCmd("git", ["ls-remote", "--heads", "origin", `refs/heads/${releaseBranch}`], repoRoot).stdout;
  if (remoteBranch) {
    throw new Error(`Release branch "${releaseBranch}" already exists on origin`);
  }

  // Validate CHANGELOG.md before touching any files.
  promoteChangelog(fs.readFileSync(path.join(repoRoot, "CHANGELOG.md"), "utf8"), nextVersion, today);

  const prTitle = `release: ${tag}`;
  const prBody = `Bumps APEX plugin manifests and lockfiles to \`${nextVersion}\` and promotes \`CHANGELOG.md\`. Merging this PR to \`main\` automatically tags \`${tag}\`, creates the GitHub Release, and publishes to \`jonathan-vella/apex-plugins\`.`;
  const nextCommand = `git push -u origin ${releaseBranch} && gh pr create --head ${releaseBranch} --base main --title "${prTitle}"`;

  if (dryRun) {
    return {
      mode: "dry-run",
      currentVersion,
      nextVersion,
      tag,
      branch: releaseBranch,
      date: today,
      files: VERSION_FILES,
      nextCommand,
    };
  }

  const startBranch = runCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], repoRoot).stdout;
  let branchCreated = false;
  let committed = false;
  let pushed = false;
  try {
    runCmd("git", ["checkout", "-b", releaseBranch], repoRoot);
    branchCreated = true;

    updateVersionFiles(repoRoot, nextVersion, today);

    if (!skipValidation) {
      runCmd("npm", ["run", "build:plugins"], repoRoot);
      runCmd("npm", ["run", "validate:plugins"], repoRoot);
    }

    runCmd("git", ["add", ...VERSION_FILES], repoRoot);
    runCmd("git", ["commit", "-m", prTitle], repoRoot);
    committed = true;

    let prUrl = null;
    if (push) {
      runCmd("git", ["push", "-u", "origin", `refs/heads/${releaseBranch}`], repoRoot);
      pushed = true;
      if (createPr) {
        prUrl = runCmd(
          "gh",
          ["pr", "create", "--head", releaseBranch, "--base", "main", "--title", prTitle, "--body", prBody],
          repoRoot,
        ).stdout;
      }
    }

    return {
      mode: push ? (prUrl ? "pr-opened" : "branch-pushed") : "branch-ready",
      currentVersion,
      nextVersion,
      tag,
      branch: releaseBranch,
      date: today,
      files: VERSION_FILES,
      ...(prUrl ? { prUrl } : {}),
      nextCommand,
    };
  } catch (err) {
    let recovery = "";
    if (pushed) {
      recovery = `\nRecovery: retry PR creation with: gh pr create --head ${releaseBranch} --base main --title "${prTitle}" (or clean up with: git push origin --delete ${releaseBranch} && git checkout ${startBranch} && git branch -D ${releaseBranch})`;
    } else if (committed) {
      recovery = `\nRecovery: git checkout ${startBranch} && git branch -D ${releaseBranch}`;
    } else if (branchCreated) {
      recovery = `\nRecovery: git reset --hard HEAD && git checkout ${startBranch} && git branch -D ${releaseBranch}`;
    }
    throw new Error(`${err.message}${recovery}`);
  }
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
