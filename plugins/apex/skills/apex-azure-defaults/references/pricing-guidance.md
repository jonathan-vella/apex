<!-- ref:pricing-guidance-v2 -->

# Azure MCP Pricing Guidance

Use the Azure MCP `pricing` tool's `pricing_get` command for planned-resource prices. It returns raw
Azure Retail Prices API records; the caller selects meters and calculates totals.

Azure MCP remains primary. Only `cost-estimate-subagent` may use the constrained direct-API fallback below,
for unresolved public retail meters after documented MCP failure. Parent agents never price resources directly.

## Deterministic pricing contract

The worker resolves billing applicability; the helper captures raw evidence, verifies selected meters and calculates.
New monthly outputs use `cost-estimate-v2`. An evidence-free `COMPLETE` payload, future/stale source, changed raw
response, mismatched native rate/unit/tier, or missing usage cannot become a verified current estimate.
Every calculated component retains its exact evidence identity and calculation basis.
The caller supplies the original persisted request path separately from the result.
Preflight freezes that request's bytes and normalized scope in the evidence directory; publication and current
validation require the independent request path and exact immutable binding. Recomputing a draft's own hashes
cannot authorize different quantities, usage, candidates or scope.
Preserve deployment scope, subscription attribution, explicit quantities and usage aggregation through normalization.
Equivalent queries share evidence; they do not merge independent billed quantities.

Use the durable query ledger and sanctioned capture helper for actual MCP response/offload files.
Capture the original bytes immediately rather than manually reconstructing JSON, flattening catalog rows into prose,
or parsing human-readable console trailers. Empty and error responses are evidence too.
Reserve requests before dispatch, retain actual issued/completed/failed accounting, and preserve unknown reservations
after interruption. A new task, chat or output filename does not reset allowance or turn a missing result into zero calls.
Direct fallback records every attempted page, including HTTP/network/parse failures, without publishing partial evidence
as `EVIDENCE_READY`. The existing eligibility, retry and request-ceiling rules remain in force.

Exact-byte capture here means native retail API evidence, not complete product-documentation pages.
Use the parent's [documentation references](cost-estimate-parent-contract.md#product-documentation-and-publication)
for billing semantics: actual source URL/date, a short original conclusion, applicability and limitations.
Do not require full-page archives or copy web-fetch offloads into the repository.
This distinction does not permit trimming, paraphrasing or replacing native retail API response bytes.
The repository's Git attributes preserve `agent-output/**` bytes without text normalization.
Verify staged capture hashes match the collected bytes before publication; do not fix raw evidence with a formatter.

### Rate quotes are not monthly estimates

Set request `purpose: "rate-quote"` only when the owner requested native per-unit rates rather than a monthly total.
Retain the same resource-list, candidate or manifest input mode and exact meter applicability.
Unknown monthly usage is permitted for a quote, not silently supplied. Preserve all relevant tier boundaries and
conditions; do not select a charged monthly tier or apply a shared free entitlement without evidence.
Emit `retail-rate-quote-v1` without monthly/yearly totals or manifest writeback.
Label every unit conversion explicitly: TB and Tb are different; do not reinterpret the owner's ambiguous spelling.
A verified quote may be shown as indicative evidence but never satisfies full-workload pricing or Architecture approval.

Default `purpose: "monthly-estimate"` requires explicit service-specific variable dimensions before network calls.
Current verified raw evidence can support deterministic zero-query replay under the same request/evidence hashes.
Missing or altered inputs produce one precise blocker, not repeated full-estimate recovery.
Historical outputs remain inspectable through explicit legacy audit; do not restamp them or treat audit as readiness.

### Capture and publication commands

Use the existing helper from the workspace root with the actual pricing request and canonical query files.
The output argument identifies this estimate's owned result/evidence scope, not an arbitrary copy destination.
Reserve a unique call identity, mark the actual dispatch, then capture its native response immediately:

```bash
node "$PLUGIN_ROOT/server/scripts/cost-estimate.mjs" reserve-query \
  --request <request.json> --query <query.json> --output <estimate.json> --call-id <query-id>
node "$PLUGIN_ROOT/server/scripts/cost-estimate.mjs" issue-query \
  --request <request.json> --query <query.json> --output <estimate.json> --call-id <query-id>
```

Invoke `pricing_get` through its actual tool between issue and capture, retaining the native call identity.
Capture the actual offloaded response file without rewriting its bytes:

```bash
node "$PLUGIN_ROOT/server/scripts/cost-estimate.mjs" capture-response \
  --request <request.json> --query <query.json> --output <estimate.json> --call-id <query-id> \
  --response <actual-native-response-file> --native-call-id <actual-native-call-id>
```

