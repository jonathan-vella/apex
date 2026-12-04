#!/usr/bin/env node
/**
 * Deterministic Agent Plugins 1.0.0 builder for APEX (`apex-core` and `apex-rfi-rfp`).
 *
 * Builds `dist/plugins/` with:
 * - `.github/plugin/marketplace.json`
 * - `plugins/apex-core/` (manifests, 21 cleaned agents, 37 runtime skills incl. apex-python-diagrams +
 *   7 folded A-class rules + decoupled B-class refs, bundled `apex-mcp` & `launch-azure-mcp.mjs`,
 *   runtime data, schemas, and Python 3.15 `apex_recall` + `discover.py`)
 * - `plugins/apex-rfi-rfp/` (manifest + `apex-rfi-rfp` skill with fixed `APEX_DATA_DIR` script)
 * - `dist/plugins.sha256` (deterministic tree hash)
 *
 * Normalizes all text files to LF so Windows and Linux builds produce identical digests.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const LEGACY_ROOT = path.join(REPO_ROOT, "apex-legacy");
const MCP_ROOT = path.join(REPO_ROOT, "tools/mcp-servers/apex-mcp");
const DEFAULT_OUT = path.join(REPO_ROOT, "dist/plugins");

const EXCLUDED_SKILLS = new Set([
  "apex-agent-authoring",
  "apex-vendor-prompting",
]);

const TEXT_EXTENSIONS = new Set([
  ".md",
  ".json",
  ".mjs",
  ".js",
  ".ts",
  ".py",
  ".sh",
  ".ps1",
  ".yml",
  ".yaml",
  ".csv",
  ".txt",
  ".bicep",
  ".tf",
  ".tfvars",
  ".sql",
  ".svg",
]);

const RETIRED_AGENTS = new Set([
  "challenger-review-subagent.agent.md",
  "09-diagnose.agent.md",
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
]);

// Per-agent apex-mcp tool grants (least privilege; reviews delegate to built-in read-only rubber-duck)
const AGENT_MCP_TOOLS = {
  apex: ["apex-mcp/apex_session", "apex-mcp/apex_review", "apex-mcp/apex_requirements", "apex-mcp/apex_catalog", "apex-mcp/apex_health"],
  "02-requirements": ["apex-mcp/apex_session", "apex-mcp/apex_requirements", "apex-mcp/apex_review", "apex-mcp/apex_iac", "apex-mcp/apex_catalog"],
  "03-architect": ["apex-mcp/apex_session", "apex-mcp/apex_review", "apex-mcp/apex_cost", "apex-mcp/apex_iac", "apex-mcp/apex_catalog"],
  "04-design": ["apex-mcp/apex_session", "apex-mcp/apex_review", "apex-mcp/apex_iac", "apex-mcp/apex_catalog"],
  "04g-governance": ["apex-mcp/apex_session", "apex-mcp/apex_governance", "apex-mcp/apex_review", "apex-mcp/apex_cost", "apex-mcp/apex_iac"],
  "05-iac-planner": ["apex-mcp/apex_session", "apex-mcp/apex_review", "apex-mcp/apex_cost", "apex-mcp/apex_iac", "apex-mcp/apex_catalog"],
  "06-codegen": ["apex-mcp/apex_session", "apex-mcp/apex_iac", "apex-mcp/apex_catalog"],
  "07-deploy": ["apex-mcp/apex_session", "apex-mcp/apex_iac", "apex-mcp/apex_health"],
  "08-as-built": ["apex-mcp/apex_session", "apex-mcp/apex_iac", "apex-mcp/apex_catalog"],
  "cost-estimate-subagent": ["apex-mcp/apex_cost", "apex-mcp/apex_catalog"],
  "iac-preview-subagent": ["apex-mcp/apex_iac"],
  "iac-validate-subagent": ["apex-mcp/apex_iac", "apex-mcp/apex_catalog"],
  "policy-precheck-subagent": ["apex-mcp/apex_governance", "apex-mcp/apex_iac"],
};

// Step 0 adjustment: fold the 7 A-class runtime rules into their owning portable skills/
const FOLDED_A_CLASS_RULES = [
  { src: "azure-artifacts.instructions.md", skill: "apex-azure-artifacts" },
  { src: "sku-manifest.instructions.md", skill: "apex-azure-artifacts" },
  { src: "governance-discovery.instructions.md", skill: "apex-azure-governance-discovery" },
  { src: "iac-plan-best-practices.instructions.md", skill: "apex-iac-common" },
  { src: "azure-yaml.instructions.md", skill: "apex-iac-common" },
  { src: "iac-bicep-best-practices.instructions.md", skill: "apex-azure-bicep-patterns" },
  { src: "iac-terraform-best-practices.instructions.md", skill: "apex-terraform-patterns" },
];

// Phase 0 decoupling: move runtime-referenced B-class reference docs into owning skills/
const DECOUPLED_B_CLASS_REFS = [
  { src: "references/iac-security-baseline.md", skill: "apex-azure-defaults" },
  { src: "references/iac-cost-monitoring.md", skill: "apex-azure-defaults" },
  { src: "references/iac-policy-compliance.md", skill: "apex-iac-common" },
  { src: "agent-operating-frame.instructions.md", skill: "apex-workflow-engine" },
  { src: "lesson-collection.instructions.md", skill: "apex-workflow-engine" },
];

const SUBAGENT_STEMS = [
  "cost-estimate-subagent",
  "iac-preview-subagent",
  "iac-validate-subagent",
  "policy-precheck-subagent",
];

function isTextFile(filePath) {
  return TEXT_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function writeNormalized(destPath, content) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  if (typeof content === "string") {
    fs.writeFileSync(destPath, content.replace(/\r\n/g, "\n"), "utf8");
  } else {
    fs.writeFileSync(destPath, content);
  }
}

function copyFileNormalized(srcPath, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  if (isTextFile(srcPath)) {
    const text = fs.readFileSync(srcPath, "utf8");
    fs.writeFileSync(destPath, text.replace(/\r\n/g, "\n"), "utf8");
  } else {
    fs.copyFileSync(srcPath, destPath);
  }
}

function copyDirNormalized(srcDir, destDir, { excludeDirs = new Set(["__pycache__", ".pytest_cache", ".venv", "node_modules", ".snapshots"]), excludeFiles = new Set() } = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) {
      if (excludeDirs.has(entry.name)) continue;
      copyDirNormalized(path.join(srcDir, entry.name), path.join(destDir, entry.name), { excludeDirs, excludeFiles });
    } else if (entry.isFile()) {
      if (excludeFiles.has(entry.name) || entry.name.endsWith(".pyc")) continue;
      copyFileNormalized(path.join(srcDir, entry.name), path.join(destDir, entry.name));
    }
  }
}

/**
 * Clean agent frontmatter & body for Agent Plugins 1.0.0:
 * - Strip deprecated/Local-only frontmatter (`agents:`, `handoffs:`, `infer:`, `argument-hint:`).
 * - Replace `azure-mcp/*` with `apex-azure-mcp/*`.
 * - Add per-agent `apex-mcp/<tool>` grants (never on challenger-review-subagent).
 * - Rewrite relative `../instructions/...` and `../skills/...` links to portable plugin references.
 * - Qualify subagent delegation references with `apex-core:<subagent>` note where appropriate.
 */
