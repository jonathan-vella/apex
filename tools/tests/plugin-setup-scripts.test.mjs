import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "../..");
const SETUP_SCRIPT = path.join(REPO_ROOT, "docs/plugin/scripts/setup-linux.sh");
const MACOS_SETUP_SCRIPT = path.join(REPO_ROOT, "docs/plugin/scripts/setup-macos.sh");
const WINDOWS_SETUP_SCRIPT = path.join(REPO_ROOT, "docs/plugin/scripts/setup-windows.ps1");
const PREREQS = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "docs/plugin/scripts/prereqs.json"), "utf8"));

function writeExecutable(filePath, contents) {
  fs.writeFileSync(filePath, contents, { mode: 0o755 });
}

test("run-sql.ps1 rejects sqlcmd directives in an approved SQL file", (t) => {
  if (spawnSync("pwsh", ["-v"]).status !== 0) return t.skip("pwsh unavailable");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-run-sql-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [index, directive] of [":r other.sql", "  :CONNECT evil", "!! whoami", "ED", "quit", "EXIT(SELECT 1)", "RESET", "on error ignore"].entries()) {
    const sqlFile = path.join(dir, `${index}.sql`);
    const sql = `SELECT 1;\n${directive}\n`;
    fs.writeFileSync(sqlFile, sql);
    const result = spawnSync("pwsh", ["-NoProfile", "-File", path.join(REPO_ROOT, "tools/scripts/run-sql.ps1"), sqlFile], {
      encoding: "utf8",
      env: {
        ...process.env,
        SQL_SERVER_FQDN: "server.invalid",
        SQL_DATABASE: "db",
        SQL_APPROVED_TARGET: "server.invalid/db",
        SQL_APPROVED_SHA256: createHash("sha256").update(sql).digest("hex"),
      },
    });
    assert.equal(result.status, 2, `${directive}: ${result.stderr}`);
    assert.match(result.stderr, /directives/);
  }
});

test("Agent Plugins 1.1 setup requires Copilot CLI 1.0.128 or later", () => {
  assert.equal(PREREQS.copilotCli, "1.0.128");
  assert.equal(PREREQS.copilotCliBuild, "1.0.128-2");
  assert.equal(PREREQS.uv, "0.14.0");
});

test("Linux setup uses user-local runtimes and does not require distro package versions", () => {
  const script = fs.readFileSync(SETUP_SCRIPT, "utf8");

  assert.match(script, /nodejs\.org\/dist\/v\$MIN_NODE/);
  assert.match(script, /SHASUMS256\.txt.*sha256sum -c -/s);
  assert.match(script, /if ! \(cd "\$tmp_dir" && grep -F "  \$archive_name" SHASUMS256\.txt \| sha256sum -c -\); then/);
  assert.match(script, /download_verified/);
  assert.match(script, /astral-sh\/uv\/releases\/download\/\$UV_VERSION/);
  assert.match(script, /"\$uv_bin" --version.*grep -Fqx "uv \$UV_VERSION"/);
  assert.match(script, /github\/copilot-cli\/releases\/download\/v\$MIN_COPILOT_CLI_BUILD/);
  assert.match(script, /run_verified_installer "https:\/\/aka\.ms\/InstallAzureCLIDeb"/);
  assert.match(script, /run_verified_installer "https:\/\/aka\.ms\/install-azd\.sh"/);
  assert.match(script, /dnf download --destdir "\$tmp_dir" libatomic/);
  assert.match(script, /dnf install -y libatomic/);
  assert.match(script, /python install "\$MIN_PYTHON"/);
  assert.match(script, /npm install --global --prefix "\$LOCAL_PREFIX" "lefthook@\$MIN_LEFTHOOK"/);
  assert.match(script, /terraform_\$\{MIN_TERRAFORM\}_SHA256SUMS.*sha256sum -c -/s);
  assert.match(script, /if ! \(cd "\$tmp_dir" && grep -F "  \$archive_name" SHA256SUMS \| sha256sum -c -\); then/);
  assert.match(script, /\$\{LD_LIBRARY_PATH:\+:\$LD_LIBRARY_PATH\}/);
  assert.doesNotMatch(script, /\$\{LD_LIBRARY_PATH:-\}/);
  assert.match(script, /find_bicep/);
  assert.match(script, /AZURE_CONFIG_DIR:-\$HOME\/\.azure/);
  assert.match(script, /login_profile/);
  assert.doesNotMatch(script, /setup_26\.x|dnf install -y python3\.15/);
});

