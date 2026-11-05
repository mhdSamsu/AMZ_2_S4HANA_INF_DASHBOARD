# OTC_I011_AMZ_Transactions_Enricher (SAP BTP CAP)

SAP Cloud Application Programming Model (CAP) service and SAPUI5 Executive Dashboard that ingests Amazon SP-API **Finances `listTransactions`**, maintains **all** transaction types, reconciles records against **SAP S/4HANA**, and enriches transactions with customer **shipping addresses** (city / stateOrRegion / countryCode) whenever an `ORDER_ID` is present.

Address enrichment (default: **`orders`**):

1. **Orders API v2026-01-01 `getOrder`** (`includedData=RECIPIENT`)  
2. **One** Reports API call (`GET_XML_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL`) only for order IDs still missing an address  
3. Optional **`addressSource=report`** — report only (skip getOrder)

![AMZ Transactions Enricher — Architecture](docs/amz-transactions-enricher-architecture.png)

---

## Code map

| Path | Role |
| --- | --- |
| `srv/amazon-transactions-service.cds` / `.js` | OData service contract & handlers for enrichment, delta catch-up, exceptions, pass-throughs, and connection checks |
| `srv/s4hana-service.cds` / `.js` | S/4HANA Accelerator Hub style facade (`A_SalesOrder`, `A_CreditMemoRequest`, `checkDocumentPosting`, KPI functions) |
| `srv/lib/enrich/transaction-enricher.js` | Pipeline composition root (pull → optional S/4 → address → combine) |
| `srv/lib/enrich/enrich-transactions.js` | Slim/full projection, ORDER_ID extraction, DEFERRED/RELEASED grouping |
| `srv/lib/address/address-resolver.js` | `orders` (getOrder + report misses) / `report` resolution strategies |
| `srv/lib/amazon/orders-api.js` | Orders API v2026-01-01 `getOrder` + 800-call proactive pause + 429 counter reset |
| `srv/lib/amazon/orders-report-api.js` | Create, poll, download, and parse Orders XML reports |
| `srv/lib/amazon/finances-api.js` | Finances `listTransactions` paging and `listFinancialEventGroups` pass-through |
| `srv/lib/amazon/sp-api-client.js` | Shared Amazon SP-API HTTP client with LWA token cache, retry/backoff, and `onRetry` callback |
| `srv/lib/s4/s4-sales-order-match.js` | Delta-tx match keys for Shipments and Refunds against S/4 |
| `srv/lib/s4/s4-exception-rows.js` | Amazon vs S/4 reconciliation classification (mismatch, missing, blocked, matched) |
| `srv/lib/s4/s4-payment-posting-api.js` | SOAP RFC `ZAMAZON_DOCUMENT_POSTING` (`MODE=R`) payment document checker |
| `srv/lib/s4/s4-sales-order-kpis.js` | Sales Order KPI aggregator for executive dashboard |
| `srv/lib/s4/s4-credit-memo-kpis.js` | Credit Memo Request KPI aggregator for executive dashboard |
| `srv/lib/s4/s4-payment-dg-kpis.js` | Payment Document (DG) KPI aggregator for executive dashboard |
| `srv/lib/http/xml-accept-middleware.js` | Content negotiation: converts JSON responses to XML when requested (skips large full graphs) |
| `srv/server.js` | Express bootstrap, gzip compression, `/health` endpoint, static favicon routing, and `/logout.html` redirect |
| `app/dashboard/webapp/` | SAPUI5 Horizon-themed Executive Dashboard & Exceptions Reconciliation workbench |

---

## Endpoints

### 1. Amazon Transactions Enrichment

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

- **`responseDetail`** (default **`slim`**): header fields + **`contexts`** + **`items`** in Finances shape (`description`, `totalAmount`, `relatedIdentifiers`, **`breakdowns`**, **`contexts`**) + `shippingAddress`. Transaction-level `breakdowns` are omitted. Use `responseDetail='full'` for the entire Finances graph. Responses are **gzip**-compressed when the client sends `Accept-Encoding: gzip`.
- **`transactionTypes`** (default **All**): optional Finances types to keep after paging. Pass a quoted string — one type or comma-separated (`'Shipment,Refund'`). Named `transactionTypes` (plural) because CAP OData JSON-parses a parameter named `transactionType`. Omit, empty, or `'All'` keeps every type.
- **`accountType`** (default **All**): optional `sellingPartnerMetadata.accountType` filter (for example `'Standard Orders'`). Spaces are allowed. Omit or `'All'` keeps every account type.
- **`timezone`** (optional): IANA time zone identifier (e.g., `'America/Los_Angeles'`). When omitted, timestamps stay in **UTC** (`...Z`).

