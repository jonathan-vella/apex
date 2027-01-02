#!/usr/bin/env node
/**
 * IaC Security Baseline Validator
 *
 * Validates that generated Bicep (.bicep/.bicepparam) and Terraform (.tf) files
 * comply with the mandatory APEX security baseline (TLS 1.2+, HTTPS-only,
 * no public blob access, Entra-only SQL auth, no storage shared keys,
 * App Service HTTP/2, DB SSL enforcement, ACR admin disabled, ALZ Corp Deny floor,
 * and lowercase tag casing consistency).
 *
 * Usage:
 *   node tools/scripts/validate-iac-security-baseline.mjs [--project-dir <dir>] [--public-web-app <file>...]
 */

import fs from "node:fs";
import { load as loadYaml } from "js-yaml";
import { isDirectCliInvocation } from "./_lib/cli-entry.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Reporter } from "./_lib/reporter.mjs";

const BICEP_VIOLATIONS = [
  [/minimumTlsVersion\s*:\s*'TLS1_0'/i, "TLS 1.0 is NOT allowed — MUST be TLS1_2 or higher"],
  [/minimumTlsVersion\s*:\s*'TLS1_1'/i, "TLS 1.1 is NOT allowed — MUST be TLS1_2 or higher"],
  [/minTlsVersion\s*:\s*'TLS1_0'/i, "TLS 1.0 is NOT allowed — MUST be TLS1_2 or higher"],
  [/minTlsVersion\s*:\s*'TLS1_1'/i, "TLS 1.1 is NOT allowed — MUST be TLS1_2 or higher"],
  [/(?:minimumTlsVersion|minTlsVersion)\s*:\s*'1[._][01]'/i, "TLS 1.0/1.1 is NOT allowed — MUST be 1.2 or higher"],
  [/minimalTlsVersion\s*:\s*'(?:TLS)?1[._][01]'/i, "TLS 1.0/1.1 is NOT allowed — MUST be 1.2 or higher"],
  [/supportsHttpsTrafficOnly\s*:\s*false/i, "HTTPS-only traffic MUST be true"],
  [/allowBlobPublicAccess\s*:\s*true/i, "Public blob access MUST be disabled (false)"],
  [
    /publicNetworkAccess\s*:\s*'Enabled'/i,
    "Public network access MUST be disabled except for explicitly reviewed public-facing web applications",
  ],
  [/httpsOnly\s*:\s*false/i, "HTTPS-only MUST be enabled"],
  [/azureADOnlyAuthentication\s*:\s*false/i, "SQL Entra-only auth required (azureADOnlyAuthentication must be true)"],
  [/enableNonSslPort\s*:\s*true/i, "Redis non-SSL port NOT allowed (enableNonSslPort must be false)"],
  [/ftpsState\s*:\s*'AllAllowed'/i, "FTPS must be Disabled or FtpsOnly (AllAllowed not permitted)"],
  [/remoteDebuggingEnabled\s*:\s*true/i, "Remote debugging NOT allowed in production"],
  [/disableLocalAuth\s*:\s*false/i, "Cosmos DB local auth must be disabled (disableLocalAuth must be true)"],
  [/sslEnforcement\s*:\s*'Disabled'/i, "MySQL/PostgreSQL SSL enforcement required (sslEnforcement must be Enabled)"],
  [
    /allowSharedKeyAccess\s*:\s*true/i,
    "Storage shared key access must be disabled (allowSharedKeyAccess must be false) — use Entra ID auth",
  ],
  [/http20Enabled\s*:\s*false/i, "App Service HTTP/2 should be enabled (http20Enabled must be true)"],
  [/adminUserEnabled\s*:\s*true/i, "Container Registry admin user must be disabled — use managed identity"],
  [/enableRbacAuthorization\s*:\s*false/i, "ALZ Corp: Key Vault must use the Azure RBAC permission model"],
  [/enableSoftDelete\s*:\s*false/i, "ALZ Corp: Key Vault soft delete must be enabled"],
  [/enablePurgeProtection\s*:\s*false/i, "ALZ Corp: Key Vault purge protection must be enabled"],
  [/enableIPForwarding\s*:\s*true/i, "ALZ Corp: network interface IP forwarding must be disabled"],
  [/Microsoft\.Classic(?:Compute|Network|Storage)\//i, "ALZ Corp: classic resource types are denied"],
  [
    /Microsoft\.Network\/(?:expressRoute(?:Circuits|Gateways|Ports)|virtualWans|virtualHubs|vpnGateways|p2svpnGateways|vpnSites|virtualNetworkGateways)\b/i,
    "ALZ Corp: hybrid networking resource types are denied in the project",
  ],
  [
    /avm\/res\/network\/(?:express-route-circuit|virtual-network-gateway|vpn-gateway|p2s-vpn-gateway|virtual-wan|virtual-hub)\b/i,
    "ALZ Corp: hybrid networking resource types are denied in the project",
  ],
];

const BICEP_WARNINGS = [
  [
    /networkAcls\s*:\s*\{[^}]*defaultAction\s*:\s*'Allow'/i,
    "Key Vault network ACLs default action should be Deny, not Allow",
  ],
  [/allowedOrigins\s*:\s*\[\s*'\*'\s*\]/i, "Wildcard CORS origin (*) should be restricted to specific domains"],
  [
    /defaultToOAuthAuthentication\s*:\s*false/i,
    "Storage should default to Entra ID auth (defaultToOAuthAuthentication should be true)",
  ],
];

const BICEPPARAM_VIOLATIONS = BICEP_VIOLATIONS.map(([pattern, message]) => [
  new RegExp(pattern.source.replaceAll("\\s*:\\s*", "\\s*=\\s*"), pattern.flags),
  message,
]);

const TERRAFORM_VIOLATIONS = [
  [/min_tls_version\s*=\s*"1\.0"/i, "TLS 1.0 is NOT allowed — MUST be 1.2 or higher"],
  [/min_tls_version\s*=\s*"1\.1"/i, "TLS 1.1 is NOT allowed — MUST be 1.2 or higher"],
  [/minimum_tls_version\s*=\s*"1\.0"/i, "TLS 1.0 is NOT allowed — MUST be 1.2 or higher"],
  [/minimum_tls_version\s*=\s*"1\.1"/i, "TLS 1.1 is NOT allowed — MUST be 1.2 or higher"],
  [
    /(?:min_tls_version|minimum_tls_version|minimal_tls_version)\s*=\s*"TLS1_[01]"/i,
    "TLS 1.0/1.1 is NOT allowed — MUST be TLS1_2 or higher",
  ],
  [/minimal_tls_version\s*=\s*"1\.[01]"/i, "TLS 1.0/1.1 is NOT allowed — MUST be 1.2 or higher"],
  [/https_traffic_only_enabled\s*=\s*false/i, "HTTPS-only traffic MUST be true"],
  [/enable_https_traffic_only\s*=\s*false/i, "HTTPS-only traffic MUST be true (legacy attribute)"],
  [/allow_nested_items_to_be_public\s*=\s*true/i, "Public blob access MUST be disabled (false)"],
  [
    /public_network_access_enabled\s*=\s*true/i,
    "Public network access MUST be disabled except for explicitly reviewed public-facing web applications",
  ],
  [/allow_blob_public_access\s*=\s*true/i, "Public blob access MUST be disabled (legacy attribute)"],
  [/https_only\s*=\s*false/i, "HTTPS-only MUST be enabled"],
  [
    /azuread_authentication_only\s*=\s*false/i,
    "SQL Entra-only auth required (azuread_authentication_only must be true)",
  ],
  [/enable_non_ssl_port\s*=\s*true/i, "Redis non-SSL port NOT allowed (enable_non_ssl_port must be false)"],
  [/ftps_state\s*=\s*"AllAllowed"/i, "FTPS must be Disabled or FtpsOnly (AllAllowed not permitted)"],
  [/remote_debugging_enabled\s*=\s*true/i, "Remote debugging NOT allowed in production"],
  [
    /local_authentication_disabled\s*=\s*false/i,
    "Cosmos DB local auth must be disabled (local_authentication_disabled must be true)",
  ],
  [
    /ssl_enforcement_enabled\s*=\s*false/i,
    "MySQL/PostgreSQL SSL enforcement required (ssl_enforcement_enabled must be true)",
  ],
  [/shared_access_key_enabled\s*=\s*true/i, "Storage shared key access must be disabled — use Entra ID auth"],
  [/http2_enabled\s*=\s*false/i, "App Service HTTP/2 should be enabled (http2_enabled must be true)"],
  [/admin_enabled\s*=\s*true/i, "Container Registry admin user must be disabled — use managed identity"],
  [
    /(?:rbac_authorization_enabled|enable_rbac_authorization)\s*=\s*false/i,
    "ALZ Corp: Key Vault must use the Azure RBAC permission model",
  ],
  [/purge_protection_enabled\s*=\s*false/i, "ALZ Corp: Key Vault purge protection must be enabled"],
  [/ip_forwarding_enabled\s*=\s*true/i, "ALZ Corp: network interface IP forwarding must be disabled"],
  [
    /resource\s+"azurerm_(?:express_route_circuit|express_route_port|virtual_network_gateway|vpn_gateway|point_to_site_vpn_gateway|virtual_wan|virtual_hub)"/i,
    "ALZ Corp: hybrid networking resource types are denied in the project",
  ],
  [
    /Azure\/avm-res-network-(?:expressroutecircuit|virtualnetworkgateway|vpngateway|virtualwan|virtualhub)\//i,
    "ALZ Corp: hybrid networking resource types are denied in the project",
  ],
];

const TERRAFORM_WARNINGS = [
  [/default_action\s*=\s*"Allow"/i, "Key Vault network ACLs default action should be Deny, not Allow"],
  [/allowed_origins\s*=\s*\[\s*"\*"\s*\]/i, "Wildcard CORS origin (*) should be restricted to specific domains"],
  [
    /default_to_oauth_authentication\s*=\s*false/i,
    "Storage should default to Entra ID auth (default_to_oauth_authentication should be true)",
  ],
];

// Links are recorded instead of followed, so linked IaC cannot pass unscanned.
function walkFiles(dir, ext, links) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === ".terraform" || entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) links.add(full);
    else if (entry.isDirectory()) results.push(...walkFiles(full, ext, links));
    else if (entry.isFile() && (ext.startsWith(".") ? entry.name.endsWith(ext) : entry.name === ext)) results.push(full);
  }
  return results;
}

