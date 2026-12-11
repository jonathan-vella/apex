#!/usr/bin/env node
/**
 * Deterministic Agent Plugins 1.0.0 builder for APEX (`apex@apex-plugins`).
 *
 * Builds `dist/plugins/` with:
 * - `.github/plugin/marketplace.json`
 * - `README.md`, `CHANGELOG.md`, & `docs/USER-GUIDE.md`
 * - `plugins/apex/` (manifests, 13 consolidated agents, 41 portable skills,
 *   advisory `preToolUse` hook, bundled `apex-mcp` & `launch-azure-mcp.mjs`,
 *   bundled standalone CLI scripts, runtime data, schemas, and Python 3.15
 *   `apex_recall` + governance scripts)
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
const PLUGIN_SRC = path.join(REPO_ROOT, "plugins/apex");
const MCP_ROOT = path.join(REPO_ROOT, "tools/mcp-servers/apex-mcp");
const DEFAULT_OUT = path.join(REPO_ROOT, "dist/plugins");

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
  ".jq",
]);

function isTextFile(filePath) {
  return path.basename(filePath) === "LICENSE" || TEXT_EXTENSIONS.has(path.extname(filePath).toLowerCase());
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

function copyDirNormalized(
  srcDir,
  destDir,
  { excludeDirs = new Set(["__pycache__", ".pytest_cache", ".venv", "node_modules", ".snapshots"]), excludeFiles = new Set() } = {},
) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) {
      if (excludeDirs.has(entry.name)) continue;
      copyDirNormalized(path.join(srcDir, entry.name), path.join(destDir, entry.name), { excludeDirs, excludeFiles });
    } else if (entry.isFile()) {
      if (
        excludeFiles.has(entry.name) ||
        entry.name.endsWith(".pyc") ||
        entry.name.endsWith(".pyo") ||
        /^test_.*\.py$/i.test(entry.name)
      ) {
        continue;
      }
      copyFileNormalized(path.join(srcDir, entry.name), path.join(destDir, entry.name));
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
  const mcpRequire = createRequire(path.join(MCP_ROOT, "package.json"));
  const esbuild = mcpRequire("esbuild");

  if (!skipMcpBuild) {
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

  // 1. Copy marketplace.json, marketplace docs, and setup scripts
  copyFileNormalized(
    path.join(REPO_ROOT, ".github/plugin/marketplace.json"),
    path.join(outRoot, ".github/plugin/marketplace.json"),
  );
  copyFileNormalized(path.join(REPO_ROOT, "docs/plugin/README.md"), path.join(outRoot, "README.md"));
  copyFileNormalized(path.join(REPO_ROOT, "CHANGELOG.md"), path.join(outRoot, "CHANGELOG.md"));
  copyFileNormalized(path.join(REPO_ROOT, "LICENSE"), path.join(outRoot, "LICENSE"));
  copyFileNormalized(path.join(REPO_ROOT, "docs/plugin/USER-GUIDE.md"), path.join(outRoot, "docs/USER-GUIDE.md"));
  copyDirNormalized(path.join(REPO_ROOT, "docs/plugin/scripts"), path.join(outRoot, "scripts"));

  // 2. Copy consolidated plugin source (`plugins/apex/`) + dedicated LICENSE
  const pluginOut = path.join(outRoot, "plugins/apex");
  copyDirNormalized(PLUGIN_SRC, pluginOut);
  copyFileNormalized(path.join(REPO_ROOT, "LICENSE"), path.join(pluginOut, "LICENSE"));

  const agentFiles = fs
    .readdirSync(path.join(pluginOut, "com.github.copilot/agents"), { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".agent.md"));

  // 3. Bundle server/dist/, server/scripts/, server/data/workflow-graph.json, server/schemas/, server/python/
  copyFileNormalized(path.join(MCP_ROOT, "dist/index.mjs"), path.join(pluginOut, "server/dist/index.mjs"));
  copyFileNormalized(path.join(MCP_ROOT, "dist/launch-azure-mcp.mjs"), path.join(pluginOut, "server/dist/launch-azure-mcp.mjs"));

  const bundledCliScripts = [
    "validate-challenger-findings.mjs",
    "record-review.mjs",
    "evaluate-risk-authorization.mjs",
    "assessment-cost.mjs",
    "assessment-action-register.mjs",
    "assessment-waf-scores.mjs",
    "collect-assessment-cost.mjs",
    "export-waf-review-csv.mjs",
    "cost-estimate.mjs",
    "fetch-retail-price-evidence.mjs",
    "render-sku-manifest-md.mjs",
    "derive-sku-allowlist.mjs",
    "validate-sku-manifest.mjs",
    "stamp-sku-manifest-commit.mjs",
    "validate-avm-module-versions.mjs",
    "validate-plan-avm-pins.mjs",
    "render-session-handoff.mjs",
    "validate-provider-payload.mjs",
    "validate-environment-manifest.mjs",
    "resolve-deployment-inputs.mjs",
    "summarize-deployment-preview.mjs",
    "validate-policy-precheck.mjs",
    "validate-iac-security-baseline.mjs",
    "pretool-guard.mjs",
    "apex-onboard.mjs",
  ];
  fs.mkdirSync(path.join(pluginOut, "server/scripts"), { recursive: true });
  for (const scriptName of bundledCliScripts) {
    esbuild.buildSync({
      entryPoints: [path.join(REPO_ROOT, "tools/scripts", scriptName)],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node26",
      outfile: path.join(pluginOut, "server/scripts", scriptName),
    });
  }
  // Also expose standalone onboarding CLI at marketplace root scripts/apex-onboard.mjs
  copyFileNormalized(
    path.join(pluginOut, "server/scripts/apex-onboard.mjs"),
    path.join(outRoot, "scripts/apex-onboard.mjs"),
  );

  const wfGraphContent = fs
    .readFileSync(path.join(PLUGIN_SRC, "skills/apex-workflow-engine/templates/workflow-graph.json"), "utf8")
    .replace('"../../../server/schemas/workflow-graph.schema.json"', '"../schemas/workflow-graph.schema.json"');
  fs.mkdirSync(path.join(pluginOut, "server/data"), { recursive: true });
  fs.writeFileSync(path.join(pluginOut, "server/data/workflow-graph.json"), wfGraphContent.replace(/\r\n/g, "\n"), "utf8");
  copyDirNormalized(path.join(REPO_ROOT, "tools/schemas"), path.join(pluginOut, "server/schemas"));
  copyDirNormalized(path.join(REPO_ROOT, "tools/apex-recall/docs"), path.join(pluginOut, "server/docs"));
  copyDirNormalized(path.join(REPO_ROOT, "tools/apex-recall/src/apex_recall"), path.join(pluginOut, "server/python/apex_recall"));
  for (const pyScript of [
    "discover.py",
    "render_governance.py",
    "render_cached_governance.py",
    "governance_baseline.py",
    "generate_alz_baseline.py",
    "collect_mg_baseline.py",
  ]) {
    copyFileNormalized(
      path.join(PLUGIN_SRC, "skills/apex-azure-governance-discovery/scripts", pyScript),
      path.join(pluginOut, "server/python", pyScript),
    );
  }
  for (const pyScript of [
    "collect-assessment-evidence.py",
    "render-assessment-charts.py",
    "render-assessment-action-register.py",
    "validate-assessment-diagram.py",
  ]) {
    copyFileNormalized(
      path.join(REPO_ROOT, "tools/scripts", pyScript),
      path.join(pluginOut, "server/python", pyScript),
    );
  }

  // 3b. Bundle reusable composite GitHub Action with self-contained Python/schema closure
  const actionOut = path.join(outRoot, "actions/governance-baseline");
  copyFileNormalized(
    path.join(REPO_ROOT, "actions/governance-baseline/action.yml"),
    path.join(actionOut, "action.yml"),
  );
  for (const pyScript of [
    "collect_mg_baseline.py",
    "discover.py",
    "render_governance.py",
    "governance_baseline.py",
  ]) {
    copyFileNormalized(
      path.join(PLUGIN_SRC, "skills/apex-azure-governance-discovery/scripts", pyScript),
      path.join(actionOut, "scripts", pyScript),
    );
  }
  for (const schemaFile of [
    "governance-baseline.schema.json",
    "governance-constraints.schema.json",
  ]) {
    copyFileNormalized(
      path.join(REPO_ROOT, "tools/schemas", schemaFile),
      path.join(actionOut, "schemas", schemaFile),
    );
  }

  // 3c. Validate that actionable relative links and JSON $schema references stay within the built plugin
  const brokenRefs = [];
  const resolvedPluginRoot = path.resolve(pluginOut);
  function walkBuilt(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "__pycache__") continue;
        walkBuilt(full);
        continue;
      }
      if (entry.name.endsWith(".json")) {
        try {
          const parsed = JSON.parse(fs.readFileSync(full, "utf8"));
          if (typeof parsed?.$schema === "string" && !/^https?:\/\//i.test(parsed.$schema)) {
            const target = path.resolve(path.dirname(full), parsed.$schema);
            if (!target.startsWith(resolvedPluginRoot + path.sep) || !fs.existsSync(target)) {
              brokenRefs.push(`${path.relative(pluginOut, full)}: $schema -> ${parsed.$schema}`);
            }
          }
        } catch {
          // ignore non-strict JSON templates
        }
      } else if (entry.name.endsWith(".md")) {
        const relFile = path.relative(pluginOut, full).replace(/\\/g, "/");
        if (relFile.startsWith("server/")) continue;
        const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
        let inFence = false;
        for (const line of lines) {
          if (/^\s*```/.test(line)) {
            inFence = !inFence;
            continue;
          }
          if (inFence) continue;
          const matches = line.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g);
          for (const m of matches) {
            const raw = m[1].split("#")[0];
            if (!raw || /^(https?:|mailto:|#|<)/i.test(raw) || raw.includes("{") || raw.includes("$")) continue;
            if (!raw.startsWith("./") && !raw.startsWith("../")) continue;
            // Validate all bundled server/ references and reject unbundled tools/schemas or tools/apex-recall/docs links
            const checksBundled =
              raw.includes("server/") ||
              raw.includes("tools/schemas/") ||
              raw.includes("tools/apex-recall/docs/") ||
              (relFile.startsWith("com.github.copilot/agents/") && raw.includes("skills/"));
            if (!checksBundled) continue;
            const target = path.resolve(path.dirname(full), raw);
            if (!target.startsWith(resolvedPluginRoot + path.sep) || !fs.existsSync(target)) {
              brokenRefs.push(`${relFile}: link -> ${raw}`);
            }
          }
        }
      }
    }
  }
  walkBuilt(pluginOut);
  if (brokenRefs.length > 0) {
    throw new Error(`Built plugin contains unresolved or escaping relative references:\n${brokenRefs.join("\n")}`);
  }

  // 4. Write deterministic SHA-256 sidecar
  const tree = hashTree(outRoot);
  fs.writeFileSync(`${outRoot}.sha256`, `${tree.sha256}  plugins\n`, "utf8");

  return {
    outputDir: outRoot,
    sha256: tree.sha256,
    fileCount: tree.files.length,
    agentCount: agentFiles.length,
  };
}

if (
  !globalThis.__APEX_MCP_BUNDLED__ &&
  process.argv[1] &&
  path.basename(process.argv[1]) === "build-plugins.mjs" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const result = buildPlugins();
  console.log(JSON.stringify(result, null, 2));
}