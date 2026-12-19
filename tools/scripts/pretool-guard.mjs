#!/usr/bin/env node
/**
 * APEX Advisory Agent Plugins 1.1 PreToolUse Safety Guardrail (Node 26).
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
 * - Supports portable `shell`/`file.modify` profiles plus native camelCase/snake_case fallbacks.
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
  "apply_patch",
  "file_modify",
]);
const OVERRULED_UPSTREAM_SKILLS = new Set([
  "azure-prepare",
  "azure-validate",
  "azure-deploy",
  "azure-enterprise-infra-planner",
  "azure-app-onboard",
  "azure-app-onboard-prereq",
  "discover-azure-skills",
]);

const AZ_IMPERATIVE_SERVICES = new Set([
  "aks",
  "webapp",
  "functionapp",
  "storage",
  "containerapp",
  "vm",
  "sql",
  "postgres",
  "mysql",
  "cosmosdb",
  "redis",
  "keyvault",
  "network",
  "apim",
  "appconfig",
  "servicebus",
  "eventhubs",
  "acr",
  "monitor",
]);

const AZ_MUTATING_VERBS = new Set([
  "create",
  "delete",
  "update",
  "deploy",
  "start",
  "stop",
  "restart",
  "scale",
  "migration",
  "enable-addons",
]);

const AZD_VALUE_FLAGS = new Set(["-C", "--cwd", "-e", "--environment", "-o", "--output"]);
const AZD_FENCED_SUBCOMMANDS = new Set(["env", "provision", "up", "deploy", "down", "package"]);
const AZD_MUTATING_SUBCOMMANDS = new Set(["provision", "up", "deploy", "down"]);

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

function tokenizeShellSegment(segment) {
  const tokens = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        current += segment[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function normalizeBinaryName(token) {
  if (!token) return "";
  return path.basename(token).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, "");
}

function isApexWorkspaceRoot(dirPath) {
  try {
    if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) return false;
    if (fs.existsSync(path.join(dirPath, ".apex", "defaults.json"))) return true;
    const aoDir = path.join(dirPath, "agent-output");
    if (fs.existsSync(aoDir) && fs.statSync(aoDir).isDirectory()) {
      for (const entry of fs.readdirSync(aoDir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith(".")) return true;
      }
    }
    for (const iacTool of ["bicep", "terraform"]) {
      const iacDir = path.join(dirPath, "infra", iacTool);
      if (fs.existsSync(iacDir) && fs.statSync(iacDir).isDirectory()) {
        for (const entry of fs.readdirSync(iacDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          if (
            fs.existsSync(path.join(iacDir, entry.name, "azure.yaml")) ||
            fs.existsSync(path.join(iacDir, entry.name, "main.bicep")) ||
            fs.existsSync(path.join(iacDir, entry.name, "main.tf"))
          ) {
            return true;
          }
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

function findApexWorkspaceRoot(startPath) {
  if (!startPath) return null;
  let current = path.resolve(String(startPath).replace(/^\\\\\?\\/, ""));
  try {
    if (fs.existsSync(current) && !fs.statSync(current).isDirectory()) {
      current = path.dirname(current);
    }
  } catch {
    current = path.dirname(current);
  }
  for (let depth = 0; depth < 8; depth += 1) {
    if (isApexWorkspaceRoot(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function loadApexProjects(workspaceRoot) {
  const byName = new Map();
  const aoDir = path.join(workspaceRoot, "agent-output");
  if (fs.existsSync(aoDir) && fs.statSync(aoDir).isDirectory()) {
    for (const entry of fs.readdirSync(aoDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const projDir = path.join(aoDir, entry.name);
      const v2State = path.join(projDir, "_meta", "00-session-state.json");
      const v1State = path.join(projDir, "00-session-state.json");
      const stateFile = fs.existsSync(v2State) ? v2State : fs.existsSync(v1State) ? v1State : null;
      let step6Active = false;
      if (stateFile) {
        try {
          const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
          step6Active = state?.steps?.["6"]?.status === "in_progress";
        } catch {
          step6Active = false;
        }
      }
      byName.set(entry.name, { name: entry.name, step6Active });
    }
  }
  for (const iacTool of ["bicep", "terraform"]) {
    const iacDir = path.join(workspaceRoot, "infra", iacTool);
    if (!fs.existsSync(iacDir) || !fs.statSync(iacDir).isDirectory()) continue;
    for (const entry of fs.readdirSync(iacDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || byName.has(entry.name)) continue;
      byName.set(entry.name, { name: entry.name, step6Active: false });
    }
  }
  if (byName.size === 0 && fs.existsSync(path.join(workspaceRoot, ".apex", "defaults.json"))) {
    byName.set("(workspace)", { name: "(workspace)", step6Active: false });
  }
  return [...byName.values()];
}

function resolveTargetProject(command, effectiveDirs, projects) {
  const realProjects = projects.filter((p) => p.name !== "(workspace)");
  if (realProjects.length === 0) return { kind: "ambiguous", projects };
  const haystacks = [command, ...effectiveDirs].map((s) => String(s ?? "").replaceAll("\\", "/"));
  const matched = new Set();
  for (const proj of realProjects) {
    const escaped = proj.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pathRe = new RegExp(`(?:infra/(?:bicep|terraform)|agent-output)/${escaped}(?:[/\\s"'\\r\\n]|$)`, "i");
    if (haystacks.some((h) => pathRe.test(h))) matched.add(proj);
  }
  if (matched.size === 1) return { kind: "single", project: [...matched][0] };
  if (matched.size > 1) return { kind: "ambiguous", projects: [...matched] };
  if (realProjects.length === 1) return { kind: "single", project: realProjects[0] };
  return { kind: "ambiguous", projects: realProjects };
}

function deny(reason) {
  return {
    decision: "deny",
    reason,
  };
}

export function serializePreToolDecision(payload, decision) {
  if (!decision) return null;
  if (payload?.hook_event_name === "PreToolUse") return decision;
  return {
    permissionDecision: "deny",
    permissionDecisionReason: decision.reason,
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: decision.reason,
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

function extractWriteTargetsFromCall(call) {
  const targets = [];
  const argsObj = call.argsObj;
  if (argsObj) {
    for (const key of ["path", "filePath", "file_path", "target_file"]) {
      if (typeof argsObj[key] === "string" && argsObj[key].trim()) {
        targets.push(argsObj[key].trim());
      }
    }
    if (Array.isArray(argsObj.replacements)) {
      for (const item of argsObj.replacements) {
        const p = item?.filePath ?? item?.file_path ?? item?.path;
        if (typeof p === "string" && p.trim()) targets.push(p.trim());
      }
    }
    if (Array.isArray(argsObj.operations)) {
      for (const operation of argsObj.operations) {
        for (const key of ["path", "from", "to"]) {
          if (typeof operation?.[key] === "string" && operation[key].trim()) {
            targets.push(operation[key].trim());
          }
        }
      }
    }
  }
  if (call.toolName === "apply_patch" || (argsObj && (typeof argsObj.input === "string" || typeof argsObj.patch === "string"))) {
    const patchText = String(argsObj?.input ?? argsObj?.patch ?? call.rawArgsText ?? "");
    const headerRe = /^\*\*\*\s+(?:(?:Add|Update)\s+File|Move\s+to):\s*(.+?)\s*$/gm;
    for (const m of patchText.matchAll(headerRe)) {
      if (m[1]) targets.push(m[1].trim());
    }
  }
  return targets;
}

function extractToolCalls(payload) {
  if (Array.isArray(payload.toolCalls) && payload.toolCalls.length > 0) {
    return payload.toolCalls.map((tc) => {
      const rawArgs = tc?.args ?? tc?.toolArgs ?? tc?.tool_input ?? tc?.tool_args;
      const profile = tc?.tool_profile ?? tc?.toolProfile;
      if (profile?.name === "shell") {
        return {
          toolName: "shell",
          command: String(profile.input?.command ?? ""),
          argsObj: { command: String(profile.input?.command ?? "") },
          rawArgsText: "",
        };
      }
      if (profile?.name === "file.modify") {
        return {
          toolName: "file_modify",
          command: "",
          argsObj: { operations: Array.isArray(profile.input?.operations) ? profile.input.operations : [] },
          rawArgsText: "",
        };
      }
      return {
        toolName: String(tc?.name ?? tc?.toolName ?? tc?.tool_name ?? "").toLowerCase(),
        command: extractCommandText(rawArgs),
        argsObj: parseToolArgsObject(rawArgs),
        rawArgsText: typeof rawArgs === "string" ? rawArgs : "",
      };
    });
  }
  const profile = payload.tool_profile ?? payload.toolProfile;
  if (profile?.name === "shell") {
    const command = String(profile.input?.command ?? "");
    return [{ toolName: "shell", command, argsObj: { command }, rawArgsText: "" }];
  }
  if (profile?.name === "file.modify") {
    return [
      {
        toolName: "file_modify",
        command: "",
        argsObj: { operations: Array.isArray(profile.input?.operations) ? profile.input.operations : [] },
        rawArgsText: "",
      },
    ];
  }
  const rawArgs = payload.toolArgs ?? payload.tool_input ?? payload.tool_args;
  return [
    {
      toolName: String(payload.toolName ?? payload.tool_name ?? "").toLowerCase(),
      command: extractCommandText(rawArgs),
      argsObj: parseToolArgsObject(rawArgs),
      rawArgsText: typeof rawArgs === "string" ? rawArgs : "",
    },
  ];
}

function checkProhibitedWriteRelPath(rel) {
  if (/^azure\.ya?ml$/i.test(rel) || rel === ".azure" || rel.startsWith(".azure/") || rel === ".copilot-azure" || rel.startsWith(".copilot-azure/")) {
    return `APEX guardrail blocked repo-root '${rel}': APEX prohibits repo-root azure.yaml and .azure/. Co-locate the manifest at 'infra/{bicep|terraform}/{project}/azure.yaml' with 'infra.path: .' per apex-iac-common/references/rules/azure-yaml.instructions.md.`;
  }
  if (/(?:^|\/)\.azure\/(?:plan\.md|insights\.json|infrastructure-plan\.json)$/i.test(rel)) {
    return `APEX guardrail blocked '${rel}': generic '.azure/plan.md' / '.azure/infrastructure-plan.json' artifacts belong to upstream azure-prepare/azure-enterprise-infra-planner and are prohibited in APEX projects (APEX uses 'agent-output/{project}/04-implementation-plan.md' and '05-iac-handoff.json').`;
  }
  return null;
}

function isValidCoLocatedInfraProjectPath(workspaceRoot, candidateDir) {
  let realWorkspaceRoot;
  let realCandidateDir;
  try {
    realWorkspaceRoot = fs.realpathSync(workspaceRoot);
    realCandidateDir = fs.realpathSync(candidateDir);
  } catch {
    return false;
  }
  const rel = path.relative(realWorkspaceRoot, realCandidateDir).split(path.sep).join("/");
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return /^infra\/(?:bicep|terraform)\/[^/.][^/]*(?:\/.*)?$/i.test(rel);
}

function extractShellWriteCandidates(tokens, rawSegment) {
  const out = [];
  // Redirection > or >>
  for (const m of rawSegment.matchAll(/(?:^|[^<0-9])>{1,2}\s*['"]?([^\s'";&|<>]+)['"]?/g)) {
    const target = m[1];
    if (target && !/^\/dev\/null$/i.test(target) && !/^\$null$/i.test(target) && !/^&\d+$/.test(target)) {
      out.push(target);
    }
  }
  if (tokens.length === 0) return out;
  const bin = normalizeBinaryName(tokens[0]);
  if (bin === "tee") {
    for (const tok of tokens.slice(1)) {
      if (!tok.startsWith("-")) out.push(tok);
    }
  } else if (["set-content", "add-content", "out-file", "new-item"].includes(bin)) {
    for (let i = 1; i < tokens.length; i += 1) {
      const low = tokens[i].toLowerCase();
      if ((low === "-path" || low === "-literalpath" || low === "-filepath") && tokens[i + 1]) {
        out.push(tokens[i + 1]);
        i += 1;
      } else if (i === 1 && !tokens[i].startsWith("-")) {
        out.push(tokens[i]);
      }
    }
  } else if (["cp", "mv", "copy-item", "move-item"].includes(bin)) {
    let dest = null;
    const operands = [];
    const isMove = bin === "mv" || bin === "move-item";
    for (let i = 1; i < tokens.length; i += 1) {
      const low = tokens[i].toLowerCase();
      if ((low === "-path" || low === "-literalpath") && tokens[i + 1]) {
        operands.push(tokens[i + 1]);
        i += 1;
      } else if (low === "-destination" && tokens[i + 1]) {
        dest = tokens[i + 1];
        i += 1;
      } else if (!tokens[i].startsWith("-")) {
        operands.push(tokens[i]);
        dest = tokens[i];
      }
    }
    if (isMove) out.push(...operands);
    if (dest) out.push(dest);
  }
  return out;
}

function resolveFileTarget(rawPath, cwd) {
  const cleaned = String(rawPath).replace(/^\\\\\?\\/, "");
  const absolute = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(cwd, cleaned);
  let current = absolute;
  const missing = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return absolute;
    missing.unshift(path.basename(current));
    current = parent;
  }
  try {
    return path.resolve(fs.realpathSync(current), ...missing);
  } catch {
    return absolute;
  }
}

function unwrapLeadingCommandPrefixes(rawTokens) {
  let idx = 0;
  while (idx < rawTokens.length) {
    const tok = rawTokens[idx];
    if (tok === "&") {
      idx += 1;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1;
      continue;
    }
    const bin = normalizeBinaryName(tok);
    if (bin === "env") {
      idx += 1;
      while (idx < rawTokens.length) {
        const t = rawTokens[idx];
        if (t === "-u" || t === "--unset" || t === "-C" || t === "--chdir" || t === "-S" || t === "--split-string") {
          idx += 2;
          continue;
        }
        if (t.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (bin === "command") {
      if (rawTokens[idx + 1] === "-v" || rawTokens[idx + 1] === "-V") {
        return rawTokens.slice(idx);
      }
      idx += 1;
      while (idx < rawTokens.length && rawTokens[idx] === "-p") idx += 1;
      continue;
    }
    if (bin === "nohup" || bin === "time") {
      idx += 1;
      continue;
    }
    if (bin === "nice") {
      idx += 1;
      if (rawTokens[idx] === "-n" && rawTokens[idx + 1]) idx += 2;
      else if (rawTokens[idx]?.startsWith("-")) idx += 1;
      continue;
    }
    if (bin === "sudo") {
      idx += 1;
      while (idx < rawTokens.length && rawTokens[idx].startsWith("-")) {
        if (/^-[ugCp]$/.test(rawTokens[idx]) && rawTokens[idx + 1]) idx += 2;
        else idx += 1;
      }
      continue;
    }
    if (bin === "timeout") {
      idx += 1;
      while (idx < rawTokens.length && rawTokens[idx].startsWith("-")) {
        if ((rawTokens[idx] === "-k" || rawTokens[idx] === "-s") && rawTokens[idx + 1]) idx += 2;
        else idx += 1;
      }
      if (idx < rawTokens.length) idx += 1;
      continue;
    }
    break;
  }
  return rawTokens.slice(idx);
}

function extractNestedShellCommand(tokens) {
  if (tokens.length < 2) return null;
  const bin = normalizeBinaryName(tokens[0]);
  if (["bash", "sh", "zsh", "dash", "ksh"].includes(bin)) {
    for (let i = 1; i < tokens.length; i += 1) {
      const t = tokens[i];
      if ((t === "-c" || (/^-[a-zA-Z]+$/.test(t) && t.includes("c") && !t.startsWith("--"))) && tokens[i + 1]) {
        return tokens[i + 1];
      }
    }
  } else if (bin === "pwsh" || bin === "powershell") {
    for (let i = 1; i < tokens.length; i += 1) {
      const low = tokens[i].toLowerCase();
      if ((low === "-c" || low === "-command") && tokens[i + 1]) {
        return tokens[i + 1];
      }
    }
  } else if (bin === "cmd") {
    for (let i = 1; i < tokens.length; i += 1) {
      const low = tokens[i].toLowerCase();
      if ((low === "/c" || low === "/k") && tokens[i + 1]) {
        return tokens.slice(i + 1).join(" ");
      }
    }
  }
  return null;
}

function analyzeShellCommand(command, initialCwd, depth = 0) {
  const result = {
    visitedDirs: [initialCwd],
    shellWritePaths: [],
    azdCalls: [], // { subcommand, effectiveDir, isPreview }
    mutatingMatch: null,
    mutatingDirs: [],
  };
  if (!command || typeof command !== "string" || depth > 4) return result;

  const segments = command.split(/(?:&&|\|\||[;\r\n]+)/);
  let currentDir = path.resolve(initialCwd);
  const dirStack = [];
  const subshellStack = [];

  for (const rawSeg of segments) {
    let seg = rawSeg.trim();
    if (!seg) continue;

    while (seg.startsWith("(")) {
      subshellStack.push({ dir: currentDir, stackLen: dirStack.length });
      seg = seg.slice(1).trim();
    }
    let closingParens = 0;
    while (seg.endsWith(")") && subshellStack.length > closingParens) {
      closingParens += 1;
      seg = seg.slice(0, -1).trim();
    }

    if (seg) {
      const rawTokens = tokenizeShellSegment(seg);
      const tokens = unwrapLeadingCommandPrefixes(rawTokens);
      const nestedCmd = extractNestedShellCommand(tokens);
      if (nestedCmd) {
        const sub = analyzeShellCommand(nestedCmd, currentDir, depth + 1);
        result.visitedDirs.push(...sub.visitedDirs);
        result.shellWritePaths.push(...sub.shellWritePaths);
        result.azdCalls.push(...sub.azdCalls);
        if (!result.mutatingMatch && sub.mutatingMatch) result.mutatingMatch = sub.mutatingMatch;
        result.mutatingDirs.push(...sub.mutatingDirs);
      }
      const bin = normalizeBinaryName(tokens[0]);

      if (["cd", "set-location", "sl", "chdir", "push-location", "pushd"].includes(bin)) {
        let targetArg = null;
        for (let i = 1; i < tokens.length; i += 1) {
          const low = tokens[i].toLowerCase();
          if (low === "/d") continue;
          if ((low === "-path" || low === "-literalpath") && tokens[i + 1]) {
            targetArg = tokens[i + 1];
            break;
          }
          if (!tokens[i].startsWith("-")) {
            targetArg = tokens[i];
            break;
          }
        }
        if (targetArg) {
          if (bin === "push-location" || bin === "pushd") dirStack.push(currentDir);
          const cleaned = targetArg.replace(/^\\\\\?\\/, "");
          currentDir = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(currentDir, cleaned);
          result.visitedDirs.push(currentDir);
        }
      } else if (bin === "pop-location" || bin === "popd") {
        if (dirStack.length > 0) currentDir = dirStack.pop();
      } else {
        for (const wp of extractShellWriteCandidates(tokens, seg)) {
          const cleaned = wp.replace(/^\\\\\?\\/, "");
          result.shellWritePaths.push(path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(currentDir, cleaned));
        }

        if (bin === "azd") {
          let cwdOverride = null;
          let subcommand = null;
          let isPreview = false;
          for (let i = 1; i < tokens.length; i += 1) {
            const tok = tokens[i];
            if (tok === "--preview") {
              isPreview = true;
              continue;
            }
            if (tok.startsWith("-C=") || tok.startsWith("--cwd=")) {
              cwdOverride = tok.slice(tok.indexOf("=") + 1);
              continue;
            }
            if (AZD_VALUE_FLAGS.has(tok) && tokens[i + 1]) {
              if (tok === "-C" || tok === "--cwd") cwdOverride = tokens[i + 1];
              i += 1;
              continue;
            }
            if (tok.startsWith("-")) continue;
            if (!subcommand) subcommand = tok.toLowerCase();
          }
          const effectiveDir = cwdOverride
            ? path.isAbsolute(cwdOverride)
              ? path.resolve(cwdOverride)
              : path.resolve(currentDir, cwdOverride)
            : currentDir;
          result.visitedDirs.push(effectiveDir);
          result.azdCalls.push({ subcommand, effectiveDir, isPreview });
          if (subcommand && AZD_MUTATING_SUBCOMMANDS.has(subcommand) && !(subcommand === "provision" && isPreview)) {
            if (!result.mutatingMatch) result.mutatingMatch = `azd ${subcommand}`;
            result.mutatingDirs.push(effectiveDir);
          }
        } else if (bin === "terraform") {
          let chdirOverride = null;
          let subcommand = null;
          for (let i = 1; i < tokens.length; i += 1) {
            const tok = tokens[i];
            if (tok.startsWith("-chdir=")) {
              chdirOverride = tok.slice("-chdir=".length);
              continue;
            }
            if (tok === "-chdir" && tokens[i + 1]) {
              chdirOverride = tokens[i + 1];
              i += 1;
              continue;
            }
            if (tok.startsWith("-")) continue;
            subcommand = tok.toLowerCase();
            break;
          }
          const effectiveDir = chdirOverride
            ? path.isAbsolute(chdirOverride)
              ? path.resolve(chdirOverride)
              : path.resolve(currentDir, chdirOverride)
            : currentDir;
          result.visitedDirs.push(effectiveDir);
          if (subcommand === "apply" || subcommand === "destroy") {
            if (!result.mutatingMatch) result.mutatingMatch = `terraform ${subcommand}`;
            result.mutatingDirs.push(effectiveDir);
          }
        } else if (bin === "az") {
          const nonFlags = [];
          const flags = new Set();
          for (let i = 1; i < tokens.length; i += 1) {
            const tok = tokens[i];
            if (tok.startsWith("-")) {
              flags.add(tok.toLowerCase());
              if (!tok.includes("=") && tokens[i + 1] && !tokens[i + 1].startsWith("-") && /^-(?:g|n|l|f|s|o|-resource-group|-name|-location|-template-file|-subscription|-output|-parameters|-query)$/i.test(tok)) {
                i += 1;
              }
              continue;
            }
            nonFlags.push(tok.toLowerCase());
          }
          const isReadOnlyHelp = flags.has("--help") || flags.has("-h") || flags.has("--what-if");
          if (!isReadOnlyHelp && nonFlags.length >= 2) {
            const [svc, second, third] = nonFlags;
            const last = nonFlags[nonFlags.length - 1];
            if (svc === "deployment" && ["sub", "group", "mg", "tenant"].includes(second) && third === "create") {
              if (!result.mutatingMatch) result.mutatingMatch = "az deployment create";
              result.mutatingDirs.push(currentDir);
            } else if (svc === "group" && (second === "create" || second === "delete")) {
              if (!result.mutatingMatch) result.mutatingMatch = "az group create/delete";
              result.mutatingDirs.push(currentDir);
            } else if (svc === "resource" && ["create", "delete", "update"].includes(second)) {
              if (!result.mutatingMatch) result.mutatingMatch = `az resource ${second}`;
              result.mutatingDirs.push(currentDir);
            } else if (
              svc === "policy" &&
              ["assignment", "definition", "set-definition", "exemption"].includes(second) &&
              ["create", "delete", "update"].includes(third)
            ) {
              if (!result.mutatingMatch) result.mutatingMatch = `az policy ${second} ${third}`;
              result.mutatingDirs.push(currentDir);
            } else if (
              AZ_IMPERATIVE_SERVICES.has(svc) &&
              (AZ_MUTATING_VERBS.has(last) || (third && AZ_MUTATING_VERBS.has(third))) &&
              !nonFlags.includes("validate") &&
              !nonFlags.includes("what-if") &&
              !nonFlags.includes("show") &&
              !nonFlags.includes("list")
            ) {
              if (!result.mutatingMatch) result.mutatingMatch = `az ${svc} ${last}`;
              result.mutatingDirs.push(currentDir);
            }
          }
        }
      }
    }

    while (closingParens > 0 && subshellStack.length > 0) {
      const saved = subshellStack.pop();
      currentDir = saved.dir;
      dirStack.length = saved.stackLen;
      closingParens -= 1;
    }
  }

  return result;
}

export function evaluatePreToolGuard(payload) {
  if (!payload || typeof payload !== "object") return null;
  const cwd = normalizeCwd(payload.cwd);
  const calls = extractToolCalls(payload);

  // Collect candidate paths so APEX workspaces are detected whether invoked from inside cwd or via explicit target paths.
  const candidateDirs = [cwd];
  const shellAnalyses = new Map();
  for (const call of calls) {
    if (FILE_WRITE_TOOLS.has(call.toolName)) {
      for (const rawTarget of extractWriteTargetsFromCall(call)) {
        candidateDirs.push(resolveFileTarget(rawTarget, cwd));
      }
    }
    if (SHELL_TOOLS.has(call.toolName)) {
      const analysis = analyzeShellCommand(call.command, cwd);
      shellAnalyses.set(call, analysis);
      candidateDirs.push(...analysis.visitedDirs, ...analysis.shellWritePaths);
    }
  }

  let workspaceRoot = null;
  for (const cand of candidateDirs) {
    workspaceRoot = findApexWorkspaceRoot(cand);
    if (workspaceRoot) break;
  }
  if (!workspaceRoot) return null; // Non-APEX repository — always allow.

  const projects = loadApexProjects(workspaceRoot);
  if (projects.length === 0) return null;

  for (const call of calls) {
    if (SKILL_TOOLS.has(call.toolName)) {
      const skillName = String(call.argsObj?.skill ?? call.argsObj?.name ?? "").trim().toLowerCase().replace(/^azure:/, "");
      if (OVERRULED_UPSTREAM_SKILLS.has(skillName)) {
        return deny(
          `APEX precedence guardrail overruled upstream '${skillName}': in an APEX workspace, APEX contracts ('apex-iac-common', 'apex:codegen', 'apex:deploy', co-located 'infra/{bicep|terraform}/{project}/azure.yaml' with 'infra.path: .', and 'azd provision' gated by '05-iac-handoff.json' + L3 '06-policy-precheck.json') supersede generic azure-prepare/azure-validate/azure-deploy/azure-enterprise-infra-planner (repo-root azure.yaml and .azure/plan.md are prohibited). Load 'apex-iac-common' instead.`,
        );
      }
    }

    if (FILE_WRITE_TOOLS.has(call.toolName)) {
      for (const rawTarget of extractWriteTargetsFromCall(call)) {
        const resolvedTarget = resolveFileTarget(rawTarget, cwd);
        const resolvedWorkspaceRoot = fs.existsSync(workspaceRoot) ? fs.realpathSync(workspaceRoot) : workspaceRoot;
        const rel = path.relative(resolvedWorkspaceRoot, resolvedTarget).split(path.sep).join("/");
        if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
          const writeErr = checkProhibitedWriteRelPath(rel);
          if (writeErr) return deny(writeErr);
        }
      }
    }

    if (SHELL_TOOLS.has(call.toolName)) {
      const analysis = shellAnalyses.get(call) ?? analyzeShellCommand(call.command, cwd);
      for (const wp of analysis.shellWritePaths) {
        const resolvedTarget = resolveFileTarget(wp, cwd);
        const resolvedWorkspaceRoot = fs.existsSync(workspaceRoot) ? fs.realpathSync(workspaceRoot) : workspaceRoot;
        const rel = path.relative(resolvedWorkspaceRoot, resolvedTarget).split(path.sep).join("/");
        if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
          const writeErr = checkProhibitedWriteRelPath(rel);
          if (writeErr) return deny(writeErr);
        }
      }
      for (const azdCall of analysis.azdCalls) {
        if (azdCall.subcommand === "init") {
          return deny(
            "APEX guardrail blocked 'azd init': APEX generates co-located 'infra/{bicep|terraform}/{project}/azure.yaml' (infra.path: .) in CodeGen — never scaffold repo-root azure.yaml or .azure/ via azd init.",
          );
        }
        if (azdCall.subcommand && AZD_FENCED_SUBCOMMANDS.has(azdCall.subcommand)) {
          if (!isValidCoLocatedInfraProjectPath(workspaceRoot, azdCall.effectiveDir)) {
            return deny(
              "APEX guardrail blocked non-co-located 'azd' execution: run azd from 'infra/{bicep|terraform}/{project}' (or pass '-C infra/{bicep|terraform}/{project}') so azure.yaml and .azure/ remain co-located per project.",
            );
          }
        }
      }
    }
  }

  let matchedRule = null;
  let matchedCommand = "";
  let matchedDirs = [];
  for (const call of calls) {
    if (!SHELL_TOOLS.has(call.toolName)) continue;
    const analysis = shellAnalyses.get(call) ?? analyzeShellCommand(call.command, cwd);
    if (analysis.mutatingMatch) {
      matchedRule = analysis.mutatingMatch;
      matchedCommand = call.command;
      matchedDirs = analysis.mutatingDirs;
      break;
    }
  }
  if (!matchedRule) return null;

  const target = resolveTargetProject(matchedCommand, matchedDirs, projects);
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
    const output = serializePreToolDecision(payload, decision);
    if (output) {
      process.stdout.write(`${JSON.stringify(output)}\n`);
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
