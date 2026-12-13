import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PINNED_AZURE_MCP_VERSION = "3.0.0";

export const AZURE_MCP_READ_ONLY_NAMESPACES: readonly string[] = [
  "documentation",
  "get_azure_bestpractices",
  "aks",
  "applens",
  "appservice",
  "role",
  "azurebackup",
  "azureterraform",
  "azureterraformbestpractices",
  "acr",
  "advisor",
  "bicepschema",
  "cloudarchitect",
  "compute",
  "containerapps",
  "cosmos",
  "deploy",
  "eventgrid",
  "eventhubs",
  "fileshares",
  "functionapp",
  "functions",
  "quota",
  "monitor",
  "applicationinsights",
  "mysql",
  "optimization",
  "policy",
  "postgres",
  "pricing",
  "redis",
  "resiliency",
  "resourcehealth",
  "servicebus",
  "sql",
  "storage",
  "storagesync",
  "virtualdesktop",
  "wellarchitectedframework",
  "workbooks",
  "kusto",
  "subscription_list",
  "group_list",
  "group_resource_list",
];

export interface AzureMcpLaunchPlan {
  strategy: "cached-binary" | "path-binary" | "npx";
  command: string;
  args: string[];
  shell: boolean;
  verifiedVersion: string;
}

export function buildServerStartArgs(namespaces: readonly string[] = AZURE_MCP_READ_ONLY_NAMESPACES): string[] {
  const args = ["server", "start", "--mode", "namespace", "--read-only"];
  for (const ns of namespaces) {
    args.push("--namespace", ns);
  }
  return args;
}

export function parseExactSemver(output: string): string | null {
  const m = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(output);
  return m ? m[1] : null;
}

export function probeAzmcpVersion(
  binaryPath: string,
  runner: typeof spawnSync = spawnSync,
): string | null {
  const res = runner(binaryPath, ["--version"], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: 10_000,
  });
  if (res.error || res.status !== 0) return null;
  const text = `${res.stdout || ""}${res.stderr || ""}`.trim();
  return parseExactSemver(text);
}

export function resolveAzureMcpLaunch(options: {
  pluginDataDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  probeVersion?: (binaryPath: string) => string | null;
  existsSync?: (target: string) => boolean;
} = {}): AzureMcpLaunchPlan {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const pluginDataDir = (options.pluginDataDir ?? env.APEX_PLUGIN_DATA ?? env.PLUGIN_DATA ?? "").trim();
  const checkExists = options.existsSync ?? fs.existsSync;
  const checkVersion = options.probeVersion ?? ((bin) => probeAzmcpVersion(bin));
  const startArgs = buildServerStartArgs();

  // 1. Cached pinned binary under ${PLUGIN_DATA}/bin/
  if (pluginDataDir) {
    const binName = platform === "win32" ? "azmcp.exe" : "azmcp";
    const cachedBin = path.join(path.resolve(pluginDataDir), "bin", binName);
    if (checkExists(cachedBin)) {
      const version = checkVersion(cachedBin);
      if (version === PINNED_AZURE_MCP_VERSION) {
        return {
          strategy: "cached-binary",
          command: cachedBin,
          args: startArgs,
          shell: false,
          verifiedVersion: version,
        };
      }
    }
  }

  // 2. azmcp on PATH ONLY when its reported version strictly matches 3.0.0
  const pathBin = platform === "win32" ? "azmcp.exe" : "azmcp";
  const pathVersion = checkVersion(pathBin);
  if (pathVersion === PINNED_AZURE_MCP_VERSION) {
    return {
      strategy: "path-binary",
      command: pathBin,
      args: startArgs,
      shell: false,
      verifiedVersion: pathVersion,
    };
  }

  // 3. Pinned npx fallback respecting NPM_CONFIG_REGISTRY / .npmrc and Windows shell: true
  return {
    strategy: "npx",
    command: "npx",
    args: ["-y", `@azure/mcp@${PINNED_AZURE_MCP_VERSION}`, ...startArgs],
    shell: platform === "win32",
    verifiedVersion: PINNED_AZURE_MCP_VERSION,
  };
}

export function launchAzureMcp(): void {
  const plan = resolveAzureMcpLaunch();
  process.stderr.write(
    `${JSON.stringify({ ts: new Date().toISOString(), level: "info", message: "Launching apex-azure-mcp", strategy: plan.strategy, version: plan.verifiedVersion })}\n`,
  );

  const child = spawn(plan.command, plan.args, {
    stdio: "inherit",
    shell: plan.shell,
    env: process.env,
    windowsHide: true,
  });

  child.on("error", (err) => {
    process.stderr.write(
      `${JSON.stringify({ ts: new Date().toISOString(), level: "error", message: "apex-azure-mcp spawn failed", error: err.message })}\n`,
    );
    process.exit(1);
  });

  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 0);
  });
}

const isBundledIntoServer = Boolean((globalThis as { __APEX_MCP_BUNDLED__?: boolean }).__APEX_MCP_BUNDLED__);
const isEntrypoint =
  !isBundledIntoServer &&
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  launchAzureMcp();
}
