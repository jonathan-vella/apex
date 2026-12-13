# Terraform Validation Errors

| Error                       | Fix                                     |
| --------------------------- | --------------------------------------- |
| `Backend init failed`       | Check storage account access            |
| `Provider version conflict` | Update required_providers               |
| `State lock failed`         | Wait or force unlock                    |
| `Validation failed`         | Check terraform validate output         |
| `Error: Cycle:`             | See [Cycle Errors](#cycle-errors) below |

## Cycle Errors

`terraform validate` reports a cycle when two or more resources reference each other's attributes, creating a circular dependency.

### Common Pattern: CORS Cross-Reference

Multi-service App Service deployments often introduce a cycle when the API's CORS configuration references the frontend hostname and the frontend's app settings reference the API hostname:

```
Error: Cycle: azurerm_linux_web_app.frontend, azurerm_linux_web_app.api
```

### Fix Strategies

**Option A (recommended):** Break the circular reference with a Terraform variable (`var.frontend_origin`) for the frontend origin on the API's CORS block, passing the actual frontend URL after initial provisioning (never leave wildcard `["*"]` CORS in a completed deployment).

```hcl
variable "frontend_origin" {
  type        = string
  description = "Frontend origin for API CORS. Set after first deployment."
  default     = ""
}

resource "azurerm_linux_web_app" "api" {
  site_config {
    cors {
      allowed_origins     = var.frontend_origin != "" ? [var.frontend_origin] : ["*"]
      support_credentials = var.frontend_origin != "" ? true : false
    }
  }
}
```

**Option B:** Configure CORS in a post-provisioning step or separate resource after both apps exist.

### After Fixing

1. Run `terraform fmt -recursive`
2. Re-run `terraform validate` to confirm the cycle is resolved
3. Run `terraform plan` to verify the configuration

## Debug

```bash
TF_LOG=DEBUG terraform plan
```