#### Response Format

- Default / `Accept: application/json` → JSON  
- `Accept: application/xml` (or `?$format=xml`) → XML with root **`ListTransactionsResult`** (supported with default **`slim`**)  
- XML conversion is **skipped** only for enrich calls with `responseDetail='full'` (too large), or when `XML_ACCEPT_ENRICH=false`

#### Response Shape

All Finances rows split by Amazon `transactionStatus`:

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
  "processStart": "2026-10-01T10:00:00.000Z",
  "processEnd": "2026-10-01T10:00:12.345Z",
  "processTime": "12345ms"
}
```

| Group | `transactionStatus` |
| --- | --- |
| `deferred` | `DEFERRED` (funds currently held) or `DEFERRED_RELEASED` |
| `released` | `RELEASED` (funds available) |

`DEFERRED_RELEASED` rows are included in the `deferred` segment. `ShipmentCount` and `RefundCount` are always present (0 when none). Any other Finances `transactionType` in the bucket adds `{Type}Count` (e.g. `ServiceFeeCount`, `AdjustmentCount`).

Per-transaction `shippingAddress.shippingAddressStatus`:

| Status | Meaning |
| --- | --- |
| `RESOLVED` | City / stateOrRegion / countryCode filled |
| `NOT_APPLICABLE` | Transaction has no `ORDER_ID` |
| `UNAVAILABLE` | No address yet — includes getOrder with empty recipient, **HTTP 404 (order not found)**, and report misses |
| `ERROR` | getOrder failed after retries (e.g. **429**, 403, network) — not used for 404 |

---

### 2. Delta Finances Catch-Up

Returns only Shipment / Refund rows that are **not** yet complete in S/4HANA (same parameters and response shape as enrichment):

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

Requires destination **`S425_ODATA`** (or `S4_DESTINATION`). S/4 OData is called with the **SAP Cloud SDK HTTP client** (Connectivity-aware) using OData V2 **`$batch`**. OnPremise destinations need Cloud Connector + the app’s Connectivity binding.

---

### 3. S/4HANA Exception Reconciliation

Full reconciliation between Amazon Finances transactions and S/4HANA SD/FI documents for a calendar day or posted window.

```
GET /odata/v4/amazon-transactions/getAmazonS4Exceptions(
  calendarDate='2026-09-16',
  marketplaceId='ATVPDKIKX0DER',
  timezone='America/Los_Angeles'
)
```

#### Exception Categories

| Category | Label | Condition |
| --- | --- | --- |
| `AMOUNT_MISMATCH` | Amt Mismatch | Amazon transaction exists and matching S/4 document exists, but amounts differ (exceeds `AMOUNT_TOLERANCE`, default 0.01) |
| `MISSING_ORDER` | Missing Order | Amazon Shipment has no matching S/4 Sales Order (`PurchaseOrderByCustomer`) |
| `MISSING_REFUND` | Missing Refund | Amazon Refund has no matching S/4 Credit Memo Request (`PurchaseOrderByCustomer`) |
| `BLOCKED_ORDER` | Blocked Order | S/4 Sales Order exists but has delivery block (`DeliveryBlockReason eq '62'`) |
| `BLOCKED_REFUND` | Blocked Credit Memo | S/4 Credit Memo exists but has billing block (`HeaderBillingBlockReason eq '02'`) |
| `MATCHED` | Matched | S/4 document exists, amounts match, and no blocks are active |

#### Lightweight Exception KPIs

```
GET /odata/v4/amazon-transactions/getAmazonS4ExceptionKpis(
  calendarDate='2026-09-16',
  marketplaceId='ATVPDKIKX0DER',
  timezone='America/Los_Angeles'
)
```

Returns summary count, total amount, Amazon amount, S/4 amount, and difference slices (`salesOrderAmountMismatch`, `missingSalesOrder`, `creditMemoAmountMismatch`, `missingCreditMemo`, `releasedShipment`, `deferredShipment`, etc.) without loading individual transaction item rows.

---

### 4. Health Check & Diagnostics

Pre-flight verification of outbound connectivity to Amazon SP-API and S/4HANA destinations before executing batch jobs or loading dashboards:

```
GET /odata/v4/amazon-transactions/checkConnections()
```

Response:

```json
{
  "amazon": { "connected": true, "status": "OK", "message": "Amazon SP-API connected", "details": "" },
  "s4hana": { "connected": true, "status": "OK", "message": "S/4HANA connected", "details": "" },
  "allOk": true,
  "timestamp": "2026-10-06T18:00:00.000Z"
}
```

---

### 5. On-Demand Shipping Address Lookup

Fetches recipient shipping address details for a single Amazon Order ID (used directly in the Exceptions Reconciliation UI table):

```
GET /odata/v4/amazon-transactions/getOrderShippingAddress(orderId='111-2222222-3333333')
```

Returns `ShippingAddress` with `shippingAddressStatus` (`RESOLVED`, `UNAVAILABLE`, or `ERROR`) and normalized address lines.

---

### 6. Amazon SP-API Pass-Through Endpoints

#### Finances `listFinancialEventGroups` (v0)

Pass-through of standard SP-API Finances event groups preserving parameters and payload:

```
GET /odata/v4/amazon-transactions/listFinancialEventGroups(
  MaxResultsPerPage=10,
  FinancialEventGroupStartedAfter='2026-08-01T00:00:00Z',
  FinancialEventGroupStartedBefore='2026-08-15T00:00:00Z'
)
```

- **Parameters**: `MaxResultsPerPage` (1..100, default 10), `FinancialEventGroupStartedBefore`, `FinancialEventGroupStartedAfter`, `NextToken`.
- **Response**: `ListFinancialEventGroupsResponse` (`{ payload: { NextToken, FinancialEventGroupList }, errors }`).
- **Accept**: `application/xml` → XML root **`ListFinancialEventGroupsResponse`**; default JSON.

#### Finances `listTransactions` / `listTransaction` (v2024-06-19)

Direct pass-through of Amazon SP-API Finances v2024-06-19 without enrichment:

```
GET /odata/v4/amazon-transactions/listTransactions(
  postedAfter='2026-08-01T00:00:00Z',
  postedBefore='2026-08-15T00:00:00Z',
  marketplaceId='ATVPDKIKX0DER',
  transactionStatus='RELEASED'
)
```

- **Operations**: `listTransactions` and `listTransaction` (singular alias).
- **Parameters**: `postedAfter`, `postedBefore`, `marketplaceId`, `transactionStatus`, `relatedIdentifierName`, `relatedIdentifierValue`, `nextToken`.
- **Response**: `ListTransactionsResponse` (`{ payload: { transactions, nextToken }, errors }`).
- **Accept**: `application/xml` → XML root **`ListTransactionsResponse`**; default JSON.

---

### 7. S/4HANA As-Is Service (`/odata/v4/s4hana`)

CAP service exposing standard S/4HANA entities and SOAP RFCs on destination `S425_ODATA` (scope **`S4Hana.Read`**):

```
GET /odata/v4/s4hana/A_SalesOrder?$filter=PurchaseOrderByCustomer eq '111-2222222-3333333-X1Y2Z3'&$select=SalesOrder,PurchaseOrderByCustomer&$top=10
GET /odata/v4/s4hana/A_CreditMemoRequest?$filter=PurchaseOrderByCustomer eq 'amzn1.refund.abc123'&$select=CreditMemoRequest,PurchaseOrderByCustomer
POST /odata/v4/s4hana/checkDocumentPosting
{ "lookups": [ { "allocNmbr": "11122222223333333", "refKey3": "X1Y2Z3" } ] }
```

Executive S/4 KPI endpoints:

```
GET /odata/v4/s4hana/getAmazonSalesOrderKpis(soldToParty='1222689',createdByUser='INF_AMZN_QS4',calendarDate='2026-09-16')
GET /odata/v4/s4hana/getAmazonCreditMemoKpis(soldToParty='1222689',createdByUser='INF_AMZN_QS4',calendarDate='2026-09-01')
GET /odata/v4/s4hana/getAmazonPaymentDocumentDgKpis(createdByUser='INF_AMZN_QS4',calendarDate='2026-09-16')
```

---

## How address enrichment works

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

- **Report type**: `GET_XML_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL` (City / State / Country under `FulfillmentData/Address`).
- **Window padding**: Lookback **120** minutes, lookahead **15** minutes.
- **Quota & Throttle Protection**:
  - `OrdersApi` triggers a proactive cool-down pause after every **800** calls (configured via `SP_API_ORDERS_MAX_CALLS_BEFORE_WAIT`).
  - Any HTTP 429 encountered during retries notifies `OrdersApi` via the `SpApiClient.onRetry` hook and resets the call counter to 0. This guarantees that recovered 429 calls do not trigger redundant back-to-back cool-down pauses.
  - If a 429 persists after max retries, the counter also resets, logging `Orders getOrder HTTP 429 after retries`.

### Ops & Observability Logs

| Log | Meaning |
| --- | --- |
| `Pull Transactions completed` | Finances pull, all types kept (`duration` / `elapsedMs`) |
| `Match S/4 completed` | S/4 OData lookup + delta filter (`s4ShipmentRefs`, `s4RefundRefs`) |
| `Resolve Address completed` | getOrder / report address resolution metrics |
| `Combine Address completed` | Join addresses onto transactions + DEFERRED/RELEASED split |
| `list… completed` | End-to-end execution summary (`processStart` / `processEnd` / `processTime`) |
| `SP-API HTTP 429 received — will retry` | SP-API 429 throttling intercepted; retry initiated |
| `Orders API proactive cool-down pause` | Proactive pause after every 800 calls (`reason: ORDERS_MAX_CALLS_BEFORE_WAIT`) |

---

## UI5 Executive & Exceptions Dashboard

The web application is located at **`/dashboard/webapp/index.html`** (Horizon theme, Nordic Naturals branding):

![Amazon Interface Dashboard](docs/dashboard-preview.png)

### Key Features

1. **Executive KPI Cards**:
   - **Sales Orders**: Total Sales Orders (Count + Amount), Delivery Blocked (`62`), and Open Sales Orders (`A`).
   - **Credit Memos**: Total Credit Memos (Count + Amount), Billing Blocked (`02`), and Open Credit Memos (`A`).
   - **Payment Documents (DG)**: Total Documents (`0L`/`DG`), Cleared Documents, and Open Documents.
   - **Exceptions Summary**: Active count of open discrepancy items for the selected calendar date.
2. **Reconciliation & Exceptions Workbench**:
   - **Category KPI Filter Chips**: Compact interactive chips with toggle filter buttons:
     - **Amt Mismatch**: Flags differences between Amazon and S/4 transaction totals.
     - **Missing Order**: Highlights Amazon shipments without matching S/4 sales orders.
     - **Missing Refund**: Highlights Amazon refunds without matching S/4 credit memos.
     - **Blocked Order**: Delivery-blocked orders requiring customer service attention.
     - **Blocked Credit Memo**: Billing-blocked credit memos pending finance review.
     - **Matched**: Validated transactions matching S/4 records.
   - **Dynamic Column Filtering & Sorting**: In-place filtering by Transaction Type, Account Type, Order ID, Amazon Document, Financial Event Group, Settlement ID, and Status.
   - **Currency Subtotals**: Running subtotal badges for visible items (`Amz: X.XX USD`, `SAP: Y.YY USD`).
   - **On-Demand Shipping Address Resolution**: Interactive dialog to fetch real-time recipient shipping address for any row with an Order ID.
3. **Enterprise UI Enhancements**:
   - **Pre-flight Connectivity Monitor**: Status banner testing both Amazon SP-API and S/4HANA connectivity.
   - **Brand Favicons**: Custom Nordic Naturals brand icons (`favicon.ico`, `favicon.png`) served across root and dashboard routes.
   - **User Profile & Logout Flow**: Responsive user avatar popover with secure logout redirect to `/logout.html`.

---

## BTP Destination (credentials)

Create HTTP destination **`Amazon_SP_API`** (or set `SP_API_DESTINATION`):

| Property | Value |
| --- | --- |
| URL | `https://sellingpartnerapi-na.amazon.com` (or EU / FE host) |
| ProxyType | Internet |
| Authentication | BasicAuthentication |
| User | LWA client id |
| Password | LWA client secret |
| `REFRESH_TOKEN` | Seller refresh token |
| `REGION` | `NA` \| `EU` \| `FE` |

