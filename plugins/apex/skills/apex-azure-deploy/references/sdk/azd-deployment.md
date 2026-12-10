# Azure Developer CLI — Quick Reference

> Condensed from **azd-deployment**. Full patterns (Bicep modules,
> hooks, RBAC post-provision, service discovery, idempotent deploys)
> in the **azd-deployment** plugin skill if installed.
>
> **See also**: [azd vs deploy.ps1 guide](../../../apex-iac-common/references/azd-vs-deploy-guide.md)
> for comparison, per-project conventions, and full workflow.

## Install

Prefer your OS package manager:

```bash
# Windows
winget install microsoft.azd

# macOS
brew install azd
```

On Linux, download and inspect the installer script before executing it (avoid piping remote scripts directly to a shell):

```bash
curl -fsSL https://aka.ms/install-azd.sh -o install-azd.sh
less install-azd.sh   # inspect before running
bash install-azd.sh
```

## Quick Start

```bash
azd auth login
azd init
azd up    # provision + build + deploy
```

## Best Practices

- Always use remoteBuild: true — local builds fail on ARM Macs deploying to AMD64
- Bicep outputs auto-populate .azure/<env>/.env — don't manually edit
- Use azd env set for secrets — not main.parameters.json defaults
- Service tags (azd-service-name) are required for azd to find Container Apps
- Use `|| true` in hooks — prevent RBAC "already exists" errors from failing deploy