// Scan roots get the same treatment as their entries: a link on the way down is reported, not followed.
function reportLinkedRoot(root, dir, links) {
  const rel = path.relative(root, dir);
  const inside = !rel.startsWith("..") && !path.isAbsolute(rel);
  const parts = rel.split(path.sep).filter(Boolean);
  const candidates = inside ? parts.map((_, i) => path.join(root, ...parts.slice(0, i + 1))) : [dir];
  const link = candidates.find((entry) => fs.lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink());
  if (link) links.add(link);
  return Boolean(link);
}

function isDedicatedWebApp(content, filePath) {
  const declarations = content.match(/^\s*(?:resource|module)\s+[^\n]+/gm) ?? [];
  if (declarations.length !== 1) return false;
  const declaration = declarations[0];
  if (filePath.endsWith(".bicep")) {
    return (
      /^\s*resource\s+\w+\s+'Microsoft\.Web\/sites@[^']+'\s*=/i.test(declaration) ||
      /^\s*module\s+\w+\s+'br\/public:avm\/res\/web\/site:[^']+'\s*=/.test(declaration)
    );
  }
  if (/^\s*resource\s+"azurerm_(linux|windows)_web_app"\s+"[^"]+"\s*\{/.test(declaration)) return true;
  return (
    /^\s*module\s+"[^"]+"\s*\{/.test(declaration) &&
    /^\s*source\s*=\s*"Azure\/avm-res-web-site\/azurerm"\s*$/m.test(content)
  );
}

