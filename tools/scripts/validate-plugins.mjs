#!/usr/bin/env node
/**
 * Validate the BUILT Agent Plugins 1.0.0 payload (`dist/plugins/`).
 *
 * Checks:
 * - Closed Agent Plugins 1.0.0 manifest schemas (`plugin.json`, `mcp.json`) and `.github/plugin/marketplace.json`
 * - Semver sync across root `package.json`, `marketplace.json`, and `plugins/apex/plugin.json`
 * - Zero `PLUGIN_ROOT` or `PLUGIN_DATA` keys in `mcp.json` server `env`
 * - All 13 consolidated agents present in `plugins/apex/com.github.copilot/agents/` (1 visible `APEX` + 12 hidden unnumbered specialists), each < 30,000 chars
 * - Zero deprecated/Local-only frontmatter (`agents:`, `handoffs:`, `infer:`, `argument-hint:`)
 * - Zero unprefixed `azure-mcp/*` references or retired agent/skill IDs
 * - Adversarial reviews delegated to built-in read-only `rubber-duck`
 * - Zero `com.github.copilot/rules/` directory (Step 0 adjustment: 7 A-class rules folded into portable `skills/`)
 * - All 41 portable skills (`33` auto-loaded domain/engine + `8` user-invocable `/apex-*` workflows) pass `@microsoft/vally@0.20.0` `spec-compliance` + `valid-refs`
 * - Full bundled server closure (`server/dist/{index,launch-azure-mcp}.mjs`, `server/{scripts,data,schemas,docs,python}`), `LICENSE`, `plugins/apex/README.md`, and LF line endings
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runLint } from "@microsoft/vally";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_BUILT = path.join(REPO_ROOT, "dist/plugins");

const PLUGIN_SCHEMA_URL = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const MCP_SCHEMA_URL = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
const ALLOWED_PLUGIN_KEYS = new Set([
  "$schema",
  "name",
  "version",
  "description",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "extensions",
]);
const PLUGIN_NAME_RE = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const MAX_AGENT_CHARS = 30_000;

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export async function validateBuiltPlugins({ builtDir = DEFAULT_BUILT } = {}) {
  const root = path.resolve(builtDir);
  const errors = [];
  const check = (cond, msg) => {
    if (!cond) errors.push(msg);
  };

  check(fs.existsSync(root), `Built plugin directory not found: ${root} (run npm run build:plugins first)`);
  if (errors.length > 0) return { ok: false, errors };

  const rootPkg = readJson(path.join(REPO_ROOT, "package.json"));
  const expectedVersion = rootPkg.version;
  const mcpPkgPath = path.join(REPO_ROOT, "tools/mcp-servers/apex-mcp/package.json");
  if (fs.existsSync(mcpPkgPath)) {
    const mcpPkg = readJson(mcpPkgPath);
    check(mcpPkg.version === expectedVersion, `tools/mcp-servers/apex-mcp/package.json version ${mcpPkg.version} != ${expectedVersion}`);
  }

  // 1. marketplace.json
  const mktPath = path.join(root, ".github/plugin/marketplace.json");
  check(fs.existsSync(mktPath), "Missing .github/plugin/marketplace.json in built payload");
  if (fs.existsSync(mktPath)) {
    const mkt = readJson(mktPath);
    check(mkt.name === "apex-plugins", `Expected marketplace name "apex-plugins", got ${JSON.stringify(mkt.name)}`);
    check(mkt.metadata?.version === expectedVersion, `marketplace.json version ${mkt.metadata?.version} != ${expectedVersion}`);
    check(Array.isArray(mkt.plugins) && mkt.plugins.length === 1, "marketplace.json must expose exactly 1 consolidated plugin (apex)");
    for (const entry of mkt.plugins ?? []) {
      check(entry.name === "apex", `Expected marketplace plugin name "apex", got ${JSON.stringify(entry.name)}`);
      check(entry.version === expectedVersion, `marketplace plugin ${entry.name} version ${entry.version} != ${expectedVersion}`);
      const pDir = path.join(root, entry.source);
      check(fs.existsSync(path.join(pDir, "plugin.json")), `Missing plugin.json for ${entry.name} at ${entry.source}`);
    }
  }

  // 2. Validate plugins/apex/plugin.json against closed Agent Plugins 1.0.0 schema
  for (const pluginName of ["apex"]) {
    const pDir = path.join(root, "plugins", pluginName);
    const pJsonPath = path.join(pDir, "plugin.json");
    if (!fs.existsSync(pJsonPath)) {
      errors.push(`Missing ${pluginName}/plugin.json`);
      continue;
    }
    const pJson = readJson(pJsonPath);
    check(pJson.$schema === PLUGIN_SCHEMA_URL, `${pluginName}/plugin.json $schema must be ${PLUGIN_SCHEMA_URL}`);
    check(pJson.name === pluginName && PLUGIN_NAME_RE.test(pJson.name), `${pluginName}/plugin.json invalid name`);
    check(pJson.version === expectedVersion, `${pluginName}/plugin.json version ${pJson.version} != ${expectedVersion}`);
    for (const key of Object.keys(pJson)) {
      check(ALLOWED_PLUGIN_KEYS.has(key), `${pluginName}/plugin.json has disallowed top-level key: ${key}`);
    }
    check(!fs.existsSync(path.join(pDir, "com.github.copilot/rules")), `${pluginName} must not ship com.github.copilot/rules/ (Step 0 adjustment)`);

    // Validate skills/*/SKILL.md (41 consolidated portable skills: 33 auto-loaded domain/engine + 8 slash workflows)
    const ALLOWED_USER_INVOCABLE_SKILLS = new Set([
      "apex-adapt-archetype",
      "apex-github-operations",
      "apex-health",
      "apex-onboard",
      "apex-resume",
      "apex-rfi-rfp",
      "apex-start",
      "apex-waf-assess",
    ]);
    const skillsDir = path.join(pDir, "skills");
    check(fs.existsSync(skillsDir), `${pluginName} missing skills/ directory`);
    if (fs.existsSync(skillsDir)) {
      const skillDirs = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((e) => e.isDirectory());
      check(skillDirs.length === 41, `Expected 41 portable skills in ${pluginName}/skills/, found ${skillDirs.length}`);
      for (const retiredSkill of [
        "apex-context-management",
        "apex-debug-log-export",
        "apex-workflow-start",
        "apex-golden-principles",
        "apex-unslop",
        "apex-terraform-search-import",
        "apex-terraform-test",
      ]) {
        check(!skillDirs.some((d) => d.name === retiredSkill), `Retired/consolidated skill ${retiredSkill} must not be shipped`);
      }
      for (const sd of skillDirs) {
        const skillMd = path.join(skillsDir, sd.name, "SKILL.md");
        check(fs.existsSync(skillMd), `${pluginName}/skills/${sd.name} missing SKILL.md`);
        if (fs.existsSync(skillMd)) {
          const text = fs.readFileSync(skillMd, "utf8");
          const fmBlock = /^---\n([\s\S]*?)\n---/m.exec(text)?.[1] ?? "";
          const m = /^name:\s*["']?([a-z0-9-]+)["']?\s*$/m.exec(fmBlock);
          check(Boolean(m && m[1] === sd.name), `${pluginName}/skills/${sd.name}/SKILL.md frontmatter name must match directory "${sd.name}"`);
          const invMatch = /^user-invocable:\s*(true|false)\s*$/m.exec(fmBlock);
          check(
            Boolean(invMatch),
            `${pluginName}/skills/${sd.name}/SKILL.md frontmatter must explicitly declare user-invocable: true|false`,
          );
          if (invMatch) {
            const isInvocable = invMatch[1] === "true";
            check(
              isInvocable === ALLOWED_USER_INVOCABLE_SKILLS.has(sd.name),
              `${pluginName}/skills/${sd.name}/SKILL.md user-invocable must be ${ALLOWED_USER_INVOCABLE_SKILLS.has(sd.name)}`,
            );
            if (!isInvocable) {
              check(
                !/^disable-model-invocation:\s*true\s*$/m.test(fmBlock),
                `${pluginName}/skills/${sd.name}/SKILL.md must not set both user-invocable: false and disable-model-invocation: true (unreachable deadlock)`,
              );
            }
          }
        }
      }
    }
  }

  // 3. Validate apex/mcp.json
  const coreDir = path.join(root, "plugins/apex");
  const mcpPath = path.join(coreDir, "mcp.json");
  check(fs.existsSync(mcpPath), "Missing apex/mcp.json");
  if (fs.existsSync(mcpPath)) {
    const mcp = readJson(mcpPath);
    check(mcp.$schema === MCP_SCHEMA_URL, `apex/mcp.json $schema must be ${MCP_SCHEMA_URL}`);
    check(
      JSON.stringify(Object.keys(mcp.mcpServers ?? {}).sort()) === JSON.stringify(["apex-azure-mcp", "apex-mcp"]),
      "apex/mcp.json must declare exactly apex-mcp and apex-azure-mcp",
    );
    for (const [name, cfg] of Object.entries(mcp.mcpServers ?? {})) {
      check(cfg.type === "stdio", `mcp.json server ${name} must use stdio transport`);
      if (cfg.env) {
        check(!("PLUGIN_ROOT" in cfg.env) && !("PLUGIN_DATA" in cfg.env), `mcp.json server ${name} must not declare PLUGIN_ROOT/PLUGIN_DATA in env`);
      }
    }
  }

  // 4. Validate all 13 consolidated agents in apex/com.github.copilot/agents/ (1 visible entry point `apex` + 12 hidden internal agents)
  const agentsDir = path.join(coreDir, "com.github.copilot/agents");
  check(fs.existsSync(agentsDir), "Missing apex/com.github.copilot/agents/");
  if (fs.existsSync(agentsDir)) {
    const agentFiles = fs.readdirSync(agentsDir).filter((f) => f.endsWith(".agent.md")).sort();
    check(agentFiles.length === 13, `Expected 13 consolidated agents (1 visible apex + 12 hidden internal), found ${agentFiles.length}`);
    for (const retired of [
      "01-orchestrator.agent.md",
      "02-requirements.agent.md",
      "03-architect.agent.md",
      "04-design.agent.md",
      "04g-governance.agent.md",
      "05-iac-planner.agent.md",
      "06-codegen.agent.md",
      "07-deploy.agent.md",
      "08-as-built.agent.md",
      "09-diagnose.agent.md",
      "challenger-review-subagent.agent.md",
      "10-challenger.agent.md",
      "11-context-optimizer.agent.md",
      "06b-bicep-codegen.agent.md",
      "06t-terraform-codegen.agent.md",
      "07b-bicep-deploy.agent.md",
      "07t-terraform-deploy.agent.md",
      "bicep-validate-subagent.agent.md",
      "terraform-validate-subagent.agent.md",
      "bicep-whatif-subagent.agent.md",
      "terraform-plan-subagent.agent.md",
    ]) {
      check(!agentFiles.includes(retired), `Retired agent ${retired} must not be shipped`);
    }
    for (const required of [
      "apex.agent.md",
      "requirements.agent.md",
      "architect.agent.md",
      "design.agent.md",
      "governance.agent.md",
      "iac-planner.agent.md",
      "codegen.agent.md",
      "deploy.agent.md",
      "as-built.agent.md",
      "cost-estimate-subagent.agent.md",
      "iac-validate-subagent.agent.md",
      "iac-preview-subagent.agent.md",
      "policy-precheck-subagent.agent.md",
    ]) {
      check(agentFiles.includes(required), `Missing required agent ${required}`);
    }
    for (const f of agentFiles) {
      const full = path.join(agentsDir, f);
      const raw = fs.readFileSync(full, "utf8");
      check(!raw.includes("\r\n"), `Agent ${f} must use LF line endings`);
      check(raw.length < MAX_AGENT_CHARS, `Agent ${f} exceeds ${MAX_AGENT_CHARS} chars (${raw.length})`);
      const fmMatch = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw);
      check(Boolean(fmMatch), `Agent ${f} missing YAML frontmatter`);
      if (fmMatch) {
        const fm = fmMatch[1];
        if (f === "apex.agent.md") {
          check(/^name:\s*APEX\s*$/m.test(fm), "apex.agent.md must declare name: APEX");
          check(/^user-invocable:\s*true\s*$/m.test(fm), "apex.agent.md must declare user-invocable: true");
        } else {
          check(/^user-invocable:\s*false\s*$/m.test(fm), `Internal agent ${f} must declare user-invocable: false`);
          check(!/^disable-model-invocation:\s*true\s*$/m.test(fm), `Internal agent ${f} must not set both user-invocable: false and disable-model-invocation: true (unreachable deadlock)`);
        }
        check(!/^(?:agents|handoffs|infer|argument-hint)\s*:/m.test(fm), `Agent ${f} still contains deprecated frontmatter`);
        check(!/(?<!apex-)azure-mcp\//.test(raw), `Agent ${f} still contains unprefixed azure-mcp/ reference`);
        check(!raw.includes("com.github.copilot/skills/"), `Agent ${f} still contains broken com.github.copilot/skills/ reference`);
        check(!/\(\.\.\/instructions\//.test(fmMatch[2]), `Agent ${f} still contains broken ../instructions/ relative link`);
        check(!/\]\((?:skill|folded)\s+/.test(fmMatch[2]), `Agent ${f} contains malformed (skill/folded ...) markdown link`);
        check(!raw.includes("challenger-review-subagent"), `Agent ${f} still references retired challenger-review-subagent`);
        check(!/(?:bicep|terraform)-(?:validate|whatif|plan)-subagent/.test(raw), `Agent ${f} still references retired track-specific validate/preview subagent`);
        check(!/06[bt]-(?:bicep|terraform)-codegen/.test(raw), `Agent ${f} still references retired 06b/06t codegen agent`);
        check(!/07[bt]-(?:bicep|terraform)-deploy/.test(raw), `Agent ${f} still references retired 07b/07t deploy agent`);
        check(!/apex:(?:0[2-8]|04g)-/i.test(raw), `Agent ${f} still references retired numbered apex: agent ID`);
        check(!/\.github\/skills\/[a-z0-9-]+/i.test(raw), `Agent ${f} references repo-local .github/skills/<skill> (use plugin-relative ../../skills/<skill>/ or apex-mcp / apex_health roots)`);
        check(!/\.github\/data\/[a-z0-9._-]+/i.test(raw), `Agent ${f} references repo-local .github/data/<file> (use apex-mcp tools)`);
        check(!/\b(?:python3?|node|bash|sh)\s+tools\/scripts\//i.test(raw), `Agent ${f} invokes repo-local tools/scripts/ command (use apex-mcp tools)`);
      }
    }
  }

  // 5. Verify folded A-class rules + required bundled server closure + marketplace docs & setup scripts
  const requiredFiles = [
    "README.md",
    "CHANGELOG.md",
    "LICENSE",
    "docs/USER-GUIDE.md",
    "scripts/prereqs.json",
    "scripts/setup-windows.ps1",
    "scripts/setup-macos.sh",
    "scripts/setup-linux.sh",
    "scripts/apex-onboard.mjs",
    "plugins/apex/README.md",
    "plugins/apex/LICENSE",
    "plugins/apex/server/dist/index.mjs",
    "plugins/apex/server/dist/launch-azure-mcp.mjs",
    "plugins/apex/server/scripts/cost-estimate.mjs",
    "plugins/apex/server/scripts/record-review.mjs",
    "plugins/apex/server/scripts/validate-challenger-findings.mjs",
    "plugins/apex/server/scripts/pretool-guard.mjs",
    "plugins/apex/server/scripts/apex-onboard.mjs",
    "plugins/apex/server/scripts/assessment-cost.mjs",
    "plugins/apex/server/scripts/assessment-action-register.mjs",
    "plugins/apex/server/scripts/assessment-waf-scores.mjs",
    "plugins/apex/server/scripts/collect-assessment-cost.mjs",
    "plugins/apex/server/scripts/export-waf-review-csv.mjs",
    "plugins/apex/server/scripts/validate-sku-manifest.mjs",
    "plugins/apex/server/scripts/stamp-sku-manifest-commit.mjs",
    "plugins/apex/server/scripts/validate-avm-module-versions.mjs",
    "plugins/apex/server/scripts/validate-plan-avm-pins.mjs",
    "plugins/apex/server/scripts/render-session-handoff.mjs",
    "plugins/apex/server/scripts/validate-provider-payload.mjs",
    "plugins/apex/server/scripts/validate-environment-manifest.mjs",
    "plugins/apex/server/scripts/resolve-deployment-inputs.mjs",
    "plugins/apex/server/scripts/summarize-deployment-preview.mjs",
    "plugins/apex/server/scripts/validate-policy-precheck.mjs",
    "plugins/apex/server/scripts/validate-iac-security-baseline.mjs",
    "plugins/apex/com.github.copilot/hooks/hooks.json",
    "plugins/apex/skills/apex-start/SKILL.md",
    "plugins/apex/skills/apex-resume/SKILL.md",
    "plugins/apex/skills/apex-health/SKILL.md",
    "plugins/apex/skills/apex-onboard/SKILL.md",
    "plugins/apex/skills/apex-waf-assess/SKILL.md",
    "plugins/apex/server/data/avm-module-index.json",
    "plugins/apex/server/data/azure-deprecations.json",
    "plugins/apex/server/data/alz-corp-policy-baseline.json.gz",
    "plugins/apex/server/data/workflow-graph.json",
    "plugins/apex/server/python/apex_recall/__main__.py",
    "plugins/apex/server/python/discover.py",
    "plugins/apex/server/python/collect_mg_baseline.py",
    "plugins/apex/server/python/collect-assessment-evidence.py",
    "plugins/apex/server/python/render-assessment-charts.py",
    "plugins/apex/server/python/render-assessment-action-register.py",
    "plugins/apex/server/python/validate-assessment-diagram.py",
    "actions/governance-baseline/action.yml",
    "actions/governance-baseline/scripts/collect_mg_baseline.py",
    "actions/governance-baseline/scripts/discover.py",
    "actions/governance-baseline/scripts/render_governance.py",
    "actions/governance-baseline/scripts/governance_baseline.py",
    "actions/governance-baseline/schemas/governance-baseline.schema.json",
    "actions/governance-baseline/schemas/governance-constraints.schema.json",
    "plugins/apex/skills/apex-python-diagrams/SKILL.md",
    "plugins/apex/skills/apex-rfi-rfp/SKILL.md",
    "plugins/apex/skills/apex-azure-deploy/scripts/run-sql.ps1",
    "plugins/apex/skills/apex-azure-artifacts/references/rules/azure-artifacts.instructions.md",
    "plugins/apex/skills/apex-azure-artifacts/references/rules/sku-manifest.instructions.md",
    "plugins/apex/skills/apex-azure-governance-discovery/references/rules/governance-discovery.instructions.md",
    "plugins/apex/skills/apex-iac-common/references/rules/iac-plan-best-practices.instructions.md",
    "plugins/apex/skills/apex-iac-common/references/rules/azure-yaml.instructions.md",
    "plugins/apex/skills/apex-azure-bicep-patterns/references/rules/iac-bicep-best-practices.instructions.md",
    "plugins/apex/skills/apex-terraform-patterns/references/rules/iac-terraform-best-practices.instructions.md",
    "plugins/apex/skills/apex-azure-defaults/references/canonical-defaults.md",
    "plugins/apex/skills/apex-azure-defaults/references/rubber-duck-review-contract.md",
    "plugins/apex/skills/apex-workflow-engine/references/user-question-forms.md",
    "plugins/apex/skills/apex-azure-governance-discovery/references/governance-discovery-reference.md",
  ];
  for (const rel of requiredFiles) {
    const full = path.join(root, rel);
    check(fs.existsSync(full), `Missing required built payload file: ${rel}`);
    if (
      fs.existsSync(full) &&
      (rel.endsWith(".mjs") || rel.endsWith(".json") || rel.endsWith(".md") || path.basename(rel) === "LICENSE")
    ) {
      check(!fs.readFileSync(full, "utf8").includes("\r\n"), `Built file must use LF line endings: ${rel}`);
    }
  }

  // 6. Validate com.github.copilot/hooks/hooks.json structure
  const hooksPath = path.join(coreDir, "com.github.copilot/hooks/hooks.json");
  if (fs.existsSync(hooksPath)) {
    const hooks = readJson(hooksPath);
    check(hooks.version === 1, "hooks.json must declare version: 1");
    check(Array.isArray(hooks.hooks?.preToolUse) && hooks.hooks.preToolUse.length > 0, "hooks.json must declare hooks.preToolUse[]");
    const entry = hooks.hooks?.preToolUse?.[0];
    if (entry) {
      for (const field of ["bash", "powershell", "windows", "osx", "linux"]) {
        check(typeof entry[field] === "string" && entry[field].includes("${PLUGIN_ROOT}"), `hooks.json preToolUse[0] must declare ${field} with \${PLUGIN_ROOT}`);
      }
    }
  }

  // 6b. Validate reusable governance-baseline composite action pins & LF endings
  const govActionPath = path.join(root, "actions/governance-baseline/action.yml");
  if (fs.existsSync(govActionPath)) {
    const actionYml = fs.readFileSync(govActionPath, "utf8");
    check(!actionYml.includes("\r\n"), "actions/governance-baseline/action.yml must use LF line endings");
    for (const m of actionYml.matchAll(/uses:\s+([^\s#]+)/g)) {
      const ref = m[1];
      check(/@[0-9a-f]{40}$/i.test(ref), `actions/governance-baseline/action.yml must pin action by 40-char SHA: ${ref}`);
    }
  }

  // 7. Validate scripts/prereqs.json stays synced with package.json, pyproject.toml, and setup script defaults
  const prereqsPath = path.join(root, "scripts/prereqs.json");
  if (fs.existsSync(prereqsPath)) {
    const prereqs = readJson(prereqsPath);
    const engineNode = (rootPkg.engines?.node || "").replace(/^>=\s*/, "");
    check(prereqs.node === engineNode, `scripts/prereqs.json node (${prereqs.node}) != package.json engines.node (${engineNode})`);

    const pyprojPath = path.join(REPO_ROOT, "tools/apex-recall/pyproject.toml");
    if (fs.existsSync(pyprojPath)) {
      const pyMatch = /requires-python\s*=\s*"\s*>=\s*([0-9]+\.[0-9]+)(?:\.[0-9]+)?"/.exec(fs.readFileSync(pyprojPath, "utf8"));
      if (pyMatch) {
        check(
          prereqs.python.startsWith(`${pyMatch[1]}.`),
          `scripts/prereqs.json python (${prereqs.python}) does not match pyproject.toml requires-python (>=${pyMatch[1]})`,
        );
      }
    }

    const ps1 = fs.readFileSync(path.join(root, "scripts/setup-windows.ps1"), "utf8");
    check(!ps1.includes("\r\n"), "scripts/setup-windows.ps1 must use LF line endings");
    for (const [varName, key] of [
      ["MinNode", "node"],
      ["MinPython", "python"],
      ["MinCopilotCli", "copilotCli"],
      ["MinAzureCli", "azureCli"],
      ["MinBicep", "bicep"],
      ["MinTerraform", "terraform"],
      ["MinLefthook", "lefthook"],
    ]) {
      check(
        new RegExp(`\\$${varName}\\s*=\\s*"${prereqs[key].replaceAll(".", "\\.")}"`).test(ps1),
        `scripts/setup-windows.ps1 $${varName} out of sync with prereqs.json (${prereqs[key]})`,
      );
    }

    for (const shRel of ["scripts/setup-macos.sh", "scripts/setup-linux.sh"]) {
      const sh = fs.readFileSync(path.join(root, shRel), "utf8");
      check(!sh.includes("\r\n"), `${shRel} must use LF line endings`);
      for (const [varName, key] of [
        ["MIN_NODE", "node"],
        ["MIN_PYTHON", "python"],
        ["MIN_COPILOT_CLI", "copilotCli"],
        ["MIN_AZURE_CLI", "azureCli"],
        ["MIN_BICEP", "bicep"],
        ["MIN_TERRAFORM", "terraform"],
        ["MIN_LEFTHOOK", "lefthook"],
      ]) {
        check(
          new RegExp(`^${varName}="${prereqs[key].replaceAll(".", "\\.")}"$`, "m").test(sh),
          `${shRel} ${varName} out of sync with prereqs.json (${prereqs[key]})`,
        );
      }
    }
  }

  // 8. Validate relative links & hygiene across agents, SKILL.md, and folded rules
  const mdLinkRe = /\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  const headingSlugCache = new Map();
  const githubSlug = (text) =>
    text
      .trim()
      .toLowerCase()
      .replace(/`([^`]*)`/g, "$1")
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .replace(/ /g, "-");
  const getHeadingSlugs = (mdFile) => {
    if (headingSlugCache.has(mdFile)) return headingSlugCache.get(mdFile);
    const slugs = new Set();
    const counts = new Map();
    let inFence = false;
    for (const line of fs.readFileSync(mdFile, "utf8").split(/\r?\n/)) {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const hm = /^#{1,6}\s+(.+?)\s*#*$/.exec(line);
      if (!hm) continue;
      const base = githubSlug(hm[1]);
      const n = counts.get(base) ?? 0;
      counts.set(base, n + 1);
      slugs.add(n === 0 ? base : `${base}-${n}`);
    }
    headingSlugCache.set(mdFile, slugs);
    return slugs;
  };

  const checkRelativeLinks = (filePath, label, { filterTarget = null } = {}) => {
    const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*```/.test(lines[i])) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      for (const m of lines[i].matchAll(mdLinkRe)) {
        const target = m[2];
        if (/^(?:https?:|mailto:|mdc:|#|javascript:)/i.test(target)) continue;
        if (filterTarget && !filterTarget(target)) continue;
        const hashIdx = target.indexOf("#");
        const clean = (hashIdx >= 0 ? target.slice(0, hashIdx) : target).split("?")[0];
        const fragment = hashIdx >= 0 ? target.slice(hashIdx + 1).toLowerCase() : null;
        if (!clean || clean.includes("{") || clean.includes("<") || clean.includes("$")) continue;
        const resolved = path.resolve(path.dirname(filePath), clean);
        const exists = fs.existsSync(resolved);
        check(exists, `Broken relative link in ${label}:${i + 1} -> ${target}`);
        if (exists && fragment && resolved.endsWith(".md") && fs.statSync(resolved).isFile()) {
          check(
            getHeadingSlugs(resolved).has(fragment),
            `Broken anchor fragment in ${label}:${i + 1} -> ${target}`,
          );
        }
      }
    }
  };

  if (fs.existsSync(agentsDir)) {
    for (const f of fs.readdirSync(agentsDir).filter((x) => x.endsWith(".agent.md"))) {
      checkRelativeLinks(path.join(agentsDir, f), `agents/${f}`);
    }
  }

  const apexSkillsDir = path.join(coreDir, "skills");
  if (fs.existsSync(apexSkillsDir)) {
    const walkSkillsMd = (dir, out = []) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walkSkillsMd(p, out);
        else if (e.name.endsWith(".md")) out.push(p);
      }
      return out;
    };
    // The 3 hashed review-contract files are pinned by validate-challenger-findings.mjs SHA checks.
    const HASHED_REVIEW_CONTRACTS = new Set([
      "skills/apex-azure-defaults/references/one-shot-review.md",
      "skills/apex-azure-defaults/references/adversarial-checklists.md",
      "skills/apex-azure-defaults/references/adversarial-review-protocol.md",
    ]);
    const RETIRED_SKILL_AGENT_RE =
      /\b(?:01-Orchestrator|02-Requirements|03-Architect|04-Design|04g-Governance|05-IaC Planner|06b-Bicep CodeGen|06t-Terraform CodeGen|07b-Bicep Deploy|07t-Terraform Deploy|08-As-Built|09-Diagnose|10-Challenger|11-Context Optimizer|challenger-review-subagent|(?:bicep|terraform)-(?:validate|whatif|plan)-subagent|0[1-9][bgst]?-[a-z-]+\.agent\.md)\b/i;
    const BARE_APEX_RECALL_RE =
      /\bapex-recall\s+(?:init|status|show|handoff|decide|decisions|finding|checkpoint|transition|start-step|complete-step|review-audit|policy-source|check-gate|recover-state|sync-readme|import-legacy)\b/;
    const HYBRID_MCP_BASH_RE =
      /(?:apex_session\([^)\n]*\)[ \t]+(?:[<a-zA-Z0-9_{]|--)|\b\|[ \t]*apex_session\b|\bapex_session\([^)\n]*\)[ \t]*\|)/;
    const PIPE_TO_SHELL_RE =
      /\b(?:curl|wget)\b[^\n|]*\|[ \t]*(?:sudo[ \t]+)?(?:ba)?sh\b|\biwr\b[^\n|]*\|[ \t]*iex\b/i;
    const INLINE_SKILL_PATH_RE =
      /`(?:\$\{?PLUGIN_ROOT\}?\/)?(skills\/apex-[a-z0-9-]+\/[A-Za-z0-9._/-]+)`/g;
    for (const f of walkSkillsMd(apexSkillsDir)) {
      const rel = path.relative(coreDir, f).replaceAll("\\", "/");
      const raw = fs.readFileSync(f, "utf8");
      check(!/(?<!apex-)azure-mcp\/[a-z0-9_*-]+|\bmcp_azure_mcp_[a-z0-9_-]+\b/.test(raw), `Skill file ${rel} still contains unprefixed azure-mcp/ or mcp_azure_mcp_ reference`);
      if (!HASHED_REVIEW_CONTRACTS.has(rel)) {
        check(!/\b(?:python3?|node|bash|sh)\s+\.github\/skills\//i.test(raw), `Skill file ${rel} invokes repo-local .github/skills/ script (use apex-mcp tool or $PLUGIN_ROOT/skills/...)`);
        check(!/\b(?:python3?|node|bash|sh)\s+tools\/scripts\//i.test(raw), `Skill file ${rel} invokes repo-local tools/scripts/ command (use apex-mcp tool or $PLUGIN_ROOT/server/...)`);
        check(!RETIRED_SKILL_AGENT_RE.test(raw), `Skill file ${rel} still references retired numbered/track agent ID`);
        check(!BARE_APEX_RECALL_RE.test(raw), `Skill file ${rel} still invokes bare apex-recall CLI (use apex_session)`);
        check(!HYBRID_MCP_BASH_RE.test(raw), `Skill file ${rel} mixes apex_session(...) with trailing CLI tokens or shell pipes (use native JSON MCP arguments)`);
        check(!PIPE_TO_SHELL_RE.test(raw), `Skill file ${rel} contains pipe-to-shell install command (curl/wget | sh or iwr | iex)`);
        if (path.basename(f) === "SKILL.md") {
          for (const im of raw.matchAll(INLINE_SKILL_PATH_RE)) {
            const subRel = im[1].replace(/\/+$/, "");
            check(
              fs.existsSync(path.join(coreDir, subRel)),
              `Broken inline plugin skill path in ${rel} -> ${im[0]}`,
            );
          }
        }
        if (!rel.startsWith("skills/apex-python-diagrams/")) {
          check(!/\.github\/(?:skills|instructions|agents)\//.test(raw), `Skill file ${rel} still references repo-local .github/(skills|instructions|agents)/ path`);
        }
        const isOutputTemplate = /^skills\/[^/]+\/templates\/(?!README\.md$).+\.md$/i.test(rel);
        if (isOutputTemplate) {
          // Validate output-template links against a representative consumer layout (`<workspace>/agent-output/<project>/<file>.md`).
          // Generated project outputs live at depth 2 inside the consumer workspace; plugin-internal relative links are dead there.
          const lines = raw.split(/\r?\n/);
          let inFence = false;
          const virtualWorkspace = path.resolve(root, "__consumer_workspace__");
          const virtualOutputDir = path.join(virtualWorkspace, "agent-output", "sample-project");
          for (let i = 0; i < lines.length; i++) {
            if (/^\s*```/.test(lines[i])) {
              inFence = !inFence;
              continue;
            }
            if (inFence) continue;
            for (const m of lines[i].matchAll(mdLinkRe)) {
              const target = m[2];
              if (/^(?:https?:|mailto:|mdc:|#|javascript:)/i.test(target)) continue;
              const clean = (target.includes("#") ? target.slice(0, target.indexOf("#")) : target).split("?")[0];
              if (!clean) continue;
              const normalizedTarget = clean.replace(/\{[^}]+\}/g, "sample-slug").replace(/<[^>]+>/g, "sample-slug");
              check(
                !normalizedTarget.startsWith("/"),
                `Output template ${rel}:${i + 1} uses root-relative link ${target} (invalid in consumer agent-output/<project>/)`,
              );
              const resolvedConsumer = path.resolve(virtualOutputDir, normalizedTarget);
              const relFromWorkspace = path.relative(virtualWorkspace, resolvedConsumer).replaceAll("\\", "/");
              const staysInWorkspace = !relFromWorkspace.startsWith("..") && !path.isAbsolute(relFromWorkspace);
              const targetsConsumerPath =
                relFromWorkspace === "agent-output/sample-project" ||
                relFromWorkspace.startsWith("agent-output/sample-project/") ||
                relFromWorkspace === "infra" ||
                relFromWorkspace.startsWith("infra/");
              check(
                staysInWorkspace && targetsConsumerPath,
                `Output template ${rel}:${i + 1} contains plugin-internal or escaping relative link -> ${target}`,
              );
            }
          }
        } else {
          checkRelativeLinks(f, rel);
        }
      }
    }

    // Ensure zero unit test files or Python bytecode caches leaked into built payload
    const walkPayloadAll = (dir, out = []) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          check(e.name !== "__pycache__", `Built payload contains __pycache__ directory: ${path.relative(root, p)}`);
          walkPayloadAll(p, out);
        } else {
          out.push(p);
        }
      }
      return out;
    };
    for (const p of walkPayloadAll(root)) {
      const base = path.basename(p);
      check(!/\.(?:pyc|pyo)$/i.test(base), `Built payload contains Python bytecode file: ${path.relative(root, p)}`);
      check(!/^test_.*\.py$/i.test(base), `Built payload contains Python unit test file: ${path.relative(root, p)}`);
    }
    // Every folded A-class rule in references/rules/*.instructions.md must be referenced by its owning SKILL.md
    for (const sd of fs.readdirSync(apexSkillsDir, { withFileTypes: true }).filter((e) => e.isDirectory())) {
      const rulesDir = path.join(apexSkillsDir, sd.name, "references", "rules");
      if (!fs.existsSync(rulesDir)) continue;
      const skillText = fs.readFileSync(path.join(apexSkillsDir, sd.name, "SKILL.md"), "utf8");
      for (const rf of fs.readdirSync(rulesDir).filter((x) => x.endsWith(".instructions.md"))) {
        check(
          skillText.includes(rf),
          `Owning skill skills/${sd.name}/SKILL.md must reference folded rule references/rules/${rf}`,
        );
      }
    }

    // 9. Run @microsoft/vally Agent Skills spec-compliance & valid-refs gate (matches github/awesome-copilot CI)
    const vallyRes = await runLint({ rootPath: coreDir });
    check(
      Array.isArray(vallyRes.discoveryErrors) && vallyRes.discoveryErrors.length === 0,
      `@microsoft/vally reported discovery errors: ${JSON.stringify(vallyRes.discoveryErrors)}`,
    );
    check(
      Array.isArray(vallyRes.skillResults) && vallyRes.skillResults.length === 41,
      `Expected @microsoft/vally to evaluate 41 skills in plugins/apex, got ${vallyRes.skillResults?.length ?? 0}`,
    );
    for (const sr of vallyRes.skillResults ?? []) {
      if (!sr.passed) {
        const failing = (sr.graderResults ?? [])
          .filter((g) => !g.passed)
          .map((g) => `${g.name}: ${g.details?.[0]?.evidence ?? g.evidence}`)
          .join("; ");
        errors.push(`@microsoft/vally failed for skill ${sr.skill?.name ?? "<unknown>"}: ${failing}`);
      }
    }
    for (const rf of vallyRes.referenceFindings ?? []) {
      errors.push(`@microsoft/vally reference finding: ${JSON.stringify(rf)}`);
    }
    check(vallyRes.passed === true, "@microsoft/vally runLint did not pass cleanly on built plugins/apex");
  }

  return { ok: errors.length === 0, errors };
}

if (!globalThis.__APEX_MCP_BUNDLED__ && process.argv[1] && path.basename(process.argv[1]) === "validate-plugins.mjs" && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await validateBuiltPlugins();
  if (!result.ok) {
    for (const err of result.errors) console.error(`FAIL: ${err}`);
    process.exit(1);
  }
  console.log("validate:plugins passed cleanly on built payload (dist/plugins/).");
}