test("setup scripts and plugin CI never pipe remote installers directly to a shell", () => {
  const pluginCi = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/plugin-ci.yml"), "utf8");
  const sources = [
    ["setup-linux.sh", fs.readFileSync(SETUP_SCRIPT, "utf8")],
    ["plugin-ci.yml", pluginCi],
  ];
  for (const [name, source] of sources) {
    assert.doesNotMatch(
      source,
      /\b(?:curl|wget)\b[^\n|]*\|[ \t]*(?:sudo[ \t]+)?(?:env [^\n|]+[ \t]+)?(?:ba)?sh\b/i,
      `${name} contains a remote pipe-to-shell installer`,
    );
  }
  assert.match(pluginCi, /sha256sum -c -/);
});

test("Linux setup continues when its marketplace is already registered", (t) => {
  const bash = spawnSync("bash", ["--version"], { encoding: "utf8" });
  if (bash.error?.code === "ENOENT") {
    t.skip("bash is not available");
    return;
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "apex-linux-setup-"));
  const home = path.join(tempRoot, "home");
  const bin = path.join(tempRoot, "bin");
  const log = path.join(tempRoot, "copilot.log");
  fs.mkdirSync(home);
  fs.mkdirSync(bin);

  writeExecutable(path.join(bin, "node"), '#!/usr/bin/env bash\necho "v99.0.0"\n');
  writeExecutable(
    path.join(bin, "python3"),
    `#!/usr/bin/env bash
if [[ "$1" == "-c" && "$2" == *sqlite3* ]]; then
  echo FTS5_OK
elif [[ "$1" == "--version" ]]; then
  echo "Python 99.0.0"
fi
`,
  );
  writeExecutable(path.join(bin, "lefthook"), '#!/usr/bin/env bash\necho "lefthook version 99.0.0"\n');
  writeExecutable(
    path.join(bin, "copilot"),
    `#!/usr/bin/env bash
if [[ "$*" == "--version" ]]; then
  echo "GitHub Copilot CLI 99.0.0"
elif [[ "$*" == "plugin marketplace add github/awesome-copilot" ]]; then
  echo 'Failed to add marketplace: Marketplace "awesome-copilot" is a default marketplace and is already available' >&2
  exit 1
elif [[ "$*" == "plugin marketplace add jonathan-vella/apex-plugins" ]]; then
  echo 'Marketplace "apex-plugins" already registered' >&2
  exit 1
elif [[ "$*" == "plugin install "* ]]; then
  echo "install:$*" >> "$COPILOT_TEST_LOG"
fi
`,
  );

  const result = spawnSync("bash", [SETUP_SCRIPT], {
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: home,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      COPILOT_TEST_LOG: log,
    },
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /marketplace .* is already registered/i);
  assert.match(fs.readFileSync(log, "utf8"), /install/);
});

test("macOS setup uses Homebrew Cask for copilot-cli and azure-cli and enforces Apple Silicon", () => {
  const script = fs.readFileSync(MACOS_SETUP_SCRIPT, "utf8");

  assert.match(script, /brew install --cask "\$brew_pkg"/);
  assert.match(script, /"copilot-cli"\s+"cask"/);
  assert.match(script, /"azure-cli"\s+"cask"/);
  assert.match(script, /uname -m/);
  assert.match(script, /arm64/);
});

test("macOS setup allows --help on x86_64 and fails fast on Intel Macs otherwise", (t) => {
  const bash = spawnSync("bash", ["--version"], { encoding: "utf8" });
  if (bash.error?.code === "ENOENT") {
    t.skip("bash is not available");
    return;
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "apex-macos-setup-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const bin = path.join(tempRoot, "bin");
  fs.mkdirSync(bin);
  writeExecutable(path.join(bin, "uname"), '#!/usr/bin/env bash\necho "x86_64"\n');

  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
  };

  const helpResult = spawnSync("bash", [MACOS_SETUP_SCRIPT, "--help"], { encoding: "utf8", env });
  assert.equal(helpResult.status, 0, helpResult.stderr || helpResult.stdout);
  assert.match(helpResult.stdout, /Usage:/);

  const intelResult = spawnSync("bash", [MACOS_SETUP_SCRIPT, "--verify-only"], { encoding: "utf8", env });
  assert.notEqual(intelResult.status, 0);
  assert.match(intelResult.stderr, /Apple Silicon \(M1\+\) with Homebrew/);
  assert.match(intelResult.stderr, /setup-linux\.sh/);
});

