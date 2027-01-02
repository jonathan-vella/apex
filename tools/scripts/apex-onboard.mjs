#!/usr/bin/env node
/**
 * APEX Repository Onboarding Engine & Standalone CLI (`apex-onboard.mjs`).
 *
 * Zero external dependencies (Node 26 LTS).
 * Supports both:
 *   - Interactive `/apex-onboard` skill (via --dry-run / --json / explicit flags)
 *   - Standalone CLI usage (`node apex-onboard.mjs [options]`)
 *
 * Implements 5 opt-in, idempotent onboarding modules:
 *   1. governance-baseline : Least-privilege Entra OIDC bootstrap + scheduled GH Action
 *   2. git-hooks           : Windows-safe lefthook.yml + staged-content secret/IaC hooks
 *   3. repo-hygiene        : Managed .gitignore block + .apex/defaults.json (repo-defaults-v1)
 *   4. copilot-hooks       : Advisory repo-level .github/hooks/apex-repo-hooks.json
 *   5. ci-iac-validation   : Read-only PR CI workflow for Bicep / Terraform validation
 */

import { spawnSync } from "node:child_process";
import "./_lib/safe-exec-path.mjs";
import { isDirectCliInvocation } from "./_lib/cli-entry.mjs";
import { isContainedFileOrMissing, isWithinRoot, resolveContainedPath } from "./_lib/workspace-containment.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ALL_MODULES = [
  "governance-baseline",
  "git-hooks",
  "repo-hygiene",
  "copilot-hooks",
  "ci-iac-validation",
];

// Exact 7 read-only ARM actions required for MG traversal + discover.py
export const CUSTOM_ROLE_NAME = "APEX Policy Baseline Reader";
export const CUSTOM_ROLE_ACTIONS = [
  "Microsoft.Management/managementGroups/read",
  "Microsoft.Management/managementGroups/descendants/read",
  "Microsoft.Resources/subscriptions/read",
  "Microsoft.Authorization/policyAssignments/read",
  "Microsoft.Authorization/policyDefinitions/read",
  "Microsoft.Authorization/policySetDefinitions/read",
  "Microsoft.Authorization/policyExemptions/read",
];

// Verified GA commit SHAs (zero unpinned @vN tags in generated workflows)
export const PINNED_ACTIONS = {
  checkout: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
  setupPython: "actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7.1.0",
  azureLogin: "azure/login@7184910d9eb2b1c5e48f7073824a90609bb9b6d6 # v2.3.1",
  setupTerraform: "hashicorp/setup-terraform@b9cd54a3c349d3f38e8881555d616ced269862dd # v3.1.2",
};

const BEGIN_MARKER = "# BEGIN APEX MANAGED";
const END_MARKER = "# END APEX MANAGED";
export const DEFAULT_PLUGINS_REF = "dbfd75434133627ebf6fa2b90f1497acd64fb9ea";
const DEFAULT_PLUGINS_TAG_COMMENT = " # v1.5.0";
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const REGION_RE = /^[a-z0-9]{2,32}$/;
const PREFIX_RE = /^[a-z0-9-]{0,16}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,100}$/;
const MANAGEMENT_GROUP_RE = /^(?:[A-Za-z0-9]|[A-Za-z0-9][A-Za-z0-9_.()-]{0,88}[A-Za-z0-9_()-])$/;

function bashSingleQuote(value) {
  return `'${String(value).replaceAll("'", "'\"'\"'")}'`;
}

function powershellSingleQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function normalizeLf(text) {
  return String(text).replace(/\r\n/g, "\n");
}

export function sanitizedGitEnv(baseEnv = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (/^GIT_/i.test(key)) continue;
    env[key] = value;
  }
  return env;
}

function runCmd(cmd, args, cwd) {
  const res = spawnSync(cmd, args, {
    cwd,
    env: sanitizedGitEnv(),
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  return {
    ok: !res.error && res.status === 0,
    status: res.status ?? 1,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
  };
}

// Absolute PATH entries only: inspect and dry runs must never execute code from the target repository.
function findLefthookCommand(root) {
  const realRoot = fs.realpathSync(root);
  const name = process.platform === "win32" ? "lefthook.exe" : "lefthook";
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const cmd = path.join(dir, name);
    try {
      if (isWithinRoot(realRoot, fs.realpathSync(cmd))) continue;
    } catch {
      continue;
    }
    if (runCmd(cmd, ["version"], root).ok) return { cmd, prefixArgs: [] };
  }
  return null;
}

function lefthookInstallHint() {
  if (process.platform === "win32") return "winget install --id evilmartians.lefthook --exact";
  if (process.platform === "darwin") return "brew install lefthook";
  return "npm install -g lefthook";
}

export function validateRepoDefaults(doc) {
  const errors = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return ["repo defaults root must be an object"];
  }
  const allowed = new Set([
    "schema_version",
    "iac_tool",
    "default_region",
    "naming_prefix",
    "mandatory_tags",
    "policy_source_mode",
    "management_group_id",
  ]);
  for (const key of Object.keys(doc)) {
    if (!allowed.has(key)) errors.push(`unexpected key '${key}'`);
  }
  if (doc.schema_version !== "repo-defaults-v1") {
    errors.push(`schema_version must be 'repo-defaults-v1'`);
  }
  if (!["bicep", "terraform", "both"].includes(doc.iac_tool)) {
    errors.push(`iac_tool must be 'bicep', 'terraform', or 'both'`);
  }
  if (typeof doc.default_region !== "string" || !REGION_RE.test(doc.default_region)) {
    errors.push(`default_region must be a lowercase alphanumeric Azure region (e.g. 'swedencentral')`);
  }
  if (doc.naming_prefix !== undefined && (typeof doc.naming_prefix !== "string" || !PREFIX_RE.test(doc.naming_prefix))) {
    errors.push(`naming_prefix must match ^[a-z0-9-]{0,16}$`);
  }
  if (doc.mandatory_tags !== undefined) {
    if (!doc.mandatory_tags || typeof doc.mandatory_tags !== "object" || Array.isArray(doc.mandatory_tags)) {
      errors.push(`mandatory_tags must be an object of string values`);
    } else {
      for (const [k, v] of Object.entries(doc.mandatory_tags)) {
        if (typeof v !== "string") errors.push(`mandatory_tags.${k} must be a string`);
      }
    }
  }
  if (doc.policy_source_mode !== undefined && !["target-verified", "assumed-corp", "ask"].includes(doc.policy_source_mode)) {
    errors.push(`policy_source_mode must be 'target-verified', 'assumed-corp', or 'ask'`);
  }
  if (
    doc.management_group_id !== undefined &&
    (typeof doc.management_group_id !== "string" || !MANAGEMENT_GROUP_RE.test(doc.management_group_id))
  ) {
    errors.push(`management_group_id must be 1-90 allowed Azure management group identifier characters`);
  }
  return errors;
}

