#!/usr/bin/env bash
# Automated setup, verification, update, and uninstall for APEX (apex@apex-plugins) on Linux & WSL2.
#
# Usage:
#   ./setup-linux.sh [--with-azure-tools] [--verify-only] [--update] [--uninstall]
set -euo pipefail

# Built-in defaults (validated against prereqs.json on every release build)
MIN_NODE="26.13.1"
MIN_PYTHON="3.15.0"
MIN_COPILOT_CLI="1.0.115"
MIN_AZURE_CLI="2.55.0"
MIN_BICEP="0.21.0"
MIN_TERRAFORM="1.11.0"
MIN_LEFTHOOK="2.2.4"
MARKETPLACE="jonathan-vella/apex-plugins"
PLUGIN="apex@apex-plugins"

WITH_AZURE_TOOLS=false
VERIFY_ONLY=false
DO_UPDATE=false
DO_UNINSTALL=false

for arg in "$@"; do
  case "$arg" in
    --with-azure-tools) WITH_AZURE_TOOLS=true ;;
    --verify-only)      VERIFY_ONLY=true ;;
    --update)           DO_UPDATE=true ;;
    --uninstall)        DO_UNINSTALL=true ;;
    -h|--help)
      echo "Usage: $0 [--with-azure-tools] [--verify-only] [--update] [--uninstall]"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

# Override from local prereqs.json when run from a checkout
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/prereqs.json" ]] && command -v python3 >/dev/null 2>&1; then
  eval "$(python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
for k, v in [("MIN_NODE","node"),("MIN_PYTHON","python"),("MIN_COPILOT_CLI","copilotCli"),("MIN_AZURE_CLI","azureCli"),("MIN_BICEP","bicep"),("MIN_TERRAFORM","terraform"),("MIN_LEFTHOOK","lefthook"),("MARKETPLACE","marketplace"),("PLUGIN","plugin")]:
    if v in d: print(f"{k}=\"{d[v]}\"")
' "$SCRIPT_DIR/prereqs.json")"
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

check_tool() {
  local label="$1" cmd="$2" ver_flag="$3" min_ver="$4"
  local current=""
  if command -v "$cmd" >/dev/null 2>&1; then
    current="$("$cmd" $ver_flag 2>&1 | extract_semver)"
  fi
  if [[ -n "$current" ]] && ver_ge "$current" "$min_ver"; then
    echo "[OK]   $label $current (>= $min_ver)"
    return 0
  fi
  echo "[MISS] $label (${current:-not found}; requires >= $min_ver)"
  return 1
}

install_node_26() {
  if command -v apt-get >/dev/null 2>&1; then
    curl -fsSL https://deb.nodesource.com/setup_26.x | sudo -E bash -
    sudo apt-get install -y nodejs
  elif command -v dnf >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_26.x | sudo bash -
    sudo dnf install -y nodejs
  else
    echo "Unsupported package manager for Node.js 26 LTS. Install Node >= $MIN_NODE via nvm or https://nodejs.org." >&2
    return 1
  fi
}

install_python_315() {
  if command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update
    sudo apt-get install -y software-properties-common
    sudo add-apt-repository -y ppa:deadsnakes/ppa
    sudo apt-get install -y python3.15 python3.15-venv
    echo "[INFO] Installed python3.15. Ensure 'python3' or 'APEX_PYTHON' points to python3.15."
  elif command -v dnf >/dev/null 2>&1; then
    sudo dnf install -y python3.15
  else
    echo "Unsupported package manager for Python 3.15. Install Python >= $MIN_PYTHON via pyenv, uv, or https://python.org." >&2
    return 1
  fi
}

install_copilot_cli() {
  curl -fsSL https://gh.io/copilot-install | bash
}

install_lefthook() {
  if command -v npm >/dev/null 2>&1; then
    npm install -g lefthook
  else
    echo "npm is required to install lefthook automatically. Install lefthook >= $MIN_LEFTHOOK from https://lefthook.dev/installation/." >&2
    return 1
  fi
}

