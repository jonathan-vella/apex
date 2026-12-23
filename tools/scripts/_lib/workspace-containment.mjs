/**
 * Realpath-aware Windows/POSIX workspace containment and POSIX artifact-path normalization.
 *
 * Never relies on lexical `path.resolve` alone:
 * - Existing targets are checked via `fs.realpathSync` so symlinks/junctions escaping the workspace fail closed.
 * - Non-existent targets (`allowMissing: true`) walk up to the nearest existing ancestor, realpath that ancestor,
 *   verify containment, and ensure remaining segments stay strictly within it.
 * - Windows drive-letter/case differences are normalized so `c:\Repo` and `C:\repo` match while `D:\other` is rejected.
 */

import fs from "node:fs";
import path from "node:path";

export class WorkspaceContainmentError extends Error {
  constructor(message, code = "WORKSPACE_CONTAINMENT_VIOLATION") {
    super(message);
    this.name = "WorkspaceContainmentError";
    this.code = code;
  }
}

function normalizeForCompare(filePath, caseInsensitive) {
  const normalized = path.resolve(filePath);
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

function isWithinRoot(rootPath, candidatePath, caseInsensitive) {
  const rootCmp = normalizeForCompare(rootPath, caseInsensitive);
  const candCmp = normalizeForCompare(candidatePath, caseInsensitive);
  if (rootCmp === candCmp) return true;
  const rel = path.relative(rootCmp, candCmp);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function normalizeTargetPath(targetPath) {
  if (path.win32.isAbsolute(targetPath) || path.posix.isAbsolute(targetPath) || /^[\\/]{2}/.test(targetPath)) {
    return targetPath;
  }
  return targetPath.replace(/[\\/]/g, path.sep);
}

function relativeSegments(rootPath, candidatePath) {
  const relative = path.relative(rootPath, candidatePath);
  if (relative === "") return [];
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new WorkspaceContainmentError(
      `Path escapes workspace root: ${candidatePath}`,
      "PATH_ESCAPES_WORKSPACE",
    );
  }
  return relative.split(path.sep);
}

function inspectPathSegments(realRoot, segments, targetPath, allowMissing) {
  let cursor = realRoot;
  let realCursor = realRoot;
  const pending = [];
  let missing = false;

  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    if (missing) {
      pending.push(segment);
      continue;
    }
    let metadata;
    try {
      metadata = fs.lstatSync(cursor);
    } catch (err) {
      if (allowMissing && err.code === "ENOENT") {
        missing = true;
        pending.push(segment);
        continue;
      }
      throw err;
    }
    if (metadata.isSymbolicLink()) {
      throw new WorkspaceContainmentError(
        `Symbolic links and junctions are not permitted in workspace paths: ${targetPath}`,
        "LINKED_WORKSPACE_PATH",
      );
    }
    const resolved = fs.realpathSync(cursor);
    if (!isWithinRoot(realRoot, resolved, process.platform === "win32")) {
      throw new WorkspaceContainmentError(
        `Resolved path escapes workspace root: ${targetPath}`,
        "SYMLINK_ESCAPES_WORKSPACE",
      );
    }
    realCursor = resolved;
  }

  return {
    missing,
    realPath: missing ? path.resolve(realCursor, ...pending) : realCursor,
  };
}

/**
 * Resolve `targetPath` relative to `workspaceRoot` and verify via `realpathSync` that it stays
 * strictly contained within `workspaceRoot`.
 *
 * @param {string} workspaceRoot - Absolute or resolvable workspace root directory (must exist).
 * @param {string} targetPath - Relative or absolute path to validate.
 * @param {object} [options]
 * @param {boolean} [options.allowMissing=false] - Allow validating a not-yet-created file/directory.
 * @param {boolean} [options.allowRoot=true] - Allow `targetPath` to resolve to `workspaceRoot` itself.
 * @param {boolean} [options.caseInsensitive] - Override case-insensitivity (defaults to `process.platform === "win32"`).
 * @returns {{ realRoot: string, realPath: string, relativePosix: string }}
 */
