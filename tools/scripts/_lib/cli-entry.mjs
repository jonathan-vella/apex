import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Determine whether the current module is executing as the direct CLI entrypoint,
 * supporting both direct source execution (`node tools/scripts/<name>.mjs`) and
 * `esbuild` code-split plugin bundles where `<server>/scripts/<name>.mjs` re-exports
 * shared implementation chunks under `<server>/chunks/*.mjs`.
 */
export function isDirectCliInvocation(scriptFilename, metaUrl) {
  if (globalThis.__APEX_MCP_BUNDLED__ || !process.argv[1]) return false;
  if (path.basename(process.argv[1]) !== scriptFilename) return false;
  const resolvedArgv = fs.existsSync(process.argv[1])
    ? fs.realpathSync(process.argv[1])
    : path.resolve(process.argv[1]);
  const metaPath = fileURLToPath(metaUrl);
  const resolvedMeta = fs.existsSync(metaPath) ? fs.realpathSync(metaPath) : path.resolve(metaPath);
  if (resolvedArgv === resolvedMeta) return true;
  return (
    path.basename(path.dirname(resolvedMeta)) === "chunks" &&
    path.resolve(path.dirname(resolvedMeta), "..", "scripts", scriptFilename) === resolvedArgv
  );
}
