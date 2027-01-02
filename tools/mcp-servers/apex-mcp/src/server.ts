import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import mcpPackageJson from "../package.json" with { type: "json" };

import {
  isPrivatePolicyReference,
  resolvePrivatePolicyReference,
  validateProjectIdentifier,
} from "../../../scripts/_lib/project-paths.mjs";

import { checkH2Order } from "../../../scripts/check-h2-order.mjs";
import {
  bindCostRequest,
  captureMcpResponse,
  captureMcpResponseFromEvents,
  captureMcpResponsesBatch,
  executePricingQueryBatch,
  executePricingQueryLifecycle,
  extractPricingResponseFromEvents,
  isContainedTempOffloadFile,
  publishEstimate,
  validateCostRequest,
  validateEstimate,
} from "../../../scripts/cost-estimate.mjs";
import { deriveProjection, runDeriveSkuAllowlist } from "../../../scripts/derive-sku-allowlist.mjs";
import { fetchRetailEvidence } from "../../../scripts/fetch-retail-price-evidence.mjs";
import { buildAndPublishEstimate, fetchCatalogForRequest } from "../../../scripts/_lib/deterministic-pricer.mjs";
import { formatBicepTree } from "../../../scripts/format-bicep-tree.mjs";
import { preflightReviewRequest, recordReview, reviewFileEnvelope } from "../../../scripts/record-review.mjs";
import { renderSkuManifestFile } from "../../../scripts/render-sku-manifest-md.mjs";
import { loadRepoDefaults } from "../../../scripts/apex-onboard.mjs";
import { buildDiscoveryForm } from "../../../scripts/requirements-discovery.mjs";
import { validateDecisionSidecars } from "../../../scripts/validate-challenge-findings-decisions.mjs";
import { cacheInputs, STRUCTURED_REVIEWER, validateReview } from "../../../scripts/validate-challenger-findings.mjs";
import { validateIacContractConsistency } from "../../../scripts/validate-iac-contract-consistency.mjs";
import { validateIacContracts } from "../../../scripts/validate-iac-contract.mjs";
import { validateIacHandoffs } from "../../../scripts/validate-iac-handoff.mjs";
import { validatePolicyPropertyMaps } from "../../../scripts/validate-policy-property-map.mjs";
import { validateSkuManifests } from "../../../scripts/validate-sku-manifest.mjs";
import { validateIacSecurityBaseline } from "../../../scripts/validate-iac-security-baseline.mjs";
import { validatePolicyPrechecks } from "../../../scripts/validate-policy-precheck.mjs";
import { readPreviewEvidence } from "../../../scripts/summarize-deployment-preview.mjs";
import { validateEnvironmentManifests } from "../../../scripts/validate-environment-manifest.mjs";
import { validatePlanAvmPins } from "../../../scripts/validate-plan-avm-pins.mjs";
import { resolveDeploymentInputs } from "../../../scripts/resolve-deployment-inputs.mjs";

import {
  assertWorkspacePath,
  assertWorkspaceRoot,
  ensureRecallCacheVersion,
  getPluginDataDir,
  getPluginRoot,
  getPrivateStateRoot,
  resolveDataFile,
  resolveWorkflowGraphFile,
  worktreeCachePath,
} from "./paths.js";
import { probePython, runApexRecall, runDiscoverPy } from "./python-bridge.js";
import { validateQuestionPayload } from "./question-batching.js";

function resolveCopilotHome(): string {
  const copilotHome = process.env.COPILOT_HOME?.trim();
  return copilotHome ? path.resolve(copilotHome) : path.join(os.homedir(), ".copilot");
}

function defaultCopilotSessionStateDir(): string {
  return path.join(resolveCopilotHome(), "session-state");
}

/** Reject glob or literal patterns that reach files outside the workspace. */
function assertContainedPatterns(realRoot: string, patterns: readonly string[]): void {
  for (const pattern of patterns) {
    const matches = fs.globSync(pattern, { cwd: realRoot });
    if (fs.existsSync(path.resolve(realRoot, pattern))) matches.push(pattern);
    for (const match of matches) assertWorkspacePath(realRoot, path.resolve(realRoot, match));
  }
}

function isSiblingLivePluginDisabled(copilotHome: string, pluginRoot: string, pluginName: string): boolean {
  const settingsPath = path.join(copilotHome, "settings.json");
  if (!fs.existsSync(settingsPath)) return false;
  try {
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    const enabled = settings?.enabledPlugins;
    if (!enabled || typeof enabled !== "object") return false;
    // Explicit false always disables
    for (const [key, val] of Object.entries(enabled)) {
      if (key.split("@")[0] === pluginName && val === false) return true;
    }
    // Check if pluginRoot belongs to a local directory marketplace registered in this COPILOT_HOME
    const extraMkts = settings?.extraKnownMarketplaces;
    if (!extraMkts || typeof extraMkts !== "object") return false;
    const normRoot = path.resolve(pluginRoot).toLowerCase();
    for (const [mktName, mktCfg] of Object.entries(extraMkts)) {
      const mktPath = (mktCfg as Record<string, Record<string, unknown>>)?.source?.path;
      if (typeof mktPath !== "string" || !mktPath.trim()) continue;
      const normMkt = path.resolve(mktPath).toLowerCase();
      if (normRoot === normMkt || normRoot.startsWith(normMkt + path.sep)) {
        const qualified = `${pluginName}@${mktName}`;
        return enabled[qualified] !== true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function findInstalledPluginDirs(copilotHome: string, pluginName: string): string[] {
  const settingsPath = path.join(copilotHome, "settings.json");
  if (fs.existsSync(settingsPath)) {
    try {
      const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      const explicitFalse = Object.entries(settings?.enabledPlugins ?? {}).some(
        ([k, v]) => k.split("@")[0] === pluginName && v === false,
      );
      if (explicitFalse) return [];
    } catch {
      // ignore
    }
  }
  const installedRoot = path.join(copilotHome, "installed-plugins");
  const matches: string[] = [];
  if (!fs.existsSync(installedRoot)) return matches;
  try {
    for (const mkt of fs.readdirSync(installedRoot, { withFileTypes: true })) {
      if (!mkt.isDirectory()) continue;
      const cand = path.join(installedRoot, mkt.name, pluginName);
      if (
        fs.existsSync(path.join(cand, "plugin.json")) ||
        fs.existsSync(path.join(cand, ".github", "plugin", "plugin.json")) ||
        fs.existsSync(path.join(cand, ".plugin", "plugin.json"))
      ) {
        matches.push(cand);
      }
    }
  } catch {
    // best-effort filesystem diagnostic
  }
  return matches.sort();
}

function resolveDiagramScriptsDir(pluginRoot: string, copilotHome: string): string | null {
  const envDiag = process.env.APEX_DIAGRAMS_ROOT?.trim();
  const candidates: string[] = [];
  if (envDiag) {
    candidates.push(path.join(path.resolve(envDiag), "skills", "apex-python-diagrams", "scripts"));
    candidates.push(path.resolve(envDiag));
  }
  if (!isSiblingLivePluginDisabled(copilotHome, pluginRoot, "apex-diagrams")) {
    candidates.push(
      path.join(pluginRoot, "skills", "apex-python-diagrams", "scripts"),
      path.join(pluginRoot, "..", "apex-diagrams", "skills", "apex-python-diagrams", "scripts"),
      path.join(pluginRoot, "plugins", "apex-diagrams", "skills", "apex-python-diagrams", "scripts"),
      path.join(pluginRoot, "plugins", "apex", "skills", "apex-python-diagrams", "scripts"),
    );
  }
  for (const inst of findInstalledPluginDirs(copilotHome, "apex-diagrams")) {
    candidates.push(path.join(inst, "skills", "apex-python-diagrams", "scripts"));
  }
  const found = candidates.find((candidate) => fs.existsSync(path.join(candidate, "dlib.py")));
  return found ? path.resolve(found) : null;
}

function jsonResult(payload: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: (typeof payload === "object" && payload !== null && !Array.isArray(payload)
      ? payload
      : { result: payload }) as Record<string, unknown>,
    ...(isError ? { isError: true } : {}),
  };
}

function isWsl2(): boolean {
  if (process.platform !== "linux") return false;
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  try {
    return fs.readFileSync("/proc/version", "utf8").toLowerCase().includes("microsoft");
  } catch {
    return false;
  }
}

function probeAzCli(): { installed: boolean; signedIn: boolean; tenantId: string | null } {
  const ver = spawnSync("az", ["version", "--output", "json"], {
    encoding: "utf8",
    shell: process.platform === "win32",
    windowsHide: true,
    timeout: 10_000,
  });
  if (ver.error || ver.status !== 0) {
    return { installed: false, signedIn: false, tenantId: null };
  }
  const acct = spawnSync("az", ["account", "show", "--query", "tenantId", "--output", "tsv"], {
    encoding: "utf8",
    shell: process.platform === "win32",
    windowsHide: true,
    timeout: 10_000,
  });
  if (acct.error || acct.status !== 0) {
    return { installed: true, signedIn: false, tenantId: null };
  }
  const tenantId = (acct.stdout || "").trim() || null;
  return { installed: true, signedIn: Boolean(tenantId), tenantId };
}

const BATCHABLE_SESSION_ACTIONS = [
  "init",
  "show",
  "handoff",
  "checkpoint",
  "start_step",
  "decide",
  "policy_source",
  "finding",
  "review_audit",
  "reindex",
] as const;

const SESSION_ACTIONS = [
  "init",
  "show",
  "handoff",
  "checkpoint",
  "start_step",
  "complete_step",
  "transition",
  "decide",
  "finding",
  "review_audit",
  "policy_source",
  "check_gate",
  "recover_state",
  "search",
  "sessions",
  "files",
  "reindex",
  "health",
  "decisions",
  "assessment",
] as const;

const ACTION_TO_SUBCOMMAND: Record<(typeof SESSION_ACTIONS)[number], string> = {
  init: "init",
  show: "show",
  handoff: "handoff",
  checkpoint: "checkpoint",
  start_step: "start-step",
  complete_step: "complete-step",
  transition: "transition",
  decide: "decide",
  finding: "finding",
  review_audit: "review-audit",
  policy_source: "policy-source",
  check_gate: "check-gate",
  recover_state: "recover-state",
  search: "search",
  sessions: "sessions",
  files: "files",
  reindex: "reindex",
  health: "health",
  decisions: "decisions",
  assessment: "assessment",
};

const PROJECT_IDENTIFIER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9_-])?$/;
const PROJECT_IDENTIFIER_SCHEMA = z
  .string()
  .regex(
    PROJECT_IDENTIFIER_PATTERN,
    "Project must be 1-100 ASCII letters, digits, underscores, dots, or hyphens, start with a letter or digit, and not end in a dot",
  );
const SESSION_PROJECT_POSITIONAL = new Set([
  "init",
  "show",
  "handoff",
  "checkpoint",
  "start_step",
  "complete_step",
  "transition",
  "decide",
  "finding",
  "review_audit",
  "policy_source",
  "check_gate",
  "recover_state",
  "assessment",
]);

function assertSessionProjectArguments(
  action: (typeof SESSION_ACTIONS)[number] | (typeof BATCHABLE_SESSION_ACTIONS)[number],
  args: string[],
): void {
  if (SESSION_PROJECT_POSITIONAL.has(action)) {
    const separator = args.indexOf("--");
    if (separator >= 0 && separator + 1 < args.length) {
      validateProjectIdentifier(args[separator + 1]);
      return;
    }
    if (args.length > 0 && !args[0].startsWith("-")) validateProjectIdentifier(args[0]);
    return;
  }
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--project") {
      validateProjectIdentifier(args[i + 1] ?? "");
    }
    if (args[i].startsWith("--project=")) {
      validateProjectIdentifier(args[i].slice("--project=".length));
    }
  }
}

