#!/usr/bin/env bash
# Build-only installation of release archives verified against the committed manifest; requires jq.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
MANIFEST="${SCRIPT_DIR}/download-checksums.json"
MACHINE="$(uname -m)"

case "$MACHINE" in
    x86_64)
        ARCHITECTURE="amd64"
        UV_TARGET="x86_64-unknown-linux-gnu"
        X64_OR_ARM64="x64"
        ;;
    aarch64 | arm64)
        ARCHITECTURE="arm64"
        UV_TARGET="aarch64-unknown-linux-gnu"
        X64_OR_ARM64="arm64"
        ;;
    *) echo "Unsupported build architecture: ${MACHINE}; expected x86_64 or aarch64" >&2; exit 1 ;;
esac

LOCAL_BIN_DIR="${APEX_LOCAL_BIN_DIR:-/usr/local/bin}"
USR_BIN_DIR="${APEX_USR_BIN_DIR:-/usr/bin}"
PWSH_INSTALL_DIR="${APEX_PWSH_INSTALL_DIR:-/opt/microsoft/powershell/7}"
ETC_SHELLS="${APEX_ETC_SHELLS:-/etc/shells}"

WORK_DIR="$(mktemp -d)"
trap 'rm -rf -- "$WORK_DIR"' EXIT

tools=("$@")
if [[ ${#tools[@]} -eq 0 ]]; then
    tools=(uv gitleaks terraform gh bicep azd azqr powershell)
fi

for tool in "${tools[@]}"; do
    case "$tool" in
        uv | gitleaks | terraform | gh | bicep | azd | azqr | powershell) ;;
        *) echo "Unsupported build tool: ${tool}" >&2; exit 1 ;;
    esac
    version="$(jq -er --arg tool "$tool" '.[$tool].version' "$MANIFEST")"
    url="$(jq -er --arg tool "$tool" --arg arch "$ARCHITECTURE" '.[$tool].artifacts[$arch].url' "$MANIFEST")"
    checksum="$(jq -er --arg tool "$tool" --arg arch "$ARCHITECTURE" '.[$tool].artifacts[$arch].sha256' "$MANIFEST")"
    case "$tool" in
        uv) expected_url="https://github.com/astral-sh/uv/releases/download/${version}/uv-${UV_TARGET}.tar.gz" ;;
        gitleaks) expected_url="https://github.com/gitleaks/gitleaks/releases/download/v${version}/gitleaks_${version}_linux_${X64_OR_ARM64}.tar.gz" ;;
        terraform) expected_url="https://releases.hashicorp.com/terraform/${version}/terraform_${version}_linux_${ARCHITECTURE}.zip" ;;
        gh) expected_url="https://github.com/cli/cli/releases/download/v${version}/gh_${version}_linux_${ARCHITECTURE}.tar.gz" ;;
        bicep) expected_url="https://github.com/Azure/bicep/releases/download/v${version}/bicep-linux-${X64_OR_ARM64}" ;;
        azd) expected_url="https://github.com/Azure/azure-dev/releases/download/azure-dev-cli_${version}/azd-linux-${ARCHITECTURE}.tar.gz" ;;
        azqr) expected_url="https://github.com/Azure/azqr/releases/download/v.${version}/azqr-linux-${ARCHITECTURE}.zip" ;;
        powershell) expected_url="https://github.com/PowerShell/PowerShell/releases/download/v${version}/powershell-${version}-linux-${X64_OR_ARM64}.tar.gz" ;;
    esac
    if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ || "$url" != "$expected_url" || ! "$checksum" =~ ^[0-9a-f]{64}$ ]]; then
        echo "Invalid download manifest entry: ${tool}/${ARCHITECTURE}" >&2
        exit 1
    fi
    archive="${WORK_DIR}/${tool}.download"
    curl --fail --silent --show-error --location --retry 3 \
        --connect-timeout 30 --max-time 300 \
        --proto '=https' --proto-redir '=https' --tlsv1.2 \
        --output "$archive" "$url"
    printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check --strict
    case "$tool" in
        uv)
            tar --extract --gzip --file "$archive" --directory "$WORK_DIR" --no-same-owner \
                "uv-${UV_TARGET}/uv" "uv-${UV_TARGET}/uvx"
            install -m 0755 "${WORK_DIR}/uv-${UV_TARGET}/uv" "${LOCAL_BIN_DIR}/uv"
            install -m 0755 "${WORK_DIR}/uv-${UV_TARGET}/uvx" "${LOCAL_BIN_DIR}/uvx"
            ;;
        gitleaks)
            tar --extract --gzip --file "$archive" --directory "$WORK_DIR" --no-same-owner gitleaks
            install -m 0755 "${WORK_DIR}/gitleaks" "${LOCAL_BIN_DIR}/gitleaks"
            ;;
        terraform)
            unzip -q "$archive" terraform -d "$WORK_DIR"
            install -m 0755 "${WORK_DIR}/terraform" "${LOCAL_BIN_DIR}/terraform"
            ;;
        gh)
            member="gh_${version}_linux_${ARCHITECTURE}/bin/gh"
            tar --extract --gzip --file "$archive" --directory "$WORK_DIR" --no-same-owner "$member"
            install -m 0755 "${WORK_DIR}/${member}" "${LOCAL_BIN_DIR}/gh"
            ;;
        bicep)
            install -m 0755 "$archive" "${LOCAL_BIN_DIR}/bicep"
            ;;
        azd)
            member="azd-linux-${ARCHITECTURE}"
            tar --extract --gzip --file "$archive" --directory "$WORK_DIR" --no-same-owner "$member"
            install -m 0755 "${WORK_DIR}/${member}" "${LOCAL_BIN_DIR}/azd"
            ;;
        azqr)
            extract_dir="${WORK_DIR}/azqr-extract"
            mkdir -p "$extract_dir"
            unzip -q -o "$archive" -d "$extract_dir"
            binary="$(find "$extract_dir" -type f -name azqr | head -n 1)"
            if [[ -z "$binary" ]]; then
                echo "azqr binary not found in the downloaded archive" >&2
                exit 1
            fi
            install -m 0755 "$binary" "${LOCAL_BIN_DIR}/azqr"
            ;;
        powershell)
            rm -rf -- "$PWSH_INSTALL_DIR"
            install -d -m 0755 "$PWSH_INSTALL_DIR"
            tar --extract --gzip --file "$archive" --directory "$PWSH_INSTALL_DIR" --no-same-owner
            if [[ ! -f "${PWSH_INSTALL_DIR}/pwsh" ]]; then
                echo "pwsh binary not found in the downloaded archive" >&2
                exit 1
            fi
            chmod 0755 "${PWSH_INSTALL_DIR}/pwsh"
            ln -sf "${PWSH_INSTALL_DIR}/pwsh" "${LOCAL_BIN_DIR}/pwsh"
            if [[ ! -e "${USR_BIN_DIR}/pwsh" ]]; then
                ln -s "${PWSH_INSTALL_DIR}/pwsh" "${USR_BIN_DIR}/pwsh"
            fi
            if [[ -f "$ETC_SHELLS" ]] && ! grep -qxF "${LOCAL_BIN_DIR}/pwsh" "$ETC_SHELLS"; then
                printf '%s\n' "${LOCAL_BIN_DIR}/pwsh" >> "$ETC_SHELLS"
            fi
            ;;
    esac
done
