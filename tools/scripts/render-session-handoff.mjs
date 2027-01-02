#!/usr/bin/env node
import fs from "node:fs";
import { isDirectCliInvocation } from "./_lib/cli-entry.mjs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import "./_lib/safe-exec-path.mjs";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { ARTIFACT_HEADINGS } from "./_lib/artifact-headings.mjs";
import { parseFrontmatter } from "./_lib/parse-frontmatter.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const digest = (content) => crypto.createHash("sha256").update(content).digest("hex");
const inline = (value) => {
  const text = String(value);
  if (/[\r\n]/.test(text)) throw new Error("Multiline handoff values require owner reconciliation");
  return text;
};

export function renderHandoff(view, { owner, operation }) {
  if (!view.session?.steps || !view.project) throw new Error("Authoritative project state is required");
  const session = view.session;
  for (const result of Object.values(session.effective_reviews || {})) {
    if (
      result.status !== "current" ||
      (result.gate_status === "blocked" && !Object.keys(session.risk_authorizations || {}).length)
    )
      throw new Error("Required current review is invalid or unresolved; return to its owner");
  }
  const action = /CodeGen$/.test(owner)
    ? "codegen"
    : /Deploy$/.test(owner)
      ? "deploy"
      : owner === "As-Built" || owner === "08-As-Built"
        ? "deployment-complete"
        : "plan-complete";
  const readiness = session.gate_readiness?.[action];
  if (readiness?.status === "blocked") throw new Error(`Requested ${action} gate is blocked: ${readiness.error}`);
  if (Object.keys(session.risk_authorizations || {}).length && !readiness)
    throw new Error("Current action-specific authorization evaluation required");
  const reviewFindings = Object.values(session.effective_reviews || {}).flatMap(
    (review) => review.unresolved_findings || [],
  );
  const unresolved =
    readiness?.status === "exception-authorized" ? readiness.unresolved_findings || reviewFindings : reviewFindings;
  const lines = [
    `# ${inline(view.project)} - Handoff`,
    `Next owner: ${inline(owner)} | Requested operation: ${inline(operation)}`,
    "",
  ];
  const sections = ARTIFACT_HEADINGS["00-handoff.md"];
  const bodies = [
    Object.entries(session.steps).map(([step, value]) =>
      value.status === "stale"
        ? `- Step ${inline(step)}: stale (${inline(value.stale_because || "an upstream step was reopened")}); redo after its predecessor.`
        : `- Step ${inline(step)}: ${inline(value.status)}${value.completed_environments ? ` (${value.completed_environments.map(inline).join(", ")})` : ""}.`,
    ),
    ["iac_tool", "region", "deployment_strategy", "plan_status"]
      .filter((key) => session.decisions?.[key] !== undefined)
      .map((key) => `- ${key}: ${inline(session.decisions[key])}`),
    [
      ...unresolved.map(
        (finding) =>
          `- Unresolved must_fix ${inline(finding.id)}: ${readiness?.status === "exception-authorized" ? "risk-accepted" : "unresolved"}, not closed; owner=${inline(finding.owner)}; impact=${inline(finding.residual_impact)}.`,
      ),
      ...(session.open_findings || []).map(
        (finding) => `- Recorded finding (owner must reconcile): ${inline(finding)}`,
      ),
    ],
    [
      `- Requested next owner: ${inline(owner)}; this label is not native selection evidence.`,
      "- This handoff grants no new approval, review allowance, deployment permission or data-plane access.",
      "- Preserve frozen inputs and current reviews; incomplete evidence returns to its owner.",
      ...Object.entries(session.environment_readiness || {}).flatMap(([environment, actions]) =>
        Object.entries(actions)
          .filter(([, result]) => result.status === "blocked")
          .map(
            ([action, result]) =>
              `- ${inline(environment)} ${inline(action)} held: ${result.holds.map((hold) => `${inline(hold.owner)}: ${inline(hold.release_condition)}`).join("; ")}.`,
          ),
      ),
      ...(readiness?.status === "exception-authorized"
        ? [
            `- ${action}: exception-authorized only for ${inline(readiness.scope.kind)} / ${inline(readiness.scope.environment)}; review verdict unchanged.`,
          ]
        : []),
    ],
    [
      ...Object.entries(session.review_selections || {}).map(
        ([step, record]) =>
          `- Step ${inline(step)} selection: ${inline(record.path)}; ${inline(record.input_coverage)}.`,
      ),
      ...Object.entries(session.effective_reviews || {}).flatMap(([step, review]) =>
        (review.reviews || []).map(
          (item) => `- Step ${inline(step)} current review: ${inline(item.path)}; input=${inline(item.artifact)}.`,
        ),
      ),
      ...Object.entries(session.effective_reviews || {})
        .filter(([, review]) => review.review_skip)
        .map(
          ([step, review]) =>
            `- Step ${inline(step)} review intentionally skipped: ${inline((review.skip_reasons || []).join("; ") || "recorded exception")}; not review evidence.`,
        ),
    ],
    (view.artifacts || [])
      .filter((artifact) =>
        /(?:04-(?:iac-contract|environment-manifest|policy-property-map)|sku-manifest|05-iac-handoff)\.json$/.test(
          artifact.file,
        ),
      )
      .map((artifact) => `- ${inline(artifact.file)}`),
  ];
  if (!bodies[2].length)
    bodies[2].push("- No blocking entries in recall; check selected reviews and current preflight before advancement.");
  for (const [index, heading] of sections.entries()) lines.push(heading, "", ...bodies[index], "");
  if (lines.length >= 60)
    throw new Error(
      `Required handoff content exceeds limit (${lines.length} lines); reconcile findings, never truncate`,
    );
  return `${lines.join("\n").trimEnd()}\n`;
}