An unissued reservation is not a successful query. An issued call with no captured result remains unresolved;
keep its accounting on resume rather than inventing an empty response or issuing it again without eligible recovery.
Never copy sample responses, authorize arbitrary terminal file copies, or bypass failed capture validation.
Only the pricing worker runs these helpers for owner-authorized pricing.

Monthly publication uses `publish`, then `validate`; rate quotes use their separate validator:

```bash
node "$PLUGIN_ROOT/server/scripts/cost-estimate.mjs" publish \
  --draft <owned-draft.tmp> --output <owned-output.json> --request <original-request.json>
node "$PLUGIN_ROOT/server/scripts/cost-estimate.mjs" validate --input <monthly-estimate.json> --request <original-request.json>
node "$PLUGIN_ROOT/server/scripts/cost-estimate.mjs" validate-quote --input <rate-quote.json> --request <original-request.json>
```

Only a current monthly estimate may use the existing optional manifest writeback.
Keep actual requests, native responses and durable evidence available for offline validation and replay.
The `scenarios` command also requires `--original-request <original-request.json>` alongside its scenario file.
Assessment cost/register retail provenance carries a separately retained original request path and hash;
their controlled evidence readers validate and revision-watch the request, capture, raw bytes and shared ledger.

## Connection

The official `azure` plugin (`azure@awesome-copilot`) registers the `azure` MCP server (`@azure/mcp`).
`cost-estimate-subagent` declares `azure/*` in frontmatter so the Copilot harness materializes the deferred pricing tool's
callable schema across all model families after native discovery (`tool_search_tool`), while the worker's contract
restricts usage strictly to the `pricing` / `pricing_get` capability (passing `command: "pricing_get"`, `learn: false` when router-wrapped).
Retail catalog data is public. The worker uses no other `azure` MCP tools, no Azure Resource Manager
MCP tools, cost-query, forecast or benefit tools, and no deployment or resource mutation tools.

## Query contract

Invoke the discovered `azure` pricing tool (`pricing_get`, or `pricing` with `command: "pricing_get"` and `learn: false` when router-wrapped),
passing the inputs below under `parameters`; never spend a turn calling `learn: true`. `pricing_get` takes `sku`,
`service`, `region`, `service-family`, `price-type`,
`currency`, `include-savings-plan` and a raw OData `filter` (always use kebab-case `"price-type"`,
`"service-family"`, and `"include-savings-plan"` — never snake_case `price_type` or `price`); at least one of the filter inputs is required.
Catalog field names map to it as follows:

| Retail catalog field | `pricing_get` input | Purpose |
| --- | --- | --- |
| `serviceName` | `service`, or `serviceName eq '...'` in `filter` | Azure Retail Prices service name |
| `armSkuName` | `sku`, or in `filter` | Optional catalog filter, not automatically the deployed SKU/tier |
| `armRegionName` | `region`, or in `filter` | Retail catalog region |
| `meterName`, `productName` | `filter` only | Meter and product disambiguation |
| `priceType` | `price-type` | Usually `Consumption` |
| `currencyCode` | `currency` | Defaults to `USD` |

Observed behaviour on the pinned `@azure/mcp` 3.0.0 release: the result is `{ status, message, results: { prices: [...] } }`,
an empty match is `status: 200` with `prices: []`, and only 16 fields are projected (`armSkuName`, `skuName`,
`productName`, `serviceName`, `serviceFamily`, `region`, `location`, `retailPrice`, `unitPrice`, `currencyCode`,
`unitOfMeasure`, `priceType`, `effectiveStartDate`, `meterName`, `meterId`, `isPrimaryMeterRegion`) — `tierMinimumUnits`,
`Count`, and `NextPageLink` are stripped by the MCP wrapper. A bare `service` can be rejected with `status: 400`
(for example `SQL Database` requires `sku`); express the same constraints in `filter` instead. An unqualified
service-and-region query can return over a hundred rows, and without paging metadata completeness cannot be proven,
so narrow by `productName` or `meterName` and select the exact rows locally. When a meter returns multiple rate
rows without `tierMinimumUnits`, use the `missing_tier_metadata` fallback below to retrieve the raw Retail Prices API
tier bands.

```json
{
  "filter": "serviceName eq 'Azure App Service' and armRegionName eq 'swedencentral' and meterName eq 'P1 v3 App'",
  "price-type": "Consumption",
  "currency": "USD"
}
```

The example returns Windows and Linux rows; select by `productName`. Group identical parameter sets and call
`pricing_get` once per group. Reuse returned rows across quantities and candidate comparisons.

