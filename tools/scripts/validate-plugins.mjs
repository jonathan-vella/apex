#!/usr/bin/env node
/**
 * Validate the BUILT Agent Plugins 1.1.0 payload (`dist/plugins/`).
 *
 * Checks:
 * - Official closed Agent Plugins 1.1.0 schemas (`plugin.json`, `mcp.json`, `hooks.json`)
 * - Semver sync across root `package.json`, `marketplace.json`, and `plugins/apex/plugin.json`
 * - Zero `PLUGIN_ROOT` or `PLUGIN_DATA` keys in `mcp.json` server `env`
 * - All 13 consolidated agents present in `plugins/apex/com.github.copilot/agents/` (1 visible `APEX` + 12 hidden unnumbered specialists), each < 30,000 chars
 * - Zero deprecated/Local-only frontmatter (`agents:`, `handoffs:`, `infer:`, `argument-hint:`)
 * - Zero unprefixed `azure-mcp/*` references or retired agent/skill IDs
 * - Adversarial reviews delegated to built-in read-only `rubber-duck`
 * - Zero `com.github.copilot/rules/` directory (Step 0 adjustment: 7 A-class rules folded into portable `skills/`)
 * - All 18 portable skills across the four packages pass `@microsoft/vally@0.20.0` `spec-compliance` + `valid-refs`
 * - Full bundled server closure (`server/dist/index.mjs`, `server/{scripts,data,schemas,docs,python}`), `LICENSE`, `plugins/apex/README.md`, and LF line endings
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runLint } from "@microsoft/vally";
import Ajv2020 from "ajv/dist/2020.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_BUILT = path.join(REPO_ROOT, "dist/plugins");

const PLUGIN_SCHEMA_URL = "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json";
const MCP_SCHEMA_URL = "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json";
const HOOKS_SCHEMA_URL = "https://agent-plugins.org/schemas/1.1.0/hooks.schema.json";
const AGENT_PLUGINS_SCHEMA_DIR = path.join(REPO_ROOT, "tools/schemas/agent-plugins/1.1.0");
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
  const schemaAjv = new Ajv2020({ allErrors: true, strict: false });
  const schemaValidators = Object.fromEntries(
    ["plugin", "mcp", "hooks"].map((name) => {
      const schema = readJson(path.join(AGENT_PLUGINS_SCHEMA_DIR, `${name}.schema.json`));
      return [name, schemaAjv.compile(schema)];
    }),
  );
  const schemaCheck = (validator, value, label) => {
    const valid = validator(value);
    if (!valid) {
      errors.push(`${label} failed Agent Plugins 1.1 schema validation: ${schemaAjv.errorsText(validator.errors)}`);
    }
    return valid;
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

  const EXPECTED_MARKETPLACE_PLUGINS = {
    apex: {
      expectedSkillCount: 14,
      userInvocable: new Set(["apex-health", "apex-onboard", "apex-resume", "apex-start", "apex-waf-assess"]),
    },
    "apex-diagrams": {
      expectedSkillCount: 1,
      userInvocable: new Set(),
    },
    "apex-rfi-rfp": {
      expectedSkillCount: 1,
      userInvocable: new Set(["apex-rfi-rfp"]),
    },
    "apex-ops": {
      expectedSkillCount: 2,
      userInvocable: new Set(["apex-adapt-archetype", "apex-github-operations"]),
    },
  };
  const MAX_CORE_PLUGIN_BYTES = 6_500_000;

  // 1. marketplace.json
  const mktPath = path.join(root, ".github/plugin/marketplace.json");
  check(fs.existsSync(mktPath), "Missing .github/plugin/marketplace.json in built payload");
  if (fs.existsSync(mktPath)) {
    const mkt = readJson(mktPath);
    check(mkt.name === "apex-plugins", `Expected marketplace name "apex-plugins", got ${JSON.stringify(mkt.name)}`);
    check(mkt.metadata?.version === expectedVersion, `marketplace.json version ${mkt.metadata?.version} != ${expectedVersion}`);
    const actualNames = (mkt.plugins ?? []).map((p) => p.name);
    check(
      JSON.stringify(actualNames) === JSON.stringify(Object.keys(EXPECTED_MARKETPLACE_PLUGINS)),
      `marketplace.json must expose exact plugins ${JSON.stringify(Object.keys(EXPECTED_MARKETPLACE_PLUGINS))}, got ${JSON.stringify(actualNames)}`,
    );
    for (const entry of mkt.plugins ?? []) {
      check(entry.version === expectedVersion, `marketplace plugin ${entry.name} version ${entry.version} != ${expectedVersion}`);
      const pDir = path.join(root, entry.source);
      check(fs.existsSync(path.join(pDir, "plugin.json")), `Missing plugin.json for ${entry.name} at ${entry.source}`);
    }
  }

  // 2. Validate all 4 plugins/*/plugin.json manifests & skill trees against the official Agent Plugins 1.1.0 schema
  for (const [pluginName, spec] of Object.entries(EXPECTED_MARKETPLACE_PLUGINS)) {
    const pDir = path.join(root, "plugins", pluginName);
    const pJsonPath = path.join(pDir, "plugin.json");
    if (!fs.existsSync(pJsonPath)) {
      errors.push(`Missing ${pluginName}/plugin.json`);
      continue;
    }
    const pJson = readJson(pJsonPath);
    check(pJson.$schema === PLUGIN_SCHEMA_URL, `${pluginName}/plugin.json $schema must be ${PLUGIN_SCHEMA_URL}`);
    schemaCheck(schemaValidators.plugin, pJson, `${pluginName}/plugin.json`);
    check(pJson.name === pluginName && PLUGIN_NAME_RE.test(pJson.name), `${pluginName}/plugin.json invalid name`);
    check(pJson.version === expectedVersion, `${pluginName}/plugin.json version ${pJson.version} != ${expectedVersion}`);
    check(!fs.existsSync(path.join(pDir, "com.github.copilot/rules")), `${pluginName} must not ship com.github.copilot/rules/ (Step 0 adjustment)`);

    const skillsDir = path.join(pDir, "skills");
    check(fs.existsSync(skillsDir), `${pluginName} missing skills/ directory`);
    if (fs.existsSync(skillsDir)) {
      const skillDirs = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((e) => e.isDirectory());
      check(
        skillDirs.length === spec.expectedSkillCount,
        `Expected ${spec.expectedSkillCount} portable skills in ${pluginName}/skills/, found ${skillDirs.length}`,
      );
      for (const retiredSkill of [
        "apex-context-management",
        "apex-debug-log-export",
        "apex-workflow-start",
        "apex-golden-principles",
        "apex-unslop",
        "apex-terraform-search-import",
        "apex-terraform-test",
        "apex-microsoft-docs",
        "apex-microsoft-foundry",
        "apex-discover-skills",
      ]) {
        check(!skillDirs.some((d) => d.name === retiredSkill), `Retired/upstream skill ${retiredSkill} must not be shipped in ${pluginName}`);
      }
      for (const sd of skillDirs) {
        const skillMd = path.join(skillsDir, sd.name, "SKILL.md");
        check(fs.existsSync(skillMd), `${pluginName}/skills/${sd.name} missing SKILL.md`);
        if (fs.existsSync(skillMd)) {
          const text = fs.readFileSync(skillMd, "utf8");
          const fmBlock = /^---\n([\s\S]*?)\n---/m.exec(text)?.[1] ?? "";
          const m = /^name:\s*["']?([a-z0-9-]+)["']?\s*$/m.exec(fmBlock);
          check(Boolean(m && m[1] === sd.name), `${pluginName}/skills/${sd.name}/SKILL.md frontmatter name must match directory "${sd.name}"`);
          check(
            !/^\s*author:\s*["']?(?:microsoft|microsoftdocs)["']?\s*$/im.test(fmBlock),
            `${pluginName}/skills/${sd.name}/SKILL.md must not ship upstream Microsoft/microsoftdocs copied skill metadata`,
          );
          const invMatch = /^user-invocable:\s*(true|false)\s*$/m.exec(fmBlock);
          check(
            Boolean(invMatch),
            `${pluginName}/skills/${sd.name}/SKILL.md frontmatter must explicitly declare user-invocable: true|false`,
          );
          if (invMatch) {
            const isInvocable = invMatch[1] === "true";
            check(
              isInvocable === spec.userInvocable.has(sd.name),
              `${pluginName}/skills/${sd.name}/SKILL.md user-invocable must be ${spec.userInvocable.has(sd.name)}`,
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

  // 3. Validate apex/mcp.json (offline apex-mcp ONLY; zero apex-azure-mcp) & core size budget
  const coreDir = path.join(root, "plugins/apex");
  let coreBytes = 0;
  const walkSize = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walkSize(p);
      else if (e.isFile()) coreBytes += fs.statSync(p).size;
    }
  };
  if (fs.existsSync(coreDir)) {
    walkSize(coreDir);
    check(
      coreBytes <= MAX_CORE_PLUGIN_BYTES,
      `plugins/apex exceeds ${MAX_CORE_PLUGIN_BYTES} bytes (${coreBytes} bytes)`,
    );
  }
  const mcpPath = path.join(coreDir, "mcp.json");
  check(fs.existsSync(mcpPath), "Missing apex/mcp.json");
  if (fs.existsSync(mcpPath)) {
    const mcp = readJson(mcpPath);
    check(mcp.$schema === MCP_SCHEMA_URL, `apex/mcp.json $schema must be ${MCP_SCHEMA_URL}`);
    schemaCheck(schemaValidators.mcp, mcp, "apex/mcp.json");
    check(
      JSON.stringify(Object.keys(mcp.mcpServers ?? {}).sort()) === JSON.stringify(["apex-mcp"]),
      "apex/mcp.json must declare strictly apex-mcp (zero background npx Azure MCP launcher)",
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
        check(!raw.includes("apex-azure-mcp"), `Agent ${f} still references retired apex-azure-mcp server`);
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
    "plugins/apex/hooks.json",
    "plugins/apex/com.github.copilot/hooks/hooks.json",
    "plugins/apex/skills/apex-start/SKILL.md",
    "plugins/apex/skills/apex-resume/SKILL.md",
    "plugins/apex/skills/apex-health/SKILL.md",
    "plugins/apex/skills/apex-onboard/SKILL.md",
    "plugins/apex/skills/apex-waf-assess/SKILL.md",
    "plugins/apex/skills/apex-mermaid/SKILL.md",
    "plugins/apex/server/data/avm-module-index.json",
    "plugins/apex/server/data/azure-deprecations.json",
    "plugins/apex/server/data/alz-corp-policy-baseline.json.gz",
    "plugins/apex/server/data/workflow-graph.json",
    "plugins/apex/server/data/register-tool-closure.json",
    "plugins/apex/server/data/register-tool-compatibility.json",
    "plugins/apex/server/python/apex_recall/__main__.py",
    "plugins/apex/server/python/diagram_io.py",
    "plugins/apex/server/python/collect-assessment-evidence.py",
    "plugins/apex/server/python/render-assessment-charts.py",
    "plugins/apex/server/python/render-assessment-action-register.py",
    "plugins/apex/server/python/validate-assessment-diagram.py",
    "plugins/apex/skills/apex-azure-governance-discovery/scripts/discover.py",
    "plugins/apex/skills/apex-azure-governance-discovery/scripts/collect_mg_baseline.py",
    "actions/governance-baseline/action.yml",
    "actions/governance-baseline/scripts/collect_mg_baseline.py",
    "actions/governance-baseline/scripts/discover.py",
    "actions/governance-baseline/scripts/render_governance.py",
    "actions/governance-baseline/scripts/governance_baseline.py",
    "actions/governance-baseline/schemas/governance-baseline.schema.json",
    "actions/governance-baseline/schemas/governance-constraints.schema.json",
    "plugins/apex-diagrams/README.md",
    "plugins/apex-diagrams/LICENSE",
    "plugins/apex-diagrams/skills/apex-python-diagrams/SKILL.md",
    "plugins/apex-rfi-rfp/README.md",
    "plugins/apex-rfi-rfp/LICENSE",
    "plugins/apex-rfi-rfp/skills/apex-rfi-rfp/SKILL.md",
    "plugins/apex-rfi-rfp/server/scripts/cost-estimate.mjs",
    "plugins/apex-rfi-rfp/server/data/azure-deprecations.json",
    "plugins/apex-ops/README.md",
    "plugins/apex-ops/LICENSE",
    "plugins/apex-ops/skills/apex-github-operations/SKILL.md",
    "plugins/apex-ops/skills/apex-adapt-archetype/SKILL.md",
    "plugins/apex/skills/apex-azure-artifacts/references/assessment-cost-contract.md",
    "plugins/apex/skills/apex-azure-artifacts/references/sku-availability.md",
    "plugins/apex/skills/apex-iac-common/references/infraops-preflight.md",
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

  // 5b. Ensure published marketplace docs contain zero stale references to the 23 retired upstream skill folders
  const retiredUpstreamSkillRe =
    /\bapex-(?:azure-(?:aigateway|cloud-migrate|compliance|compute|cost-optimization|deploy|diagnostics|kubernetes|kusto|prepare|quotas|rbac|reliability|resources|storage|upgrade|validate)|entra-(?:agent-id|app-registration)|microsoft-(?:docs|foundry)|discover-skills|airunway-aks-setup)\b/;
  for (const docRel of ["README.md", "docs/USER-GUIDE.md", "plugins/apex/README.md"]) {
    const docFull = path.join(root, docRel);
    if (fs.existsSync(docFull)) {
      const m = retiredUpstreamSkillRe.exec(fs.readFileSync(docFull, "utf8"));
      check(!m, `Published doc ${docRel} still references retired upstream skill '${m?.[0] ?? ""}'`);
    }
  }

  // 6. Validate root hooks.json against the Agent Plugins 1.1.0 schema and portable semantics
  const legacyHooksPath = path.join(coreDir, "com.github.copilot/hooks/hooks.json");
  check(fs.existsSync(legacyHooksPath), "Missing Copilot App compatibility hook bridge");
  if (fs.existsSync(legacyHooksPath)) {
    const legacyHooks = readJson(legacyHooksPath);
    check(legacyHooks.version === 1, "Copilot App compatibility hook must declare version: 1");
    const legacyHandlers = legacyHooks.hooks?.preToolUse;
    check(
      Array.isArray(legacyHandlers) && legacyHandlers.length === 1,
      "Copilot App compatibility hook must declare exactly one preToolUse handler",
    );
    const legacyEntry = legacyHandlers?.[0];
    for (const field of ["bash", "powershell", "windows", "osx", "linux"]) {
      check(
        typeof legacyEntry?.[field] === "string" && legacyEntry[field].includes("${PLUGIN_ROOT}"),
        `Copilot App compatibility hook must declare ${field} with \${PLUGIN_ROOT}`,
      );
    }
  }
  const hooksPath = path.join(coreDir, "hooks.json");
  if (fs.existsSync(hooksPath)) {
    const hooks = readJson(hooksPath);
    check(hooks.$schema === HOOKS_SCHEMA_URL, `apex/hooks.json $schema must be ${HOOKS_SCHEMA_URL}`);
    schemaCheck(schemaValidators.hooks, hooks, "apex/hooks.json");
    const handlers = hooks.hooks?.PreToolUse;
    check(Array.isArray(handlers) && handlers.length === 1, "hooks.json must declare exactly one portable hooks.PreToolUse handler");
    const entry = handlers?.[0];
    check(entry?.command === "node", 'hooks.json PreToolUse[0].command must be "node"');
    check(
      Array.isArray(entry?.args) &&
        entry.args.length === 1 &&
        entry.args[0] === "${PLUGIN_ROOT}/server/scripts/pretool-guard.mjs",
      "hooks.json PreToolUse[0].args must launch the bundled pretool-guard.mjs through ${PLUGIN_ROOT}",
    );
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

  // 8b. Validate skills across ALL 4 plugins, enforce zero apex-azure-mcp in active files, and run @microsoft/vally on all 4 plugins
  const walkSkillsMd = (dir, out = []) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walkSkillsMd(p, out);
      else if (e.name.endsWith(".md")) out.push(p);
    }
    return out;
  };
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

  for (const [pluginName, spec] of Object.entries(EXPECTED_MARKETPLACE_PLUGINS)) {
    const pDir = path.join(root, "plugins", pluginName);
    const pSkillsDir = path.join(pDir, "skills");
    if (!fs.existsSync(pSkillsDir)) continue;

    for (const f of walkSkillsMd(pSkillsDir)) {
      const rel = path.relative(pDir, f).replaceAll("\\", "/");
      const label = `${pluginName}/${rel}`;
      const raw = fs.readFileSync(f, "utf8");
      check(!raw.includes("apex-azure-mcp"), `Skill file ${label} still references retired apex-azure-mcp`);
      check(
        !/(?<!apex-)azure-mcp\/[a-z0-9_*-]+|\bmcp_azure[-_]mcp_[a-z0-9_-]+\b/.test(raw),
        `Skill file ${label} still contains azure-mcp/ or mcp_azure_mcp_ reference`,
      );
      if (!(pluginName === "apex" && HASHED_REVIEW_CONTRACTS.has(rel))) {
        check(!/\b(?:python3?|node|bash|sh)\s+\.github\/skills\//i.test(raw), `Skill file ${label} invokes repo-local .github/skills/ script`);
        check(!/\b(?:python3?|node|bash|sh)\s+tools\/scripts\//i.test(raw), `Skill file ${label} invokes repo-local tools/scripts/ command`);
        check(!RETIRED_SKILL_AGENT_RE.test(raw), `Skill file ${label} still references retired numbered/track agent ID`);
        check(!BARE_APEX_RECALL_RE.test(raw), `Skill file ${label} still invokes bare apex-recall CLI (use apex_session)`);
        check(!HYBRID_MCP_BASH_RE.test(raw), `Skill file ${label} mixes apex_session(...) with trailing CLI tokens or shell pipes`);
        check(!PIPE_TO_SHELL_RE.test(raw), `Skill file ${label} contains pipe-to-shell install command`);
        if (path.basename(f) === "SKILL.md") {
          for (const im of raw.matchAll(INLINE_SKILL_PATH_RE)) {
            const subRel = im[1].replace(/\/+$/, "");
            check(
              fs.existsSync(path.join(pDir, subRel)),
              `Broken inline plugin skill path in ${label} -> ${im[0]}`,
            );
          }
        }
        if (!rel.startsWith("skills/apex-python-diagrams/")) {
          check(!/\.github\/(?:skills|instructions|agents)\//.test(raw), `Skill file ${label} still references repo-local .github/(skills|instructions|agents)/ path`);
        }
        const isOutputTemplate = /^skills\/[^/]+\/templates\/(?!README\.md$).+\.md$/i.test(rel);
        if (isOutputTemplate) {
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
                `Output template ${label}:${i + 1} uses root-relative link ${target}`,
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
                `Output template ${label}:${i + 1} contains plugin-internal or escaping relative link -> ${target}`,
              );
            }
          }
        } else {
          checkRelativeLinks(f, label);
        }
      }
    }

    // Every folded A-class rule in references/rules/*.instructions.md must be referenced by its owning SKILL.md
    for (const sd of fs.readdirSync(pSkillsDir, { withFileTypes: true }).filter((e) => e.isDirectory())) {
      const rulesDir = path.join(pSkillsDir, sd.name, "references", "rules");
      if (!fs.existsSync(rulesDir)) continue;
      const skillText = fs.readFileSync(path.join(pSkillsDir, sd.name, "SKILL.md"), "utf8");
      for (const rf of fs.readdirSync(rulesDir).filter((x) => x.endsWith(".instructions.md"))) {
        check(
          skillText.includes(rf),
          `Owning skill ${pluginName}/skills/${sd.name}/SKILL.md must reference folded rule references/rules/${rf}`,
        );
      }
    }

    // 9. Run @microsoft/vally Agent Skills spec-compliance & valid-refs gate on each built plugin
    const vallyRes = await runLint({ rootPath: pDir });
    check(
      Array.isArray(vallyRes.discoveryErrors) && vallyRes.discoveryErrors.length === 0,
      `@microsoft/vally reported discovery errors for ${pluginName}: ${JSON.stringify(vallyRes.discoveryErrors)}`,
    );
    check(
      Array.isArray(vallyRes.skillResults) && vallyRes.skillResults.length === spec.expectedSkillCount,
      `Expected @microsoft/vally to evaluate ${spec.expectedSkillCount} skills in plugins/${pluginName}, got ${vallyRes.skillResults?.length ?? 0}`,
    );
    for (const sr of vallyRes.skillResults ?? []) {
      if (!sr.passed) {
        const failing = (sr.graderResults ?? [])
          .filter((g) => !g.passed)
          .map((g) => `${g.name}: ${g.details?.[0]?.evidence ?? g.evidence}`)
          .join("; ");
        errors.push(`@microsoft/vally failed for ${pluginName} skill ${sr.skill?.name ?? "<unknown>"}: ${failing}`);
      }
    }
    for (const rf of vallyRes.referenceFindings ?? []) {
      errors.push(`@microsoft/vally reference finding in ${pluginName}: ${JSON.stringify(rf)}`);
    }
    check(vallyRes.passed === true, `@microsoft/vally runLint did not pass cleanly on built plugins/${pluginName}`);
  }

  // Ensure zero unit test files, Python bytecode caches, or active apex-azure-mcp strings leaked into built payload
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
    const relRoot = path.relative(root, p).replaceAll("\\", "/");
    const base = path.basename(p);
    check(!/\.(?:pyc|pyo)$/i.test(base), `Built payload contains Python bytecode file: ${relRoot}`);
    check(!/^test_.*\.py$/i.test(base), `Built payload contains Python unit test file: ${relRoot}`);
    if (
      relRoot !== "CHANGELOG.md" &&
      /\.(?:md|json|mjs|js|ts|py|sh|ps1|yml|yaml)$/i.test(base)
    ) {
      check(
        !fs.readFileSync(p, "utf8").includes("apex-azure-mcp"),
        `Built payload file still contains retired apex-azure-mcp reference: ${relRoot}`,
      );
    }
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
