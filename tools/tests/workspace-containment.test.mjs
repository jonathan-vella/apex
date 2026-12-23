import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  WorkspaceContainmentError,
  atomicWriteContainedFile,
  resolveContainedPath,
  toPosixArtifactPath,
} from "../scripts/_lib/workspace-containment.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("resolves contained existing and missing paths and normalizes artifact paths to POSIX", (t) => {
  const ws = makeTempDir("apex-contain-ws-");
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  const nestedDir = path.join(ws, "agent-output", "demo", "_meta");
  fs.mkdirSync(nestedDir, { recursive: true });
  const existingFile = path.join(nestedDir, "00-session-state.json");
  fs.writeFileSync(existingFile, "{}\n", "utf8");

  const resolved = resolveContainedPath(ws, "agent-output/demo/_meta/00-session-state.json");
  assert.equal(resolved.relativePosix, "agent-output/demo/_meta/00-session-state.json");

  // Missing target rejected unless allowMissing: true
  assert.throws(
    () => resolveContainedPath(ws, "agent-output/demo/new-dir/output.json"),
    (err) => err instanceof WorkspaceContainmentError && err.code === "MISSING_TARGET_PATH",
  );

  const missingAllowed = resolveContainedPath(ws, "agent-output/demo/new-dir/output.json", {
    allowMissing: true,
  });
  assert.equal(missingAllowed.relativePosix, "agent-output/demo/new-dir/output.json");
  assert.equal(
    toPosixArtifactPath(ws, path.join("agent-output", "demo", "contracts", "04-iac-contract.json")),
    "agent-output/demo/contracts/04-iac-contract.json",
  );
});

test("rejects traversal, cross-workspace paths, null bytes, and root when allowRoot is false", (t) => {
  const ws = makeTempDir("apex-contain-a-");
  const other = makeTempDir("apex-contain-b-");
  t.after(() => {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  });

  const outsideFile = path.join(other, "secret.txt");
  fs.writeFileSync(outsideFile, "nope", "utf8");
  if (process.platform !== "win32") {
    const containedAbsolute = resolveContainedPath(ws, path.join(ws, "absolute-inside.json"), {
      allowMissing: true,
    });
    assert.equal(containedAbsolute.relativePosix, "absolute-inside.json");
  }

  assert.throws(
    () => resolveContainedPath(ws, "../escape.txt", { allowMissing: true }),
    (err) => err instanceof WorkspaceContainmentError && err.code === "PATH_ESCAPES_WORKSPACE",
  );

  assert.throws(
    () => resolveContainedPath(ws, outsideFile),
    (err) => err instanceof WorkspaceContainmentError && err.code === "PATH_ESCAPES_WORKSPACE",
  );

  assert.throws(
    () => resolveContainedPath(ws, "agent-output/\0evil.json", { allowMissing: true }),
    (err) => err instanceof WorkspaceContainmentError && err.code === "NULL_BYTE_PATH",
  );

  assert.throws(
    () => resolveContainedPath(ws, ".", { allowRoot: false }),
    (err) => err instanceof WorkspaceContainmentError && err.code === "ROOT_NOT_ALLOWED",
  );

  for (const alternate of ["..\\escape.txt", "C:\\outside.txt", "\\\\server\\share\\escape.txt"]) {
    assert.throws(
      () => resolveContainedPath(ws, alternate, { allowMissing: true }),
      (err) => err instanceof WorkspaceContainmentError && err.code === "PATH_ESCAPES_WORKSPACE",
      alternate,
    );
  }
});

