#!/usr/bin/env bash
# Automated setup, verification, update, and uninstall for APEX (apex@apex-plugins) on macOS (Apple Silicon + Homebrew).
#
# Usage:
#   ./setup-macos.sh [--with-azure-tools] [--verify-only] [--update] [--uninstall]
set -euo pipefail

# Built-in defaults (validated against prereqs.json on every release build)
MIN_NODE="26.13.1"
MIN_PYTHON="3.15.0"
MIN_COPILOT_CLI="1.0.128"
MIN_AZURE_CLI="2.55.0"
MIN_BICEP="0.21.0"
MIN_TERRAFORM="1.11.0"
MIN_LEFTHOOK="2.2.4"
REQUIRED_MARKETPLACE="github/awesome-copilot"
REQUIRED_PLUGINS=("microsoft-docs@awesome-copilot" "azure@awesome-copilot")
MARKETPLACE="jonathan-vella/apex-plugins"
PLUGIN="apex@apex-plugins"
PLUGINS=("apex@apex-plugins" "apex-diagrams@apex-plugins" "apex-rfi-rfp@apex-plugins" "apex-ops@apex-plugins")

WITH_AZURE_TOOLS=false
VERIFY_ONLY=false
DO_UPDATE=false
DO_UNINSTALL=false
INCLUDE_PREREQS=false
LOCAL_MARKETPLACE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --with-azure-tools) WITH_AZURE_TOOLS=true; shift ;;
    --verify-only)      VERIFY_ONLY=true; shift ;;
    --update)           DO_UPDATE=true; shift ;;
    --uninstall)        DO_UNINSTALL=true; shift ;;
    --include-prerequisites) INCLUDE_PREREQS=true; shift ;;
    --local-marketplace)
      if [[ $# -lt 2 || -z "${2:-}" || "${2:-}" == -* ]]; then
        echo "--local-marketplace requires a directory path" >&2
        exit 1
      fi
      LOCAL_MARKETPLACE="$2"
      shift 2
      ;;
    --local-marketplace=*)
      LOCAL_MARKETPLACE="${1#*=}"
      if [[ -z "$LOCAL_MARKETPLACE" ]]; then
        echo "--local-marketplace requires a directory path" >&2
        exit 1
      fi
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--with-azure-tools] [--verify-only] [--update] [--uninstall] [--include-prerequisites] [--local-marketplace <dir>]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

ARCH="$(uname -m)"
if [[ "$ARCH" != "arm64" ]]; then
  echo "Unsupported macOS architecture: $ARCH." >&2
  echo "Native macOS setup supports Apple Silicon (M1+) with Homebrew only." >&2
  echo "On Intel Macs, use GitHub Codespaces, Remote Linux (VS Code Remote SSH), or a local Linux VM with setup-linux.sh." >&2
  exit 1
fi

# Override from local prereqs.json when run from a checkout
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/prereqs.json" ]] && command -v python3 >/dev/null 2>&1; then
  eval "$(python3 -c '
import json, shlex, sys
d = json.load(open(sys.argv[1]))
for k, v in [("MIN_NODE","node"),("MIN_PYTHON","python"),("MIN_COPILOT_CLI","copilotCli"),("MIN_AZURE_CLI","azureCli"),("MIN_BICEP","bicep"),("MIN_TERRAFORM","terraform"),("MIN_LEFTHOOK","lefthook"),("REQUIRED_MARKETPLACE","requiredMarketplace"),("MARKETPLACE","marketplace"),("PLUGIN","plugin")]:
    if v in d: print(f"{k}={shlex.quote(str(d[v]))}")
if isinstance(d.get("requiredPlugins"), list):
    print("REQUIRED_PLUGINS=(" + " ".join(shlex.quote(str(x)) for x in d["requiredPlugins"]) + ")")
if isinstance(d.get("plugins"), list):
    print("PLUGINS=(" + " ".join(shlex.quote(str(x)) for x in d["plugins"]) + ")")
' "$SCRIPT_DIR/prereqs.json")"
fi
if [[ -n "$LOCAL_MARKETPLACE" ]]; then
  MARKETPLACE="$(cd "$LOCAL_MARKETPLACE" && pwd)"
fi

