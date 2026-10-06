# OTC_I011_AMZ_Transactions_Enricher (SAP BTP CAP)

CAP service that calls Amazon SP-API **Finances `listTransactions`**, keeps **all** transaction types, then attaches **shipping address** (city / stateOrRegion / countryCode) when a transaction has an `ORDER_ID`.

Address enrichment (default: **`orders`**):

1. **Orders API v2026-01-01 `getOrder`** (`includedData=RECIPIENT`)  
2. **One** Reports API call (`GET_XML_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL`) only for order IDs still missing an address  
3. Optional **`addressSource=report`** — report only (skip getOrder)

![AMZ Transactions Enricher — Architecture](docs/amz-transactions-enricher-architecture.png)

## Code map

| Path | Role |
| --- | --- |
| `srv/amazon-transactions-service.cds` / `.js` | OData contract + thin CAP adapter |
| `srv/lib/enrich/transaction-enricher.js` | Pipeline composition root (pull → optional S/4 → address → combine) |
| `srv/lib/enrich/enrich-transactions.js` | Slim/full projection, ORDER_ID, DEFERRED/RELEASED |
| `srv/lib/address/address-resolver.js` | `orders` (getOrder + report misses) / `report` strategies |
| `srv/lib/amazon/orders-api.js` | getOrder + 800-call pause + 429 counter reset |
| `srv/lib/amazon/orders-report-api.js` | create / poll / download / parse orders report |
| `srv/lib/amazon/finances-api.js` | listTransactions paging |
| `srv/lib/s4/s4-sales-order-match.js` | Delta-tx match keys (Shipment / Refund) |
| `srv/lib/http/xml-accept-middleware.js` | Accept XML → convert (skip `responseDetail=full`) |
| `srv/server.js` | compression, `/health`, XML middleware |

## Endpoint

```
GET /odata/v4/amazon-transactions/listTransactionsWithShippingAddress(
  postedAfter='2026-07-29T16:00:00-07:00',
  postedBefore='2026-07-29T16:30:00-07:00',
  marketplaceId='ATVPDKIKX0DER',
  transactionTypes='Shipment,Refund',
  accountType='Standard Orders',
  timezone='America/Los_Angeles',
  addressSource='orders',
  responseDetail='slim'
)
```

**`responseDetail`** (default **`slim`**): header fields + **`contexts`** + **`items`** in Finances shape (`description`, `totalAmount`, `relatedIdentifiers`, **`breakdowns`**, **`contexts`**) + `shippingAddress`. Transaction-level `breakdowns` are omitted. Use `responseDetail='full'` for the entire Finances graph. Responses are **gzip**-compressed when the client sends `Accept-Encoding: gzip`.

**`transactionTypes`** (default **All**): optional Finances types to keep after paging. Pass a quoted string — one type or comma-separated (`'Shipment,Refund'`). Named `transactionTypes` (plural) because CAP OData JSON-parses a parameter named `transactionType`. Omit, empty, or `'All'` keeps every type.

**`accountType`** (default **All**): optional `sellingPartnerMetadata.accountType` filter (for example `'Standard Orders'`). Spaces are allowed. Omit or `'All'` keeps every account type.

**Response format**

- Default / `Accept: application/json` → JSON  
- `Accept: application/xml` (or `?$format=xml`) → XML with root **`ListTransactionsResult`** (works with default **`slim`**)  
- XML conversion is **skipped** only for enrich calls with `responseDetail='full'` (too large), or when `XML_ACCEPT_ENRICH=false`

**Amazon SP-API Finances `listFinancialEventGroups`**

Pass-through of Amazon SP-API Finances v0 `listFinancialEventGroups` preserving standard Amazon SP-API request parameters and response payload structure:

```
GET /odata/v4/amazon-transactions/listFinancialEventGroups(
  MaxResultsPerPage=10,
  FinancialEventGroupStartedAfter='2026-08-01T00:00:00Z',
  FinancialEventGroupStartedBefore='2026-08-15T00:00:00Z'
)
```

