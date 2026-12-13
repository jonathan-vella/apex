/**
 * Schema resolution helper for in-process bundling and standalone CLI execution.
 *
 * Resolution order:
 * 1. Explicit `schema` object injected by caller (e.g. `apex-mcp` bundle).
 * 2. Explicit `schemaPath` or `schemaDir` passed by caller.
 * 3. `${APEX_PLUGIN_ROOT}/tools/schemas/<name>` when running inside an Agent Plugin.
 * 4. Default `<repo>/tools/schemas/<name>` relative to this module.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCHEMAS_DIRS = [
  path.resolve(HERE, "../schemas"),
  path.resolve(HERE, "../../schemas"),
];

export function resolveSchemaPath(schemaFileName, options = {}) {
  if (options.schemaPath) return path.resolve(options.schemaPath);
  if (options.schemaDir) return path.resolve(options.schemaDir, schemaFileName);
  const pluginRoot = (process.env.APEX_PLUGIN_ROOT || process.env.PLUGIN_ROOT || "").trim();
  if (pluginRoot) {
    for (const relDir of ["server/schemas", "tools/schemas"]) {
      const candidate = path.resolve(pluginRoot, relDir, schemaFileName);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  for (const dir of DEFAULT_SCHEMAS_DIRS) {
    const candidate = path.resolve(dir, schemaFileName);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.resolve(DEFAULT_SCHEMAS_DIRS[1], schemaFileName);
}

export function loadSchema(schemaFileName, options = {}) {
  if (options.schema && typeof options.schema === "object") {
    return options.schema;
  }
  const fullPath = resolveSchemaPath(schemaFileName, options);
  return JSON.parse(fs.readFileSync(fullPath, "utf8"));
}
