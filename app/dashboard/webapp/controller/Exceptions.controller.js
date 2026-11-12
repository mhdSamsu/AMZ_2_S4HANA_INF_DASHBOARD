sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "sap/ui/core/format/NumberFormat",
  "sap/ui/core/format/DateFormat",
  "sap/m/MessageBox",
  "sap/m/MessageToast"
], (
  Controller,
  JSONModel,
  NumberFormat,
  DateFormat,
  MessageBox,
  MessageToast
) => {
  "use strict";

  const EXCEPTIONS_PATH = "/odata/v4/amazon-transactions/getAmazonS4Exceptions";
  const MARKETPLACE_ID = "ATVPDKIKX0DER";
  const TIMEZONE = "America/Los_Angeles";

  return Controller.extend("amz.dashboard.controller.Exceptions", {
    onInit() {
      this._amountFormat = NumberFormat.getFloatInstance({
        minFractionDigits: 2,
        maxFractionDigits: 2
      });
      this._intFormat = NumberFormat.getIntegerInstance({
        groupingEnabled: true
      });
      this._isoDateFormat = DateFormat.getDateInstance({
        pattern: "yyyy-MM-dd"
      });
      this.getView().setModel(
        new JSONModel({
          busy: false,
          error: "",
          filterDescription: "",
          categoryFilter: "ALL",
          matchedCount: 0,
          matchedDisplay: "0",
          amountMismatchCount: 0,
          amountMismatchDisplay: "0",
          missingOrderCount: 0,
          missingOrderDisplay: "0",
          missingRefundCount: 0,
          missingRefundDisplay: "0",
          visibleCountDisplay: "0 rows",
          hasVisibleRows: false,
          items: [],
          visibleItems: []
        }),
        "exceptions"
      );
      // Data is loaded when Go is clicked
    },

    onAfterRendering() {
      // Attach click delegates to summary chip cards so clicking anywhere on the card toggles the filter
      const chipMappings = [
        { id: "excChipMatched", fn: "onFilterMatched" },
        { id: "excChipAmountMismatch", fn: "onFilterAmountMismatch" },
        { id: "excChipMissingOrder", fn: "onFilterMissingOrder" },
        { id: "excChipMissingRefund", fn: "onFilterMissingRefund" },
        { id: "excChipBlockedOrder", fn: "onFilterBlockedOrder" },
        { id: "excChipBlockedRefund", fn: "onFilterBlockedRefund" }
      ];
      chipMappings.forEach((c) => {
        const ctrl = this.byId(c.id);
        if (ctrl && !ctrl._chipDelegateAttached) {
          ctrl._chipDelegateAttached = true;
          ctrl.addEventDelegate({
            onclick: (oEvent) => {
              if (oEvent.target && oEvent.target.closest && oEvent.target.closest(".amzChipFilterBtn")) {
                return;
              }
              this[c.fn]();
            }
          }, this);
        }
      });
    },

    onNavBack() {
      this.getOwnerComponent().getRouter().navTo("dashboard");
    },

    onGo() {
      this.loadExceptions();
    },

    onRefresh() {
      this.loadExceptions();
    },

    onCalendarDateChange(event) {
      if (!event.getParameter("valid")) {
        return;
      }
      // Date changed; data loaded on Go
    },

    onCategoryFilterChange() {
      this._applyCategoryFilter();
    },

    onExportExcel() {
      const model = this.getView().getModel("exceptions");
      const rows = model.getProperty("/visibleItems") || [];
      if (!rows.length) {
        MessageBox.information("There are no transaction rows to download.");
        return;
      }

      const kpi = this.getView().getModel("kpi");
      const calendarDate = this._toIsoDate(kpi.getProperty("/calendarDate"));
      const filter = model.getProperty("/categoryFilter") || "ALL";
      const filterSlug = filter === "ALL" ? "all" : String(filter).toLowerCase();
      const fileName = `Amazon_S4_Transactions_${calendarDate}_${filterSlug}.xlsx`;

      sap.ui.require(
        ["sap/ui/export/Spreadsheet", "sap/ui/export/library"],
        (Spreadsheet, exportLibrary) => {
          const EdmType = exportLibrary.EdmType;
          const spreadsheet = new Spreadsheet({
            workbook: {
              columns: this._excelColumns(EdmType),
              context: {
                sheetName: "Exceptions",
                title: "Amazon vs S/4 Exceptions",
                modifiedBy: "Amazon Interface Dashboard"
              }
            },
            dataSource: rows.map((r) => ({
              ...r,
              postedDate: this._formatPostedDatePst(r.postedDate),
              postedDatePst: this._formatPostedDatePst(r.postedDate)
            })),
            fileName,
            worker: false
          });
          spreadsheet
            .build()
            .then(() => {
              MessageToast.show(`Downloaded ${rows.length} row${rows.length === 1 ? "" : "s"}.`);
            })
            .catch((error) => {
              MessageBox.error(error?.message || "Excel download failed.");
            })
            .finally(() => {
              spreadsheet.destroy();
            });
        },
        () => {
          MessageBox.error("Excel export library could not be loaded.");
        }
      );
    },

    _excelColumns(EdmType) {
      return [
        { label: "Category", property: "categoryLabel", type: EdmType.String, width: 18 },
        { label: "Category code", property: "category", type: EdmType.String, width: 18 },
        { label: "Type", property: "transactionType", type: EdmType.String, width: 12 },
        { label: "Acct Type", property: "accountType", type: EdmType.String, width: 16 },
        { label: "Order ID", property: "orderId", type: EdmType.String, width: 22 },
        { label: "Amz document", property: "documentId", type: EdmType.String, width: 22 },
        { label: "Fin Event Group", property: "finEventGroup", type: EdmType.String, width: 24 },
        { label: "Settlement", property: "settlement", type: EdmType.String, width: 20 },
        { label: "Amz amt", property: "amazonAmount", type: EdmType.Number, scale: 2, width: 14 },
        { label: "SAP amt", property: "s4Amount", type: EdmType.Number, scale: 2, width: 14 },
        { label: "Currency", property: "currency", type: EdmType.String, width: 10 },
        { label: "SAP SD document", property: "s4Document", type: EdmType.String, width: 16 },
        { label: "SAP Payment document", property: "s4PaymentDocument", type: EdmType.String, width: 18 },
        { label: "SAP Document Date", property: "s4DocumentDate", type: EdmType.String, width: 18 },
        { label: "Deferred Date", property: "deferredDate", type: EdmType.String, width: 22 },
        { label: "Deferred Tx ID", property: "deferredTransactionId", type: EdmType.String, width: 22 },
        { label: "Status", property: "transactionStatus", type: EdmType.String, width: 12 },
        { label: "Posted date (PST)", property: "postedDate", type: EdmType.String, width: 24 },
        { label: "Transaction ID", property: "transactionId", type: EdmType.String, width: 22 }
      ];
    },

    async loadExceptions() {
      const kpi = this.getView().getModel("kpi");
      const model = this.getView().getModel("exceptions");
      const calendarDate = this._toIsoDate(kpi.getProperty("/calendarDate"));
      const params =
        `(calendarDate='${calendarDate}',` +
        `marketplaceId='${MARKETPLACE_ID}',` +
        `timezone='${TIMEZONE}')`;

      model.setProperty("/busy", true);
      model.setProperty("/error", "");

      try {
        const response = await fetch(`${EXCEPTIONS_PATH}${params}`, {
          method: "GET",
          headers: this._headers(),
          credentials: "same-origin"
        });
        if (!response.ok) {
          throw new Error(this._extractError(await response.text(), response.status));
        }
        const data = await response.json();
        const items = (data.items || []).map((row) => this._formatRow(row));
        const mismatch = Number(data.amountMismatchCount) || 0;
        const missingOrder = Number(data.missingOrderCount) || 0;
        const missingRefund = Number(data.missingRefundCount) || 0;
        const blockedOrder = Number(data.blockedOrderCount) || 0;
        const blockedRefund = Number(data.blockedRefundCount) || 0;
        const matched = Number(data.matchedCount) || items.filter((r) => r.category === "MATCHED").length;
        model.setProperty("/matchedCount", matched);
        model.setProperty("/matchedDisplay", this._intFormat.format(matched));
        model.setProperty("/amountMismatchCount", mismatch);
        model.setProperty("/amountMismatchDisplay", this._intFormat.format(mismatch));
        model.setProperty("/missingOrderCount", missingOrder);
        model.setProperty("/missingOrderDisplay", this._intFormat.format(missingOrder));
        model.setProperty("/missingRefundCount", missingRefund);
        model.setProperty("/missingRefundDisplay", this._intFormat.format(missingRefund));
        model.setProperty("/blockedOrderCount", blockedOrder);
        model.setProperty("/blockedOrderDisplay", this._intFormat.format(blockedOrder));
        model.setProperty("/blockedRefundCount", blockedRefund);
        model.setProperty("/blockedRefundDisplay", this._intFormat.format(blockedRefund));
        model.setProperty("/items", items);
        model.setProperty(
          "/filterDescription",
          `${calendarDate} · ${TIMEZONE} · ${MARKETPLACE_ID}`
        );
        this._applyCategoryFilter();
      } catch (error) {
        const message = error?.message || "Failed to load exceptions";
        model.setProperty("/error", message);
        MessageBox.error(message, { title: "Exceptions load failed" });
      } finally {
        model.setProperty("/busy", false);
      }
    },

    _applyCategoryFilter() {
      const model = this.getView().getModel("exceptions");
      const filter = model.getProperty("/categoryFilter") || "ALL";
      const items = model.getProperty("/items") || [];
      let visible = items;
      if (filter === "EXCEPTIONS_ONLY") {
        visible = items.filter((row) => row.category !== "MATCHED");
      } else if (filter !== "ALL") {
        visible = items.filter((row) => row.category === filter);
      }
      model.setProperty("/visibleItems", visible);
      model.setProperty("/hasVisibleRows", visible.length > 0);
      model.setProperty(
        "/visibleCountDisplay",
        `${this._intFormat.format(visible.length)} row${visible.length === 1 ? "" : "s"}`
      );

      // Active state flags for the KPI chips
      model.setProperty("/isMatchedActive", filter === "MATCHED");
      model.setProperty("/isMismatchActive", filter === "AMOUNT_MISMATCH");
      model.setProperty("/isMissingOrderActive", filter === "MISSING_ORDER");
      model.setProperty("/isMissingRefundActive", filter === "MISSING_REFUND");
      model.setProperty("/isBlockedOrderActive", filter === "BLOCKED_ORDER");
      model.setProperty("/isBlockedRefundActive", filter === "BLOCKED_REFUND");
    },

    _formatPostedDatePst(value) {
      if (!value) {
        return "";
      }
      try {
        const date = value instanceof Date ? value : new Date(value);
        if (Number.isNaN(date.getTime())) {
          return String(value);
        }
        const parts = Object.fromEntries(
          new Intl.DateTimeFormat("en-US", {
            timeZone: "America/Los_Angeles",
            hourCycle: "h23",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit"
          })
            .formatToParts(date)
            .filter((p) => p.type !== "literal")
            .map((p) => [p.type, p.value])
        );
        return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} PST`;
      } catch (e) {
        return String(value);
      }
    },

    _formatRow(row) {
      const amazonAmount = Number(row.amazonAmount) || 0;
      let s4Amount = Number(row.s4Amount) || 0;
      const type = String(row.transactionType || "").toUpperCase();
      const rawStatus = String(row.transactionStatus || "").trim();
      const statusNorm = rawStatus.toUpperCase().replace(/[-\s]/g, "_");
      const cat = String(row.category || "").toUpperCase();
      if ((type === "REFUND" || cat === "BLOCKED_REFUND" || cat === "MISSING_REFUND") && s4Amount !== 0) {
        s4Amount = -Math.abs(s4Amount);
      }
      const postedDatePst = this._formatPostedDatePst(row.postedDate);

      let categoryState = "None";
      if (cat === "AMOUNT_MISMATCH" || cat === "BLOCKED_ORDER" || cat === "BLOCKED_REFUND") {
        categoryState = "Warning";
      } else if (cat === "MISSING_ORDER" || cat === "MISSING_REFUND") {
        categoryState = "Error";
      } else if (cat === "MATCHED" || cat === "POSTED_IN_1809") {
        categoryState = "Success";
      }

      let statusFormatted = rawStatus || "—";
      let statusState = "Information";
      if (statusNorm === "RELEASED") {
        statusFormatted = "Released";
        statusState = "Success";
      } else if (statusNorm === "DEFERRED") {
        statusFormatted = "Deferred";
        statusState = "Information";
      } else if (statusNorm === "DEFERRED_RELEASED") {
        statusFormatted = "Deferred_Released";
        statusState = "Warning";
      }

      return {
        ...row,
        s4Amount,
        finEventGroup: row.finEventGroup || "",
        settlement: row.settlement || "",
        s4Document: row.s4Document || "",
        s4PaymentDocument: row.s4PaymentDocument || "",
        s4DocumentDate: row.s4DocumentDate || "",
        deferredDate: this._formatPostedDatePst(row.deferredDate) || row.deferredDate || "",
        deferredTransactionId: row.deferredTransactionId || "",
        transactionType: type,
        transactionStatus: statusFormatted,
        transactionStatusKey: statusNorm,
        status: statusFormatted,
        postedDatePst,
        postedDate: postedDatePst || row.postedDate || "",
        amazonAmountDisplay: this._amountFormat.format(amazonAmount),
        s4AmountDisplay: this._amountFormat.format(s4Amount),
        categoryState,
        statusState
      };
    },

    _headers() {
      const headers = { Accept: "application/json" };
      if (/^localhost$|^127\.0\.0\.1$/i.test(window.location.hostname)) {
        headers.Authorization = "Basic " + btoa("alice:alice");
      }
      return headers;
    },

    _toIsoDate(value) {
      if (!value) {
        return this._isoDateFormat.format(new Date());
      }
      if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) {
        return value.slice(0, 10);
      }
      const date = value instanceof Date ? value : new Date(value);
      if (Number.isNaN(date.getTime())) {
        return this._isoDateFormat.format(new Date());
      }
      return this._isoDateFormat.format(date);
    },

    onViewShippingAddress(event) {
      const oLink = event.getSource();
      const oCtx = oLink.getBindingContext("exceptions");
      if (!oCtx) {
        return;
      }
      const oRow = oCtx.getObject();
      const orderId = oRow?.orderId;
      if (!orderId) {
        return;
      }

      if (!this._shippingAddressCache) {
        this._shippingAddressCache = new Map();
      }

      const oPopover = this.byId("shippingAddressPopover");
      if (!oPopover) {
        return;
      }

      let oAddrModel = this.getView().getModel("addr");
      if (!oAddrModel) {
        oAddrModel = new JSONModel({
          orderId: "",
          loading: false,
          error: "",
          address: null
        });
        this.getView().setModel(oAddrModel, "addr");
      }

      oAddrModel.setData({
        orderId: orderId,
        loading: true,
        error: "",
        address: null,
        lastUpdateDatePst: ""
      });

      oPopover.openBy(oLink);

      const rowAddr = oRow.shippingAddress;
      const getRawDate = (obj) =>
        obj?.lastUpdatedTime ||
        obj?.LastUpdatedTime ||
        obj?.lastUpdateDate ||
        obj?.LastUpdateDate ||
        obj?.lastUpdatedDate ||
        obj?.LastUpdatedDate ||
        null;

      // Check row object or in-memory cache with full details
      if (rowAddr && (rowAddr.addressLine1 || rowAddr.lastUpdateDatePst || getRawDate(rowAddr))) {
        this._shippingAddressCache.set(orderId, rowAddr);
        const pst = rowAddr.lastUpdateDatePst || this._formatPostedDatePst(getRawDate(rowAddr)) || (oRow.postedDatePst || this._formatPostedDatePst(oRow.postedDate));
        rowAddr.lastUpdateDatePst = pst;
        oAddrModel.setProperty("/loading", false);
        oAddrModel.setProperty("/lastUpdateDatePst", pst);
        oAddrModel.setProperty("/address", rowAddr);
        return;
      }

      if (this._shippingAddressCache.has(orderId)) {
        const cached = this._shippingAddressCache.get(orderId);
        if (cached && (cached.addressLine1 || cached.lastUpdateDatePst || getRawDate(cached))) {
          const pst = cached.lastUpdateDatePst || this._formatPostedDatePst(getRawDate(cached)) || (oRow.postedDatePst || this._formatPostedDatePst(oRow.postedDate));
          cached.lastUpdateDatePst = pst;
          oAddrModel.setProperty("/loading", false);
          oAddrModel.setProperty("/lastUpdateDatePst", pst);
          oAddrModel.setProperty("/address", cached);
          return;
        }
      }

      // Pre-show partial address from row while fetching full details from SP-API
      if (rowAddr && (rowAddr.city || rowAddr.shippingAddressStatus)) {
        oAddrModel.setProperty("/address", rowAddr);
        if (oRow.postedDatePst || oRow.postedDate) {
          oAddrModel.setProperty("/lastUpdateDatePst", oRow.postedDatePst || this._formatPostedDatePst(oRow.postedDate));
        }
      }

      const headers = { Accept: "application/json" };
      if (/^localhost$|^127\.0\.0\.1$/i.test(window.location.hostname)) {
        headers.Authorization = "Basic " + btoa("alice:alice");
      }
      const url = `/odata/v4/amazon-transactions/getOrderShippingAddress(orderId='${encodeURIComponent(orderId)}')`;
      fetch(url, { method: "GET", headers, credentials: "same-origin" })
        .then(async (res) => {
          if (!res.ok) {
            throw new Error(this._extractError(await res.text(), res.status));
          }
          const data = await res.json();
          const address = data?.value !== undefined ? data.value : data;
          if (!address) {
            throw new Error("No shipping address returned for this order.");
          }
          const rawDate = getRawDate(address);
          const pst = address.lastUpdateDatePst || this._formatPostedDatePst(rawDate) || (oRow.postedDatePst || this._formatPostedDatePst(oRow.postedDate)) || "";
          address.lastUpdateDatePst = pst;
          this._shippingAddressCache.set(orderId, address);
          oRow.shippingAddress = address;
          oAddrModel.setProperty("/loading", false);
          oAddrModel.setProperty("/lastUpdateDatePst", pst);
          oAddrModel.setProperty("/address", address);
        })
        .catch((err) => {
          oAddrModel.setProperty("/loading", false);
          oAddrModel.setProperty("/error", err.message || "Failed to load shipping address");
        });
    },

    onCloseShippingAddressPopover() {
      const oPopover = this.byId("shippingAddressPopover");
      if (oPopover) {
        oPopover.close();
      }
    },

    onUserPress(oEvent) {
      const oControl = (oEvent && oEvent.getSource) ? oEvent.getSource() : this.byId("exceptionsUserAvatar");
      const oPopover = this.byId("userProfilePopover");
      if (oPopover) {
        if (oPopover.isOpen()) {
          oPopover.close();
        } else {
          oPopover.openBy(oControl);
        }
      }
    },

    onCloseUserProfilePopover() {
      const oPopover = this.byId("userProfilePopover");
      if (oPopover) {
        oPopover.close();
      }
    },

    onLogout() {
      const oPopover = this.byId("userProfilePopover");
      if (oPopover && oPopover.isOpen()) {
        oPopover.close();
      }

      MessageBox.confirm("Are you sure you want to log out of the Amazon Interface Dashboard?", {
        title: "Confirm Logout",
        icon: MessageBox.Icon.QUESTION,
        actions: ["Log Out", MessageBox.Action.CANCEL],
        emphasizedAction: "Log Out",
        onClose: (action) => {
          if (action === "Log Out") {
            this._executeLogout();
          }
        }
      });
    },

    _executeLogout() {
      try {
        sessionStorage.clear();
        localStorage.removeItem("amz_dashboard_preferences");
      } catch {
        // Ignore storage errors
      }

      const targetWindow = window.top || window;
      targetWindow.location.replace("/logout");
    },

    _extractError(body, status) {
      try {
        const json = JSON.parse(body);
        return (
          json?.error?.message ||
          json?.error?.code ||
          `HTTP ${status}`
        );
      } catch {
        return body?.slice(0, 180) || `HTTP ${status}`;
      }
    },

    onFilterMatched() { this._toggleCategoryFilter("MATCHED"); },
    onFilterAmountMismatch() { this._toggleCategoryFilter("AMOUNT_MISMATCH"); },
    onFilterMissingOrder() { this._toggleCategoryFilter("MISSING_ORDER"); },
    onFilterMissingRefund() { this._toggleCategoryFilter("MISSING_REFUND"); },
    onFilterBlockedOrder() { this._toggleCategoryFilter("BLOCKED_ORDER"); },
    onFilterBlockedRefund() { this._toggleCategoryFilter("BLOCKED_REFUND"); },

    _toggleCategoryFilter(catKey) {
      const model = this.getView().getModel("exceptions");
      if (!model) return;
      const current = model.getProperty("/categoryFilter");
      const next = current === catKey ? "ALL" : catKey;
      model.setProperty("/categoryFilter", next);
      this._applyCategoryFilter();

      const catLabels = {
        MATCHED: "Matched",
        POSTED_IN_1809: "Posted in 1809",
        AMOUNT_MISMATCH: "Amt Mismatch",
        MISSING_ORDER: "Missing Order",
        MISSING_REFUND: "Missing Refund",
        BLOCKED_ORDER: "Blocked Order (62)",
        BLOCKED_REFUND: "Blocked Refund (02)"
      };

      if (next === "ALL") {
        MessageToast.show("Filter cleared: Showing all records");
      } else {
        MessageToast.show(`Filtered: ${catLabels[catKey] || catKey}`);
      }
    }
  });
});
