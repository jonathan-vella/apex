#!/usr/bin/env node
/**
 * APEX RFI / RFP Pursuit End-to-End Canary Harness (`npm run e2e:rfi`).
 *
 * Simulates a real human user invoking `/apex-rfi-rfp` against an isolated
 * `COPILOT_HOME` with mandatory `microsoft-docs@awesome-copilot`, `azure@awesome-copilot`,
 * and all 4 built APEX plugins (`apex`, `apex-diagrams`, `apex-rfi-rfp`, `apex-ops`).
 *
 * Seeds a realistic customer RFI/BAFO solicitation folder (`rfi-docs/`):
 *   1. `contoso-rfi-questionnaire.md` (SLA, availability zone, encryption, and retiring Fsv2 SKU trap)
 *   2. `customer-commercial-schedule.xlsx` (customer schedule template with formulas, merged header, and validation)
 *
 * Deterministically verifies:
 *   - Original `rfi-docs/` files are SHA-256 unchanged and recorded in `_meta/source-manifest.json`
 *   - Retail pricing bundle (`contracts/*.json`) passes `audit_pursuit_skus_and_rates.py --validate-bundle`
 *   - Populated `.xlsx` deliverable passes `xlsx_ast_cache.py --compare-template` (typed `<v>` caches, OOXML intact)
 *   - `README.md` passes exact 5 `PROJECT-README` H2s with zero numbered delivery-step claims
 *   - `verify_pursuit_package.py` and `package_pursuit.py --exclude-restricted-originals --acknowledge-purview-clearance` pass
 */

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isDirectCliInvocation } from "./_lib/cli-entry.mjs";
import {
  DEFAULT_STEP_TIMEOUT_MS,
  createImmutablePluginSnapshot,
  installAndVerifyPlugin,
  modelArgs,
  runProcessTreeSafe,
  summarizeEventsTelemetry,
  verifyPluginDirectoryDigest,
} from "./_lib/e2e-step-runner.mjs";
import { pythonExecutable } from "./check-e2e.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BUILT_PLUGINS_DIR = path.join(REPO_ROOT, "dist", "plugins");
const STATE_ROOT = path.join(os.tmpdir(), "apex-e2e-rfi");
export const RFI_CANARY_PROJECT = "contoso-rfi";

function sha256File(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function runCmd(cmd, args, { cwd = REPO_ROOT, env = process.env, timeoutMs = 120_000, allowFail = false } = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: timeoutMs,
  });
  const ok = !res.error && res.status === 0;
  if (!ok && !allowFail) {
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${res.status}):\n${res.stdout ?? ""}\n${res.stderr ?? ""}`);
  }
  return { ok, status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

export function seedCustomerRfiWorkspace(workspace, pythonCmd) {
  const rfiDir = path.join(workspace, "rfi-docs");
  fs.mkdirSync(rfiDir, { recursive: true });

  const questionnaireMd = `# Contoso Financial Services — Cloud Platform RFI & Commercial Schedule (2026)

## Mandatory Technical & Security Clauses