test("Windows, macOS, and Linux setup scripts treat default/already-available marketplaces as idempotent", () => {
  for (const scriptPath of [SETUP_SCRIPT, MACOS_SETUP_SCRIPT, WINDOWS_SETUP_SCRIPT]) {
    const script = fs.readFileSync(scriptPath, "utf8");
    assert.match(
      script,
      /already \(registered\|exists\|available\)\|is a default marketplace/,
      `Expected default-marketplace idempotency guard in ${path.basename(scriptPath)}`,
    );
  }
  const winScript = fs.readFileSync(WINDOWS_SETUP_SCRIPT, "utf8");
  assert.match(winScript, /\$env:COPILOT_HOME/, "Expected isolated COPILOT_HOME host-check bypass in setup-windows.ps1");
});

test("Linux setup --update migrates pre-split installs, --uninstall tolerates missing companions, and --local-marketplace replaces remote marketplace", (t) => {
  const bash = spawnSync("bash", ["--version"], { encoding: "utf8" });
  if (bash.error?.code === "ENOENT") {
    t.skip("bash is not available");
    return;
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "apex-linux-update-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const home = path.join(tempRoot, "home");
  const bin = path.join(tempRoot, "bin");
  const localMp = path.join(tempRoot, "local-mp");
  const log = path.join(tempRoot, "copilot.log");
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  fs.mkdirSync(localMp);

  writeExecutable(
    path.join(bin, "copilot"),
    `#!/usr/bin/env bash
echo "$*" >> "$COPILOT_TEST_LOG"
if [[ "$*" == "plugin update apex@apex-plugins" ]]; then
  exit 0
elif [[ "$*" == "plugin update "* ]]; then
  echo "Plugin not installed" >&2
  exit 1
elif [[ "$*" == "plugin uninstall apex-diagrams@apex-plugins" ]]; then
  echo "Plugin not installed" >&2
  exit 1
fi
exit 0
`,
  );

  const env = {
    ...process.env,
    HOME: home,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    COPILOT_TEST_LOG: log,
  };

  // 1. Missing --local-marketplace arg fails fast
  const badArg = spawnSync("bash", [SETUP_SCRIPT, "--local-marketplace"], { encoding: "utf8", env });
  assert.notEqual(badArg.status, 0);
  assert.match(badArg.stderr, /--local-marketplace requires a directory path/);

  // 2. --update with --local-marketplace removes old apex-plugins marketplace and installs missing prerequisites/companions
  const upd = spawnSync("bash", [SETUP_SCRIPT, "--update", "--local-marketplace", localMp], { encoding: "utf8", env });
  assert.equal(upd.status, 0, upd.stderr || upd.stdout);
  const updLog = fs.readFileSync(log, "utf8");
  assert.match(updLog, /plugin marketplace remove apex-plugins/);
  assert.match(updLog, /plugin install microsoft-docs@awesome-copilot/);
  assert.match(updLog, /plugin install azure@awesome-copilot/);
  assert.match(updLog, /plugin install apex-diagrams@apex-plugins/);
  assert.match(updLog, /plugin install apex-rfi-rfp@apex-plugins/);
  assert.match(updLog, /plugin install apex-ops@apex-plugins/);

  // 3. --uninstall --include-prerequisites continues past missing companion plugin
  fs.writeFileSync(log, "");
  const uninst = spawnSync("bash", [SETUP_SCRIPT, "--uninstall", "--include-prerequisites"], { encoding: "utf8", env });
  assert.equal(uninst.status, 0, uninst.stderr || uninst.stdout);
  const uninstLog = fs.readFileSync(log, "utf8");
  assert.match(uninstLog, /plugin uninstall apex-ops@apex-plugins/);
  assert.match(uninstLog, /plugin uninstall azure@awesome-copilot/);
});

test("buildPlugins excludes repo-only .github/skills/ (including apex-testing) from dist/plugins/", async (t) => {
  const { buildPlugins, hashTree } = await import("../scripts/build-plugins.mjs");
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "apex-pkg-exclude-"));
  t.after(() => fs.rmSync(tmpOut, { recursive: true, force: true }));

  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, ".github", "skills", "apex-testing", "SKILL.md")),
    true,
    "Expected repo-only .github/skills/apex-testing/SKILL.md to exist",
  );

  buildPlugins({ outputDir: tmpOut, skipMcpBuild: false });
  const { files } = hashTree(tmpOut);
  const leaked = files.filter((f) => f.includes("apex-testing") || f.startsWith(".github/skills/"));
  assert.deepEqual(leaked, [], `Repo-only .github/skills/ leaked into built plugin: ${leaked.join(", ")}`);
});