ver_ge() {
  [[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" == "$2" ]]
}

extract_semver() {
  grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -n1 || true
}

check_fts5() {
  local py="${1:-python3}"
  "$py" -c "import sqlite3; c=sqlite3.connect(':memory:'); c.execute('CREATE VIRTUAL TABLE p USING fts5(x)'); print('FTS5_OK')" 2>/dev/null | grep -q "FTS5_OK"
}

require_brew() {
  if ! command -v brew >/dev/null 2>&1; then
    echo "Homebrew is required for automatic installation on macOS: https://brew.sh" >&2
    exit 1
  fi
}

ensure_tool() {
  local label="$1" cmd="$2" ver_flag="$3" min_ver="$4" brew_pkg="$5" brew_mode="${6:-formula}"
  local current=""
  if command -v "$cmd" >/dev/null 2>&1; then
    current="$("$cmd" $ver_flag 2>&1 | extract_semver)"
  fi
  if [[ -n "$current" ]] && ver_ge "$current" "$min_ver"; then
    echo "[OK]   $label $current (>= $min_ver)"
    return 0
  fi
  if $VERIFY_ONLY; then
    echo "[MISS] $label (${current:-not found}; requires >= $min_ver)"
    return 1
  fi
  require_brew
  if [[ "$brew_mode" == "cask" ]]; then
    echo "Installing $label ($brew_pkg) via Homebrew Cask..."
    brew install --cask "$brew_pkg"
  else
    echo "Installing $label ($brew_pkg) via Homebrew..."
    brew install "$brew_pkg"
  fi
  current="$("$cmd" $ver_flag 2>&1 | extract_semver || true)"
  if [[ -n "$current" ]] && ver_ge "$current" "$min_ver"; then
    echo "[OK]   $label $current (>= $min_ver)"
    return 0
  fi
  echo "[WARN] $label installed; ensure Homebrew bin is on your PATH and re-run --verify-only."
  return 1
}

ensure_marketplace_target() {
  local target="$1" output
  if [[ -n "$LOCAL_MARKETPLACE" && "$target" == "$MARKETPLACE" ]]; then
    copilot plugin marketplace remove apex-plugins >/dev/null 2>&1 || true
  fi
  if output="$(copilot plugin marketplace add "$target" 2>&1)"; then
    echo "$output"
    return 0
  fi
  if grep -Eiq "already (registered|exists|available)|is a default marketplace" <<<"$output"; then
    echo "[OK]   Copilot plugin marketplace $target is already registered"
    return 0
  fi
  echo "$output" >&2
  return 1
}

update_or_install_plugin() {
  local p="$1"
  if copilot plugin update "$p" 2>/dev/null; then
    return 0
  fi
  copilot plugin install "$p"
}

if $DO_UNINSTALL; then
  for p in "${PLUGINS[@]}"; do
    copilot plugin uninstall "$p" || echo "Skipped $p (not installed)."
  done
  if $INCLUDE_PREREQS; then
    for rp in "${REQUIRED_PLUGINS[@]}"; do
      copilot plugin uninstall "$rp" || echo "Skipped prerequisite $rp (not installed)."
    done
  fi
  exit 0
fi

if $DO_UPDATE; then
  ensure_marketplace_target "$REQUIRED_MARKETPLACE"
  for rp in "${REQUIRED_PLUGINS[@]}"; do
    update_or_install_plugin "$rp"
  done
  ensure_marketplace_target "$MARKETPLACE"
  for p in "${PLUGINS[@]}"; do
    update_or_install_plugin "$p"
  done
  copilot plugin list
  exit 0
fi

echo "=== APEX macOS Setup ($PLUGIN) ==="
ALL_OK=true

ensure_tool "Node.js"            "node"    "--version" "$MIN_NODE"        "node@26"        || ALL_OK=false
ensure_tool "Python"             "python3" "--version" "$MIN_PYTHON"      "python@3.15"    || ALL_OK=false
ensure_tool "GitHub Copilot CLI" "copilot"  "--version" "$MIN_COPILOT_CLI" "copilot-cli"    "cask" || ALL_OK=false
ensure_tool "Lefthook"           "lefthook" "version"   "$MIN_LEFTHOOK"    "lefthook"       || ALL_OK=false

if command -v python3 >/dev/null 2>&1 && check_fts5 python3; then
  echo "[OK]   Python sqlite3 FTS5"
else
  echo "[MISS] Python sqlite3 FTS5 check failed"
  ALL_OK=false
fi

if $WITH_AZURE_TOOLS; then
  ensure_tool "Azure CLI"  "az"        "version"   "$MIN_AZURE_CLI" "azure-cli"                "cask" || ALL_OK=false
  ensure_tool "Bicep"      "bicep"     "--version" "$MIN_BICEP"     "azure/bicep/bicep"        || ALL_OK=false
  ensure_tool "Terraform"  "terraform" "version"   "$MIN_TERRAFORM" "hashicorp/tap/terraform"  || ALL_OK=false
  if command -v azd >/dev/null 2>&1; then
    echo "[OK]   Azure Developer CLI (azd)"
  elif ! $VERIFY_ONLY; then
    require_brew
    brew install azure/azd/azd
  else
    echo "[OPT]  Azure Developer CLI (azd) not found"
  fi
fi

if $VERIFY_ONLY; then
  if $ALL_OK; then
    echo ""
    echo "All checked prerequisites meet APEX minimums."
    exit 0
  fi
  echo ""
  echo "One or more prerequisites are missing or below minimum version."
  exit 1
fi

echo ""
echo "Installing mandatory prerequisites (${REQUIRED_PLUGINS[*]})..."
ensure_marketplace_target "$REQUIRED_MARKETPLACE"
for rp in "${REQUIRED_PLUGINS[@]}"; do
  copilot plugin install "$rp"
done

echo "Installing APEX plugins (${PLUGINS[*]}) from $MARKETPLACE..."
ensure_marketplace_target "$MARKETPLACE"
for p in "${PLUGINS[@]}"; do
  copilot plugin install "$p"
done
copilot plugin list

echo ""
echo "APEX is ready. Open VS Code, Copilot CLI, or Copilot App and run /apex-health or /apex-start."
