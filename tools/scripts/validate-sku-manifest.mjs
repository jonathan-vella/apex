#!/usr/bin/env node
/**
 * SKU Manifest Validator
 *
 * Validates agent-output/{project}/sku-manifest.json against the
 * sku-manifest-v1 JSON schema plus semantic checks not expressible in
 * JSON Schema 2020-12.
 *
 * Schema-side checks (Ajv 2020-12, hard-fail):
 *   - All fields per tools/schemas/sku-manifest.schema.json
 *
 * Semantic checks (hard-fail unless marked WARN):
 *   1. services[].id is unique within the manifest.
 *   2. revisions[].rev is monotonically increasing starting at 1.
 *   3. current_revision == max(revisions[].rev).
 *   4. services[].last_modified_rev exists in revisions[].rev.
 *   5. environment_overrides keys are subset of top-level environments[].
 *   6. services[].regions[0] vs default_region — INFO only.
 *   7. source ↔ source_step coherence (user-pin → 1; deploy-substitute → 6).
 *   8. stamps[].id unique; stamps[].service_overrides refer to real services[].id.
 *   9. stamps[].environments subset of top-level environments[].
 *      Subscription logical IDs and Azure GUIDs are unique; service/stamp
 *      references must resolve and cannot disagree for the same deployment.
 *  10. Governance allowlist cross-check (when sku_allowlist_snapshot present):
 *      services[].size must match an allowed pattern OR fail.
 *  11. Pricing freshness — WARN when cost_estimated_at > PRICING_TTL_DAYS old.
 *  12. Manifest staleness — WARN when updated_at > MANIFEST_TTL_DAYS old.
 *  13. VNet trigger contract — WARN when a vnet-attached service_name
 *      (loaded from vnet-planning.md's fenced ```yaml``` block under
 *      `## vnet-attached service whitelist`) or a `requires[]` token
 *      in {vnet-integration, private-endpoints} is present but
 *      sibling 00-session-state.json has no decisions.vnet_mode.
 *      Fails hard if vnet-planning.md or the whitelist block is missing.
 *
 * Usage:
 *   node tools/scripts/validate-sku-manifest.mjs
 *   node tools/scripts/validate-sku-manifest.mjs <path-or-glob>
 *   node tools/scripts/validate-sku-manifest.mjs <project>            # resolves to agent-output/<project>/sku-manifest.json
 *   node tools/scripts/validate-sku-manifest.mjs agent-output/<proj>  # directory → sku-manifest.json inside it
 *
 * Tunables (env):
 *   APEX_SKU_PRICING_TTL_DAYS   (default 30)
 *   APEX_SKU_MANIFEST_TTL_DAYS  (default 90)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadValidator } from "./_lib/ajv-validator.mjs";
import { findArtifactFiles } from "./_lib/artifact-index.mjs";
import { Reporter } from "./_lib/reporter.mjs";
import { readJson } from "./_lib/json.mjs";
import { projectDirFromPath, resolveContractPath, resolveSessionStatePath } from "./_lib/project-paths.mjs";
import { loadSchema } from "./_lib/schema-loader.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.APEX_ROOT || process.cwd());

function resolveVnetPlanningRef(root = ROOT) {
  return (
    [
      process.env.APEX_PLUGIN_ROOT && path.join(process.env.APEX_PLUGIN_ROOT, "skills/apex-azure-defaults/references/vnet-planning.md"),
      process.env.APEX_PLUGIN_ROOT && path.join(process.env.APEX_PLUGIN_ROOT, "plugins/apex/skills/apex-azure-defaults/references/vnet-planning.md"),
      process.env.PLUGIN_ROOT && path.join(process.env.PLUGIN_ROOT, "skills/apex-azure-defaults/references/vnet-planning.md"),
      process.env.PLUGIN_ROOT && path.join(process.env.PLUGIN_ROOT, "plugins/apex/skills/apex-azure-defaults/references/vnet-planning.md"),
      path.resolve(HERE, "../../skills/apex-azure-defaults/references/vnet-planning.md"),
      path.resolve(HERE, "../../plugins/apex/skills/apex-azure-defaults/references/vnet-planning.md"),
      path.resolve(HERE, "../../../../plugins/apex/skills/apex-azure-defaults/references/vnet-planning.md"),
      path.join(root, ".github/skills/apex-azure-defaults/references/vnet-planning.md"),
    ].find((p) => p && fs.existsSync(p)) || path.resolve(HERE, "../../skills/apex-azure-defaults/references/vnet-planning.md")
  );
}

const PRICING_TTL_DAYS = Number(process.env.APEX_SKU_PRICING_TTL_DAYS ?? 30);
const MANIFEST_TTL_DAYS = Number(process.env.APEX_SKU_MANIFEST_TTL_DAYS ?? 90);

const VNET_REQUIRES_TOKENS = new Set(["vnet-integration", "private-endpoints"]);

const SOURCE_TO_STEP = {
  "user-pin": "1",
  "observed-current": "1",
  "architect-derived": "2",
  "deploy-substitute": "6",
};

function ageDays(iso, now = new Date()) {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return (now.getTime() - t) / (1000 * 60 * 60 * 24);
}

/**
 * Match a SKU value against a glob-style pattern (case-sensitive).
 * Supports `*` (any chars) and `?` (single char).
 */
