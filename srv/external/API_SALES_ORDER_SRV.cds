/**
 * External S/4HANA Sales Order (A2X) — API_SALES_ORDER_SRV
 * Mirrors SAP Business Accelerator Hub entity A_SalesOrder (OData V2).
 * Destination path: /sap/opu/odata/sap/API_SALES_ORDER_SRV
 *
 * Full EDMX: https://api.sap.com/api/API_SALES_ORDER_SRV
 * Re-import when needed: cds import <edmx> --as cds --out srv/external
 */
@cds.external
service API_SALES_ORDER_SRV {

  /**
   * Sales order header — Accelerator Hub GET /A_SalesOrder
   */
  @open
  @cds.persistence.skip
  entity A_SalesOrder {
    key SalesOrder                 : String(10);
        SalesOrderType             : String(4);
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
        SalesOrderDate             : Date;
        TransactionCurrency        : String(5);
        AccountingDocExternalReference : String(16);
        CustomerPaymentTerms       : String(4);
        CustomerAccountAssignmentGroup : String(2);
        PricingDate                : Date;
        BillingDocumentDate        : Date;
        TotalNetAmount             : Decimal(16, 3);
        OverallSDProcessStatus     : String(1);
        OverallDeliveryStatus      : String(1);
        TotalBlockStatus           : String(1);
        OverallOrdReltdBillgStatus : String(1);
        DeliveryBlockReason        : String(2);
        HeaderBillingBlockReason   : String(2);
        SalesOrderApprovalReason   : String(4);
        CompleteDeliveryIsDefined  : Boolean;
        ShippingCondition          : String(2);
        IncotermsClassification    : String(3);
        IncotermsTransferLocation  : String(28);
        IncotermsLocation1         : String(70);
        IncotermsLocation2         : String(70);
        IncotermsVersion           : String(4);
        ReferenceSDDocument        : String(10);
        ReferenceSDDocumentCategory : String(4);
        AssignmentReference        : String(18);
        RequestedDeliveryDate      : Date;
        CreationDate               : Date;
        /**
         * Present in some Hub EDMX exports; this on-prem system rejects it in $select.
         * Kept for CAP metadata compatibility; stripped before calling S/4.
         */
        CreationTime               : Time;
        LastChangeDateTime         : Timestamp;
        CreatedByUser              : String(12);
        LastChangeDate             : Date;
  }

}
