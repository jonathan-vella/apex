FROM mcr.microsoft.com/azurelinux/core:4@sha256:73a393085f44f1024d13578f97a638aad1af9d98f498c6b01d10741ce205ed56

USER root
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

RUN dnf upgrade -y --refresh --setopt=install_weak_deps=False --setopt=tsflags=nodocs \
    && dnf install -y --setopt=install_weak_deps=False --setopt=tsflags=nodocs \
        bash ca-certificates curl jq tar gzip xz unzip cairo graphviz bats \
        git openssh-clients procps-ng sudo shadow-utils util-linux findutils coreutils-single diffutils \
        icu krb5-libs libatomic libstdc++ openssl-libs tzdata zlib-ng-compat \
    && dnf clean all \
    && rm -rf /var/cache/libdnf5/* \
    && groupadd --gid 1000 vscode \
    && useradd --uid 1000 --gid vscode --create-home --shell /bin/bash vscode \
    && printf 'vscode ALL=(root) NOPASSWD:ALL\n' > /etc/sudoers.d/vscode \
    && chmod 0440 /etc/sudoers.d/vscode \
    && visudo --check --file /etc/sudoers.d/vscode

COPY install-build-tools.sh download-checksums.json /tmp/apex-build-tools/
# Symlink /usr/bin/gh so host ~/.gitconfig entries written by `gh auth setup-git` on WSL/Linux work inside the container.
RUN bash /tmp/apex-build-tools/install-build-tools.sh \
    && ln -sf /usr/local/bin/gh /usr/bin/gh \
    && rm -rf /tmp/apex-build-tools \
    && install -d -m 0755 -o vscode -g vscode \
        /home/vscode/.cache /home/vscode/.cache/uv \
        /home/vscode/.config /home/vscode/.config/gh \
        /home/vscode/.local /home/vscode/.local/bin \
        /home/vscode/.terraform.d /home/vscode/.terraform.d/plugin-cache

# Feature installs run during the build, before devcontainer.json's containerEnv applies.
ARG APEX_NPM_REGISTRY_HOST_PATH=registry.npmjs.org/
ARG APEX_PIP_INDEX_HOST_PATH=pypi.org/simple/
ENV LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    NPM_CONFIG_REGISTRY="https://${APEX_NPM_REGISTRY_HOST_PATH}" \
    PIP_INDEX_URL="https://${APEX_PIP_INDEX_HOST_PATH}" \
    UV_INDEX_URL="https://${APEX_PIP_INDEX_HOST_PATH}" \
    UV_EXCLUDE_NEWER="7 days"