function skuMatches(value, pattern) {
  if (!pattern) return false;
  if (value === pattern) return true;
  const re = new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".")}$`,
  );
  return re.test(value);
}

function checkUniqueIds(data, fileRel, r) {
  const seen = new Set();
  for (const svc of data.services ?? []) {
    if (seen.has(svc.id)) r.error(fileRel, `Duplicate services[].id: "${svc.id}"`);
    seen.add(svc.id);
  }
}

function checkRevisions(data, fileRel, r) {
  const revs = (data.revisions ?? []).map((rv) => rv.rev);
  if (revs.length === 0) return;
  if (revs[0] !== 1) r.error(fileRel, `revisions[0].rev must be 1 (got ${revs[0]})`);
  for (let i = 1; i < revs.length; i++) {
    if (revs[i] <= revs[i - 1]) {
      r.error(fileRel, `revisions[${i}].rev (${revs[i]}) must be > revisions[${i - 1}].rev (${revs[i - 1]})`);
    }
  }
  const maxRev = Math.max(...revs);
  if (data.current_revision !== maxRev) {
    r.error(fileRel, `current_revision (${data.current_revision}) must equal max revisions[].rev (${maxRev})`);
  }
  const revSet = new Set(revs);
  for (const svc of data.services ?? []) {
    if (!revSet.has(svc.last_modified_rev)) {
      r.error(fileRel, `services[${svc.id}].last_modified_rev (${svc.last_modified_rev}) not in revisions[]`);
    }
  }
}

function checkEnvOverrides(data, fileRel, r) {
  const envs = new Set(data.environments ?? []);
  for (const svc of data.services ?? []) {
    for (const env of Object.keys(svc.environment_overrides ?? {})) {
      if (!envs.has(env)) {
        r.error(fileRel, `services[${svc.id}].environment_overrides has key "${env}" not in environments[]`);
      }
    }
  }
}

function checkRegionInfo(data, fileRel, r) {
  for (const svc of data.services ?? []) {
    const regions = svc.regions ?? [];
    if (regions.length > 0 && regions[0] !== data.default_region) {
      r.info(
        fileRel,
        `services[${svc.id}].regions[0] = "${regions[0]}" differs from default_region "${data.default_region}" (intentional?)`,
      );
    }
  }
}

function checkSourceStepCoherence(data, fileRel, r) {
  for (const svc of data.services ?? []) {
    const expected = SOURCE_TO_STEP[svc.source];
    if (!expected) continue;
    // architect-derived entries may legitimately be revised at later steps
    // (Planner reconciliation keeps source unchanged); intake observations,
    // user pins and deploy substitutions must match their creation step.
    if (svc.source === "architect-derived") continue;
    if (svc.source_step !== expected) {
      r.error(
        fileRel,
        `services[${svc.id}].source "${svc.source}" but source_step "${svc.source_step}" (expected "${expected}")`,
      );
    }
  }
}

function checkStamps(data, fileRel, r) {
  const stamps = data.stamps ?? [];
  if (stamps.length === 0) return;
  const seenIds = new Set();
  const serviceIds = new Set((data.services ?? []).map((s) => s.id));
  const envs = new Set(data.environments ?? []);
  for (const stamp of stamps) {
    if (seenIds.has(stamp.id)) r.error(fileRel, `Duplicate stamps[].id: "${stamp.id}"`);
    seenIds.add(stamp.id);
    for (const env of stamp.environments ?? []) {
      if (!envs.has(env)) {
        r.error(fileRel, `stamps[${stamp.id}].environments has "${env}" not in environments[]`);
      }
    }
    for (const overrideId of Object.keys(stamp.service_overrides ?? {})) {
      if (!serviceIds.has(overrideId)) {
        r.error(fileRel, `stamps[${stamp.id}].service_overrides references unknown services[].id "${overrideId}"`);
      }
    }
  }
}

function checkSubscriptions(data, fileRel, r) {
  const ids = new Set();
  const azureIds = new Set();
  for (const subscription of data.subscriptions ?? []) {
    if (ids.has(subscription.id)) r.error(fileRel, `Duplicate subscriptions[].id: "${subscription.id}"`);
    ids.add(subscription.id);
    if (subscription.subscription_id) {
      const azureId = subscription.subscription_id.toLowerCase();
      if (azureIds.has(azureId)) {
        r.error(fileRel, `Duplicate subscriptions[].subscription_id: "${subscription.subscription_id}"`);
      }
      azureIds.add(azureId);
    }
  }
  for (const [collection, entries] of [
    ["services", data.services ?? []],
    ["stamps", data.stamps ?? []],
  ]) {
    for (const entry of entries) {
      if (entry.subscription && !ids.has(entry.subscription)) {
        r.error(
          fileRel,
          `${collection}[${entry.id}].subscription references unknown subscriptions[].id "${entry.subscription}"`,
        );
      }
    }
  }
  // Every stamp expands every service; a service attribution is not a filter.
  for (const stamp of data.stamps ?? []) {
    for (const service of data.services ?? []) {
      if (stamp.subscription && service.subscription && stamp.subscription !== service.subscription) {
        r.error(
          fileRel,
          `stamps[${stamp.id}].subscription "${stamp.subscription}" conflicts with services[${service.id}].subscription "${service.subscription}"; omit the service subscription for cross-subscription stamps`,
        );
      }
    }
  }
}

function checkAllowlist(data, fileRel, r) {
  const snapshot = data.sku_allowlist_snapshot;
  if (!snapshot) return;
  const allowed = snapshot.allowed_skus ?? {};
  const denied = snapshot.denied_skus ?? {};
  for (const svc of data.services ?? []) {
    const denyPatterns = denied[svc.service] ?? [];
    for (const pat of denyPatterns) {
      if (skuMatches(svc.size, pat)) {
        r.error(
          fileRel,
          `services[${svc.id}].size "${svc.size}" matches denied SKU pattern "${pat}" for "${svc.service}" (sku_allowlist_snapshot.denied_skus)`,
        );
        break;
      }
    }
    const allowPatterns = allowed[svc.service];
    if (!allowPatterns || allowPatterns.length === 0) continue;
    const ok = allowPatterns.some((p) => skuMatches(svc.size, p));
    if (!ok) {
      r.error(
        fileRel,
        `services[${svc.id}].size "${svc.size}" not in governance allowlist for "${svc.service}" (allowed: ${allowPatterns.join(", ")})`,
      );
    }
  }
}

function checkFreshness(data, fileRel, r, now = new Date()) {
  const manifestAge = ageDays(data.updated_at, now);
  if (manifestAge !== null && manifestAge > MANIFEST_TTL_DAYS) {
    r.warn(
      fileRel,
      `Manifest updated_at is ${manifestAge.toFixed(1)} days old (>${MANIFEST_TTL_DAYS}). Consider refreshing.`,
    );
  }
  for (const svc of data.services ?? []) {
    if (svc.cost_estimate_monthly_usd === undefined) continue;
    const age = ageDays(svc.cost_estimated_at, now);
    if (age === null) {
      r.warn(
        fileRel,
        `services[${svc.id}] has cost_estimate_monthly_usd but no cost_estimated_at — pricing freshness unknown`,
      );
      continue;
    }
    if (age > PRICING_TTL_DAYS) {
      r.warn(
        fileRel,
        `services[${svc.id}].cost_estimated_at is ${age.toFixed(1)} days old (>${PRICING_TTL_DAYS}). Re-run cost-estimate-subagent.`,
      );
    }
  }
}

function checkMdSync(filePath, data, fileRel, r, root = ROOT) {
  // Sibling or project-root .md companion. Required to exist and to declare a Current
  // revision cell matching JSON `current_revision`. The MD is the
  // deterministic output of tools/scripts/render-sku-manifest-md.mjs;
  // any mismatch indicates a stale rendering or hand-edit.
  let mdPath = filePath.replace(/\.json$/, ".md");
  if (!fs.existsSync(mdPath)) {
    const rootMd = path.join(projectDirFromPath(filePath), "sku-manifest.md");
    if (fs.existsSync(rootMd)) mdPath = rootMd;
  }
  const mdRel = path.relative(root, mdPath);
  if (!fs.existsSync(mdPath)) {
    r.error(fileRel, `Companion MD missing: ${mdRel} — run 'node tools/scripts/render-sku-manifest-md.mjs <project>'`);
    return;
  }
  let md;
  try {
    md = fs.readFileSync(mdPath, "utf-8");
  } catch (err) {
    r.error(mdRel, `Failed to read MD companion: ${err.message}`);
    return;
  }
  const m = md.match(/\|\s*Current revision\s*\|\s*`(\d+)`/);
  if (!m) {
    r.error(mdRel, `MD missing 'Current revision' Overview cell — re-render via render-sku-manifest-md.mjs`);
    return;
  }
  const mdRev = Number(m[1]);
  if (mdRev !== data.current_revision) {
    r.error(
      mdRel,
      `MD Current revision (${mdRev}) != JSON current_revision (${data.current_revision}) — re-render via 'node tools/scripts/render-sku-manifest-md.mjs <project>'`,
    );
  }
}

/**
 * Load the vnet-attached service whitelist from the canonical fenced
 * ```yaml``` block in vnet-planning.md (S2-A — single source of truth).
 * Returns a Set of service_name values, or throws if the heading or
 * fence is missing (fail-fast per the implementation plan).
 */
function loadVnetAttachedWhitelist(root = ROOT) {
  const vnetPlanningRef = resolveVnetPlanningRef(root);
  if (!fs.existsSync(vnetPlanningRef)) {
    throw new Error(
      `vnet-planning.md not found at ${path.relative(root, vnetPlanningRef)} — required for vnet-attached service whitelist`,
    );
  }
  const text = fs.readFileSync(vnetPlanningRef, "utf-8");
  const heading = "## vnet-attached service whitelist";
  const idx = text.indexOf(heading);
  if (idx < 0) {
    throw new Error(`vnet-planning.md missing '${heading}' heading — cannot load vnet-attached service whitelist`);
  }
  const rest = text.slice(idx);
  const fence = rest.match(/```ya?ml\n([\s\S]*?)\n```/);
  if (!fence) {
    throw new Error(`vnet-planning.md '${heading}' has no fenced \`\`\`yaml block — cannot load whitelist`);
  }
  const services = new Set();
  for (const line of fence[1].split("\n")) {
    const m = line.match(/^\s*-\s+([A-Za-z0-9_-]+)\s*$/);
    if (m) services.add(m[1]);
  }
  if (services.size === 0) {
    throw new Error(`vnet-planning.md whitelist fenced block parsed but yielded zero entries — check formatting`);
  }
  return services;
}

