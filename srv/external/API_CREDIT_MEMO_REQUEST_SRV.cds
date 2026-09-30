/**
 * External S/4HANA Credit Memo Request (A2X) — API_CREDIT_MEMO_REQUEST_SRV
 * Mirrors SAP Business Accelerator Hub entity A_CreditMemoRequest (OData V2).
 * Destination path: /sap/opu/odata/sap/API_CREDIT_MEMO_REQUEST_SRV
 *
 * Full EDMX: https://api.sap.com/api/API_CREDIT_MEMO_REQUEST_SRV
 * Re-import when needed: cds import <edmx> --as cds --out srv/external
 */
@cds.external
service API_CREDIT_MEMO_REQUEST_SRV {

  /**
   * Credit memo request header — Accelerator Hub GET /A_CreditMemoRequest
   */
  @open
  @cds.persistence.skip
  entity A_CreditMemoRequest {
    key CreditMemoRequest          : String(10);
        CreditMemoRequestType      : String(4);
        SalesOrganization          : String(4);
        DistributionChannel        : String(2);
        OrganizationDivision       : String(2);
        SalesGroup                 : String(3);
        SalesOffice                : String(4);
        SalesDistrict              : String(6);
        SoldToParty                : String(10);
        PurchaseOrderByCustomer    : String(35);
        CustomerPurchaseOrderType  : String(4);
        CustomerPurchaseOrderDate  : Date;
        CreditMemoRequestDate      : Date;
        TransactionCurrency        : String(5);
        AccountingDocExternalReference : String(16);
        CustomerPaymentTerms       : String(4);
        CustomerAccountAssignmentGroup : String(2);
        PricingDate                : Date;
        BillingDocumentDate        : Date;
        TotalNetAmount             : Decimal(16, 3);
        OverallSDProcessStatus     : String(1);
        OverallSDDocumentRejectionSts : String(1);
        TotalBlockStatus           : String(1);
        HeaderBillingBlockReason   : String(2);
        SalesDocApprovalStatus     : String(1);
        ReferenceSDDocument        : String(10);
        ReferenceSDDocumentCategory : String(4);
        AssignmentReference        : String(18);
        CreationDate               : Date;
        /**
         * Kept for CAP metadata; stripped before S/4 when the backend rejects it.
         */
        CreationTime               : Time;
        LastChangeDateTime         : Timestamp;
        CreatedByUser              : String(12);
        LastChangeDate             : Date;
  }

}