install_azure_tools() {
  if ! check_tool "Azure CLI" "az" "version" "$MIN_AZURE_CLI"; then
    curl -sL https://aka.ms/InstallAzureCLIDeb | sudo bash || echo "[WARN] Install Azure CLI manually: https://learn.microsoft.com/cli/azure/install-azure-cli-linux"
  fi
  if ! check_tool "Bicep" "bicep" "--version" "$MIN_BICEP"; then
    if command -v az >/dev/null 2>&1; then
      az bicep install
    else
      echo "[WARN] Install Bicep manually after Azure CLI: az bicep install"
    fi
  fi
  if ! check_tool "Terraform" "terraform" "version" "$MIN_TERRAFORM"; then
    echo "[INFO] Install Terraform >= $MIN_TERRAFORM: https://developer.hashicorp.com/terraform/install"
  fi
  if ! command -v azd >/dev/null 2>&1; then
    curl -fsSL https://aka.ms/install-azd.sh | bash
  else
    echo "[OK]   Azure Developer CLI (azd)"
  fi
}

if $DO_UNINSTALL; then
  copilot plugin uninstall "$PLUGIN"
  echo "Uninstalled $PLUGIN."
  exit 0
fi

if $DO_UPDATE; then
  copilot plugin update "$PLUGIN"
  copilot plugin list
  exit 0
fi

if grep -qi microsoft /proc/version 2>/dev/null; then
  echo "=== APEX WSL2 Setup ($PLUGIN) ==="
  echo "[NOTE] WSL2 uses its own ~/.copilot/ store separate from native Windows. Do not mix both on the same checkout."
else
  echo "=== APEX Linux Setup ($PLUGIN) ==="
fi

ALL_OK=true

if ! check_tool "Node.js" "node" "--version" "$MIN_NODE"; then
  if $VERIFY_ONLY; then ALL_OK=false; else install_node_26 || ALL_OK=false; fi
fi

PY_BIN="python3"
if command -v python3.15 >/dev/null 2>&1; then PY_BIN="python3.15"; fi
if ! check_tool "Python" "$PY_BIN" "--version" "$MIN_PYTHON"; then
  if $VERIFY_ONLY; then ALL_OK=false; else install_python_315 || ALL_OK=false; fi
fi

if command -v "$PY_BIN" >/dev/null 2>&1 && check_fts5 "$PY_BIN"; then
  echo "[OK]   Python sqlite3 FTS5 ($PY_BIN)"
else
  echo "[MISS] Python sqlite3 FTS5 check failed"
  ALL_OK=false
fi

if ! check_tool "GitHub Copilot CLI" "copilot" "--version" "$MIN_COPILOT_CLI"; then
  if $VERIFY_ONLY; then ALL_OK=false; else install_copilot_cli || ALL_OK=false; fi
fi

if ! check_tool "Lefthook" "lefthook" "version" "$MIN_LEFTHOOK"; then
  if $VERIFY_ONLY; then ALL_OK=false; else install_lefthook || ALL_OK=false; fi
fi

if $WITH_AZURE_TOOLS; then
  if $VERIFY_ONLY; then
    check_tool "Azure CLI"  "az"        "version"   "$MIN_AZURE_CLI" || ALL_OK=false
    check_tool "Bicep"      "bicep"     "--version" "$MIN_BICEP"     || ALL_OK=false
    check_tool "Terraform"  "terraform" "version"   "$MIN_TERRAFORM" || ALL_OK=false
  else
    install_azure_tools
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
echo "Installing $PLUGIN from $MARKETPLACE..."
copilot plugin marketplace add "$MARKETPLACE"
copilot plugin install "$PLUGIN"
copilot plugin list

echo ""
echo "APEX is ready. Open VS Code, Copilot CLI, or Copilot App and run /apex-health or /apex-start."