/**
 * Read decisions.vnet_mode from the project's 00-session-state.json
 * (sibling of the sku-manifest). Returns the value or undefined.
 */
function readVnetMode(manifestPath) {
  const statePath = resolveSessionStatePath(manifestPath);
  if (!fs.existsSync(statePath)) return undefined;
  try {
    const state = JSON.parse(fs.readFileSync(statePath, "utf-8"));
    return state?.decisions?.vnet_mode;
  } catch {
    return undefined;
  }
}

/**
 * Warn when a vnet-attached service_name (or requires[] token) is
 * present and no decisions.vnet_mode is recorded post-Step 2.
 * Templates / fixtures skip this check.
 */
function checkVnetTrigger(filePath, data, fileRel, r, vnetWhitelist) {
  if (!vnetWhitelist) return;
  const services = data.services ?? [];
  const triggered = services.some((svc) => {
    if (vnetWhitelist.has(svc?.service_name)) return true;
    if (Array.isArray(svc?.requires)) {
      return svc.requires.some((token) => VNET_REQUIRES_TOKENS.has(token));
    }
    return false;
  });
  if (!triggered) return;
  const vnetMode = readVnetMode(filePath);
  if (!vnetMode) {
    r.warn(
      fileRel,
      `VNet trigger contract holds (vnet-attached service or requires[] token present) but decisions.vnet_mode is absent — Architect Phase 6b may have been skipped`,
    );
  }
}

