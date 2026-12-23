#!/usr/bin/env bash
# Automated setup, verification, update, and uninstall for APEX (apex@apex-plugins) on Linux & WSL2.
#
# Usage:
#   ./setup-linux.sh [--with-azure-tools] [--verify-only] [--update] [--uninstall]
set -euo pipefail

# Built-in defaults (validated against prereqs.json on every release build)
MIN_NODE="26.13.1"
MIN_PYTHON="3.15.0"
UV_VERSION="0.14.0"
MIN_COPILOT_CLI="1.0.128"
MIN_COPILOT_CLI_BUILD="1.0.128-2"
MIN_AZURE_CLI="2.55.0"
MIN_BICEP="0.21.0"
MIN_TERRAFORM="1.11.0"
MIN_LEFTHOOK="2.2.4"
AZURE_CLI_INSTALL_SHA256="01fada4dafe903fa6edae138d3e3ca2e6e4295d7c8a35e48632bba4aa9dbe9d9"
AZD_INSTALL_SHA256="db4c841f39d65c5e2df052cd1183463c8230ad1b5448264fa8371928c42b5e85"
REQUIRED_MARKETPLACE="github/awesome-copilot"
REQUIRED_PLUGINS=("microsoft-docs@awesome-copilot" "azure@awesome-copilot")
MARKETPLACE="jonathan-vella/apex-plugins"
PLUGIN="apex@apex-plugins"
PLUGINS=("apex@apex-plugins" "apex-diagrams@apex-plugins" "apex-rfi-rfp@apex-plugins" "apex-ops@apex-plugins")
LOCAL_PREFIX="$HOME/.local"
LOCAL_BIN="$LOCAL_PREFIX/bin"
LOCAL_LIB="$LOCAL_PREFIX/lib"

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

export PATH="$LOCAL_BIN:$PATH"
export LD_LIBRARY_PATH="$LOCAL_LIB${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

# Override from local prereqs.json when run from a checkout
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/prereqs.json" ]] && command -v python3 >/dev/null 2>&1; then
  eval "$(python3 -c '
import json, shlex, sys
d = json.load(open(sys.argv[1]))
for k, v in [("MIN_NODE","node"),("MIN_PYTHON","python"),("UV_VERSION","uv"),("MIN_COPILOT_CLI","copilotCli"),("MIN_COPILOT_CLI_BUILD","copilotCliBuild"),("MIN_AZURE_CLI","azureCli"),("MIN_BICEP","bicep"),("MIN_TERRAFORM","terraform"),("MIN_LEFTHOOK","lefthook"),("REQUIRED_MARKETPLACE","requiredMarketplace"),("MARKETPLACE","marketplace"),("PLUGIN","plugin")]:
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

machine_arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo "x64" ;;
    aarch64|arm64) echo "arm64" ;;
    *)
      echo "Unsupported architecture: $(uname -m)" >&2
      return 1
      ;;
  esac
}

terraform_arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo "amd64" ;;
    aarch64|arm64) echo "arm64" ;;
    *)
      echo "Unsupported architecture: $(uname -m)" >&2
      return 1
      ;;
  esac
}

download_verified() {
  local url="$1" target="$2" expected_sha256="$3"
  if ! curl -fSLo "$target" "$url"; then
    return 1
  fi
  printf '%s  %s\n' "$expected_sha256" "$target" | sha256sum -c -
}

run_verified_installer() {
  local url="$1" expected_sha256="$2" use_sudo="$3" tmp_dir status
  tmp_dir="$(mktemp -d)"
  if ! download_verified "$url" "$tmp_dir/installer.sh" "$expected_sha256"; then
    rm -rf "$tmp_dir"
    return 1
  fi
  if [[ "$use_sudo" == true ]]; then
    sudo bash "$tmp_dir/installer.sh" || status=$?
  else
    bash "$tmp_dir/installer.sh" || status=$?
  fi
  rm -rf "$tmp_dir"
  return "${status:-0}"
}

login_profile() {
  if [[ -f "$HOME/.bash_profile" ]]; then
    echo "$HOME/.bash_profile"
  elif [[ -f "$HOME/.bash_login" ]]; then
    echo "$HOME/.bash_login"
  else
    echo "$HOME/.profile"
  fi
}

persist_local_bin() {
  mkdir -p "$LOCAL_BIN"
  local profile
  profile="$(login_profile)"
  local line
  for line in \
    'export PATH="$HOME/.local/bin:$PATH"' \
    'export LD_LIBRARY_PATH="$HOME/.local/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"'; do
    if [[ ! -f "$profile" ]] || ! grep -Fqx "$line" "$profile"; then
      printf '\n%s\n' "$line" >> "$profile"
    fi
  done
}