Do not pass a deployment tier as `armSkuName` unless the catalog is known to populate that field.
For tier/operation services such as Container Registry and Key Vault, start with a `filter` on service,
requested region and price type only, because a bare `service` can be rejected. Inspect returned `skuName`, `productName`, `meterName`, `armSkuName` and units;
select the exact relevant billing dimensions locally. Reuse the same service response across candidate tiers.
If a narrow query is empty, the one broader discovery query must remove unverified SKU/meter filters first,
not merely remove region while retaining the suspect SKU. Keep the deployment region unless there is evidence
of global catalog billing. Empty results are not proof that the service or regional SKU is unavailable.

> **On-demand advanced reference:** Load
> [pricing-guidance-advanced.md](pricing-guidance-advanced.md) when you need:
> [evidence reuse & equivalence](pricing-guidance-advanced.md#evidence-reuse),
> [multi-environment/stamp manifest expansion](pricing-guidance-advanced.md#manifest-quantities),
> [Private Endpoint and private DNS recipes](pricing-guidance-advanced.md#private-endpoint-and-private-dns-meters),
> [constrained direct-API fallback](pricing-guidance-advanced.md#constrained-direct-api-fallback), or
> [candidate meter hints](pricing-guidance-advanced.md#candidate-meter-hints).
> Load [billing-applicability-baseline.md](billing-applicability-baseline.md) for verified Microsoft Learn
> billing-applicability facts on high-frequency APEX services.

## Service names

Use the service names returned by the Retail Prices API. Common APEX services:

| Azure service | `serviceName` |
| --- | --- |
| API Management | `API Management` |
| App Service | `Azure App Service` |
| Application Gateway | `Application Gateway` |
| Azure Bastion | `Azure Bastion` |
| Azure DNS | `Azure DNS` |
| Azure Firewall | `Azure Firewall` |
| Azure Functions | `Functions` |
| Azure Monitor | `Azure Monitor` |
| Azure OpenAI / Microsoft Foundry Models | `Foundry Models` |
| Container Apps | `Azure Container Apps` |
| Container Instances | `Container Instances` |
| Container Registry | `Container Registry` |
| Cosmos DB | `Azure Cosmos DB` |
| Data Factory | `Azure Data Factory v2` |
| Front Door | `Azure Front Door Service` |
| Key Vault | `Key Vault` |
| Log Analytics | `Log Analytics` |
| MySQL Flexible Server | `Azure Database for MySQL` |
| PostgreSQL Flexible Server | `Azure Database for PostgreSQL` |
| Private Endpoint (Private Link) | `Virtual Network` |
| Service Bus | `Service Bus` |
| SQL Database | `SQL Database` |
| Static Web Apps | `Azure Static Web Apps` |
| Storage | `Storage` |
| Virtual Machines | `Virtual Machines` |
| VPN Gateway | `VPN Gateway` |

Do not guess a service name. If an exact query returns no rows, retry once with a
broader documented filter and inspect returned names. Otherwise fail the line.

## SKU normalization

Retail `armSkuName` is a catalog field and can be empty even when the deployed resource has a SKU.
Do not mechanically copy `sku-manifest.json.size` into that filter for every service. Apply only these
well-known mechanical mappings:

| Input | `armSkuName` |
| --- | --- |
| `D2s_v5` | `Standard_D2s_v5` |
| `D4s_v5` | `Standard_D4s_v5` |
| `P1v3` | `P1v3` |
| `P2v3` | `P2v3` |
| `Standard ZRS` | `Standard_ZRS` |
| `Standard LRS` | `Standard_LRS` |
| `Standard GRS` | `Standard_GRS` |

Preserve the `sku-manifest.json` `size` as the deployment requirement. A nonempty returned `armSkuName`
must match the intended catalog mapping; when empty, require service-specific exact product/SKU/meter evidence.
Do not implement fuzzy matching or propose aliases from unrelated rows.

## Region handling

Use Azure region slugs such as `swedencentral` and `westeurope`. Some global
services publish an empty or `Global` ARM region. For Azure DNS, Front Door,
Traffic Manager, Microsoft Entra ID, and Microsoft Defender for Cloud, query
without `armRegionName` first and select the global meter. Record this in the
line notes.

Never substitute another deployment region silently. A requested regional
comparison requires separate identical queries with only `armRegionName`
changed.

Generic Private Link endpoints use the `Global` billing region. Private DNS zones and queries have
empty-region catalog records, with billing-zone representations also possible. These are billing mappings,
not permission to change the deployment region. Use the exact recipes in
[pricing-guidance-advanced.md](pricing-guidance-advanced.md#private-endpoint-and-private-dns-meters) before declaring meters missing.

## Meter selection

A returned row is usable only when its service, region, product, meter, price type, currency,
operating-system variant and applicable SKU fields match the requested resource and billing dimension.
An empty `armSkuName` alone does not disqualify a row; never treat it as a wildcard for unrelated meters.

For Container Registry, match `skuName` to the tier and the corresponding `<Tier> Registry Unit` meter.
Do not substitute task duration, Connected Registry or replication meters for the base registry charge.
Include storage overage, replication and task meters only when the workload needs them, with explicit usage.
Key Vault is operation/key-type billing: select the requested secret/key/certificate operation and unit,
not a guessed `Standard`/`Premium` ARM SKU. A Premium vault does not imply HSM-key usage.

- Default to `Consumption`; exclude `DevTestConsumption` and Spot unless asked.
- Use `meterName` when one product contains unrelated billing dimensions.
- Sum component meters when a service bills separately for compute, storage,
  requests, transactions, or transfer.
- Record `productName`, `meterName`, `unitOfMeasure`, `priceType`, currency, and
  `tierMinimumUnits` in line-item notes.
- Fail on multiple plausible rows unless explicit usage or `meter_name`
  identifies the intended meter.

## Monthly calculations

Use the returned `retailPrice` and `unitOfMeasure`:

| Unit | Calculation |
| --- | --- |
| `1 Hour` | `price * 730 * quantity` |
| `1/Day` | `price * billable_days * quantity`; record the calendar period or explicit averaging assumption |
| `1/Month` | `price * quantity` |
| `1 GB/Month` | `price * gb_stored * quantity` |
| `1 GB` | `price * gb_transferred * quantity` |
| `10K` operations | `price * operations / 10000 * quantity` |
| `1M` operations | `price * operations / 1000000 * quantity` |

Require explicit usage for variable meters. Requirements or deployed telemetry
may provide it; otherwise mark the line unresolved. Do not convert absent usage
to zero.

For tiered rows, sort by `tierMinimumUnits` and apply each rate only within its
band. If the returned rows do not define the bands sufficiently, fail closed.

### Multi-band meters missing `tierMinimumUnits`

Because `@azure/mcp` 3.0.0 strips `tierMinimumUnits` from `pricing_get` responses, tiered consumption meters
(such as Blob `Hot LRS Data Stored`, `Analytics Logs Data Ingestion`, `Standard Data Processed`, and `Data Transfer Out`)
appear in `pricing_get` as multiple rows sharing `serviceName`, `productName`, `skuName`, `meterName`, `unitOfMeasure`,
region, `priceType`, and `currencyCode` with different `retailPrice` values (including `$0` free bands) and no band
boundaries.

Do not guess band boundaries or invent upper-bound approximations. Whenever `pricing_get` returns `status: 200` with
two or more distinct `retailPrice` rows for the target meter and omits `tierMinimumUnits`, invoke
`tools/scripts/fetch-retail-price-evidence.mjs` with `mcp_failure.kind: "missing_tier_metadata"` for that narrow
meter query. The direct Retail Prices API response preserves `tierMinimumUnits` on every row so exact marginal tier
bands (including `$0` free allowances) are computed deterministically via `tools/scripts/cost-estimate.mjs`.

A zero-cost line is valid only when a matching returned meter has
`retailPrice: 0`, or the Azure service itself has no charge. Usage-dependent
charges around a free control-plane resource remain separate lines.

## Actual costs and forecasts

This worker does not query actual costs, forecasts, benefit utilization or recommendations; those need the
cost-optimization skill with an authorized deployed scope. Savings-plan data comes only from `include-savings-plan`.

## Unsupported legacy capabilities

Azure MCP `pricing_get` does not expose APEX's former custom bulk estimate, region recommendation,
fuzzy SKU discovery, customer discount, PTU sizing, Databricks pricing, GitHub
pricing, Spot history, eviction simulation, or orphan-resource tools. Do not
recreate these capabilities in prompts. Use official service-specific sources in
a separate workflow when such analysis is required.

For constrained direct-API fallback rules (`empty_result`, `transient_exhausted`, `missing_tier_metadata`,
`single_non_hourly_missing_tier_metadata`, `service_family_unsupported`, `budget_tier: "portfolio"` 60-request
ceiling, `--retry-transient`, and `exclude_free_tier_grant` conservative gross-paid tier calculation) and candidate
meter query shapes, see
[pricing-guidance-advanced.md](pricing-guidance-advanced.md#constrained-direct-api-fallback).

## Failure rule

Retry one transient timeout once. After the permitted evidence fallback, a missing row, ambiguous meter, missing usage,
authentication failure, or exhausted call budget leaves the resource unresolved
and forces the cost estimate to `FAILED`. Never substitute model knowledge for a
price.