function validateFile(filePath, validate, r, vnetWhitelist, root = ROOT) {
  const rel = path.relative(root, filePath).replaceAll("\\", "/");
  let data;
  try {
    data = readJson(filePath);
  } catch (err) {
    r.error(rel, `Failed to parse JSON: ${err.message}`);
    return;
  }

  if (!validate(data)) {
    for (const err of validate.errors ?? []) {
      r.error(rel, `${err.instancePath || "/"} ${err.message}`);
    }
    return;
  }

  // Skip freshness checks on template/fixture files — they would emit
  // perpetual staleness noise as the repo ages. Real per-project
  // manifests under agent-output/ are still freshness-checked.
  const isTemplateOrFixture = /templates\/sku-manifest\.template\.json$|tests\/.+\/sku-manifest\//.test(rel);

  const before = r.errors;
  checkUniqueIds(data, rel, r);
  checkRevisions(data, rel, r);
  checkEnvOverrides(data, rel, r);
  checkRegionInfo(data, rel, r);
  checkSourceStepCoherence(data, rel, r);
  checkStamps(data, rel, r);
  checkSubscriptions(data, rel, r);
  checkAllowlist(data, rel, r);
  if (!isTemplateOrFixture) checkFreshness(data, rel, r);
  if (!isTemplateOrFixture) checkMdSync(filePath, data, rel, r, root);
  if (!isTemplateOrFixture) checkVnetTrigger(filePath, data, rel, r, vnetWhitelist);
  if (r.errors === before) r.ok(rel);
  r.tick();
}