install_node_runtime_dependencies() {
  local tmp_dir rpm_file library
  if ldconfig -p 2>/dev/null | grep -q 'libatomic\.so\.1'; then
    return 0
  fi
  if command -v dnf >/dev/null 2>&1 &&
    command -v rpm2cpio >/dev/null 2>&1 &&
    command -v 7z >/dev/null 2>&1; then
    tmp_dir="$(mktemp -d)"
    dnf download --destdir "$tmp_dir" libatomic
    rpm_file="$(find "$tmp_dir" -maxdepth 1 -name 'libatomic-*.rpm' -print -quit)"
    if [[ -n "$rpm_file" ]]; then
      rpm2cpio "$rpm_file" > "$tmp_dir/libatomic.cpio"
      mkdir -p "$tmp_dir/extracted"
      7z x -y "-o$tmp_dir/extracted" "$tmp_dir/libatomic.cpio" >/dev/null || true
      library="$(find "$tmp_dir/extracted/usr/lib64" -maxdepth 1 -type f -name 'libatomic.so.1.*' -print -quit)"
      if [[ -n "$library" ]]; then
        mkdir -p "$LOCAL_LIB"
        cp "$library" "$LOCAL_LIB/libatomic.so.1"
        rm -rf "$tmp_dir"
        persist_local_bin
        return 0
      fi
    fi
    rm -rf "$tmp_dir"
  fi
  if command -v dnf >/dev/null 2>&1; then
    sudo dnf install -y libatomic
  elif command -v apt-get >/dev/null 2>&1; then
    sudo apt-get install -y libatomic1
  fi
}

install_node_26() {
  local arch tmp_dir install_dir archive_name release_url
  arch="$(machine_arch)" || return 1
  tmp_dir="$(mktemp -d)"
  install_dir="$LOCAL_PREFIX/opt/node-v$MIN_NODE-linux-$arch"
  archive_name="node-v$MIN_NODE-linux-$arch.tar.xz"
  release_url="https://nodejs.org/dist/v$MIN_NODE"
  install_node_runtime_dependencies
  persist_local_bin
  mkdir -p "$install_dir"
  if ! curl -fSLo "$tmp_dir/$archive_name" "$release_url/$archive_name"; then
    rm -rf "$tmp_dir"
    return 1
  fi
  if ! curl -fSLo "$tmp_dir/SHASUMS256.txt" "$release_url/SHASUMS256.txt"; then
    rm -rf "$tmp_dir"
    return 1
  fi
  if ! (cd "$tmp_dir" && grep -F "  $archive_name" SHASUMS256.txt | sha256sum -c -); then
    rm -rf "$tmp_dir"
    return 1
  fi
  if ! tar -xJf "$tmp_dir/$archive_name" -C "$install_dir" --strip-components=1; then
    rm -rf "$tmp_dir"
    return 1
  fi
  ln -sf "$install_dir/bin/node" "$LOCAL_BIN/node"
  ln -sf "$install_dir/bin/npm" "$LOCAL_BIN/npm"
  ln -sf "$install_dir/bin/npx" "$LOCAL_BIN/npx"
  rm -rf "$tmp_dir"
}

install_python_315() {
  local arch tmp_dir archive_name archive_url expected_sha256 install_dir python_path uv_bin
  arch="$(machine_arch)" || return 1
  case "$arch" in
    x64)
      archive_name="uv-x86_64-unknown-linux-gnu.tar.gz"
      expected_sha256="5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9"
      ;;
    arm64)
      archive_name="uv-aarch64-unknown-linux-gnu.tar.gz"
      expected_sha256="8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef"
      ;;
  esac
  tmp_dir="$(mktemp -d)"
  archive_url="https://github.com/astral-sh/uv/releases/download/$UV_VERSION/$archive_name"
  install_dir="$LOCAL_PREFIX/opt/uv-$UV_VERSION"
  mkdir -p "$install_dir"
  persist_local_bin
  uv_bin="$LOCAL_BIN/uv"
  if [[ ! -x "$uv_bin" ]] || ! "$uv_bin" --version 2>/dev/null | grep -Fqx "uv $UV_VERSION"; then
    if ! download_verified "$archive_url" "$tmp_dir/$archive_name" "$expected_sha256" ||
      ! tar -xzf "$tmp_dir/$archive_name" -C "$install_dir" --strip-components=1; then
      rm -rf "$tmp_dir"
      return 1
    fi
    ln -sf "$install_dir/uv" "$uv_bin"
    ln -sf "$install_dir/uvx" "$LOCAL_BIN/uvx"
  fi
  rm -rf "$tmp_dir"
  "$uv_bin" python install "$MIN_PYTHON"
  python_path="$("$uv_bin" python find "$MIN_PYTHON")"
  ln -sf "$python_path" "$LOCAL_BIN/python3"
  ln -sf "$python_path" "$LOCAL_BIN/python3.15"
}