- **Parameters**: `MaxResultsPerPage` (1..100, default 10), `FinancialEventGroupStartedBefore` (ISO 8601), `FinancialEventGroupStartedAfter` (ISO 8601), `NextToken`.
- **Response**: `ListFinancialEventGroupsResponse` (`{ payload: { NextToken, FinancialEventGroupList }, errors }`).
- **Accept**: `application/xml` → XML root **`ListFinancialEventGroupsResponse`**; default JSON.
- **Reference**: [Amazon SP-API Finances listFinancialEventGroups](https://developer-docs.amazon/sp-api/reference/listfinancialeventgroups)

**Amazon SP-API Finances `listTransactions` / `listTransaction`**

Pass-through of standard Amazon SP-API Finances v2024-06-19 `listTransactions` without address enrichment or S/4 matching, returning the standard Amazon SP-API payload:

```
GET /odata/v4/amazon-transactions/listTransactions(
  postedAfter='2026-08-01T00:00:00Z',
  postedBefore='2026-08-15T00:00:00Z',
  marketplaceId='ATVPDKIKX0DER',
  transactionStatus='RELEASED'
)
```

- **Operations**: `listTransactions` and `listTransaction` (singular alias).
- **Parameters**: `postedAfter` (ISO 8601), `postedBefore` (ISO 8601), `marketplaceId`, `transactionStatus` (`DEFERRED`, `RELEASED`, `DEFERRED_RELEASED`), `relatedIdentifierName`, `relatedIdentifierValue`, `nextToken`.
- **Response**: `ListTransactionsResponse` (`{ payload: { transactions, nextToken }, errors }`).
- **Accept**: `application/xml` → XML root **`ListTransactionsResponse`**; default JSON.
- **Reference**: [Amazon SP-API Finances API v2024-06-19 Reference](https://developer-docs.amazon.com/sp-api/docs/finances-api-v2024-06-19-reference)

**Delta Finances catch-up** (same parameters and response shape). Returns only Shipment / Refund rows that are **not** yet complete in S/4HANA:

```
GET /odata/v4/amazon-transactions/listDeltaTransactionsWithShippingAddress(
  postedAfter='2026-07-27T00:00:00-07:00',
  postedBefore='2026-07-30T00:00:00-07:00',
  marketplaceId='ATVPDKIKX0DER',
  timezone='America/Los_Angeles'
)
```

| Amazon type | Match to S/4 |
| --- | --- |
| **Released Shipment** | 1. Sales Order `PurchaseOrderByCustomer` = `{OrderID}-{ShipmentID}`. No sales order → **keep**. 2. If the sales order exists, SOAP RFC `ZAMAZON_DOCUMENT_POSTING` (`MODE=R`) with `ALLOC_NMBR` = Order ID without dashes and `REF_KEY_3` = `SHIPMENT_ID`. No FI document → **keep**. Document already posted → **drop**. |
| Other Shipment (e.g. Deferred) | Sales Order Customer Reference only (no payment RFC) |
| **Released Refund** | 1. Credit Memo Request `PurchaseOrderByCustomer` = `REFUND_ID`. No credit memo → **keep**. 2. If the credit memo exists, SOAP RFC `ZAMAZON_DOCUMENT_POSTING` (`MODE=R`) with `ALLOC_NMBR` = Order ID without dashes and `REF_KEY_3` = compact PostedDate (`2026-09-02T15:52:32-07:00` → `202609021552320700`). No FI document → **keep**. Document already posted → **drop**. |
| Other Refund (e.g. Deferred) | Credit Memo Request: `PurchaseOrderByCustomer` = `REFUND_ID` |

Requires BTP destination **`S425_ODATA`** (or `S4_DESTINATION`). S/4 OData is called with the **SAP Cloud SDK HTTP client** (Connectivity-aware) using OData V2 **`$batch`**. OnPremise destinations need Cloud Connector + the app’s Connectivity binding.

| OData entity | Path (default) | Used for |
| --- | --- | --- |
| `A_SalesOrder` | `/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder` | Shipment match |
| `A_CreditMemoRequest` | `/sap/opu/odata/sap/API_CREDIT_MEMO_REQUEST_SRV/A_CreditMemoRequest` | Refund match |

**S/4HANA as-is (Accelerator Hub style)** — CAP service at `/odata/v4/s4hana` (scope **`S4Hana.Read`**). Exposes the same entity sets as [Sales Order (A2X)](https://api.sap.com/api/API_SALES_ORDER_SRV) and [Credit Memo Request (A2X)](https://api.sap.com/api/API_CREDIT_MEMO_REQUEST_SRV) on destination `S425_ODATA`. Use standard OData `$filter` / `$select` / `$top` — no Amazon enrichment; credentials stay server-side.

```
GET /odata/v4/s4hana/A_SalesOrder
  ?$filter=PurchaseOrderByCustomer eq '111-2222222-3333333-X1Y2Z3'
  &$select=SalesOrder,PurchaseOrderByCustomer
  &$top=10

GET /odata/v4/s4hana/A_SalesOrder('60001234')
  ?$select=SalesOrder,PurchaseOrderByCustomer,SoldToParty

GET /odata/v4/s4hana/A_CreditMemoRequest
  ?$filter=PurchaseOrderByCustomer eq 'amzn1.refund.abc123'
  &$select=CreditMemoRequest,PurchaseOrderByCustomer

POST /odata/v4/s4hana/checkDocumentPosting
{ "lookups": [ { "allocNmbr": "11122222223333333", "refKey3": "X1Y2Z3" } ] }
```

| Resource | Backend (Accelerator Hub) |
| --- | --- |
| `A_SalesOrder` | `/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder` |
| `A_CreditMemoRequest` | `/sap/opu/odata/sap/API_CREDIT_MEMO_REQUEST_SRV/A_CreditMemoRequest` |
| `checkDocumentPosting` | SOAP RFC `ZAMAZON_DOCUMENT_POSTING` MODE=R |
| `getAmazonSalesOrderKpis` | Aggregated Amazon SO KPIs for UI5 dashboard |
| `getAmazonCreditMemoKpis` | Aggregated Amazon Credit Memo KPIs for UI5 dashboard |
| `getAmazonPaymentDocumentDgKpis` | Aggregated Amazon Payment Document (DG) KPIs |

### UI5 analytics dashboard

SAPUI5 story at **`/dashboard/webapp/index.html`** (Horizon theme, analytics expert KPI cards):

**Sales Orders**
1. **Total Sales Orders** — count + `TotalNetAmount`
2. **Delivery Blocked (62)** — `DeliveryBlockReason eq '62'`
3. **Open Sales Orders** — `OverallSDProcessStatus eq 'A'`

**Credit Memo Requests**
1. **Total Credit Memos** — count + `TotalNetAmount`
2. **Billing Blocked (02)** — `HeaderBillingBlockReason eq '02'`
3. **Open Credit Memos** — `OverallSDProcessStatus eq 'A'`

**Payment Documents (DG)** — `API_GLACCOUNTLINEITEM/GLAccountLineItem`
1. **Total** — count + `AmountInCompanyCodeCurrency`
2. **Cleared** — has clearing date / document / fiscal year
3. **Open** — `ClearingDate` / `ClearingAccountingDocument` empty and `ClearingDocFiscalYear` empty or `0`

Shared calendar date (default **today**) filters `SalesOrderDate` / `CreditMemoRequestDate` / `PostingDate`.

Amazon SO filter:

```
CreatedByUser eq 'INF_AMZN_QS4'
and CustomerPurchaseOrderType eq 'AMZ'
and SalesOrderType eq 'SO'
and SoldToParty eq '1222689'
and SalesOrderDate = calendarDate
```

Amazon Credit Memo filter:

```
CreditMemoRequestDate = calendarDate
and CreditMemoRequestType eq 'ZCR'
and SoldToParty eq '1222689'
and CreatedByUser eq 'INF_AMZN_QS4'
and CustomerPurchaseOrderType eq 'AMZ'
```

Amazon Payment Document DG filter:

```
(PostingKey eq '11' or PostingKey eq '01')
and Ledger eq '0L'
and AccountingDocumentType eq 'DG'
and AccountingDocCreatedByUser eq 'INF_AMZN_QS4'
and PostingDate = calendarDate
```

Local run:

```bash
npm run watch
# open http://localhost:4004/dashboard/webapp/index.html
# auth: alice / alice
```

KPI APIs:

```
GET /odata/v4/s4hana/getAmazonSalesOrderKpis(soldToParty='1222689',createdByUser='INF_AMZN_QS4',calendarDate='2026-09-16')
GET /odata/v4/s4hana/getAmazonCreditMemoKpis(soldToParty='1222689',createdByUser='INF_AMZN_QS4',calendarDate='2026-09-01')
GET /odata/v4/s4hana/getAmazonPaymentDocumentDgKpis(createdByUser='INF_AMZN_QS4',calendarDate='2026-09-16')
```

External CDS models live under `srv/external/` (replace with full EDMX via `cds import` from the Hub when you need more fields). Local auth: `alice` / `alice` includes `S4Hana.Read`. BTP: **OTC_I011_AMZ_Transactions_Enricher_DashboardUsers** (UI) or **OTC_I011_AMZ_Transactions_Enricher_S4HanaReaders** / **OTC_I011_AMZ_Transactions_Enricher_ServiceUsers** (service).

S/4 OData V2 `/Date(ms)/` values are normalized on read:
- **Edm.Date** (`SalesOrderDate`, `CustomerPurchaseOrderDate`, …) → `YYYY-MM-DD`
- **Timestamp** (`LastChangeDateTime`) → ISO DateTime in **`America/Los_Angeles`** (override with `timezone=`)

List/count reads default to **today only** (`America/Los_Angeles`):  
`SalesOrderDate` (sales order) or `CreditMemoRequestDate` (credit memo).  
Pass `currentDateOnly=false` to disable.

Query parameters match SP-API `listTransactions`, plus optional `timezone` (IANA id).  
When `timezone` is omitted, timestamps stay in **UTC** (`...Z`).

**Response shape** — all Finances rows split by Amazon `transactionStatus`:

```json
{
  "deferred": {
    "transactions": [],
    "summary": {
      "PostedAfter": "2026-07-29T16:00:00-07:00",
      "PostedBefore": "2026-07-29T16:30:00-07:00",
      "transactionStatus": "DEFERRED",
      "ShipmentCount": 2,
      "RefundCount": 1,
      "ServiceFeeCount": 2,
      "unavailableAddresses": 0,
      "Error": 0,
      "total": 5
    }
  },
  "released": {
    "transactions": [],
    "summary": {
      "PostedAfter": "2026-07-29T16:00:00-07:00",
      "PostedBefore": "2026-07-29T16:30:00-07:00",
      "transactionStatus": "RELEASED",
      "ShipmentCount": 0,
      "RefundCount": 0,
      "unavailableAddresses": 0,
      "Error": 0,
      "total": 0
    }
  },
  "timezone": "America/Los_Angeles",
  "processStart": "...",
  "processEnd": "...",
  "processTime": "12345ms"
}
```

| Group | `transactionStatus` |
| --- | --- |
| `deferred` | `DEFERRED` |
| `released` | `RELEASED` |

`DEFERRED_RELEASED` is ignored (not returned). Request `transactionStatus` accepts only `DEFERRED` or `RELEASED`.

`ShipmentCount` and `RefundCount` are always present (0 when none). Any other Finances `transactionType` in the bucket adds `{Type}Count` (for example `ServiceFeeCount`, `AdjustmentCount`).

Per-transaction `shippingAddress.shippingAddressStatus`:

| Status | Meaning |
| --- | --- |
| `RESOLVED` | City / stateOrRegion / countryCode filled |
| `NOT_APPLICABLE` | Transaction has no `ORDER_ID` |
| `UNAVAILABLE` | No address yet — includes getOrder with empty recipient, **HTTP 404 (order not found)**, and report misses |
| `ERROR` | getOrder failed after retries (e.g. **429**, 403, network) — not used for 404 |

`UNAVAILABLE` and `ERROR` both participate in the default **one XML report** fallback when `addressSource=orders`.

## How address enrichment works

**Default (`orders`) — optimized:**

```text
listTransactions → keep all types → collect ORDER_IDs
        ↓
getOrder (v2026-01-01, includedData=RECIPIENT) per order
  (404 → UNAVAILABLE; empty recipient → UNAVAILABLE; 429/other → ERROR)
        ↓
collect misses (UNAVAILABLE / ERROR)
        ↓
if misses: ONE createReport → poll → download → parse XML
        ↓
fill only misses from report (skip report entirely when none)
```

**Optional (`report`):**

```text
listTransactions → keep all types → collect ORDER_IDs
        ↓
ONE createReport (XML by last update) → parse
        ↓
Map orderId → { city, stateOrRegion, countryCode }
(misses stay UNAVAILABLE — no getOrder)
```

| `addressSource` | Behaviour |
| --- | --- |
| `orders` (default) | `getOrder` first; **one** report for remaining misses |
| `report` | Report only; misses stay `UNAVAILABLE` |

Report type default: **`GET_XML_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL`** (City / State / Country under `FulfillmentData/Address`). Flat-file remains available via `SP_API_ORDERS_REPORT_TYPE=GET_FLAT_FILE_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL`.

Report windows are padded because Finances uses **posted** time while the orders report uses **last-updated** time. Defaults: lookback **120** minutes, lookahead **15** minutes. Fallback needs `postedAfter` + `marketplaceId`; if the report fails in `orders` mode, getOrder results are kept (`UNAVAILABLE` / `ERROR`).

**Ops logs** (step + completion — no order ID lists):

Each request logs timed stages, then a final summary:

| Log | Meaning |
| --- | --- |
| `Pull Transactions completed` | Finances pull, all types kept (`duration` / `elapsedMs`) |
| `Match S/4 completed` | Only for `listDelta…` (S/4 lookup + delta filter) |
| `Resolve Address completed` | getOrder / report address resolution |
| `Combine Address completed` | Join addresses onto txs + DEFERRED/RELEASED split |
| `list… completed` | End-to-end totals (`processStart` / `processEnd` / `processTime`) |

| Field | Meaning |
| --- | --- |
| `ordersCalls` / `ordersSuccesses` / `ordersErrors` | getOrder volume (`ordersErrors` excludes HTTP 404 → `UNAVAILABLE`) |
| `orders429Count` / `ordersSuccessesBeforeFirst429` | Throttle signal (quota tuning) |
| `SP-API HTTP 429 received — will retry` | Every real 429 before wait/retry. |
| `Orders API proactive cool-down pause` | Proactive pause after every **800** getOrder calls since last pause/429 (`reason: ORDERS_MAX_CALLS_BEFORE_WAIT`, then `waitMs` and continue). Any 429 (whether recovered during retries or exhausted) resets that counter, preventing redundant double-waits. |
| `Orders getOrder HTTP 429 after retries` | First order whose getOrder still 429 after all retries |
| `reportFallback` / `reportFallbackCandidates` / `reportHits` | Whether the one XML report ran and how many misses it filled |
| `reportMs` / `ordersMs` | Timing for lookback / CPI timeout planning |

## BTP Destination (credentials)

Create HTTP destination **`Amazon_SP_API`** (or set `SP_API_DESTINATION`):

| Property | Value |
| --- | --- |
| URL | `https://sellingpartnerapi-na.amazon.com` (or EU / FE host) |
| ProxyType | Internet |
| Authentication | BasicAuthentication |
| User | LWA client id |
| Password | LWA client secret |

**Additional properties**

| Key | Value |
| --- | --- |
| `REFRESH_TOKEN` | Seller refresh token |
| `REGION` | `NA` \| `EU` \| `FE` |

Optional `TIMEZONE` (destination / env) applies only when the request omits `timezone`. A per-call `timezone` query parameter overrides it.

Also create HTTP destination **`S425_ODATA`** to the S/4HANA host. Authentication: **Basic** (or OAuth2ClientCredentials if configured on the destination — Cloud SDK injects tokens). For **OnPremise** / Cloud Connector destinations set `ProxyType: OnPremise` (app binds **Connectivity**). For local TLS hostname mismatches only, `TrustAll=true` is allowed in development — **never** enable TrustAll on BTP production destinations; use a hostname covered by the server certificate. Optional `sap-client=100` as needed.

## Configuration (env / MTA / Destination)

Also set on the CAP app via `mta.yaml` `properties:` or local `.env`.

### API paths (host comes from Destination URL)

| Key | Default |
| --- | --- |
| `SP_API_ORDERS_PATH` | `/orders/2026-01-01/orders` |
| `SP_API_ORDERS_MAX_CALLS_BEFORE_WAIT` | `800` (pause after this many getOrder calls, then continue) |
| `SP_API_ORDERS_RETRY_WAIT_MS` | `60000` (Orders retry / max-call pause wait) |
| `SP_API_FINANCES_TRANSACTIONS_PATH` | `/finances/2024-06-19/transactions` |
| `SP_API_CREATE_REPORT_PATH` | `/reports/2021-06-30/reports` |
| `SP_API_REPORT_DOCUMENT_PATH` | `/reports/2021-06-30/documents` |
| `S4_DESTINATION` | `S425_ODATA` |
| `S4_SALES_ORDER_PATH` | `/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder` |
| `S4_CREDIT_MEMO_PATH` | `/sap/opu/odata/sap/API_CREDIT_MEMO_REQUEST_SRV/A_CreditMemoRequest` |
| `S4_FILTER_BATCH_SIZE` | `50` (refs per GET part inside `$batch`) |
| `S4_BATCH_MAX_REQUESTS` | `50` (GET parts per `$batch` POST) |
| `S4_TIMEOUT_MS` | `120000` |

### Address report tuning

| Key | Default |
| --- | --- |
| `SP_API_ORDERS_REPORT_TYPE` | `GET_XML_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL` |
| `SP_API_REPORT_POLL_INTERVAL_MS` | `5000` |
| `SP_API_REPORT_POLL_TIMEOUT_MS` | `300000` |
| `SP_API_REPORT_LOOKBACK_MINUTES` | `120` |
| `SP_API_REPORT_LOOKAHEAD_MINUTES` | `15` |
| `SP_API_REPORT_MAX_BYTES` | `67108864` (compressed download cap) |
| `SP_API_REPORT_MAX_DECOMPRESSED_BYTES` | `67108864` (gunzip / uncompressed cap) |

### SP-API HTTP client (Finances / Orders / Reports)

| Key | Default |
| --- | --- |
| `SP_API_MAX_RETRIES` | `3` (retry only after failure: 429 / 5xx / network; Finances/Reports honor `Retry-After`; Orders getOrder always waits **1 minute** between retries) |
| `SP_API_TIMEOUT_MS` | `30000` |
| `SP_API_USER_AGENT` | `OTC_I011_AMZ_Transactions_Enricher/1.0 (...)` |
| `SP_API_MAX_TRANSACTION_PAGES` | `500` |

All Amazon SP-API calls share this client. Success never retries; on throttling/errors the client waits and retries up to `SP_API_MAX_RETRIES`. Orders `getOrder` always uses a fixed **60s** retry wait (ignores `Retry-After` / exponential backoff).

Keep **`instances: 1`** in `mta.yaml`. Concurrent enrichments share the same Amazon quota.

## Local run

1. Copy `.env.example` → `.env`.  
2. Set the `destinations` JSON in `.env` (same shape as BTP destinations; Cloud SDK local lookup).
   Include both `Amazon_SP_API` and `S425_ODATA`.
3. `npm install`  
4. `npm run watch` → http://localhost:4004  
5. Auth: mocked user `alice` / `alice` (role `AmazonTransactions.Read`).

Example local `destinations` value (single line):

```json
[{"name":"Amazon_SP_API","url":"https://sellingpartnerapi-na.amazon.com","authentication":"BasicAuthentication","username":"amzn1.application-oa2-client.xxxxxxxx","password":"xxxxxxxx","REFRESH_TOKEN":"Atzr|xxxxxxxx","REGION":"NA"},{"name":"S425_ODATA","url":"https://your-s4-host.example.com:44300","authentication":"BasicAuthentication","username":"S4_API_USER","password":"S4_API_PASSWORD","TrustAll":"true","sap-client":"100"}]
```

For refund matching, Cloud SDK `$batch`-reads Credit Memo Requests at `S4_CREDIT_MEMO_PATH` (`A_CreditMemoRequest`), filtering by `PurchaseOrderByCustomer` (`REFUND_ID`).

Released shipment and refund payment lookup calls SOAP RFC `ZAMAZON_DOCUMENT_POSTING` at `/sap/bc/soap/rfc?sap-client={client}` on the same `S425_ODATA` destination (`MODE=R`). `IT_RETURN` `TYPE=S` / `MESSAGE=Document Already posted` (with `MESSAGE_V2` document number) means drop. `TYPE=E` / `MESSAGE=NO Document Available` means keep.

```bash
npm test
```

## BTP deploy

```bash
mbt build
cf deploy mta_archives/OTC_I011_AMZ_Transactions_Enricher_1.0.0.mtar
```

Ensure destinations **`Amazon_SP_API`** and **`S425_ODATA`** exist in the subaccount. Assign role collections:

**Service (CAP APIs / integration users)**
- **OTC_I011_AMZ_Transactions_Enricher_Readers** → `listTransactionsWithShippingAddress`
- **OTC_I011_AMZ_Transactions_Enricher_S4Reconcilers** → `listDeltaTransactionsWithShippingAddress`
- **OTC_I011_AMZ_Transactions_Enricher_S4HanaReaders** → `/odata/v4/s4hana` pass-through and KPI functions
- **OTC_I011_AMZ_Transactions_Enricher_ServiceUsers** → all three service roles above

**UI (Amazon Interface Dashboard App Router)**
- **OTC_I011_AMZ_Transactions_Enricher_DashboardUsers** → open the dashboard app and call SO/CM/DG KPIs (`S4Hana.Read`)

Deploy binds **Destination**, **Connectivity** (for OnPremise S/4), **XSUAA**, and **Application Logging**. Health check: `GET /health` → `{ "status": "UP" }`.

For long windows, align CPI HTTP Receiver timeout with realistic `processTime`:

- `getOrder` per unique order (Amazon default ~0.5 rps / burst ~30; retries on 429/5xx)  
- plus **at most one** report poll (up to `SP_API_REPORT_POLL_TIMEOUT_MS`, default 5 min) when addresses are still missing  

Prefer windows under a few hours; stagger US/CA jobs so they do not overlap. Keep **`instances: 1`**.

## Amazon prerequisites

- Finances API access for `listTransactions`  
- **Orders API v2026-01-01** + **Direct-to-Consumer Shipping (Restricted)** role for recipient / shipping fields  
- **Reports API** for `GET_XML_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL` (default address fallback / `addressSource=report`)  
- App authorized with a seller refresh token  

RDT is **not** required for the `_GENERAL` report type or Orders v2026-01-01 (role-based PII).

## Security notes

- Secrets only via BTP Destination (or local `destinations` JSON for hybrid)  
- XSUAA scopes: `AmazonTransactions.Read` and `AmazonTransactions.S4Reconcile.Read`  
- Only city / stateOrRegion / countryCode are returned; street, name, phone, and postal code are dropped  
- Shipping addresses and Amazon order ID lists are not written to application logs  
- **Do not** set `TrustAll` / `S4_TRUST_ALL` on production destinations (blocked when `NODE_ENV=production` or on CF)
