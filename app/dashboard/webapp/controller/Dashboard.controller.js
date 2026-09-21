sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/core/format/NumberFormat",
  "sap/ui/core/format/DateFormat",
  "sap/m/MessageBox",
  "sap/m/MessageToast",
  "sap/m/HBox"
], (Controller, NumberFormat, DateFormat, MessageBox, MessageToast, HBox) => {
  "use strict";

  const SO_KPI_PATH = "/odata/v4/s4hana/getAmazonSalesOrderKpis";
  const CM_KPI_PATH = "/odata/v4/s4hana/getAmazonCreditMemoKpis";
  const DG_KPI_PATH = "/odata/v4/s4hana/getAmazonPaymentDocumentDgKpis";
  const EX_KPI_PATH = "/odata/v4/amazon-transactions/getAmazonS4ExceptionKpis";
  const EXCEPTIONS_PATH = "/odata/v4/amazon-transactions/getAmazonS4Exceptions";
  const MARKETPLACE_ID = "ATVPDKIKX0DER";
  const TIMEZONE = "America/Los_Angeles";

  return Controller.extend("amz.dashboard.controller.Dashboard", {
    onInit() {
      this._amountFormat = NumberFormat.getCurrencyInstance({
        currencyCode: false,
        decimals: 2
      });
      this._tableAmountFormat = NumberFormat.getFloatInstance({
        minFractionDigits: 2,
        maxFractionDigits: 2
      });
      this._intFormat = NumberFormat.getIntegerInstance({
        groupingEnabled: true
      });
      this._isoDateFormat = DateFormat.getDateInstance({
        pattern: "yyyy-MM-dd"
      });
      this.loadKpis();
    },

    onRefresh() {
      this.loadKpis();
    },

    onCalendarDateChange(event) {
      if (!event.getParameter("valid")) {
        return;
      }
      this.loadKpis();
    },

    onAfterRendering() {
      const oTabBar = this.byId("dashboardTabBar");
      if (oTabBar) {
        if (typeof oTabBar._calculateOverflow === "function") {
          oTabBar._calculateOverflow = function () {};
        }
        const oHeader = oTabBar.getAggregation("_header");
        if (oHeader && typeof oHeader._calculateOverflow === "function") {
          oHeader._calculateOverflow = function () {};
        }
      }
    },

    onTabSelect(event) {
      // Tab selection handler
    },

    async loadKpis() {
      const kpi = this.getView().getModel("kpi");
      const exceptionsModel = this.getView().getModel("exceptions");
      const soldToParty = kpi.getProperty("/soldToParty") || "1222689";
      const createdByUser = kpi.getProperty("/createdByUser") || "INF_AMZN_QS4";
      const calendarDate = this._toIsoDate(kpi.getProperty("/calendarDate"));
      const params =
        `(soldToParty='${String(soldToParty).replace(/'/g, "''")}',` +
        `createdByUser='${String(createdByUser).replace(/'/g, "''")}',` +
        `calendarDate='${calendarDate}')`;
      const dgParams =
        `(createdByUser='${String(createdByUser).replace(/'/g, "''")}',` +
        `calendarDate='${calendarDate}')`;
      const exParams =
        `(calendarDate='${calendarDate}',` +
        `marketplaceId='${MARKETPLACE_ID}',` +
        `timezone='${TIMEZONE}')`;

      kpi.setProperty("/busy", true);
      kpi.setProperty("/error", "");
      if (exceptionsModel) {
        exceptionsModel.setProperty("/busy", true);
        exceptionsModel.setProperty("/error", "");
      }

      try {
        const headers = this._kpiHeaders();
        const [soRes, cmRes, dgRes, exListRes] = await Promise.all([
          fetch(`${SO_KPI_PATH}${params}`, {
            method: "GET",
            headers,
            credentials: "same-origin"
          }),
          fetch(`${CM_KPI_PATH}${params}`, {
            method: "GET",
            headers,
            credentials: "same-origin"
          }),
          fetch(`${DG_KPI_PATH}${dgParams}`, {
            method: "GET",
            headers,
            credentials: "same-origin"
          }),
          fetch(`${EXCEPTIONS_PATH}${exParams}`, {
            method: "GET",
            headers,
            credentials: "same-origin"
          })
        ]);

        if (!soRes.ok) {
          throw new Error(this._extractError(await soRes.text(), soRes.status));
        }
        if (!cmRes.ok) {
          throw new Error(this._extractError(await cmRes.text(), cmRes.status));
        }
        if (!dgRes.ok) {
          throw new Error(this._extractError(await dgRes.text(), dgRes.status));
        }

        const soData = await soRes.json();
        const cmData = await cmRes.json();
        const dgData = await dgRes.json();
        this._applySalesOrderKpis(kpi, soData);
        this._applyCreditMemoKpis(kpi, cmData);
        this._applyPaymentDgKpis(kpi, dgData);

        if (exListRes.ok) {
          const exListData = await exListRes.json();
          this._applyExceptionKpis(kpi, exListData);
          if (exceptionsModel) {
            this._applyExceptionsData(exceptionsModel, exListData, calendarDate);
          }
        } else {
          this._applyExceptionKpis(kpi, {});
          if (exceptionsModel) {
            this._applyExceptionsData(exceptionsModel, { items: [] }, calendarDate);
          }
        }
      } catch (error) {
        const message = error?.message || "Failed to load KPIs";
        kpi.setProperty("/error", message);
        MessageBox.error(message, { title: "Dashboard load failed" });
      } finally {
        kpi.setProperty("/busy", false);
        if (exceptionsModel) {
          exceptionsModel.setProperty("/busy", false);
        }
      }
    },

    _kpiHeaders() {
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

    _applySalesOrderKpis(kpi, data) {
      const all = data.allOrders || {};
      const completed = data.completedOrders || {};
      const blocked = data.deliveryBlocked || {};
      const open = data.openOrders || {};

      kpi.setProperty("/allOrders", this._formatSlice(all));
      kpi.setProperty("/completedOrders", this._formatSlice(completed));
      kpi.setProperty("/deliveryBlocked", this._formatSlice(blocked));
      kpi.setProperty("/openOrders", this._formatSlice(open));
      kpi.setProperty("/soldToParty", data.soldToParty || kpi.getProperty("/soldToParty"));
      kpi.setProperty("/createdByUser", data.createdByUser || kpi.getProperty("/createdByUser"));
      if (data.calendarDate) {
        const parts = String(data.calendarDate).split("-").map(Number);
        if (parts.length === 3) {
          kpi.setProperty("/calendarDate", new Date(parts[0], parts[1] - 1, parts[2]));
        }
      }
      kpi.setProperty("/filterDescription", data.filterDescription || "");

      const shares = this._calcShares(all.count, blocked.count, open.count);
      kpi.setProperty("/shareBlockedLabel", shares.blockedLabel);
      kpi.setProperty("/shareOpenLabel", shares.openLabel);
      kpi.setProperty("/shareOtherLabel", shares.otherLabel);
      this._renderComposeBar(
        "composeBar",
        shares.barBlocked,
        shares.barOpen,
        shares.barOther
      );
    },

    _applyCreditMemoKpis(kpi, data) {
      const all = data.allCreditMemos || {};
      const completed = data.completedCreditMemos || {};
      const blocked = data.billingBlocked || {};
      const open = data.openCreditMemos || {};

      kpi.setProperty("/allCreditMemos", this._formatSlice(all));
      kpi.setProperty("/completedCreditMemos", this._formatSlice(completed));
      kpi.setProperty("/billingBlocked", this._formatSlice(blocked));
      kpi.setProperty("/openCreditMemos", this._formatSlice(open));
      kpi.setProperty("/cmFilterDescription", data.filterDescription || "");

      const shares = this._calcShares(all.count, blocked.count, open.count);
      kpi.setProperty("/cmShareBlockedLabel", shares.blockedLabel);
      kpi.setProperty("/cmShareOpenLabel", shares.openLabel);
      kpi.setProperty("/cmShareOtherLabel", shares.otherLabel);
      this._renderComposeBar(
        "cmComposeBar",
        shares.barBlocked,
        shares.barOpen,
        shares.barOther
      );
    },

    _applyPaymentDgKpis(kpi, data) {
      const all = data.allDocuments || {};
      const cleared = data.clearedDocuments || {};
      const open = data.openDocuments || {};

      kpi.setProperty("/allDgDocuments", this._formatSlice(all));
      kpi.setProperty("/clearedDgDocuments", this._formatSlice(cleared));
      kpi.setProperty("/openDgDocuments", this._formatSlice(open));
      kpi.setProperty("/dgFilterDescription", data.filterDescription || "");

      const shares = this._calcShares(all.count, cleared.count, open.count);
      kpi.setProperty("/dgShareClearedLabel", shares.blockedLabel);
      kpi.setProperty("/dgShareOpenLabel", shares.openLabel);
      kpi.setProperty("/dgShareOtherLabel", shares.otherLabel);
      this._renderComposeBar(
        "dgComposeBar",
        shares.barBlocked,
        shares.barOpen,
        shares.barOther
      );
    },

    _applyExceptionKpis(kpi, data) {
      // 8 slices for shipments & refunds
      kpi.setProperty("/releasedShipment", this._formatSlice(data.releasedShipment || {}));
      kpi.setProperty("/deferredShipment", this._formatSlice(data.deferredShipment || {}));
      kpi.setProperty("/salesOrderAmountMismatch", this._formatSlice(data.salesOrderAmountMismatch || {}));
      kpi.setProperty("/soAmountMismatch", this._formatSlice(data.salesOrderAmountMismatch || {}));
      kpi.setProperty("/missingSalesOrder", this._formatSlice(data.missingSalesOrder || {}));

      kpi.setProperty("/releasedRefund", this._formatSlice(data.releasedRefund || {}));
      kpi.setProperty("/deferredRefund", this._formatSlice(data.deferredRefund || {}));
      kpi.setProperty("/creditMemoAmountMismatch", this._formatSlice(data.creditMemoAmountMismatch || {}));
      kpi.setProperty("/cmAmountMismatch", this._formatSlice(data.creditMemoAmountMismatch || {}));
      kpi.setProperty("/missingCreditMemo", this._formatSlice(data.missingCreditMemo || {}));
    },

    _applyExceptionsData(model, data, calendarDate) {
      const items = (data.items || []).map((row) => this._formatExceptionRow(row));
      const mismatch = Number(data.amountMismatchCount) || 0;
      const missingOrder = Number(data.missingOrderCount) || 0;
      const missingRefund = Number(data.missingRefundCount) || 0;
      const blockedOrder = Number(data.blockedOrderCount) || 0;
      const blockedRefund = Number(data.blockedRefundCount) || 0;
      const totalExceptions = items.length;

      if (!model.getProperty("/colFilter_category")) {
        model.setProperty("/colFilter_category", "ALL");
      }
      if (!model.getProperty("/colFilter_type")) {
        model.setProperty("/colFilter_type", "ALL");
      }
      if (model.getProperty("/colFilter_orderId") === undefined) {
        model.setProperty("/colFilter_orderId", "");
      }
      if (model.getProperty("/colFilter_documentId") === undefined) {
        model.setProperty("/colFilter_documentId", "");
      }
      if (model.getProperty("/colFilter_postedDate") === undefined) {
        model.setProperty("/colFilter_postedDate", "");
      }
      if (model.getProperty("/colFilter_finEventGroup") === undefined) {
        model.setProperty("/colFilter_finEventGroup", "");
      }
      if (model.getProperty("/colFilter_settlement") === undefined) {
        model.setProperty("/colFilter_settlement", "");
      }
      if (model.getProperty("/colFilter_amazonAmount") === undefined) {
        model.setProperty("/colFilter_amazonAmount", "");
      }
      if (model.getProperty("/colFilter_s4Amount") === undefined) {
        model.setProperty("/colFilter_s4Amount", "");
      }
      if (model.getProperty("/colFilter_s4Document") === undefined) {
        model.setProperty("/colFilter_s4Document", "");
      }
      if (model.getProperty("/colFilter_s4DocumentDate") === undefined) {
        model.setProperty("/colFilter_s4DocumentDate", "");
      }
      if (!model.getProperty("/colFilter_status")) {
        model.setProperty("/colFilter_status", "ALL");
      }
      if (!model.getProperty("/sortField")) {
        model.setProperty("/sortField", "");
        model.setProperty("/sortOrder", "asc");
      }
      this._updateSortIcons(model, model.getProperty("/sortField") || "", model.getProperty("/sortOrder") || "asc");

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
      model.setProperty("/totalExceptionCount", totalExceptions);
      model.setProperty("/totalExceptionCountDisplay", this._intFormat.format(totalExceptions));
      model.setProperty("/items", items);
      model.setProperty(
        "/filterDescription",
        `${calendarDate} · ${TIMEZONE} · ${MARKETPLACE_ID}`
      );
      this._applyCategoryFilter();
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

    _formatExceptionRow(row) {
      const amazonAmount = Number(row.amazonAmount) || 0;
      const s4Amount = Number(row.s4Amount) || 0;
      const type = String(row.transactionType || "").toUpperCase();
      const rawStatus = String(row.transactionStatus || "").trim();
      const statusNorm = rawStatus.toUpperCase().replace(/[-\s]/g, "_");
      const category = String(row.category || "").toUpperCase();
      const postedDatePst = this._formatPostedDatePst(row.postedDate);

      let categoryState = "None";
      if (category === "AMOUNT_MISMATCH" || category === "BLOCKED_ORDER" || category === "BLOCKED_REFUND") {
        categoryState = "Warning";
      } else if (category === "MISSING_ORDER" || category === "MISSING_REFUND") {
        categoryState = "Error";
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
        transactionType: type,
        transactionStatus: statusFormatted,
        transactionStatusKey: statusNorm,
        status: statusFormatted,
        finEventGroup: row.finEventGroup || "",
        settlement: row.settlement || "",
        s4DocumentDate: row.s4DocumentDate || "",
        postedDatePst,
        postedDate: postedDatePst || row.postedDate || "",
        amazonAmountDisplay: this._amountFormat.format(amazonAmount),
        s4AmountDisplay: this._amountFormat.format(s4Amount),
        categoryState,
        statusState
      };
    },

    onColFilterChange() {
      this._applyCategoryFilter();
    },

    onCategoryFilterChange() {
      const model = this.getView().getModel("exceptions");
      if (model) {
        // Keep colFilter_category and categoryFilter in sync
        const cat = model.getProperty("/colFilter_category");
        model.setProperty("/categoryFilter", cat);
      }
      this._applyCategoryFilter();
    },

    onToggleColumnFilters() {
      const model = this.getView().getModel("exceptions");
      if (!model) return;
      const current = !!model.getProperty("/showColumnFilters");
      model.setProperty("/showColumnFilters", !current);
    },

    onSearchExceptions(event) {
      const query = (event.getParameter("query") || event.getParameter("newValue") || "").trim().toLowerCase();
      const model = this.getView().getModel("exceptions");
      if (model) {
        model.setProperty("/searchQuery", query);
        this._applyCategoryFilter();
      }
    },

    onRemoveFilterChip(event) {
      const customData = event.getSource().getCustomData();
      const keyItem = customData && customData.find((cd) => cd.getKey() === "filterKey");
      const key = keyItem ? keyItem.getValue() : null;
      const model = this.getView().getModel("exceptions");
      if (!model || !key) return;

      switch (key) {
        case "query":
          model.setProperty("/searchQuery", "");
          break;
        case "category":
          model.setProperty("/colFilter_category", "ALL");
          model.setProperty("/categoryFilter", "ALL");
          break;
        case "type":
          model.setProperty("/colFilter_type", "ALL");
          break;
        case "orderId":
          model.setProperty("/colFilter_orderId", "");
          break;
        case "documentId":
          model.setProperty("/colFilter_documentId", "");
          break;
        case "postedDate":
          model.setProperty("/colFilter_postedDate", "");
          break;
        case "finEventGroup":
          model.setProperty("/colFilter_finEventGroup", "");
          break;
        case "settlement":
          model.setProperty("/colFilter_settlement", "");
          break;
        case "amazonAmount":
          model.setProperty("/colFilter_amazonAmount", "");
          break;
        case "s4Amount":
          model.setProperty("/colFilter_s4Amount", "");
          break;
        case "s4Document":
          model.setProperty("/colFilter_s4Document", "");
          break;
        case "s4DocumentDate":
          model.setProperty("/colFilter_s4DocumentDate", "");
          break;
        case "status":
          model.setProperty("/colFilter_status", "ALL");
          break;
      }
      this._applyCategoryFilter();
    },

    _applyCategoryFilter() {
      const model = this.getView().getModel("exceptions");
      if (!model) return;

      const colCat = model.getProperty("/colFilter_category") || "ALL";
      const colType = model.getProperty("/colFilter_type") || "ALL";
      const colOrderId = (model.getProperty("/colFilter_orderId") || "").trim().toLowerCase();
      const colDocId = (model.getProperty("/colFilter_documentId") || "").trim().toLowerCase();
      const colPostedDate = (model.getProperty("/colFilter_postedDate") || "").trim().toLowerCase();
      const colFinEventGroup = (model.getProperty("/colFilter_finEventGroup") || "").trim().toLowerCase();
      const colSettlement = (model.getProperty("/colFilter_settlement") || "").trim().toLowerCase();
      const colAmzAmount = (model.getProperty("/colFilter_amazonAmount") || "").trim();
      const colS4Amount = (model.getProperty("/colFilter_s4Amount") || "").trim();
      const colS4Doc = (model.getProperty("/colFilter_s4Document") || "").trim().toLowerCase();
      const colS4DocDate = (model.getProperty("/colFilter_s4DocumentDate") || "").trim().toLowerCase();
      const colStatus = model.getProperty("/colFilter_status") || "ALL";
      const query = (model.getProperty("/searchQuery") || "").trim().toLowerCase();
      const items = model.getProperty("/items") || [];

      let visible = items;

      // 1. Column Category filter
      if (colCat !== "ALL") {
        visible = visible.filter((row) => row.category === colCat);
      }

      // 2. Column Type filter
      if (colType !== "ALL") {
        visible = visible.filter(
          (row) => String(row.transactionType || "").toUpperCase() === colType
        );
      }

      // 3. Column Order ID filter
      if (colOrderId) {
        visible = visible.filter((row) =>
          String(row.orderId || "").toLowerCase().includes(colOrderId)
        );
      }

      // 4. Column Amazon Document filter
      if (colDocId) {
        visible = visible.filter((row) =>
          String(row.documentId || "").toLowerCase().includes(colDocId)
        );
      }

      // 4a. Column Posted Date (PST) filter
      if (colPostedDate) {
        visible = visible.filter((row) =>
          String(row.postedDatePst || row.postedDate || "").toLowerCase().includes(colPostedDate)
        );
      }

      // 4b. Column FinEVENTGroup filter
      if (colFinEventGroup) {
        visible = visible.filter((row) =>
          String(row.finEventGroup || "").toLowerCase().includes(colFinEventGroup)
        );
      }

      // 4c. Column Settlement filter
      if (colSettlement) {
        visible = visible.filter((row) =>
          String(row.settlement || "").toLowerCase().includes(colSettlement)
        );
      }

      // 5. Column Amazon Amount filter (minimum amount)
      if (colAmzAmount) {
        const num = parseFloat(colAmzAmount.replace(/[^0-9.-]+/g, ""));
        if (!isNaN(num)) {
          visible = visible.filter((row) => Number(row.amazonAmount) >= num);
        }
      }

      // 6. Column S/4 Amount filter (minimum amount)
      if (colS4Amount) {
        const num = parseFloat(colS4Amount.replace(/[^0-9.-]+/g, ""));
        if (!isNaN(num)) {
          visible = visible.filter((row) => Number(row.s4Amount) >= num);
        }
      }

      // 7. Column S/4 Document filter
      if (colS4Doc) {
        visible = visible.filter((row) =>
          String(row.s4Document || "").toLowerCase().includes(colS4Doc)
        );
      }

      // 7b. Column SAP Document Date filter
      if (colS4DocDate) {
        visible = visible.filter((row) =>
          String(row.s4DocumentDate || "").toLowerCase().includes(colS4DocDate)
        );
      }

      // 8. Column Status filter
      if (colStatus !== "ALL") {
        visible = visible.filter((row) => {
          const s = String(row.transactionStatusKey || row.transactionStatus || "").toUpperCase().replace(/[-\s]/g, "_");
          return s === colStatus || s === String(colStatus).toUpperCase();
        });
      }

      // 9. Global Search Query
      if (query) {
        visible = visible.filter((row) =>
          String(row.orderId || "").toLowerCase().includes(query) ||
          String(row.documentId || "").toLowerCase().includes(query) ||
          String(row.postedDatePst || row.postedDate || "").toLowerCase().includes(query) ||
          String(row.finEventGroup || "").toLowerCase().includes(query) ||
          String(row.settlement || "").toLowerCase().includes(query) ||
          String(row.s4Document || "").toLowerCase().includes(query) ||
          String(row.s4DocumentDate || "").toLowerCase().includes(query) ||
          String(row.categoryLabel || "").toLowerCase().includes(query) ||
          String(row.transactionStatus || "").toLowerCase().includes(query) ||
          String(row.transactionStatus || "").toLowerCase().replace(/_/g, " ").includes(query) ||
          String(row.transactionType || "").toLowerCase().includes(query) ||
          String(row.transactionId || "").toLowerCase().includes(query)
        );
      }

      // 10. Active filter indicators and chips
      const hasCatFilter = colCat !== "ALL";
      const hasTypeFilter = colType !== "ALL";
      const hasOrderIdFilter = !!colOrderId;
      const hasDocIdFilter = !!colDocId;
      const hasPostedDateFilter = !!colPostedDate;
      const hasFinEventGroupFilter = !!colFinEventGroup;
      const hasSettlementFilter = !!colSettlement;
      const hasAmzAmountFilter = !!colAmzAmount;
      const hasS4AmountFilter = !!colS4Amount;
      const hasS4DocFilter = !!colS4Doc;
      const hasS4DocDateFilter = !!colS4DocDate;
      const hasStatusFilter = colStatus !== "ALL";
      const hasQueryFilter = !!query;

      let colFilterCount = 0;
      if (hasTypeFilter) colFilterCount++;
      if (hasOrderIdFilter) colFilterCount++;
      if (hasDocIdFilter) colFilterCount++;
      if (hasPostedDateFilter) colFilterCount++;
      if (hasFinEventGroupFilter) colFilterCount++;
      if (hasSettlementFilter) colFilterCount++;
      if (hasAmzAmountFilter) colFilterCount++;
      if (hasS4AmountFilter) colFilterCount++;
      if (hasS4DocFilter) colFilterCount++;
      if (hasS4DocDateFilter) colFilterCount++;
      if (hasStatusFilter) colFilterCount++;

      const totalActiveFilterCount = colFilterCount + (hasCatFilter ? 1 : 0) + (hasQueryFilter ? 1 : 0);
      const hasActiveFilters = totalActiveFilterCount > 0;
      const hasActiveColFilters = colFilterCount > 0;

      model.setProperty("/hasActiveFilters", hasActiveFilters);
      model.setProperty("/hasActiveColFilters", hasActiveColFilters);
      model.setProperty("/activeFilterCount", totalActiveFilterCount);
      model.setProperty("/filterButtonText", colFilterCount > 0 ? `Filters (${colFilterCount})` : "Filters");

      // Active state flags for the 5 KPI chips
      model.setProperty("/isMismatchActive", colCat === "AMOUNT_MISMATCH");
      model.setProperty("/isMissingOrderActive", colCat === "MISSING_ORDER");
      model.setProperty("/isMissingRefundActive", colCat === "MISSING_REFUND");
      model.setProperty("/isBlockedOrderActive", colCat === "BLOCKED_ORDER");
      model.setProperty("/isBlockedRefundActive", colCat === "BLOCKED_REFUND");

      // Build active filter chips
      const activeChips = [];
      if (hasQueryFilter) {
        activeChips.push({ filterKey: "query", label: `Search: "${query}"` });
      }
      if (hasCatFilter) {
        const catLabels = {
          AMOUNT_MISMATCH: "Amount Mismatch",
          MISSING_ORDER: "Missing Order",
          MISSING_REFUND: "Missing Refund",
          BLOCKED_ORDER: "Blocked Order (62)",
          BLOCKED_REFUND: "Blocked Refund (02)"
        };
        activeChips.push({ filterKey: "category", label: `Category: ${catLabels[colCat] || colCat}` });
      }
      if (hasTypeFilter) {
        activeChips.push({ filterKey: "type", label: `Type: ${colType}` });
      }
      if (hasOrderIdFilter) {
        activeChips.push({ filterKey: "orderId", label: `Order ID: ${colOrderId}` });
      }
      if (hasDocIdFilter) {
        activeChips.push({ filterKey: "documentId", label: `Amazon Doc: ${colDocId}` });
      }
      if (hasPostedDateFilter) {
        activeChips.push({ filterKey: "postedDate", label: `Posted Date: ${colPostedDate}` });
      }
      if (hasFinEventGroupFilter) {
        activeChips.push({ filterKey: "finEventGroup", label: `FinEVENTGroup: ${colFinEventGroup}` });
      }
      if (hasSettlementFilter) {
        activeChips.push({ filterKey: "settlement", label: `Settlement: ${colSettlement}` });
      }
      if (hasAmzAmountFilter) {
        activeChips.push({ filterKey: "amazonAmount", label: `Min Amazon: $${colAmzAmount}` });
      }
      if (hasS4AmountFilter) {
        activeChips.push({ filterKey: "s4Amount", label: `Min S/4: $${colS4Amount}` });
      }
      if (hasS4DocFilter) {
        activeChips.push({ filterKey: "s4Document", label: `S/4 Doc: ${colS4Doc}` });
      }
      if (hasS4DocDateFilter) {
        activeChips.push({ filterKey: "s4DocumentDate", label: `SAP Doc Date: ${colS4DocDate}` });
      }
      if (hasStatusFilter) {
        let statusLabel = colStatus;
        if (colStatus === "RELEASED") statusLabel = "Released";
        else if (colStatus === "DEFERRED") statusLabel = "Deferred";
        else if (colStatus === "DEFERRED_RELEASED") statusLabel = "Deferred_Released";
        activeChips.push({ filterKey: "status", label: `Status: ${statusLabel}` });
      }
      model.setProperty("/activeChips", activeChips);

      // Contextual empty state
      if (items.length === 0) {
        model.setProperty("/noDataIcon", "sap-icon://accept");
        model.setProperty("/noDataTitle", "No exceptions found");
        model.setProperty(
          "/noDataText",
          "No amount mismatch, missing document, or blocked transactions were returned for the selected date."
        );
      } else if (visible.length === 0) {
        model.setProperty("/noDataIcon", "sap-icon://filter");
        model.setProperty("/noDataTitle", "No records match active filters");
        model.setProperty(
          "/noDataText",
          "No exception records match your current search and filter criteria."
        );
      }

      // 11. Sort logic
      const sortField = model.getProperty("/sortField");
      const sortOrder = model.getProperty("/sortOrder") || "asc";
      if (sortField) {
        visible = [...visible].sort((a, b) => {
          let valA = a[sortField];
          let valB = b[sortField];
          if (typeof valA === "number" || typeof valB === "number" || sortField === "amazonAmount" || sortField === "s4Amount") {
            valA = Number(valA) || 0;
            valB = Number(valB) || 0;
            return sortOrder === "asc" ? valA - valB : valB - valA;
          }
          valA = String(valA || "").toLowerCase();
          valB = String(valB || "").toLowerCase();
          return sortOrder === "asc" ? valA.localeCompare(valB) : valB.localeCompare(valA);
        });
      }

      // 12. Calculate Subtotal Amounts for visible rows
      let subtotalAmz = 0;
      let subtotalS4 = 0;
      visible.forEach((r) => {
        subtotalAmz += Number(r.amazonAmount) || 0;
        subtotalS4 += Number(r.s4Amount) || 0;
      });
      const diff = subtotalAmz - subtotalS4;

      model.setProperty("/subtotalAmazonAmount", subtotalAmz);
      model.setProperty("/subtotalAmazonAmountDisplay", `${this._amountFormat.format(subtotalAmz)} USD`);
      model.setProperty("/subtotalAmazonBadge", `Amazon: ${this._amountFormat.format(subtotalAmz)} USD`);
      model.setProperty("/subtotalS4Amount", subtotalS4);
      model.setProperty("/subtotalS4AmountDisplay", `${this._amountFormat.format(subtotalS4)} USD`);
      model.setProperty("/subtotalSapBadge", `S/4: ${this._amountFormat.format(subtotalS4)} USD`);
      model.setProperty("/subtotalDiff", diff);
      model.setProperty(
        "/subtotalDiffDisplay",
        `${diff >= 0 ? "+" : ""}${this._amountFormat.format(diff)} USD`
      );
      model.setProperty(
        "/subtotalDiffBadge",
        `Variance: ${diff >= 0 ? "+" : ""}${this._amountFormat.format(diff)} USD`
      );

      model.setProperty("/visibleItems", visible);
      model.setProperty("/hasVisibleRows", visible.length > 0);
      model.setProperty(
        "/visibleCountDisplay",
        `${this._intFormat.format(visible.length)} row${visible.length === 1 ? "" : "s"}`
      );
    },

    onSort(field) {
      const model = this.getView().getModel("exceptions");
      if (!model) return;
      const currentField = model.getProperty("/sortField");
      const currentOrder = model.getProperty("/sortOrder") || "asc";

      let nextOrder = "asc";
      if (currentField === field) {
        nextOrder = currentOrder === "asc" ? "desc" : "asc";
      }

      model.setProperty("/sortField", field);
      model.setProperty("/sortOrder", nextOrder);
      this._updateSortIcons(model, field, nextOrder);
      this._applyCategoryFilter();

      const labelMap = {
        categoryLabel: "Category",
        transactionType: "Type",
        orderId: "Order ID",
        documentId: "Amazon Document",
        postedDate: "Posted Date (PST)",
        finEventGroup: "FinEVENTGroup",
        settlement: "Settlement",
        amazonAmount: "Amazon Amount",
        s4Amount: "S/4 Amount",
        s4Document: "S/4 Document",
        s4DocumentDate: "SAP Document Date",
        transactionStatus: "Status"
      };
      MessageToast.show(
        `Sorted by ${labelMap[field] || field} (${nextOrder === "asc" ? "Ascending" : "Descending"})`
      );
    },

    _updateSortIcons(model, activeField, order) {
      const fields = [
        "categoryLabel",
        "transactionType",
        "orderId",
        "documentId",
        "postedDate",
        "finEventGroup",
        "settlement",
        "amazonAmount",
        "s4Amount",
        "s4Document",
        "s4DocumentDate",
        "transactionStatus"
      ];
      fields.forEach((f) => {
        if (f === activeField) {
          model.setProperty(
            `/sortIcon_${f}`,
            order === "asc" ? "sap-icon://sort-ascending" : "sap-icon://sort-descending"
          );
        } else {
          model.setProperty(`/sortIcon_${f}`, "sap-icon://sort");
        }
      });
    },

    onSortCategory() { this.onSort("categoryLabel"); },
    onSortType() { this.onSort("transactionType"); },
    onSortOrderId() { this.onSort("orderId"); },
    onSortDocumentId() { this.onSort("documentId"); },
    onSortPostedDate() { this.onSort("postedDate"); },
    onSortFinEventGroup() { this.onSort("finEventGroup"); },
    onSortSettlement() { this.onSort("settlement"); },
    onSortAmazonAmount() { this.onSort("amazonAmount"); },
    onSortS4Amount() { this.onSort("s4Amount"); },
    onSortS4Document() { this.onSort("s4Document"); },
    onSortS4DocumentDate() { this.onSort("s4DocumentDate"); },
    onSortStatus() { this.onSort("transactionStatus"); },

    onSortAmazonAmountDesc() {
      const model = this.getView().getModel("exceptions");
      if (!model) return;
      model.setProperty("/sortField", "amazonAmount");
      model.setProperty("/sortOrder", "desc");
      this._updateSortIcons(model, "amazonAmount", "desc");
      this._applyCategoryFilter();
      MessageToast.show("Sorted: Amazon Amount (High → Low)");
    },

    onSortAmazonAmountAsc() {
      const model = this.getView().getModel("exceptions");
      if (!model) return;
      model.setProperty("/sortField", "amazonAmount");
      model.setProperty("/sortOrder", "asc");
      this._updateSortIcons(model, "amazonAmount", "asc");
      this._applyCategoryFilter();
      MessageToast.show("Sorted: Amazon Amount (Low → High)");
    },

    onSortS4AmountDesc() {
      const model = this.getView().getModel("exceptions");
      if (!model) return;
      model.setProperty("/sortField", "s4Amount");
      model.setProperty("/sortOrder", "desc");
      this._updateSortIcons(model, "s4Amount", "desc");
      this._applyCategoryFilter();
      MessageToast.show("Sorted: S/4 Amount (High → Low)");
    },

    onSortOrderIdAsc() {
      const model = this.getView().getModel("exceptions");
      if (!model) return;
      model.setProperty("/sortField", "orderId");
      model.setProperty("/sortOrder", "asc");
      this._updateSortIcons(model, "orderId", "asc");
      this._applyCategoryFilter();
      MessageToast.show("Sorted: Order ID (A → Z)");
    },

    onResetSort() {
      const model = this.getView().getModel("exceptions");
      if (!model) return;
      model.setProperty("/sortField", "");
      model.setProperty("/sortOrder", "asc");
      this._updateSortIcons(model, "", "asc");
      this._applyCategoryFilter();
      MessageToast.show("Sort reset to default");
    },

    onResetAllFilters() {
      const model = this.getView().getModel("exceptions");
      if (!model) return;
      model.setProperty("/colFilter_category", "ALL");
      model.setProperty("/categoryFilter", "ALL");
      model.setProperty("/colFilter_type", "ALL");
      model.setProperty("/colFilter_orderId", "");
      model.setProperty("/colFilter_documentId", "");
      model.setProperty("/colFilter_postedDate", "");
      model.setProperty("/colFilter_finEventGroup", "");
      model.setProperty("/colFilter_settlement", "");
      model.setProperty("/colFilter_amazonAmount", "");
      model.setProperty("/colFilter_s4Amount", "");
      model.setProperty("/colFilter_s4Document", "");
      model.setProperty("/colFilter_s4DocumentDate", "");
      model.setProperty("/colFilter_status", "ALL");
      model.setProperty("/searchQuery", "");
      model.setProperty("/sortField", "");
      model.setProperty("/sortOrder", "asc");
      this._updateSortIcons(model, "", "asc");
      this._applyCategoryFilter();
      MessageToast.show("All filters and sorting reset");
    },

    async onGlobalExportAll() {
      const kpi = this.getView().getModel("kpi");
      const exceptionsModel = this.getView().getModel("exceptions");
      const calendarDate = this._toIsoDate(kpi?.getProperty("/calendarDate"));
      const fileName = `Amazon_Interface_Report_${calendarDate}.xlsx`;

      const summaryRows = this._buildKpiSummaryRows(kpi);
      const exItems = (exceptionsModel?.getProperty("/items") || []).map((row) => ({
        "Category": row.categoryLabel || row.category || "",
        "Category Code": row.category || "",
        "Type": row.transactionType || "",
        "Order ID": row.orderId || "",
        "Amazon Document": row.documentId || "",
        "FinEVENTGroup": row.finEventGroup || "",
        "Settlement": row.settlement || "",
        "Amazon Amount": row.amazonAmount !== null && row.amazonAmount !== undefined ? Number(row.amazonAmount) : null,
        "S/4 Amount": row.s4Amount !== null && row.s4Amount !== undefined ? Number(row.s4Amount) : null,
        "Currency": row.currency || "USD",
        "S/4 Document": row.s4Document || "",
        "SAP Document Date": row.s4DocumentDate || "",
        "Status": row.transactionStatus || "",
        "Posted Date (PST)": this._formatPostedDatePst(row.postedDate),
        "Transaction ID": row.transactionId || ""
      }));

      try {
        const XLSX = await this._loadXlsx();
        const wb = XLSX.utils.book_new();

        // Sheet 1: Dashboard summary
        const wsSummary = XLSX.utils.json_to_sheet(summaryRows);
        this._autoFitColumns(wsSummary, summaryRows);
        XLSX.utils.book_append_sheet(wb, wsSummary, "Dashboard summary");

        // Sheet 2: Exceptions
        const wsExceptions = XLSX.utils.json_to_sheet(exItems);
        this._autoFitColumns(wsExceptions, exItems);
        XLSX.utils.book_append_sheet(wb, wsExceptions, "Exceptions");

        XLSX.writeFile(wb, fileName);
        MessageToast.show(
          `Exported Excel with 2 sheets: 'Dashboard summary' (${summaryRows.length} KBIs) & 'Exceptions' (${exItems.length} records).`
        );
      } catch (error) {
        this._fallbackSpreadsheetExport(summaryRows, exItems, fileName);
      }
    },

    async onGlobalExportKpis() {
      const kpi = this.getView().getModel("kpi");
      const calendarDate = this._toIsoDate(kpi?.getProperty("/calendarDate"));
      const fileName = `Amazon_KBIs_Summary_${calendarDate}.xlsx`;
      const summaryRows = this._buildKpiSummaryRows(kpi);

      try {
        const XLSX = await this._loadXlsx();
        const wb = XLSX.utils.book_new();
        const wsSummary = XLSX.utils.json_to_sheet(summaryRows);
        this._autoFitColumns(wsSummary, summaryRows);
        XLSX.utils.book_append_sheet(wb, wsSummary, "Dashboard summary");
        XLSX.writeFile(wb, fileName);
        MessageToast.show(`Downloaded ${summaryRows.length} KBI summary metrics.`);
      } catch (error) {
        this._fallbackKpiExport(summaryRows, fileName);
      }
    },

    async onGlobalExportExceptions() {
      const model = this.getView().getModel("exceptions");
      const rawRows = model?.getProperty("/items") || [];
      if (!rawRows.length) {
        MessageBox.information("There are no exception records to download.");
        return;
      }

      const kpi = this.getView().getModel("kpi");
      const calendarDate = this._toIsoDate(kpi?.getProperty("/calendarDate"));
      const fileName = `Amazon_S4_Exceptions_${calendarDate}.xlsx`;

      const exItems = rawRows.map((row) => ({
        "Category": row.categoryLabel || row.category || "",
        "Category Code": row.category || "",
        "Type": row.transactionType || "",
        "Order ID": row.orderId || "",
        "Amazon Document": row.documentId || "",
        "FinEVENTGroup": row.finEventGroup || "",
        "Settlement": row.settlement || "",
        "Amazon Amount": row.amazonAmount !== null && row.amazonAmount !== undefined ? Number(row.amazonAmount) : null,
        "S/4 Amount": row.s4Amount !== null && row.s4Amount !== undefined ? Number(row.s4Amount) : null,
        "Currency": row.currency || "USD",
        "S/4 Document": row.s4Document || "",
        "SAP Document Date": row.s4DocumentDate || "",
        "Status": row.transactionStatus || "",
        "Posted Date (PST)": this._formatPostedDatePst(row.postedDate),
        "Transaction ID": row.transactionId || ""
      }));

      try {
        const XLSX = await this._loadXlsx();
        const wb = XLSX.utils.book_new();
        const wsExceptions = XLSX.utils.json_to_sheet(exItems);
        this._autoFitColumns(wsExceptions, exItems);
        XLSX.utils.book_append_sheet(wb, wsExceptions, "Exceptions");
        XLSX.writeFile(wb, fileName);
        MessageToast.show(`Downloaded ${exItems.length} exception row${exItems.length === 1 ? "" : "s"}.`);
      } catch (error) {
        this._fallbackExceptionExport(rawRows, fileName);
      }
    },

    async onExportExcel() {
      const model = this.getView().getModel("exceptions");
      const rawRows = model?.getProperty("/visibleItems") || [];
      if (!rawRows.length) {
        MessageBox.information("There are no exception rows to download.");
        return;
      }

      const kpi = this.getView().getModel("kpi");
      const calendarDate = this._toIsoDate(kpi?.getProperty("/calendarDate"));
      const filter = model.getProperty("/categoryFilter") || "ALL";
      const filterSlug = filter === "ALL" ? "all" : String(filter).toLowerCase();
      const fileName = `Amazon_S4_Exceptions_${calendarDate}_${filterSlug}.xlsx`;

      const exItems = rawRows.map((row) => ({
        "Category": row.categoryLabel || row.category || "",
        "Category Code": row.category || "",
        "Type": row.transactionType || "",
        "Order ID": row.orderId || "",
        "Amazon Document": row.documentId || "",
        "FinEVENTGroup": row.finEventGroup || "",
        "Settlement": row.settlement || "",
        "Amazon Amount": row.amazonAmount !== null && row.amazonAmount !== undefined ? Number(row.amazonAmount) : null,
        "S/4 Amount": row.s4Amount !== null && row.s4Amount !== undefined ? Number(row.s4Amount) : null,
        "Currency": row.currency || "USD",
        "S/4 Document": row.s4Document || "",
        "SAP Document Date": row.s4DocumentDate || "",
        "Status": row.transactionStatus || "",
        "Posted Date (PST)": this._formatPostedDatePst(row.postedDate),
        "Transaction ID": row.transactionId || ""
      }));

      try {
        const XLSX = await this._loadXlsx();
        const wb = XLSX.utils.book_new();
        const wsExceptions = XLSX.utils.json_to_sheet(exItems);
        this._autoFitColumns(wsExceptions, exItems);
        XLSX.utils.book_append_sheet(wb, wsExceptions, "Exceptions");
        XLSX.writeFile(wb, fileName);
        MessageToast.show(`Downloaded ${exItems.length} row${exItems.length === 1 ? "" : "s"}.`);
      } catch (error) {
        this._fallbackExceptionExport(rawRows, fileName);
      }
    },

    async _loadXlsx() {
      if (window.XLSX) {
        return window.XLSX;
      }
      return new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "thirdparty/xlsx.full.min.js";
        script.onload = () => {
          if (window.XLSX) {
            resolve(window.XLSX);
          } else {
            reject(new Error("XLSX loaded but not found on window"));
          }
        };
        script.onerror = () => {
          const cdnScript = document.createElement("script");
          cdnScript.src = "https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js";
          cdnScript.onload = () => {
            if (window.XLSX) {
              resolve(window.XLSX);
            } else {
              reject(new Error("XLSX CDN loaded but not found on window"));
            }
          };
          cdnScript.onerror = () => reject(new Error("Could not load Excel export library (XLSX)."));
          document.head.appendChild(cdnScript);
        };
        document.head.appendChild(script);
      });
    },

    _autoFitColumns(ws, rows) {
      if (!rows || !rows.length) return;
      const keys = Object.keys(rows[0]);
      const colWidths = {};
      keys.forEach((key) => {
        colWidths[key] = key.length;
      });
      rows.forEach((row) => {
        keys.forEach((key) => {
          const val = row[key];
          const len = val !== null && val !== undefined ? String(val).length : 0;
          if (len > colWidths[key]) {
            colWidths[key] = Math.min(len, 45);
          }
        });
      });
      ws["!cols"] = keys.map((key) => ({ wch: Math.max(colWidths[key] + 3, 12) }));
    },

    _fallbackSpreadsheetExport(kpiRows, exItems, fileName) {
      const combined = [
        ...kpiRows.map((r) => ({
          reportSection: r.Section,
          categoryGroup: r.Group,
          metricOrDesc: r.Metric,
          count: r.Count,
          kpiAmount: r.Amount,
          currency: r.Currency,
          details: r["Selection Criteria / Rule"]
        })),
        ...exItems.map((e) => ({
          reportSection: "Exceptions",
          categoryGroup: e.Category,
          metricOrDesc: `Order ${e["Order ID"] || e["Amazon Document"] || ""}`,
          count: 1,
          amazonAmount: e["Amazon Amount"],
          s4Amount: e["S/4 Amount"],
          currency: e.Currency,
          orderId: e["Order ID"],
          documentId: e["Amazon Document"],
          finEventGroup: e.FinEVENTGroup || e["FinEVENTGroup"] || "",
          settlement: e.Settlement || e["Settlement"] || "",
          s4Document: e["S/4 Document"],
          s4DocumentDate: e["SAP Document Date"] || "",
          status: e.Status,
          postedDate: e["Posted Date (PST)"] || e.postedDate || "",
          details: `${e.Type} · Posted: ${e["Posted Date (PST)"] || e["Posted Date"] || ""}`
        }))
      ];
      sap.ui.require(
        ["sap/ui/export/Spreadsheet", "sap/ui/export/library"],
        (Spreadsheet, exportLibrary) => {
          const EdmType = exportLibrary.EdmType;
          const spreadsheet = new Spreadsheet({
            workbook: {
              columns: this._globalCombinedColumns(EdmType),
              context: { sheetName: "Dashboard Report" }
            },
            dataSource: combined,
            fileName,
            worker: false
          });
          spreadsheet
            .build()
            .then(() => MessageToast.show(`Exported report.`))
            .finally(() => spreadsheet.destroy());
        }
      );
    },

    _fallbackKpiExport(rows, fileName) {
      sap.ui.require(
        ["sap/ui/export/Spreadsheet", "sap/ui/export/library"],
        (Spreadsheet, exportLibrary) => {
          const EdmType = exportLibrary.EdmType;
          const spreadsheet = new Spreadsheet({
            workbook: {
              columns: this._kpiSummaryColumns(EdmType),
              context: { sheetName: "Dashboard summary" }
            },
            dataSource: rows.map((r) => ({
              section: r.Section,
              group: r.Group,
              metric: r.Metric,
              count: r.Count,
              amount: r.Amount,
              currency: r.Currency,
              criteria: r["Selection Criteria / Rule"]
            })),
            fileName,
            worker: false
          });
          spreadsheet
            .build()
            .then(() => MessageToast.show(`Exported KBIs.`))
            .finally(() => spreadsheet.destroy());
        }
      );
    },

    _fallbackExceptionExport(rows, fileName) {
      sap.ui.require(
        ["sap/ui/export/Spreadsheet", "sap/ui/export/library"],
        (Spreadsheet, exportLibrary) => {
          const EdmType = exportLibrary.EdmType;
          const spreadsheet = new Spreadsheet({
            workbook: {
              columns: this._excelColumns(EdmType),
              context: { sheetName: "Exceptions" }
            },
            dataSource: rows.map((r) => ({
              ...r,
              finEventGroup: r.finEventGroup || "",
              settlement: r.settlement || "",
              s4DocumentDate: r.s4DocumentDate || "",
              postedDate: this._formatPostedDatePst(r.postedDate),
              postedDatePst: this._formatPostedDatePst(r.postedDate)
            })),
            fileName,
            worker: false
          });
          spreadsheet
            .build()
            .then(() => MessageToast.show(`Exported Exceptions.`))
            .finally(() => spreadsheet.destroy());
        }
      );
    },

    _buildKpiSummaryRows(kpi) {
      if (!kpi) return [];
      const getSlice = (prop) => kpi.getProperty(prop) || { count: 0, totalAmount: 0, currency: "USD" };

      return [
        // Shipment KBIs
        {
          section: "Shipment KBIs",
          group: "Amazon",
          metric: "1. Released Shipment",
          count: getSlice("/releasedShipment").count,
          amount: getSlice("/releasedShipment").totalAmount,
          currency: getSlice("/releasedShipment").currency || "USD",
          criteria: "TransactionType = 'Shipment' AND TransactionStatus = 'RELEASED'"
        },
        {
          section: "Shipment KBIs",
          group: "Amazon",
          metric: "2. Deferred Shipment",
          count: getSlice("/deferredShipment").count,
          amount: getSlice("/deferredShipment").totalAmount,
          currency: getSlice("/deferredShipment").currency || "USD",
          criteria: "TransactionType = 'Shipment' AND TransactionStatus = 'DEFERRED'"
        },
        {
          section: "Shipment KBIs",
          group: "S/4 Exception",
          metric: "3. Sales Order Amount Mismatch",
          count: getSlice("/salesOrderAmountMismatch").count,
          amount: getSlice("/salesOrderAmountMismatch").totalAmount,
          currency: getSlice("/salesOrderAmountMismatch").currency || "USD",
          criteria: "Shipment found in S/4 but Amazon totalAmount != S/4 TotalNetAmount"
        },
        {
          section: "Shipment KBIs",
          group: "S/4 Exception",
          metric: "4. Missing Sales Order",
          count: getSlice("/missingSalesOrder").count,
          amount: getSlice("/missingSalesOrder").totalAmount,
          currency: getSlice("/missingSalesOrder").currency || "USD",
          criteria: "Shipment has no matching Sales Order in S/4 (PurchaseOrderByCustomer)"
        },
        {
          section: "Shipment KBIs",
          group: "S/4 Exception",
          metric: "5. Blocked Sales Order (62)",
          count: (kpi.getProperty("/blockedOrderCount") !== undefined)
            ? kpi.getProperty("/blockedOrderCount")
            : getSlice("/blockedOrderCount").count,
          amount: getSlice("/blockedOrderCount").totalAmount,
          currency: getSlice("/blockedOrderCount").currency || "USD",
          criteria: "Sales order has delivery block reason 62"
        },

        // Refund KBIs
        {
          section: "Refund KBIs",
          group: "Amazon",
          metric: "1. Released Refund",
          count: getSlice("/releasedRefund").count,
          amount: getSlice("/releasedRefund").totalAmount,
          currency: getSlice("/releasedRefund").currency || "USD",
          criteria: "TransactionType = 'Refund' AND TransactionStatus = 'RELEASED'"
        },
        {
          section: "Refund KBIs",
          group: "Amazon",
          metric: "2. Deferred Refund",
          count: getSlice("/deferredRefund").count,
          amount: getSlice("/deferredRefund").totalAmount,
          currency: getSlice("/deferredRefund").currency || "USD",
          criteria: "TransactionType = 'Refund' AND TransactionStatus = 'DEFERRED'"
        },
        {
          section: "Refund KBIs",
          group: "S/4 Exception",
          metric: "3. Credit Memo Amount Mismatch",
          count: getSlice("/creditMemoAmountMismatch").count,
          amount: getSlice("/creditMemoAmountMismatch").totalAmount,
          currency: getSlice("/creditMemoAmountMismatch").currency || "USD",
          criteria: "Refund found in S/4 but Amazon totalAmount != S/4 TotalNetAmount"
        },
        {
          section: "Refund KBIs",
          group: "S/4 Exception",
          metric: "4. Missing Credit Memo",
          count: getSlice("/missingCreditMemo").count,
          amount: getSlice("/missingCreditMemo").totalAmount,
          currency: getSlice("/missingCreditMemo").currency || "USD",
          criteria: "Refund has no matching Credit Memo Request in S/4 (REFUND_ID)"
        },
        {
          section: "Refund KBIs",
          group: "S/4 Exception",
          metric: "5. Blocked Credit Memo (02)",
          count: (kpi.getProperty("/blockedRefundCount") !== undefined)
            ? kpi.getProperty("/blockedRefundCount")
            : getSlice("/blockedRefundCount").count,
          amount: getSlice("/blockedRefundCount").totalAmount,
          currency: getSlice("/blockedRefundCount").currency || "USD",
          criteria: "Credit memo request has billing block reason 02"
        },

        // Payment (DG) KBIs
        {
          section: "Payment (DG) KBIs",
          group: "S/4 Payment",
          metric: "1. Total S/4 Payment DG",
          count: getSlice("/allDg").count,
          amount: getSlice("/allDg").totalAmount,
          currency: getSlice("/allDg").currency || "USD",
          criteria: "All S/4 DG payment documents for this date"
        },
        {
          section: "Payment (DG) KBIs",
          group: "S/4 Payment",
          metric: "2. Cleared Payment DG",
          count: getSlice("/clearedDg").count,
          amount: getSlice("/clearedDg").totalAmount,
          currency: getSlice("/clearedDg").currency || "USD",
          criteria: "DG documents where ClearingDate is not null"
        },
        {
          section: "Payment (DG) KBIs",
          group: "S/4 Payment",
          metric: "3. Open Payment DG",
          count: getSlice("/openDg").count,
          amount: getSlice("/openDg").totalAmount,
          currency: getSlice("/openDg").currency || "USD",
          criteria: "DG documents where ClearingDate is null"
        }
      ];
    },

    _globalCombinedColumns(EdmType) {
      return [
        { label: "Report Section", property: "reportSection", type: EdmType.String, width: 22 },
        { label: "Category / Group", property: "categoryGroup", type: EdmType.String, width: 22 },
        { label: "Metric / Description", property: "metricOrDesc", type: EdmType.String, width: 28 },
        { label: "Count", property: "count", type: EdmType.Number, scale: 0, width: 10 },
        { label: "Amount", property: "kpiAmount", type: EdmType.Number, scale: 2, width: 14 },
        { label: "Amazon Amount", property: "amazonAmount", type: EdmType.Number, scale: 2, width: 14 },
        { label: "S/4 Amount", property: "s4Amount", type: EdmType.Number, scale: 2, width: 14 },
        { label: "Currency", property: "currency", type: EdmType.String, width: 10 },
        { label: "Order ID", property: "orderId", type: EdmType.String, width: 22 },
        { label: "Amazon Document", property: "documentId", type: EdmType.String, width: 22 },
        { label: "FinEVENTGroup", property: "finEventGroup", type: EdmType.String, width: 20 },
        { label: "Settlement", property: "settlement", type: EdmType.String, width: 18 },
        { label: "S/4 Document", property: "s4Document", type: EdmType.String, width: 16 },
        { label: "SAP Document Date", property: "s4DocumentDate", type: EdmType.String, width: 18 },
        { label: "Status", property: "status", type: EdmType.String, width: 12 },
        { label: "Posted Date (PST)", property: "postedDate", type: EdmType.String, width: 22 },
        { label: "Details / Criteria", property: "details", type: EdmType.String, width: 36 }
      ];
    },

    _kpiSummaryColumns(EdmType) {
      return [
        { label: "Section", property: "section", type: EdmType.String, width: 24 },
        { label: "Group", property: "group", type: EdmType.String, width: 14 },
        { label: "Metric", property: "metric", type: EdmType.String, width: 28 },
        { label: "Count", property: "count", type: EdmType.Number, scale: 0, width: 12 },
        { label: "Amount", property: "amount", type: EdmType.Number, scale: 2, width: 16 },
        { label: "Currency", property: "currency", type: EdmType.String, width: 10 },
        { label: "Selection Criteria / Rule", property: "criteria", type: EdmType.String, width: 40 }
      ];
    },

    _excelColumns(EdmType) {
      return [
        { label: "Category", property: "categoryLabel", type: EdmType.String, width: 20 },
        { label: "Category code", property: "category", type: EdmType.String, width: 18 },
        { label: "Type", property: "transactionType", type: EdmType.String, width: 12 },
        { label: "Order ID", property: "orderId", type: EdmType.String, width: 22 },
        { label: "Amazon document", property: "documentId", type: EdmType.String, width: 22 },
        { label: "FinEVENTGroup", property: "finEventGroup", type: EdmType.String, width: 20 },
        { label: "Settlement", property: "settlement", type: EdmType.String, width: 18 },
        { label: "Amazon amount", property: "amazonAmount", type: EdmType.Number, scale: 2, width: 14 },
        { label: "S/4 amount", property: "s4Amount", type: EdmType.Number, scale: 2, width: 14 },
        { label: "Currency", property: "currency", type: EdmType.String, width: 10 },
        { label: "S/4 document", property: "s4Document", type: EdmType.String, width: 16 },
        { label: "SAP Document Date", property: "s4DocumentDate", type: EdmType.String, width: 18 },
        { label: "Status", property: "transactionStatus", type: EdmType.String, width: 12 },
        { label: "Posted date (PST)", property: "postedDate", type: EdmType.String, width: 24 },
        { label: "Transaction ID", property: "transactionId", type: EdmType.String, width: 22 }
      ];
    },

    // Navigation from Exception KBI cards to Exception Report tab
    onNavDeliveryBlocked() {
      this._navigateToExceptionCategory("BLOCKED_ORDER", "Delivery Blocked (62)");
    },

    onNavSalesOrderAmountMismatch() {
      this._navigateToExceptionCategory("AMOUNT_MISMATCH", "Sales Order Amount Mismatch");
    },

    onNavMissingSalesOrders() {
      this._navigateToExceptionCategory("MISSING_ORDER", "Missing Sales Orders");
    },

    onNavBillingBlocked() {
      this._navigateToExceptionCategory("BLOCKED_REFUND", "Billing Blocked (02)");
    },

    onNavCreditMemoAmountMismatch() {
      this._navigateToExceptionCategory("AMOUNT_MISMATCH", "Credit Memo Amount Mismatch");
    },

    onNavMissingCreditMemos() {
      this._navigateToExceptionCategory("MISSING_REFUND", "Missing Credit Memos");
    },

    // Quick-filter chip handlers in Exception Report tab
    onFilterAmountMismatch() {
      this._navigateToExceptionCategory("AMOUNT_MISMATCH", "Amount Mismatch");
    },

    onFilterMissingOrder() {
      this._navigateToExceptionCategory("MISSING_ORDER", "Missing Order");
    },

    onFilterMissingRefund() {
      this._navigateToExceptionCategory("MISSING_REFUND", "Missing Refund");
    },

    onFilterBlockedOrder() {
      this._navigateToExceptionCategory("BLOCKED_ORDER", "Blocked Order (62)");
    },

    onFilterBlockedRefund() {
      this._navigateToExceptionCategory("BLOCKED_REFUND", "Blocked Credit Memo (02)");
    },

    _navigateToExceptionCategory(categoryKey, categoryLabel) {
      const tabBar = this.byId("dashboardTabBar");
      if (tabBar) {
        tabBar.setSelectedKey("exceptions");
      }
      const model = this.getView().getModel("exceptions");
      if (model) {
        const current = model.getProperty("/colFilter_category");
        const next = current === categoryKey ? "ALL" : (categoryKey || "ALL");
        model.setProperty("/colFilter_category", next);
        model.setProperty("/categoryFilter", next);
        this._applyCategoryFilter();
      }
      if (categoryLabel) {
        MessageToast.show(`Filtered: ${categoryLabel}`);
      }
    },

    _formatTableAmount(val) {
      if (val === null || val === undefined || Number.isNaN(Number(val))) {
        return "—";
      }
      return this._tableAmountFormat.format(Number(val));
    },

    /**
     * Independent % of total for labels (can sum > 100 when sets overlap).
     * Bar widths use exclusive remainder when possible; tiny non-zero shares stay visible.
     */
    _calcShares(totalRaw, blockedRaw, openRaw) {
      const total = Number(totalRaw) || 0;
      const blockedCount = Number(blockedRaw) || 0;
      const openCount = Number(openRaw) || 0;

      const blockedLabel = this._pctLabel(blockedCount, total);
      const openLabel = this._pctLabel(openCount, total);

      let otherCount = total - blockedCount - openCount;
      if (otherCount < 0) {
        otherCount = 0;
      }
      const otherLabel = this._pctLabel(otherCount, total);

      let barBlocked = total ? (blockedCount / total) * 100 : 0;
      let barOpen = total ? (openCount / total) * 100 : 0;
      let barOther = Math.max(0, 100 - barBlocked - barOpen);

      if (barBlocked + barOpen > 100) {
        const sum = barBlocked + barOpen || 1;
        barBlocked = (barBlocked / sum) * 100;
        barOpen = (barOpen / sum) * 100;
        barOther = 0;
      }

      if (blockedCount > 0 && barBlocked > 0 && barBlocked < 0.8) {
        barOther = Math.max(0, barOther - (0.8 - barBlocked));
        barBlocked = 0.8;
      }
      if (openCount > 0 && barOpen > 0 && barOpen < 0.8) {
        barOther = Math.max(0, barOther - (0.8 - barOpen));
        barOpen = 0.8;
      }
      if (total === 0) {
        barBlocked = 0;
        barOpen = 0;
        barOther = 100;
      }

      return {
        blockedLabel,
        openLabel,
        otherLabel,
        barBlocked,
        barOpen,
        barOther
      };
    },

    _pctLabel(count, total) {
      if (!total || !count) {
        return "0%";
      }
      const p = (count / total) * 100;
      if (p > 0 && p < 0.1) {
        return "<0.1%";
      }
      if (p < 1) {
        return `${p.toFixed(1)}%`;
      }
      return `${Math.round(p)}%`;
    },

    _renderComposeBar(barId, shareBlocked, shareOpen, shareOther) {
      const bar = this.byId(barId);
      if (!bar) {
        return;
      }
      bar.destroyItems();
      [
        { pct: shareBlocked, cls: "amzComposeSegBlocked" },
        { pct: shareOpen, cls: "amzComposeSegOpen" },
        { pct: shareOther, cls: "amzComposeSegOther" }
      ].forEach((seg) => {
        if (seg.pct <= 0) {
          return;
        }
        bar.addItem(
          new HBox({
            width: `${seg.pct}%`,
            height: "0.35rem"
          }).addStyleClass(seg.cls)
        );
      });
    },

    _formatSlice(slice) {
      const currency = slice.currency || "USD";
      const amount = Number(slice.totalAmount) || 0;
      const count = Number(slice.count) || 0;
      return {
        count,
        totalAmount: amount,
        currency,
        amountDisplay: `${this._amountFormat.format(amount)} ${currency}`,
        countDisplay: this._intFormat.format(count)
      };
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
    }
  });
});
