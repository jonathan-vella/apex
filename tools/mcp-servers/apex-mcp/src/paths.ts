import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveContainedPath } from "../../../scripts/_lib/workspace-containment.mjs";

export const RECALL_CACHE_SCHEMA_VERSION = "1";

export function logStderr(level: "info" | "warn" | "error", message: string, meta?: Record<string, unknown>): void {
  const payload = { ts: new Date().toISOString(), level, message, ...(meta ?? {}) };
  process.stderr.write(`${JSON.stringify(payload)}\n`);
}

export function getPluginRoot(): string {
  const envRoot = (process.env.APEX_PLUGIN_ROOT || process.env.PLUGIN_ROOT || "").trim();
  if (envRoot) return path.resolve(envRoot);
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
}

export function getPluginDataDir(): string {
  const envData = (process.env.APEX_PLUGIN_DATA || process.env.PLUGIN_DATA || "").trim();
  if (envData) return path.resolve(envData);
  return path.join(os.homedir(), ".apex", "plugin-data");
}

export function getPrivateStateRoot(): string {
  const xdg = (process.env.XDG_STATE_HOME || "").trim();
  const base = xdg ? path.resolve(xdg) : path.join(os.homedir(), ".local", "state");
  return path.join(base, "apex", "policy");
}

export function assertWorkspaceRoot(workspace: string): string {
  const { realRoot } = resolveContainedPath(workspace, ".", { allowRoot: true });
  return realRoot;
}

export function assertWorkspacePath(
  workspace: string,
  targetPath: string,
  options: { allowMissing?: boolean; allowRoot?: boolean } = {},
): { realRoot: string; realPath: string; relativePosix: string } {
  return resolveContainedPath(workspace, targetPath, options);
}

/**
 * Enforce schema-versioned derived FTS5 cache under `${PLUGIN_DATA}/recall/`.
 * If the recorded version differs from `schemaVersion`, remove stale `.db` files
 * so `apex-recall` rebuilds cleanly on the next call.
 */
export function ensureRecallCacheVersion(
  pluginDataDir: string = getPluginDataDir(),
  schemaVersion: string = process.env.APEX_RECALL_CACHE_SCHEMA_VERSION || RECALL_CACHE_SCHEMA_VERSION,
): { recallDir: string; rebuilt: boolean; version: string } {
  const recallDir = path.join(path.resolve(pluginDataDir), "recall");
  fs.mkdirSync(recallDir, { recursive: true, mode: 0o700 });
  // Refuse a linked cache directory or marker.
  const markerPath = resolveContainedPath(path.resolve(pluginDataDir), path.join("recall", ".schema-version"), {
    allowMissing: true,
  }).realPath;
  const current = fs.existsSync(markerPath) ? fs.readFileSync(markerPath, "utf8").trim() : null;
  if (current === schemaVersion) {
    return { recallDir, rebuilt: false, version: schemaVersion };
  }
  for (const entry of fs.readdirSync(recallDir, { withFileTypes: true })) {
    if (entry.isFile() && (entry.name.endsWith(".db") || entry.name.endsWith(".db-wal") || entry.name.endsWith(".db-shm"))) {
      fs.rmSync(path.join(recallDir, entry.name), { force: true });
    }
  }
  fs.writeFileSync(markerPath, `${schemaVersion}\n`, "utf8");
  return { recallDir, rebuilt: current !== null, version: schemaVersion };
}

export function worktreeCachePath(workspaceRoot: string, pluginDataDir: string = getPluginDataDir()): string {
  const realRoot = assertWorkspaceRoot(workspaceRoot);
  const hash = createHash("sha256").update(realRoot, "utf8").digest("hex").slice(0, 16);
  return path.join(path.resolve(pluginDataDir), "recall", `${hash}.db`);
}

export function resolveDataFile(fileName: string): string {
  const pluginRoot = getPluginRoot();
  const candidates = [
    path.join(pluginRoot, "server", "data", fileName),
    path.join(pluginRoot, "plugins", "apex", "server", "data", fileName),
    path.join(pluginRoot, ".github", "data", fileName),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`Bundled data file not found: ${fileName} (checked under ${pluginRoot})`);
}

export function resolveWorkflowGraphFile(): string {
  const pluginRoot = getPluginRoot();
  const candidates = [
    path.join(pluginRoot, "server", "data", "workflow-graph.json"),
    path.join(pluginRoot, "skills", "apex-workflow-engine", "templates", "workflow-graph.json"),
    path.join(pluginRoot, "plugins", "apex", "skills", "apex-workflow-engine", "templates", "workflow-graph.json"),
    path.join(pluginRoot, ".github", "skills", "apex-workflow-engine", "templates", "workflow-graph.json"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`workflow-graph.json not found under ${pluginRoot}`);
}