export function validateIacSecurityBaseline({ root = process.cwd(), projectDir = null, publicWebApps = [] } = {}) {
  const workspaceRoot = path.resolve(root);
  const violations = [];
  const warnings = [];
  const scannedFiles = [];
  const publicWebFiles = new Set();

  for (const file of publicWebApps) {
    const resolved = path.isAbsolute(file) ? path.resolve(file) : path.resolve(workspaceRoot, file);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile() || !/\.(bicep|tf)$/.test(resolved)) {
      violations.push({
        file: String(file),
        line: null,
        message: `Public web exception requires an existing Bicep or Terraform file: ${file}`,
      });
      continue;
    }
    publicWebFiles.add(resolved);
  }

  function scanFile(filePath, rules, warnRules) {
    const relPath = path.relative(workspaceRoot, filePath).split(path.sep).join("/");
    scannedFiles.push(relPath);
    const content = fs.readFileSync(filePath, "utf-8");
    const lines = content.split(/\r?\n/);
    const resolvedPath = path.resolve(filePath);
    const publicWebRequested = publicWebFiles.delete(resolvedPath);
    const publicWebAllowed = publicWebRequested && isDedicatedWebApp(content, filePath);
    if (publicWebRequested && !publicWebAllowed) {
      violations.push({
        file: relPath,
        line: null,
        message:
          "Public web exception requires a dedicated known Web App resource/module file; mixed or unknown files are blocked",
      });
    }

    for (let i = 0; i < lines.length; i++) {
      // `= (true)` means `= true`. Values built from variables or expressions are left to plan and policy checks.
      const line = lines[i].replace(
        /([=:]\s*)((?:\(\s*)+)(true|false|"[^"]*"|'[^']*')((?:\s*\))+)(?=\s*(?:$|[,}\]]|#|\/\/|\/\*))/gi,
        (match, assign, open, literal, close) =>
          open.split("(").length === close.split(")").length ? assign + literal : match,
      );
      for (const [pattern, message] of rules) {
        if (pattern.test(line)) {
          if (publicWebAllowed && message.startsWith("Public network access MUST")) continue;
          violations.push({ file: relPath, line: i + 1, message });
        }
      }
      for (const [pattern, message] of warnRules) {
        if (pattern.test(line)) {
          warnings.push({ file: relPath, line: i + 1, message });
        }
      }
    }

    const tagKeyPattern =
      /['"]?(Environment|ManagedBy|Project|Owner|environment|managedby|managedBy|project|owner)['"]?\s*[:=]/gi;
    const seen = new Map();
    for (const match of content.matchAll(tagKeyPattern)) {
      const key = match[1];
      const lower = key.toLowerCase();
      if (seen.has(lower) && seen.get(lower) !== key) {
        violations.push({
          file: relPath,
          line: null,
          message: `Tag casing conflict: both '${seen.get(lower)}' and '${key}' found — use lowercase only (APEX standard).`,
        });
      }
      if (!seen.has(lower)) seen.set(lower, key);
    }

    // Azure ARM rejects NSG security rules with access='Allow' targeting platform service tags
    // AzurePlatformDNS, AzurePlatformIMDS, or AzurePlatformLKM (400 SecurityRuleInvalidAccessType; only Deny is allowed).
    // Lex comments, multiline '''...''' strings, Bicep '${...}' interpolations, and Terraform <<EOF heredocs,
    // preserving exact line counts while masking non-keyword string interiors so braces/prose in descriptions never false-trigger.
    const KEEP_LITERALS = new Set(["allow", "deny", "azureplatformdns", "azureplatformimds", "azureplatformlkm"]);
    const lexIacForRuleScan = (src) => {
      let out = "";
      let idx = 0;
      const stack = []; // { kind: "bicep_str" | "bicep_interp" | "tf_str" }
      while (idx < src.length) {
        const top = stack[stack.length - 1] ?? null;
        const ch = src[idx];
        const next = src[idx + 1];

        if (!top || top.kind === "bicep_interp") {
          // Bicep multiline '''...''' string
          if (ch === "'" && next === "'" && src[idx + 2] === "'") {
            out += "   ";
            idx += 3;
            while (idx < src.length && !(src[idx] === "'" && src[idx + 1] === "'" && src[idx + 2] === "'")) {
              out += src[idx] === "\n" || src[idx] === "\r" ? src[idx] : " ";
              idx += 1;
            }
            if (idx < src.length) {
              out += "   ";
              idx += 3;
            }
            continue;
          }
          // Block comment /* ... */
          if (ch === "/" && next === "*") {
            out += "  ";
            idx += 2;
            while (idx < src.length && !(src[idx] === "*" && src[idx + 1] === "/")) {
              out += src[idx] === "\n" || src[idx] === "\r" ? src[idx] : " ";
              idx += 1;
            }
            if (idx < src.length) {
              out += "  ";
              idx += 2;
            }
            continue;
          }
          // Line comment // or #
          if ((ch === "/" && next === "/") || ch === "#") {
            while (idx < src.length && src[idx] !== "\n" && src[idx] !== "\r") {
              out += " ";
              idx += 1;
            }
            continue;
          }
          // Terraform heredoc <<EOF or <<-EOF
          if (ch === "<" && next === "<") {
            const hdMatch = src.slice(idx).match(/^<<-?([A-Za-z_][A-Za-z0-9_]*)\r?\n/);
            if (hdMatch) {
              const ident = hdMatch[1];
              for (let c = 0; c < hdMatch[0].length; c += 1) {
                out += hdMatch[0][c] === "\n" || hdMatch[0][c] === "\r" ? hdMatch[0][c] : " ";
              }
              idx += hdMatch[0].length;
              const endRe = new RegExp(`^[ \\t]*${ident}[ \\t]*(?:\\r?\\n|$)`, "m");
              const rest = src.slice(idx);
              const endMatch = endRe.exec(rest);
              const consumeLen = endMatch ? endMatch.index + endMatch[0].length : rest.length;
              for (let c = 0; c < consumeLen; c += 1) {
                const hc = rest[c];
                out += hc === "\n" || hc === "\r" ? hc : " ";
              }
              idx += consumeLen;
              continue;
            }
          }
          // Track nested braces inside Bicep ${...} interpolation
          if (top?.kind === "bicep_interp") {
            if (ch === "{") {
              top.braceDepth += 1;
              out += " ";
              idx += 1;
              continue;
            }
            if (ch === "}") {
              if (top.braceDepth === 0) {
                stack.pop();
                out += " ";
                idx += 1;
                continue;
              }
              top.braceDepth -= 1;
              out += " ";
              idx += 1;
              continue;
            }
          }
          // Single-quoted (Bicep) or double-quoted (Terraform) string literal
          if (ch === "'" || ch === '"') {
            // Check if this is a simple uninterpolated single-line literal first
            let scan = idx + 1;
            let simple = true;
            let rawInner = "";
            while (scan < src.length && src[scan] !== ch) {
              if (src[scan] === "\n" || src[scan] === "\r") {
                simple = false;
                break;
              }
              if (src[scan] === "\\" && scan + 1 < src.length) {
                simple = false;
                break;
              }
              if (src[scan] === "$" && src[scan + 1] === "{") {
                simple = false;
                break;
              }
              rawInner += src[scan];
              scan += 1;
            }
            if (simple && scan < src.length && src[scan] === ch) {
              if (!top && KEEP_LITERALS.has(rawInner.toLowerCase())) {
                out += ch + rawInner + ch;
              } else {
                out += ch + " ".repeat(rawInner.length) + ch;
              }
              idx = scan + 1;
              continue;
            }
            stack.push({ kind: ch === "'" ? "bicep_str" : "tf_str", quote: ch });
            out += top ? " " : ch;
            idx += 1;
            continue;
          }
          out += top ? (ch === "\n" || ch === "\r" ? ch : " ") : ch;
          idx += 1;
          continue;
        }

        // Inside complex string literal (with escapes or ${...} interpolation)
        if (ch === "\\" && idx + 1 < src.length) {
          out += "  ";
          idx += 2;
          continue;
        }
        if (ch === "$" && next === "{") {
          stack.push({ kind: "bicep_interp", braceDepth: 0 });
          out += "  ";
          idx += 2;
          continue;
        }
        if (ch === top.quote) {
          stack.pop();
          out += stack.length === 0 ? ch : " ";
          idx += 1;
          continue;
        }
        out += ch === "\n" || ch === "\r" ? ch : " ";
        idx += 1;
      }
      return out;
    };

    const strippedContent = lexIacForRuleScan(content);
    const findRuleBlock = (text, pos) => {
      let searchStart = pos;
      while (searchStart >= 0) {
        let depth = 0;
        let openIdx = -1;
        for (let k = searchStart; k >= 0; k -= 1) {
          if (text[k] === "}") depth += 1;
          else if (text[k] === "{") {
            if (depth === 0) {
              openIdx = k;
              break;
            }
            depth -= 1;
          }
        }
        if (openIdx === -1) return null;
        depth = 1;
        let closeIdx = -1;
        for (let m = openIdx + 1; m < text.length; m += 1) {
          if (text[m] === "{") depth += 1;
          else if (text[m] === "}") {
            depth -= 1;
            if (depth === 0) {
              closeIdx = m;
              break;
            }
          }
        }
        if (closeIdx === -1) return null;
        const block = text.slice(openIdx, closeIdx + 1);
        if (/\baccess\s*[:=]\s*['"](?:Allow|Deny)['"]/i.test(block)) return block;
        searchStart = openIdx - 1;
      }
      return null;
    };
    // Collect top-level / local identifier bindings whose value is a platform deny-only service tag
    // (e.g., Bicep `var tag = 'AzurePlatformIMDS'`, `param tag string = 'AzurePlatformIMDS'`, or Terraform `locals { tag = "AzurePlatformIMDS" }`),
    // so valid Deny rules referencing a variable/local pass while Allow rules referencing that variable/local still fail closed.
    const platformTagRe = /['"](AzurePlatformDNS|AzurePlatformIMDS|AzurePlatformLKM)['"]/gi;
    const boundPlatformIdents = new Map();
    for (const bMatch of strippedContent.matchAll(
      /(?:^|[\n{,;])[ \t]*(?:(?:var|param)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+[A-Za-z_][A-Za-z0-9_]*)*|([A-Za-z_][A-Za-z0-9_]*))\s*=\s*['"](AzurePlatformDNS|AzurePlatformIMDS|AzurePlatformLKM)['"]/gi,
    )) {
      const ident = bMatch[1] || bMatch[2];
      const tag = bMatch[3];
      if (
        ident &&
        !/^(?:destinationAddressPrefix|destination_address_prefix|sourceAddressPrefix|source_address_prefix)$/i.test(ident)
      ) {
        boundPlatformIdents.set(ident, tag);
      }
    }
    for (const tfVarMatch of strippedContent.matchAll(
      /\bvariable\s+['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*\{[^{}]*?\bdefault\s*=\s*['"](AzurePlatformDNS|AzurePlatformIMDS|AzurePlatformLKM)['"][^{}]*?\}/gis,
    )) {
      boundPlatformIdents.set(tfVarMatch[1], tfVarMatch[2]);
    }
    for (const mapMatch of strippedContent.matchAll(
      /(?:^|[\n{])[ \t]*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\{[^{}]*?(?:\{[^{}]*?\}[^{}]*?)*?['"](AzurePlatformDNS|AzurePlatformIMDS|AzurePlatformLKM)['"]/gis,
    )) {
      boundPlatformIdents.set(mapMatch[1], mapMatch[2]);
    }

    // 1. Direct literals inside security-rule blocks must resolve to an enclosing explicit Deny-only rule block
    for (const match of strippedContent.matchAll(platformTagRe)) {
      const tagName = match[1];
      const matchIdx = match.index ?? 0;
      const lineNum = strippedContent.slice(0, matchIdx).split(/\r?\n/).length;
      const ruleBlock = findRuleBlock(strippedContent, matchIdx);
      if (ruleBlock) {
        const isDenyOnly =
          /\baccess\s*[:=]\s*['"]Deny['"]/i.test(ruleBlock) && !/\baccess\s*[:=]\s*['"]Allow['"]/i.test(ruleBlock);
        if (!isDenyOnly) {
          violations.push({
            file: relPath,
            line: lineNum,
            message: `Azure service tag '${tagName}' only supports access='Deny' in custom NSG rules (ARM 400 SecurityRuleInvalidAccessType) — use literal '168.63.129.16' for WireServer DNS above a custom Deny-All rule or omit redundant Allow rules`,
          });
        }
      } else {
        // Check if this literal is inside an NSG security_rule / securityRules element that omitted access='Deny'
        const beforeSlice = strippedContent.slice(Math.max(0, matchIdx - 250), matchIdx);
        if (/\b(?:destinationAddressPrefix|destination_address_prefix|destinationAddressPrefixes|destination_address_prefixes)\s*[:=]\s*\[?\s*$/i.test(beforeSlice)) {
          violations.push({
            file: relPath,
            line: lineNum,
            message: `Azure service tag '${tagName}' only supports access='Deny' in custom NSG rules (ARM 400 SecurityRuleInvalidAccessType) — use literal '168.63.129.16' for WireServer DNS above a custom Deny-All rule or omit redundant Allow rules`,
          });
        }
      }
    }

    // 2. Variable / param / local indirection: inspect every Allow rule block for references to bound platform-tag identifiers
    if (boundPlatformIdents.size > 0) {
      for (const allowMatch of strippedContent.matchAll(/\baccess\s*[:=]\s*['"]Allow['"]/gi)) {
        const allowIdx = allowMatch.index ?? 0;
        const allowBlock = findRuleBlock(strippedContent, allowIdx);
        if (!allowBlock) continue;
        const lineNum = strippedContent.slice(0, allowIdx).split(/\r?\n/).length;
        for (const [ident, tagName] of boundPlatformIdents.entries()) {
          const escapedIdent = ident.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const identRe = new RegExp(`\\b(?:var\\.|local\\.)?${escapedIdent}\\b`);
          if (identRe.test(allowBlock)) {
            violations.push({
              file: relPath,
              line: lineNum,
              message: `Azure service tag '${tagName}' (via '${ident}') only supports access='Deny' in custom NSG rules (ARM 400 SecurityRuleInvalidAccessType) — use literal '168.63.129.16' for WireServer DNS above a custom Deny-All rule or omit redundant Allow rules`,
            });
          }
        }
      }
    }
  }

  function scanAzureYaml(yamlPath) {
    if (!fs.existsSync(yamlPath) || !fs.statSync(yamlPath).isFile()) return;
    const relPath = path.relative(workspaceRoot, yamlPath).split(path.sep).join("/");
    scannedFiles.push(relPath);
    let doc;
    try {
      const raw = fs.readFileSync(yamlPath, "utf-8").replace(/^\uFEFF/, "");
      doc = loadYaml(raw);
    } catch (err) {
      violations.push({
        file: relPath,
        line: null,
        message: `Invalid YAML in co-located azure.yaml: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    const infraObj = doc && typeof doc === "object" && doc.infra && typeof doc.infra === "object" ? doc.infra : null;
    const rawInfraPath = typeof infraObj?.path === "string" ? infraObj.path.trim() : "";
    if (!rawInfraPath) {
      violations.push({
        file: relPath,
        line: null,
        message: "Co-located azure.yaml MUST declare 'infra.path: .' (apex-iac-common/references/rules/azure-yaml.instructions.md)",
      });
      return;
    }
    if (rawInfraPath !== "." && rawInfraPath !== "./") {
      violations.push({
        file: relPath,
        line: null,
        message: `Co-located azure.yaml has invalid infra.path '${rawInfraPath}' — MUST be '.' (never '..', absolute paths, or subdirectories)`,
      });
    }
    const rawProvider = typeof infraObj?.provider === "string" ? infraObj.provider.trim().toLowerCase() : "";
    const expectedProvider = relPath.startsWith("infra/bicep/")
      ? "bicep"
      : relPath.startsWith("infra/terraform/")
        ? "terraform"
        : "";
    if (expectedProvider && rawProvider && rawProvider !== expectedProvider) {
      violations.push({
        file: relPath,
        line: null,
        message: `Co-located azure.yaml declares infra.provider '${rawProvider}' under '${expectedProvider}' directory — must match '${expectedProvider}'`,
      });
    }
  }

  for (const rootYaml of ["azure.yaml", "azure.yml"]) {
    const rootYamlPath = path.join(workspaceRoot, rootYaml);
    if (fs.existsSync(rootYamlPath) && fs.statSync(rootYamlPath).isFile()) {
      violations.push({
        file: rootYaml,
        line: null,
        message:
          "Repo-root azure.yaml is prohibited — co-locate each manifest at 'infra/{bicep|terraform}/{project}/azure.yaml' with 'infra.path: .' (apex-iac-common/references/rules/azure-yaml.instructions.md)",
      });
    }
  }

  const links = new Set();
  if (projectDir) {
    const targetDir = path.isAbsolute(projectDir) ? path.resolve(projectDir) : path.resolve(workspaceRoot, projectDir);
    if (!fs.existsSync(targetDir)) {
      violations.push({ file: projectDir, line: null, message: `Target directory not found: ${projectDir}` });
    } else if (!reportLinkedRoot(workspaceRoot, targetDir, links)) {
      for (const f of walkFiles(targetDir, "azure.yaml", links)) scanAzureYaml(f);
      for (const f of walkFiles(targetDir, "azure.yml", links)) scanAzureYaml(f);
      for (const f of walkFiles(targetDir, ".bicepparam", links)) scanFile(f, BICEPPARAM_VIOLATIONS, []);
      for (const f of walkFiles(targetDir, ".bicep", links)) scanFile(f, BICEP_VIOLATIONS, BICEP_WARNINGS);
      for (const f of walkFiles(targetDir, ".tf", links)) scanFile(f, TERRAFORM_VIOLATIONS, TERRAFORM_WARNINGS);
    }
  } else if (!reportLinkedRoot(workspaceRoot, path.join(workspaceRoot, "infra"), links)) {
    const infraDir = path.join(workspaceRoot, "infra");
    if (fs.existsSync(infraDir)) {
      for (const entry of fs.readdirSync(infraDir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) links.add(path.join(infraDir, entry.name));
        if (!entry.isFile()) continue;
        if (entry.name.endsWith(".bicep")) scanFile(path.join(infraDir, entry.name), BICEP_VIOLATIONS, BICEP_WARNINGS);
        else if (entry.name.endsWith(".tf"))
          scanFile(path.join(infraDir, entry.name), TERRAFORM_VIOLATIONS, TERRAFORM_WARNINGS);
      }
    }
    const bicepDir = path.join(infraDir, "bicep");
    const terraformDir = path.join(infraDir, "terraform");
    for (const f of walkFiles(bicepDir, "azure.yaml", links)) scanAzureYaml(f);
    for (const f of walkFiles(bicepDir, "azure.yml", links)) scanAzureYaml(f);
    for (const f of walkFiles(terraformDir, "azure.yaml", links)) scanAzureYaml(f);
    for (const f of walkFiles(terraformDir, "azure.yml", links)) scanAzureYaml(f);
    for (const f of walkFiles(bicepDir, ".bicepparam", links)) scanFile(f, BICEPPARAM_VIOLATIONS, []);
    for (const f of walkFiles(bicepDir, ".bicep", links)) scanFile(f, BICEP_VIOLATIONS, BICEP_WARNINGS);
    for (const f of walkFiles(terraformDir, ".tf", links)) scanFile(f, TERRAFORM_VIOLATIONS, TERRAFORM_WARNINGS);
  }

  for (const link of links) {
    violations.push({
      file: path.relative(workspaceRoot, link).split(path.sep).join("/"),
      line: null,
      message: "Symbolic links and junctions are not scanned — replace with a regular file or directory",
    });
  }

  for (const file of publicWebFiles) {
    violations.push({
      file: path.relative(workspaceRoot, file).split(path.sep).join("/"),
      line: null,
      message: "Public web exception file was not scanned in target scope",
    });
  }

  return {
    ok: violations.length === 0,
    files: scannedFiles,
    violations,
    warnings,
    errorCount: violations.length,
    warningCount: warnings.length,
    note: "Source checks do not prove private endpoint coverage or DNS resolution. Verify the approved plan and connectivity evidence.",
  };
}

function runCli(argv = process.argv.slice(2)) {
  const r = new Reporter("IaC Security Baseline");
  r.header();
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        "project-dir": { type: "string" },
        "public-web-app": { type: "string", multiple: true },
      },
    }));
  } catch (error) {
    r.error(`Invalid arguments: ${error.message}`);
    r.exitOnError("Security baseline validation passed.");
    return;
  }

  const res = validateIacSecurityBaseline({
    root: process.env.APEX_ROOT || process.cwd(),
    projectDir: values["project-dir"] ?? null,
    publicWebApps: values["public-web-app"] ?? [],
  });

  for (const f of res.files) {
    r.tick();
    const fileErrors = res.violations.filter((v) => v.file === f);
    if (fileErrors.length === 0) r.ok(`${f} — no security baseline violations`);
  }
  for (const v of res.violations) r.error(v.line ? `${v.file}:${v.line}` : v.file, v.message);
  for (const w of res.warnings) r.warn(w.line ? `${w.file}:${w.line}` : w.file, w.message);

  console.log(res.note);
  r.summary("Security baseline");
  r.exitOnError(
    "Security baseline validation passed.",
    `${r.errors} security baseline violation(s) found. Fix violations; public web scope must come from the approved plan.`,
  );
}

if (isDirectCliInvocation("validate-iac-security-baseline.mjs", import.meta.url)) {
  runCli();
}