const GOVERNANCE_VALUE_OPTIONS = {
  discover: new Set(["--project", "--out", "--subscription", "--resource-group", "--arch"]),
  validate_snapshot: new Set(["--project", "--out", "--subscription", "--resource-group", "--arch"]),
  render: new Set(["--in", "--out", "--subscription", "--arch", "--project"]),
} as const;
const GOVERNANCE_FLAG_OPTIONS = {
  discover: new Set([
    "--refresh",
    "--include-defender-auto",
    "--exclude-defender-auto",
    "--verbose",
  ]),
  validate_snapshot: new Set([
    "--validate-only",
    "--retain-rule-evidence",
    "--include-defender-auto",
    "--exclude-defender-auto",
    "--verbose",
  ]),
  render: new Set<string>(),
} as const;

function validateGovernanceArguments(action: "discover" | "validate_snapshot" | "render", args: string[]): void {
  const seen = new Set<string>();
  const valueOptions = GOVERNANCE_VALUE_OPTIONS[action] as Set<string>;
  const flagOptions = GOVERNANCE_FLAG_OPTIONS[action] as Set<string>;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token.startsWith("-")) {
      throw new Error(`Unexpected positional governance argument: ${token}`);
    }
    const equals = token.indexOf("=");
    const option = equals >= 0 ? token.slice(0, equals) : token;
    if (!valueOptions.has(option) && !flagOptions.has(option)) {
      const hint =
        option === "--retain-rule-evidence"
          ? ". Private rule evidence is written outside the workspace; run the bundled discover.py or render_cached_governance.py in a shell instead"
          : "";
      throw new Error(`Unsupported governance option for action '${action}': ${token}${hint}`);
    }
    if (seen.has(option)) {
      throw new Error(`Duplicate governance option is not permitted: ${option}`);
    }
    seen.add(option);
    if (flagOptions.has(option)) {
      if (equals >= 0) throw new Error(`Governance flag does not accept a value: ${option}`);
      continue;
    }
    const inlineValue = equals >= 0 ? token.slice(equals + 1) : null;
    if (inlineValue !== null) {
      if (!inlineValue) throw new Error(`Governance option requires a value: ${option}`);
    } else {
      if (i + 1 >= args.length || !args[i + 1] || args[i + 1].startsWith("-")) {
        throw new Error(`Governance option requires a value: ${option}`);
      }
      i++;
    }
  }
  if (action === "validate_snapshot" && !seen.has("--validate-only")) {
    throw new Error("action 'validate_snapshot' requires --validate-only for offline validation");
  }
}

function containedGovernanceArgs(
  action: "discover" | "validate_snapshot" | "render",
  args: string[],
  realRoot: string,
): { args: string[]; outputPath: string | null; derivedPaths: string[] } {
  validateGovernanceArguments(action, args);
  const canonical = [...args];
  let outputPath: string | null = null;
  const derivedPaths: string[] = [];
  let project: string | null = null;
  for (let i = 0; i < canonical.length; i++) {
    if (canonical[i] === "--project") {
      project = canonical[i + 1] ?? "";
      validateProjectIdentifier(project);
      i++;
    } else if (canonical[i].startsWith("--project=")) {
      project = canonical[i].slice("--project=".length);
      validateProjectIdentifier(project);
    }
  }
  for (let i = 0; i < canonical.length; i++) {
    const current = canonical[i];
    if (current === "--project") {
      project = canonical[i + 1] ?? "";
      validateProjectIdentifier(project);
      i++;
      continue;
    }
    if (current.startsWith("--project=")) {
      project = current.slice("--project=".length);
      validateProjectIdentifier(project);
      continue;
    }
    let option: "--in" | "--out" | "--arch" | null = null;
    let value: string | null = null;
    let inline = false;
    for (const candidate of ["--in", "--out", "--arch"] as const) {
      if (current === candidate) {
        option = candidate;
        value = canonical[i + 1] ?? null;
        break;
      }
      if (current.startsWith(`${candidate}=`)) {
        option = candidate;
        value = current.slice(candidate.length + 1);
        inline = true;
        break;
      }
    }
    if (!option || value === null || !value) {
      continue;
    }
    // Retained rule evidence is only readable offline, from the owner-only store outside the workspace.
    const isPrivate =
      option === "--out" && action === "validate_snapshot" && canonical.includes("--retain-rule-evidence");
    const contained = assertWorkspacePath(isPrivate ? getPrivateStateRoot() : realRoot, value, {
      allowMissing: option === "--out" && !isPrivate,
    });
    if (inline) canonical[i] = `${option}=${contained.realPath}`;
    else canonical[i + 1] = contained.realPath;
    if (option === "--out" && !isPrivate) {
      outputPath = contained.realPath;
      if (
        project &&
        (contained.relativePosix === `agent-output/${project}` ||
          !contained.relativePosix.startsWith(`agent-output/${project}/`))
      ) {
        throw new Error(`Governance output must remain under agent-output/${project}`);
      }
    }
  }
  if (outputPath) {
    const outputParent = path.dirname(outputPath);
    const projectDir = path.basename(outputParent) === "contracts" ? path.dirname(outputParent) : outputParent;
    if (path.basename(outputPath) === "04-governance-constraints.json") {
      for (const candidate of [
        path.join(outputParent, "04-policy-feasibility.json"),
        path.join(projectDir, "contracts", "04-policy-feasibility.json"),
        path.join(projectDir, "04-policy-feasibility.json"),
      ]) {
        derivedPaths.push(assertWorkspacePath(realRoot, candidate, { allowMissing: true }).realPath);
      }
    }
    const previewName = `${path.parse(outputPath).name}.preview.md`;
    const previewParent =
      path.basename(outputParent) === "contracts" || fs.existsSync(path.join(projectDir, "_meta"))
        ? path.join(projectDir, "_meta", "previews")
        : outputParent;
    derivedPaths.push(assertWorkspacePath(realRoot, path.join(previewParent, previewName), { allowMissing: true }).realPath);
  }
  return { args: canonical, outputPath, derivedPaths };
}

