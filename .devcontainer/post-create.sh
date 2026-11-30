#!/usr/bin/env bash
# Install workspace dependencies after build-time tools and persistent mounts are ready.
set -euo pipefail

exec > >(tee "${HOME}/.devcontainer-install.log") 2>&1
trap 'printf "Setup failed at line %s; resolve the error and rerun post-create.sh.\n" "$LINENO" >&2' ERR
export PATH="${HOME}/.local/bin:${PWD}/node_modules/.bin:${PATH}"

printf "Preparing mounted cache directories...\n"
for directory in "${HOME}/.cache/uv" "${HOME}/.config/gh" "${TF_PLUGIN_CACHE_DIR:-${HOME}/.terraform.d/plugin-cache}"; do
    if [[ ! -d "$directory" || ! -w "$directory" ]]; then
        sudo -n mkdir -p "$directory"
        sudo -n chown "$(id -u):$(id -g)" "$directory"
    fi
done

printf "Installing workspace Node dependencies...\n"
npm_version="$(npm --version)"
if [[ "$npm_version" != "12.2.2" ]]; then
    printf "Expected npm 12.2.2, found %s.\n" "$npm_version" >&2
    exit 1
fi
npm ci --loglevel=error

printf "Installing Python requirements and editable recall package...\n"
if [[ ! -w /usr/local/python/current ]]; then
    sudo -n chown -R "$(id -u):$(id -g)" /usr/local/python/current
fi
# No C compiler is installed in the container; prevent compiled packages from falling back to sdists when mirror upload timestamps skew past UV_EXCLUDE_NEWER.
uv pip install --python /usr/local/python/current/bin/python3 --quiet \
    --only-binary numpy,pillow,matplotlib,contourpy,kiwisolver,markupsafe \
    --requirement "${PWD}/requirements.txt" --editable "${PWD}/tools/apex-recall"
python3 -c "import cairosvg, diagrams, matplotlib, PIL, pytest, ruff, apex_recall; assert cairosvg.svg2png(bytestring=b'<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"10\" height=\"10\"/>')[:8] == b'\x89PNG\r\n\x1a\n'"
apex-recall --version

printf "Installing pinned PowerShell script analysis tooling...\n"
npm run setup:powershell

printf "Verifying build tools and CLI configuration...\n"
pwsh --version
azqr --version
gitleaks version
uv --version
terraform version
az config set extension.use_dynamic_install=yes_without_prompt extension.dynamic_install_allow_preview=false auto-upgrade.enable=no bicep.use_binary_from_path=true --only-show-errors
if ! command -v bicep >/dev/null 2>&1; then
    printf "Expected preinstalled bicep binary on PATH.\n" >&2
    exit 1
fi
bicep --version

printf "Adding only missing MCP defaults...\n"
node .devcontainer/configure-mcp.mjs
node tools/scripts/validate-tool-versions.mjs

printf "Authenticate explicitly when needed; existing Git credentials and configuration were not changed.\n"
printf "Setup complete.\n"
