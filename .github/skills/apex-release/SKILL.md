---
name: apex-release
description: Repo-only maintainer release workflow for APEX. Drafts CHANGELOG.md notes from commits since the last tag, runs npm run release:plugin to open the release PR, and verifies the automated publish-plugin.yml rollout to jonathan-vella/apex-plugins. Never packaged into dist/plugins/.
---

# APEX Maintainer Release Workflow

This skill lives under `.github/skills/apex-release/` and is **repo-only** (excluded from `dist/plugins/`). Use it when cutting a new `apex@apex-plugins` release. For one-time token/environment setup, see `docs/OPERATIONAL-RUNBOOK.md` Section 7.

## 1. Preflight & Changelog Draft

1. Sync with `origin/main` and confirm a clean working tree:
   ```bash
   git fetch --tags origin main
   ```
2. Find the latest `v*` tag and inspect commits since it:
   ```bash
   LAST_TAG="$(git describe --tags --abbrev=0 --match 'v*' origin/main)"
   git --no-pager log --oneline "${LAST_TAG}..origin/main"
   git --no-pager diff --name-only "${LAST_TAG}..origin/main" -- actions/
   ```
3. Check for open PRs that should land before the release (`gh pr list --state open`).
4. Recommend `patch`, `minor`, or `major` from the commit list. Confirm the bump level with the maintainer if ambiguous.

## 2. Open the Release PR

- **If `## [Unreleased]` in `CHANGELOG.md` is already populated on `origin/main`**, run:
  ```bash
  npm run release:plugin -- <patch|minor|major|X.Y.Z> --dry-run
  npm run release:plugin -- <patch|minor|major|X.Y.Z> --push
  ```
- **If `## [Unreleased]` is empty on `origin/main`**, draft Keep-a-Changelog bullets (`Added`, `Changed`, `Fixed`, `Security`, referencing `#NNN`) on a new `release/vX.Y.Z` branch, then run the manifest bumper and open the PR:
  ```bash
  git checkout -b release/vX.Y.Z origin/main
  # edit CHANGELOG.md under ## [Unreleased], then:
  node -e "import('./tools/scripts/release-plugin.mjs').then(({updateVersionFiles}) => updateVersionFiles(process.cwd(), 'X.Y.Z', new Date().toISOString().slice(0, 10)))"
  npm run build:plugins && npm run validate:plugins
  git add package.json package-lock.json plugins/apex/plugin.json .github/plugin/marketplace.json tools/mcp-servers/apex-mcp/package.json tools/mcp-servers/apex-mcp/package-lock.json CHANGELOG.md
  git commit -m "release: vX.Y.Z"
  git push -u origin release/vX.Y.Z
  gh pr create --head release/vX.Y.Z --base main --title "release: vX.Y.Z" --body "Bumps APEX plugin manifests and lockfiles to X.Y.Z and promotes CHANGELOG.md. Merging to main triggers publish-plugin.yml."
  ```
- Watch PR checks (`gh pr checks <PR> --watch`) and resolve any review comments. Name the exact PR number when telling the maintainer it is ready to merge.

## 3. Verify Exact Release Bytes in CLI and App

After the release PR is opened and updated:

1. Bind acceptance to the exact PR head:
   ```bash
   gh pr view <PR> --json headRefOid --jq .headRefOid
   git rev-parse HEAD
   ```
   The SHAs must match.
2. Build from that exact checkout and record the package digest:
   ```bash
   npm run build:plugins
   npm run validate:plugins
   ```
3. Run the isolated CLI acceptance against those exact bytes (`npm run smoke:plugins` plus the Stage 1/2 checks in `apex-testing`).
4. In a fresh Copilot App session, install or load the same materialized package bytes and prove MCP discovery plus `PreToolUse` denial with a credential-free marker shim. Record the CLI version, App version, PR head SHA, package digest, and both results in the release PR.
5. Refuse publish if the PR head, package digest, or either host acceptance result is missing or stale.

## 4. Verify Automated Publish

Merging the `release: vX.Y.Z` PR (squash merge, keeping title `release: vX.Y.Z`) automatically triggers `.github/workflows/publish-plugin.yml`:

1. Watch the run:
   ```bash
   gh run list --workflow=publish-plugin.yml --limit 1 --json databaseId,status,url
   gh run watch <run-id> --exit-status
   ```
2. Verify the published tag and peeled commit SHA on `jonathan-vella/apex-plugins`:
   ```bash
   git ls-remote https://github.com/jonathan-vella/apex-plugins.git refs/heads/main "refs/tags/vX.Y.Z^{}"
   ```
3. Confirm the GitHub Release exists on `jonathan-vella/apex` (`gh release view vX.Y.Z`).
4. **Follow-up if `actions/` changed**: Open a small follow-up PR updating `DEFAULT_PLUGINS_REF` and `DEFAULT_PLUGINS_TAG_COMMENT` in `tools/scripts/apex-onboard.mjs` with the peeled `apex-plugins` commit SHA.

## Guardrails

- Never run `publish-plugin.mjs --push` locally from a developer worktree; let `publish-plugin.yml` publish from clean `main`.
- Never push directly to `main`; branch protection requires a PR.
- Keep `CHANGELOG.md` `## [Unreleased]` non-empty before cutting a release.