const catalogCache = new Map<string, unknown>();

function readCachedJson(filePath: string): unknown {
  if (!catalogCache.has(filePath)) {
    catalogCache.set(filePath, JSON.parse(fs.readFileSync(filePath, "utf8")));
  }
  return catalogCache.get(filePath);
}

const SERVER_VERSION = mcpPackageJson.version;

function assertPricingPayloadPathsContained(realRoot: string, raw: Record<string, unknown>): void {
  for (const key of ["output_path", "manifest_path", "request_path"] as const) {
    const val = raw[key];
    if (typeof val === "string" && val.trim()) {
      assertWorkspacePath(realRoot, val, { allowMissing: true });
    }
  }
  const recovery = raw.recovery;
  if (recovery && typeof recovery === "object" && !Array.isArray(recovery)) {
    const rec = recovery as Record<string, unknown>;
    for (const key of ["prior_attempt", "existing_ledger_path"] as const) {
      const val = rec[key];
      if (typeof val === "string" && val.trim()) {
        assertWorkspacePath(realRoot, val, { allowMissing: true });
      }
    }
    if (Array.isArray(rec.evidence_paths)) {
      for (const ep of rec.evidence_paths) {
        if (typeof ep === "string" && ep.trim()) {
          assertWorkspacePath(realRoot, ep, { allowMissing: true });
        }
      }
    }
  }
  const mcpFailure = raw.mcp_failure;
  if (mcpFailure && typeof mcpFailure === "object" && !Array.isArray(mcpFailure)) {
    const attempts = (mcpFailure as Record<string, unknown>).attempts;
    if (Array.isArray(attempts)) {
      for (const att of attempts) {
        if (att && typeof att === "object" && typeof (att as Record<string, unknown>).evidence_path === "string") {
          assertWorkspacePath(realRoot, (att as Record<string, unknown>).evidence_path as string);
        }
      }
    }
  }
}