function transformAgentMarkdown(raw, stem) {
  const text = raw.replace(/\r\n/g, "\n");
  const fmMatch = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!fmMatch) throw new Error(`Agent ${stem} is missing YAML frontmatter`);
  const rawFm = fmMatch[1];
  let body = fmMatch[2];

  // Parse frontmatter lines, stripping multi-line deprecated blocks (`agents:`, `handoffs:`) and single-line (`infer:`, `argument-hint:`)
  const lines = rawFm.split("\n");
  const keptLines = [];
  let skippingBlock = false;
  let collectingTools = false;
  let toolsRaw = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (skippingBlock) {
      if (/^[ \t]+/.test(line) || line.trim() === "") continue;
      skippingBlock = false;
    }
    if (collectingTools) {
      toolsRaw += " " + line.trim();
      if (line.includes("]")) {
        collectingTools = false;
        keptLines.push(rewriteToolsLine(toolsRaw, stem));
      }
      continue;
    }
    if (/^(?:agents|handoffs)\s*:/.test(line)) {
      skippingBlock = true;
      continue;
    }
    if (/^(?:infer|argument-hint)\s*:/.test(line)) {
      continue;
    }
    if (/^name\s*:/.test(line) && stem === "apex") {
      keptLines.push("name: APEX");
      continue;
    }
    if (/^user-invocable\s*:/.test(line)) {
      keptLines.push(stem === "apex" ? "user-invocable: true" : "user-invocable: false");
      continue;
    }
    if (/^tools\s*:/.test(line)) {
      if (line.includes("[") && line.includes("]")) {
        keptLines.push(rewriteToolsLine(line.trim(), stem));
        continue;
      }
      // Handle `tools:` followed by `[...]` on the next line(s)
      collectingTools = true;
      toolsRaw = line.trim();
      continue;
    }
    keptLines.push(line);
  }
  if (!keptLines.some((l) => /^user-invocable\s*:/.test(l))) {
    keptLines.push(stem === "apex" ? "user-invocable: true" : "user-invocable: false");
  }

  // Rewrite body references for Agent Plugins 1.0.0 portability and consolidated agents
  body = body
    .replace(/# 01-Orchestrator\b/g, "# APEX")
    .replace(/\b01-Orchestrator\b/g, "APEX")
    .replace(/\b01-orchestrator\b/g, "apex")
    .replace(/challenger-review-subagent/g, "rubber-duck")
    .replace(/bicep-validate-subagent|terraform-validate-subagent/g, "iac-validate-subagent")
    .replace(/bicep-whatif-subagent|terraform-plan-subagent/g, "iac-preview-subagent")
    .replace(/06b-bicep-codegen|06t-terraform-codegen/g, "06-codegen")
    .replace(/06b-Bicep CodeGen|06t-Terraform CodeGen/g, "06-CodeGen")
    .replace(/07b-bicep-deploy|07t-terraform-deploy/g, "07-deploy")
    .replace(/07b-Bicep Deploy|07t-Terraform Deploy/g, "07-Deploy")
    .replace(/10-challenger|10-Challenger/g, "rubber-duck")
    .replace(/azure-mcp\//g, "apex-azure-mcp/")
    .replace(/\(\.\.\/\.\.\/instructions\/references\/([^)]+)\)/g, "(skill reference `$1`)")
    .replace(/\(\.\.\/instructions\/references\/([^)]+)\)/g, "(skill reference `$1`)")
    .replace(/\(\.\.\/\.\.\/instructions\/([^)]+)\)/g, "(folded plugin skill rule `$1`)")
    .replace(/\(\.\.\/instructions\/([^)]+)\)/g, "(folded plugin skill rule `$1`)")
    .replace(/\(\.\.\/skills\/([^)]+)\)/g, "(skill `$1`)")
    .replace(/\(\.\.\/\.\.\/skills\/([^)]+)\)/g, "(skill `$1`)")
    .replace(/\.github\/instructions\/references\//g, "skills/apex-azure-defaults/references/")
    .replace(/\.github\/instructions\//g, "folded skill rule ")
    .replace(/com\.github\.copilot\/skills\//g, "skills/")
    .replace(/Run in the VS Code Copilot harness/gi, "Run in a compatible Copilot host (VS Code, Copilot CLI, or Copilot App)");

  body = body
    .replace(
      "a status-200 multi-band response that\n  omits `tierMinimumUnits` (`missing_tier_metadata`)",
      "a status-200 multi-band response that\n  omits `tierMinimumUnits` (`missing_tier_metadata`), an unpaged (<100-row) status-200 response whose exact single non-hourly meter omits `tierMinimumUnits` (`single_non_hourly_missing_tier_metadata`)",
    )
    .replace(
      "Use at most 20 MCP calls.",
      'Use at most 20 MCP calls (`budget_tier: "standard"` default), or up to 60 total shared requests when the preflight-bound request explicitly declares `budget_tier: "portfolio"` with owner authorization.',
    )
    .replace(
      "The same ceiling includes direct-API HTTP requests and pagination: MCP calls plus direct requests must not exceed 20.",
      'The same ceiling includes direct-API HTTP requests and pagination: MCP calls plus direct requests must not exceed the request\'s declared ceiling (20 for `"standard"`, 60 for `"portfolio"`).',
    )
    .replace(
      "Finishing all required evidence on request 20 is within budget; exhaustion blocks only when more requests are needed.",
      "Finishing all required evidence on the ceiling request (20 for standard, 60 for portfolio) is within budget; exhaustion blocks only when more requests are needed.",
    )
    .replace("mcp_calls_used: {used}/20", "mcp_calls_used: {used}/{20|60}");

  // Add concise plugin tool note for non-read-only agents using apex-mcp
  const mcpTools = AGENT_MCP_TOOLS[stem] ?? [];
  if (mcpTools.length > 0 && !body.includes("## Plugin Runtime")) {
    const delegateNote =
      stem === "apex"
        ? " Delegate to internal specialist agents via `task` using their qualified plugin IDs (`apex:02-requirements`, `apex:03-architect`, `apex:04-design`, `apex:04g-governance`, `apex:05-iac-planner`, `apex:06-codegen`, `apex:07-deploy`, `apex:08-as-built`, `apex:cost-estimate-subagent`, `apex:iac-validate-subagent`, `apex:iac-preview-subagent`, `apex:policy-precheck-subagent`)."
        : SUBAGENT_STEMS.some((s) => body.includes(s))
          ? " When delegating to APEX subagents via `task`, use the qualified plugin agent ID `apex:<subagent-id>`."
          : "";
    const reviewNote = body.includes("rubber-duck")
      ? ' When dispatching `rubber-duck`, require raw JSON with `overall_assessment` in `["APPROVED","NEEDS_REVISION","BLOCKED"]` and finding `severity` in `["must_fix","should_fix","suggestion"]`, and record results via `apex_review(action="record")`.'
      : "";
    const costNote =
      stem === "cost-estimate-subagent"
        ? ' Prefer `apex_cost` (`preflight`, `reserve_query`, `issue_query`, `capture_response`, `fetch_fallback`, `publish`, `validate_estimate`) over raw shell helpers.'
        : "";
    body =
      `\n> **Plugin runtime:** Prefer \`apex-mcp\` tools (${mcpTools.map((t) => `\`${t}\``).join(", ")}) over bare \`apex-recall\` or \`tools/scripts/\` shell commands, passing the absolute \`workspace\` path.${delegateNote}${reviewNote}${costNote}\n` +
      body;
  }

  return `---\n${keptLines.join("\n")}\n---\n${body}`;
}