function findManifests(root = ROOT) {
  return findArtifactFiles((file) => /^agent-output\/[^/]+\/(?:contracts\/)?sku-manifest\.json$/.test(file), root).map(
    (file) => path.join(root, file),
  );
}

/**
 * Resolve a CLI arg into a manifest file path. Accepts:
 *   - a direct file path (absolute or relative to repo root)
 *   - a directory containing sku-manifest.json (or contracts/sku-manifest.json)
 *   - a bare project name → agent-output/<project>/(contracts/)?sku-manifest.json
 * Falls back to path.resolve so non-existent inputs surface as "File not found".
 */
function resolveTarget(arg, root = ROOT) {
  const abs = path.resolve(root, arg);
  if (fs.existsSync(abs)) {
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) return resolveContractPath(abs, "sku-manifest.json");
    return abs;
  }
  // Bare project name (no path separator, no .json extension) → agent-output/<arg>/sku-manifest.json
  if (!arg.includes(path.sep) && !arg.includes("/") && !arg.endsWith(".json")) {
    const projectGuess = resolveContractPath(path.join(root, "agent-output", arg), "sku-manifest.json");
    if (fs.existsSync(projectGuess)) return projectGuess;
  }
  return abs;
}

function createSilentReporter() {
  const errorList = [];
  const warningList = [];
  return {
    errors: 0,
    warnings: 0,
    infos: 0,
    checked: 0,
    errorList,
    warningList,
    error(location, msg) {
      errorList.push(msg === undefined ? String(location) : `${location}: ${msg}`);
      this.errors++;
    },
    warn(location, msg) {
      warningList.push(msg === undefined ? String(location) : `${location}: ${msg}`);
      this.warnings++;
    },
    info() {
      this.infos++;
    },
    ok() {},
    tick() {
      this.checked++;
    },
  };
}

