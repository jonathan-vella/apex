<!-- ref:private-endpoint-pattern-v1 -->

# Private Endpoint Wiring Pattern

Standard three-resource pattern for private connectivity.

## Private Endpoint + DNS Zone Group

```bicep
// Private endpoint for a PaaS service
resource privateEndpoint 'Microsoft.Network/privateEndpoints@2025-09-01' = {
  name: 'pe-${serviceName}-${uniqueSuffix}'
  location: location
  tags: tags
  properties: {
    subnet: {
      id: subnetId
    }
    privateLinkServiceConnections: [
      {
        name: 'plsc-${serviceName}'
        properties: {
          privateLinkServiceId: targetResourceId
          groupIds: [groupId]
        }
      }
    ]
  }
}

resource privateDnsZoneGroup 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2025-09-01' = {
  parent: privateEndpoint
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [
      {
        name: 'config'
        properties: {
          privateDnsZoneId: privateDnsZoneId
        }
      }
    ]
  }
}
```

## DNS Zone Provisioning Rule

Resolve ownership under the
[canonical networking contract](../../apex-azure-defaults/references/iac-security-baseline.md#private-networking-and-dns)
first. Do not duplicate verified central or DINE-owned DNS components.
For project-owned DNS, if the project does NOT provision shared zones centrally, the module MUST:

1. Create the `privatelink.*` DNS zone within the module
2. Create a VNet link to the foundation VNet
3. Pass the created zone's output resource ID into the PE configuration

Never use a bare `resourceId()` pointing to a DNS zone that nothing creates.
All PE modules (PostgreSQL, Redis, Storage, Key Vault) must follow the same
pattern — do not diverge per service.

---

## Group IDs by Service Type

| Service       | Group ID    | DNS Zone                             |
| ------------- | ----------- | ------------------------------------ |
| Storage Blob  | `blob`      | `privatelink.blob.core.windows.net`  |
| Storage Table | `table`     | `privatelink.table.core.windows.net` |
| Key Vault     | `vault`     | `privatelink.vaultcore.azure.net`    |
| SQL Server    | `sqlServer` | `privatelink.database.windows.net`   |
| Cosmos DB     | `Sql`       | `privatelink.documents.azure.com`    |
| App Service   | `sites`     | `privatelink.azurewebsites.net`      |
| Event Hub     | `namespace` | `privatelink.servicebus.windows.net` |
| Container Reg | `registry`  | `privatelink.azurecr.io`             |