function rewriteToolsLine(toolsLine, stem) {
  const m = /tools\s*:\s*\[([^\]]*)\]/.exec(toolsLine);
  if (!m) return toolsLine;
  const items = m[1]
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => s.replace(/^["']azure-mcp\/\*["']$/, '"apex-azure-mcp/*"'));

  const extra = AGENT_MCP_TOOLS[stem] ?? [];
  if (extra.length > 0 && !items.includes('"apex-mcp/*"')) {
    items.push('"apex-mcp/*"');
  }
  return `tools: [${items.join(", ")}]`;
}

function patchSkillScripts(pluginOut) {
  // Phase 0 item 0.6: fix hardcoded parents[4] in audit_pursuit_skus_and_rates.py
  const rfiScript = path.join(pluginOut, "skills/apex-rfi-rfp/scripts/audit_pursuit_skus_and_rates.py");
  if (fs.existsSync(rfiScript)) {
    let text = fs.readFileSync(rfiScript, "utf8");
    text = text.replace(
      'DEFAULT_DEPRECATIONS_FILE = Path(__file__).resolve().parents[4] / ".github" / "data" / "azure-deprecations.json"',
      'DEFAULT_DEPRECATIONS_FILE = Path(os.environ.get("APEX_DATA_DIR", str(Path(__file__).resolve().parents[3] / "server" / "data"))) / "azure-deprecations.json"',
    );
    if (!text.includes("\nimport os\n")) {
      text = text.replace("import json\n", "import json\nimport os\n");
    }
    writeNormalized(rfiScript, text);
  }

  // Phase 0 item 0.6: fix cwd-relative DEFAULT_OUT in generate_alz_baseline.py
  const govScript = path.join(pluginOut, "skills/apex-azure-governance-discovery/scripts/generate_alz_baseline.py");
  if (fs.existsSync(govScript)) {
    let text = fs.readFileSync(govScript, "utf8");
    text = text.replace(
      'DEFAULT_OUT = Path(".github/data/alz-corp-policy-baseline.json.gz")',
      'DEFAULT_OUT = Path(os.environ.get("APEX_DATA_DIR", ".github/data")) / "alz-corp-policy-baseline.json.gz"',
    );
    if (!text.includes("\nimport os\n")) {
      text = text.replace("import io\n", "import io\nimport os\n");
    }
    writeNormalized(govScript, text);
  }

  // Phase 1 item 1.2: pair run-sql.ps1 alongside run-sql.sh in apex-azure-deploy
  const runSqlPs1 = path.join(REPO_ROOT, "tools/scripts/run-sql.ps1");
  const deployScriptsDir = path.join(pluginOut, "skills/apex-azure-deploy/scripts");
  if (fs.existsSync(runSqlPs1) && fs.existsSync(deployScriptsDir)) {
    copyFileNormalized(runSqlPs1, path.join(deployScriptsDir, "run-sql.ps1"));
  }

  // Authorize single_non_hourly_missing_tier_metadata fallback (already enforced by fetch-retail-price-evidence.mjs)
  // and document plugin-mode event capture in pricing-guidance.md
  const pricingGuidance = path.join(pluginOut, "skills/apex-azure-defaults/references/pricing-guidance.md");
  if (fs.existsSync(pricingGuidance)) {
    let text = fs.readFileSync(pricingGuidance, "utf8");
    text = text.replace(
      "a status-200\n`pricing_get` response returned multiple rate rows for a tiered meter with `tierMinimumUnits` stripped\n(`kind: \"missing_tier_metadata\"`),",
      "a status-200\n`pricing_get` response returned multiple rate rows for a tiered meter with `tierMinimumUnits` stripped\n(`kind: \"missing_tier_metadata\"`), an unpaged (<100-row) status-200 `pricing_get` response returned a single exact\nnon-hourly meter omitting `tierMinimumUnits` (`kind: \"single_non_hourly_missing_tier_metadata\"`, requiring explicit\n`productName`, `skuName`, and `meterName` in the narrow fallback query),",
    );
    text = text.replace(
      "For `kind: \"missing_tier_metadata\"`, record the status-200 `pricing_get` attempt (using either `query` or raw `parameters`)\nwhose `results.prices` contains multiple rate rows for that meter without `tierMinimumUnits`; a single service/product-level\nMCP query may authorize narrowed direct-API `missing_tier_metadata` lookups for any multi-band meter present in that response.",
      "For `kind: \"missing_tier_metadata\"`, record the status-200 `pricing_get` attempt (using either `query` or raw `parameters`)\nwhose `results.prices` contains multiple rate rows for that meter without `tierMinimumUnits`; a single service/product-level\nMCP query may authorize narrowed direct-API `missing_tier_metadata` lookups for any multi-band meter present in that response.\nFor `kind: \"single_non_hourly_missing_tier_metadata\"`, record the unpaged (<100 rows) status-200 `pricing_get` attempt\ncontaining 1 exact matching non-hourly meter row without `tierMinimumUnits` (e.g., Container Apps `1 Second`, `1 GiB Second`, `1M`);\na single service/product-level MCP capture may authorize narrowed direct-API lookups specifying exact `productName`, `skuName`, and `meterName`.\nIn installed plugin mode, capture inline MCP responses with `apex_cost(action=\"capture_response\")` (or `node \"$APEX_PLUGIN_ROOT/server/scripts/cost-estimate.mjs\" capture-response --events-dir ~/.copilot/session-state`) and run the fallback helper at `node \"$APEX_PLUGIN_ROOT/server/scripts/fetch-retail-price-evidence.mjs\"`.",
    );
    text = text.replace(
      "including failed attempts and pagination, count toward the worker's shared ceiling of 20 MCP plus direct requests.",
      'including failed attempts and pagination, count toward the worker\'s shared ceiling of 20 MCP plus direct requests (or 60 when the preflight-bound request explicitly declares `budget_tier: "portfolio"`). For HTTP 429/503 responses on direct fallback, pass `--retry-transient` to `fetch-retail-price-evidence.mjs` for at most one retry per page (honoring `Retry-After` and counting toward the shared budget). When a tiered meter includes a billing-account-shared `$0` free band whose remaining entitlement is unknown (such as Log Analytics 5 GB/month free ingestion), preserve all native `tier_bands` and set `exclude_free_tier_grant: true` with `free_grant_exclusion_reason` on the component to compute conservative gross-paid cost from the first paid band.',
    );
    writeNormalized(pricingGuidance, text);
  }

  // Patch discover.py (both server/python and skill copy) to resolve Windows az.cmd via shutil.which("az")
  // and support Windows NTFS private stores in private_rule_output() while preserving strict POSIX mode/uid checks.
  for (const rel of ["server/python/discover.py", "skills/apex-azure-governance-discovery/scripts/discover.py"]) {
    const discoverFile = path.join(pluginOut, rel);
    if (fs.existsSync(discoverFile)) {
      let text = fs.readFileSync(discoverFile, "utf8");
      if (!text.includes("\nimport shutil\n")) {
        text = text.replace("import subprocess\n", "import shutil\nimport subprocess\n");
      }
      text = text
        .replace('            "az",\n', '            shutil.which("az") or "az",\n')
        .replace(
          '        ["az", "account", "show", "--query", "id", "-o", "tsv"],',
          '        [shutil.which("az") or "az", "account", "show", "--query", "id", "-o", "tsv"],',
        )
        .replace(
          `def private_rule_output(path: Path) -> None:
    """Require an existing owner-only directory outside Git before reading or writing raw rules."""
    if os.name != "posix":
        raise ValueError("Owner-only policy-rule retention requires a POSIX private store")
    target = path.absolute()
    repository = Path(__file__).resolve().parents[4]
    if (
        target != path.resolve()
        or target.is_relative_to(repository)
        or any((parent / ".git").exists() for parent in target.parents)
    ):
        raise ValueError("Full policy-rule evidence must stay outside repositories without symlinks")
    parent = target.parent
    metadata = parent.stat()
    if not parent.is_dir() or metadata.st_mode & 0o077 or metadata.st_uid != os.getuid():
        raise ValueError("Full policy-rule evidence requires an owner-only private directory")
    for candidate in (target, target.with_suffix(".preview.md")):
        if candidate.exists() or candidate.is_symlink():
            metadata = candidate.lstat()
            if (
                candidate.is_symlink() or not candidate.is_file()
                or metadata.st_mode & 0o077 or metadata.st_uid != os.getuid() or metadata.st_nlink != 1
            ):
                raise ValueError("Full policy-rule evidence requires owner-only regular files")`,
          `def private_rule_output(path: Path) -> None:
    """Require an existing owner-only directory outside Git before reading or writing raw rules."""
    if os.name not in ("posix", "nt"):
        raise ValueError("Owner-only policy-rule retention requires a POSIX or Windows private store")
    target = path.absolute()
    resolved = path.resolve()
    same_path = True if os.name == "nt" else target == resolved
    has_symlink = any(p.is_symlink() for p in (target, *target.parents))
    cwd_root = Path.cwd().resolve()
    in_cwd_repo = (cwd_root / ".git").exists() and resolved.is_relative_to(cwd_root)
    if (
        not same_path
        or has_symlink
        or in_cwd_repo
        or any((parent / ".git").exists() for parent in resolved.parents)
    ):
        raise ValueError("Full policy-rule evidence must stay outside repositories without symlinks")
    parent = resolved.parent
    metadata = parent.stat()
    if not parent.is_dir():
        raise ValueError("Full policy-rule evidence requires an owner-only private directory")
    if os.name == "posix" and (metadata.st_mode & 0o077 or metadata.st_uid != os.getuid()):
        raise ValueError("Full policy-rule evidence requires an owner-only private directory")
    for candidate in (resolved, resolved.with_suffix(".preview.md")):
        if candidate.exists() or candidate.is_symlink():
            metadata = candidate.lstat()
            if candidate.is_symlink() or not candidate.is_file() or metadata.st_nlink != 1:
                raise ValueError("Full policy-rule evidence requires owner-only regular files")
            if os.name == "posix" and (metadata.st_mode & 0o077 or metadata.st_uid != os.getuid()):
                raise ValueError("Full policy-rule evidence requires owner-only regular files")`,
        );
      writeNormalized(discoverFile, text);
    }
  }
}

export function hashTree(rootDir) {
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  }
  walk(rootDir);
  const hash = createHash("sha256");
  const relFiles = [];
  for (const f of files) {
    const rel = path.relative(rootDir, f).split(path.sep).join("/");
    relFiles.push(rel);
    const bytes = fs.readFileSync(f);
    hash.update(`${rel}\0${createHash("sha256").update(bytes).digest("hex")}\n`);
  }
  return { sha256: hash.digest("hex"), files: relFiles };
}

