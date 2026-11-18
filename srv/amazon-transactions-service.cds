/**
 * OTC_I011_AMZ_Transactions_Enricher
 * ----------------------------------
 * CAP facade over SP-API Finances listTransactions.
 *
 * Operations:
 * - listTransactionsWithShippingAddress — all Finances rows; address when ORDER_ID
 * - listDeltaTransactionsWithShippingAddress — same shape, but only rows
 *   not yet in S/4 (Sales Order Customer Ref; Released shipments also need
 *   ZAMAZON_DOCUMENT_POSTING; Refunds match Credit Memo PurchaseOrderByCustomer)
 *
 * Key request params (beyond Finances listTransactions):
 * - timezone — IANA id for postedDate / process timestamps (default UTC)
 * - addressSource — orders (default: getOrder + one report for misses) | report
 * - responseDetail — slim (default: Finances-shaped items + shippingAddress) | full
 * - transactionTypes — comma-separated Finances types (default All)
 * - accountType — sellingPartnerMetadata.accountType (default All)
 *
 * Response: deferred + released groups (by Amazon transactionStatus).
 * Accept: application/xml → ListTransactionsResult (skipped for responseDetail=full).
 */
service AmazonTransactionsService @(
  path     : 'amazon-transactions',
  requires : 'AmazonTransactions.Read'
) {

  /**
   * Shipping enrichment from Orders getOrder (RECIPIENT) and/or Reports
   * GET_XML_ALL_ORDERS_DATA_BY_LAST_UPDATE_GENERAL. Role-based PII; RDT not
   * required for the _GENERAL report type or Orders v2026-01-01.
   * Status: RESOLVED | NOT_APPLICABLE | UNAVAILABLE (incl. HTTP 404) | ERROR.
   */
  type ShippingAddress {
    orderId                 : String;
    shippingAddressStatus   : String; // RESOLVED | NOT_APPLICABLE | UNAVAILABLE | ERROR
    shippingAddressMessage  : String;
    name                    : String;
    addressLine1            : String;
    addressLine2            : String;
    addressLine3            : String;
    city                    : String;
    county                  : String;
    district                : String;
    stateOrRegion           : String;
    postalCode              : String;
    countryCode             : String;
    phone                   : String;
    addressType             : String;
    lastUpdateDate          : String;
    lastUpdateDatePst       : String;
  }

  type CurrencyAmount {
    currencyCode   : String(3);
    currencyAmount : Decimal(15, 2);
  }

  type MarketplaceDetails {
    marketplaceId   : String;
    marketplaceName : String;
  }

  type RelatedIdentifier {
    relatedIdentifierName  : String;
    relatedIdentifierValue : String;
  }

  type SellingPartnerMetadata {
    sellingPartnerId : String;
    accountType      : String;
    marketplaceId    : String;
  }

  type ItemRelatedIdentifier {
    itemRelatedIdentifierName  : String;
    itemRelatedIdentifierValue : String;
  }

  /**
   * Money movement detail from Finances (nested up to 3 levels; @open keeps deeper levels).
   */
  @open
  type BreakdownLeaf {
    breakdownType   : String;
    breakdownAmount : CurrencyAmount;
  }

  @open
  type BreakdownNested {
    breakdownType   : String;
    breakdownAmount : CurrencyAmount;
    breakdowns      : many BreakdownLeaf;
  }

  @open
  type Breakdown {
    breakdownType   : String;
    breakdownAmount : CurrencyAmount;
    breakdowns      : many BreakdownNested;
  }

  /**
   * Flat union of Finances Context variants (Product, AmazonPay, Payments, etc.).
   */
  @open
  type TransactionContext {
    contextType         : String;
    asin                : String;
    sku                 : String;
    quantityShipped     : Integer;
    fulfillmentNetwork  : String;
    storeName           : String;
    orderType           : String;
    channel             : String;
    paymentType         : String;
    paymentMethod       : String;
    paymentReference    : String;
    paymentDate         : Timestamp;
    deferralReason      : String;
    maturityDate        : Timestamp;
    startTime           : Timestamp;
    endTime             : Timestamp;
  }

  @open
  type TransactionItem {
    description        : String;
    relatedIdentifiers : many ItemRelatedIdentifier;
    totalAmount        : CurrencyAmount;
    breakdowns         : many Breakdown;
    contexts           : many TransactionContext;
  }

  /**
   * Finances transaction + enrichment.
   * Default responseDetail=slim: header + contexts + items in Finances shape
   * (description, relatedIdentifiers, totalAmount, breakdowns, contexts) +
   * shippingAddress. Transaction-level breakdowns are omitted.
   * Use full for the entire Finances graph.
   * @open keeps any extra Amazon properties in the OData response.
   */
  @open
  type EnrichedTransaction {
    sellingPartnerMetadata  : SellingPartnerMetadata;
    relatedIdentifiers      : many RelatedIdentifier;
    transactionType         : String;
    transactionId           : String;
    transactionStatus       : String;
    description             : String;
    postedDate              : Timestamp;
    totalAmount             : CurrencyAmount;
    marketplaceDetails      : MarketplaceDetails;
    items                   : many TransactionItem;
    contexts                : many TransactionContext;
    breakdowns              : many Breakdown;
    shippingAddress         : ShippingAddress;
    reconcileStatus         : String;
    salesOrder              : String;
    customerReference       : String;
    assignment              : String;
    deferredTransactionDate : String;
  }

  /**
   * Counts for one deferred/released bucket.
   * ShipmentCount and RefundCount are always present (0 when none).
   * Additional `{transactionType}Count` fields are added for every other
   * Finances type in the group (e.g. ServiceFeeCount, AdjustmentCount).
   */
  @open
  type TransactionStatusSummary {
    PostedAfter            : String;
    PostedBefore           : String;
    /**
     * Bucket status: DEFERRED (deferred group) or RELEASED (released group).
     * Always set, including when the group has zero transactions.
     */
    transactionStatus      : String;
    ShipmentCount          : Integer;
    RefundCount            : Integer;
    unavailableAddresses   : Integer;
    Error                  : Integer;
    total                  : Integer;
  }

  /**
   * One bucket (deferred or released) with its transactions and summary counts.
   */
  type TransactionStatusGroup {
    transactions           : many EnrichedTransaction;
    summary                : TransactionStatusSummary;
  }

  type ListTransactionsResult {
    /**
     * transactionStatus = DEFERRED (funds currently held) or DEFERRED_RELEASED.
     */
    deferred               : TransactionStatusGroup;
    /**
     * transactionStatus = RELEASED (funds available).
     */
    released               : TransactionStatusGroup;
    /**
     * IANA time zone used for processStart/processEnd and postedDate.
     * Null/empty when omitted — timestamps stay in UTC (Z).
     */
    timezone               : String;
    processStart           : String;
    processEnd             : String;
    processTime            : String; // e.g. "1234ms"
  }

  /**
   * Combines Finances listTransactions + Reports/Orders shipping address.
   * Keeps all Finances transaction types. Address lookup runs only when
   * the row has an ORDER_ID related identifier.
   * Automatically follows Amazon nextToken until all pages are fetched.
   *
   * Example (OData V4):
   *   GET /odata/v4/amazon-transactions/listTransactionsWithShippingAddress(
   *     postedAfter='2026-01-01T00:00:00Z',
   *     marketplaceId='ATVPDKIKX0DER'
   *   )
   */
  function listTransactionsWithShippingAddress(
    postedAfter            : String,
    postedBefore           : String,
    marketplaceId          : String,
    transactionStatus      : String,
    relatedIdentifierName  : String,
    relatedIdentifierValue : String,
    /**
     * Optional Finances type filter. Default All (every type).
     * Named transactionTypes (not transactionType) so CAP OData does not
     * JSON-parse it as the EnrichedTransaction.transactionType field.
     * Pass one type or a comma-separated list:
     *   transactionTypes='FBAInventoryReimbursement'
     *   transactionTypes='Shipment,Refund'
     */
    transactionTypes       : String,
    /**
     * Optional sellingPartnerMetadata.accountType filter
     * (e.g. Standard Orders). Default All. Pass 'All' or omit to keep every
     * account type.
     */
    accountType            : String,
    /**
     * Optional IANA zone (e.g. America/New_York).
     * When omitted, timestamps stay in UTC format.
     */
    timezone               : String,
    /**
     * Shipping address strategy:
     * orders (default: getOrder then one report for misses) | report
     */
    addressSource          : String,
    /**
     * Response payload size:
     * slim (default: header fields + shippingAddress) | full (entire Finances graph)
     */
    responseDetail         : String
  ) returns ListTransactionsResult;

  /**
   * Same parameters and response as listTransactionsWithShippingAddress.
   * Compares Amazon Shipment / Refund rows to S/4HANA and returns
   * only transactions that are not yet posted (for delta Finances catch-up).
   *
   * Match rules:
   *   Released Shipment — Sales Order Customer Reference = OrderID-ShipmentID;
   *     if the sales order exists, ZAMAZON_DOCUMENT_POSTING MODE=R
   *     (ALLOC_NMBR = Order ID without dashes, REF_KEY_3 = SHIPMENT_ID).
   *     Keep when sales order or payment document does not exist; drop when both exist.
   *   Other Shipment — Sales Order Customer Reference only.
   *   Released Refund — Credit Memo PurchaseOrderByCustomer = REFUND_ID;
   *     if the credit memo exists, ZAMAZON_DOCUMENT_POSTING MODE=R
   *     (ALLOC_NMBR = Order ID without dashes, REF_KEY_3 = compact PostedDate).
   *     Keep when credit memo or payment document does not exist; drop when both exist.
   *   Other Refund — Credit Memo PurchaseOrderByCustomer = REFUND_ID only.
   *
   * Requires scope AmazonTransactions.S4Reconcile.Read (S/4 OData via destination).
   */
  type AmazonS4ExceptionRow {
    category          : String;
    categoryLabel     : String;
    transactionType   : String;
    transactionId     : String;
    orderId           : String;
    documentId        : String;
    amazonAmount      : Decimal(15, 2);
    s4Amount          : Decimal(15, 2);
    currency          : String(3);
    transactionStatus : String;
    postedDate        : String;
    deferredDate      : String;
    deferredTransactionId : String;
    s4Document        : String;
    s4PaymentDocument : String;
    s4DocumentDate    : String;
    finEventGroup     : String;
    settlement        : String;
    accountType       : String;
    overallSDProcessStatus : String;
    shippingAddress   : ShippingAddress;
  }

  type AmazonS4ExceptionKpiSlice {
    count        : Integer;
    totalAmount  : Decimal(15, 2);
    amazonAmount : Decimal(15, 2);
    s4Amount     : Decimal(15, 2);
    difference   : Decimal(15, 2);
    currency     : String(3);
  }

  type ConnectionStatus {
    connected : Boolean;
    status    : String; // OK | ERROR
    message   : String;
    details   : String;
  }

  type HealthCheckResult {
    amazon    : ConnectionStatus;
    s4hana    : ConnectionStatus;
    allOk     : Boolean;
    timestamp : Timestamp;
  }

  type AmazonS4ExceptionsResult {
    orderId                                 : String;
    calendarDate                            : String;
    marketplaceId                           : String;
    timezone                                : String;
    postedAfter                             : String;
    postedBefore                            : String;
    amountMismatchCount                     : Integer;
    missingOrderCount                       : Integer;
    missingRefundCount                      : Integer;
    blockedOrderCount                       : Integer;
    blockedRefundCount                      : Integer;
    matchedCount                            : Integer;
    totalCount                              : Integer;
    items                                   : many AmazonS4ExceptionRow;
    processStart                            : String;
    processEnd                              : String;
    processTime                             : String;
    releasedShipment                        : AmazonS4ExceptionKpiSlice;
    deferredShipment                        : AmazonS4ExceptionKpiSlice;
    deferredReleasedShipment                : AmazonS4ExceptionKpiSlice;
    salesOrderAmountMismatch                : AmazonS4ExceptionKpiSlice;
    missingSalesOrder                       : AmazonS4ExceptionKpiSlice;
    sapReleasedOrders                       : AmazonS4ExceptionKpiSlice;
    sapDeferredOrders                       : AmazonS4ExceptionKpiSlice;
    sapDeferredReleasedOrders               : AmazonS4ExceptionKpiSlice;
    sapReleasedCompletedOrders              : AmazonS4ExceptionKpiSlice;
    sapDeferredCompletedOrders              : AmazonS4ExceptionKpiSlice;
    sapDeferredReleasedCompletedOrders      : AmazonS4ExceptionKpiSlice;
    sapReleasedOpenOrders                   : AmazonS4ExceptionKpiSlice;
    sapDeferredOpenOrders                   : AmazonS4ExceptionKpiSlice;
    sapDeferredReleasedOpenOrders           : AmazonS4ExceptionKpiSlice;
    releasedRefund                          : AmazonS4ExceptionKpiSlice;
    deferredRefund                          : AmazonS4ExceptionKpiSlice;
    deferredReleasedRefund                  : AmazonS4ExceptionKpiSlice;
    sapReleasedCreditMemos                  : AmazonS4ExceptionKpiSlice;
    sapDeferredCreditMemos                  : AmazonS4ExceptionKpiSlice;
    sapDeferredReleasedCreditMemos          : AmazonS4ExceptionKpiSlice;
    sapReleasedCompletedCreditMemos         : AmazonS4ExceptionKpiSlice;
    sapDeferredCompletedCreditMemos         : AmazonS4ExceptionKpiSlice;
    sapDeferredReleasedCompletedCreditMemos : AmazonS4ExceptionKpiSlice;
    sapReleasedOpenCreditMemos              : AmazonS4ExceptionKpiSlice;
    sapDeferredOpenCreditMemos              : AmazonS4ExceptionKpiSlice;
    sapDeferredReleasedOpenCreditMemos      : AmazonS4ExceptionKpiSlice;
    creditMemoAmountMismatch                : AmazonS4ExceptionKpiSlice;
    missingCreditMemo                       : AmazonS4ExceptionKpiSlice;
  }

  /**
   * One calendar day of Amazon Shipment/Refund vs S/4 exceptions:
   * missing sales order, missing credit memo, amount mismatch, or blocked documents.
   * Can also query a live transaction record across systems by orderId.
   * Requires AmazonTransactions.S4Reconcile.Read.
   */
  @(requires: 'AmazonTransactions.S4Reconcile.Read')
  function getAmazonS4Exceptions(
    calendarDate     : String,
    marketplaceId    : String,
    timezone         : String,
    postedAfter      : String,
    postedBefore     : String,
    transactionTypes : String,
    orderId          : String
  ) returns AmazonS4ExceptionsResult;

  type AmazonS4ExceptionKpisResult {
    calendarDate                            : String;
    marketplaceId                           : String;
    timezone                                : String;
    postedAfter                             : String;
    postedBefore                            : String;
    processTime                             : String;
    releasedShipment                        : AmazonS4ExceptionKpiSlice;
    deferredShipment                        : AmazonS4ExceptionKpiSlice;
    deferredReleasedShipment                : AmazonS4ExceptionKpiSlice;
    salesOrderAmountMismatch                : AmazonS4ExceptionKpiSlice;
    missingSalesOrder                       : AmazonS4ExceptionKpiSlice;
    sapReleasedOrders                       : AmazonS4ExceptionKpiSlice;
    sapDeferredOrders                       : AmazonS4ExceptionKpiSlice;
    sapDeferredReleasedOrders               : AmazonS4ExceptionKpiSlice;
    sapReleasedCompletedOrders              : AmazonS4ExceptionKpiSlice;
    sapDeferredCompletedOrders              : AmazonS4ExceptionKpiSlice;
    sapDeferredReleasedCompletedOrders      : AmazonS4ExceptionKpiSlice;
    sapReleasedOpenOrders                   : AmazonS4ExceptionKpiSlice;
    sapDeferredOpenOrders                   : AmazonS4ExceptionKpiSlice;
    sapDeferredReleasedOpenOrders           : AmazonS4ExceptionKpiSlice;
    releasedRefund                          : AmazonS4ExceptionKpiSlice;
    deferredRefund                          : AmazonS4ExceptionKpiSlice;
    deferredReleasedRefund                  : AmazonS4ExceptionKpiSlice;
    sapReleasedCreditMemos                  : AmazonS4ExceptionKpiSlice;
    sapDeferredCreditMemos                  : AmazonS4ExceptionKpiSlice;
    sapDeferredReleasedCreditMemos          : AmazonS4ExceptionKpiSlice;
    sapReleasedCompletedCreditMemos         : AmazonS4ExceptionKpiSlice;
    sapDeferredCompletedCreditMemos         : AmazonS4ExceptionKpiSlice;
    sapDeferredReleasedCompletedCreditMemos : AmazonS4ExceptionKpiSlice;
    sapReleasedOpenCreditMemos              : AmazonS4ExceptionKpiSlice;
    sapDeferredOpenCreditMemos              : AmazonS4ExceptionKpiSlice;
    sapDeferredReleasedOpenCreditMemos      : AmazonS4ExceptionKpiSlice;
    creditMemoAmountMismatch                : AmazonS4ExceptionKpiSlice;
    missingCreditMemo                       : AmazonS4ExceptionKpiSlice;
  }

  /**
   * Dashboard KPI 4: amount-mismatch count + Amazon amount
   * for shipments (sales orders) and refunds (credit memos).
   */
  @(requires: 'AmazonTransactions.S4Reconcile.Read')
  function getAmazonS4ExceptionKpis(
    calendarDate     : String,
    marketplaceId    : String,
    timezone         : String,
    postedAfter      : String,
    postedBefore     : String,
    transactionTypes : String
  ) returns AmazonS4ExceptionKpisResult;

  /**
   * Same parameters and response as listTransactionsWithShippingAddress, but only
   * returns Shipment / Refund rows that are not yet posted in S/4HANA.
   * Optional transactionStatus filter: DEFERRED | RELEASED | DEFERRED_RELEASED.
   * DEFERRED and DEFERRED_RELEASED rows are included in the deferred segment.
   */
  @(requires: 'AmazonTransactions.S4Reconcile.Read')
  function listDeltaTransactionsWithShippingAddress(
    postedAfter            : String,
    postedBefore           : String,
    marketplaceId          : String,
    transactionStatus      : String,
    relatedIdentifierName  : String,
    relatedIdentifierValue : String,
    transactionTypes       : String,
    accountType            : String,
    timezone               : String,
    addressSource          : String,
    responseDetail         : String
  ) returns ListTransactionsResult;

  /**
   * Pre-flight health check to verify Amazon SP-API and S/4HANA connectivity
   * before running dashboard KPI or exception queries.
   */
  function checkConnections() returns HealthCheckResult;

  /**
   * On-demand shipping address lookup for an individual order ID in the Exception table.
   */
  function getOrderShippingAddress(
    orderId : String
  ) returns ShippingAddress;

  type DeferredTransactionParameter {
    transactionId : String;
  }

  type DeferredTransactionItem {
    mandt                : String;
    transactionId        : String;
    transactionType      : String;
    marketplaceId        : String;
    transactionStatus    : String;
    finEventGrpId        : String;
    shipmentId           : String;
    settlementId         : String;
    obfuscatedShipmentId : String;
    orderId              : String;
    postedDate           : String;
    totalAmount          : Decimal(15, 2);
  }

  type DeferredTransactionReturn {
    type      : String;
    id        : String;
    number    : String;
    message   : String;
    messageV1 : String;
    messageV2 : String;
    messageV3 : String;
    messageV4 : String;
  }

  type DeferredTransactionResult {
    mode         : String;
    success      : Boolean;
    recordCount  : Integer;
    data         : many DeferredTransactionItem;
    returns      : many DeferredTransactionReturn;
    destination  : String;
    functionName : String;
  }

  /**
   * ZAMAZON_DEFERRED_TRANSACTIONS — RFC to get (MODE=G) or upsert (MODE=P) deferred transactions in SAP.
   */
  action ZAMAZON_DEFERRED_TRANSACTIONS(
    MODE       : String,
    mode       : String,
    PARAMETERS : many DeferredTransactionParameter,
    parameters : many DeferredTransactionParameter,
    DATA       : many DeferredTransactionItem,
    data       : many DeferredTransactionItem
  ) returns DeferredTransactionResult;

  /**
   * Convenience action: get deferred transactions from SAP by TRANSACTIONID (MODE=G).
   */
  action getDeferredTransactions(
    transactionIds : many String,
    parameters     : many DeferredTransactionParameter
  ) returns DeferredTransactionResult;

  /**
   * Convenience action: upsert deferred transactions into SAP (MODE=P).
   */
  action upsertDeferredTransactions(
    transactions : many DeferredTransactionItem,
    data         : many DeferredTransactionItem
  ) returns DeferredTransactionResult;

  type SyncDeferredTransactionsResult {
    success                     : Boolean;
    amazonTransactionsRetrieved : Integer;
    deferredTransactionsFound   : Integer;
    s4UpsertSuccess             : Boolean;
    s4RecordsUpserted           : Integer;
    s4Returns                   : many DeferredTransactionReturn;
    transactions                : many DeferredTransactionItem;
    message                     : String;
    dryRun                      : Boolean;
    processTimeMs               : Integer;
  }

  /**
   * Sync deferred and deferred_released transactions from Amazon Finances API
   * and store them in SAP S/4HANA via RFC ZAMAZON_DEFERRED_TRANSACTIONS (MODE=P).
   *
   * Filters match listTransactionsWithShippingAddress:
   *   postedAfter, postedBefore, marketplaceId, transactionStatus,
   *   relatedIdentifierName, relatedIdentifierValue, transactionTypes,
   *   accountType, timezone.
   */
  action syncDeferredTransactionsToS4(
    postedAfter            : String,
    postedBefore           : String,
    marketplaceId          : String,
    transactionStatus      : String,
    relatedIdentifierName  : String,
    relatedIdentifierValue : String,
    transactionTypes       : String,
    accountType            : String,
    timezone               : String,
    dryRun                 : Boolean,
    mandt                  : String
  ) returns SyncDeferredTransactionsResult;

  type ExcelReportResult {
    fileName     : String;
    contentType  : String;
    reportType   : String;
    calendarDate : String;
    recordCount  : Integer;
    base64       : LargeString;
  }

  /**
   * Generates and returns an Excel (.xlsx) report as JSON with Base64 content
   * for consumption by SAP Integration Suite (CPI) or external clients.
   *
   * @param calendarDate Target calendar date YYYY-MM-DD (defaults to configured offset date)
   * @param reportType Report type: 'ALL' (default, Full Workbook), 'SUMMARY' (KPI metrics only), or 'EXCEPTIONS' (Exception rows only)
   * @param marketplaceId Amazon Marketplace ID (defaults to ATVPDKIKX0DER)
   * @param category Optional exception category filter (e.g. ALL, AMOUNT_MISMATCH, MISSING_ORDER, BLOCKED_ORDER, POSTED_IN_1809)
   * @param timezone Timezone identifier (defaults to America/Los_Angeles)
   */
  action downloadReportExcel(
    calendarDate  : String,
    reportType    : String,
    marketplaceId : String,
    category      : String,
    timezone      : String
  ) returns ExcelReportResult;


  type FinancialEventGroupCurrency {
    CurrencyCode   : String;
    CurrencyAmount : Decimal(15, 2);
  }

  @open
  type FinancialEventGroup {
    FinancialEventGroupId    : String;
    ProcessingStatus         : String;
    FundTransferStatus       : String;
    OriginalTotal            : FinancialEventGroupCurrency;
    ConvertedTotal           : FinancialEventGroupCurrency;
    FundTransferDate         : String;
    TraceId                  : String;
    AccountTail              : String;
    BeginningBalance         : FinancialEventGroupCurrency;
    FinancialEventGroupStart : String;
    FinancialEventGroupEnd   : String;
  }

  @open
  type ListFinancialEventGroupsPayload {
    NextToken               : String;
    FinancialEventGroupList : many FinancialEventGroup;
  }

  @open
  type SpApiError {
    code    : String;
    message : String;
    details : String;
  }

  @open
  type ListFinancialEventGroupsResponse {
    payload : ListFinancialEventGroupsPayload;
    errors  : many SpApiError;
  }

  /**
   * Amazon SP-API Finances v0 — listFinancialEventGroups.
   * Standard request:
   *   MaxResultsPerPage (integer 1..100, default 10)
   *   FinancialEventGroupStartedBefore (ISO 8601 date-time)
   *   FinancialEventGroupStartedAfter (ISO 8601 date-time)
   *   NextToken (string)
   * Standard response: ListFinancialEventGroupsResponse
   * Reference: https://developer-docs.amazon/sp-api/reference/listfinancialeventgroups
   */
  function listFinancialEventGroups(
    MaxResultsPerPage                : Integer,
    FinancialEventGroupStartedBefore : String,
    FinancialEventGroupStartedAfter  : String,
    NextToken                        : String
  ) returns ListFinancialEventGroupsResponse;

  @open
  type StandardTransaction {
    sellingPartnerMetadata : SellingPartnerMetadata;
    relatedIdentifiers     : many RelatedIdentifier;
    transactionType        : String;
    transactionId          : String;
    transactionStatus      : String;
    description            : String;
    postedDate             : Timestamp;
    totalAmount            : CurrencyAmount;
    marketplaceDetails     : MarketplaceDetails;
    items                  : many TransactionItem;
    contexts               : many TransactionContext;
    breakdowns             : many Breakdown;
  }

  @open
  type TransactionsPayload {
    nextToken    : String;
    transactions : many StandardTransaction;
  }

  @open
  type ListTransactionsResponse {
    payload : TransactionsPayload;
    errors  : many SpApiError;
  }

  /**
   * Standard Amazon SP-API Finances v2024-06-19 — listTransactions.
   * Direct pass-through of Amazon SP-API transactions without enrichment.
   * Standard query parameters:
   *   postedAfter, postedBefore, marketplaceId, transactionStatus,
   *   relatedIdentifierName, relatedIdentifierValue, nextToken
   * Standard response: ListTransactionsResponse ({ payload: { transactions, nextToken } })
   * Reference: https://developer-docs.amazon.com/sp-api/docs/finances-api-v2024-06-19-reference
   */
  function listTransactions(
    postedAfter            : String,
    postedBefore           : String,
    marketplaceId          : String,
    transactionStatus      : String,
    relatedIdentifierName  : String,
    relatedIdentifierValue : String,
    nextToken              : String
  ) returns ListTransactionsResponse;

  function listTransaction(
    postedAfter            : String,
    postedBefore           : String,
    marketplaceId          : String,
    transactionStatus      : String,
    relatedIdentifierName  : String,
    relatedIdentifierValue : String,
    nextToken              : String
  ) returns ListTransactionsResponse;

}