install_copilot_cli() {
  local arch tmp_dir archive_name archive_url expected_sha256
  arch="$(machine_arch)" || return 1
  case "$arch" in
    x64)
      archive_name="copilot-linux-x64.tar.gz"
      expected_sha256="f8b2796127fd9df5f26d4fd9e540628f24dda1d47a3d9cd4ff44cf453ef7041d"
      ;;
    arm64)
      archive_name="copilot-linux-arm64.tar.gz"
      expected_sha256="59766546071d938bd6b46cd8d843186dfa0c31c0c5b40d21f8dad58dbc9286ca"
      ;;
  esac
  tmp_dir="$(mktemp -d)"
  archive_url="https://github.com/github/copilot-cli/releases/download/v$MIN_COPILOT_CLI_BUILD/$archive_name"
  persist_local_bin
  if ! download_verified "$archive_url" "$tmp_dir/$archive_name" "$expected_sha256" ||
    ! tar -xzf "$tmp_dir/$archive_name" -C "$LOCAL_BIN"; then
    rm -rf "$tmp_dir"
    return 1
  fi
  chmod +x "$LOCAL_BIN/copilot"
  rm -rf "$tmp_dir"
}

install_lefthook() {
  if command -v npm >/dev/null 2>&1; then
    npm install --global --prefix "$LOCAL_PREFIX" "lefthook@$MIN_LEFTHOOK"
    persist_local_bin
  else
    echo "npm is required to install lefthook automatically. Install lefthook >= $MIN_LEFTHOOK from https://lefthook.dev/installation/." >&2
    return 1
  fi
}

find_bicep() {
  local azure_config_dir="${AZURE_CONFIG_DIR:-$HOME/.azure}"
  if command -v bicep >/dev/null 2>&1; then
    command -v bicep
  elif [[ -x "$azure_config_dir/bin/bicep" ]]; then
    echo "$azure_config_dir/bin/bicep"
  else
    echo "bicep"
  fi
}

install_azure_tools() {
  if ! check_tool "Azure CLI" "az" "version" "$MIN_AZURE_CLI"; then
    if command -v apt-get >/dev/null 2>&1; then
      run_verified_installer "https://aka.ms/InstallAzureCLIDeb" "$AZURE_CLI_INSTALL_SHA256" true
    elif command -v dnf >/dev/null 2>&1; then
      sudo dnf install -y azure-cli
    else
      echo "[WARN] Install Azure CLI manually: https://learn.microsoft.com/cli/azure/install-azure-cli-linux"
      return 1
    fi
  fi
  if ! check_tool "Bicep" "bicep" "--version" "$MIN_BICEP"; then
    if command -v az >/dev/null 2>&1; then
      az bicep install
    else
      echo "[WARN] Install Bicep manually after Azure CLI: az bicep install"
    fi
  fi
  if ! check_tool "Terraform" "terraform" "version" "$MIN_TERRAFORM"; then
    local arch tmp_dir archive_name release_url
    arch="$(terraform_arch)" || return 1
    tmp_dir="$(mktemp -d)"
    archive_name="terraform_${MIN_TERRAFORM}_linux_${arch}.zip"
    release_url="https://releases.hashicorp.com/terraform/$MIN_TERRAFORM"
    persist_local_bin
    if ! curl -fSLo "$tmp_dir/$archive_name" "$release_url/$archive_name"; then
      rm -rf "$tmp_dir"
      return 1
    fi
    if ! curl -fSLo "$tmp_dir/SHA256SUMS" "$release_url/terraform_${MIN_TERRAFORM}_SHA256SUMS"; then
      rm -rf "$tmp_dir"
      return 1
    fi
    if ! (cd "$tmp_dir" && grep -F "  $archive_name" SHA256SUMS | sha256sum -c -); then
      rm -rf "$tmp_dir"
      return 1
    fi
    if ! python3 -m zipfile -e "$tmp_dir/$archive_name" "$LOCAL_BIN"; then
      rm -rf "$tmp_dir"
      return 1
    fi
    chmod +x "$LOCAL_BIN/terraform"
    rm -rf "$tmp_dir"
  fi
  if ! command -v azd >/dev/null 2>&1; then
    if command -v apt-get >/dev/null 2>&1 || command -v dnf >/dev/null 2>&1; then
      run_verified_installer "https://aka.ms/install-azd.sh" "$AZD_INSTALL_SHA256" false
    else
      echo "[WARN] Install Azure Developer CLI manually from the signed package for your distribution." >&2
      return 1
    fi
  else
    echo "[OK]   Azure Developer CLI (azd)"
  fi
}