Create HTTP destination **`S425_ODATA`** (or `S4_DESTINATION`) to the S/4HANA host:
- Authentication: **BasicAuthentication** (or OAuth2ClientCredentials).
- For OnPremise systems: `ProxyType: OnPremise` with Cloud Connector and Connectivity service binding.
- Optional parameters: `sap-client: 100`.

---

## Configuration (env / MTA / Destination)

Configure via `mta.yaml` `properties:` or local `.env`:

### SP-API & Orders Tuning

| Key | Default | Description |
| --- | --- | --- |
| `SP_API_ORDERS_PATH` | `/orders/2026-01-01/orders` | Orders API v2026-01-01 path |
| `SP_API_ORDERS_MAX_CALLS_BEFORE_WAIT` | `800` | Proactive cool-down threshold for getOrder calls |
| `SP_API_ORDERS_RETRY_WAIT_MS` | `60000` | Wait duration (ms) for Orders 429 retry / proactive pauses |
| `SP_API_MAX_RETRIES` | `3` | Maximum retry attempts for transient errors (429, 5xx, network) |
| `SP_API_TIMEOUT_MS` | `30000` | Request timeout (ms) for SP-API calls |
| `SP_API_ORDERS_REPORT_TYPE` | `GET_XML_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL` | Fallback report type |
| `SP_API_REPORT_POLL_INTERVAL_MS` | `5000` | Polling interval for report processing |
| `SP_API_REPORT_POLL_TIMEOUT_MS` | `300000` | Maximum wait time for report generation (5 minutes) |