export function validateSkuManifests({ root = ROOT, project = null, targetPath = null, quiet = true } = {}) {
  const workspaceRoot = path.resolve(root);
  const r = quiet ? createSilentReporter() : new Reporter("SKU Manifest Validator");
  const validate = loadValidator(loadSchema("sku-manifest.schema.json"));
  let vnetWhitelist;
  try {
    vnetWhitelist = loadVnetAttachedWhitelist(workspaceRoot);
  } catch (err) {
    r.error(path.relative(workspaceRoot, resolveVnetPlanningRef(workspaceRoot)), err.message);
    return {
      ok: false,
      files: [],
      errors: r.errorList ?? [err.message],
      warnings: r.warningList ?? [],
      errorCount: r.errors,
      warningCount: r.warnings,
    };
  }

  let targets;
  if (targetPath) {
    targets = [resolveTarget(targetPath, workspaceRoot)];
  } else if (project) {
    targets = [resolveTarget(project, workspaceRoot)];
  } else {
    targets = findManifests(workspaceRoot);
  }

  for (const t of targets) {
    if (!fs.existsSync(t)) {
      r.error(path.relative(workspaceRoot, t).replaceAll("\\", "/"), "File not found");
      continue;
    }
    validateFile(t, validate, r, vnetWhitelist, workspaceRoot);
  }

  return {
    ok: r.errors === 0,
    files: targets.map((t) => path.relative(workspaceRoot, t).replaceAll("\\", "/")),
    errors: r.errorList ?? [],
    warnings: r.warningList ?? [],
    errorCount: r.errors,
    warningCount: r.warnings,
  };
}

function main() {
  const r = new Reporter("SKU Manifest Validator");
  r.header();

  const validate = loadValidator(loadSchema("sku-manifest.schema.json"));
  let vnetWhitelist;
  try {
    vnetWhitelist = loadVnetAttachedWhitelist(ROOT);
  } catch (err) {
    r.error(path.relative(ROOT, resolveVnetPlanningRef(ROOT)), err.message);
    r.exitOnError();
    return;
  }
  const args = process.argv.slice(2);
  const targets = args.length > 0 ? args.map((a) => resolveTarget(a, ROOT)) : findManifests(ROOT);

  if (targets.length === 0) {
    console.log("  ℹ️  No sku-manifest.json files found under agent-output/ — nothing to validate.");
    r.exitOnError();
    return;
  }

  for (const t of targets) {
    if (!fs.existsSync(t)) {
      r.error(path.relative(ROOT, t), "File not found");
      continue;
    }
    validateFile(t, validate, r, vnetWhitelist, ROOT);
  }

  r.summary();
  r.exitOnError();
}

if (
  !globalThis.__APEX_MCP_BUNDLED__ &&
  process.argv[1] &&
  path.basename(process.argv[1]) === "validate-sku-manifest.mjs" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