export function buildPlugins({ outputDir = DEFAULT_OUT, skipMcpBuild = false } = {}) {
  const outRoot = path.resolve(outputDir);
  if (!skipMcpBuild) {
    const mcpRequire = createRequire(path.join(MCP_ROOT, "package.json"));
    const esbuild = mcpRequire("esbuild");
    esbuild.buildSync({
      entryPoints: [path.join(MCP_ROOT, "src/index.ts")],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node26",
      define: { "globalThis.__APEX_MCP_BUNDLED__": "true" },
      outfile: path.join(MCP_ROOT, "dist/index.mjs"),
    });
    esbuild.buildSync({
      entryPoints: [path.join(MCP_ROOT, "src/launch-azure-mcp.ts")],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node26",
      outfile: path.join(MCP_ROOT, "dist/launch-azure-mcp.mjs"),
    });
  }

  fs.rmSync(outRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(outRoot, { recursive: true });

  // 1. Copy marketplace.json and plugin marketplace documentation
  copyFileNormalized(
    path.join(REPO_ROOT, ".github/plugin/marketplace.json"),
    path.join(outRoot, ".github/plugin/marketplace.json"),
  );
  copyFileNormalized(
    path.join(REPO_ROOT, "docs/plugin/README.md"),
    path.join(outRoot, "README.md"),
  );
  copyFileNormalized(
    path.join(REPO_ROOT, "docs/plugin/USER-GUIDE.md"),
    path.join(outRoot, "docs/USER-GUIDE.md"),
  );

  // 2. Assemble single consolidated plugin: plugins/apex/
  const pluginOut = path.join(outRoot, "plugins/apex");
  copyFileNormalized(path.join(REPO_ROOT, "plugins/apex/plugin.json"), path.join(pluginOut, "plugin.json"));
  copyFileNormalized(path.join(REPO_ROOT, "plugins/apex/mcp.json"), path.join(pluginOut, "mcp.json"));

  // 2a. Migrate retained legacy agents + copy consolidated plugin-owned agents into com.github.copilot/agents/
  const agentsOut = path.join(pluginOut, "com.github.copilot/agents");
  const legacyAgentsRoot = path.join(LEGACY_ROOT, ".github/agents");
  const legacyAgentFiles = [
    ...fs
      .readdirSync(legacyAgentsRoot, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".agent.md") && !RETIRED_AGENTS.has(e.name))
      .map((e) => path.join(legacyAgentsRoot, e.name)),
    ...fs
      .readdirSync(path.join(legacyAgentsRoot, "_subagents"), { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".agent.md") && !RETIRED_AGENTS.has(e.name))
      .map((e) => path.join(legacyAgentsRoot, "_subagents", e.name)),
  ].sort();

  for (const srcFile of legacyAgentFiles) {
    const srcName = path.basename(srcFile);
    const outName = srcName === "01-orchestrator.agent.md" ? "apex.agent.md" : srcName;
    const stem = outName.replace(/\.agent\.md$/, "");
    const raw = fs.readFileSync(srcFile, "utf8");
    const transformed = transformAgentMarkdown(raw, stem);
    writeNormalized(path.join(agentsOut, outName), transformed);
  }

  const pluginOwnedAgentsDir = path.join(REPO_ROOT, "plugins/apex/com.github.copilot/agents");
  const pluginOwnedAgentFiles = fs.existsSync(pluginOwnedAgentsDir)
    ? fs
        .readdirSync(pluginOwnedAgentsDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".agent.md"))
        .map((e) => path.join(pluginOwnedAgentsDir, e.name))
        .sort()
    : [];
  for (const srcFile of pluginOwnedAgentFiles) {
    copyFileNormalized(srcFile, path.join(agentsOut, path.basename(srcFile)));
  }
  const agentFiles = [...legacyAgentFiles, ...pluginOwnedAgentFiles];

  // 2b. Migrate all 38 legacy runtime skills + plugin-owned slash-command skills into apex/skills/
  const legacySkillsRoot = path.join(LEGACY_ROOT, ".github/skills");
  const skillsOut = path.join(pluginOut, "skills");
  for (const entry of fs.readdirSync(legacySkillsRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || EXCLUDED_SKILLS.has(entry.name)) continue;
    copyDirNormalized(path.join(legacySkillsRoot, entry.name), path.join(skillsOut, entry.name));
  }
  const pluginOwnedSkillsRoot = path.join(REPO_ROOT, "plugins/apex/skills");
  if (fs.existsSync(pluginOwnedSkillsRoot)) {
    for (const entry of fs.readdirSync(pluginOwnedSkillsRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      copyDirNormalized(path.join(pluginOwnedSkillsRoot, entry.name), path.join(skillsOut, entry.name));
    }
  }

  // 2b-hooks. Copy Copilot client advisory hooks (com.github.copilot/hooks/hooks.json)
  const pluginHooksDir = path.join(REPO_ROOT, "plugins/apex/com.github.copilot/hooks");
  if (fs.existsSync(pluginHooksDir)) {
    copyDirNormalized(pluginHooksDir, path.join(pluginOut, "com.github.copilot/hooks"));
  }

  // 2c. Fold 7 A-class runtime rules into owning skills/ (Step 0 adjustment)
  const legacyInstructionsRoot = path.join(LEGACY_ROOT, ".github/instructions");
  for (const rule of FOLDED_A_CLASS_RULES) {
    const src = path.join(legacyInstructionsRoot, rule.src);
    const dest = path.join(skillsOut, rule.skill, "references/rules", rule.src);
    copyFileNormalized(src, dest);
  }

  // 2d. Decouple B-class runtime references into owning skills/
  for (const ref of DECOUPLED_B_CLASS_REFS) {
    const src = path.join(legacyInstructionsRoot, ref.src);
    const dest = path.join(skillsOut, ref.skill, "references", path.basename(ref.src));
    copyFileNormalized(src, dest);
  }

  // 2e. Bundle server/dist/, server/scripts/, server/data/, server/schemas/, server/python/
  copyFileNormalized(path.join(MCP_ROOT, "dist/index.mjs"), path.join(pluginOut, "server/dist/index.mjs"));
  copyFileNormalized(path.join(MCP_ROOT, "dist/launch-azure-mcp.mjs"), path.join(pluginOut, "server/dist/launch-azure-mcp.mjs"));

  // Bundle standalone CLI scripts invoked by apex-recall or agents so they run with zero node_modules in brownfield repos
  const mcpRequireForScripts = createRequire(path.join(MCP_ROOT, "package.json"));
  const esbuildForScripts = mcpRequireForScripts("esbuild");
  const bundledCliScripts = [
    "validate-challenger-findings.mjs",
    "record-review.mjs",
    "evaluate-risk-authorization.mjs",
    "assessment-cost.mjs",
    "assessment-action-register.mjs",
    "cost-estimate.mjs",
    "fetch-retail-price-evidence.mjs",
    "render-sku-manifest-md.mjs",
    "derive-sku-allowlist.mjs",
    "pretool-guard.mjs",
  ];
  fs.mkdirSync(path.join(pluginOut, "server/scripts"), { recursive: true });
  for (const scriptName of bundledCliScripts) {
    esbuildForScripts.buildSync({
      entryPoints: [path.join(REPO_ROOT, "tools/scripts", scriptName)],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node26",
      outfile: path.join(pluginOut, "server/scripts", scriptName),
    });
  }

  for (const dataFile of ["avm-bicep-modules.csv", "avm-module-index.json", "avm-terraform-modules.csv", "azure-deprecations.json"]) {
    copyFileNormalized(path.join(LEGACY_ROOT, ".github/data", dataFile), path.join(pluginOut, "server/data", dataFile));
  }
  copyFileNormalized(
    path.join(REPO_ROOT, "plugins/apex/server/data/alz-corp-policy-baseline.json.gz"),
    path.join(pluginOut, "server/data/alz-corp-policy-baseline.json.gz"),
  );
  copyFileNormalized(
    path.join(LEGACY_ROOT, ".github/skills/apex-workflow-engine/templates/workflow-graph.json"),
    path.join(pluginOut, "server/data/workflow-graph.json"),
  );
  copyDirNormalized(path.join(REPO_ROOT, "tools/schemas"), path.join(pluginOut, "server/schemas"));
  copyDirNormalized(path.join(REPO_ROOT, "tools/apex-recall/src/apex_recall"), path.join(pluginOut, "server/python/apex_recall"));
  for (const pyScript of [
    "discover.py",
    "render_governance.py",
    "render_cached_governance.py",
    "governance_baseline.py",
    "generate_alz_baseline.py",
  ]) {
    copyFileNormalized(
      path.join(LEGACY_ROOT, ".github/skills/apex-azure-governance-discovery/scripts", pyScript),
      path.join(pluginOut, "server/python", pyScript),
    );
  }

  // 3. Patch skill script path assumptions (Phase 0.6 & Phase 1.2)
  patchSkillScripts(pluginOut);

  // 5. Write deterministic SHA-256 sidecar
  const tree = hashTree(outRoot);
  fs.writeFileSync(`${outRoot}.sha256`, `${tree.sha256}  plugins\n`, "utf8");

  return {
    outputDir: outRoot,
    sha256: tree.sha256,
    fileCount: tree.files.length,
    agentCount: agentFiles.length,
  };
}

if (!globalThis.__APEX_MCP_BUNDLED__ && process.argv[1] && path.basename(process.argv[1]) === "build-plugins.mjs" && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = buildPlugins();
  console.log(JSON.stringify(result, null, 2));
}