export function writeHandoff(destination, text, expectedSha) {
  const directory = path.dirname(destination);
  if (fs.realpathSync(directory) !== path.resolve(directory))
    throw new Error("Handoff directory must not traverse symlinks");
  const lock = `${destination}.write-lock`;
  const handle = fs.openSync(lock, "wx");
  let scratch;
  try {
    const check = () => {
      const stat = fs.lstatSync(destination, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink() || (stat && !stat.isFile()))
        throw new Error("Handoff must be a regular non-symlink file");
      if (stat && (!expectedSha || digest(fs.readFileSync(destination)) !== expectedSha)) {
        throw new Error("Existing handoff changed or replacement not authorized with --expected-sha");
      }
      if (!stat && expectedSha) throw new Error("Expected handoff is missing");
      return stat;
    };
    const original = check();
    scratch = fs.mkdtempSync(path.join(directory, ".handoff-"));
    const temporary = path.join(scratch, "content.md");
    fs.writeFileSync(temporary, text, { flag: "wx" });
    check();
    if (original) fs.renameSync(temporary, destination);
    else fs.linkSync(temporary, destination);
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    fs.closeSync(handle);
    fs.unlinkSync(lock);
  }
}

export function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      project: { type: "string" },
      owner: { type: "string" },
      operation: { type: "string" },
      write: { type: "boolean" },
      "expected-sha": { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(
      "Usage: render-session-handoff.mjs --project NAME --owner 'Exact agent name' --operation SCOPE [--write --expected-sha SHA]\nDefault: stdout only. Existing files require exact SHA for replacement. No state transition occurs.",
    );
    return 0;
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(values.project || "") || !values.owner || !values.operation)
    throw new Error("Project, owner and operation are required");
  const here = path.dirname(fileURLToPath(import.meta.url));
  const pluginRoot = path.resolve(
    process.env.APEX_PLUGIN_ROOT || process.env.PLUGIN_ROOT || path.resolve(here, "../.."),
  );
  const agentsDirs = [
    path.join(pluginRoot, "com.github.copilot/agents"),
    path.join(pluginRoot, "plugins/apex/com.github.copilot/agents"),
  ];
  const agentsDir = agentsDirs.find((d) => fs.existsSync(d));
  const owners = agentsDir
    ? fs
        .readdirSync(agentsDir)
        .filter((f) => f.endsWith(".agent.md"))
        .map((f) => parseFrontmatter(fs.readFileSync(path.join(agentsDir, f), "utf8"))?.name)
        .filter(Boolean)
    : [];
  if (owners.length > 0 && !owners.includes(values.owner)) {
    throw new Error(`Unknown next owner "${values.owner}"; expected one of: ${owners.join(", ")}`);
  }
  const root = path.resolve(process.env.APEX_ROOT || process.cwd());
  const pyDir = [
    path.join(pluginRoot, "server/python"),
    path.join(pluginRoot, "tools/apex-recall/src"),
  ].find((candidate) => fs.existsSync(path.join(candidate, "apex_recall", "__main__.py")));
  const pyBin = process.env.APEX_PYTHON || (process.platform === "win32" ? "python" : "python3");
  if (!pyDir) throw new Error(`Bundled apex_recall package not found under ${pluginRoot}`);
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith("PYTHON")) delete env[key];
  }
  Object.assign(env, {
    APEX_ROOT: root,
    APEX_PLUGIN_ROOT: pluginRoot,
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONUTF8: "1",
  });
  const launcher =
    "import runpy,sys; source=sys.argv.pop(1); sys.path.insert(0,source); runpy.run_module('apex_recall',run_name='__main__')";
  const result = spawnSync(
    pyBin,
    ["-I", "-S", "-B", "-c", launcher, pyDir, "show", values.project, "--json"],
    {
      cwd: root,
      encoding: "utf8",
      env,
      windowsHide: true,
    },
  );
  if (result.status !== 0) throw new Error(`Recall view unavailable: ${result.stderr}`);
  const text = renderHandoff(JSON.parse(result.stdout), values);
  if (!values.write) {
    console.log(text);
    return 0;
  }
  const destination = path.join(root, "agent-output", values.project, "00-handoff.md");
  writeHandoff(destination, text, values["expected-sha"]);
  console.log(`Handoff written: ${destination}`);
  return 0;
}

if (isDirectCliInvocation("render-session-handoff.mjs", import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