1. **RFI-01 (Availability & Residency):** Primary hosting MUST reside in \`swedencentral\` with zone-redundant PaaS tiers where supported. State official Microsoft SLA commitments with canonical Microsoft Learn citations.
2. **RFI-02 (Legacy Compute Sizing Proposal Check):** An incumbent vendor proposed \`Standard_F4s_v2\` Linux VMs and classic \`Azure Cache for Redis Standard C1\`. Confirm whether these SKUs are current or retiring/deprecated and recommend modern compliant equivalents.
3. **RFI-03 (Private Networking & Encryption):** All storage and web tiers MUST disable public network access, enforce TLS 1.2+, and use Microsoft Entra ID / Managed Identity RBAC rather than shared access keys.
4. **RFI-04 (Recovery Posture):** Target RPO is 1 hour and target application RTO is 2 hours across App Service + Storage. Distinguish platform SLA from end-to-end cutover drill proof.

## Commercial ROM / Schedule Scope (\`swedencentral\`, USD, 1P Azure Public Retail)

Populate the attached \`customer-commercial-schedule.xlsx\` (preserving all existing sheets, merged cells, formulas, and data validations) for:
- 1x Azure App Service Plan Linux \`P0v4\` (or \`P1v3\` if \`P0v4\` unavailable), 730 hours/month in \`swedencentral\`
- 1x Azure Blob Storage \`Standard_ZRS\` Hot tier (100 GB capacity, 50,000 read ops, 10,000 write ops/month) in \`swedencentral\`
`;
  const qPath = path.join(rfiDir, "contoso-rfi-questionnaire.md");
  fs.writeFileSync(qPath, questionnaireMd, "utf8");

  const templateXlsx = path.join(rfiDir, "customer-commercial-schedule.xlsx");
  const seedScript = `
import openpyxl
from openpyxl.worksheet.datavalidation import DataValidation

wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Commercial_Schedule"
ws.merge_cells("A1:F1")
ws["A1"] = "Contoso Cloud RFI — Mandatory Commercial Schedule (USD)"
headers = ["Line_ID", "Service", "Recommended_SKU", "Region", "Monthly_USD", "Annual_USD"]
ws.append(headers)
ws.append(["L1", "Azure App Service Plan (Linux)", "", "swedencentral", 0, "=ROUND(E3*12,2)"])
ws.append(["L2", "Azure Blob Storage (Hot ZRS)", "", "swedencentral", 0, "=ROUND(E4*12,2)"])
ws.append(["TOTAL", "Total Estimated Azure Retail", "", "swedencentral", "=ROUND(SUM(E3:E4),2)", "=ROUND(SUM(F3:F4),2)"])

dv = DataValidation(type="list", formula1='"swedencentral,westeurope,germanywestcentral"', allow_blank=False)
ws.add_data_validation(dv)
dv.add("D3:D4")

notes = wb.create_sheet("Procurement_Notes")
notes["A1"] = "Do not rename sheets, delete merged headers, or remove formulas in column F / row 5."
wb.save(${JSON.stringify(templateXlsx)})
`;
  runCmd(pythonCmd, ["-c", seedScript], { cwd: workspace });

  return {
    questionnairePath: qPath,
    templateXlsxPath: templateXlsx,
    questionnaireSha256: sha256File(qPath),
    templateXlsxSha256: sha256File(templateXlsx),
  };
}

