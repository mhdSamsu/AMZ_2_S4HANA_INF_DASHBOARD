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
   * CustomerPurchaseOrderDate and SalesOrderDate both equal the current date.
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
   * By default returns **today only** where CustomerPurchaseOrderDate and
   * CreditMemoRequestDate both equal the current date.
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

}
