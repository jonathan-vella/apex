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
import path from "node:path";
import { fileURLToPath } from "node:url";

const SHELL_TOOLS = new Set(["powershell", "bash", "run_in_terminal", "shell", "terminal", "execute"]);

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

function extractToolCalls(payload) {
  if (Array.isArray(payload.toolCalls) && payload.toolCalls.length > 0) {
    return payload.toolCalls.map((tc) => ({
      toolName: String(tc?.name ?? tc?.toolName ?? tc?.tool_name ?? "").toLowerCase(),
      command: extractCommandText(tc?.args ?? tc?.toolArgs ?? tc?.tool_input ?? tc?.tool_args),
    }));
  }
  return [
    {
      toolName: String(payload.toolName ?? payload.tool_name ?? "").toLowerCase(),
      command: extractCommandText(payload.toolArgs ?? payload.tool_input ?? payload.tool_args),
    },
  ];
}

export function evaluatePreToolGuard(payload) {
  if (!payload || typeof payload !== "object") return null;
  const calls = extractToolCalls(payload);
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

  const cwd = normalizeCwd(payload.cwd);
  const agentOutputDir = findAgentOutputRoot(cwd);
  if (!agentOutputDir) return null; // Non-APEX repository — always allow.

  const projects = loadApexProjects(agentOutputDir);
  if (projects.length === 0) return null; // No APEX sessions in workspace — always allow.

  const target = resolveTargetProject(matchedCommand, projects);
  if (target.kind === "single") {
    if (target.project.step6Active) return null;
    return deny(
      `APEX advisory guardrail blocked '${matchedRule}' for project '${target.project.name}': Step 6 (07-deploy) is not in_progress. Complete Gate 5 approval and start Step 6 via APEX before running mutating cloud commands.`,
    );
  }

  const activeNames = target.projects.filter((p) => p.step6Active).map((p) => p.name);
  if (activeNames.length === 0) {
    return deny(
      `APEX advisory guardrail blocked '${matchedRule}': none of the workspace APEX projects (${target.projects.map((p) => p.name).join(", ")}) have Step 6 (07-deploy) in_progress.`,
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

if (
  !globalThis.__APEX_MCP_BUNDLED__ &&
  process.argv[1] &&
  path.basename(process.argv[1]) === "pretool-guard.mjs" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exit(await runCli());
}