ensure_marketplace() {
  local target="${1:-$MARKETPLACE}" output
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
  ensure_marketplace "$REQUIRED_MARKETPLACE"
  for rp in "${REQUIRED_PLUGINS[@]}"; do
    update_or_install_plugin "$rp"
  done
  ensure_marketplace "$MARKETPLACE"
  for p in "${PLUGINS[@]}"; do
    update_or_install_plugin "$p"
  done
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
check_tool "Node.js" "node" "--version" "$MIN_NODE" >/dev/null || ALL_OK=false

PY_BIN="python3"
if command -v python3.15 >/dev/null 2>&1; then PY_BIN="python3.15"; fi
if ! check_tool "Python" "$PY_BIN" "--version" "$MIN_PYTHON"; then
  if $VERIFY_ONLY; then ALL_OK=false; else install_python_315 || ALL_OK=false; fi
fi
PY_BIN="python3"
if command -v python3.15 >/dev/null 2>&1; then PY_BIN="python3.15"; fi
check_tool "Python" "$PY_BIN" "--version" "$MIN_PYTHON" >/dev/null || ALL_OK=false

if command -v "$PY_BIN" >/dev/null 2>&1 && check_fts5 "$PY_BIN"; then
  echo "[OK]   Python sqlite3 FTS5 ($PY_BIN)"
else
  echo "[MISS] Python sqlite3 FTS5 check failed"
  ALL_OK=false
fi

if ! check_tool "GitHub Copilot CLI" "copilot" "--version" "$MIN_COPILOT_CLI"; then
  if $VERIFY_ONLY; then ALL_OK=false; else install_copilot_cli || ALL_OK=false; fi
fi
check_tool "GitHub Copilot CLI" "copilot" "--version" "$MIN_COPILOT_CLI" >/dev/null || ALL_OK=false

if ! check_tool "Lefthook" "lefthook" "version" "$MIN_LEFTHOOK"; then
  if $VERIFY_ONLY; then ALL_OK=false; else install_lefthook || ALL_OK=false; fi
fi
check_tool "Lefthook" "lefthook" "version" "$MIN_LEFTHOOK" >/dev/null || ALL_OK=false

if $WITH_AZURE_TOOLS; then
  if $VERIFY_ONLY; then
    check_tool "Azure CLI"  "az"        "version"   "$MIN_AZURE_CLI" || ALL_OK=false
    check_tool "Bicep"      "$(find_bicep)" "--version" "$MIN_BICEP"  || ALL_OK=false
    check_tool "Terraform"  "terraform" "version"   "$MIN_TERRAFORM" || ALL_OK=false
  else
    install_azure_tools || ALL_OK=false
    check_tool "Azure CLI"  "az"        "version"   "$MIN_AZURE_CLI" || ALL_OK=false
    check_tool "Bicep"      "$(find_bicep)" "--version" "$MIN_BICEP"  || ALL_OK=false
    check_tool "Terraform"  "terraform" "version"   "$MIN_TERRAFORM" || ALL_OK=false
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

if ! $ALL_OK; then
  echo ""
  echo "One or more prerequisites could not be installed. Resolve the errors above and re-run this script." >&2
  exit 1
fi

echo ""
echo "Installing mandatory prerequisites (${REQUIRED_PLUGINS[*]})..."
ensure_marketplace "$REQUIRED_MARKETPLACE"
for rp in "${REQUIRED_PLUGINS[@]}"; do
  copilot plugin install "$rp"
done

echo "Installing APEX plugins (${PLUGINS[*]}) from $MARKETPLACE..."
ensure_marketplace "$MARKETPLACE"
for p in "${PLUGINS[@]}"; do
  copilot plugin install "$p"
done
copilot plugin list

echo ""
echo "APEX is ready. Open VS Code, Copilot CLI, or Copilot App and run /apex-health or /apex-start."
