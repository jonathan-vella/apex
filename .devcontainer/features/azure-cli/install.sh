#!/usr/bin/env bash
# The upstream Azure CLI feature requires dpkg even on its pip installation path.
set -euo pipefail

if [[ ! "${VERSION:-}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ || ! "${PIPVERSION:-}" =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ ]]; then
    echo "Azure CLI and pip require exact stable version options." >&2
    exit 1
fi

export UV_NO_CACHE=1
export UV_EXCLUDE_NEWER="${UV_EXCLUDE_NEWER:-7 days}"
uv venv --python /usr/local/python/current/bin/python3 /opt/azure-cli
uv pip install --python /opt/azure-cli/bin/python "azure-cli==${VERSION}" "pip==${PIPVERSION}"
ln -sf /opt/azure-cli/bin/az /usr/local/bin/az
az version --output none