export function loadRepoDefaults(workspaceRoot) {
  const filePath = path.join(path.resolve(workspaceRoot), ".apex", "defaults.json");
  if (!fs.existsSync(filePath)) {
    return { found: false, path: ".apex/defaults.json", defaults: null, errors: [] };
  }
  if (!isContainedFileOrMissing(fs.realpathSync(workspaceRoot), ".apex/defaults.json")) {
    return {
      found: true,
      path: ".apex/defaults.json",
      defaults: null,
      errors: ["Refusing to read .apex/defaults.json: it is linked or not a regular file"],
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const errors = validateRepoDefaults(parsed);
    return {
      found: true,
      path: ".apex/defaults.json",
      defaults: errors.length === 0 ? parsed : null,
      errors,
    };
  } catch (err) {
    return {
      found: true,
      path: ".apex/defaults.json",
      defaults: null,
      errors: [`Failed to parse .apex/defaults.json: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
}

export function mergeManagedBlock(existingContent, managedBody) {
  const block = `${BEGIN_MARKER}\n${normalizeLf(managedBody).trimEnd()}\n${END_MARKER}`;
  if (!existingContent) return `${block}\n`;
  const normalized = normalizeLf(existingContent);
  const startIdx = normalized.indexOf(BEGIN_MARKER);
  const endIdx = normalized.indexOf(END_MARKER);
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = normalized.slice(0, startIdx);
    const after = normalized.slice(endIdx + END_MARKER.length);
    return `${before}${block}${after.startsWith("\n") ? after : `\n${after}`}`;
  }
  const sep = normalized.endsWith("\n") ? "\n" : "\n\n";
  return `${normalized}${sep}${block}\n`;
}

export function mergeLefthookYaml(existingContent, iacTool) {
  const managedCommands = [
    "    apex-secret-guard:",
    "      run: node scripts/hooks/apex-secret-guard.mjs",
  ];
  if (iacTool === "bicep" || iacTool === "both") {
    managedCommands.push(
      "    apex-bicep-lint:",
      "      glob: '*.bicep'",
      "      run: bash scripts/hooks/apex-iac-lint.sh bicep",
    );
  }
  if (iacTool === "terraform" || iacTool === "both") {
    managedCommands.push(
      "    apex-terraform-lint:",
      "      glob: '*.tf'",
      "      run: bash scripts/hooks/apex-iac-lint.sh terraform",
    );
  }

  const managedSnippet = `${BEGIN_MARKER}\n${managedCommands.join("\n")}\n${END_MARKER}`;
  if (!existingContent || !existingContent.trim()) {
    return `# lefthook.yml - Advisory developer Git hooks (single-line, no double quotes for Windows)\n\npre-commit:\n  parallel: true\n  commands:\n${managedSnippet}\n`;
  }

  const normalized = normalizeLf(existingContent);
  const startIdx = normalized.indexOf(BEGIN_MARKER);
  const endIdx = normalized.indexOf(END_MARKER);
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = normalized.slice(0, startIdx);
    const after = normalized.slice(endIdx + END_MARKER.length);
    return `${before}${managedSnippet}${after.startsWith("\n") ? after : `\n${after}`}`;
  }

  // Linear-time line scan (no backtracking regex): locate top-level `pre-commit:` block
  const lines = normalized.split("\n");
  const preCommitIdx = lines.findIndex((line) => /^pre-commit:\s*(?:#.*)?$/.test(line));
  if (preCommitIdx >= 0) {
    let blockEnd = lines.length;
    let commandsIdx = -1;
    for (let i = preCommitIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > 0 && !/^[ \t]/.test(line) && !line.startsWith("#")) {
        blockEnd = i;
        break;
      }
      if (/^[ \t]+commands:\s*(?:#.*)?$/.test(line)) {
        commandsIdx = i;
        break;
      }
    }
    if (commandsIdx >= 0) {
      lines.splice(commandsIdx + 1, 0, managedSnippet);
      return lines.join("\n");
    }
    // Existing pre-commit section without `commands:` (e.g. only `scripts:`): insert `commands:` inside it
    const insertAt = blockEnd > 0 && lines[blockEnd - 1] === "" ? blockEnd - 1 : blockEnd;
    lines.splice(insertAt, 0, "  commands:", managedSnippet);
    return lines.join("\n");
  }

  const sep = normalized.endsWith("\n") ? "\n" : "\n\n";
  return `${normalized}${sep}pre-commit:\n  parallel: true\n  commands:\n${managedSnippet}\n`;
}

export function inspectRepo(workspaceRoot, { probeGh = true } = {}) {
  const root = path.resolve(workspaceRoot);
  const hasBicep = hasFilesWithExt(root, ".bicep", 3);
  const hasTerraform = hasFilesWithExt(root, ".tf", 3);
  const detectedIac = hasBicep && hasTerraform ? "both" : hasTerraform ? "terraform" : "bicep";

  const isGitRepo = fs.existsSync(path.join(root, ".git"));
  let defaultBranch = "main";
  let remoteUrl = null;
  if (isGitRepo) {
    const branchRes = runCmd("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], root);
    if (branchRes.ok && branchRes.stdout.includes("/")) {
      defaultBranch = branchRes.stdout.split("/").pop() || "main";
    }
    const remRes = runCmd("git", ["remote", "get-url", "origin"], root);
    if (remRes.ok) remoteUrl = remRes.stdout;
  }

  let visibility = "unknown";
  let repoSlug = null;
  let actionsCanCreatePr = null;
  if (probeGh && isGitRepo) {
    const viewRes = runCmd("gh", ["repo", "view", "--json", "nameWithOwner,visibility,defaultBranchRef"], root);
    if (viewRes.ok) {
      try {
        const info = JSON.parse(viewRes.stdout);
        repoSlug = info.nameWithOwner || null;
        visibility = String(info.visibility || "unknown").toLowerCase();
        if (info.defaultBranchRef?.name) defaultBranch = info.defaultBranchRef.name;
      } catch {
        // leave unknown
      }
    }
    if (repoSlug) {
      const permRes = runCmd("gh", ["api", `repos/${repoSlug}/actions/permissions/workflow`], root);
      if (permRes.ok) {
        try {
          actionsCanCreatePr = Boolean(JSON.parse(permRes.stdout).can_approve_pull_request_reviews);
        } catch {
          // leave null
        }
      }
    }
  }

  const lefthookCommand = findLefthookCommand(root);
  const lefthookInstalled = Boolean(lefthookCommand);

  return {
    workspace: root,
    isGitRepo,
    repoSlug,
    remoteUrl,
    defaultBranch,
    visibility,
    actionsCanCreatePr,
    detectedIac,
    lefthookInstalled,
    lefthookCommand,
    existing: {
      governanceWorkflow: fs.existsSync(path.join(root, ".github/workflows/apex-governance-baseline.yml")),
      iacValidateWorkflow: fs.existsSync(path.join(root, ".github/workflows/apex-iac-validate.yml")),
      lefthook: fs.existsSync(path.join(root, "lefthook.yml")),
      gitignore: fs.existsSync(path.join(root, ".gitignore")),
      repoDefaults: fs.existsSync(path.join(root, ".apex/defaults.json")),
      copilotHooks: fs.existsSync(path.join(root, ".github/hooks/apex-repo-hooks.json")),
    },
  };
}

function hasFilesWithExt(dir, ext, maxDepth, depth = 0) {
  if (depth > maxDepth || !fs.existsSync(dir)) return false;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".terraform") continue;
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name.endsWith(ext)) return true;
    if (entry.isDirectory() && hasFilesWithExt(full, ext, maxDepth, depth + 1)) return true;
  }
  return false;
}

function renderGovernanceWorkflow({ pluginsRef, defaultBranch, allowPublicRepo, oidcTrustMode = "environment" }) {
  const envLine = oidcTrustMode === "environment" ? "\n    environment: apex-governance" : "";
  return `name: APEX Governance Policy Baseline

on:
  schedule:
    # Run every 3 days so a single missed run stays within the 7-day TTL
    - cron: '0 4 */3 * *'
  workflow_dispatch:

permissions: {}

concurrency:
  group: apex-governance-baseline
  cancel-in-progress: false

jobs:
  collect-baseline:
    runs-on: ubuntu-latest${envLine}
    permissions:
      id-token: write
      contents: write
      pull-requests: write
    steps:
      - name: Checkout repository
        uses: ${PINNED_ACTIONS.checkout}
        with:
          fetch-depth: 0

      - name: Azure OIDC login (least-privilege Management Group reader)
        uses: ${PINNED_ACTIONS.azureLogin}
        with:
          client-id: \${{ vars.AZURE_CLIENT_ID }}
          tenant-id: \${{ vars.AZURE_TENANT_ID }}
          allow-no-subscriptions: true

      - name: Collect Management Group governance baseline
        id: baseline
        uses: jonathan-vella/apex-plugins/actions/governance-baseline@${pluginsRef}${pluginsRef === DEFAULT_PLUGINS_REF ? DEFAULT_PLUGINS_TAG_COMMENT : ""}
        with:
          management-group-id: \${{ vars.APEX_MG_ID }}
          output-path: .github/data/governance-policy-baseline.json.gz
          allow-public-repo: '${allowPublicRepo ? "true" : "false"}'

      - name: Open or update baseline pull request
        if: steps.baseline.outputs.changed == 'true'
        shell: bash
        env:
          GH_TOKEN: \${{ github.token }}
          REPO: \${{ github.repository }}
          ALLOW_PUBLIC: '${allowPublicRepo ? "true" : "false"}'
          DEFAULT_BRANCH: ${defaultBranch}
          COVERAGE: \${{ steps.baseline.outputs.coverage-status }}
          PROCESSED: \${{ steps.baseline.outputs.subscriptions-processed }}
          DISCOVERED: \${{ steps.baseline.outputs.subscriptions-discovered }}
          BLOCKERS: \${{ steps.baseline.outputs.total-blockers }}
        run: |
          set -euo pipefail
          if [[ "\${ALLOW_PUBLIC}" != "true" ]]; then
            if ! is_private="$(gh api "repos/\${REPO}" --jq '.private')"; then
              echo "::error::Failed to verify live repository visibility before push. Failing closed."
              exit 1
            fi
            if [[ "\${is_private}" != "true" ]]; then
              echo "::error::Repository became public during workflow execution. Refusing to push baseline."
              exit 1
            fi
          fi
          branch="chore/apex-governance-baseline"
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git checkout -B "\${branch}"
          git add .github/data/governance-policy-baseline.json.gz
          if git diff --cached --quiet; then
            echo "No staged baseline changes; skipping PR."
            exit 0
          fi
          git commit -m "chore(governance): refresh policy baseline (\${COVERAGE})"
          git push --force-with-lease origin "\${branch}"
          existing_pr="$(gh pr list --head "\${branch}" --base "\${DEFAULT_BRANCH}" --state open --json number --jq '.[0].number // empty')"
          body="Automated refresh of \`.github/data/governance-policy-baseline.json.gz\`.

          - **Coverage**: \`\${COVERAGE}\` (\${PROCESSED}/\${DISCOVERED} subscriptions processed)
          - **Blocking (Deny) findings**: \${BLOCKERS}

          > Note: This committed baseline supports pre-Architecture awareness and Phase 0.45 cached runs. Formal \`corp-policy-v1\` IaC/Deploy gates still require authorized private rule evidence."
          if [[ -z "\${existing_pr}" ]]; then
            gh pr create \\
              --base "\${DEFAULT_BRANCH}" \\
              --head "\${branch}" \\
              --title "chore(governance): refresh Azure Policy baseline" \\
              --body "\${body}"
          else
            gh pr edit "\${existing_pr}" --body "\${body}"
          fi
`;
}

function renderOidcBootstrapBash({ mgId, defaultBranch, oidcTrustMode = "environment" }) {
  const actionsJson = JSON.stringify(CUSTOM_ROLE_ACTIONS, null, 4);
  const defaultManagementGroupId = bashSingleQuote(mgId || "");
  return `#!/usr/bin/env bash
# Least-privilege Entra ID OIDC bootstrap for APEX Governance Policy Baseline.
#
# Required ONE-TIME human bootstrapper permissions (not granted to the runtime SP):
#   - Entra ID: Application Administrator or Cloud Application Administrator
#   - Azure RBAC: Owner or User Access Administrator (+ custom role creation) at MG scope
#   - GitHub: Repository Admin (to configure environment/branch protection & repo variables)
set -euo pipefail

MG_ID=${defaultManagementGroupId}
if (( $# >= 1 )); then
  MG_ID="$1"
fi
REPO="\${2:-\$(gh repo view --json nameWithOwner --jq .nameWithOwner)}"
DEFAULT_BRANCH="\${3:-${defaultBranch}}"
TRUST_MODE="\${4:-${oidcTrustMode}}"
APP_NAME="apex-governance-baseline-\${REPO//\\//-}"
ENV_NAME="apex-governance"

if [[ -z "\${MG_ID}" ]]; then
  echo "Usage: $0 <management-group-id> [owner/repo] [default-branch] [environment|branch]" >&2
  exit 1
fi
if [[ ! "\${MG_ID}" =~ ^([[:alnum:]]|[[:alnum:]][[:alnum:]_.\\(\\)-]{0,88}[[:alnum:]_\\(\\)-])$ ]]; then
  echo "ERROR: Invalid management group identifier." >&2
  exit 1
fi

echo "==> Preflighting Azure CLI and GitHub CLI authentication..."
TENANT_ID="$(az account show --query tenantId -o tsv)"
gh auth status >/dev/null

echo "==> Checking repository visibility..."
VISIBILITY="$(gh repo view "\${REPO}" --json visibility --jq .visibility | tr '[:upper:]' '[:lower:]')"
if [[ "\${VISIBILITY}" == "public" ]]; then
  echo "ERROR: Repository \${REPO} is PUBLIC. Governance baselines contain subscription IDs and policy assignments." >&2
  echo "Keep the repository private or abort." >&2
  exit 1
fi

echo "==> Creating or reusing Entra ID application (OIDC only, zero client secrets)..."
APP_ID="$(az ad app list --display-name "\${APP_NAME}" --query '[0].appId' -o tsv)"
if [[ -z "\${APP_ID}" ]]; then
  APP_ID="$(az ad app create --display-name "\${APP_NAME}" --query appId -o tsv)"
fi
SP_OBJ_ID="$(az ad sp show --id "\${APP_ID}" --query id -o tsv 2>/dev/null || az ad sp create --id "\${APP_ID}" --query id -o tsv)"

if [[ "\${TRUST_MODE}" == "environment" ]]; then
  echo "==> Configuring protected GitHub Environment '\${ENV_NAME}' (fail-closed)..."
  SUBJECT="repo:\${REPO}:environment:\${ENV_NAME}"
  gh api --method PUT "repos/\${REPO}/environments/\${ENV_NAME}" \\
    -F "deployment_branch_policy[protected_branches]=false" \\
    -F "deployment_branch_policy[custom_branch_policies]=true" >/dev/null || {
    echo "ERROR: Failed to configure protected GitHub Environment '\${ENV_NAME}'. If Environments are unavailable on this plan, re-run onboarding with --oidc-trust-mode branch." >&2
    exit 1
  }
  gh api --method POST "repos/\${REPO}/environments/\${ENV_NAME}/deployment-branch-policies" \\
    -f "name=\${DEFAULT_BRANCH}" -f "type=branch" >/dev/null || {
    echo "ERROR: Failed to restrict environment '\${ENV_NAME}' to branch '\${DEFAULT_BRANCH}'. Refusing to create unprotected OIDC trust." >&2
    exit 1
  }
elif [[ "\${TRUST_MODE}" == "branch" ]]; then
  echo "==> Verifying default-branch protection for '\${DEFAULT_BRANCH}' (fail-closed)..."
  SUBJECT="repo:\${REPO}:ref:refs/heads/\${DEFAULT_BRANCH}"
  gh api "repos/\${REPO}/branches/\${DEFAULT_BRANCH}/protection" >/dev/null || {
    echo "ERROR: Branch '\${DEFAULT_BRANCH}' is not protected. Enable branch protection before creating OIDC trust." >&2
    exit 1
  }
else
  echo "ERROR: Invalid trust mode '\${TRUST_MODE}'. Expected 'environment' or 'branch'." >&2
  exit 1
fi

echo "==> Configuring OIDC Federated Identity Credential (\${SUBJECT})..."
FED_JSON="$(cat <<EOF
{
  "name": "apex-governance-oidc",
  "issuer": "https://token.actions.githubusercontent.com",
  "subject": "\${SUBJECT}",
  "description": "APEX least-privilege governance baseline collector",
  "audiences": ["api://AzureADTokenExchange"]
}
EOF
)"
if az ad app federated-credential show --id "\${APP_ID}" --federated-credential-id "apex-governance-oidc" >/dev/null 2>&1; then
  az ad app federated-credential update --id "\${APP_ID}" --federated-credential-id "apex-governance-oidc" --parameters "\${FED_JSON}" >/dev/null
else
  az ad app federated-credential create --id "\${APP_ID}" --parameters "\${FED_JSON}" >/dev/null
fi

echo "==> Creating least-privilege custom RBAC role '${CUSTOM_ROLE_NAME}' at MG '\${MG_ID}'..."
MG_SCOPE="/providers/Microsoft.Management/managementGroups/\${MG_ID}"
ROLE_FILE="$(mktemp)"
trap 'rm -f "\${ROLE_FILE}"' EXIT
cat > "\${ROLE_FILE}" <<EOF
{
  "Name": "${CUSTOM_ROLE_NAME}",
  "Description": "Least-privilege read-only policy baseline collector for APEX.",
  "Actions": ${actionsJson},
  "NotActions": [],
  "DataActions": [],
  "NotDataActions": [],
  "AssignableScopes": ["\${MG_SCOPE}"]
}
EOF
if az role definition list --name "${CUSTOM_ROLE_NAME}" --scope "\${MG_SCOPE}" --query '[0].id' -o tsv | grep -q .; then
  az role definition update --role-definition "\${ROLE_FILE}" >/dev/null
else
  az role definition create --role-definition "\${ROLE_FILE}" >/dev/null
fi

echo "==> Assigning '${CUSTOM_ROLE_NAME}' to Service Principal at '\${MG_SCOPE}'..."
az role assignment create \\
  --assignee-object-id "\${SP_OBJ_ID}" \\
  --assignee-principal-type ServicePrincipal \\
  --role "${CUSTOM_ROLE_NAME}" \\
  --scope "\${MG_SCOPE}" >/dev/null

echo "==> Setting GitHub repository variables (no secrets required)..."
gh variable set AZURE_CLIENT_ID --repo "\${REPO}" --body "\${APP_ID}"
gh variable set AZURE_TENANT_ID --repo "\${REPO}" --body "\${TENANT_ID}"
gh variable set APEX_MG_ID --repo "\${REPO}" --body "\${MG_ID}"

echo "Done! Trigger '.github/workflows/apex-governance-baseline.yml' via workflow_dispatch to verify."
`;
}

function renderOidcBootstrapPs1({ mgId, defaultBranch, oidcTrustMode = "environment" }) {
  const actionsList = CUSTOM_ROLE_ACTIONS.map((a) => `    "${a}"`).join(",\n");
  const defaultManagementGroupId = powershellSingleQuote(mgId || "");
  return `# Least-privilege Entra ID OIDC bootstrap for APEX Governance Policy Baseline.
#
# Required ONE-TIME human bootstrapper permissions (not granted to the runtime SP):
#   - Entra ID: Application Administrator or Cloud Application Administrator
#   - Azure RBAC: Owner or User Access Administrator (+ custom role creation) at MG scope
#   - GitHub: Repository Admin (to configure environment/branch protection & repo variables)
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^(?:[A-Za-z0-9]|[A-Za-z0-9][A-Za-z0-9_.()-]{0,88}[A-Za-z0-9_()-])$')]
  [string]$ManagementGroupId = ${defaultManagementGroupId},
  [string]$Repo = "",
  [string]$DefaultBranch = "${defaultBranch}",
  [ValidateSet("environment", "branch")]
  [string]$TrustMode = "${oidcTrustMode}"
)

$ErrorActionPreference = "Stop"

function Invoke-Checked {
  param([string]$Label, [scriptblock]$Command)
  $out = & $Command
  if ($LASTEXITCODE -ne 0) {
    throw "$Label failed (exit $LASTEXITCODE)."
  }
  return $out
}

if (-not $Repo) {
  $Repo = (Invoke-Checked "gh repo view" { gh repo view --json nameWithOwner --jq .nameWithOwner }).Trim()
}
$AppName = "apex-governance-baseline-" + ($Repo -replace "/", "-")
$EnvName = "apex-governance"

Write-Host "==> Preflighting Azure CLI and GitHub CLI authentication..."
$TenantId = (Invoke-Checked "az account show" { az account show --query tenantId -o tsv }).Trim()
Invoke-Checked "gh auth status" { gh auth status } | Out-Null

$Visibility = (Invoke-Checked "gh repo visibility" { gh repo view $Repo --json visibility --jq .visibility }).Trim().ToLowerInvariant()
if ($Visibility -eq "public") {
  throw "Repository $Repo is PUBLIC. Refusing to bootstrap committed governance baseline on a public repo."
}

Write-Host "==> Creating or reusing Entra ID application (OIDC only, zero client secrets)..."
$AppId = (Invoke-Checked "az ad app list" { az ad app list --display-name $AppName --query "[0].appId" -o tsv }).Trim()
if (-not $AppId) {
  $AppId = (Invoke-Checked "az ad app create" { az ad app create --display-name $AppName --query appId -o tsv }).Trim()
}
$SpObjId = (az ad sp show --id $AppId --query id -o tsv 2>$null)
if ($LASTEXITCODE -ne 0 -or -not $SpObjId) {
  $SpObjId = (Invoke-Checked "az ad sp create" { az ad sp create --id $AppId --query id -o tsv }).Trim()
}

if ($TrustMode -eq "environment") {
  Write-Host "==> Configuring protected GitHub Environment '$EnvName' (fail-closed)..."
  $Subject = "repo:$($Repo):environment:$EnvName"
  Invoke-Checked "configure GitHub environment '$EnvName'" {
    gh api --method PUT "repos/$Repo/environments/$EnvName" -F "deployment_branch_policy[protected_branches]=false" -F "deployment_branch_policy[custom_branch_policies]=true"
  } | Out-Null
  Invoke-Checked "restrict environment '$EnvName' to branch '$DefaultBranch'" {
    gh api --method POST "repos/$Repo/environments/$EnvName/deployment-branch-policies" -f "name=$DefaultBranch" -f "type=branch"
  } | Out-Null
} else {
  Write-Host "==> Verifying default-branch protection for '$DefaultBranch' (fail-closed)..."
  $Subject = "repo:$($Repo):ref:refs/heads/$DefaultBranch"
  Invoke-Checked "verify branch protection on '$DefaultBranch'" {
    gh api "repos/$Repo/branches/$DefaultBranch/protection"
  } | Out-Null
}

$FedParams = @{
  name        = "apex-governance-oidc"
  issuer      = "https://token.actions.githubusercontent.com"
  subject     = $Subject
  description = "APEX least-privilege governance baseline collector"
  audiences   = @("api://AzureADTokenExchange")
} | ConvertTo-Json -Compress
az ad app federated-credential show --id $AppId --federated-credential-id "apex-governance-oidc" 2>$null | Out-Null
if ($LASTEXITCODE -eq 0) {
  Invoke-Checked "update federated credential" {
    az ad app federated-credential update --id $AppId --federated-credential-id "apex-governance-oidc" --parameters $FedParams
  } | Out-Null
} else {
  Invoke-Checked "create federated credential" {
    az ad app federated-credential create --id $AppId --parameters $FedParams
  } | Out-Null
}

$MgScope = "/providers/Microsoft.Management/managementGroups/$ManagementGroupId"
$RoleDef = @{
  Name             = "${CUSTOM_ROLE_NAME}"
  Description      = "Least-privilege read-only policy baseline collector for APEX."
  Actions          = @(
${actionsList}
  )
  NotActions       = @()
  DataActions      = @()
  NotDataActions   = @()
  AssignableScopes = @($MgScope)
} | ConvertTo-Json -Depth 4

$RoleFile = [System.IO.Path]::GetTempFileName()
try {
  Set-Content -Path $RoleFile -Value $RoleDef -Encoding UTF8
  $existingRole = (az role definition list --name "${CUSTOM_ROLE_NAME}" --scope $MgScope --query "[0].id" -o tsv 2>$null)
  if ($LASTEXITCODE -eq 0 -and $existingRole) {
    Invoke-Checked "update custom role" { az role definition update --role-definition $RoleFile } | Out-Null
  } else {
    Invoke-Checked "create custom role" { az role definition create --role-definition $RoleFile } | Out-Null
  }
} finally {
  Remove-Item -Path $RoleFile -Force -ErrorAction SilentlyContinue
}

Invoke-Checked "assign custom role" {
  az role assignment create --assignee-object-id $SpObjId --assignee-principal-type ServicePrincipal --role "${CUSTOM_ROLE_NAME}" --scope $MgScope
} | Out-Null

Invoke-Checked "set AZURE_CLIENT_ID" { gh variable set AZURE_CLIENT_ID --repo $Repo --body $AppId } | Out-Null
Invoke-Checked "set AZURE_TENANT_ID" { gh variable set AZURE_TENANT_ID --repo $Repo --body $TenantId } | Out-Null
Invoke-Checked "set APEX_MG_ID" { gh variable set APEX_MG_ID --repo $Repo --body $ManagementGroupId } | Out-Null

Write-Host "Done! Trigger '.github/workflows/apex-governance-baseline.yml' via workflow_dispatch to verify."
`;
}

function renderSecretGuardScript() {
  return `#!/usr/bin/env node
/**
 * APEX Advisory Staged-Content Guard (cross-OS Node 26).
 *
 * Inspects staged filenames AND staged diff content (\`git diff --cached\`) to catch
 * accidental commits of .env files, .tfvars secrets, private keys, Azure connection
 * strings, or raw private policy snapshots.
 *
 * Advisory developer guardrail — pair with GitHub Secret Scanning / Push Protection.
 */
import { spawnSync } from "node:child_process";

const BLOCKED_FILE_PATTERNS = [
  /(^|\\/)\\.env(\\..+)?$/i,
  /\\.pem$/i,
  /\\.key$/i,
  /\\.pfx$/i,
  /(^|\\/)subscription-\\d+\\.json$/i,
  /(^|\\/)04-policy-feasibility\\.json$/i,
];

const BLOCKED_CONTENT_PATTERNS = [
  { label: "Private key block", re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { label: "Azure Storage AccountKey", re: /AccountKey=[A-Za-z0-9+/=]{40,}/ },
  { label: "Azure SharedAccessKey", re: /SharedAccessKey=[A-Za-z0-9+/=]{30,}/ },
  { label: "Raw private policy rule_evidence", re: /"rule_evidence"\\s*:\\s*\\{/ },
];

const filesRes = spawnSync("git", ["diff", "--cached", "--name-only", "--diff-filter=ACMR"], { encoding: "utf8" });
if (filesRes.status !== 0) process.exit(0);
const files = (filesRes.stdout || "").split(/\\r?\\n/).filter(Boolean);
const findings = [];

for (const file of files) {
  if (BLOCKED_FILE_PATTERNS.some((re) => re.test(file))) {
    findings.push(\`Blocked filename: \${file}\`);
  }
}

const diffRes = spawnSync("git", ["diff", "--cached", "-U0", "--diff-filter=ACMR"], { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
if (diffRes.status === 0 && diffRes.stdout) {
  for (const line of diffRes.stdout.split(/\\r?\\n/)) {
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    for (const rule of BLOCKED_CONTENT_PATTERNS) {
      if (rule.re.test(line)) {
        findings.push(\`Blocked staged content (\${rule.label})\`);
      }
    }
  }
}

if (findings.length > 0) {
  console.error("APEX pre-commit guard blocked commit:");
  for (const f of new Set(findings)) console.error(\`  - \${f}\`);
  process.exit(1);
}
`;
}

function renderIacLintScript() {
  return `#!/usr/bin/env bash
# Advisory IaC lint wrapper called by lefthook (single-line Windows-safe).
set -euo pipefail
MODE="\${1:-bicep}"

if [[ "\${MODE}" == "bicep" ]]; then
  command -v az >/dev/null 2>&1 || { echo "az CLI not installed; skipping bicep lint"; exit 0; }
  while IFS= read -r f; do
    [[ -f "\${f}" ]] || continue
    az bicep build --file "\${f}" --stdout >/dev/null
  done < <(git diff --cached --name-only --diff-filter=ACM -- '*.bicep')
elif [[ "\${MODE}" == "terraform" ]]; then
  command -v terraform >/dev/null 2>&1 || { echo "terraform not installed; skipping terraform fmt"; exit 0; }
  terraform fmt -check -recursive
fi
`;
}

function renderGitignoreManagedBlock() {
  return `# APEX scratch, local previews, and IaC state/secrets
.env
.env.*
!.env.example
*.tfstate
*.tfstate.*
.terraform/
*.tfvars
!*.tfvars.example
agent-output/**/_meta/*.tmp.json
agent-output/**/04-governance-constraints.preview.md`;
}

function renderCopilotRepoHooksJson(iacTool) {
  const hooks = {
    version: 1,
    hooks: {
      preToolUse: [
        {
          type: "command",
          command: "node scripts/hooks/apex-copilot-guard.mjs",
          bash: "node scripts/hooks/apex-copilot-guard.mjs",
          powershell: "node scripts/hooks/apex-copilot-guard.mjs",
          windows: "node scripts/hooks/apex-copilot-guard.mjs",
          osx: "node scripts/hooks/apex-copilot-guard.mjs",
          linux: "node scripts/hooks/apex-copilot-guard.mjs",
          // The host runs the tool anyway when this hook times out.
          timeoutSec: 30,
        },
      ],
    },
  };
  if (iacTool === "bicep" || iacTool === "terraform" || iacTool === "both") {
    hooks.hooks.postToolUse = [
      {
        type: "command",
        command: `node scripts/hooks/apex-copilot-guard.mjs --post-format ${iacTool}`,
        bash: `node scripts/hooks/apex-copilot-guard.mjs --post-format ${iacTool}`,
        powershell: `node scripts/hooks/apex-copilot-guard.mjs --post-format ${iacTool}`,
        windows: `node scripts/hooks/apex-copilot-guard.mjs --post-format ${iacTool}`,
        osx: `node scripts/hooks/apex-copilot-guard.mjs --post-format ${iacTool}`,
        linux: `node scripts/hooks/apex-copilot-guard.mjs --post-format ${iacTool}`,
        timeoutSec: 10,
      },
    ];
  }
  return `${JSON.stringify(hooks, null, 2)}\n`;
}

function renderCopilotGuardScript() {
  return `#!/usr/bin/env node
/**
 * APEX Advisory Repo-Level Copilot Hook (cross-OS Node 26).
 *
 * Complementary to the plugin's built-in preToolUse cloud-command guardrail:
 * - preToolUse: blocks writing secrets (.env, .pem, .key) or raw private policy
 *   snapshots into tracked repository paths.
 * - postToolUse (--post-format): optionally formats edited .bicep / .tf files.
 *
 * Advisory guardrail only — never a substitute for GitHub Secret Scanning or RBAC.
 */
import fs from "node:fs";

const BLOCKED_TARGET_RE = /(^|[\\\\/])(\\.env(?:\\.[^\\\\/]+)?|subscription-\\d+\\.json|04-policy-feasibility\\.json|.*\\.(?:pem|key|pfx))$/i;

let raw = "";
try {
  raw = fs.readFileSync(0, "utf8");
} catch {
  process.exit(0);
}
if (!raw.trim()) process.exit(0);

let payload = null;
try {
  payload = JSON.parse(raw);
} catch {
  process.exit(0);
}

if (process.argv.includes("--post-format")) {
  // Non-blocking post-edit hook (extend with bicep format / terraform fmt as desired)
  process.exit(0);
}

function parseArgObject(rawArgs) {
  if (!rawArgs) return null;
  if (typeof rawArgs === "string") {
    try {
      const parsed = JSON.parse(rawArgs);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }
  return typeof rawArgs === "object" ? rawArgs : null;
}

function extractTargetPaths(p) {
  const candidates = [];
  const collect = (rawArgs) => {
    const obj = parseArgObject(rawArgs);
    if (!obj) return;
    for (const key of ["path", "filePath", "file_path", "targetPath", "target_path"]) {
      if (typeof obj[key] === "string" && obj[key].trim()) candidates.push(obj[key].trim());
    }
  };
  collect(p?.toolArgs);
  collect(p?.tool_args);
  collect(p?.tool_input);
  if (Array.isArray(p?.toolCalls)) {
    for (const call of p.toolCalls) collect(call?.args ?? call?.arguments ?? call?.input);
  }
  return candidates;
}

for (const targetPath of extractTargetPaths(payload)) {
  if (BLOCKED_TARGET_RE.test(targetPath)) {
    process.stdout.write(
      JSON.stringify({
        permissionDecision: "deny",
        permissionDecisionReason: \`APEX repo hook blocked write to sensitive/private path: \${targetPath}\`,
      }) + "\\n",
    );
    break;
  }
}
`;
}

function renderCiIacValidateWorkflow(iacTool) {
  const jobs = [];
  if (iacTool === "bicep" || iacTool === "both") {
    jobs.push(`  validate-bicep:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - name: Checkout repository
        uses: ${PINNED_ACTIONS.checkout}
      - name: Build and lint Bicep templates
        shell: bash
        run: |
          set -euo pipefail
          mapfile -t files < <(find infra agent-output -name '*.bicep' 2>/dev/null || true)
          if [[ \${#files[@]} -eq 0 ]]; then
            echo "No Bicep files found; skipping."
            exit 0
          fi
          for f in "\${files[@]}"; do
            echo "Validating \${f}"
            az bicep build --file "\${f}" --stdout >/dev/null
          done`);
  }
  if (iacTool === "terraform" || iacTool === "both") {
    jobs.push(`  validate-terraform:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - name: Checkout repository
        uses: ${PINNED_ACTIONS.checkout}
      - name: Set up Terraform
        uses: ${PINNED_ACTIONS.setupTerraform}
        with:
          terraform_version: '1.11.x'
          terraform_wrapper: false
      - name: Check Terraform formatting and validate
        shell: bash
        run: |
          set -euo pipefail
          mapfile -t dirs < <(find infra agent-output -name '*.tf' -exec dirname {} \\; 2>/dev/null | sort -u || true)
          if [[ \${#dirs[@]} -eq 0 ]]; then
            echo "No Terraform files found; skipping."
            exit 0
          fi
          terraform fmt -check -recursive
          for d in "\${dirs[@]}"; do
            echo "Validating \${d}"
            (cd "\${d}" && terraform init -backend=false -input=false >/dev/null && terraform validate)
          done`);
  }
  return `name: APEX IaC Validation

on:
  pull_request:
    paths:
      - 'infra/**'
      - 'agent-output/**'
      - '.github/data/governance-policy-baseline.json.gz'

permissions: {}

jobs:
${jobs.join("\n\n")}
`;
}

export function planOnboarding(options) {
  const workspace = path.resolve(options.workspace || process.cwd());
  const modules = options.modules === undefined ? [...ALL_MODULES] : Array.isArray(options.modules) ? options.modules : [];
  const unknown = modules.filter((m) => !ALL_MODULES.includes(m));
  if (unknown.length > 0) {
    throw new Error(`Unknown onboarding module(s): ${unknown.join(", ")}`);
  }

  const inspection = options.inspection || inspectRepo(workspace, { probeGh: options.probeGh ?? false });
  const existingDefaults = loadRepoDefaults(workspace).defaults || {};
  const iacTool = options.iacTool ?? existingDefaults.iac_tool ?? inspection.detectedIac ?? "bicep";
  const defaultRegion = options.defaultRegion ?? existingDefaults.default_region ?? "swedencentral";
  const namingPrefix = options.namingPrefix !== undefined ? options.namingPrefix : (existingDefaults.naming_prefix ?? "");
  const mandatoryTags = options.mandatoryTags ?? existingDefaults.mandatory_tags ?? { env: "dev", managedBy: "apex" };
  const policySourceMode = options.policySourceMode ?? existingDefaults.policy_source_mode ?? "ask";
  const mgId = options.mgId !== undefined ? options.mgId : (existingDefaults.management_group_id ?? "");
  if (typeof mgId !== "string" || (mgId && !MANAGEMENT_GROUP_RE.test(mgId))) {
    throw new Error(
      "Invalid management_group_id: expected 1-90 allowed Azure management group identifier characters",
    );
  }
  const oidcTrustMode = options.oidcTrustMode ?? "environment";
  if (!["environment", "branch"].includes(oidcTrustMode)) {
    throw new Error(`Invalid oidcTrustMode '${oidcTrustMode}'. Expected 'environment' or 'branch'.`);
  }
  const createGithubRepo = Boolean(options.createGithubRepo);
  const repoVisibility = options.repoVisibility ?? "private";
  if (!["private", "public"].includes(repoVisibility)) {
    throw new Error(`Invalid repoVisibility '${repoVisibility}'. Expected 'private' or 'public'.`);
  }
  const repoName = (options.repoName ?? "").trim() || path.basename(workspace);
  if (!BRANCH_RE.test(repoName) || repoName.startsWith("-") || repoName.includes("..")) {
    throw new Error(`Invalid repoName '${repoName}'.`);
  }
  const initGit = Boolean(options.initGit) || (createGithubRepo && !inspection.isGitRepo);
  const defaultBranch = options.defaultBranch || inspection.defaultBranch || "main";
  if (!BRANCH_RE.test(defaultBranch) || defaultBranch.startsWith("-") || defaultBranch.includes("..")) {
    throw new Error(`Invalid defaultBranch '${defaultBranch}'.`);
  }
  const pluginsRef = (options.pluginsRef ?? DEFAULT_PLUGINS_REF).trim();
  if (!BRANCH_RE.test(pluginsRef) || pluginsRef.startsWith("-") || pluginsRef.includes("..")) {
    throw new Error(`Invalid pluginsRef '${pluginsRef}'.`);
  }
  const allowUnpinnedPluginsRef = Boolean(options.allowUnpinnedPluginsRef);
  if (!COMMIT_SHA_RE.test(pluginsRef) && !allowUnpinnedPluginsRef) {
    throw new Error(
      `Invalid pluginsRef '${pluginsRef}': must be an immutable 40-character hexadecimal commit SHA (pass --allow-unpinned-plugins-ref to override).`,
    );
  }
  const allowPublicRepo = Boolean(options.allowPublicRepo);

  const warnings = [];
  if (!COMMIT_SHA_RE.test(pluginsRef) && allowUnpinnedPluginsRef) {
    warnings.push(
      `Using unpinned pluginsRef '${pluginsRef}'. Pinning to a 40-character commit SHA is strongly recommended for workflows with OIDC permissions.`,
    );
  }
  const blockers = [];
  const gitInit = { needed: !inspection.isGitRepo && initGit, branch: defaultBranch };
  const githubRepoCreate = {
    needed: createGithubRepo && !inspection.remoteUrl,
    name: repoName,
    visibility: repoVisibility,
  };

  if (!inspection.isGitRepo && !initGit) {
    warnings.push(
      `Workspace is not a Git repository yet. Pass --init-git (or confirm Git initialization in /apex-onboard) to initialize it with 'git init -b ${defaultBranch}'.`,
    );
  }

  const effectiveVisibility = githubRepoCreate.needed ? repoVisibility : inspection.visibility;
  if (modules.includes("governance-baseline") && effectiveVisibility === "public" && !allowPublicRepo) {
    blockers.push(
      "Repository visibility is PUBLIC. Refusing to enable committed governance baseline without explicit --allow-public-repo override (baselines contain subscription IDs and policy assignments).",
    );
  }
  if (modules.includes("governance-baseline") && inspection.actionsCanCreatePr === false) {
    warnings.push(
      "GitHub Actions PR creation appears disabled in repository settings. Enable 'Allow GitHub Actions to create and approve pull requests' or configure a narrowly scoped GitHub App token.",
    );
  }
  const lefthookInstall = {
    planned: modules.includes("git-hooks") && (inspection.isGitRepo || initGit) && Boolean(inspection.lefthookInstalled),
    command: inspection.lefthookCommand || { cmd: "lefthook", prefixArgs: [] },
  };
  if (modules.includes("git-hooks") && !inspection.lefthookInstalled) {
    warnings.push(
      `lefthook binary not detected on PATH. Install it (${lefthookInstallHint()}) and run \`lefthook install\` to activate Git hooks.`,
    );
  }

  const files = [];
  // Refuse to read or overwrite through symlinks or junctions in the target repo.
  const readExisting = (relPath) => {
    if (!fs.existsSync(workspace)) return null;
    try {
      const { realPath } = resolveContainedPath(fs.realpathSync(workspace), relPath, { allowMissing: true });
      return fs.existsSync(realPath) ? fs.readFileSync(realPath, "utf8") : null;
    } catch (err) {
      const blocker = `${relPath}: ${err.message}`;
      if (!blockers.includes(blocker)) blockers.push(blocker);
      return null;
    }
  };
  const addFile = (relPath, content) => {
    const existing = readExisting(relPath);
    const prev = existing === null ? null : normalizeLf(existing);
    const next = normalizeLf(content);
    const action = prev === null ? "create" : prev === next ? "unchanged" : "update";
    files.push({ path: relPath.split(path.sep).join("/"), action, content: next });
  };

  if (modules.includes("governance-baseline") && blockers.length === 0) {
    addFile(
      ".github/workflows/apex-governance-baseline.yml",
      renderGovernanceWorkflow({ pluginsRef, defaultBranch, allowPublicRepo, oidcTrustMode }),
    );
    addFile(
      "scripts/setup-apex-governance-oidc.sh",
      renderOidcBootstrapBash({ mgId, defaultBranch, oidcTrustMode }),
    );
    addFile(
      "scripts/setup-apex-governance-oidc.ps1",
      renderOidcBootstrapPs1({ mgId, defaultBranch, oidcTrustMode }),
    );
  }

  if (modules.includes("git-hooks")) {
    addFile("lefthook.yml", mergeLefthookYaml(readExisting("lefthook.yml"), iacTool));
    addFile("scripts/hooks/apex-secret-guard.mjs", renderSecretGuardScript());
    addFile("scripts/hooks/apex-iac-lint.sh", renderIacLintScript());
  }

  if (modules.includes("repo-hygiene")) {
    addFile(".gitignore", mergeManagedBlock(readExisting(".gitignore"), renderGitignoreManagedBlock()));
    const defaultsDoc = {
      schema_version: "repo-defaults-v1",
      iac_tool: iacTool,
      default_region: defaultRegion,
      ...(namingPrefix ? { naming_prefix: namingPrefix } : {}),
      mandatory_tags: mandatoryTags,
      policy_source_mode: policySourceMode,
      ...(mgId ? { management_group_id: mgId } : {}),
    };
    const errs = validateRepoDefaults(defaultsDoc);
    if (errs.length > 0) throw new Error(`Invalid .apex/defaults.json options: ${errs.join("; ")}`);
    addFile(".apex/defaults.json", `${JSON.stringify(defaultsDoc, null, 2)}\n`);
  }

  if (modules.includes("copilot-hooks")) {
    addFile(".github/hooks/apex-repo-hooks.json", renderCopilotRepoHooksJson(iacTool));
    addFile("scripts/hooks/apex-copilot-guard.mjs", renderCopilotGuardScript());
  }

  if (modules.includes("ci-iac-validation")) {
    addFile(".github/workflows/apex-iac-validate.yml", renderCiIacValidateWorkflow(iacTool));
  }

  return {
    ok: blockers.length === 0,
    workspace,
    modules,
    iacTool,
    defaultRegion,
    defaultBranch,
    gitInit,
    githubRepoCreate,
    lefthookInstall,
    warnings,
    blockers,
    files,
  };
}

export function applyOnboarding(plan, { dryRun = false } = {}) {
  if (!plan.ok) {
    return {
      ok: false,
      dryRun,
      gitInitialized: false,
      gitInitPlanned: false,
      githubRepoCreated: false,
      githubRepoCreatePlanned: false,
      githubRepoUrl: null,
      lefthookInstalledHooks: false,
      lefthookInstallPlanned: false,
      blockers: plan.blockers,
      warnings: plan.warnings,
      written: [],
      unchanged: [],
    };
  }

  let gitInitialized = false;
  const gitInitPlanned = Boolean(plan.gitInit?.needed);
  if (gitInitPlanned && !dryRun) {
    fs.mkdirSync(plan.workspace, { recursive: true });
    const branch = plan.gitInit.branch || "main";
    let res = runCmd("git", ["init", "-b", branch], plan.workspace);
    if (!res.ok) {
      res = runCmd("git", ["init"], plan.workspace);
      if (res.ok) {
        runCmd("git", ["symbolic-ref", "HEAD", `refs/heads/${branch}`], plan.workspace);
      }
    }
    if (!res.ok) {
      return {
        ok: false,
        dryRun,
        gitInitialized: false,
        gitInitPlanned: true,
        blockers: [`Failed to initialize Git repository in ${plan.workspace}: ${res.stderr || res.stdout || "git init failed"}`],
        warnings: plan.warnings,
        written: [],
        unchanged: [],
      };
    }
    gitInitialized = true;
  }

  const written = [];
  const unchanged = [];
  for (const item of plan.files) {
    if (item.action === "unchanged") {
      unchanged.push(item.path);
      continue;
    }
    if (!dryRun) {
      fs.mkdirSync(plan.workspace, { recursive: true });
      const { realPath } = resolveContainedPath(fs.realpathSync(plan.workspace), item.path, { allowMissing: true });
      fs.mkdirSync(path.dirname(realPath), { recursive: true });
      fs.writeFileSync(realPath, item.content, "utf8");
    }
    written.push({ path: item.path, action: item.action });
  }
  const warnings = [...(plan.warnings || [])];
  const githubRepoCreatePlanned = Boolean(plan.githubRepoCreate?.needed);
  let githubRepoCreated = false;
  let githubRepoUrl = null;
  if (githubRepoCreatePlanned && !dryRun) {
    const { name, visibility } = plan.githubRepoCreate;
    const ghRes = runCmd(
      "gh",
      ["repo", "create", name, `--${visibility}`, "--source=.", "--remote=origin"],
      plan.workspace,
    );
    if (!ghRes.ok) {
      return {
        ok: false,
        dryRun,
        gitInitialized,
        gitInitPlanned,
        githubRepoCreated: false,
        githubRepoCreatePlanned: true,
        githubRepoUrl: null,
        lefthookInstalledHooks: false,
        lefthookInstallPlanned: Boolean(plan.lefthookInstall?.planned),
        blockers: [
          `Failed to create GitHub repository '${name}' (${visibility}): ${ghRes.stderr || ghRes.stdout || "gh repo create failed"}`,
        ],
        warnings,
        written,
        unchanged,
      };
    }
    githubRepoCreated = true;
    const urlMatch = /https:\/\/github\.com\/[^\s]+/.exec(ghRes.stdout || "");
    githubRepoUrl = urlMatch ? urlMatch[0] : runCmd("git", ["remote", "get-url", "origin"], plan.workspace).stdout || null;
  }

  const lefthookInstallPlanned = Boolean(plan.lefthookInstall?.planned);
  let lefthookInstalledHooks = false;
  if (lefthookInstallPlanned && !dryRun) {
    const rawCmd = plan.lefthookInstall.command || { cmd: "lefthook", prefixArgs: [] };
    const lhCmd = typeof rawCmd === "string" ? rawCmd : rawCmd.cmd || "lefthook";
    const lhPrefix = typeof rawCmd === "string" ? [] : Array.isArray(rawCmd.prefixArgs) ? rawCmd.prefixArgs : [];
    const lhRes = runCmd(lhCmd, [...lhPrefix, "install"], plan.workspace);
    if (lhRes.ok) {
      lefthookInstalledHooks = true;
    } else {
      warnings.push(
        `Failed to run \`lefthook install\` automatically (${lhRes.stderr || lhRes.stdout || "command failed"}). Run \`lefthook install\` manually to activate Git hooks.`,
      );
    }
  }

  return {
    ok: true,
    dryRun,
    gitInitialized,
    gitInitPlanned,
    githubRepoCreated,
    githubRepoCreatePlanned,
    githubRepoUrl,
    lefthookInstalledHooks,
    lefthookInstallPlanned,
    warnings,
    blockers: [],
    written,
    unchanged,
  };
}

function parseCliArgs(argv) {
  const opts = {
    workspace: process.cwd(),
    dryRun: false,
    json: false,
    allowPublicRepo: false,
    probeGh: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--workspace") opts.workspace = argv[++i];
    else if (arg === "--modules") {
      const raw = argv[++i] ?? "";
      opts.modules = raw.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg === "--mg-id") opts.mgId = argv[++i];
    else if (arg === "--iac") opts.iacTool = argv[++i];
    else if (arg === "--region") opts.defaultRegion = argv[++i];
    else if (arg === "--naming-prefix") opts.namingPrefix = argv[++i];
    else if (arg === "--policy-source") opts.policySourceMode = argv[++i];
    else if (arg === "--oidc-trust-mode") opts.oidcTrustMode = argv[++i];
    else if (arg === "--default-branch") opts.defaultBranch = argv[++i];
    else if (arg === "--init-git") opts.initGit = true;
    else if (arg === "--create-github-repo") opts.createGithubRepo = true;
    else if (arg === "--repo-visibility") opts.repoVisibility = argv[++i];
    else if (arg === "--repo-name") opts.repoName = argv[++i];
    else if (arg === "--plugins-ref") opts.pluginsRef = argv[++i];
    else if (arg === "--allow-unpinned-plugins-ref") opts.allowUnpinnedPluginsRef = true;
    else if (arg === "--allow-public-repo") opts.allowPublicRepo = true;
    else if (arg === "--no-gh-probe") opts.probeGh = false;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
  }
  return opts;
}

if (isDirectCliInvocation("apex-onboard.mjs", import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`Usage: node apex-onboard.mjs [options]
  --workspace <dir>         Target repository directory (default: cwd)
  --modules <csv>           Comma-separated modules: ${ALL_MODULES.join(",")}
  --mg-id <id>              Default Azure Management Group ID
  --iac <bicep|terraform|both>
  --region <region>         Default Azure region (default: swedencentral)
  --naming-prefix <prefix>  Optional CAF naming prefix
  --policy-source <mode>    target-verified | assumed-corp | ask
  --oidc-trust-mode <mode>  environment | branch (default: environment)
  --init-git                Initialize a Git repository if workspace is a plain folder
  --default-branch <name>   Default branch name when initializing Git (default: main)
  --create-github-repo      Create a GitHub repository from the local folder via gh CLI
  --repo-visibility <vis>   private | public for --create-github-repo (default: private)
  --repo-name <name>        Optional GitHub repository name (default: folder name)
  --plugins-ref <sha>       Pinned 40-char jonathan-vella/apex-plugins commit SHA
  --allow-unpinned-plugins-ref  Allow a tag/branch ref instead of a 40-char commit SHA
  --allow-public-repo       Explicitly allow committed baseline in a public repo
  --no-gh-probe             Skip gh CLI visibility/settings probe
  --dry-run                 Preview changes without writing files
  --json                    Emit machine-readable JSON output`);
    process.exit(0);
  }

  const plan = planOnboarding(opts);
  const result = applyOnboarding(plan, { dryRun: opts.dryRun });
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    if (!result.ok) {
      for (const b of result.blockers) console.error(`BLOCKED: ${b}`);
      process.exit(2);
    }
    console.log(opts.dryRun ? "APEX Onboarding Plan (dry-run):" : "APEX Onboarding Applied:");
    if (result.gitInitPlanned) {
      console.log(
        opts.dryRun
          ? `  [git init] initialize Git repository on branch '${plan.defaultBranch}'`
          : `  [git init] initialized Git repository on branch '${plan.defaultBranch}'`,
      );
    }
    if (result.githubRepoCreatePlanned) {
      console.log(
        opts.dryRun
          ? `  [gh repo create] create ${plan.githubRepoCreate.visibility} GitHub repo '${plan.githubRepoCreate.name}' and set origin`
          : `  [gh repo create] created ${plan.githubRepoCreate.visibility} GitHub repo '${plan.githubRepoCreate.name}'${result.githubRepoUrl ? ` (${result.githubRepoUrl})` : ""}`,
      );
    }
    for (const w of result.written) console.log(`  [${w.action}] ${w.path}`);
    for (const u of result.unchanged) console.log(`  [unchanged] ${u}`);
    for (const warn of result.warnings) console.warn(`  WARNING: ${warn}`);
  }
  process.exit(result.ok ? 0 : 2);
}
