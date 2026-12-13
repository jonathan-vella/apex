import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  WorkspaceContainmentError,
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
    (err) => err instanceof WorkspaceContainmentError && err.code === "SYMLINK_ESCAPES_WORKSPACE",
  );

  assert.throws(
    () => resolveContainedPath(ws, path.join("linked-outside", "new-child", "file.txt"), { allowMissing: true }),
    (err) => err instanceof WorkspaceContainmentError && err.code === "SYMLINK_ESCAPES_WORKSPACE",
  );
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
