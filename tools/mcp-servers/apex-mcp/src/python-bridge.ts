import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { assertWorkspacePath, ensureRecallCacheVersion, getPluginDataDir, getPluginRoot, logStderr } from "./paths.js";

export interface PythonProbe {
  executable: string | null;
  version: string | null;
  meetsMinimum: boolean;
  fts5Available: boolean;
  error: string | null;
}

function isolatedPythonEnvironment(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith("PYTHON")) delete env[key];
  }
  return { ...env, ...overrides };
}

function parsePythonVersion(output: string): [number, number, number] | null {
  const m = /Python\s+(\d+)\.(\d+)\.(\d+)/i.exec(output);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function probePython(): PythonProbe {
  const candidates = process.env.APEX_PYTHON
    ? [process.env.APEX_PYTHON]
    : process.platform === "win32"
      ? ["python", "py"]
      : ["python3", "python"];

  for (const bin of candidates) {
    const args = bin === "py" ? ["-3.15", "-I", "-S", "--version"] : ["-I", "-S", "--version"];
    const res = spawnSync(bin, args, {
      encoding: "utf8",
      env: isolatedPythonEnvironment(),
      shell: false,
      windowsHide: true,
      timeout: 10_000,
    });
    if (res.error || res.status !== 0) continue;
    const text = `${res.stdout || ""}${res.stderr || ""}`.trim();
    const parsed = parsePythonVersion(text);
    if (!parsed) continue;
    const version = parsed.join(".");
    const meetsMinimum = parsed[0] > 3 || (parsed[0] === 3 && parsed[1] >= 15);
    const ftsArgs =
      bin === "py"
        ? ["-3.15", "-I", "-S", "-c", "import sqlite3; c=sqlite3.connect(':memory:'); c.execute('CREATE VIRTUAL TABLE p USING fts5(x)'); print('FTS5_OK')"]
        : ["-I", "-S", "-c", "import sqlite3; c=sqlite3.connect(':memory:'); c.execute('CREATE VIRTUAL TABLE p USING fts5(x)'); print('FTS5_OK')"];
    const fts = spawnSync(bin, ftsArgs, {
      encoding: "utf8",
      env: isolatedPythonEnvironment(),
      shell: false,
      windowsHide: true,
      timeout: 10_000,
    });
    return {
      executable: bin,
      version,
      meetsMinimum,
      fts5Available: fts.status === 0 && (fts.stdout || "").includes("FTS5_OK"),
      error: null,
    };
  }
  return {
    executable: null,
    version: null,
    meetsMinimum: false,
    fts5Available: false,
    error: "Python 3.15+ not found on PATH",
  };
}

function resolveRecallPythonPath(pluginRoot: string): string {
  const canonicalPluginRoot = assertWorkspacePath(path.resolve(pluginRoot), ".", { allowRoot: true }).realPath;
  const candidates = [
    path.join(canonicalPluginRoot, "server", "python"),
    path.join(canonicalPluginRoot, "tools", "apex-recall", "src"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "apex_recall", "__main__.py"))) {
      return assertWorkspacePath(canonicalPluginRoot, dir).realPath;
    }
  }
  throw new Error(`Bundled apex_recall package not found under ${pluginRoot}`);
}

export function resolveGovernanceScript(
  pluginRoot: string = getPluginRoot(),
  scriptName: "discover.py" | "render_cached_governance.py" = "discover.py",
): string {
  const canonicalPluginRoot = assertWorkspacePath(path.resolve(pluginRoot), ".", { allowRoot: true }).realPath;
  const candidates = [
    path.join(canonicalPluginRoot, "server", "python", scriptName),
    path.join(canonicalPluginRoot, "skills", "apex-azure-governance-discovery", "scripts", scriptName),
    path.join(canonicalPluginRoot, "plugins", "apex", "skills", "apex-azure-governance-discovery", "scripts", scriptName),
  ];
  for (const script of candidates) {
    if (fs.existsSync(script)) return assertWorkspacePath(canonicalPluginRoot, script).realPath;
  }
  throw new Error(`Bundled ${scriptName} not found under ${pluginRoot}`);
}

export function resolveDiscoverScript(pluginRoot: string = getPluginRoot()): string {
  return resolveGovernanceScript(pluginRoot, "discover.py");
}

