#!/bin/bash
# Runs on every container start without installing or upgrading dependencies.

set -e

printf "\n Starting container...\n"

# Labels only: a custom registry URL can carry credentials, so it is never printed.
package_source_kind() {
    case "$1" in
        "") printf 'unset' ;;
        https://packagefeedproxy.microsoft.io/*) printf 'Microsoft CFS' ;;
        "https://$2/"*) printf 'public' ;;
        *) printf 'custom' ;;
    esac
}
npm_source=$(package_source_kind "${NPM_CONFIG_REGISTRY:-}" registry.npmjs.org)
pip_source=$(package_source_kind "${PIP_INDEX_URL:-}" pypi.org)
uv_source=$(package_source_kind "${UV_INDEX_URL:-}" pypi.org)
printf "    package sources       npm: %s, pip: %s, uv: %s\n" "$npm_source" "$pip_source" "$uv_source"
if [[ "$npm_source$pip_source$uv_source" != *"Microsoft CFS"* ]]; then
    printf "    Microsoft maintainers: opt in to CFS (see README Package Sources).\n"
elif [[ "$npm_source" != "Microsoft CFS" || "$pip_source" != "Microsoft CFS" || "$uv_source" != "Microsoft CFS" ]]; then
    printf "    WARNING: CFS opt-in is incomplete; set both APEX_NPM_REGISTRY_HOST_PATH and APEX_PIP_INDEX_HOST_PATH.\n"
fi

printf "    Azure MCP release     checking stable release (30s registry timeout)\n"
mcp_cache_dir="${APEX_MCP_CACHE_DIR:-${XDG_CACHE_HOME:-${HOME}/.cache}/apex}"
mcp_cache_file="${mcp_cache_dir}/mcp-release-current.cache"
mcp_cache_ttl="${APEX_MCP_CACHE_TTL_SECONDS:-86400}"
mcp_cache_key=""
if [[ -r .mcp.json ]]; then
    if [[ -x /usr/bin/sha256sum ]]; then
        mcp_sha256=/usr/bin/sha256sum
    elif command -v sha256sum >/dev/null 2>&1; then
        mcp_sha256=sha256sum
    else
        mcp_sha256=""
    fi
    if [[ -n "$mcp_sha256" ]]; then
        mcp_cache_key="$(
            {
                printf '%s\0' "${NPM_CONFIG_REGISTRY:-}"
                /bin/cat .mcp.json
            } | "$mcp_sha256" 2>/dev/null | { IFS=' ' read -r digest _ && printf '%s' "$digest"; }
        )"
    fi
fi
mcp_cache_hit=false
if [[ -n "$mcp_cache_key" && -r "$mcp_cache_file" ]]; then
    printf -v mcp_now '%(%s)T' -1
    {
        IFS= read -r cached_ts || cached_ts=""
        IFS= read -r cached_key || cached_key=""
        cached_body=""
        while IFS= read -r line; do
            cached_body="${cached_body}${line}"$'\n'
        done
    } < "$mcp_cache_file"
    if [[ "$cached_ts" =~ ^[0-9]+$ && "$cached_key" == "$mcp_cache_key" && $((mcp_now - cached_ts)) -lt "$mcp_cache_ttl" ]]; then
        mcp_cache_hit=true
        printf '    Azure MCP release     current (cached)\n%s' "$cached_body"
    fi
fi
if [[ "$mcp_cache_hit" != true ]]; then
    if command -v npm >/dev/null 2>&1; then
        if release_status=$(npm run --silent check:mcp-release 2>&1); then
            printf '    Azure MCP release     current\n%s\n' "$release_status"
            if [[ -n "$mcp_cache_key" ]]; then
                printf -v mcp_now '%(%s)T' -1
                if /bin/mkdir -p -m 0700 "$mcp_cache_dir" 2>/dev/null; then
                    /bin/chmod 0700 "$mcp_cache_dir" 2>/dev/null || true
                    (
                        umask 077
                        printf '%s\n%s\n%s\n' "$mcp_now" "$mcp_cache_key" "$release_status" > "$mcp_cache_file"
                        /bin/chmod 0600 "$mcp_cache_file"
                    ) 2>/dev/null || true
                fi
            fi
        else
            printf '    WARNING: Azure MCP release is outdated or could not be verified.\n%s\n' "$release_status"
            printf "    Review the result before APEX; retry with 'npm run check:mcp-release'.\n"
        fi
    else
        printf "    WARNING: npm unavailable; run 'npm run check:mcp-release' after setup completes.\n"
    fi
fi

printf "    azd auth              "
if command -v azd >/dev/null 2>&1 && azd auth token --output json >/dev/null 2>&1; then
    printf "authenticated\n"
else
    printf "not authenticated - run 'azd auth login'\n"
fi

# An interactive rm/mv/cp alias can hang an agent terminal waiting for a prompt it never gets.
# post-start.sh itself is non-interactive, so .bashrc's aliases must be probed via -i.
interactive_aliases=""
alias_output="$(bash -i -c 'alias rm mv cp' 2>/dev/null || true)"
for name in rm mv cp; do
    if printf '%s\n' "$alias_output" | grep -qE "^alias ${name}=.*(^|[[:space:]'\"])(-[a-zA-Z]*i[a-zA-Z]*|--interactive)([[:space:]'\"]|$)"; then
        interactive_aliases="$interactive_aliases $name"
    fi
done
if [ -n "$interactive_aliases" ]; then
    printf "    WARNING: interactive shell alias(es) found:%s\n" "$interactive_aliases"
    printf "    Agent terminals inherit these; drop the -i flag (see dotfiles shell/.bashrc).\n"
fi

printf " Container ready\n\n"