test("rejects symlink/junction escapes for both existing targets and missing children", (t) => {
  const ws = makeTempDir("apex-contain-sym-ws-");
  const outside = makeTempDir("apex-contain-sym-out-");
  t.after(() => {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  const outsideSecret = path.join(outside, "outside.txt");
  fs.writeFileSync(outsideSecret, "secret", "utf8");

  const linkDir = path.join(ws, "linked-outside");
  // Directory junctions work without elevated privileges on Windows; regular dir symlinks on POSIX.
  fs.symlinkSync(outside, linkDir, process.platform === "win32" ? "junction" : "dir");

  assert.throws(
    () => resolveContainedPath(ws, path.join("linked-outside", "outside.txt")),
    (err) =>
      err instanceof WorkspaceContainmentError &&
      ["SYMLINK_ESCAPES_WORKSPACE", "LINKED_WORKSPACE_PATH"].includes(err.code),
  );

  assert.throws(
    () => resolveContainedPath(ws, path.join("linked-outside", "new-child", "file.txt"), { allowMissing: true }),
    (err) =>
      err instanceof WorkspaceContainmentError &&
      ["SYMLINK_ESCAPES_WORKSPACE", "LINKED_WORKSPACE_PATH"].includes(err.code),
  );
});

test("rejects in-workspace and dangling links, and detects missing ancestors replaced by links", (t) => {
  const ws = makeTempDir("apex-contain-links-");
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  const realDir = path.join(ws, "real");
  fs.mkdirSync(realDir);
  fs.writeFileSync(path.join(realDir, "inside.txt"), "inside", "utf8");
  const internalLink = path.join(ws, "internal-link");
  fs.symlinkSync(realDir, internalLink, process.platform === "win32" ? "junction" : "dir");
  assert.throws(
    () => resolveContainedPath(ws, path.join("internal-link", "inside.txt")),
    (err) => err instanceof WorkspaceContainmentError && err.code === "LINKED_WORKSPACE_PATH",
  );

  const rootLink = `${ws}-root-link`;
  fs.symlinkSync(ws, rootLink, process.platform === "win32" ? "junction" : "dir");
  t.after(() => fs.rmSync(rootLink, { force: true }));
  assert.throws(
    () => resolveContainedPath(rootLink, "real/inside.txt"),
    (err) => err instanceof WorkspaceContainmentError && err.code === "LINKED_WORKSPACE_PATH",
  );

  const dangling = path.join(ws, "dangling");
  fs.symlinkSync(path.join(ws, "not-created-yet"), dangling, process.platform === "win32" ? "junction" : "dir");
  assert.throws(
    () => resolveContainedPath(ws, path.join("dangling", "child.json"), { allowMissing: true }),
    (err) => err instanceof WorkspaceContainmentError && err.code === "LINKED_WORKSPACE_PATH",
  );

  const replaceable = path.join(ws, "replaceable");
  fs.mkdirSync(replaceable);
  const missing = resolveContainedPath(ws, path.join("replaceable", "new", "artifact.json"), { allowMissing: true });
  assert.equal(missing.relativePosix, "replaceable/new/artifact.json");
  fs.rmdirSync(replaceable);
  fs.symlinkSync(realDir, replaceable, process.platform === "win32" ? "junction" : "dir");
  assert.throws(
    () => resolveContainedPath(ws, path.join("replaceable", "new", "artifact.json"), { allowMissing: true }),
    (err) => err instanceof WorkspaceContainmentError && err.code === "LINKED_WORKSPACE_PATH",
  );
});

test("atomically replaces regular outputs without following destination links", (t) => {
  const ws = makeTempDir("apex-contain-atomic-");
  const outside = makeTempDir("apex-contain-atomic-out-");
  t.after(() => {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const target = path.join(ws, "artifact.json");
  fs.writeFileSync(target, "old", "utf8");
  const result = atomicWriteContainedFile(ws, target, '{"new":true}\n');
  assert.equal(result.realPath, target);
  assert.equal(fs.readFileSync(target, "utf8"), '{"new":true}\n');
  assert.equal(fs.readdirSync(ws).some((name) => name.endsWith(".tmp")), false);

  const linkedDir = path.join(ws, "linked");
  const outsideTarget = path.join(outside, "untouched.json");
  fs.writeFileSync(outsideTarget, "outside", "utf8");
  fs.symlinkSync(outside, linkedDir, process.platform === "win32" ? "junction" : "dir");
  assert.throws(
    () => atomicWriteContainedFile(ws, path.join(linkedDir, "untouched.json"), '{"bad":true}\n'),
    (err) => err instanceof WorkspaceContainmentError && err.code === "LINKED_WORKSPACE_PATH",
  );
  assert.equal(fs.readFileSync(outsideTarget, "utf8"), "outside");
});

test("handles Windows drive/case boundaries deterministically", (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-specific drive/case test");
    return;
  }
  const ws = makeTempDir("apex-contain-win-");
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  const sub = path.join(ws, "Agent-Output");
  fs.mkdirSync(sub, { recursive: true });

  // Case-variant workspace path must match on Windows.
  const lowerWs = ws.toLowerCase();
  const upperSub = path.join(ws.toUpperCase(), "AGENT-OUTPUT", "new.json");
  const res = resolveContainedPath(lowerWs, upperSub, { allowMissing: true });
  assert.ok(res.relativePosix.toLowerCase().endsWith("new.json"));

  // Different drive letter must fail closed.
  const otherDrive = ws.toUpperCase().startsWith("Z:") ? "Y:\\outside.json" : "Z:\\outside.json";
  assert.throws(
    () => resolveContainedPath(ws, otherDrive, { allowMissing: true }),
    (err) => err instanceof WorkspaceContainmentError && err.code === "PATH_ESCAPES_WORKSPACE",
  );
});
