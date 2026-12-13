# AZCLI Validation

Validation steps for Azure CLI deployments.

## Prerequisites

- Working directory is the project's IaC folder, `infra/bicep/{project}/` (never the repository root)
- `./main.bicep` exists
- Docker available (if containerized)

## Validation Steps

### 1. Azure CLI Installation

Verify Azure CLI is installed:

```bash
az version
```

**If not installed:**

```
mcp_azure-mcp_extension_cli_install(cli-type: "az")
```

### 2. Authentication

```bash
az account show
```

**If not logged in:**

```bash
az login
```

**Set subscription:**

```bash
az account set --subscription <subscription-id>
```

### 3. Bicep Compilation

```bash
az bicep build --file ./main.bicep
```

### 4. Template Validation

```bash
# Subscription scope
az deployment sub validate \
  --location <location> \
  --template-file ./main.bicep \
  --parameters ./main.parameters.json

# Resource group scope
az deployment group validate \
  --resource-group <rg-name> \
  --template-file ./main.bicep \
  --parameters ./main.parameters.json
```

### 5. What-If Preview

```bash
# Subscription scope
az deployment sub what-if \
  --location <location> \
  --template-file ./main.bicep \
  --parameters ./main.parameters.json

# Resource group scope
az deployment group what-if \
  --resource-group <rg-name> \
  --template-file ./main.bicep \
  --parameters ./main.parameters.json
```

### 6. Docker Build (if containerized)

```bash
docker build -t <image>:test ./src/<service>
```

### 7. Azure Policy Validation

See [Policy Validation Guide](../../policy-validation.md) for instructions on retrieving and validating Azure policies for your subscription.

## References

- [Error handling](./errors.md)
- Automated preflight runner: [../scripts/validate-deployment.sh](../scripts/validate-deployment.sh) / [../scripts/validate-deployment.ps1](../scripts/validate-deployment.ps1) (`--template infra/bicep/<project>/main.bicep`)

## Next

Return results to **apex-azure-validate**. Validation-only stops;
deployment continuation follows its workflow and approval rules.