### S/4HANA Tuning

| Key | Default | Description |
| --- | --- | --- |
| `S4_DESTINATION` | `S425_ODATA` | Target BTP destination name for S/4 |
| `S4_DEFAULT_SOLD_TO` | `1222689` | Default Amazon customer sold-to party |
| `S4_CREATED_BY_USER` | `INF_AMZN_QS4` | Integration user ID for Amazon orders in S/4 |
| `S4_SALES_ORDER_PATH` | `/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder` | Sales Order OData V2 path |
| `S4_CREDIT_MEMO_PATH` | `/sap/opu/odata/sap/API_CREDIT_MEMO_REQUEST_SRV/A_CreditMemoRequest` | Credit Memo OData V2 path |
| `S4_FILTER_BATCH_SIZE` | `50` | Maximum references per GET part inside `$batch` |
| `S4_BATCH_MAX_REQUESTS` | `50` | Maximum GET parts per `$batch` POST request |
| `S4_TIMEOUT_MS` | `120000` | S/4 HTTP request timeout (ms) |
| `AMOUNT_TOLERANCE` | `0.01` | Discrepancy threshold for amount mismatch exception |

Keep **`instances: 1`** in `mta.yaml` to ensure concurrent runs share the Amazon quota bucket without contention.

---

## Local Run

