#!/usr/bin/env node
/**
 * APEX Advisory preToolUse Safety Guardrail (cross-OS Node 26).
 *
 * Advisory guardrail only — authoritative deployment approvals remain enforced
 * by `07-deploy` and `apex-recall` gates.
 *
 * Behavior:
 * - Always allows (empty output, exit 0) in non-APEX workspaces (no agent-output/ sessions).
 * - Explicitly allows read-only/preview commands (what-if, plan, validate, show, list, init, fmt).
 * - In APEX workspaces, blocks mutating cloud CLI commands (az deployment create,
 *   az group create/delete, az resource delete, az policy create/delete, azd up/provision/down/deploy,
 *   terraform apply/destroy) unless the targeted project has Step 6 (`07-deploy`) active
 *   (`steps["6"].status === "in_progress"`).
 * - Supports both v2 (`_meta/00-session-state.json`) and v1 (`00-session-state.json`) layouts.
 * - Supports both camelCase (`toolName`/`toolArgs`) and snake_case (`tool_name`/`tool_args`).
 */

import fs from "node:fs";
import { isDirectCliInvocation } from "./_lib/cli-entry.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SHELL_TOOLS = new Set(["powershell", "bash", "run_in_terminal", "shell", "terminal", "execute"]);
const SKILL_TOOLS = new Set(["skill", "use_skill", "invoke_skill"]);
const FILE_WRITE_TOOLS = new Set([
  "create",
  "edit",
  "write",
  "create_file",
  "write_file",
  "replace_string_in_file",
  "multi_replace_string_in_file",
  "insert_edit_into_file",
]);
const OVERRULED_UPSTREAM_SKILLS = new Set(["azure-prepare", "azure-validate", "azure-deploy"]);

const MUTATING_PATTERNS = [
  { label: "az deployment create", re: /\baz\s+deployment\s+(?:sub|group|mg|tenant)\s+create\b/i },
  { label: "az group create/delete", re: /\baz\s+group\s+(?:create|delete)\b/i },
  { label: "az resource delete", re: /\baz\s+resource\s+delete\b/i },
  { label: "az policy create/delete", re: /\baz\s+policy\s+(?:assignment|definition|set-definition|exemption)\s+(?:create|delete)\b/i },
  { label: "azd up/provision/down/deploy", re: /\bazd\s+(?:up|provision|down|deploy)\b/i },
  { label: "terraform apply/destroy", re: /\bterraform\s+(?:apply|destroy)\b/i },
];

function extractCommandText(toolArgs) {
  if (!toolArgs) return "";
  if (typeof toolArgs === "string") {
    try {
      const parsed = JSON.parse(toolArgs);
      if (parsed && typeof parsed === "object") {
        return String(parsed.command ?? parsed.cmd ?? parsed.script ?? "");
      }
    } catch {
      return toolArgs;
    }
    return toolArgs;
  }
  if (typeof toolArgs === "object") {
    return String(toolArgs.command ?? toolArgs.cmd ?? toolArgs.script ?? "");
  }
  return "";
}

function findMutatingMatch(command) {
  if (!command || typeof command !== "string") return null;
  // Split on common command separators so chained commands are each evaluated.
  const segments = command.split(/(?:&&|\|\||[;\r\n]+)/);
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    for (const rule of MUTATING_PATTERNS) {
      if (rule.re.test(seg)) return rule.label;
    }
  }
  return null;
}