export function resolveContainedPath(workspaceRoot, targetPath, options = {}) {
  const {
    allowMissing = false,
    allowRoot = true,
    caseInsensitive = process.platform === "win32",
  } = options;

  if (typeof workspaceRoot !== "string" || workspaceRoot.trim() === "") {
    throw new WorkspaceContainmentError("workspaceRoot must be a non-empty path", "INVALID_WORKSPACE_ROOT");
  }
  if (typeof targetPath !== "string" || targetPath.trim() === "") {
    throw new WorkspaceContainmentError("targetPath must be a non-empty path", "INVALID_TARGET_PATH");
  }
  if (workspaceRoot.includes("\0") || targetPath.includes("\0")) {
    throw new WorkspaceContainmentError("Null bytes are not permitted in paths", "NULL_BYTE_PATH");
  }

  try {
    const rootMetadata = fs.lstatSync(path.resolve(workspaceRoot));
    if (rootMetadata.isSymbolicLink()) {
      throw new WorkspaceContainmentError(
        `workspaceRoot must not be a symbolic link or junction: ${workspaceRoot}`,
        "LINKED_WORKSPACE_PATH",
      );
    }
  } catch (err) {
    if (err instanceof WorkspaceContainmentError) throw err;
    throw new WorkspaceContainmentError(
      `workspaceRoot does not exist or cannot be resolved: ${workspaceRoot} (${err.message})`,
      "MISSING_WORKSPACE_ROOT",
    );
  }

  let realRoot;
  try {
    realRoot = fs.realpathSync(path.resolve(workspaceRoot));
  } catch (err) {
    throw new WorkspaceContainmentError(
      `workspaceRoot does not exist or cannot be resolved: ${workspaceRoot} (${err.message})`,
      "MISSING_WORKSPACE_ROOT",
    );
  }

  const lexicalRoot = path.resolve(workspaceRoot);
  const normalizedTarget = normalizeTargetPath(targetPath);
  const isForeignWindowsAbsolute =
    process.platform !== "win32" && (path.win32.isAbsolute(targetPath) || /^[A-Za-z]:[\\/]/.test(targetPath));
  if (isForeignWindowsAbsolute) {
    throw new WorkspaceContainmentError(
      `Path uses an absolute path outside this platform: ${targetPath}`,
      "PATH_ESCAPES_WORKSPACE",
    );
  }
  const candidate = path.isAbsolute(normalizedTarget)
    ? path.resolve(normalizedTarget)
    : path.resolve(realRoot, normalizedTarget);

  if (!isWithinRoot(realRoot, candidate, caseInsensitive) && !isWithinRoot(lexicalRoot, candidate, caseInsensitive)) {
    throw new WorkspaceContainmentError(
      `Path escapes workspace root: ${targetPath}`,
      "PATH_ESCAPES_WORKSPACE",
    );
  }

  const candidateRelative = isWithinRoot(realRoot, candidate, caseInsensitive)
    ? relativeSegments(realRoot, candidate)
    : relativeSegments(lexicalRoot, candidate);
  let inspected;
  try {
    inspected = inspectPathSegments(realRoot, candidateRelative, targetPath, allowMissing);
  } catch (err) {
    if (err instanceof WorkspaceContainmentError) throw err;
    const code = err && typeof err === "object" && "code" in err ? err.code : null;
    if (!allowMissing && (code === "ENOENT" || code === "ENOTDIR")) {
      throw new WorkspaceContainmentError(
        `Target path does not exist: ${targetPath}`,
        "MISSING_TARGET_PATH",
      );
    }
    throw err;
  }
  const resolvedReal = inspected.realPath;

  if (!isWithinRoot(realRoot, resolvedReal, caseInsensitive)) {
    throw new WorkspaceContainmentError(
      `Resolved realpath escapes workspace root: ${targetPath}`,
      "SYMLINK_ESCAPES_WORKSPACE",
    );
  }

  const relNative = path.relative(
    normalizeForCompare(realRoot, caseInsensitive),
    normalizeForCompare(resolvedReal, caseInsensitive),
  );
  if (!allowRoot && relNative === "") {
    throw new WorkspaceContainmentError(
      `Path must be strictly inside workspace root, not the root itself: ${targetPath}`,
      "ROOT_NOT_ALLOWED",
    );
  }

  // Preserve original casing for the relative path where possible while normalizing separators to POSIX `/`.
  const exactRel = path.relative(realRoot, resolvedReal);
  const relativePosix = (exactRel === "" ? "." : exactRel).split(path.sep).join("/");

  return { realRoot, realPath: resolvedReal, relativePosix };
}

/**
 * Normalize a workspace-relative or contained absolute path to POSIX `/` format for durable artifacts.
 */
export function toPosixArtifactPath(workspaceRoot, targetPath, options = {}) {
  const { relativePosix } = resolveContainedPath(workspaceRoot, targetPath, {
    allowMissing: true,
    ...options,
  });
  return relativePosix;
}
