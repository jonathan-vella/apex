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
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import "./safe-exec-path.mjs";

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

export function isWithinRoot(rootPath, candidatePath, caseInsensitive = process.platform === "win32") {
  const rootCmp = normalizeForCompare(rootPath, caseInsensitive);
  const candCmp = normalizeForCompare(candidatePath, caseInsensitive);
  if (rootCmp === candCmp) return true;
  const rel = path.relative(rootCmp, candCmp);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function normalizeTargetPath(targetPath) {
  if (path.win32.isAbsolute(targetPath) || path.posix.isAbsolute(targetPath)) {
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
    process.platform !== "win32" && (/^[A-Za-z]:[\\/]/.test(targetPath) || /^\\\\[^\\]/.test(targetPath));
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
 * True when `filePath` stays inside the workspace and is a regular file or does not exist.
 */
export function isContainedFileOrMissing(workspaceRoot, filePath) {
  try {
    const { realPath } = resolveContainedPath(workspaceRoot, filePath, { allowMissing: true });
    return !fs.existsSync(realPath) || fs.statSync(realPath).isFile();
  } catch {
    return false;
  }
}

/**
 * `globSync` from the workspace, throwing if a match is a link or resolves outside it.
 */
export function globContainedFiles(workspaceRoot, pattern) {
  const root = path.resolve(workspaceRoot);
  resolveContainedPath(root, root); // rejects a linked root before it is scanned
  return fs.globSync(pattern, { cwd: root }).map((match) => {
    const file = path.resolve(root, match);
    resolveContainedPath(root, file);
    return file;
  });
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

/**
 * Atomically replace a contained regular file without following a destination symlink.
 *
 * The exclusive temporary file is created in the already-contained parent directory,
 * so the final rename is a same-directory atomic replacement rather than a truncate.
 */
export function atomicWriteContainedFile(workspaceRoot, targetPath, data, options = {}) {
  const target = resolveContainedPath(workspaceRoot, targetPath, { allowMissing: true });
  const relative = path.relative(target.realRoot, target.realPath);
  if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new WorkspaceContainmentError(`Output path escapes workspace: ${targetPath}`);
  }
  const posixLauncher = [
      "import os,stat,sys",
      "root=sys.argv[1]",
      "relative=sys.argv[2].split(os.sep)",
      "mode=int(sys.argv[3],8)",
      "flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW",
      "root_fd=os.open(root,flags)",
      "parent_fd=root_fd",
      "temp=None",
      "try:",
      " for component in relative[:-1]:",
      "  try: next_fd=os.open(component,flags,dir_fd=parent_fd)",
      "  except FileNotFoundError:",
      "   os.mkdir(component,mode=0o755,dir_fd=parent_fd)",
      "   next_fd=os.open(component,flags,dir_fd=parent_fd)",
      "  if parent_fd != root_fd: os.close(parent_fd)",
      "  parent_fd=next_fd",
      " temp='.'+relative[-1]+'.'+sys.argv[4]+'.tmp'",
      " fd=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,mode,dir_fd=parent_fd)",
      " try:",
      "  data=sys.stdin.buffer.read()",
      "  while data:",
      "   written=os.write(fd,data)",
      "   data=data[written:]",
      "  os.fsync(fd)",
      " finally: os.close(fd)",
      " try: info=os.stat(relative[-1],dir_fd=parent_fd,follow_symlinks=False)",
      " except FileNotFoundError: info=None",
      " if info is not None and not stat.S_ISREG(info.st_mode): raise OSError('Output target must be a regular file')",
      " os.replace(temp,relative[-1],src_dir_fd=parent_fd,dst_dir_fd=parent_fd)",
      " os.fsync(parent_fd)",
      "finally:",
      " if temp is not None:",
      "  try: os.unlink(temp,dir_fd=parent_fd)",
      "  except FileNotFoundError: pass",
      " if parent_fd != root_fd: os.close(parent_fd)",
      " os.close(root_fd)",
    ];
  const windowsLauncher = [
    "import ctypes,os,stat,sys",
    "root=os.path.abspath(sys.argv[1])",
    "parts=sys.argv[2].split(os.sep)",
    "target=os.path.abspath(os.path.join(root,*parts))",
    "if os.path.commonpath([root,target]) != root: raise OSError('Output path escapes workspace')",
    "parent=os.path.dirname(target)",
    "os.makedirs(parent,exist_ok=True)",
    "kernel32=ctypes.windll.kernel32",
    "kernel32.CreateFileW.restype=ctypes.c_void_p",
    "kernel32.GetFileAttributesW.restype=ctypes.c_uint32",
    "kernel32.GetLongPathNameW.restype=ctypes.c_uint32",
    "def normalize_windows_path(value):",
    " value=value.removeprefix('\\\\\\\\?\\\\')",
    " if value.startswith('UNC\\\\'): value='\\\\\\\\'+value[4:]",
    " buffer=ctypes.create_unicode_buffer(32768)",
    " length=kernel32.GetLongPathNameW(value,buffer,len(buffer))",
    " return os.path.normcase(os.path.abspath(buffer.value if length else value))",
    "attributes=kernel32.GetFileAttributesW(parent)",
    "if attributes == 0xFFFFFFFF or attributes & 0x400: raise OSError('Output parent is missing or linked')",
    "handle=kernel32.CreateFileW(parent,0x80000000,0x00000003,None,3,0x02000000|0x00200000,None)",
    "if handle == ctypes.c_void_p(-1).value: raise OSError(ctypes.get_last_error(),'Cannot pin output parent')",
    "temp=None",
    "try:",
    " buffer=ctypes.create_unicode_buffer(32768)",
    " length=kernel32.GetFinalPathNameByHandleW(handle,buffer,len(buffer),0)",
    " if not length: raise OSError(ctypes.get_last_error(),'Cannot resolve pinned output parent')",
    " if normalize_windows_path(buffer.value) != normalize_windows_path(parent): raise OSError('Output parent changed while opening')",
    " temp=os.path.join(parent,'.'+os.path.basename(target)+'.'+sys.argv[4]+'.tmp')",
    " fd=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_BINARY,int(sys.argv[3],8))",
    " try:",
    "  data=sys.stdin.buffer.read()",
    "  while data:",
    "   written=os.write(fd,data)",
    "   data=data[written:]",
    "  os.fsync(fd)",
    " finally: os.close(fd)",
    " target_attributes=kernel32.GetFileAttributesW(target)",
    " if target_attributes != 0xFFFFFFFF and target_attributes & 0x400: raise OSError('Output target cannot be a link')",
    " try: info=os.stat(target,follow_symlinks=False)",
    " except FileNotFoundError: info=None",
    " if info is not None and not stat.S_ISREG(info.st_mode): raise OSError('Output target must be a regular file')",
    " os.replace(temp,target)",
    "finally:",
    " if temp is not None:",
    "  try: os.unlink(temp)",
    "  except FileNotFoundError: pass",
    " kernel32.CloseHandle(handle)",
  ];
  const launcher = (process.platform === "win32" ? windowsLauncher : posixLauncher).join("\n");
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, options.encoding ?? "utf8");
  const python = process.env.APEX_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const result = spawnSync(
    python,
    ["-I", "-S", "-B", "-c", launcher, target.realRoot, relative, (options.mode ?? 0o666).toString(8), randomUUID()],
    {
      input: bytes,
      encoding: null,
      windowsHide: true,
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("PYTHON"))),
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new WorkspaceContainmentError(
      `Pinned atomic write failed for ${targetPath}: ${(result.stderr ?? Buffer.alloc(0)).toString("utf8").trim()}`,
      "ATOMIC_WRITE_FAILED",
    );
  }
  return resolveContainedPath(workspaceRoot, target.realPath);
}