export function createApexMcpServer(): McpServer {
  if (!process.env.APEX_PLUGIN_ROOT) {
    process.env.APEX_PLUGIN_ROOT = getPluginRoot();
  }
  const server = new McpServer({
    name: "apex-mcp",
    version: SERVER_VERSION,
  });

  // 1. apex_session — bridges bundled Python 3.15 apex-recall with full 1:1 command parity + sequential batching
  server.registerTool(
    "apex_session",
    {
      description:
        "Manage APEX session state, gated transitions, checkpoints, policy-source, review-audit, check-gate, recover-state, search, standalone assessments, and sequential state-recording batches (action='batch') via bundled Python 3.15 apex-recall.",
      inputSchema: z
        .object({
          workspace: z.string().describe("Absolute path to the target repository / worktree."),
          action: z.enum([...SESSION_ACTIONS, "batch"]),
          args: z
            .array(z.string())
            .optional()
            .describe(
              "Positional and flag arguments passed to the apex-recall subcommand. Common patterns: decide=['<project>', '--key', '<k>', '--value', '<v>'] or ['<project>', '--decision', '<text>', '--rationale', '<why>', '--step', '<step>']; decisions=['--project', '<project>']; checkpoint=['<project>', '<step>', '<phase>', '--sync-assessment']; transition=['<project>', '--from-step', '<n>', '--to-step', '<m>', '--complete'].",
            ),
          operations: z
            .array(
              z.object({
                action: z.enum(BATCHABLE_SESSION_ACTIONS),
                args: z.array(z.string()).default([]),
              }),
            )
            .min(1)
            .max(25)
            .optional()
            .describe("Ordered list of routine state-recording operations for action='batch' (stops on first failure; excludes complete_step and transition)."),
        })
        .superRefine((value, ctx) => {
          try {
            if (value.action === "batch") {
              for (const operation of value.operations ?? []) {
                assertSessionProjectArguments(operation.action, operation.args);
              }
            } else {
              assertSessionProjectArguments(value.action, value.args ?? []);
            }
          } catch (err) {
            ctx.addIssue({ code: "custom", message: err instanceof Error ? err.message : String(err) });
          }
        }),
    },
    async ({ workspace, action, args = [], operations }) => {
      const realRoot = assertWorkspaceRoot(workspace);
      if (action === "batch") {
        if (!Array.isArray(operations) || operations.length === 0) {
          return jsonResult(
            {
              ok: false,
              action: "batch",
              permission_granted: false,
              error: "operations[] (1..25 routine session actions) is required for action='batch'",
            },
            true,
          );
        }
        const receipts: Array<Record<string, unknown>> = [];
        let failedIndex: number | null = null;
        let committedCount = 0;
        let resumeFromIndex: number | null = null;
        let reconciliationRequired = false;
        let reindexRequired = false;
        for (let i = 0; i < operations.length; i++) {
          const op = operations[i];
          assertSessionProjectArguments(op.action, op.args ?? []);
          const subcmd = ACTION_TO_SUBCOMMAND[op.action];
          const cliArgs = [subcmd, ...(op.args ?? [])];
          if (!cliArgs.includes("--json")) cliArgs.push("--json");
          let res;
          try {
            res = runApexRecall(cliArgs, realRoot);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            receipts.push({
              index: i,
              action: op.action,
              ok: false,
              committed: null,
              outcome: "unknown",
              reconciliationRequired: true,
              exitCode: null,
              error: message,
            });
            failedIndex = i;
            reconciliationRequired = true;
            resumeFromIndex = null;
            break;
          }
          const parsedOutcome =
            res.parsed && typeof res.parsed === "object" && !Array.isArray(res.parsed)
              ? (res.parsed as Record<string, unknown>).outcome
              : null;
          const committedButIndexStale = res.exitCode === 3 || parsedOutcome === "committed_but_index_stale";
          const opOk = res.exitCode === 0;
          receipts.push({
            index: i,
            action: op.action,
            ok: opOk,
            committed: opOk || committedButIndexStale,
            outcome: opOk ? "completed" : committedButIndexStale ? "committed_but_index_stale" : "failed",
            ...(committedButIndexStale ? { indexStale: true, reindexRequired: true } : {}),
            exitCode: res.exitCode,
            cacheRebuilt: res.cacheRebuilt,
            result: res.parsed,
            ...(res.stderr ? { stderr: res.stderr } : {}),
          });
          if (opOk) {
            committedCount = i + 1;
          } else if (committedButIndexStale) {
            committedCount = i + 1;
            failedIndex = i;
            reindexRequired = true;
            resumeFromIndex = i + 1 < operations.length ? i + 1 : null;
            break;
          } else {
            failedIndex = i;
            resumeFromIndex = i;
            break;
          }
        }
        const ok = failedIndex === null;
        const completedCount = failedIndex === null ? receipts.length : failedIndex;
        const remainingCount =
          failedIndex === null
            ? 0
            : reindexRequired
              ? operations.length - (failedIndex + 1)
              : operations.length - failedIndex;
        return jsonResult(
          {
            ok,
            action: "batch",
            permission_granted: false,
            completedCount,
            committedCount,
            totalCount: operations.length,
            failedIndex,
            resumeFromIndex,
            remainingCount,
            reconciliationRequired,
            reindexRequired,
            receipts,
          },
          !ok,
        );
      }

      const subcmd = ACTION_TO_SUBCOMMAND[action];
      assertSessionProjectArguments(action, args);
      const cliArgs = [subcmd, ...args];
      if (!cliArgs.includes("--json")) cliArgs.push("--json");

      const res = runApexRecall(cliArgs, realRoot);
      const ok = res.exitCode === 0;
      return jsonResult(
        {
          ok,
          action,
          exitCode: res.exitCode,
          cacheRebuilt: res.cacheRebuilt,
          result: res.parsed,
          ...(res.stderr ? { stderr: res.stderr } : {}),
        },
        !ok,
      );
    },
  );

  // 2. apex_review — in-process review metadata, preflight, recording, validation, decisions validation
  server.registerTool(
    "apex_review",
    {
      description:
        "Compute review cache_inputs metadata, preflight review requests, record rubber-duck review results from Copilot session events.jsonl, and validate challenger findings sidecars and decision sidecars in-process against an explicit workspace.",
      inputSchema: z.object({
        workspace: z.string().describe("Absolute path to the target workspace."),
        action: z.enum(["metadata", "preflight", "record", "validate", "validate_decisions"]),
        targetPath: z.string().optional().describe("Workspace-relative or contained absolute file path."),
        outputPath: z.string().optional().describe("Workspace-relative or contained absolute findings JSON output path for action='record'."),
        requestId: z.string().optional().describe("Dispatched review request_id for action='record'."),
        eventsDir: z.string().optional().describe("Copilot session-state directory for action='record' (defaults to ~/.copilot/session-state when neither eventsPath nor eventsDir is set)."),
        eventsPath: z.string().optional().describe("Explicit events.jsonl file path for action='record' (mutually exclusive with eventsDir)."),
        workerId: z.string().optional().describe("Optional explicit worker toolCallId for action='record'."),
        parentId: z.string().optional().describe("Optional explicit parentId for action='record'."),
        supportingInputs: z.array(z.string()).optional().describe("Optional supporting input paths to hash for action='metadata'."),
        reviewer: z.string().optional().describe("Reviewer identity for action='metadata' (defaults to 'rubber-duck')."),
        payload: z.record(z.string(), z.unknown()).optional().describe("Inline JSON payload for preflight or validate."),
        verifyCurrent: z.boolean().optional().describe("Enable strict cache/freshness verification."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({
      workspace,
      action,
      targetPath,
      outputPath,
      requestId,
      eventsDir,
      eventsPath,
      workerId,
      parentId,
      supportingInputs = [],
      reviewer,
      payload,
      verifyCurrent = false,
    }) => {
      const realRoot = assertWorkspaceRoot(workspace);
      if (action === "metadata") {
        if (!targetPath) return jsonResult({ ok: false, error: "targetPath is required for metadata" }, true);
        const contained = assertWorkspacePath(realRoot, targetPath);
        const rev = reviewer || STRUCTURED_REVIEWER;
        const cache_inputs = cacheInputs(contained.relativePosix, realRoot, rev);
        const supporting_inputs = supportingInputs.map((p) => {
          if (isPrivatePolicyReference(p)) {
            const privFile = resolvePrivatePolicyReference(realRoot, p);
            const sha256 = createHash("sha256").update(fs.readFileSync(privFile)).digest("hex");
            return { path: p, sha256 };
          }
          const sup = assertWorkspacePath(realRoot, p);
          return { path: sup.relativePosix, sha256: cacheInputs(sup.relativePosix, realRoot, rev).artifact_sha };
        });
        return jsonResult({ ok: true, cache_inputs, ...(supporting_inputs.length > 0 ? { supporting_inputs } : {}) });
      }
      if (action === "preflight") {
        const requestFile = !payload && targetPath ? assertWorkspacePath(realRoot, targetPath).realPath : null;
        const input = payload ?? (requestFile ? JSON.parse(fs.readFileSync(requestFile, "utf8")) : null);
        if (!input) return jsonResult({ ok: false, error: "payload or targetPath is required for preflight" }, true);
        const result = preflightReviewRequest(input, realRoot);
        const review_file_envelope = requestFile ? reviewFileEnvelope(requestFile, realRoot) : undefined;
        return jsonResult({ ok: true, result, ...(review_file_envelope ? { review_file_envelope } : {}) });
      }
      if (action === "record") {
        const outTarget = outputPath || targetPath;
        if (!outTarget) return jsonResult({ ok: false, error: "outputPath (or targetPath) is required for record" }, true);
        if (eventsPath && eventsDir) {
          return jsonResult({ ok: false, error: "Supply either eventsPath or eventsDir, not both" }, true);
        }
        const resolvedEventsDir = !eventsPath ? (eventsDir ?? defaultCopilotSessionStateDir()) : undefined;
        if (resolvedEventsDir && !requestId) {
          return jsonResult({ ok: false, error: "requestId is required when recording from eventsDir" }, true);
        }
        // Review evidence must be the host's own session log, never a caller-authored file.
        const callerEvents = eventsPath ?? eventsDir;
        if (callerEvents) assertWorkspacePath(defaultCopilotSessionStateDir(), callerEvents);
        const containedOut = assertWorkspacePath(realRoot, outTarget, { allowMissing: true });
        const recorded = recordReview({
          ...(eventsPath ? { events: eventsPath } : { eventsDir: resolvedEventsDir }),
          ...(requestId ? { requestId } : {}),
          ...(workerId ? { workerId } : {}),
          ...(parentId ? { parentId } : {}),
          output: containedOut.relativePosix,
          root: realRoot,
        });
        const finalOutput = assertWorkspacePath(realRoot, containedOut.realPath);
        if (finalOutput.realPath !== containedOut.realPath) {
          throw new Error(`Recorded review output changed while writing: ${containedOut.relativePosix}`);
        }
        return jsonResult({ ok: true, output: finalOutput.relativePosix, review_execution: recorded.review_execution });
      }
      if (action === "validate") {
        const doc = payload ?? (targetPath ? JSON.parse(fs.readFileSync(assertWorkspacePath(realRoot, targetPath).realPath, "utf8")) : null);
        if (!doc) return jsonResult({ ok: false, error: "payload or targetPath is required for validate" }, true);
        const errors = validateReview(doc, { root: realRoot, verifyCurrent });
        return jsonResult({ ok: errors.length === 0, errors }, errors.length > 0);
      }
      const files = targetPath ? [assertWorkspacePath(realRoot, targetPath).realPath] : [];
      const result = validateDecisionSidecars({ files, all: files.length === 0, root: realRoot, quiet: true });
      return jsonResult(result, !result.ok);
    },
  );

  // 3. apex_requirements — requirements discovery preflight + TS port of validate_question_batching.py + repo defaults
  server.registerTool(
    "apex_requirements",
    {
      description:
        "Validate native ask_user question forms (with optional applicability context), preflight requirements discovery payloads, or load validated .apex/defaults.json repository defaults.",
      inputSchema: z.object({
        action: z.enum(["discovery_form", "validate_question_form", "repo_defaults"]),
        workspace: z.string().optional().describe("Optional absolute workspace path (required for action='repo_defaults'; attaches repo defaults to discovery_form when present)."),
        form: z
          .unknown()
          .optional()
          .describe(
            "ask_user payload object: { message: string, requestedSchema: { properties: { <fieldName>: { type, title, ... } } } }.",
          ),
        context: z.unknown().optional().describe("Optional applicability context ({ answers, fields })."),
        requireContext: z.boolean().optional(),
        stage: z.string().optional().describe("Discovery stage for discovery_form (e.g. business, practices, migration, workload, access)."),
        answers: z.record(z.string(), z.unknown()).optional().describe("Captured answers for discovery_form."),
        evidence: z.unknown().optional().describe("Optional workspace evidence for discovery_form."),
        assessment_mode: z
          .enum(["evidence_only", "requirements_led"])
          .optional()
          .describe("Optional standalone assessment mode for discovery_form."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ action, workspace, form, context, requireContext = false, stage, answers = {}, evidence, assessment_mode }) => {
      if (action === "repo_defaults") {
        if (!workspace) {
          return jsonResult({ ok: false, error: "workspace is required for repo_defaults" }, true);
        }
        const realRoot = assertWorkspaceRoot(workspace);
        const loaded = loadRepoDefaults(realRoot);
        return jsonResult(
          {
            ok: loaded.errors.length === 0,
            precedence: "explicit user answers > project state > .apex/defaults.json > APEX built-in defaults",
            ...loaded,
          },
          loaded.errors.length > 0,
        );
      }
      if (action === "validate_question_form") {
        const failures = validateQuestionPayload(form, context ?? null, { requireContext });
        return jsonResult({ ok: failures.length === 0, failures }, failures.length > 0);
      }
      if (!stage) {
        return jsonResult({ ok: false, error: "stage is required for discovery_form" }, true);
      }
      const result = buildDiscoveryForm(
        stage,
        answers,
        evidence,
        assessment_mode ? { assessmentMode: assessment_mode } : {},
      );
      const repoDefaults = workspace ? loadRepoDefaults(assertWorkspaceRoot(workspace)) : null;
      return jsonResult({
        ok: true,
        result,
        ...(repoDefaults?.found ? { repo_defaults: repoDefaults } : {}),
      });
    },
  );

  // 4. apex_cost — in-process cost preflight, publish, validation, SKU manifest rendering, and SKU allowlist derivation
  server.registerTool(
    "apex_cost",
    {
      description:
        "Deterministic Azure Retail Pricing engine (fetch_catalog + build_and_publish with 24h local cache and automatic hash/tier calculation), plus legacy preflight, prepare_queries/capture_responses, fetch_fallback, publish/validate_estimate, SKU manifest rendering/validation, and SKU allowlist derivation in-process.",
      inputSchema: z.object({
        workspace: z.string().describe("Absolute path to the target workspace."),
        action: z.enum([
          "fetch_catalog",
          "build_and_publish",
          "preflight",
          "prepare_queries",
          "reserve_query",
          "issue_query",
          "capture_response",
          "capture_responses",
          "fetch_fallback",
          "publish",
          "validate_estimate",
          "render_sku_manifest",
          "validate_sku_manifest",
          "derive_sku_allowlist",
        ]),
        project: PROJECT_IDENTIFIER_SCHEMA.optional(),
        targetPath: z.string().optional(),
        requestPath: z.string().optional(),
        queryPath: z.string().optional(),
        callId: z.string().optional(),
        retryOf: z.string().optional(),
        nativeCallId: z.string().optional(),
        responsePath: z.string().optional(),
        eventsDir: z.string().optional(),
        retryTransient: z.boolean().optional(),
        draftPath: z.string().optional(),
        outputPath: z.string().optional(),
        manifestPath: z.string().optional(),
        overwrite: z.boolean().optional(),
        renderMarkdown: z.boolean().optional(),
        checkOnly: z.boolean().optional(),
        bypassCache: z.boolean().optional().describe("When true in fetch_catalog, bypasses the 24h local pricing cache and fetches fresh live rates."),
        cacheOnly: z.boolean().optional().describe("When true in fetch_catalog, replays only verified workspace pricing-evidence or 24h local cache and never issues outbound HTTP calls."),
        queryOverrides: z
          .array(z.record(z.string(), z.unknown()))
          .optional()
          .describe("Optional additional canonical Retail API queries for fetch_catalog to resolve custom/unresolved meters."),
        selections: z
          .array(
            z.object({
              line_name: z.string().optional(),
              request_line_sha256: z.string().optional(),
              usage_index: z.number().int().nullable().optional(),
              dimension: z.string().optional(),
              meter_id: z.string().optional(),
              product_name: z.string().optional(),
              arm_region_name: z.string().optional(),
              exclude_free_tier_grant: z.boolean().optional(),
              free_grant_exclusion_reason: z.string().optional(),
            }),
          )
          .optional()
          .describe("Compact meter selections and free-tier grant overrides for build_and_publish."),
        queries: z
          .array(
            z.object({
              callId: z.string(),
              query: z
                .record(z.string(), z.unknown())
                .describe(
                  "Canonical pricing query object using keys: serviceName, armRegionName, currencyCode, priceType ('Consumption'|'Reservation'), plus optional armSkuName, productName, skuName, meterName, filter.",
                ),
              queryPath: z.string().optional(),
              retryOf: z.string().optional(),
            }),
          )
          .optional(),
        captures: z
          .array(
            z.object({
              callId: z.string(),
              nativeCallId: z.string(),
              queryPath: z.string(),
              responsePath: z.string().optional(),
            }),
          )
          .optional(),
      }),
    },
    async ({
      workspace,
      action,
      project,
      targetPath,
      requestPath,
      queryPath,
      callId,
      retryOf,
      nativeCallId,
      responsePath,
      eventsDir,
      retryTransient = false,
      draftPath,
      outputPath,
      manifestPath,
      overwrite = false,
      renderMarkdown = false,
      checkOnly = false,
      bypassCache = false,
      cacheOnly = false,
      queryOverrides,
      selections,
      queries,
      captures,
    }) => {
      const realRoot = assertWorkspaceRoot(workspace);
      if (action === "fetch_catalog") {
        const reqTarget = requestPath || targetPath;
        if (!reqTarget) return jsonResult({ ok: false, error: "requestPath or targetPath is required for fetch_catalog" }, true);
        const containedReq = assertWorkspacePath(realRoot, reqTarget);
        const raw = JSON.parse(fs.readFileSync(containedReq.realPath, "utf8"));
        assertPricingPayloadPathsContained(realRoot, raw);
        const res = await fetchCatalogForRequest({
          requestPath: containedReq.realPath,
          ...(outputPath ? { outputPath: assertWorkspacePath(realRoot, outputPath, { allowMissing: true }).realPath } : {}),
          bypassCache,
          cacheOnly,
          queryOverrides: queryOverrides ?? [],
          cwd: realRoot,
        });
        return jsonResult(res, !res.ok);
      }
      if (action === "build_and_publish") {
        const reqTarget = requestPath || targetPath;
        if (!reqTarget) return jsonResult({ ok: false, error: "requestPath or targetPath is required for build_and_publish" }, true);
        const containedReq = assertWorkspacePath(realRoot, reqTarget);
        const raw = JSON.parse(fs.readFileSync(containedReq.realPath, "utf8"));
        assertPricingPayloadPathsContained(realRoot, raw);
        const res = buildAndPublishEstimate({
          requestPath: containedReq.realPath,
          ...(outputPath ? { outputPath: assertWorkspacePath(realRoot, outputPath, { allowMissing: true }).realPath } : {}),
          ...(manifestPath ? { manifestPath: assertWorkspacePath(realRoot, manifestPath).realPath } : {}),
          selections: selections ?? [],
          overwrite,
          renderMarkdown,
          cwd: realRoot,
        });
        return jsonResult({ ok: true, result: res });
      }
      if (action === "preflight") {
        const reqTarget = requestPath || targetPath;
        if (!reqTarget) return jsonResult({ ok: false, error: "requestPath or targetPath is required for preflight" }, true);
        const contained = assertWorkspacePath(realRoot, reqTarget);
        const raw = JSON.parse(fs.readFileSync(contained.realPath, "utf8"));
        assertPricingPayloadPathsContained(realRoot, raw);
        const result = validateCostRequest(raw, { cwd: realRoot });
        const binding = result.ok ? bindCostRequest(raw, { requestPath: contained.realPath, cwd: realRoot }) : null;
        return jsonResult(binding ? { ...result, ...binding } : result, !result.ok);
      }
      if (action === "prepare_queries") {
        if (!requestPath || !outputPath || !Array.isArray(queries) || queries.length === 0) {
          return jsonResult(
            { ok: false, error: "requestPath, outputPath, and non-empty queries[] are required for prepare_queries" },
            true,
          );
        }
        const containedReq = assertWorkspacePath(realRoot, requestPath);
        const containedOut = assertWorkspacePath(realRoot, outputPath, { allowMissing: true });
        const raw = JSON.parse(fs.readFileSync(containedReq.realPath, "utf8"));
        assertPricingPayloadPathsContained(realRoot, raw);
        const containedItems = queries.map((item) => ({
          callId: item.callId,
          query: item.query,
          ...(item.queryPath
            ? { queryPath: assertWorkspacePath(realRoot, item.queryPath, { allowMissing: true }).realPath }
            : {}),
          ...(item.retryOf ? { retryOf: item.retryOf } : {}),
        }));
        const res = executePricingQueryBatch({
          requestPath: containedReq.realPath,
          outputPath: containedOut.realPath,
          items: containedItems,
          cwd: realRoot,
        });
        return jsonResult({ ok: true, ...res });
      }
      if (action === "capture_responses") {
        if (!outputPath || !Array.isArray(captures) || captures.length === 0) {
          return jsonResult(
            { ok: false, error: "outputPath and non-empty captures[] are required for capture_responses" },
            true,
          );
        }
        const outAbs = assertWorkspacePath(realRoot, outputPath, { allowMissing: true }).realPath;
        const resolvedItems = captures.map((item) => {
          const query = JSON.parse(fs.readFileSync(assertWorkspacePath(realRoot, item.queryPath).realPath, "utf8"));
          const resolvedResponsePath = item.responsePath
            ? (isContainedTempOffloadFile(item.responsePath) ?? assertWorkspacePath(realRoot, item.responsePath).realPath)
            : undefined;
          return {
            call_id: item.callId,
            native_call_id: item.nativeCallId,
            query,
            ...(resolvedResponsePath ? { response_path: resolvedResponsePath } : {}),
          };
        });
        const res = captureMcpResponsesBatch({
          output: outAbs,
          items: resolvedItems,
          events_dir: eventsDir ?? defaultCopilotSessionStateDir(),
          cwd: realRoot,
        });
        return jsonResult(res, !res.ok);
      }
      if (action === "reserve_query" || action === "issue_query") {
        if (!requestPath || !queryPath || !outputPath || !callId) {
          return jsonResult(
            { ok: false, error: `requestPath, queryPath, outputPath, and callId are required for ${action}` },
            true,
          );
        }
        const containedReq = assertWorkspacePath(realRoot, requestPath);
        const containedQuery = assertWorkspacePath(realRoot, queryPath);
        const containedOut = assertWorkspacePath(realRoot, outputPath, { allowMissing: true });
        const raw = JSON.parse(fs.readFileSync(containedReq.realPath, "utf8"));
        assertPricingPayloadPathsContained(realRoot, raw);
        const res = executePricingQueryLifecycle({
          mode: action === "reserve_query" ? "reserve-query" : "issue-query",
          requestPath: containedReq.realPath,
          queryPath: containedQuery.realPath,
          outputPath: containedOut.realPath,
          callId,
          ...(retryOf ? { retryOf } : {}),
          cwd: realRoot,
        });
        return jsonResult({ ok: true, attempt: res });
      }
      if (action === "fetch_fallback") {
        if (!requestPath || !outputPath) {
          return jsonResult({ ok: false, error: "requestPath and outputPath are required for fetch_fallback" }, true);
        }
        const containedReq = assertWorkspacePath(realRoot, requestPath);
        const containedOut = assertWorkspacePath(realRoot, outputPath, { allowMissing: true });
        const raw = JSON.parse(fs.readFileSync(containedReq.realPath, "utf8"));
        assertPricingPayloadPathsContained(realRoot, raw);
        try {
          const evidence = await fetchRetailEvidence(raw, fetch, {
            outputPath: containedOut.realPath,
            retryTransient,
            cwd: realRoot,
          });
          return jsonResult({ ok: evidence.status === "COMPLETE", evidence }, evidence.status !== "COMPLETE");
        } catch (err) {
          const errorObj = err as Error & { result?: Record<string, unknown> };
          return jsonResult(
            {
              ok: false,
              error: errorObj.message,
              ...(errorObj.result ? { failure: errorObj.result } : {}),
            },
            true,
          );
        }
      }
      if (action === "capture_response") {
        if (!queryPath || !outputPath || !callId) {
          return jsonResult({ ok: false, error: "queryPath, outputPath, and callId are required for capture_response" }, true);
        }
        const query = JSON.parse(fs.readFileSync(assertWorkspacePath(realRoot, queryPath).realPath, "utf8"));
        const outAbs = assertWorkspacePath(realRoot, outputPath, { allowMissing: true }).realPath;
        let resolvedNativeCallId = nativeCallId ?? null;
        if (responsePath && !resolvedNativeCallId) {
          try {
            const extracted = extractPricingResponseFromEvents({
              eventsDir: eventsDir ?? defaultCopilotSessionStateDir(),
              query,
            });
            resolvedNativeCallId = extracted.native_call_id;
          } catch {
            /* Fall back to callId only if no session events match. */
          }
        }
        const evidence = responsePath
          ? captureMcpResponse({
              output: outAbs,
              query,
              call_id: callId,
              native_call_id: resolvedNativeCallId ?? callId,
              response_path:
                isContainedTempOffloadFile(responsePath) ?? assertWorkspacePath(realRoot, responsePath).realPath,
              cwd: realRoot,
            })
          : captureMcpResponseFromEvents({
              output: outAbs,
              query,
              call_id: callId,
              events_dir: eventsDir ?? defaultCopilotSessionStateDir(),
              native_call_id: nativeCallId ?? null,
              cwd: realRoot,
            });
        return jsonResult({ ok: evidence.status !== "FAILED", evidence }, evidence.status === "FAILED");
      }
      if (action === "publish") {
        if (!draftPath || !outputPath || !requestPath) {
          return jsonResult({ ok: false, error: "draftPath, outputPath, and requestPath are required for publish" }, true);
        }
        const res = publishEstimate({
          draftPath: assertWorkspacePath(realRoot, draftPath).realPath,
          outputPath: assertWorkspacePath(realRoot, outputPath, { allowMissing: true }).realPath,
          requestPath: assertWorkspacePath(realRoot, requestPath).realPath,
          ...(manifestPath ? { manifestPath: assertWorkspacePath(realRoot, manifestPath).realPath } : {}),
          overwrite,
          renderMarkdown,
          cwd: realRoot,
        });
        return jsonResult({ ok: true, result: res });
      }
      if (action === "render_sku_manifest") {
        const rawInPath = targetPath ?? manifestPath ?? null;
        const resolvedIn = rawInPath ? assertWorkspacePath(realRoot, rawInPath).realPath : null;
        const resolvedOut = outputPath ? assertWorkspacePath(realRoot, outputPath, { allowMissing: true }).realPath : null;
        if (resolvedIn && resolvedOut && path.resolve(resolvedIn) === path.resolve(resolvedOut)) {
          return jsonResult(
            { ok: false, error: "outputPath cannot resolve to the same file as manifestPath/targetPath" },
            true,
          );
        }
        const res = renderSkuManifestFile({
          project: project ?? null,
          inPath: resolvedIn,
          outPath: resolvedOut,
          root: realRoot,
        });
        return jsonResult({ ok: true, ...res });
      }
      if (action === "validate_sku_manifest") {
        const resolvedTarget = targetPath ? assertWorkspacePath(realRoot, targetPath).realPath : null;
        const res = validateSkuManifests({
          root: realRoot,
          project: project ?? null,
          targetPath: resolvedTarget,
          quiet: true,
        });
        return jsonResult(res, !res.ok);
      }
      if (action === "derive_sku_allowlist") {
        if (targetPath) {
          const gov = JSON.parse(fs.readFileSync(assertWorkspacePath(realRoot, targetPath).realPath, "utf8"));
          return jsonResult({ ok: true, projection: deriveProjection(gov) });
        }
        const res = runDeriveSkuAllowlist({
          project: project ?? null,
          all: !project,
          checkOnly,
          root: realRoot,
          quiet: true,
        });
        return jsonResult({ ok: true, ...res });
      }
      const estimatePath = targetPath ?? outputPath;
      if (!estimatePath) return jsonResult({ ok: false, error: "targetPath (or outputPath) is required for validate_estimate" }, true);
      const contained = assertWorkspacePath(realRoot, estimatePath);
      const estimate = JSON.parse(fs.readFileSync(contained.realPath, "utf8"));
      let resolvedRequestPath: string | undefined;
      if (requestPath) {
        resolvedRequestPath = assertWorkspacePath(realRoot, requestPath).realPath;
      } else if (Array.isArray(estimate?.evidence) && estimate.evidence[0]?.evidence_path) {
        try {
          const evAbs = assertWorkspacePath(realRoot, String(estimate.evidence[0].evidence_path)).realPath;
          const evDoc = JSON.parse(fs.readFileSync(evAbs, "utf8"));
          if (typeof evDoc?.request_binding_path === "string") {
            const bindAbs = assertWorkspacePath(realRoot, evDoc.request_binding_path).realPath;
            const bindDoc = JSON.parse(fs.readFileSync(bindAbs, "utf8"));
            if (typeof bindDoc?.request_path === "string") {
              resolvedRequestPath = assertWorkspacePath(realRoot, bindDoc.request_path).realPath;
            }
          }
        } catch {
          // fall through to validateEstimate's explicit requestPath error
        }
      }
      const result = validateEstimate(estimate, {
        cwd: realRoot,
        ...(resolvedRequestPath ? { requestPath: resolvedRequestPath } : {}),
      });
      return jsonResult(result, !result.ok);
    },
  );

  // 5. apex_iac — in-process IaC & deploy validators, preview summarization, input resolution, H2 order, and Bicep formatting
  server.registerTool(
    "apex_iac",
    {
      description:
        "Run deterministic IaC & deployment validators (contract, consistency, policy-property-map, handoff, security baseline, policy precheck, deployment preview summary, environment manifest, plan AVM pins, deployment input resolution, H2 heading order) and cross-OS Bicep tree formatting.",
      inputSchema: z.object({
        workspace: z.string().describe("Absolute path to the target workspace."),
        action: z.enum([
          "validate_handoff",
          "validate_contract",
          "validate_contract_consistency",
          "validate_policy_map",
          "validate_security_baseline",
          "validate_policy_precheck",
          "summarize_preview",
          "validate_environment_manifest",
          "validate_avm_pins",
          "resolve_deployment_inputs",
          "check_h2_order",
          "format_bicep",
        ]),
        project: PROJECT_IDENTIFIER_SCHEMA.optional(),
        artifact: z.string().optional(),
        targetPath: z.string().optional(),
        patterns: z.array(z.string()).optional(),
        projectDir: z.string().optional(),
        publicWebApps: z.array(z.string()).optional(),
        tool: z.enum(["bicep", "terraform"]).optional(),
        strict: z.boolean().optional(),
        previewPath: z.string().optional(),
        expectedIdsPath: z.string().optional(),
        ignoredEvidencePath: z.string().optional(),
        mode: z.enum(["local", "ci", "freeze"]).optional(),
        allowNetwork: z.boolean().optional(),
        redact: z.boolean().optional(),
        payload: z.record(z.string(), z.unknown()).optional(),
        check: z.boolean().optional(),
        skipTreeHash: z.boolean().optional(),
        readiness: z.boolean().optional(),
        stage: z.enum(["deploy", "post-deploy", "go-live"]).optional(),
      }),
    },
    async ({
      workspace,
      action,
      project,
      artifact,
      targetPath,
      patterns = [],
      projectDir,
      publicWebApps = [],
      tool = "bicep",
      strict = false,
      previewPath,
      expectedIdsPath,
      ignoredEvidencePath,
      mode = "freeze",
      allowNetwork = true,
      redact = false,
      payload,
      check = false,
      skipTreeHash = false,
      readiness = false,
      stage = "deploy",
    }) => {
      const realRoot = assertWorkspaceRoot(workspace);
      assertContainedPatterns(realRoot, patterns);
      if (action === "check_h2_order") {
        const pathArg =
          targetPath ??
          (artifact && (artifact.includes("/") || artifact.includes("\\") || !project) ? artifact : null);
        if (!pathArg && project) {
          assertWorkspacePath(realRoot, path.join("agent-output", project, artifact ?? "01-requirements.md"), {
            allowMissing: true,
          });
        }
        const res = pathArg
          ? checkH2Order({ filePath: assertWorkspacePath(realRoot, pathArg).realPath, root: realRoot })
          : checkH2Order({ project: project ?? null, artifact: artifact ?? null, root: realRoot });
        return jsonResult(res, res.exitCode !== 0);
      }
      if (action === "format_bicep") {
        const res = formatBicepTree({ projectDir: projectDir ?? "", workspaceRoot: realRoot, check });
        return jsonResult(res, !res.ok);
      }
      if (action === "validate_security_baseline") {
        const resolvedDir = projectDir ? assertWorkspacePath(realRoot, projectDir).realPath : null;
        const resolvedWebApps = publicWebApps.map((p) => assertWorkspacePath(realRoot, p).realPath);
        const res = validateIacSecurityBaseline({ root: realRoot, projectDir: resolvedDir, publicWebApps: resolvedWebApps });
        return jsonResult(res, !res.ok);
      }
      if (action === "validate_policy_precheck") {
        const resolvedPreview = previewPath ? assertWorkspacePath(realRoot, previewPath).realPath : null;
        const resolvedExpected = expectedIdsPath ? assertWorkspacePath(realRoot, expectedIdsPath).realPath : null;
        const resolvedIgnored = ignoredEvidencePath ? assertWorkspacePath(realRoot, ignoredEvidencePath).realPath : null;
        const effPatterns = patterns.length > 0 ? patterns : targetPath ? [assertWorkspacePath(realRoot, targetPath).relativePosix] : [];
        const res = validatePolicyPrechecks({
          root: realRoot,
          patterns: effPatterns,
          strict,
          previewPath: resolvedPreview,
          expectedIdsPath: resolvedExpected,
          ignoredEvidencePath: resolvedIgnored,
          tool,
        });
        return jsonResult(res, !res.ok);
      }
      if (action === "summarize_preview") {
        const inTarget = previewPath || targetPath;
        if (!inTarget) return jsonResult({ ok: false, error: "previewPath or targetPath is required for summarize_preview" }, true);
        try {
          const summary = readPreviewEvidence(
            assertWorkspacePath(realRoot, inTarget).realPath,
            tool,
            expectedIdsPath ? assertWorkspacePath(realRoot, expectedIdsPath).realPath : undefined,
            ignoredEvidencePath ? assertWorkspacePath(realRoot, ignoredEvidencePath).realPath : undefined,
          );
          return jsonResult({ ok: summary.verdict !== "BLOCKED", summary }, summary.verdict === "BLOCKED");
        } catch (err) {
          return jsonResult({ ok: false, error: (err as Error).message }, true);
        }
      }
      if (action === "validate_environment_manifest") {
        const effPatterns = patterns.length > 0 ? patterns : targetPath ? [assertWorkspacePath(realRoot, targetPath).relativePosix] : [];
        const res = validateEnvironmentManifests({ root: realRoot, patterns: effPatterns, redact, quiet: true });
        return jsonResult(res, !res.ok);
      }
      if (action === "validate_avm_pins") {
        const effPatterns = patterns.length > 0 ? patterns : targetPath ? [assertWorkspacePath(realRoot, targetPath).relativePosix] : [];
        const res = await validatePlanAvmPins({ root: realRoot, patterns: effPatterns, mode, allowNetwork });
        return jsonResult(res, !res.ok);
      }
      if (action === "resolve_deployment_inputs") {
        const input = payload ?? (targetPath ? JSON.parse(fs.readFileSync(assertWorkspacePath(realRoot, targetPath).realPath, "utf8")) : null);
        if (!input) return jsonResult({ ok: false, error: "payload or targetPath is required for resolve_deployment_inputs" }, true);
        try {
          const res = resolveDeploymentInputs(input as Record<string, unknown>);
          return jsonResult({ ok: (res.conflicts as unknown[])?.length === 0 && (res.missing as unknown[])?.length === 0, result: res });
        } catch (err) {
          return jsonResult({ ok: false, error: (err as Error).message }, true);
        }
      }
      if (action === "validate_handoff") {
        const res = validateIacHandoffs({ root: realRoot, patterns, skipTreeHash });
        return jsonResult({ ok: res.ok, files: res.files, errors: res.errors, warnings: res.warnings }, !res.ok);
      }
      if (action === "validate_contract") {
        const res = validateIacContracts({ root: realRoot, patterns, readiness, stage });
        return jsonResult({ ok: res.ok, files: res.files, errors: res.errors, warnings: res.warnings }, !res.ok);
      }
      if (action === "validate_contract_consistency") {
        const res = validateIacContractConsistency({ root: realRoot, patterns });
        return jsonResult({ ok: res.ok, files: res.files, errors: res.errors, warnings: res.warnings }, !res.ok);
      }
      const res = validatePolicyPropertyMaps({ root: realRoot, patterns });
      return jsonResult({ ok: res.ok, files: res.files, errors: res.errors, warnings: res.warnings }, !res.ok);
    },
  );

  // 6. apex_catalog — reads bundled AVM index, deprecations, and workflow-graph.json (in-memory cached)
  server.registerTool(
    "apex_catalog",
    {
      description:
        "Query bundled APEX reference catalogs (AVM module index, Azure deprecations, and workflow-graph.json) offline with in-memory caching.",
      inputSchema: z.object({
        action: z.enum(["avm_lookup", "deprecations_check", "workflow_graph"]),
        query: z.string().optional().describe("Substring filter for avm_lookup or deprecations_check."),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ action, query, limit = 25 }) => {
      if (action === "workflow_graph") {
        const filePath = resolveWorkflowGraphFile();
        const graph = readCachedJson(filePath);
        return jsonResult({ ok: true, source: path.basename(filePath), graph });
      }
      if (action === "deprecations_check") {
        const filePath = resolveDataFile("azure-deprecations.json");
        const data = readCachedJson(filePath) as Record<string, unknown>;
        if (!query) return jsonResult({ ok: true, source: path.basename(filePath), data });
        const q = query.toLowerCase();
        const entries = Array.isArray(data)
          ? data
          : Array.isArray(data.deprecations)
            ? data.deprecations
            : Object.entries(data);
        const matches = entries.filter((item) => JSON.stringify(item).toLowerCase().includes(q)).slice(0, limit);
        return jsonResult({ ok: true, query, count: matches.length, matches });
      }
      const filePath = resolveDataFile("avm-module-index.json");
      const index = readCachedJson(filePath) as Record<string, unknown>;
      if (!query) {
        const keys = Object.keys(index);
        return jsonResult({ ok: true, source: path.basename(filePath), topLevelKeys: keys });
      }
      const q = query.toLowerCase();
      const rawEntries = Array.isArray(index.modules)
        ? index.modules
        : Object.entries(index).map(([k, v]) => ({ key: k, value: v }));
      const matches = rawEntries.filter((item) => JSON.stringify(item).toLowerCase().includes(q)).slice(0, limit);
      return jsonResult({ ok: true, query, count: matches.length, matches });
    },
  );

  // 7. apex_governance — gated subprocess wrapper around bundled discover.py / render_cached_governance.py
  server.registerTool(
    "apex_governance",
    {
      description:
        "Invoke bundled Python 3.15 governance discovery (discover.py for discover, offline validate_snapshot, or render_cached_governance.py for render).",
      inputSchema: z
        .object({
          workspace: z.string().describe("Absolute path to the target workspace."),
          action: z.enum(["discover", "validate_snapshot", "render"]),
          args: z
            .array(z.string())
            .optional()
            .describe("Arguments forwarded to discover.py (discover/validate_snapshot) or render_cached_governance.py (render)."),
        })
        .superRefine((value, ctx) => {
          try {
            validateGovernanceArguments(value.action, value.args ?? []);
            const args = value.args ?? [];
            for (let i = 0; i < args.length; i++) {
              if (args[i] === "--project") validateProjectIdentifier(args[++i] ?? "");
              else if (args[i].startsWith("--project=")) validateProjectIdentifier(args[i].slice("--project=".length));
            }
          } catch (err) {
            ctx.addIssue({ code: "custom", message: err instanceof Error ? err.message : String(err) });
          }
        }),
    },
    async ({ workspace, action, args = [] }) => {
      const realRoot = assertWorkspaceRoot(workspace);
      const script = action === "render" ? "render_cached_governance.py" : "discover.py";
      const contained = containedGovernanceArgs(action, args, realRoot);
      const res = runDiscoverPy(contained.args, realRoot, { script });
      if (res.exitCode === 0 && contained.outputPath) assertWorkspacePath(realRoot, contained.outputPath);
      for (const derivedPath of contained.derivedPaths) {
        if (fs.existsSync(derivedPath)) assertWorkspacePath(realRoot, derivedPath);
      }
      const ok = res.exitCode === 0;
      return jsonResult(
        {
          ok,
          action,
          exitCode: res.exitCode,
          status: res.statusLine,
          ...(res.stderr ? { stderr: res.stderr } : {}),
        },
        !ok,
      );
    },
  );

  // 8. apex_health — cross-OS/WSL2 environment, mandatory prerequisites & companion plugin diagnostics
  server.registerTool(
    "apex_health",
    {
      description:
        "Report OS, WSL2 detection, Node 26 LTS version, Python 3.15 + FTS5 availability, az CLI login status, mandatory prerequisite plugins (azure, microsoft-docs), optional companion plugins (apex-diagrams, apex-rfi-rfp, apex-ops), and storage roots.",
      inputSchema: z.object({
        workspace: z.string().optional().describe("Optional absolute workspace path to verify containment and cache path."),
        checkAz: z.boolean().optional().describe("When true, probe local Azure CLI login status (default false for fast offline checks)."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ workspace, checkAz = false }) => {
      const pluginRoot = getPluginRoot();
      const pluginData = getPluginDataDir();
      const privateStateRoot = getPrivateStateRoot();
      const copilotHome = resolveCopilotHome();
      const cacheInfo = ensureRecallCacheVersion(pluginData);
      const python = probePython();
      const nodeParts = process.versions.node.split(".").map(Number);
      const nodeMeetsMin =
        nodeParts[0] > 26 ||
        (nodeParts[0] === 26 && (nodeParts[1] > 13 || (nodeParts[1] === 13 && nodeParts[2] >= 1)));

      const diagramScriptsDir = resolveDiagramScriptsDir(pluginRoot, copilotHome);
      const azureDirs = findInstalledPluginDirs(copilotHome, "azure");
      const msDocsDirs = findInstalledPluginDirs(copilotHome, "microsoft-docs");
      const rfiDirs = [
        ...findInstalledPluginDirs(copilotHome, "apex-rfi-rfp"),
        ...(!isSiblingLivePluginDisabled(copilotHome, pluginRoot, "apex-rfi-rfp")
          ? [
              path.join(pluginRoot, "..", "apex-rfi-rfp"),
              path.join(pluginRoot, "plugins", "apex-rfi-rfp"),
            ].filter((p) => fs.existsSync(path.join(p, "plugin.json")))
          : []),
      ];
      const opsDirs = [
        ...findInstalledPluginDirs(copilotHome, "apex-ops"),
        ...(!isSiblingLivePluginDisabled(copilotHome, pluginRoot, "apex-ops")
          ? [
              path.join(pluginRoot, "..", "apex-ops"),
              path.join(pluginRoot, "plugins", "apex-ops"),
            ].filter((p) => fs.existsSync(path.join(p, "plugin.json")))
          : []),
      ];

      const rfiPluginRoot = rfiDirs[0] ? fs.realpathSync(rfiDirs[0]) : null;
      const opsPluginRoot = opsDirs[0] ? fs.realpathSync(opsDirs[0]) : null;

      const payload: Record<string, unknown> = {
        ok: nodeMeetsMin && python.meetsMinimum && python.fts5Available,
        pluginVersion: SERVER_VERSION,
        platform: process.platform,
        arch: process.arch,
        wsl2: isWsl2(),
        node: { version: process.versions.node, meetsMinimum: nodeMeetsMin, minimum: "26.13.1" },
        python,
        prerequisites: {
          microsoftDocs: {
            required: true,
            installed: msDocsDirs.length > 0,
            installCommand: "copilot plugin install microsoft-docs@awesome-copilot",
            capabilityNote: "Verify active microsoft-learn (microsoft_docs_search) MCP capability in host session.",
          },
          azure: {
            required: true,
            installed: azureDirs.length > 0,
            installCommand: "copilot plugin install azure@awesome-copilot",
            capabilityNote: "Verify active azure MCP capability in host session when live Azure or MCP pricing is needed.",
          },
        },
        companions: {
          apexDiagrams: {
            installed: Boolean(diagramScriptsDir),
            scriptsDir: diagramScriptsDir,
            fallbackDiagramTool: diagramScriptsDir ? "python" : "mermaid",
          },
          apexRfiRfp: {
            installed: Boolean(rfiPluginRoot),
            pluginRoot: rfiPluginRoot,
            scriptsDir: rfiPluginRoot ? path.join(rfiPluginRoot, "skills", "apex-rfi-rfp", "scripts") : null,
          },
          apexOps: {
            installed: Boolean(opsPluginRoot),
            pluginRoot: opsPluginRoot,
          },
        },
        roots: {
          pluginRoot,
          diagramScriptsDir,
          pluginData,
          privateStateRoot,
          recallCacheVersion: cacheInfo.version,
          ...(workspace ? { workspace: assertWorkspaceRoot(workspace), worktreeCache: worktreeCachePath(workspace, pluginData) } : {}),
        },
        ...(checkAz ? { azCli: probeAzCli() } : {}),
        host: { osRelease: os.release() },
      };
      return jsonResult(payload, false);
    },
  );

  return server;
}