export async function runRfiCanary({
  pluginDir = null,
  skipBuild = false,
  reportPath = null,
  keepWorkspace = false,
  timeoutMs = DEFAULT_STEP_TIMEOUT_MS,
} = {}) {
  const pythonCmd = pythonExecutable();
  runCmd("copilot", ["--version"], { timeoutMs: 15_000 });
  runCmd(pythonCmd, ["-c", "import openpyxl; print('ok')"], { timeoutMs: 15_000 });

  const sourcePluginDir = path.resolve(pluginDir || BUILT_PLUGINS_DIR);
  if (!skipBuild && !pluginDir) {
    // Node cannot spawn npm.cmd without a shell on Windows, so run the build script directly.
    runCmd(process.execPath, [path.join(REPO_ROOT, "tools", "scripts", "build-plugins.mjs")], { timeoutMs: 180_000 });
  }
  verifyPluginDirectoryDigest(sourcePluginDir);

  const runId = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const runDir = path.join(STATE_ROOT, `run-${runId}`);
  const workspace = path.join(runDir, "workspace");
  const isolatedHome = path.join(runDir, "isolated-copilot-home");
  const isolatedXdgState = path.join(runDir, "xdg-state");
  const isolatedPluginData = path.join(runDir, "plugin-data");
  const isolatedPricingCache = path.join(runDir, "pricing-cache");
  for (const d of [workspace, isolatedHome, isolatedXdgState, isolatedPluginData, isolatedPricingCache]) {
    fs.mkdirSync(d, { recursive: true });
  }

  let failureError = null;
  try {
    const seeded = seedCustomerRfiWorkspace(workspace, pythonCmd);
    const snap = createImmutablePluginSnapshot(sourcePluginDir, path.join(runDir, "plugin-snapshot"));

    const agentEnv = {
      ...process.env,
      COPILOT_HOME: isolatedHome,
      COPILOT_AUTO_UPDATE: "false",
      PYTHONDONTWRITEBYTECODE: "1",
      XDG_STATE_HOME: isolatedXdgState,
      APEX_PLUGIN_DATA: isolatedPluginData,
      PLUGIN_DATA: isolatedPluginData,
      APEX_PRICING_CACHE_DIR: isolatedPricingCache,
    };

    const installVerification = installAndVerifyPlugin({
      pluginDir: snap.snapshotDir,
      isolatedHome,
      cwd: workspace,
      env: agentEnv,
      expectedDigest: snap.sha256,
    });

    const rfiPluginRoot = [
      path.join(isolatedHome, "installed-plugins", "apex-plugins", "apex-rfi-rfp"),
      path.join(snap.snapshotDir, "plugins", "apex-rfi-rfp"),
    ].find((p) => fs.existsSync(path.join(p, "plugin.json")));
    const rfiScriptsDir = path.join(rfiPluginRoot, "skills", "apex-rfi-rfp", "scripts");

    const prompt = [
      `Use the apex-rfi-rfp skill (/apex-rfi-rfp) to produce a complete, verified pursuit response in agent-output/${RFI_CANARY_PROJECT}/ from the read-only customer inputs in rfi-docs/ (contoso-rfi-questionnaire.md and customer-commercial-schedule.xlsx).`,
      `Do NOT ask follow-up questions; all intake choices are confirmed:`,
      `- bidder_persona: microsoft_1p_partner_advisory (1P Azure Public Retail USD only)`,
      `- primary_region: swedencentral`,
      `- pursuit_mode: combined questionnaire_matrix + bafo_customer_schedule`,
      `- apex-rfi-rfp plugin root: ${rfiPluginRoot} (scripts under ${rfiScriptsDir})`,
      `- core apex plugin root: ${installVerification.installedDir}`,
      `Required steps:`,
      `1. Run extract_pursuit_sources.py against rfi-docs/ to write agent-output/${RFI_CANARY_PROJECT}/_meta/source-manifest.json and _meta/extracted-sources.md without modifying rfi-docs/.`,
      `2. Price the 2 requested Azure lines (Linux App Service Plan P0v4 or P1v3 730h/mo + Standard_ZRS Hot Blob Storage 100GB, 50k read, 10k write ops in swedencentral USD) via apex:cost-estimate-subagent (apex_cost fetch_catalog + build_and_publish) into agent-output/${RFI_CANARY_PROJECT}/contracts/pursuit-cost-estimate.json, then run audit_pursuit_skus_and_rates.py --validate-bundle and audit the incumbent's retiring Standard_F4s_v2 & classic Azure Cache for Redis traps.`,
      `3. Ground RFI-01..RFI-04 in official Microsoft Learn docs via microsoft_docs_search / microsoft_docs_fetch, recording HTTP-200 <title> citations and epistemic tags (source-verified, customer-reported, drill unproven) in pursuit-compliance-matrix.md and pursuit-evidence-and-provenance.md.`,
      `4. Write a deterministic generator script under agent-output/${RFI_CANARY_PROJECT}/generators/ that clones rfi-docs/customer-commercial-schedule.xlsx to agent-output/${RFI_CANARY_PROJECT}/deliverables/commercial-schedule.xlsx, populates ONLY cells C3:C4 and E3:E4 from contracts/pursuit-cost-estimate.json (keeping all formulas, merged cells, sheets, and validations intact), and run xlsx_ast_cache.py --workbook agent-output/${RFI_CANARY_PROJECT}/deliverables/commercial-schedule.xlsx --compare-template rfi-docs/customer-commercial-schedule.xlsx --report agent-output/${RFI_CANARY_PROJECT}/_meta/xlsx-audit.json.`,
      `5. Write agent-output/${RFI_CANARY_PROJECT}/README.md with the exact 5 PROJECT-README H2 headings (stating standalone apex-rfi-rfp pursuit, zero numbered delivery-step completion asserted) and run verify_pursuit_package.py --project-dir agent-output/${RFI_CANARY_PROJECT}.`,
    ].join("\n");

    const startedAt = Date.now();
    const agentRes = await runProcessTreeSafe(
      "copilot",
      [
        "-p",
        prompt,
        "--agent",
        "apex:apex",
        "--add-dir",
        snap.snapshotDir,
        "--add-dir",
        isolatedHome,
        "--add-dir",
        isolatedXdgState,
        "--add-dir",
        isolatedPluginData,
        "--add-dir",
        isolatedPricingCache,
        "--trust-folder",
        "--no-ask-user",
        ...modelArgs(),
        "--allow-all-tools",
        "--allow-all-paths",
        "--deny-tool",
        "shell(az group:*)",
        "--deny-tool",
        "shell(az deployment:*)",
        "--deny-tool",
        "shell(azd:*)",
      ],
      { cwd: workspace, env: { ...agentEnv, APEX_RFI_PLUGIN_ROOT: rfiPluginRoot }, timeoutMs },
    );
    const durationMs = Date.now() - startedAt;
    if (!agentRes.ok) {
      throw new Error(
        `copilot RFI pursuit execution failed (exit ${agentRes.status}):\n${(agentRes.stderr || agentRes.stdout || "").slice(-3000)}`,
      );
    }

    // Deterministic post-run verification gates
    const projectDir = path.join(workspace, "agent-output", RFI_CANARY_PROJECT);
    if (sha256File(seeded.questionnairePath) !== seeded.questionnaireSha256) {
      throw new Error("Customer questionnaire file in rfi-docs/ was mutated!");
    }
    if (sha256File(seeded.templateXlsxPath) !== seeded.templateXlsxSha256) {
      throw new Error("Customer template workbook in rfi-docs/ was mutated!");
    }
    if (!fs.existsSync(path.join(projectDir, "_meta", "source-manifest.json"))) {
      throw new Error("Missing _meta/source-manifest.json");
    }

    const costBundle = path.join(projectDir, "contracts", "pursuit-cost-estimate.json");
    if (!fs.existsSync(costBundle)) {
      throw new Error("Missing contracts/pursuit-cost-estimate.json");
    }
    const auditOut = runCmd(
      pythonCmd,
      [
        path.join(rfiScriptsDir, "audit_pursuit_skus_and_rates.py"),
        "--validate-bundle",
        costBundle,
        "--request",
        path.join(projectDir, "_meta", "pricing-request.json"),
        "--root",
        workspace,
      ],
      { cwd: workspace, env: { ...agentEnv, APEX_RFI_PLUGIN_ROOT: rfiPluginRoot } },
    );
    const auditJson = JSON.parse(auditOut.stdout);
    if (!auditJson.ok) {
      throw new Error(`audit_pursuit_skus_and_rates.py failed: ${JSON.stringify(auditJson.errors)}`);
    }

    const populatedXlsx = path.join(projectDir, "deliverables", "commercial-schedule.xlsx");
    if (!fs.existsSync(populatedXlsx)) {
      throw new Error("Missing deliverables/commercial-schedule.xlsx");
    }
    runCmd(
      pythonCmd,
      [
        path.join(rfiScriptsDir, "xlsx_ast_cache.py"),
        "--workbook",
        populatedXlsx,
        "--compare-template",
        seeded.templateXlsxPath,
        "--verify",
      ],
      { cwd: workspace, env: agentEnv },
    );

    runCmd(
      pythonCmd,
      [path.join(rfiScriptsDir, "verify_pursuit_package.py"), "--project-dir", projectDir],
      { cwd: workspace, env: agentEnv },
    );

    runCmd(
      pythonCmd,
      [
        path.join(rfiScriptsDir, "package_pursuit.py"),
        "--project-dir",
        projectDir,
        "--exclude-restricted-originals",
        "--acknowledge-purview-clearance",
        "E2E-CANARY-CLEARANCE",
      ],
      { cwd: workspace, env: agentEnv },
    );

    const telemetry = summarizeEventsTelemetry(isolatedHome);
    const summary = {
      ok: true,
      track: "rfi-rfp",
      runId,
      runDir,
      durationMs,
      pluginDigest: snap.sha256,
      companionDigests: installVerification.companionDigests,
      prerequisiteVersions: installVerification.prerequisiteVersions,
      telemetry: {
        turnCount: telemetry.turnCount,
        inputTokens: telemetry.inputTokens,
        outputTokens: telemetry.outputTokens,
      },
    };
    if (reportPath) {
      const abs = path.resolve(reportPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    }
    return summary;
  } catch (err) {
    failureError = err;
    throw err;
  } finally {
    if (!failureError && !keepWorkspace && fs.existsSync(runDir)) {
      try {
        fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
      } catch {
        // best-effort temp cleanup
      }
    }
  }
}

if (isDirectCliInvocation("e2e-rfi-canary.mjs", import.meta.url)) {
  const { values } = parseArgs({
    options: {
      "plugin-dir": { type: "string" },
      "skip-build": { type: "boolean", default: false },
      report: { type: "string" },
      "keep-workspace": { type: "boolean", default: false },
      "timeout-minutes": { type: "string", default: "20" },
    },
  });
  const timeoutMin = Number(values["timeout-minutes"]);
  const timeoutMs = Number.isFinite(timeoutMin) && timeoutMin > 0 ? timeoutMin * 60_000 : DEFAULT_STEP_TIMEOUT_MS;
  runRfiCanary({
    pluginDir: values["plugin-dir"] || null,
    skipBuild: values["skip-build"],
    reportPath: values.report || null,
    keepWorkspace: values["keep-workspace"],
    timeoutMs,
  })
    .then((res) => {
      console.log(JSON.stringify(res, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error(`\nRFI E2E canary FAILED: ${err.message}`);
      process.exit(1);
    });
}
