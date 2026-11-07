/**
 * S4HanaService — expose S/4HANA OData like SAP Business Accelerator Hub.
 *
 * Entity sets (read-only pass-through on destination S425_ODATA):
 * - A_SalesOrder         ← API_SALES_ORDER_SRV
 * - A_CreditMemoRequest  ← API_CREDIT_MEMO_REQUEST_SRV
 *
 * Callers use standard OData query options ($filter, $select, $top, …)
 * the same way as on api.sap.com. Credentials stay on the BTP destination;
 * CAP/XSUAA scope: S4Hana.Read.
 *
 * Plus SOAP RFC action checkDocumentPosting (ZAMAZON_DOCUMENT_POSTING MODE=R).
 */
using { API_SALES_ORDER_SRV as S4SalesOrder } from './external/API_SALES_ORDER_SRV';
using { API_CREDIT_MEMO_REQUEST_SRV as S4CreditMemo } from './external/API_CREDIT_MEMO_REQUEST_SRV';

service S4HanaService @(
  path     : 's4hana',
  requires : 'S4Hana.Read'
) {

  /**
   * Accelerator Hub: GET /A_SalesOrder
   * Backend: /sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder
   *
   * By default returns **today only** (America/Los_Angeles) where
   * SalesOrderDate equals the current date.
   * Opt out: currentDateOnly=false
   *
   * Example:
   *   GET /odata/v4/s4hana/A_SalesOrder?$top=10
   *   GET /odata/v4/s4hana/A_SalesOrder?currentDateOnly=false&$top=10
   */
  @readonly
  entity A_SalesOrder as projection on S4SalesOrder.A_SalesOrder;

  /**
   * Accelerator Hub: GET /A_CreditMemoRequest
   * Backend: /sap/opu/odata/sap/API_CREDIT_MEMO_REQUEST_SRV/A_CreditMemoRequest
   *
   * By default returns **today only** where CreditMemoRequestDate equals
   * the current date.
   * Opt out: currentDateOnly=false
   */
  @readonly
  entity A_CreditMemoRequest as projection on S4CreditMemo.A_CreditMemoRequest;

  type PaymentLookup {
    /**
     * Allocation number — Amazon Order ID without dashes for shipment/refund.
     */
    allocNmbr : String;
    /**
     * Shipment: SHIPMENT_ID. Refund: compact PostedDate (YYYYMMDDHHmmssZZZZ).
     */
    refKey3   : String;
  }

  type PaymentCheckResult {
    serialNumber : String;
    allocNmbr    : String;
    refKey3      : String;
    type         : String;
    message      : String;
    messageV2    : String;
    posted       : Boolean;
    destination  : String;
    functionName : String;
  }

  /**
   * ZAMAZON_DOCUMENT_POSTING MODE=R — check whether FI documents are posted.
   *
   * Example POST body:
   *   { "lookups": [ { "allocNmbr": "11122222223333333", "refKey3": "X1Y2Z3" } ] }
   */
  action checkDocumentPosting(
    lookups : many PaymentLookup
  ) returns many PaymentCheckResult;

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


  type SalesOrderKpiSlice {
    count       : Integer;
    totalAmount : Decimal(16, 3);
    currency    : String(5);
  }

  type AmazonSalesOrderDashboard {
    allOrders         : SalesOrderKpiSlice;
    completedOrders   : SalesOrderKpiSlice;
    deliveryBlocked   : SalesOrderKpiSlice;
    openOrders        : SalesOrderKpiSlice;
    asOf              : Timestamp;
    calendarDate      : String;
    soldToParty       : String;
    createdByUser     : String;
    filterDescription : String;
  }

  /**
   * Amazon Sales Order KPI aggregates for the UI5 analytics dashboard.
   *
   * Base filter:
   *   CreatedByUser eq 'INF_AMZN_QS4'
   *   and CustomerPurchaseOrderType eq 'AMZ'
   *   and SalesOrderType eq 'SO'
   *   and SoldToParty eq '1222689'
   *   and SalesOrderDate = calendarDate (document date)
   *
   * calendarDate defaults to today (America/Los_Angeles) as YYYY-MM-DD.
   *
   * KPIs:
   *   1. All matching sales orders — count + TotalNetAmount
   *   2. Completed — OverallSDProcessStatus eq 'C'
   *   3. Delivery block 62 — DeliveryBlockReason eq '62'
   *   4. Open — OverallSDProcessStatus eq 'A'
   *   5. Amount mismatch — Amazon vs S/4 (dashboard KPI via getAmazonS4ExceptionKpis)
   *
   * Example:
   *   GET /odata/v4/s4hana/getAmazonSalesOrderKpis()
   *   GET /odata/v4/s4hana/getAmazonSalesOrderKpis(calendarDate='2026-09-16')
   */
  function getAmazonSalesOrderKpis(
    soldToParty    : String,
    createdByUser  : String,
    calendarDate   : String,
    customerPoType : String,
    salesOrderType : String
  ) returns AmazonSalesOrderDashboard;

  type AmazonCreditMemoDashboard {
    allCreditMemos    : SalesOrderKpiSlice;
    completedCreditMemos : SalesOrderKpiSlice;
    billingBlocked    : SalesOrderKpiSlice;
    openCreditMemos   : SalesOrderKpiSlice;
    asOf              : Timestamp;
    calendarDate      : String;
    soldToParty       : String;
    createdByUser     : String;
    filterDescription : String;
  }

  /**
   * Amazon Credit Memo Request KPI aggregates for the UI5 analytics dashboard.
   *
   * Base filter:
   *   CreditMemoRequestDate = calendarDate
   *   and CreditMemoRequestType eq 'ZCR'
   *   and SoldToParty eq '1222689'
   *   and CreatedByUser eq 'INF_AMZN_QS4'
   *   and CustomerPurchaseOrderType eq 'AMZ'
   *
   * KPIs:
   *   1. All matching credit memos — count + TotalNetAmount
   *   2. Billing block 02 — HeaderBillingBlockReason eq '02'
   *   3. Open — OverallSDProcessStatus eq 'A'
   *   4. Amount mismatch — Amazon vs S/4 (dashboard KPI 4 via getAmazonS4ExceptionKpis)
   *
   * Example:
   *   GET /odata/v4/s4hana/getAmazonCreditMemoKpis(calendarDate='2026-09-01')
   */
  function getAmazonCreditMemoKpis(
    soldToParty    : String,
    createdByUser  : String,
    calendarDate   : String,
    creditMemoType : String,
    customerPoType : String
  ) returns AmazonCreditMemoDashboard;

  type AmazonPaymentDocumentDgDashboard {
    allDocuments             : SalesOrderKpiSlice;
    clearedDocuments         : SalesOrderKpiSlice;
    openDocuments            : SalesOrderKpiSlice;
    allShipmentDocuments     : SalesOrderKpiSlice;
    allRefundDocuments       : SalesOrderKpiSlice;
    clearedShipmentDocuments : SalesOrderKpiSlice;
    clearedRefundDocuments   : SalesOrderKpiSlice;
    openShipmentDocuments    : SalesOrderKpiSlice;
    openRefundDocuments      : SalesOrderKpiSlice;
    asOf                     : Timestamp;
    calendarDate             : String;
    createdByUser            : String;
    filterDescription        : String;
  }

  /**
   * Amazon Payment Document (DG) KPI aggregates for the UI5 analytics dashboard.
   *
   * Base filter (API_GLACCOUNTLINEITEM/GLAccountLineItem):
   *   (PostingKey eq '11' or PostingKey eq '01')
   *   and Ledger eq '0L'
   *   and AccountingDocumentType eq 'DG'
   *   and AccountingDocCreatedByUser eq 'INF_AMZN_QS4'
   *   and PostingDate = calendarDate
   *
   * Open: ClearingDate, ClearingAccountingDocument empty, and
   * ClearingDocFiscalYear empty or 0; otherwise Cleared.
   *
   * KPIs:
   *   1. All matching DG line items — count + AmountInCompanyCodeCurrency
   *   2. Cleared — has clearing fields
   *   3. Open — clearing fields empty
   *
   * Example:
   *   GET /odata/v4/s4hana/getAmazonPaymentDocumentDgKpis(calendarDate='2026-09-16')
   */
  function getAmazonPaymentDocumentDgKpis(
    createdByUser : String,
    calendarDate  : String,
    documentType  : String,
    ledger        : String,
    postingKey    : String
  ) returns AmazonPaymentDocumentDgDashboard;

  type DashboardFilterDefaults {
    soldToParty         : String;
    createdByUser       : String;
    customerPoType      : String;
    salesOrderType      : String;
    creditMemoType      : String;
    paymentDocumentType : String;
    paymentLedger       : String;
    paymentPostingKeys  : String;
    dateDelayDays       : Integer;
  }

  /**
   * Returns default filter parameters configured in S/4HANA service for dashboard initialization.
   */
  function getDashboardFilterDefaults() returns DashboardFilterDefaults;

}