export function runApexRecall(
  args: string[],
  workspaceRoot: string,
  options: { pluginRoot?: string; pluginDataDir?: string; timeoutMs?: number } = {},
): { exitCode: number; parsed: unknown; stdout: string; stderr: string; cacheRebuilt: boolean } {
  const pluginRoot = assertWorkspacePath(options.pluginRoot || getPluginRoot(), ".", { allowRoot: true }).realPath;
  const pluginDataDir = options.pluginDataDir || getPluginDataDir();
  const cacheInfo = ensureRecallCacheVersion(pluginDataDir);
  const pythonSrc = resolveRecallPythonPath(pluginRoot);

  const probe = probePython();
  if (!probe.executable) {
    throw new Error(probe.error || "Python 3.15+ is required for apex-recall");
  }

  const isolatedModuleLauncher =
    "import runpy,sys; source=sys.argv.pop(1); sys.path.insert(0,source); runpy.run_module('apex_recall',run_name='__main__')";
  const pyArgs =
    probe.executable === "py"
      ? ["-3.15", "-I", "-S", "-B", "-c", isolatedModuleLauncher, pythonSrc, ...args]
      : ["-I", "-S", "-B", "-c", isolatedModuleLauncher, pythonSrc, ...args];

  const res = spawnSync(probe.executable, pyArgs, {
    cwd: workspaceRoot,
    env: isolatedPythonEnvironment({
      APEX_ROOT: workspaceRoot,
      APEX_PLUGIN_ROOT: pluginRoot,
      APEX_PLUGIN_DATA: pluginDataDir,
      PLUGIN_DATA: pluginDataDir,
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONUTF8: "1",
    }),
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: options.timeoutMs ?? 60_000,
  });

  if (res.error) {
    logStderr("error", "apex-recall subprocess failed", { error: res.error.message });
    throw res.error;
  }

  const stdout = (res.stdout || "").trim();
  const stderr = (res.stderr || "").trim();
  let parsed: unknown = null;
  if (stdout) {
    try {
      parsed = JSON.parse(stdout);
    } catch {
      parsed = { raw: stdout };
    }
  }

  return {
    exitCode: res.status ?? 1,
    parsed,
    stdout,
    stderr,
    cacheRebuilt: cacheInfo.rebuilt,
  };
}

export function runDiscoverPy(
  args: string[],
  workspaceRoot: string,
  options: { pluginRoot?: string; timeoutMs?: number; script?: "discover.py" | "render_cached_governance.py" } = {},
): { exitCode: number; statusLine: unknown; stdout: string; stderr: string } {
  const pluginRoot = assertWorkspacePath(options.pluginRoot || getPluginRoot(), ".", { allowRoot: true }).realPath;
  const scriptName = options.script || "discover.py";
  const scriptPath = resolveGovernanceScript(pluginRoot, scriptName);
  const probe = probePython();
  if (!probe.executable) {
    throw new Error(probe.error || `Python 3.15+ is required for ${scriptName}`);
  }

  const trustedScriptDir = path.dirname(scriptPath);
  const isolatedScriptLauncher =
    "import runpy,sys; trusted=sys.argv.pop(1); script=sys.argv.pop(1); sys.path.insert(0,trusted); runpy.run_path(script,run_name='__main__')";
  const pyArgs =
    probe.executable === "py"
      ? ["-3.15", "-I", "-S", "-B", "-c", isolatedScriptLauncher, trustedScriptDir, scriptPath, ...args]
      : ["-I", "-S", "-B", "-c", isolatedScriptLauncher, trustedScriptDir, scriptPath, ...args];
  const res = spawnSync(probe.executable, pyArgs, {
    cwd: workspaceRoot,
    env: isolatedPythonEnvironment({
      APEX_ROOT: workspaceRoot,
      APEX_PLUGIN_ROOT: pluginRoot,
    }),
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: options.timeoutMs ?? 120_000,
  });

  if (res.error) {
    logStderr("error", "discover.py subprocess failed", { error: res.error.message });
    throw res.error;
  }

  const stdout = (res.stdout || "").trim();
  const stderr = (res.stderr || "").trim();
  const firstLine = stdout.split(/\r?\n/)[0] || "";
  let statusLine: unknown = null;
  if (firstLine) {
    try {
      statusLine = JSON.parse(firstLine);
    } catch {
      statusLine = { raw: firstLine };
    }
  }

  return {
    exitCode: res.status ?? 1,
    statusLine,
    stdout,
    stderr,
  };
}