1. Copy `.env.example` → `.env`.  
2. Configure destinations JSON in `.env`:
   ```json
   [{"name":"Amazon_SP_API","url":"https://sellingpartnerapi-na.amazon.com","authentication":"BasicAuthentication","username":"amzn1.application-oa2-client.xxx","password":"xxx","REFRESH_TOKEN":"Atzr|xxx","REGION":"NA"},{"name":"S425_ODATA","url":"https://your-s4-host:44300","authentication":"BasicAuthentication","username":"API_USER","password":"PASSWORD","sap-client":"100"}]
   ```
3. Install dependencies:
   ```bash
   npm install
   ```
4. Run locally:
   ```bash
   npm run watch
   # UI: http://localhost:4004/dashboard/webapp/index.html
   # Mock login: alice / alice
   ```
5. Run unit tests (211 tests):
   ```bash
   npm test
   ```

---

## BTP Deploy

Build the MTA archive and deploy to Cloud Foundry:

```bash
mbt build
cf deploy mta_archives/OTC_I011_AMZ_Transactions_Enricher_1.0.0.mtar
```

### Role Collections

| Role Collection | Assigned Scope / Permissions |
| --- | --- |
| **OTC_I011_AMZ_Transactions_Enricher_Readers** | Access to `listTransactionsWithShippingAddress` (`AmazonTransactions.Read`) |
| **OTC_I011_AMZ_Transactions_Enricher_S4Reconcilers** | Access to `listDeltaTransactionsWithShippingAddress` and `getAmazonS4Exceptions` (`AmazonTransactions.S4Reconcile.Read`) |
| **OTC_I011_AMZ_Transactions_Enricher_S4HanaReaders** | Access to `/odata/v4/s4hana` and executive KPI functions (`S4Hana.Read`) |
| **OTC_I011_AMZ_Transactions_Enricher_Dashboard_Users** | Fiori Launchpad / App Router access for the UI5 dashboard |
| **OTC_I011_AMZ_Transactions_Enricher_ServiceUsers** | Technical user bundle covering all service endpoints |

---

## Amazon Prerequisites & Security Notes

- **Amazon SP-API Roles**:
  - Finances API access for `listTransactions` and `listFinancialEventGroups`.
  - **Orders API v2026-01-01** + **Direct-to-Consumer Shipping (Restricted)** role for recipient delivery address access.
  - **Reports API** access for orders fallback report.
- **PII Safeguards**: Only `city`, `stateOrRegion`, and `countryCode` are exposed. Street address, recipient name, phone, and postal codes are stripped from responses and excluded from application logs.
- **Secrets Management**: Credentials reside exclusively within BTP Destinations (or local `.env`). No API keys or tokens are hardcoded.
- **TLS & Certificate Validation**: `TrustAll` is strictly forbidden in production runtimes.