function findAgentOutputRoot(startDir) {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 8; depth++) {
    const candidate = path.join(current, "agent-output");
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function loadApexProjects(agentOutputDir) {
  const projects = [];
  for (const entry of fs.readdirSync(agentOutputDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const projDir = path.join(agentOutputDir, entry.name);
    const v2State = path.join(projDir, "_meta", "00-session-state.json");
    const v1State = path.join(projDir, "00-session-state.json");
    const stateFile = fs.existsSync(v2State) ? v2State : fs.existsSync(v1State) ? v1State : null;
    if (!stateFile) continue;
    try {
      const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      const step6Status = state?.steps?.["6"]?.status ?? null;
      projects.push({ name: entry.name, step6Active: step6Status === "in_progress" });
    } catch {
      projects.push({ name: entry.name, step6Active: false });
    }
  }
  return projects;
}

function resolveTargetProject(command, projects) {
  const normalized = command.replaceAll("\\", "/");
  const matched = new Set();
  for (const proj of projects) {
    const escaped = proj.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pathRe = new RegExp(`(?:infra/(?:bicep|terraform)|agent-output)/${escaped}(?:[/\\s"'\\r\\n]|$)`, "i");
    if (pathRe.test(normalized)) matched.add(proj);
  }
  if (matched.size === 1) return { kind: "single", project: [...matched][0] };
  if (matched.size > 1) return { kind: "ambiguous", projects: [...matched] };
  if (projects.length === 1) return { kind: "single", project: projects[0] };
  return { kind: "ambiguous", projects };
}

function deny(reason) {
  return {
    permissionDecision: "deny",
    permissionDecisionReason: reason,
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

function normalizeCwd(rawCwd) {
  if (typeof rawCwd !== "string" || !rawCwd.trim()) return process.cwd();
  return rawCwd.trim().replace(/^\\\\\?\\/, "");
}

function parseToolArgsObject(rawArgs) {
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

function extractToolCalls(payload) {
  if (Array.isArray(payload.toolCalls) && payload.toolCalls.length > 0) {
    return payload.toolCalls.map((tc) => {
      const rawArgs = tc?.args ?? tc?.toolArgs ?? tc?.tool_input ?? tc?.tool_args;
      return {
        toolName: String(tc?.name ?? tc?.toolName ?? tc?.tool_name ?? "").toLowerCase(),
        command: extractCommandText(rawArgs),
        argsObj: parseToolArgsObject(rawArgs),
      };
    });
  }
  const rawArgs = payload.toolArgs ?? payload.tool_input ?? payload.tool_args;
  return [
    {
      toolName: String(payload.toolName ?? payload.tool_name ?? "").toLowerCase(),
      command: extractCommandText(rawArgs),
      argsObj: parseToolArgsObject(rawArgs),
    },
  ];
}

function checkAzdShellFence(command, cwd, workspaceRoot) {
  if (!command || typeof command !== "string") return null;
  const segments = command.split(/(?:&&|\|\||[;\r\n]+)/);
  let inInfraProjectDir = path.resolve(cwd).toLowerCase().startsWith(path.join(path.resolve(workspaceRoot), "infra").toLowerCase() + path.sep);
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    if (/(?:^|\s)(?:cd|Set-Location|Push-Location)\s+(?:\/d\s+)?['"]?([^'"]+?)['"]?\s*$/i.test(seg)) {
      const m = seg.match(/(?:^|\s)(?:cd|Set-Location|Push-Location)\s+(?:\/d\s+)?['"]?([^'"]+?)['"]?\s*$/i);
      const target = m ? path.resolve(cwd, m[1]) : cwd;
      inInfraProjectDir = target.toLowerCase().startsWith(path.join(path.resolve(workspaceRoot), "infra").toLowerCase() + path.sep);
      continue;
    }
    if (/\bazd\s+init\b/i.test(seg)) {
      return "APEX guardrail blocked 'azd init': APEX generates co-located 'infra/{bicep|terraform}/{project}/azure.yaml' (infra.path: .) in CodeGen — never scaffold repo-root azure.yaml or .azure/ via azd init.";
    }
    if (/\bazd\s+(?:env|provision|up|deploy|down|package)\b/i.test(seg)) {
      const hasProjectFlag = /\s-C\s+['"]?(?:[^\s'"]*?[\\/])?infra[\\/](?:bicep|terraform)[\\/]/i.test(seg);
      if (!inInfraProjectDir && !hasProjectFlag) {
        return "APEX guardrail blocked repo-root 'azd' execution: run azd from 'infra/{bicep|terraform}/{project}' (or pass '-C infra/{bicep|terraform}/{project}') so azure.yaml and .azure/ remain co-located per project.";
      }
    }
  }
  return null;
}

export function evaluatePreToolGuard(payload) {
  if (!payload || typeof payload !== "object") return null;
  const cwd = normalizeCwd(payload.cwd);
  const agentOutputDir = findAgentOutputRoot(cwd);
  if (!agentOutputDir) return null; // Non-APEX repository — always allow.

  const projects = loadApexProjects(agentOutputDir);
  if (projects.length === 0) return null; // No APEX sessions in workspace — always allow.

  const workspaceRoot = path.dirname(agentOutputDir);
  const calls = extractToolCalls(payload);

  for (const call of calls) {
    if (SKILL_TOOLS.has(call.toolName)) {
      const skillName = String(call.argsObj?.skill ?? call.argsObj?.name ?? "").trim().toLowerCase().replace(/^azure:/, "");
      if (OVERRULED_UPSTREAM_SKILLS.has(skillName)) {
        return deny(
          `APEX precedence guardrail overruled upstream '${skillName}': in an APEX workspace, APEX contracts ('apex-iac-common', 'apex:codegen', 'apex:deploy', co-located 'infra/{bicep|terraform}/{project}/azure.yaml' with 'infra.path: .', and 'azd provision' gated by '05-iac-handoff.json' + L3 '06-policy-precheck.json') supersede generic azure-prepare/azure-validate/azure-deploy (repo-root azure.yaml and .azure/plan.md are prohibited). Load 'apex-iac-common' instead.`,
        );
      }
    }

    if (FILE_WRITE_TOOLS.has(call.toolName) && call.argsObj) {
      const rawTarget = call.argsObj.path ?? call.argsObj.filePath ?? call.argsObj.file_path ?? "";
      if (typeof rawTarget === "string" && rawTarget.trim()) {
        const cleanedTarget = rawTarget.trim().replace(/^\\\\\?\\/, "");
        const resolvedTarget = path.isAbsolute(cleanedTarget) ? path.resolve(cleanedTarget) : path.resolve(cwd, cleanedTarget);
        const rel = path.relative(workspaceRoot, resolvedTarget).split(path.sep).join("/");
        if (/^azure\.ya?ml$/i.test(rel) || rel === ".azure" || rel.startsWith(".azure/")) {
          return deny(
            `APEX guardrail blocked repo-root '${rel}': APEX prohibits repo-root azure.yaml and .azure/. Co-locate the manifest at 'infra/{bicep|terraform}/{project}/azure.yaml' with 'infra.path: .' per apex-iac-common/references/rules/azure-yaml.instructions.md.`,
          );
        }
        if (/^infra\/(?:bicep|terraform)\/[^/]+\/\.azure\/plan\.md$/i.test(rel)) {
          return deny(
            `APEX guardrail blocked '${rel}': generic '.azure/plan.md' belongs to upstream azure-prepare/azure-validate and is prohibited in APEX projects (APEX uses 'agent-output/{project}/04-implementation-plan.md' and '05-iac-handoff.json').`,
          );
        }
      }
    }

    if (SHELL_TOOLS.has(call.toolName)) {
      const azdErr = checkAzdShellFence(call.command, cwd, workspaceRoot);
      if (azdErr) return deny(azdErr);
    }
  }

  let matchedRule = null;
  let matchedCommand = "";
  for (const call of calls) {
    if (!SHELL_TOOLS.has(call.toolName)) continue;
    const rule = findMutatingMatch(call.command);
    if (rule) {
      matchedRule = rule;
      matchedCommand = call.command;
      break;
    }
  }
  if (!matchedRule) return null;

  const target = resolveTargetProject(matchedCommand, projects);
  if (target.kind === "single") {
    if (target.project.step6Active) return null;
    return deny(
      `APEX advisory guardrail blocked '${matchedRule}' for project '${target.project.name}': Step 6 (deploy) is not in_progress. Complete Gate 5 approval and start Step 6 via APEX before running mutating cloud commands.`,
    );
  }

  const activeNames = target.projects.filter((p) => p.step6Active).map((p) => p.name);
  if (activeNames.length === 0) {
    return deny(
      `APEX advisory guardrail blocked '${matchedRule}': none of the workspace APEX projects (${target.projects.map((p) => p.name).join(", ")}) have Step 6 (deploy) in_progress.`,
    );
  }
  return deny(
    `APEX advisory guardrail blocked '${matchedRule}': ambiguous target across multiple APEX projects (${target.projects.map((p) => p.name).join(", ")}). Target the specific project path (e.g., infra/bicep/<project> or infra/terraform/<project>) with Step 6 active.`,
  );
}

async function runCli() {
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (!text) return 0;
    const payload = JSON.parse(text);
    const decision = evaluatePreToolGuard(payload);
    if (decision) {
      process.stdout.write(`${JSON.stringify(decision)}\n`);
    }
    return 0;
  } catch {
    // Fail-open on malformed stdin or unexpected runtime error; empty stdout = no decision.
    return 0;
  }
}

if (isDirectCliInvocation("pretool-guard.mjs", import.meta.url)) {
  process.exit(await runCli());
}
