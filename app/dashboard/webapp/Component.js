sap.ui.define([
  "sap/ui/core/UIComponent",
  "sap/ui/model/json/JSONModel",
  "sap/ui/Device"
], (UIComponent, JSONModel, Device) => {
  "use strict";

  const emptySlice = () => ({
    count: 0,
    totalAmount: 0,
    currency: "USD",
    amountDisplay: "—",
    countDisplay: "0"
  });

  return UIComponent.extend("amz.dashboard.Component", {
    metadata: {
      manifest: "json"
    },

    init() {
      UIComponent.prototype.init.apply(this, arguments);

      const deviceModel = new JSONModel(Device);
      deviceModel.setDefaultBindingMode("OneWay");
      this.setModel(deviceModel, "device");

      const kpiModel = new JSONModel({
        busy: false,
        error: "",
        filterDescription: "",
        cmFilterDescription: "",
        dgFilterDescription: "",
        soldToParty: "1222689",
        createdByUser: "INF_AMZN_QS4",
        calendarDate: null,
        // Shipment KBIs
        releasedShipment: emptySlice(),
        deferredShipment: emptySlice(),
        allOrders: emptySlice(),
        completedOrders: emptySlice(),
        openOrders: emptySlice(),
        deliveryBlocked: emptySlice(),
        salesOrderAmountMismatch: emptySlice(),
        soAmountMismatch: emptySlice(),
        missingSalesOrder: emptySlice(),
        shareBlocked: 0,
        shareOpen: 0,
        shareOther: 100,
        shareBlockedLabel: "0%",
        shareOpenLabel: "0%",
        shareOtherLabel: "100%",
        // Refund KBIs
        releasedRefund: emptySlice(),
        deferredRefund: emptySlice(),
        allCreditMemos: emptySlice(),
        completedCreditMemos: emptySlice(),
        openCreditMemos: emptySlice(),
        billingBlocked: emptySlice(),
        creditMemoAmountMismatch: emptySlice(),
        cmAmountMismatch: emptySlice(),
        missingCreditMemo: emptySlice(),
        cmShareBlocked: 0,
        cmShareOpen: 0,
        cmShareOther: 100,
        cmShareBlockedLabel: "0%",
        cmShareOpenLabel: "0%",
        cmShareOtherLabel: "100%",
        // Payment Document DG KBIs
        allDgDocuments: emptySlice(),
        clearedDgDocuments: emptySlice(),
        openDgDocuments: emptySlice(),
        dgShareClearedLabel: "0%",
        dgShareOpenLabel: "0%",
        dgShareOtherLabel: "100%"
      });
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      kpiModel.setProperty("/calendarDate", today);
      this.setModel(kpiModel, "kpi");

      const exceptionsModel = new JSONModel({
        busy: false,
        error: "",
        filterDescription: "",
        categoryFilter: "ALL",
        searchQuery: "",
        amountMismatchCount: 0,
        amountMismatchDisplay: "0",
        missingOrderCount: 0,
        missingOrderDisplay: "0",
        missingRefundCount: 0,
        missingRefundDisplay: "0",
        blockedOrderCount: 0,
        blockedOrderDisplay: "0",
        blockedRefundCount: 0,
        blockedRefundDisplay: "0",
        totalExceptionCount: 0,
        totalExceptionCountDisplay: "0",
        visibleCountDisplay: "0 rows",
        hasVisibleRows: false,
        subtotalAmazonAmount: 0,
        subtotalAmazonAmountDisplay: "0.00 USD",
        subtotalAmazonBadge: "Amazon: 0.00 USD",
        subtotalS4Amount: 0,
        subtotalS4AmountDisplay: "0.00 USD",
        subtotalSapBadge: "S/4: 0.00 USD",
        subtotalDiff: 0,
        subtotalDiffDisplay: "+0.00 USD",
        subtotalDiffBadge: "Variance: +0.00 USD",
        colFilter_category: "ALL",
        colFilter_type: "ALL",
        colFilter_orderId: "",
        colFilter_documentId: "",
        colFilter_postedDate: "",
        colFilter_finEventGroup: "",
        colFilter_settlement: "",
        colFilter_amazonAmount: "",
        colFilter_s4Amount: "",
        colFilter_s4Document: "",
        colFilter_s4DocumentDate: "",
        colFilter_status: "ALL",
        showColumnFilters: false,
        hasActiveFilters: false,
        hasActiveColFilters: false,
        activeFilterCount: 0,
        filterButtonText: "Filters",
        isMismatchActive: false,
        isMissingOrderActive: false,
        isMissingRefundActive: false,
        isBlockedOrderActive: false,
        isBlockedRefundActive: false,
        activeChips: [],
        noDataIcon: "sap-icon://accept",
        noDataTitle: "No exceptions found",
        noDataText: "No amount mismatch, missing document, or blocked transactions were returned for the selected date.",
        sortField: "",
        sortOrder: "asc",
        sortIcon_categoryLabel: "sap-icon://sort",
        sortIcon_transactionType: "sap-icon://sort",
        sortIcon_orderId: "sap-icon://sort",
        sortIcon_documentId: "sap-icon://sort",
        sortIcon_postedDate: "sap-icon://sort",
        sortIcon_finEventGroup: "sap-icon://sort",
        sortIcon_settlement: "sap-icon://sort",
        sortIcon_amazonAmount: "sap-icon://sort",
        sortIcon_s4Amount: "sap-icon://sort",
        sortIcon_s4Document: "sap-icon://sort",
        sortIcon_s4DocumentDate: "sap-icon://sort",
        sortIcon_transactionStatus: "sap-icon://sort",
        items: [],
        visibleItems: []
      });
      this.setModel(exceptionsModel, "exceptions");

      this.getRouter().initialize();
    }
  });
});
