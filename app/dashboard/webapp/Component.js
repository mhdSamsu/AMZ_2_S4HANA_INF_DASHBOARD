sap.ui.define([
  "sap/ui/core/UIComponent",
  "sap/ui/model/json/JSONModel",
  "sap/ui/Device"
], (UIComponent, JSONModel, Device) => {
  "use strict";

  const emptySlice = () => ({
    count: 0,
    totalAmount: 0,
    amazonAmount: 0,
    s4Amount: 0,
    difference: 0,
    currency: "USD",
    amountDisplay: "—",
    amazonAmountDisplay: "—",
    s4AmountDisplay: "—",
    differenceDisplay: "—",
    countDisplay: "0",
    isZero: true,
    isNonZero: false,
    isDiffZero: true,
    isDiffNonZero: false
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
        exceptionsBusy: false,
        error: "",
        connectionError: "",
        connectionStatus: {
          checking: false,
          allOk: true,
          amazonOk: true,
          s4Ok: true,
          amazonMsg: "",
          s4Msg: ""
        },
        filterDescription: "",
        cmFilterDescription: "",
        dgFilterDescription: "",
        // Default filter parameters (populated dynamically from backend)
        defaultSoldToParty: "1222689",
        defaultCreatedByUser: "INF_AMZN_QS4",
        defaultCustomerPoType: "AMZ",
        defaultSalesOrderType: "SO",
        defaultCreditMemoType: "ZCR",
        defaultPaymentDocumentType: "DG",
        defaultPaymentLedger: "0L",
        defaultPaymentPostingKeys: "11, 01",
        // Sales Order Runtime Filters
        soldToParty: "1222689",
        createdByUser: "INF_AMZN_QS4",
        customerPoType: "AMZ",
        salesOrderType: "SO",
        // Credit Memo Runtime Filters
        cmSoldToParty: "1222689",
        cmCreatedByUser: "INF_AMZN_QS4",
        cmCustomerPoType: "AMZ",
        creditMemoType: "ZCR",
        // Payment DG Runtime Filters
        dgCreatedByUser: "INF_AMZN_QS4",
        paymentDocumentType: "DG",
        paymentLedger: "0L",
        paymentPostingKeys: "11, 01",
        calendarDate: null,
        dateDelayDays: 2,
        // Shipment KBIs
        releasedShipment: emptySlice(),
        deferredShipment: emptySlice(),
        deferredReleasedShipment: emptySlice(),
        allOrders: emptySlice(),
        sapReleasedOrders: emptySlice(),
        sapDeferredOrders: emptySlice(),
        sapDeferredReleasedOrders: emptySlice(),
        completedOrders: emptySlice(),
        sapReleasedCompletedOrders: emptySlice(),
        sapDeferredCompletedOrders: emptySlice(),
        sapDeferredReleasedCompletedOrders: emptySlice(),
        openOrders: emptySlice(),
        sapReleasedOpenOrders: emptySlice(),
        sapDeferredOpenOrders: emptySlice(),
        sapDeferredReleasedOpenOrders: emptySlice(),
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
        deferredReleasedRefund: emptySlice(),
        allCreditMemos: emptySlice(),
        sapReleasedCreditMemos: emptySlice(),
        sapDeferredCreditMemos: emptySlice(),
        sapDeferredReleasedCreditMemos: emptySlice(),
        completedCreditMemos: emptySlice(),
        sapReleasedCompletedCreditMemos: emptySlice(),
        sapDeferredCompletedCreditMemos: emptySlice(),
        sapDeferredReleasedCompletedCreditMemos: emptySlice(),
        openCreditMemos: emptySlice(),
        sapReleasedOpenCreditMemos: emptySlice(),
        sapDeferredOpenCreditMemos: emptySlice(),
        sapDeferredReleasedOpenCreditMemos: emptySlice(),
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
        allShipmentDocuments: emptySlice(),
        allRefundDocuments: emptySlice(),
        clearedDgDocuments: emptySlice(),
        clearedShipmentDocuments: emptySlice(),
        clearedRefundDocuments: emptySlice(),
        openDgDocuments: emptySlice(),
        openShipmentDocuments: emptySlice(),
        openRefundDocuments: emptySlice(),
        dgShareClearedLabel: "0%",
        dgShareOpenLabel: "0%",
        dgShareOtherLabel: "100%"
      });

      let delayDays = 2;
      try {
        const urlParams = new URLSearchParams(window.location.search);
        const urlDelay = urlParams.get("dateDelay") ?? urlParams.get("delay");
        const manifestDelay = this.getManifestEntry("/sap.ui5/config/dateDelayDays");
        delayDays = Math.max(0, Number(urlDelay !== null && urlDelay !== undefined ? urlDelay : (manifestDelay ?? 2)));
      } catch {
        delayDays = 2;
      }

      const initialDate = new Date();
      initialDate.setDate(initialDate.getDate() - delayDays);
      initialDate.setHours(0, 0, 0, 0);
      kpiModel.setProperty("/calendarDate", initialDate);
      kpiModel.setProperty("/dateDelayDays", delayDays);
      this.setModel(kpiModel, "kpi");

      const exceptionsModel = new JSONModel({
        busy: false,
        error: "",
        filterDescription: "",
        categoryFilter: "ALL",
        searchQuery: "",
        matchedCount: 0,
        matchedDisplay: "0",
        isMatchedActive: false,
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
        subtotalAmazonBadge: "Amz: 0.00 USD",
        subtotalS4Amount: 0,
        subtotalS4AmountDisplay: "0.00 USD",
        subtotalSapBadge: "SAP: 0.00 USD",
        subtotalDiff: 0,
        subtotalDiffDisplay: "0.00 USD",
        subtotalDiffBadge: "Variance: 0.00 USD",
        isVarianceZero: true,
        isVarianceNonZero: false,
        colFilter_category: "ALL",
        colFilter_type: "ALL",
        colFilter_accountType: "ALL",
        colFilter_orderId: "",
        colFilter_documentId: "",
        colFilter_postedDate: "",
        colFilter_finEventGroup: "ALL",
        colFilter_settlement: "ALL",
        colFilter_amazonAmount: "",
        colFilter_s4Amount: "",
        colFilter_s4Document: "",
        colFilter_s4DocumentDate: "",
        colFilter_status: "ALL",
        availableAccountTypes: [{ key: "ALL", text: "All Acct Types" }],
        availableFinEventGroups: [{ key: "ALL", text: "All Event Groups" }],
        availableSettlements: [{ key: "ALL", text: "All Settlements" }],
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
        sortIcon_accountType: "sap-icon://sort",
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
        liveOrderIdQuery: "",
        isLiveOrderActive: false,
        activeLiveOrderId: "",
        items: [],
        visibleItems: []
      });
      this.setModel(exceptionsModel, "exceptions");

      const userModel = new JSONModel({
        displayName: "User",
        firstname: "",
        lastname: "",
        name: "",
        email: "",
        initials: "U",
        isLoggedIn: true
      });
      this.setModel(userModel, "user");
      this._loadCurrentUser(userModel);

      this.getRouter().initialize();
    },

    async _loadCurrentUser(userModel) {
      try {
        const res = await fetch("/user-api/currentUser", { credentials: "same-origin" });
        if (res.ok) {
          const data = await res.json();
          if (data) {
            const firstName = data.firstname || "";
            const lastName = data.lastname || "";
            let displayName = data.displayName || "";
            if (firstName || lastName) {
              displayName = `${firstName} ${lastName}`.trim();
            } else if (displayName) {
              displayName = displayName.replace(/\s*\([^)]+@[^)]+\)\s*$/, "").trim();
            }
            if (!displayName) {
              displayName = data.name || data.email || "User";
            }

            let initials = "U";
            if (firstName && lastName) {
              initials = (firstName[0] + lastName[0]).toUpperCase();
            } else if (displayName && displayName !== "User") {
              const cleanForInitials = displayName.replace(/[^a-zA-Z\s]/g, " ").trim();
              const parts = cleanForInitials.split(/\s+/).filter(Boolean);
              if (parts.length >= 2) {
                initials = (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
              } else if (parts.length === 1 && parts[0].length >= 2) {
                initials = parts[0].substring(0, 2).toUpperCase();
              } else {
                initials = displayName.substring(0, 2).toUpperCase();
              }
            }

            userModel.setData({
              firstname: firstName,
              lastname: lastName,
              displayName,
              name: data.name || displayName,
              email: data.email || "",
              initials,
              isLoggedIn: true
            });
          }
        }
      } catch {
        // Graceful fallback for local development or direct access without user-api
      }
    }
  });
});
