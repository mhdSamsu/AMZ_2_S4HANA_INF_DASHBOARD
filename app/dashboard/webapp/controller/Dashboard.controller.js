sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "sap/ui/core/format/NumberFormat",
  "sap/ui/core/format/DateFormat",
  "sap/m/MessageBox",
  "sap/m/MessageToast",
  "sap/m/HBox",
  "sap/ui/core/Fragment"
], (
  Controller,
  JSONModel,
  NumberFormat,
  DateFormat,
  MessageBox,
  MessageToast,
  HBox,
  Fragment
) => {
  "use strict";

  const SO_KPI_PATH = "/odata/v4/s4hana/getAmazonSalesOrderKpis";
  const CM_KPI_PATH = "/odata/v4/s4hana/getAmazonCreditMemoKpis";
  const DG_KPI_PATH = "/odata/v4/s4hana/getAmazonPaymentDocumentDgKpis";
  const EX_KPI_PATH = "/odata/v4/amazon-transactions/getAmazonS4ExceptionKpis";
  const EXCEPTIONS_PATH = "/odata/v4/amazon-transactions/getAmazonS4Exceptions";
  const MARKETPLACE_ID = "ATVPDKIKX0DER";
  const TIMEZONE = "America/Los_Angeles";

  const DEFAULT_SOLD_TO = "1222689";
  const DEFAULT_CREATED_BY = "INF_AMZN_QS4";
  const DEFAULT_CUSTOMER_PO_TYPE = "AMZ";
  const DEFAULT_SALES_ORDER_TYPE = "SO";
  const DEFAULT_CREDIT_MEMO_TYPE = "ZCR";
  const DEFAULT_PAYMENT_LEDGER = "0L";
  const DEFAULT_PAYMENT_DOCUMENT_TYPE = "DG";

  function buildODataParams(params) {
    const parts = [];
    for (const [key, val] of Object.entries(params)) {
      if (val !== undefined && val !== null) {
        parts.push(`${key}='${String(val).replace(/'/g, "''")}'`);
      }
    }
    return `(${parts.join(",")})`;
  }

  const DEFAULT_TABLE_COLUMNS = [
    { key: "colReportCategory", label: "Category", visible: true, defaultWidth: "7.5%", width: "7.5%", matchesSearch: true },
    { key: "colReportType", label: "Type", visible: true, defaultWidth: "5%", width: "5%", matchesSearch: true },
    { key: "colReportAccountType", label: "Acct Type", visible: true, defaultWidth: "6.5%", width: "6.5%", matchesSearch: true },
    { key: "colReportOrderId", label: "Order ID", visible: true, defaultWidth: "9%", width: "9%", matchesSearch: true },
    { key: "colReportDocumentId", label: "Amz Doc", visible: true, defaultWidth: "7.5%", width: "7.5%", matchesSearch: true },
    { key: "colReportPostedDate", label: "Posted Date (PST)", visible: true, defaultWidth: "8%", width: "8%", matchesSearch: true },
    { key: "colReportFinEventGroup", label: "Fin Event Group", visible: true, defaultWidth: "10%", width: "10%", matchesSearch: true },
    { key: "colReportSettlement", label: "Settlement", visible: true, defaultWidth: "9.5%", width: "9.5%", matchesSearch: true },
    { key: "colReportAmazonAmount", label: "Amz Amt", visible: true, defaultWidth: "5.5%", width: "5.5%", matchesSearch: true },
    { key: "colReportS4Amount", label: "SAP Amt", visible: true, defaultWidth: "5%", width: "5%", matchesSearch: true },
    { key: "colReportS4Document", label: "SAP SD Doc", visible: true, defaultWidth: "7%", width: "7%", matchesSearch: true },
    { key: "colReportS4PaymentDocument", label: "SAP Pay Doc", visible: true, defaultWidth: "7%", width: "7%", matchesSearch: true },
    { key: "colReportS4DocumentDate", label: "SAP Doc Date", visible: true, defaultWidth: "6.5%", width: "6.5%", matchesSearch: true },
    { key: "colReportDeferredDate", label: "Deferred Date", visible: true, defaultWidth: "7%", width: "7%", matchesSearch: true },
    { key: "colReportStatus", label: "Status", visible: true, defaultWidth: "5.5%", width: "5.5%", matchesSearch: true }
  ];

  return Controller.extend("amz.dashboard.controller.Dashboard", {
    async onInit() {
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

      this._initTablePersoModel();

      await this._loadServerConfig();
      // Do not load data on page init; data is loaded when user clicks the "Go" button.
    },

    async _loadServerConfig() {
      const urlParams = new URLSearchParams(window.location.search);
      try {
        let config;
        const res = await fetch("/api/config", { credentials: "same-origin" });
        if (res.ok) {
          config = await res.json();
        } else {
          // Fallback to CAP OData function if /api/config is unavailable
          const odataRes = await fetch("/odata/v4/s4hana/getDashboardFilterDefaults()", {
            credentials: "same-origin",
            headers: this._kpiHeaders()
          });
          if (odataRes.ok) {
            const data = await odataRes.json();
            const odataVal = data?.value || data;
            if (odataVal) {
              config = {
                dateDelayDays: odataVal.dateDelayDays,
                defaultFilters: odataVal
              };
            }
          }
        }

        if (config) {
          const kpi = this.getView().getModel("kpi");
          if (!urlParams.has("dateDelay") && !urlParams.has("delay")) {
            const serverDelay = Number(config?.dateDelayDays);
            if (!isNaN(serverDelay) && serverDelay >= 0 && kpi) {
              const currentDelay = kpi.getProperty("/dateDelayDays");
              if (currentDelay !== serverDelay) {
                kpi.setProperty("/dateDelayDays", serverDelay);
                const targetDate = new Date();
                targetDate.setDate(targetDate.getDate() - serverDelay);
                kpi.setProperty("/calendarDate", targetDate);
              }
            }
          }

          const defaults = config.defaultFilters || config.filters;
          if (defaults && kpi) {
            this._applyDefaultFilterParameters(defaults);
          }
        }
      } catch (e) {
        // Fall back gracefully to Component default
      }
    },

    _applyDefaultFilterParameters(defaults) {
      this._defaultFilters = defaults;
      const kpi = this.getView().getModel("kpi");
      if (!kpi) return;

      const soldTo = defaults.soldToParty || DEFAULT_SOLD_TO;
      const createdBy = defaults.createdByUser || DEFAULT_CREATED_BY;
      const poType = defaults.customerPoType || DEFAULT_CUSTOMER_PO_TYPE;
      const soType = defaults.salesOrderType || DEFAULT_SALES_ORDER_TYPE;
      const cmType = defaults.creditMemoType || DEFAULT_CREDIT_MEMO_TYPE;
      const docType = defaults.paymentDocumentType || DEFAULT_PAYMENT_DOCUMENT_TYPE;
      const ledger = defaults.paymentLedger || DEFAULT_PAYMENT_LEDGER;
      const postingKeys = defaults.paymentPostingKeys || "11, 01";

      kpi.setProperty("/defaultSoldToParty", soldTo);
      kpi.setProperty("/defaultCreatedByUser", createdBy);
      kpi.setProperty("/defaultCustomerPoType", poType);
      kpi.setProperty("/defaultSalesOrderType", soType);
      kpi.setProperty("/defaultCreditMemoType", cmType);
      kpi.setProperty("/defaultPaymentDocumentType", docType);
      kpi.setProperty("/defaultPaymentLedger", ledger);
      kpi.setProperty("/defaultPaymentPostingKeys", postingKeys);

      if (kpi.getProperty("/soldToParty") === DEFAULT_SOLD_TO || !kpi.getProperty("/soldToParty")) {
        kpi.setProperty("/soldToParty", soldTo);
      }
      if (kpi.getProperty("/cmSoldToParty") === DEFAULT_SOLD_TO || !kpi.getProperty("/cmSoldToParty")) {
        kpi.setProperty("/cmSoldToParty", soldTo);
      }

      if (kpi.getProperty("/createdByUser") === DEFAULT_CREATED_BY || !kpi.getProperty("/createdByUser")) {
        kpi.setProperty("/createdByUser", createdBy);
      }
      if (kpi.getProperty("/cmCreatedByUser") === DEFAULT_CREATED_BY || !kpi.getProperty("/cmCreatedByUser")) {
        kpi.setProperty("/cmCreatedByUser", createdBy);
      }
      if (kpi.getProperty("/dgCreatedByUser") === DEFAULT_CREATED_BY || !kpi.getProperty("/dgCreatedByUser")) {
        kpi.setProperty("/dgCreatedByUser", createdBy);
      }

      if (kpi.getProperty("/customerPoType") === DEFAULT_CUSTOMER_PO_TYPE || !kpi.getProperty("/customerPoType")) {
        kpi.setProperty("/customerPoType", poType);
      }
      if (kpi.getProperty("/cmCustomerPoType") === DEFAULT_CUSTOMER_PO_TYPE || !kpi.getProperty("/cmCustomerPoType")) {
        kpi.setProperty("/cmCustomerPoType", poType);
      }

      if (kpi.getProperty("/salesOrderType") === DEFAULT_SALES_ORDER_TYPE || !kpi.getProperty("/salesOrderType")) {
        kpi.setProperty("/salesOrderType", soType);
      }
      if (kpi.getProperty("/creditMemoType") === DEFAULT_CREDIT_MEMO_TYPE || !kpi.getProperty("/creditMemoType")) {
        kpi.setProperty("/creditMemoType", cmType);
      }
      if (kpi.getProperty("/paymentDocumentType") === DEFAULT_PAYMENT_DOCUMENT_TYPE || !kpi.getProperty("/paymentDocumentType")) {
        kpi.setProperty("/paymentDocumentType", docType);
      }
      if (kpi.getProperty("/paymentLedger") === DEFAULT_PAYMENT_LEDGER || !kpi.getProperty("/paymentLedger")) {
        kpi.setProperty("/paymentLedger", ledger);
      }
      if (kpi.getProperty("/paymentPostingKeys") === "11, 01" || !kpi.getProperty("/paymentPostingKeys")) {
        kpi.setProperty("/paymentPostingKeys", postingKeys);
      }

      this._updateSalesOrderFilterDescription();
      this._updateCreditMemoFilterDescription();
      this._updatePaymentDgFilterDescription();
    },

    _getDefaultFilter(name, fallback) {
      if (this._defaultFilters && this._defaultFilters[name] !== undefined) {
        return this._defaultFilters[name];
      }
      return fallback;
    },

    onGo() {
      this.loadKpis();
    },

    onRefresh() {
      this.loadKpis();
    },

    onCalendarDateChange(event) {
      if (!event.getParameter("valid")) {
        return;
      }
      // Date selected; user will click Go to load data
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

      // Attach click delegates to summary chip cards so clicking anywhere on the card toggles the filter
      const chipMappings = [
        { id: "dashChipMatched", fn: "onFilterMatched" },
        { id: "dashChipAmountMismatch", fn: "onFilterAmountMismatch" },
        { id: "dashChipMissingOrder", fn: "onFilterMissingOrder" },
        { id: "dashChipMissingRefund", fn: "onFilterMissingRefund" },
        { id: "dashChipBlockedOrder", fn: "onFilterBlockedOrder" },
        { id: "dashChipBlockedRefund", fn: "onFilterBlockedRefund" }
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

      // Attach clear button click delegates to runtime filter inputs
      const filterInputMappings = [
        { id: "inputSoSoldTo", path: "/soldToParty", updateFn: "_updateSalesOrderFilterDescription" },
        { id: "inputSoCreatedBy", path: "/createdByUser", updateFn: "_updateSalesOrderFilterDescription" },
        { id: "inputSoPoType", path: "/customerPoType", updateFn: "_updateSalesOrderFilterDescription" },
        { id: "inputSoOrderType", path: "/salesOrderType", updateFn: "_updateSalesOrderFilterDescription" },
        { id: "inputCmSoldTo", path: "/cmSoldToParty", updateFn: "_updateCreditMemoFilterDescription" },
        { id: "inputCmCreatedBy", path: "/cmCreatedByUser", updateFn: "_updateCreditMemoFilterDescription" },
        { id: "inputCmType", path: "/creditMemoType", updateFn: "_updateCreditMemoFilterDescription" },
        { id: "inputCmPoType", path: "/cmCustomerPoType", updateFn: "_updateCreditMemoFilterDescription" },
        { id: "inputDgCreatedBy", path: "/dgCreatedByUser", updateFn: "_updatePaymentDgFilterDescription" },
        { id: "inputDgDocType", path: "/paymentDocumentType", updateFn: "_updatePaymentDgFilterDescription" },
        { id: "inputDgLedger", path: "/paymentLedger", updateFn: "_updatePaymentDgFilterDescription" }
      ];

      filterInputMappings.forEach((m) => {
        const ctrl = this.byId(m.id);
        if (ctrl && !ctrl._clearDelegateAttached) {
          ctrl._clearDelegateAttached = true;
          ctrl.addEventDelegate({
            onclick: (oEvent) => {
              if (oEvent.target && oEvent.target.closest && oEvent.target.closest(".sapMInputBaseClearButton")) {
                const kpi = this.getView().getModel("kpi");
                if (kpi) {
                  kpi.setProperty(m.path, "");
                }
                ctrl.setValue("");
                if (m.updateFn && typeof this[m.updateFn] === "function") {
                  this[m.updateFn]();
                }
                // Do NOT trigger SAP call when filter in dashboard is removed!
              }
            }
          }, this);
        }
      });
    },

    onTabSelect(event) {
      // Tab selection handler
    },

    async loadKpis() {
      const kpi = this.getView().getModel("kpi");
      const exceptionsModel = this.getView().getModel("exceptions");
      const calendarDate = this._toIsoDate(kpi.getProperty("/calendarDate"));

      const defSoldTo = this._getDefaultFilter("soldToParty", DEFAULT_SOLD_TO);
      const defCreatedBy = this._getDefaultFilter("createdByUser", DEFAULT_CREATED_BY);
      const defPoType = this._getDefaultFilter("customerPoType", DEFAULT_CUSTOMER_PO_TYPE);
      const defSoType = this._getDefaultFilter("salesOrderType", DEFAULT_SALES_ORDER_TYPE);
      const defCmType = this._getDefaultFilter("creditMemoType", DEFAULT_CREDIT_MEMO_TYPE);
      const defDocType = this._getDefaultFilter("paymentDocumentType", DEFAULT_PAYMENT_DOCUMENT_TYPE);
      const defLedger = this._getDefaultFilter("paymentLedger", DEFAULT_PAYMENT_LEDGER);

      const soParams = buildODataParams({
        soldToParty: kpi.getProperty("/soldToParty") !== undefined ? kpi.getProperty("/soldToParty") : defSoldTo,
        createdByUser: kpi.getProperty("/createdByUser") !== undefined ? kpi.getProperty("/createdByUser") : defCreatedBy,
        calendarDate,
        customerPoType: kpi.getProperty("/customerPoType") !== undefined ? kpi.getProperty("/customerPoType") : defPoType,
        salesOrderType: kpi.getProperty("/salesOrderType") !== undefined ? kpi.getProperty("/salesOrderType") : defSoType
      });

      const cmParams = buildODataParams({
        soldToParty: kpi.getProperty("/cmSoldToParty") !== undefined ? kpi.getProperty("/cmSoldToParty") : (kpi.getProperty("/soldToParty") || defSoldTo),
        createdByUser: kpi.getProperty("/cmCreatedByUser") !== undefined ? kpi.getProperty("/cmCreatedByUser") : (kpi.getProperty("/createdByUser") || defCreatedBy),
        calendarDate,
        creditMemoType: kpi.getProperty("/creditMemoType") !== undefined ? kpi.getProperty("/creditMemoType") : defCmType,
        customerPoType: kpi.getProperty("/cmCustomerPoType") !== undefined ? kpi.getProperty("/cmCustomerPoType") : (kpi.getProperty("/customerPoType") || defPoType)
      });

      const dgParams = buildODataParams({
        createdByUser: kpi.getProperty("/dgCreatedByUser") !== undefined ? kpi.getProperty("/dgCreatedByUser") : (kpi.getProperty("/createdByUser") || defCreatedBy),
        calendarDate,
        documentType: kpi.getProperty("/paymentDocumentType") !== undefined ? kpi.getProperty("/paymentDocumentType") : defDocType,
        ledger: kpi.getProperty("/paymentLedger") !== undefined ? kpi.getProperty("/paymentLedger") : defLedger
      });

      const exParams =
        `(calendarDate='${calendarDate}',` +
        `marketplaceId='${MARKETPLACE_ID}',` +
        `timezone='${TIMEZONE}')`;

      kpi.setProperty("/busy", true);
      kpi.setProperty("/exceptionsBusy", true);
      kpi.setProperty("/error", "");
      kpi.setProperty("/connectionError", "");
      if (exceptionsModel) {
        exceptionsModel.setProperty("/busy", true);
        exceptionsModel.setProperty("/error", "");
        exceptionsModel.setProperty("/isLiveOrderActive", false);
        exceptionsModel.setProperty("/activeLiveOrderId", "");
        exceptionsModel.setProperty("/liveOrderIdQuery", "");
      }

      const headers = this._kpiHeaders();

      // 1. Asynchronous connection pre-flight check (runs non-blocking in background)
      fetch("/odata/v4/amazon-transactions/checkConnections()", {
        method: "GET",
        headers,
        credentials: "same-origin"
      })
        .then(async (connRes) => {
          if (connRes.ok) {
            const connData = await connRes.json();
            const connResult = connData?.value || connData;
            const amzStatus = connResult?.amazon;
            const s4Status = connResult?.s4hana;
            const issues = [];
            if (amzStatus && !amzStatus.connected) {
              issues.push(`Amazon SP-API: ${amzStatus.message || "Disconnected"}`);
            }
            if (s4Status && !s4Status.connected) {
              issues.push(`S/4HANA: ${s4Status.message || "Disconnected"}`);
            }
            if (issues.length > 0) {
              kpi.setProperty("/connectionStatus", "Warning");
              kpi.setProperty("/connectionError", `Connection Notice: ${issues.join(" · ")}`);
            } else {
              kpi.setProperty("/connectionStatus", "Success");
              kpi.setProperty("/connectionError", "");
            }
          }
        })
        .catch((connErr) => {
          console.warn("Connection pre-flight check failed:", connErr);
        });

      // 2. Fast KPI Endpoints: Sales Orders, Credit Memos, Payment Document DG
      // Unblocks main dashboard view immediately (~2-3s) instead of waiting for heavy exceptions table
      const fastKpisPromise = Promise.all([
        fetch(`${SO_KPI_PATH}${soParams}`, {
          method: "GET",
          headers,
          credentials: "same-origin"
        }),
        fetch(`${CM_KPI_PATH}${cmParams}`, {
          method: "GET",
          headers,
          credentials: "same-origin"
        }),
        fetch(`${DG_KPI_PATH}${dgParams}`, {
          method: "GET",
          headers,
          credentials: "same-origin"
        })
      ])
        .then(async ([soRes, cmRes, dgRes]) => {
          if (!soRes.ok) {
            throw new Error(this._extractError(await soRes.text(), soRes.status));
          }
          if (!cmRes.ok) {
            throw new Error(this._extractError(await cmRes.text(), cmRes.status));
          }
          if (!dgRes.ok) {
            throw new Error(this._extractError(await dgRes.text(), dgRes.status));
          }

          const [soData, cmData, dgData] = await Promise.all([
            soRes.json(),
            cmRes.json(),
            dgRes.json()
          ]);
          this._applySalesOrderKpis(kpi, soData);
          this._applyCreditMemoKpis(kpi, cmData);
          this._applyPaymentDgKpis(kpi, dgData);
        })
        .catch((error) => {
          const message = error?.message || "Failed to load S/4HANA KPIs";
          kpi.setProperty("/error", message);
          MessageBox.error(message, { title: "Dashboard KPI load failed" });
        })
        .finally(() => {
          kpi.setProperty("/busy", false);
        });

      // 3. Heavy Amazon Exceptions & Transactions endpoint:
      // Runs in parallel; keeps only the Report Table busy indicator active until complete
      const exceptionsPromise = fetch(`${EXCEPTIONS_PATH}${exParams}`, {
        method: "GET",
        headers,
        credentials: "same-origin"
      })
        .then(async (exListRes) => {
          if (exListRes.ok) {
            const exListData = await exListRes.json();
            this._applyExceptionKpis(kpi, exListData);
            if (exceptionsModel) {
              this._applyExceptionsData(exceptionsModel, exListData, calendarDate);
            }
          } else {
            const exErrorText = await exListRes.text();
            console.warn("Failed to load Amazon exceptions / transactions:", exListRes.status, exErrorText);
            const errMsg = this._extractError(exErrorText, exListRes.status);
            kpi.setProperty("/connectionStatus", "Warning");
            kpi.setProperty("/connectionError", `Notice: Failed to load Amazon transactions (${exListRes.status}): ${errMsg}`);
            this._applyExceptionKpis(kpi, {});
            if (exceptionsModel) {
              this._applyExceptionsData(exceptionsModel, { items: [] }, calendarDate);
            }
          }
        })
        .catch((err) => {
          console.error("Failed to load Amazon exceptions:", err);
          if (exceptionsModel) {
            exceptionsModel.setProperty("/error", err?.message || "Failed to load exceptions");
          }
        })
        .finally(() => {
          kpi.setProperty("/exceptionsBusy", false);
          if (exceptionsModel) {
            exceptionsModel.setProperty("/busy", false);
          }
        });

      return Promise.allSettled([fastKpisPromise, exceptionsPromise]);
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
      if (data.soldToParty !== undefined) {
        kpi.setProperty("/soldToParty", data.soldToParty);
      }
      if (data.createdByUser !== undefined) {
        kpi.setProperty("/createdByUser", data.createdByUser);
      }
      if (data.customerPoType !== undefined) {
        kpi.setProperty("/customerPoType", data.customerPoType);
      }
      if (data.salesOrderType !== undefined) {
        kpi.setProperty("/salesOrderType", data.salesOrderType);
      }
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
      if (data.soldToParty !== undefined) {
        kpi.setProperty("/cmSoldToParty", data.soldToParty);
      }
      if (data.createdByUser !== undefined) {
        kpi.setProperty("/cmCreatedByUser", data.createdByUser);
      }
      if (data.customerPoType !== undefined) {
        kpi.setProperty("/cmCustomerPoType", data.customerPoType);
      }
      if (data.creditMemoType !== undefined) {
        kpi.setProperty("/creditMemoType", data.creditMemoType);
      }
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
      kpi.setProperty("/allShipmentDocuments", this._formatSlice(data.allShipmentDocuments || all.shipment || {}));
      kpi.setProperty("/allRefundDocuments", this._formatSlice(data.allRefundDocuments || all.refund || {}));
      kpi.setProperty("/clearedShipmentDocuments", this._formatSlice(data.clearedShipmentDocuments || cleared.shipment || {}));
      kpi.setProperty("/clearedRefundDocuments", this._formatSlice(data.clearedRefundDocuments || cleared.refund || {}));
      kpi.setProperty("/openShipmentDocuments", this._formatSlice(data.openShipmentDocuments || open.shipment || {}));
      kpi.setProperty("/openRefundDocuments", this._formatSlice(data.openRefundDocuments || open.refund || {}));
      kpi.setProperty("/allDg", this._formatSlice(all));
      kpi.setProperty("/clearedDg", this._formatSlice(cleared));
      kpi.setProperty("/openDg", this._formatSlice(open));
      if (data.createdByUser !== undefined) {
        kpi.setProperty("/dgCreatedByUser", data.createdByUser);
      }
      if (data.documentType !== undefined) {
        kpi.setProperty("/paymentDocumentType", data.documentType);
      }
      if (data.ledger !== undefined) {
        kpi.setProperty("/paymentLedger", data.ledger);
      }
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

    _updateSalesOrderFilterDescription() {
      const kpi = this.getView().getModel("kpi");
      if (!kpi) return;
      const calendarDate = this._toIsoDate(kpi.getProperty("/calendarDate"));
      const createdByUser = (kpi.getProperty("/createdByUser") || "").trim();
      const customerPoType = (kpi.getProperty("/customerPoType") || "").trim();
      const salesOrderType = (kpi.getProperty("/salesOrderType") || "").trim();
      const soldToParty = (kpi.getProperty("/soldToParty") || "").trim();

      const parts = [`CalendarDate(SalesOrderDate)='${calendarDate}'`];
      if (createdByUser) parts.push(`CreatedByUser='${createdByUser}'`);
      if (customerPoType) parts.push(`CustomerPurchaseOrderType='${customerPoType}'`);
      if (salesOrderType) parts.push(`SalesOrderType='${salesOrderType}'`);
      if (soldToParty) parts.push(`SoldToParty='${soldToParty}'`);
      kpi.setProperty("/filterDescription", parts.join(", "));
    },

    _updateCreditMemoFilterDescription() {
      const kpi = this.getView().getModel("kpi");
      if (!kpi) return;
      const calendarDate = this._toIsoDate(kpi.getProperty("/calendarDate"));
      const createdByUser = (kpi.getProperty("/cmCreatedByUser") || "").trim();
      const customerPoType = (kpi.getProperty("/cmCustomerPoType") || "").trim();
      const creditMemoType = (kpi.getProperty("/creditMemoType") || "").trim();
      const soldToParty = (kpi.getProperty("/cmSoldToParty") || "").trim();

      const parts = [`CalendarDate(CreditMemoRequestDate)='${calendarDate}'`];
      if (creditMemoType) parts.push(`CreditMemoRequestType='${creditMemoType}'`);
      if (soldToParty) parts.push(`SoldToParty='${soldToParty}'`);
      if (createdByUser) parts.push(`CreatedByUser='${createdByUser}'`);
      if (customerPoType) parts.push(`CustomerPurchaseOrderType='${customerPoType}'`);
      kpi.setProperty("/cmFilterDescription", parts.join(", "));
    },

    _updatePaymentDgFilterDescription() {
      const kpi = this.getView().getModel("kpi");
      if (!kpi) return;
      const calendarDate = this._toIsoDate(kpi.getProperty("/calendarDate"));
      const createdByUser = (kpi.getProperty("/dgCreatedByUser") || "").trim();
      const docType = (kpi.getProperty("/paymentDocumentType") || "").trim();
      const ledger = (kpi.getProperty("/paymentLedger") || "").trim();

      const parts = [`CalendarDate(PostingDate)='${calendarDate}'`];
      if (createdByUser) parts.push(`CreatedByUser='${createdByUser}'`);
      if (docType) parts.push(`AccountingDocumentType='${docType}'`);
      if (ledger) parts.push(`Ledger='${ledger}'`);
      kpi.setProperty("/dgFilterDescription", parts.join(", "));
    },

    onSalesOrderFilterLiveChange(oEvent) {
      const val = oEvent.getParameter("value");
      if (val === "") {
        // Filter cleared / removed: update description locally without triggering SAP call
        this._updateSalesOrderFilterDescription();
      }
    },

    onCreditMemoFilterLiveChange(oEvent) {
      const val = oEvent.getParameter("value");
      if (val === "") {
        // Filter cleared / removed: update description locally without triggering SAP call
        this._updateCreditMemoFilterDescription();
      }
    },

    onPaymentDgFilterLiveChange(oEvent) {
      const val = oEvent.getParameter("value");
      if (val === "") {
        // Filter cleared / removed: update description locally without triggering SAP call
        this._updatePaymentDgFilterDescription();
      }
    },

    onSalesOrderFilterChange(oEvent) {
      const val = oEvent ? oEvent.getParameter("value") : "";
      this._updateSalesOrderFilterDescription();
      if (!val || String(val).trim() === "") {
        // Filter in Dashboard is removed: DO NOT trigger SAP call!
        return;
      }
      this.onApplySalesOrderFilters(oEvent);
    },

    onCreditMemoFilterChange(oEvent) {
      const val = oEvent ? oEvent.getParameter("value") : "";
      this._updateCreditMemoFilterDescription();
      if (!val || String(val).trim() === "") {
        // Filter in Dashboard is removed: DO NOT trigger SAP call!
        return;
      }
      this.onApplyCreditMemoFilters(oEvent);
    },

    onPaymentDgFilterChange(oEvent) {
      const val = oEvent ? oEvent.getParameter("value") : "";
      this._updatePaymentDgFilterDescription();
      if (!val || String(val).trim() === "") {
        // Filter in Dashboard is removed: DO NOT trigger SAP call!
        return;
      }
      this.onApplyPaymentDgFilters(oEvent);
    },

    _triggerDebounced(fn, delay) {
      if (this._filterDebounceTimer) {
        clearTimeout(this._filterDebounceTimer);
      }
      this._filterDebounceTimer = setTimeout(() => {
        fn();
      }, delay || 150);
    },

    async onApplySalesOrderFilters(oEvent) {
      if (this._filterDebounceTimer) {
        clearTimeout(this._filterDebounceTimer);
      }
      if (oEvent && typeof oEvent.getParameter === "function") {
        const val = oEvent.getParameter("value");
        if (val !== undefined && String(val).trim() === "") {
          this._updateSalesOrderFilterDescription();
          return;
        }
      }
      const kpi = this.getView().getModel("kpi");
      const calendarDate = this._toIsoDate(kpi.getProperty("/calendarDate"));
      const defSoldTo = this._getDefaultFilter("soldToParty", DEFAULT_SOLD_TO);
      const defCreatedBy = this._getDefaultFilter("createdByUser", DEFAULT_CREATED_BY);
      const defPoType = this._getDefaultFilter("customerPoType", DEFAULT_CUSTOMER_PO_TYPE);
      const defSoType = this._getDefaultFilter("salesOrderType", DEFAULT_SALES_ORDER_TYPE);

      const soParams = buildODataParams({
        soldToParty: kpi.getProperty("/soldToParty") !== undefined ? kpi.getProperty("/soldToParty") : defSoldTo,
        createdByUser: kpi.getProperty("/createdByUser") !== undefined ? kpi.getProperty("/createdByUser") : defCreatedBy,
        calendarDate,
        customerPoType: kpi.getProperty("/customerPoType") !== undefined ? kpi.getProperty("/customerPoType") : defPoType,
        salesOrderType: kpi.getProperty("/salesOrderType") !== undefined ? kpi.getProperty("/salesOrderType") : defSoType
      });

      kpi.setProperty("/busy", true);
      try {
        const res = await fetch(`${SO_KPI_PATH}${soParams}`, {
          method: "GET",
          headers: this._kpiHeaders(),
          credentials: "same-origin"
        });
        if (!res.ok) {
          throw new Error(this._extractError(await res.text(), res.status));
        }
        const data = await res.json();
        this._applySalesOrderKpis(kpi, data);
        MessageToast.show("Sales Order filter applied");
      } catch (err) {
        const msg = err?.message || "Failed to load Sales Order KPIs";
        MessageBox.error(msg, { title: "Sales Order Filter Failed" });
      } finally {
        kpi.setProperty("/busy", false);
      }
    },

    onResetSalesOrderFiltersToDefault() {
      const kpi = this.getView().getModel("kpi");
      const defSoldTo = this._getDefaultFilter("soldToParty", DEFAULT_SOLD_TO);
      const defCreatedBy = this._getDefaultFilter("createdByUser", DEFAULT_CREATED_BY);
      const defPoType = this._getDefaultFilter("customerPoType", DEFAULT_CUSTOMER_PO_TYPE);
      const defSoType = this._getDefaultFilter("salesOrderType", DEFAULT_SALES_ORDER_TYPE);

      kpi.setProperty("/soldToParty", defSoldTo);
      kpi.setProperty("/createdByUser", defCreatedBy);
      kpi.setProperty("/customerPoType", defPoType);
      kpi.setProperty("/salesOrderType", defSoType);
      this._updateSalesOrderFilterDescription();
      this.onApplySalesOrderFilters();
    },

    async onApplyCreditMemoFilters(oEvent) {
      if (this._filterDebounceTimer) {
        clearTimeout(this._filterDebounceTimer);
      }
      if (oEvent && typeof oEvent.getParameter === "function") {
        const val = oEvent.getParameter("value");
        if (val !== undefined && String(val).trim() === "") {
          this._updateCreditMemoFilterDescription();
          return;
        }
      }
      const kpi = this.getView().getModel("kpi");
      const calendarDate = this._toIsoDate(kpi.getProperty("/calendarDate"));
      const defSoldTo = this._getDefaultFilter("soldToParty", DEFAULT_SOLD_TO);
      const defCreatedBy = this._getDefaultFilter("createdByUser", DEFAULT_CREATED_BY);
      const defCmType = this._getDefaultFilter("creditMemoType", DEFAULT_CREDIT_MEMO_TYPE);
      const defPoType = this._getDefaultFilter("customerPoType", DEFAULT_CUSTOMER_PO_TYPE);

      const cmParams = buildODataParams({
        soldToParty: kpi.getProperty("/cmSoldToParty") !== undefined ? kpi.getProperty("/cmSoldToParty") : defSoldTo,
        createdByUser: kpi.getProperty("/cmCreatedByUser") !== undefined ? kpi.getProperty("/cmCreatedByUser") : defCreatedBy,
        calendarDate,
        creditMemoType: kpi.getProperty("/creditMemoType") !== undefined ? kpi.getProperty("/creditMemoType") : defCmType,
        customerPoType: kpi.getProperty("/cmCustomerPoType") !== undefined ? kpi.getProperty("/cmCustomerPoType") : defPoType
      });

      kpi.setProperty("/busy", true);
      try {
        const res = await fetch(`${CM_KPI_PATH}${cmParams}`, {
          method: "GET",
          headers: this._kpiHeaders(),
          credentials: "same-origin"
        });
        if (!res.ok) {
          throw new Error(this._extractError(await res.text(), res.status));
        }
        const data = await res.json();
        this._applyCreditMemoKpis(kpi, data);
        MessageToast.show("Credit Memo filter applied");
      } catch (err) {
        const msg = err?.message || "Failed to load Credit Memo KPIs";
        MessageBox.error(msg, { title: "Credit Memo Filter Failed" });
      } finally {
        kpi.setProperty("/busy", false);
      }
    },

    onResetCreditMemoFiltersToDefault() {
      const kpi = this.getView().getModel("kpi");
      const defSoldTo = this._getDefaultFilter("soldToParty", DEFAULT_SOLD_TO);
      const defCreatedBy = this._getDefaultFilter("createdByUser", DEFAULT_CREATED_BY);
      const defPoType = this._getDefaultFilter("customerPoType", DEFAULT_CUSTOMER_PO_TYPE);
      const defCmType = this._getDefaultFilter("creditMemoType", DEFAULT_CREDIT_MEMO_TYPE);

      kpi.setProperty("/cmSoldToParty", defSoldTo);
      kpi.setProperty("/cmCreatedByUser", defCreatedBy);
      kpi.setProperty("/cmCustomerPoType", defPoType);
      kpi.setProperty("/creditMemoType", defCmType);
      this._updateCreditMemoFilterDescription();
      this.onApplyCreditMemoFilters();
    },

    async onApplyPaymentDgFilters(oEvent) {
      if (this._filterDebounceTimer) {
        clearTimeout(this._filterDebounceTimer);
      }
      if (oEvent && typeof oEvent.getParameter === "function") {
        const val = oEvent.getParameter("value");
        if (val !== undefined && String(val).trim() === "") {
          this._updatePaymentDgFilterDescription();
          return;
        }
      }
      const kpi = this.getView().getModel("kpi");
      const calendarDate = this._toIsoDate(kpi.getProperty("/calendarDate"));
      const defCreatedBy = this._getDefaultFilter("createdByUser", DEFAULT_CREATED_BY);
      const defDocType = this._getDefaultFilter("paymentDocumentType", DEFAULT_PAYMENT_DOCUMENT_TYPE);
      const defLedger = this._getDefaultFilter("paymentLedger", DEFAULT_PAYMENT_LEDGER);

      const dgParams = buildODataParams({
        createdByUser: kpi.getProperty("/dgCreatedByUser") !== undefined ? kpi.getProperty("/dgCreatedByUser") : defCreatedBy,
        calendarDate,
        documentType: kpi.getProperty("/paymentDocumentType") !== undefined ? kpi.getProperty("/paymentDocumentType") : defDocType,
        ledger: kpi.getProperty("/paymentLedger") !== undefined ? kpi.getProperty("/paymentLedger") : defLedger
      });

      kpi.setProperty("/busy", true);
      try {
        const res = await fetch(`${DG_KPI_PATH}${dgParams}`, {
          method: "GET",
          headers: this._kpiHeaders(),
          credentials: "same-origin"
        });
        if (!res.ok) {
          throw new Error(this._extractError(await res.text(), res.status));
        }
        const data = await res.json();
        this._applyPaymentDgKpis(kpi, data);
        MessageToast.show("Payment filter applied");
      } catch (err) {
        const msg = err?.message || "Failed to load Payment KPIs";
        MessageBox.error(msg, { title: "Payment Filter Failed" });
      } finally {
        kpi.setProperty("/busy", false);
      }
    },

    onResetPaymentDgFiltersToDefault() {
      const kpi = this.getView().getModel("kpi");
      const defCreatedBy = this._getDefaultFilter("createdByUser", DEFAULT_CREATED_BY);
      const defDocType = this._getDefaultFilter("paymentDocumentType", DEFAULT_PAYMENT_DOCUMENT_TYPE);
      const defLedger = this._getDefaultFilter("paymentLedger", DEFAULT_PAYMENT_LEDGER);

      kpi.setProperty("/dgCreatedByUser", defCreatedBy);
      kpi.setProperty("/paymentDocumentType", defDocType);
      kpi.setProperty("/paymentLedger", defLedger);
      this._updatePaymentDgFilterDescription();
      this.onApplyPaymentDgFilters();
    },

    _applyExceptionKpis(kpi, data) {
      kpi.setProperty("/releasedShipment", this._formatSlice(data.releasedShipment || {}));
      kpi.setProperty("/deferredShipment", this._formatSlice(data.deferredShipment || {}));
      kpi.setProperty("/deferredReleasedShipment", this._formatSlice(data.deferredReleasedShipment || {}));
      kpi.setProperty("/salesOrderAmountMismatch", this._formatSlice(data.salesOrderAmountMismatch || {}));
      kpi.setProperty("/soAmountMismatch", this._formatSlice(data.salesOrderAmountMismatch || {}));
      kpi.setProperty("/missingSalesOrder", this._formatSlice(data.missingSalesOrder || {}));

      // SAP Orders breakdown by Amazon transaction status
      kpi.setProperty("/sapReleasedOrders", this._formatSlice(data.sapReleasedOrders || {}));
      kpi.setProperty("/sapDeferredOrders", this._formatSlice(data.sapDeferredOrders || {}));
      kpi.setProperty("/sapDeferredReleasedOrders", this._formatSlice(data.sapDeferredReleasedOrders || {}));
      kpi.setProperty("/sapReleasedCompletedOrders", this._formatSlice(data.sapReleasedCompletedOrders || {}));
      kpi.setProperty("/sapDeferredCompletedOrders", this._formatSlice(data.sapDeferredCompletedOrders || {}));
      kpi.setProperty("/sapDeferredReleasedCompletedOrders", this._formatSlice(data.sapDeferredReleasedCompletedOrders || {}));
      kpi.setProperty("/sapReleasedOpenOrders", this._formatSlice(data.sapReleasedOpenOrders || {}));
      kpi.setProperty("/sapDeferredOpenOrders", this._formatSlice(data.sapDeferredOpenOrders || {}));
      kpi.setProperty("/sapDeferredReleasedOpenOrders", this._formatSlice(data.sapDeferredReleasedOpenOrders || {}));

      kpi.setProperty("/releasedRefund", this._formatSlice(data.releasedRefund || {}));
      kpi.setProperty("/deferredRefund", this._formatSlice(data.deferredRefund || {}));
      kpi.setProperty("/deferredReleasedRefund", this._formatSlice(data.deferredReleasedRefund || {}));
      kpi.setProperty("/sapReleasedCreditMemos", this._formatSlice(data.sapReleasedCreditMemos || {}));
      kpi.setProperty("/sapDeferredCreditMemos", this._formatSlice(data.sapDeferredCreditMemos || {}));
      kpi.setProperty("/sapDeferredReleasedCreditMemos", this._formatSlice(data.sapDeferredReleasedCreditMemos || {}));
      kpi.setProperty("/sapReleasedCompletedCreditMemos", this._formatSlice(data.sapReleasedCompletedCreditMemos || {}));
      kpi.setProperty("/sapDeferredCompletedCreditMemos", this._formatSlice(data.sapDeferredCompletedCreditMemos || {}));
      kpi.setProperty("/sapDeferredReleasedCompletedCreditMemos", this._formatSlice(data.sapDeferredReleasedCompletedCreditMemos || {}));
      kpi.setProperty("/sapReleasedOpenCreditMemos", this._formatSlice(data.sapReleasedOpenCreditMemos || {}));
      kpi.setProperty("/sapDeferredOpenCreditMemos", this._formatSlice(data.sapDeferredOpenCreditMemos || {}));
      kpi.setProperty("/sapDeferredReleasedOpenCreditMemos", this._formatSlice(data.sapDeferredReleasedOpenCreditMemos || {}));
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
      const matched = Number(data.matchedCount) || items.filter((r) => r.category === "MATCHED").length;
      const totalExceptions = mismatch + missingOrder + missingRefund + blockedOrder + blockedRefund;

      if (!model.getProperty("/colFilter_category")) {
        model.setProperty("/colFilter_category", "ALL");
      }
      if (!model.getProperty("/colFilter_type")) {
        model.setProperty("/colFilter_type", "ALL");
      }
      if (!model.getProperty("/colFilter_accountType")) {
        model.setProperty("/colFilter_accountType", "ALL");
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
      if (!model.getProperty("/colFilter_finEventGroup")) {
        model.setProperty("/colFilter_finEventGroup", "ALL");
      }
      if (!model.getProperty("/colFilter_settlement")) {
        model.setProperty("/colFilter_settlement", "ALL");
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
      if (model.getProperty("/colFilter_s4PaymentDocument") === undefined) {
        model.setProperty("/colFilter_s4PaymentDocument", "");
      }
      if (model.getProperty("/colFilter_s4DocumentDate") === undefined) {
        model.setProperty("/colFilter_s4DocumentDate", "");
      }
      if (model.getProperty("/colFilter_deferredDate") === undefined) {
        model.setProperty("/colFilter_deferredDate", "");
      }
      if (!model.getProperty("/colFilter_status")) {
        model.setProperty("/colFilter_status", "ALL");
      }

      // Populate dynamic dropdown options for Account Type, Fin Event Group and Settlement
      const uniqueAccountTypes = Array.from(new Set(
        items.map((i) => (i.accountType || "").toString().trim()).filter(Boolean)
      )).sort();
      const accountTypeItems = [
        { key: "ALL", text: "All Acct Types" },
        ...uniqueAccountTypes.map((v) => ({ key: v, text: v }))
      ];
      model.setProperty("/availableAccountTypes", accountTypeItems);

      const uniqueEventGroups = Array.from(new Set(
        items.map((i) => (i.finEventGroup || "").toString().trim()).filter(Boolean)
      )).sort();
      const eventGroupItems = [
        { key: "ALL", text: "All Event Groups" },
        ...uniqueEventGroups.map((v) => ({ key: v, text: v }))
      ];
      model.setProperty("/availableFinEventGroups", eventGroupItems);

      const uniqueSettlements = Array.from(new Set(
        items.map((i) => (i.settlement || "").toString().trim()).filter(Boolean)
      )).sort();
      const settlementItems = [
        { key: "ALL", text: "All Settlements" },
        ...uniqueSettlements.map((v) => ({ key: v, text: v }))
      ];
      model.setProperty("/availableSettlements", settlementItems);

      const currentAccountType = model.getProperty("/colFilter_accountType");
      if (currentAccountType && currentAccountType !== "ALL" && !uniqueAccountTypes.includes(currentAccountType)) {
        model.setProperty("/colFilter_accountType", "ALL");
      }
      const currentEventGroup = model.getProperty("/colFilter_finEventGroup");
      if (currentEventGroup && currentEventGroup !== "ALL" && !uniqueEventGroups.includes(currentEventGroup)) {
        model.setProperty("/colFilter_finEventGroup", "ALL");
      }
      const currentSettlement = model.getProperty("/colFilter_settlement");
      if (currentSettlement && currentSettlement !== "ALL" && !uniqueSettlements.includes(currentSettlement)) {
        model.setProperty("/colFilter_settlement", "ALL");
      }

      if (!model.getProperty("/sortField")) {
        model.setProperty("/sortField", "");
        model.setProperty("/sortOrder", "asc");
      }
      this._updateSortIcons(model, model.getProperty("/sortField") || "", model.getProperty("/sortOrder") || "asc");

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
      model.setProperty("/totalExceptionCount", totalExceptions);
      model.setProperty("/totalExceptionCountDisplay", this._intFormat.format(totalExceptions));
      model.setProperty("/items", items);
      if (model.getProperty("/isLiveOrderActive")) {
        const liveId = model.getProperty("/activeLiveOrderId") || calendarDate;
        model.setProperty("/filterDescription", `Live Order: ${liveId} · ${TIMEZONE} · ${MARKETPLACE_ID}`);
        model.setProperty("/noDataTitle", `No records for Order ${liveId}`);
        model.setProperty("/noDataText", "No matching Amazon transactions or S/4HANA documents were found for this Order ID.");
      } else {
        model.setProperty(
          "/filterDescription",
          `${calendarDate} · ${TIMEZONE} · ${MARKETPLACE_ID}`
        );
        model.setProperty("/noDataTitle", "No exceptions found");
        model.setProperty("/noDataText", "No amount mismatch, missing document, or blocked transactions were returned for the selected date.");
      }

      // Compute and update SAP sales orders & credit memos status breakdowns on kpi model
      const kpi = this.getView().getModel("kpi");
      if (kpi) {
        let sapRel = data.sapReleasedOrders;
        let sapDef = data.sapDeferredOrders;
        let sapDefRel = data.sapDeferredReleasedOrders;
        let sapRelComp = data.sapReleasedCompletedOrders;
        let sapDefComp = data.sapDeferredCompletedOrders;
        let sapDefRelComp = data.sapDeferredReleasedCompletedOrders;
        let sapRelOpen = data.sapReleasedOpenOrders;
        let sapDefOpen = data.sapDeferredOpenOrders;
        let sapDefRelOpen = data.sapDeferredReleasedOpenOrders;

        let sapRelCm = data.sapReleasedCreditMemos;
        let sapDefCm = data.sapDeferredCreditMemos;
        let sapDefRelCm = data.sapDeferredReleasedCreditMemos;
        let sapRelCompCm = data.sapReleasedCompletedCreditMemos;
        let sapDefCompCm = data.sapDeferredCompletedCreditMemos;
        let sapDefRelCompCm = data.sapDeferredReleasedCompletedCreditMemos;
        let sapRelOpenCm = data.sapReleasedOpenCreditMemos;
        let sapDefOpenCm = data.sapDeferredOpenCreditMemos;
        let sapDefRelOpenCm = data.sapDeferredReleasedOpenCreditMemos;

        if (!sapRel || !sapDef || !sapDefRel || !sapRelCm || !sapDefCm || !sapDefRelCm) {
          const createSlices = () => ({
            rel: { count: 0, totalAmount: 0, currency: "USD" },
            def: { count: 0, totalAmount: 0, currency: "USD" },
            defRel: { count: 0, totalAmount: 0, currency: "USD" }
          });
          const soTotal = createSlices();
          const soComp = createSlices();
          const soOpen = createSlices();
          const cmTotal = createSlices();
          const cmComp = createSlices();
          const cmOpen = createSlices();

          const tally = (target, item, amt, cur) => {
            if (item.transactionStatus === "RELEASED") {
              target.rel.count += 1;
              target.rel.totalAmount += amt;
              target.rel.currency = cur;
            } else if (item.transactionStatus === "DEFERRED") {
              target.def.count += 1;
              target.def.totalAmount += amt;
              target.def.currency = cur;
            } else if (item.transactionStatus === "DEFERRED_RELEASED") {
              target.defRel.count += 1;
              target.defRel.totalAmount += amt;
              target.defRel.currency = cur;
            }
          };

          items.forEach((item) => {
            const amt = Math.abs(Number(item.s4Amount) || 0);
            const cur = item.currency || "USD";
            const proc = String(item.overallSDProcessStatus || "").trim().toUpperCase();
            const docDate = item.s4DocumentDate ? String(item.s4DocumentDate).slice(0, 10) : "";
            const isDocDateMatch = !calendarDate || (docDate && docDate === calendarDate);

            if (!isDocDateMatch) {
              return;
            }

            if (item.transactionType === "SHIPMENT" && item.s4Document && item.category !== "MISSING_ORDER") {
              tally(soTotal, item, amt, cur);
              if (proc === "C") tally(soComp, item, amt, cur);
              else if (proc === "A") tally(soOpen, item, amt, cur);
            } else if (item.transactionType === "REFUND" && item.s4Document && item.category !== "MISSING_REFUND") {
              tally(cmTotal, item, amt, cur);
              if (proc === "C") tally(cmComp, item, amt, cur);
              else if (proc === "A") tally(cmOpen, item, amt, cur);
            }
          });

          sapRel = sapRel || soTotal.rel;
          sapDef = sapDef || soTotal.def;
          sapDefRel = sapDefRel || soTotal.defRel;
          sapRelComp = sapRelComp || soComp.rel;
          sapDefComp = sapDefComp || soComp.def;
          sapDefRelComp = sapDefRelComp || soComp.defRel;
          sapRelOpen = sapRelOpen || soOpen.rel;
          sapDefOpen = sapDefOpen || soOpen.def;
          sapDefRelOpen = sapDefRelOpen || soOpen.defRel;

          sapRelCm = sapRelCm || cmTotal.rel;
          sapDefCm = sapDefCm || cmTotal.def;
          sapDefRelCm = sapDefRelCm || cmTotal.defRel;
          sapRelCompCm = sapRelCompCm || cmComp.rel;
          sapDefCompCm = sapDefCompCm || cmComp.def;
          sapDefRelCompCm = sapDefRelCompCm || cmComp.defRel;
          sapRelOpenCm = sapRelOpenCm || cmOpen.rel;
          sapDefOpenCm = sapDefOpenCm || cmOpen.def;
          sapDefRelOpenCm = sapDefRelOpenCm || cmOpen.defRel;
        }

        kpi.setProperty("/sapReleasedOrders", this._formatSlice(sapRel));
        kpi.setProperty("/sapDeferredOrders", this._formatSlice(sapDef));
        kpi.setProperty("/sapDeferredReleasedOrders", this._formatSlice(sapDefRel));
        kpi.setProperty("/sapReleasedCompletedOrders", this._formatSlice(sapRelComp));
        kpi.setProperty("/sapDeferredCompletedOrders", this._formatSlice(sapDefComp));
        kpi.setProperty("/sapDeferredReleasedCompletedOrders", this._formatSlice(sapDefRelComp));
        kpi.setProperty("/sapReleasedOpenOrders", this._formatSlice(sapRelOpen));
        kpi.setProperty("/sapDeferredOpenOrders", this._formatSlice(sapDefOpen));
        kpi.setProperty("/sapDeferredReleasedOpenOrders", this._formatSlice(sapDefRelOpen));

        kpi.setProperty("/sapReleasedCreditMemos", this._formatSlice(sapRelCm));
        kpi.setProperty("/sapDeferredCreditMemos", this._formatSlice(sapDefCm));
        kpi.setProperty("/sapDeferredReleasedCreditMemos", this._formatSlice(sapDefRelCm));
        kpi.setProperty("/sapReleasedCompletedCreditMemos", this._formatSlice(sapRelCompCm));
        kpi.setProperty("/sapDeferredCompletedCreditMemos", this._formatSlice(sapDefCompCm));
        kpi.setProperty("/sapDeferredReleasedCompletedCreditMemos", this._formatSlice(sapDefRelCompCm));
        kpi.setProperty("/sapReleasedOpenCreditMemos", this._formatSlice(sapRelOpenCm));
        kpi.setProperty("/sapDeferredOpenCreditMemos", this._formatSlice(sapDefOpenCm));
        kpi.setProperty("/sapDeferredReleasedOpenCreditMemos", this._formatSlice(sapDefRelOpenCm));
      }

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

    _buildDateVariants(rawDateStr) {
      if (!rawDateStr) return [];
      const str = String(rawDateStr).trim();
      if (!str) return [];
      const variants = [str.toLowerCase()];

      // 1. Check for ISO or hyphen-separated dates: YYYY-MM-DD
      const isoMatch = str.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
      let y = "", m = "", d = "";
      if (isoMatch) {
        y = isoMatch[1];
        m = isoMatch[2].padStart(2, "0");
        d = isoMatch[3].padStart(2, "0");
      } else {
        const dt = new Date(str);
        if (!isNaN(dt.getTime())) {
          y = String(dt.getUTCFullYear());
          m = String(dt.getUTCMonth() + 1).padStart(2, "0");
          d = String(dt.getUTCDate()).padStart(2, "0");
        }
      }

      if (y && m && d) {
        const mInt = parseInt(m, 10);
        const dInt = parseInt(d, 10);
        const monthNamesShort = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
        const monthNamesFull = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
        const mShort = monthNamesShort[mInt - 1] || "";
        const mFull = monthNamesFull[mInt - 1] || "";

        variants.push(
          `${y}-${m}-${d}`,
          `${y}-${mInt}-${dInt}`,
          `${m}/${d}/${y}`,
          `${mInt}/${dInt}/${y}`,
          `${m}/${d}`,
          `${mInt}/${dInt}`,
          `${m}-${d}-${y}`,
          `${mInt}-${dInt}-${y}`,
          `${d}.${m}.${y}`,
          `${dInt}.${mInt}.${y}`,
          `${d}-${m}-${y}`,
          `${d}/${m}/${y}`,
          `${y}/${m}/${d}`,
          `${y}${m}${d}`,
          `${mShort} ${dInt}`,
          `${mShort} ${d}`,
          `${mShort} ${dInt}, ${y}`,
          `${mShort} ${dInt} ${y}`,
          `${mFull} ${dInt}`,
          `${mFull} ${dInt}, ${y}`,
          `${mFull} ${dInt} ${y}`
        );
      }
      return variants;
    },

    _formatExceptionRow(row) {
      const amazonAmount = Number(row.amazonAmount) || 0;
      let s4Amount = Number(row.s4Amount) || 0;
      const type = String(row.transactionType || "").toUpperCase();
      const rawStatus = String(row.transactionStatus || "").trim();
      const statusNorm = rawStatus.toUpperCase().replace(/[-\s]/g, "_");
      const category = String(row.category || "").toUpperCase();
      if ((type === "REFUND" || category === "BLOCKED_REFUND" || category === "MISSING_REFUND") && s4Amount !== 0) {
        s4Amount = -Math.abs(s4Amount);
      }
      const postedDatePst = this._formatPostedDatePst(row.postedDate);

      let categoryState = "None";
      if (category === "AMOUNT_MISMATCH" || category === "BLOCKED_ORDER" || category === "BLOCKED_REFUND") {
        categoryState = "Warning";
      } else if (category === "MISSING_ORDER" || category === "MISSING_REFUND") {
        categoryState = "Error";
      } else if (category === "MATCHED" || category === "POSTED_IN_1809") {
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

      const deferredDatePst = this._formatPostedDatePst(row.deferredDate) || row.deferredDate || "";
      const dateSearchVariants = [
        ...this._buildDateVariants(postedDatePst),
        ...this._buildDateVariants(row.postedDate),
        ...this._buildDateVariants(row.s4DocumentDate),
        ...this._buildDateVariants(deferredDatePst),
        ...this._buildDateVariants(row.deferredDate)
      ].join(" ");

      return {
        ...row,
        deferredDate: deferredDatePst,
        deferredTransactionId: row.deferredTransactionId || "",
        s4Amount,
        transactionType: type,
        transactionStatus: statusFormatted,
        transactionStatusKey: statusNorm,
        status: statusFormatted,
        finEventGroup: row.finEventGroup || "",
        settlement: row.settlement || "",
        s4Document: row.s4Document || "",
        s4PaymentDocument: row.s4PaymentDocument || "",
        s4DocumentDate: row.s4DocumentDate || "",
        postedDatePst,
        postedDate: postedDatePst || row.postedDate || "",
        dateSearchVariants,
        amazonAmountDisplay: this._amountFormat.format(amazonAmount),
        s4AmountDisplay: this._amountFormat.format(s4Amount),
        categoryState,
        statusState
      };
    },

    onColFilterChange() {
      this._applyCategoryFilter();
    },

    onColFilterS4DocDateChange(event) {
      const model = this.getView().getModel("exceptions");
      if (!model) return;

      const dateValue = event.getParameter("value") || "";
      const valid = event.getParameter("valid");

      if (valid !== false) {
        model.setProperty("/colFilter_s4DocumentDate", dateValue);
      } else {
        const raw = (event.getSource() && typeof event.getSource().getValue === "function")
          ? event.getSource().getValue()
          : "";
        model.setProperty("/colFilter_s4DocumentDate", raw);
      }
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
      const isClear = !!event.getParameter("clearButtonPressed");
      let query = "";
      if (!isClear) {
        const qParam = event.getParameter("query");
        const vParam = event.getParameter("newValue");
        query = (qParam !== undefined ? qParam : (vParam !== undefined ? vParam : "")).trim().toLowerCase();
      }

      const searchField = event.getSource();
      if (isClear && searchField && typeof searchField.setValue === "function") {
        searchField.setValue("");
      }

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
          const searchField = this.byId("dashboardGlobalSearch");
          if (searchField && typeof searchField.setValue === "function") {
            searchField.setValue("");
          }
          break;
        case "category":
          model.setProperty("/colFilter_category", "ALL");
          model.setProperty("/categoryFilter", "ALL");
          break;
        case "type":
          model.setProperty("/colFilter_type", "ALL");
          break;
        case "accountType":
          model.setProperty("/colFilter_accountType", "ALL");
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
          model.setProperty("/colFilter_finEventGroup", "ALL");
          break;
        case "settlement":
          model.setProperty("/colFilter_settlement", "ALL");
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
        case "s4PaymentDocument":
          model.setProperty("/colFilter_s4PaymentDocument", "");
          break;
        case "s4DocumentDate":
          model.setProperty("/colFilter_s4DocumentDate", "");
          const df = this.byId("colFilter_s4DocumentDate");
          if (df && typeof df.setValue === "function") {
            df.setValue("");
          }
          break;
        case "deferredDate":
          model.setProperty("/colFilter_deferredDate", "");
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
      const colAccountType = model.getProperty("/colFilter_accountType") || "ALL";
      const colOrderId = (model.getProperty("/colFilter_orderId") || "").trim().toLowerCase();
      const colDocId = (model.getProperty("/colFilter_documentId") || "").trim().toLowerCase();
      const colPostedDate = (model.getProperty("/colFilter_postedDate") || "").trim().toLowerCase();
      const colFinEventGroup = model.getProperty("/colFilter_finEventGroup") || "ALL";
      const colSettlement = model.getProperty("/colFilter_settlement") || "ALL";
      const colAmzAmount = (model.getProperty("/colFilter_amazonAmount") || "").trim();
      const colS4Amount = (model.getProperty("/colFilter_s4Amount") || "").trim();
      const colS4Doc = (model.getProperty("/colFilter_s4Document") || "").trim().toLowerCase();
      const colS4PaymentDoc = (model.getProperty("/colFilter_s4PaymentDocument") || "").trim().toLowerCase();
      const colS4DocDate = (model.getProperty("/colFilter_s4DocumentDate") || "").trim().toLowerCase();
      const colDeferredDate = (model.getProperty("/colFilter_deferredDate") || "").trim().toLowerCase();
      const colStatus = model.getProperty("/colFilter_status") || "ALL";
      const query = (model.getProperty("/searchQuery") || "").trim().toLowerCase();
      const items = model.getProperty("/items") || [];

      let visible = items;

      // 1. Column Category filter
      if (colCat !== "ALL") {
        if (colCat === "EXCEPTIONS_ONLY") {
          visible = visible.filter((row) => row.category !== "MATCHED");
        } else {
          visible = visible.filter((row) => row.category === colCat);
        }
      }

      // 2. Column Type filter
      if (colType !== "ALL") {
        visible = visible.filter(
          (row) => String(row.transactionType || "").toUpperCase() === colType
        );
      }

      // 2b. Column Account Type filter
      if (colAccountType !== "ALL") {
        visible = visible.filter((row) =>
          String(row.accountType || "").trim() === colAccountType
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

      // 4b. Column Fin Event Group dropdown filter
      if (colFinEventGroup !== "ALL") {
        visible = visible.filter((row) =>
          String(row.finEventGroup || "").trim() === colFinEventGroup
        );
      }

      // 4c. Column Settlement dropdown filter
      if (colSettlement !== "ALL") {
        visible = visible.filter((row) =>
          String(row.settlement || "").trim() === colSettlement
        );
      }

      // 5. Column Amazon Amount filter (supports exact like 2.94, partial, or operators >=, >, <=, <)
      if (colAmzAmount) {
        const raw = colAmzAmount.trim();
        if (raw.startsWith(">=")) {
          const n = parseFloat(raw.slice(2).replace(/[^0-9.-]+/g, ""));
          if (!isNaN(n)) visible = visible.filter((row) => Number(row.amazonAmount) >= n);
        } else if (raw.startsWith(">")) {
          const n = parseFloat(raw.slice(1).replace(/[^0-9.-]+/g, ""));
          if (!isNaN(n)) visible = visible.filter((row) => Number(row.amazonAmount) > n);
        } else if (raw.startsWith("<=")) {
          const n = parseFloat(raw.slice(2).replace(/[^0-9.-]+/g, ""));
          if (!isNaN(n)) visible = visible.filter((row) => Number(row.amazonAmount) <= n);
        } else if (raw.startsWith("<")) {
          const n = parseFloat(raw.slice(1).replace(/[^0-9.-]+/g, ""));
          if (!isNaN(n)) visible = visible.filter((row) => Number(row.amazonAmount) < n);
        } else {
          const clean = raw.replace(/[$ ]/g, "").toLowerCase();
          const n = parseFloat(clean);
          visible = visible.filter((row) => {
            const val = Number(row.amazonAmount) || 0;
            if (!isNaN(n) && (Math.abs(val - n) < 0.01 || Math.abs(Math.abs(val) - Math.abs(n)) < 0.01)) {
              return true;
            }
            return String(val).toLowerCase().includes(clean) ||
                   String(row.amazonAmountDisplay || "").toLowerCase().includes(clean);
          });
        }
      }

      // 6. Column S/4 Amount filter (supports exact like 2.94, partial, or operators >=, >, <=, <)
      if (colS4Amount) {
        const raw = colS4Amount.trim();
        if (raw.startsWith(">=")) {
          const n = parseFloat(raw.slice(2).replace(/[^0-9.-]+/g, ""));
          if (!isNaN(n)) visible = visible.filter((row) => Number(row.s4Amount) >= n);
        } else if (raw.startsWith(">")) {
          const n = parseFloat(raw.slice(1).replace(/[^0-9.-]+/g, ""));
          if (!isNaN(n)) visible = visible.filter((row) => Number(row.s4Amount) > n);
        } else if (raw.startsWith("<=")) {
          const n = parseFloat(raw.slice(2).replace(/[^0-9.-]+/g, ""));
          if (!isNaN(n)) visible = visible.filter((row) => Number(row.s4Amount) <= n);
        } else if (raw.startsWith("<")) {
          const n = parseFloat(raw.slice(1).replace(/[^0-9.-]+/g, ""));
          if (!isNaN(n)) visible = visible.filter((row) => Number(row.s4Amount) < n);
        } else {
          const clean = raw.replace(/[$ ]/g, "").toLowerCase();
          const n = parseFloat(clean);
          visible = visible.filter((row) => {
            const val = Number(row.s4Amount) || 0;
            if (!isNaN(n) && (Math.abs(val - n) < 0.01 || Math.abs(Math.abs(val) - Math.abs(n)) < 0.01)) {
              return true;
            }
            return String(val).toLowerCase().includes(clean) ||
                   String(row.s4AmountDisplay || "").toLowerCase().includes(clean);
          });
        }
      }

      // 7. Column S/4 Document filter
      if (colS4Doc) {
        visible = visible.filter((row) =>
          String(row.s4Document || "").toLowerCase().includes(colS4Doc)
        );
      }

      // 7a. Column SAP Payment Document filter
      if (colS4PaymentDoc) {
        visible = visible.filter((row) =>
          String(row.s4PaymentDocument || "").toLowerCase().includes(colS4PaymentDoc)
        );
      }

      // 7b. Column SAP Document Date filter
      if (colS4DocDate) {
        visible = visible.filter((row) => {
          const docDateStr = String(row.s4DocumentDate || "").toLowerCase();
          if (docDateStr.includes(colS4DocDate)) return true;
          const variants = this._buildDateVariants(row.s4DocumentDate);
          return variants.some((v) => v === colS4DocDate || v.includes(colS4DocDate));
        });
      }

      // 7c. Column Deferred Date filter
      if (colDeferredDate) {
        visible = visible.filter((row) => {
          const defDateStr = String(row.deferredDate || "").toLowerCase();
          if (defDateStr.includes(colDeferredDate)) return true;
          const variants = this._buildDateVariants(row.deferredDate);
          return variants.some((v) => v === colDeferredDate || v.includes(colDeferredDate));
        });
      }

      // 8. Column Status filter
      if (colStatus !== "ALL") {
        visible = visible.filter((row) => {
          const s = String(row.transactionStatusKey || row.transactionStatus || "").toUpperCase().replace(/[-\s]/g, "_");
          return s === colStatus || s === String(colStatus).toUpperCase();
        });
      }

      // 9. Global Search Query (Searches across ALL column values, dates in any format, and fields)
      if (query) {
        const queryClean = query.replace(/[$ ,]/g, "").toLowerCase();
        // Only treat as numeric amount query if queryClean is strictly a numeric literal (not a date with dashes/slashes)
        const isNumericQuery = /^[+-]?\d+(?:\.\d+)?$/.test(queryClean);
        const queryNum = isNumericQuery ? parseFloat(queryClean) : NaN;
        const hasNum = !isNaN(queryNum);

        visible = visible.filter((row) => {
          // 1. Date match across all representations (YYYY-MM-DD, MM/DD/YYYY, DD.MM.YYYY, Month Day, timestamps, etc.)
          if (row.dateSearchVariants && row.dateSearchVariants.includes(query)) {
            return true;
          }

          // 2. Text match across all visible columns & attributes
          const textMatch =
            String(row.orderId || "").toLowerCase().includes(query) ||
            String(row.documentId || "").toLowerCase().includes(query) ||
            String(row.amazonDocument || "").toLowerCase().includes(query) ||
            String(row.postedDatePst || "").toLowerCase().includes(query) ||
            String(row.postedDate || "").toLowerCase().includes(query) ||
            String(row.finEventGroup || "").toLowerCase().includes(query) ||
            String(row.financialEventGroupId || "").toLowerCase().includes(query) ||
            String(row.settlement || "").toLowerCase().includes(query) ||
            String(row.settlementId || "").toLowerCase().includes(query) ||
            String(row.s4Document || "").toLowerCase().includes(query) ||
            String(row.s4PaymentDocument || "").toLowerCase().includes(query) ||
            String(row.s4DocumentDate || "").toLowerCase().includes(query) ||
            String(row.categoryLabel || "").toLowerCase().includes(query) ||
            String(row.category || "").toLowerCase().includes(query) ||
            String(row.category || "").toLowerCase().replace(/_/g, " ").includes(query) ||
            String(row.transactionType || "").toLowerCase().includes(query) ||
            String(row.accountType || "").toLowerCase().includes(query) ||
            String(row.transactionStatus || "").toLowerCase().includes(query) ||
            String(row.transactionStatus || "").toLowerCase().replace(/_/g, " ").includes(query) ||
            String(row.transactionStatusKey || "").toLowerCase().includes(query) ||
            String(row.currency || "").toLowerCase().includes(query) ||
            String(row.transactionId || "").toLowerCase().includes(query) ||
            String(row.amazonAmountDisplay || "").toLowerCase().includes(query) ||
            String(row.s4AmountDisplay || "").toLowerCase().includes(query);

          if (textMatch) return true;

          // 3. Numeric and amount matches (Amazon Amount & S/4 Amount)
          if (isNumericQuery) {
            const amzVal = Number(row.amazonAmount) || 0;
            const s4Val = Number(row.s4Amount) || 0;

            if (String(amzVal).toLowerCase().includes(queryClean) ||
                String(s4Val).toLowerCase().includes(queryClean)) {
              return true;
            }

            if (hasNum) {
              if (Math.abs(amzVal - queryNum) < 0.01 || Math.abs(Math.abs(amzVal) - Math.abs(queryNum)) < 0.01) {
                return true;
              }
              if (Math.abs(s4Val - queryNum) < 0.01 || Math.abs(Math.abs(s4Val) - Math.abs(queryNum)) < 0.01) {
                return true;
              }
            }
          }

          return false;
        });
      }

      // 10. Active filter indicators and chips
      const hasCatFilter = colCat !== "ALL";
      const hasTypeFilter = colType !== "ALL";
      const hasAccountTypeFilter = colAccountType !== "ALL";
      const hasOrderIdFilter = !!colOrderId;
      const hasDocIdFilter = !!colDocId;
      const hasPostedDateFilter = !!colPostedDate;
      const hasFinEventGroupFilter = colFinEventGroup !== "ALL" && !!colFinEventGroup;
      const hasSettlementFilter = colSettlement !== "ALL" && !!colSettlement;
      const hasAmzAmountFilter = !!colAmzAmount;
      const hasS4AmountFilter = !!colS4Amount;
      const hasS4DocFilter = !!colS4Doc;
      const hasS4PaymentDocFilter = !!colS4PaymentDoc;
      const hasS4DocDateFilter = !!colS4DocDate;
      const hasDeferredDateFilter = !!colDeferredDate;
      const hasStatusFilter = colStatus !== "ALL";
      const hasQueryFilter = !!query;

      let colFilterCount = 0;
      if (hasTypeFilter) colFilterCount++;
      if (hasAccountTypeFilter) colFilterCount++;
      if (hasOrderIdFilter) colFilterCount++;
      if (hasDocIdFilter) colFilterCount++;
      if (hasPostedDateFilter) colFilterCount++;
      if (hasFinEventGroupFilter) colFilterCount++;
      if (hasSettlementFilter) colFilterCount++;
      if (hasAmzAmountFilter) colFilterCount++;
      if (hasS4AmountFilter) colFilterCount++;
      if (hasS4DocFilter) colFilterCount++;
      if (hasS4PaymentDocFilter) colFilterCount++;
      if (hasS4DocDateFilter) colFilterCount++;
      if (hasDeferredDateFilter) colFilterCount++;
      if (hasStatusFilter) colFilterCount++;

      const totalActiveFilterCount = colFilterCount + (hasCatFilter ? 1 : 0) + (hasQueryFilter ? 1 : 0);
      const hasActiveFilters = totalActiveFilterCount > 0;
      const hasActiveColFilters = colFilterCount > 0;

      model.setProperty("/hasActiveFilters", hasActiveFilters);
      model.setProperty("/hasActiveColFilters", hasActiveColFilters);
      model.setProperty("/activeFilterCount", totalActiveFilterCount);
      model.setProperty("/filterButtonText", colFilterCount > 0 ? `Filters (${colFilterCount})` : "Filters");

      // Active state flags for the KPI chips
      model.setProperty("/isMatchedActive", colCat === "MATCHED");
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
          EXCEPTIONS_ONLY: "Exceptions Only",
          MATCHED: "Matched",
          POSTED_IN_1809: "Posted in 1809",
          AMOUNT_MISMATCH: "Amt Mismatch",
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
      if (hasAccountTypeFilter) {
        activeChips.push({ filterKey: "accountType", label: `Acct Type: ${colAccountType}` });
      }
      if (hasOrderIdFilter) {
        activeChips.push({ filterKey: "orderId", label: `Order ID: ${colOrderId}` });
      }
      if (hasDocIdFilter) {
        activeChips.push({ filterKey: "documentId", label: `Amz Doc: ${colDocId}` });
      }
      if (hasPostedDateFilter) {
        activeChips.push({ filterKey: "postedDate", label: `Posted Date: ${colPostedDate}` });
      }
      if (hasFinEventGroupFilter) {
        activeChips.push({ filterKey: "finEventGroup", label: `Fin Event Group: ${colFinEventGroup}` });
      }
      if (hasSettlementFilter) {
        activeChips.push({ filterKey: "settlement", label: `Settlement: ${colSettlement}` });
      }
      if (hasAmzAmountFilter) {
        activeChips.push({ filterKey: "amazonAmount", label: `Amz Amt: ${colAmzAmount}` });
      }
      if (hasS4AmountFilter) {
        activeChips.push({ filterKey: "s4Amount", label: `SAP Amt: ${colS4Amount}` });
      }
      if (hasS4DocFilter) {
        activeChips.push({ filterKey: "s4Document", label: `SAP SD Doc: ${colS4Doc}` });
      }
      if (hasS4PaymentDocFilter) {
        activeChips.push({ filterKey: "s4PaymentDocument", label: `SAP Pay Doc: ${colS4PaymentDoc}` });
      }
      if (hasS4DocDateFilter) {
        activeChips.push({ filterKey: "s4DocumentDate", label: `SAP Doc Date: ${colS4DocDate}` });
      }
      if (hasDeferredDateFilter) {
        activeChips.push({ filterKey: "deferredDate", label: `Deferred Date: ${colDeferredDate}` });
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

      // 12. Calculate Subtotal Amounts for visible rows (only include Shipment and Refund transaction types)
      let subtotalAmz = 0;
      let subtotalS4 = 0;
      let totalDiff = 0;
      visible.forEach((r) => {
        const type = String(r.transactionType || r.type || "").trim().toUpperCase();
        if (type !== "SHIPMENT" && type !== "REFUND") {
          return;
        }

        const amz = Number(r.amazonAmount) || 0;
        const s4 = Number(r.s4Amount) || 0;
        subtotalAmz += amz;
        subtotalS4 += s4;

        // Since credit memo (refund) amounts for both Amazon and SAP are inverted (negative),
        // row difference is simply amz - s4 across all transaction types.
        const rowDiff = amz - s4;
        totalDiff += rowDiff;
      });

      const isVarianceZero = Math.abs(totalDiff) < 0.005;
      const diff = isVarianceZero ? 0 : totalDiff;

      model.setProperty("/subtotalAmazonAmount", subtotalAmz);
      model.setProperty("/subtotalAmazonAmountDisplay", `${this._amountFormat.format(subtotalAmz)} USD`);
      model.setProperty("/subtotalAmazonBadge", `Amz: ${this._amountFormat.format(subtotalAmz)} USD`);
      model.setProperty("/subtotalS4Amount", subtotalS4);
      model.setProperty("/subtotalS4AmountDisplay", `${this._amountFormat.format(subtotalS4)} USD`);
      model.setProperty("/subtotalSapBadge", `SAP: ${this._amountFormat.format(subtotalS4)} USD`);
      model.setProperty("/subtotalDiff", diff);
      model.setProperty("/isVarianceZero", isVarianceZero);
      model.setProperty("/isVarianceNonZero", !isVarianceZero);

      const diffSign = diff > 0 ? "+" : "";
      const diffFormatted = `${diffSign}${this._amountFormat.format(diff)} USD`;
      model.setProperty("/subtotalDiffDisplay", diffFormatted);
      model.setProperty("/subtotalDiffBadge", `Variance: ${diffFormatted}`);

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
        accountType: "Acct Type",
        orderId: "Order ID",
        documentId: "Amz Doc",
        postedDate: "Posted Date (PST)",
        finEventGroup: "Fin Event Group",
        settlement: "Settlement",
        amazonAmount: "Amz Amt",
        s4Amount: "SAP Amt",
        s4Document: "SAP SD Doc",
        s4PaymentDocument: "SAP Pay Doc",
        s4DocumentDate: "SAP Doc Date",
        deferredDate: "Deferred Date",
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
        "accountType",
        "orderId",
        "documentId",
        "postedDate",
        "finEventGroup",
        "settlement",
        "amazonAmount",
        "s4Amount",
        "s4Document",
        "s4PaymentDocument",
        "s4DocumentDate",
        "deferredDate",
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
    onSortAccountType() { this.onSort("accountType"); },
    onSortOrderId() { this.onSort("orderId"); },
    onSortDocumentId() { this.onSort("documentId"); },
    onSortPostedDate() { this.onSort("postedDate"); },
    onSortFinEventGroup() { this.onSort("finEventGroup"); },
    onSortSettlement() { this.onSort("settlement"); },
    onSortAmazonAmount() { this.onSort("amazonAmount"); },
    onSortS4Amount() { this.onSort("s4Amount"); },
    onSortS4Document() { this.onSort("s4Document"); },
    onSortS4PaymentDocument() { this.onSort("s4PaymentDocument"); },
    onSortS4DocumentDate() { this.onSort("s4DocumentDate"); },
    onSortDeferredDate() { this.onSort("deferredDate"); },
    onSortStatus() { this.onSort("transactionStatus"); },

    onSortAmazonAmountDesc() {
      const model = this.getView().getModel("exceptions");
      if (!model) return;
      model.setProperty("/sortField", "amazonAmount");
      model.setProperty("/sortOrder", "desc");
      this._updateSortIcons(model, "amazonAmount", "desc");
      this._applyCategoryFilter();
      MessageToast.show("Sorted: Amz Amt (High → Low)");
    },

    onSortAmazonAmountAsc() {
      const model = this.getView().getModel("exceptions");
      if (!model) return;
      model.setProperty("/sortField", "amazonAmount");
      model.setProperty("/sortOrder", "asc");
      this._updateSortIcons(model, "amazonAmount", "asc");
      this._applyCategoryFilter();
      MessageToast.show("Sorted: Amz Amt (Low → High)");
    },

    onSortS4AmountDesc() {
      const model = this.getView().getModel("exceptions");
      if (!model) return;
      model.setProperty("/sortField", "s4Amount");
      model.setProperty("/sortOrder", "desc");
      this._updateSortIcons(model, "s4Amount", "desc");
      this._applyCategoryFilter();
      MessageToast.show("Sorted: SAP Amt (High → Low)");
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
      model.setProperty("/colFilter_accountType", "ALL");
      model.setProperty("/colFilter_orderId", "");
      model.setProperty("/colFilter_documentId", "");
      model.setProperty("/colFilter_postedDate", "");
      model.setProperty("/colFilter_finEventGroup", "ALL");
      model.setProperty("/colFilter_settlement", "ALL");
      model.setProperty("/colFilter_amazonAmount", "");
      model.setProperty("/colFilter_s4Amount", "");
      model.setProperty("/colFilter_s4Document", "");
      model.setProperty("/colFilter_s4PaymentDocument", "");
      model.setProperty("/colFilter_s4DocumentDate", "");
      model.setProperty("/colFilter_deferredDate", "");
      const dateFilter = this.byId("colFilter_s4DocumentDate");
      if (dateFilter && typeof dateFilter.setValue === "function") {
        dateFilter.setValue("");
      }
      model.setProperty("/colFilter_status", "ALL");
      model.setProperty("/searchQuery", "");
      const searchField = this.byId("dashboardGlobalSearch");
      if (searchField && typeof searchField.setValue === "function") {
        searchField.setValue("");
      }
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
        "Acct Type": row.accountType || "",
        "Order ID": row.orderId || "",
        "Amz Document": row.documentId || "",
        "Fin Event Group": row.finEventGroup || "",
        "Settlement": row.settlement || "",
        "Amz Amt": row.amazonAmount !== null && row.amazonAmount !== undefined ? Number(row.amazonAmount) : null,
        "SAP Amt": row.s4Amount !== null && row.s4Amount !== undefined ? Number(row.s4Amount) : null,
        "Currency": row.currency || "USD",
        "SAP SD Document": row.s4Document || "",
        "SAP Payment Document": row.s4PaymentDocument || "",
        "SAP Document Date": row.s4DocumentDate || "",
        "Deferred Date": row.deferredDate || "",
        "Deferred Tx ID": row.deferredTransactionId || "",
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

      const columnsMap = this._tablePersoModel?.getProperty("/columnsMap");
      const exItems = rawRows.map((row) => {
        const item = {};
        if (!columnsMap || columnsMap.colReportCategory?.visible !== false) {
          item["Category"] = row.categoryLabel || row.category || "";
          item["Category Code"] = row.category || "";
        }
        if (!columnsMap || columnsMap.colReportType?.visible !== false) item["Type"] = row.transactionType || "";
        if (!columnsMap || columnsMap.colReportAccountType?.visible !== false) item["Acct Type"] = row.accountType || "";
        if (!columnsMap || columnsMap.colReportOrderId?.visible !== false) item["Order ID"] = row.orderId || "";
        if (!columnsMap || columnsMap.colReportDocumentId?.visible !== false) item["Amz Doc"] = row.documentId || "";
        if (!columnsMap || columnsMap.colReportFinEventGroup?.visible !== false) item["Fin Event Group"] = row.finEventGroup || "";
        if (!columnsMap || columnsMap.colReportSettlement?.visible !== false) item["Settlement"] = row.settlement || "";
        if (!columnsMap || columnsMap.colReportAmazonAmount?.visible !== false) {
          item["Amz Amt"] = row.amazonAmount !== null && row.amazonAmount !== undefined ? Number(row.amazonAmount) : null;
        }
        if (!columnsMap || columnsMap.colReportS4Amount?.visible !== false) {
          item["SAP Amt"] = row.s4Amount !== null && row.s4Amount !== undefined ? Number(row.s4Amount) : null;
        }
        item["Currency"] = row.currency || "USD";
        if (!columnsMap || columnsMap.colReportS4Document?.visible !== false) item["SAP SD Doc"] = row.s4Document || "";
        if (!columnsMap || columnsMap.colReportS4PaymentDocument?.visible !== false) item["SAP Pay Doc"] = row.s4PaymentDocument || "";
        if (!columnsMap || columnsMap.colReportS4DocumentDate?.visible !== false) item["SAP Doc Date"] = row.s4DocumentDate || "";
        if (!columnsMap || columnsMap.colReportDeferredDate?.visible !== false) item["Deferred Date"] = row.deferredDate || "";
        if (!columnsMap || columnsMap.colReportStatus?.visible !== false) item["Status"] = row.transactionStatus || "";
        if (!columnsMap || columnsMap.colReportPostedDate?.visible !== false) item["Posted Date (PST)"] = this._formatPostedDatePst(row.postedDate);
        item["Transaction ID"] = row.transactionId || "";
        return item;
      });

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
        "Acct Type": row.accountType || "",
        "Order ID": row.orderId || "",
        "Amz Document": row.documentId || "",
        "Fin Event Group": row.finEventGroup || "",
        "Settlement": row.settlement || "",
        "Amz Amt": row.amazonAmount !== null && row.amazonAmount !== undefined ? Number(row.amazonAmount) : null,
        "SAP Amt": row.s4Amount !== null && row.s4Amount !== undefined ? Number(row.s4Amount) : null,
        "Currency": row.currency || "USD",
        "SAP SD Document": row.s4Document || "",
        "SAP Payment Document": row.s4PaymentDocument || "",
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
      if (typeof window.sap !== "undefined" && window.sap.ui && typeof window.sap.ui.require === "function") {
        const mod = window.sap.ui.require("xlsx");
        if (mod) {
          window.XLSX = mod;
          return mod;
        }
      }
      return new Promise((resolve, reject) => {
        const hadDefine = typeof window.define === "function";
        const origAmd = hadDefine ? window.define.amd : undefined;
        if (hadDefine) {
          try { window.define.amd = false; } catch (e) {}
        }
        const restoreDefine = () => {
          if (hadDefine && origAmd !== undefined) {
            try { window.define.amd = origAmd; } catch (e) {}
          }
        };

        const script = document.createElement("script");
        let scriptPath = "thirdparty/xlsx.full.min.js";
        if (typeof window.sap !== "undefined" && window.sap.ui && typeof window.sap.ui.require?.toUrl === "function") {
          try {
            scriptPath = window.sap.ui.require.toUrl("amz/dashboard/thirdparty/xlsx.full.min.js");
          } catch (e) {}
        }
        script.src = scriptPath;
        script.onload = () => {
          restoreDefine();
          if (window.XLSX) {
            resolve(window.XLSX);
          } else if (typeof window.sap !== "undefined" && window.sap.ui && typeof window.sap.ui.require === "function") {
            const mod = window.sap.ui.require("xlsx");
            if (mod) {
              window.XLSX = mod;
              resolve(mod);
            } else {
              reject(new Error("XLSX loaded but not found"));
            }
          } else {
            reject(new Error("XLSX loaded but not found on window"));
          }
        };
        script.onerror = () => {
          restoreDefine();
          const cdnScript = document.createElement("script");
          cdnScript.src = "https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js";
          cdnScript.onload = () => {
            restoreDefine();
            if (window.XLSX) {
              resolve(window.XLSX);
            } else {
              reject(new Error("XLSX CDN loaded but not found on window"));
            }
          };
          cdnScript.onerror = () => {
            restoreDefine();
            reject(new Error("Could not load Excel export library (XLSX)."));
          };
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

    _downloadExcelViaBackend(queryString, fileName) {
      const url = `/api/reports/download-excel?${queryString}`;
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      MessageToast.show("Exporting Excel report...");
    },

    _fallbackSpreadsheetExport(kpiRows, exItems, fileName) {
      const combined = [
        ...kpiRows.map((r) => ({
          reportSection: r.section || r.Section || "",
          categoryGroup: r.group || r.Group || "",
          metricOrDesc: r.metric || r.Metric || "",
          count: r.count ?? r.Count ?? 0,
          kpiAmount: r.amount ?? r.Amount ?? 0,
          amazonAmount: r.amazonAmount !== undefined && r.amazonAmount !== null ? r.amazonAmount : null,
          s4Amount: r.sapAmount !== undefined && r.sapAmount !== null ? r.sapAmount : (r.s4Amount !== undefined && r.s4Amount !== null ? r.s4Amount : null),
          difference: r.difference !== undefined && r.difference !== null ? r.difference : null,
          currency: r.currency || r.Currency || "USD",
          details: r.criteria || r["Selection Criteria / Rule"] || ""
        })),
        ...exItems.map((e) => ({
          reportSection: "Exceptions",
          categoryGroup: e.Category,
          metricOrDesc: `Order ${e["Order ID"] || e["Amz Document"] || e["Amazon Document"] || ""}`,
          count: 1,
          kpiAmount: e["Amz Amt"] !== undefined ? e["Amz Amt"] : e["Amazon Amount"],
          amazonAmount: e["Amz Amt"] !== undefined ? e["Amz Amt"] : e["Amazon Amount"],
          s4Amount: e["SAP Amt"] !== undefined ? e["SAP Amt"] : (e["SAP Amount"] !== undefined ? e["SAP Amount"] : e["S/4 Amount"]),
          difference: ((e["Amz Amt"] !== undefined ? e["Amz Amt"] : e["Amazon Amount"]) !== null && (e["SAP Amt"] !== undefined ? e["SAP Amt"] : (e["SAP Amount"] !== undefined ? e["SAP Amount"] : e["S/4 Amount"])) !== null) ? Number(((e["Amz Amt"] !== undefined ? e["Amz Amt"] : e["Amazon Amount"]) - (e["SAP Amt"] !== undefined ? e["SAP Amt"] : (e["SAP Amount"] !== undefined ? e["SAP Amount"] : e["S/4 Amount"]))).toFixed(2)) : null,
          currency: e.Currency,
          accountType: e["Acct Type"] || e["Account Type"] || e.accountType || "",
          orderId: e["Order ID"],
          documentId: e["Amz Document"] || e["Amazon Document"],
          finEventGroup: e.FinEVENTGroup || e["FinEVENTGroup"] || "",
          settlement: e.Settlement || e["Settlement"] || "",
          s4Document: e["SAP SD Document"] !== undefined ? e["SAP SD Document"] : e["S/4 Document"],
          s4PaymentDocument: e["SAP Payment Document"] || e.s4PaymentDocument || "",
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
            fileName: String(fileName || "report").replace(/\.xlsx$/i, ""),
            worker: false
          });
          spreadsheet
            .build()
            .then(() => MessageToast.show(`Exported report.`))
            .catch(() => this._downloadExcelViaBackend(`reportType=ALL`, fileName))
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
              section: r.section || r.Section || "",
              group: r.group || r.Group || "",
              metric: r.metric || r.Metric || "",
              count: r.count ?? r.Count ?? 0,
              amount: r.amount ?? r.Amount ?? 0,
              amazonAmount: r.amazonAmount !== undefined && r.amazonAmount !== null ? r.amazonAmount : null,
              sapAmount: r.sapAmount !== undefined && r.sapAmount !== null ? r.sapAmount : (r.s4Amount !== undefined && r.s4Amount !== null ? r.s4Amount : null),
              difference: r.difference !== undefined && r.difference !== null ? r.difference : null,
              currency: r.currency || r.Currency || "USD",
              criteria: r.criteria || r["Selection Criteria / Rule"] || ""
            })),
            fileName: String(fileName || "kpis").replace(/\.xlsx$/i, ""),
            worker: false
          });
          spreadsheet
            .build()
            .then(() => MessageToast.show(`Exported KBIs.`))
            .catch(() => this._downloadExcelViaBackend(`reportType=SUMMARY`, fileName))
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
            fileName: String(fileName || "exceptions").replace(/\.xlsx$/i, ""),
            worker: false
          });
          spreadsheet
            .build()
            .then(() => MessageToast.show(`Exported Exceptions.`))
            .catch(() => this._downloadExcelViaBackend(`reportType=EXCEPTIONS`, fileName))
            .finally(() => spreadsheet.destroy());
        }
      );
    },

    _buildKpiSummaryRows(kpi) {
      if (!kpi) return [];
      const getSlice = (prop) => {
        const slice = kpi.getProperty(prop) || {};
        const count = Number(slice.count) || 0;
        const totalAmount = Number(slice.totalAmount) || 0;
        const amazonAmount = slice.amazonAmount !== undefined && slice.amazonAmount !== null
          ? Number(slice.amazonAmount)
          : (slice.totalAmount && !slice.s4Amount ? Number(slice.totalAmount) : 0);
        const s4Amount = slice.s4Amount !== undefined && slice.s4Amount !== null
          ? Number(slice.s4Amount)
          : 0;
        const difference = slice.difference !== undefined && slice.difference !== null
          ? Number(slice.difference)
          : Number((amazonAmount - s4Amount).toFixed(2));
        return {
          count,
          totalAmount,
          amazonAmount,
          s4Amount,
          difference,
          currency: slice.currency || "USD"
        };
      };

      // 1. Shipment KBIs slices
      const releasedShipment = getSlice("/releasedShipment");
      const deferredShipment = getSlice("/deferredShipment");
      const deferredReleasedShipment = getSlice("/deferredReleasedShipment");
      const allOrders = getSlice("/allOrders");
      const completedOrders = getSlice("/completedOrders");
      const openOrders = getSlice("/openOrders");
      const blockedOrderCount = kpi.getProperty("/blockedOrderCount");
      const deliveryBlockedSlice = getSlice("/deliveryBlocked");
      const deliveryBlocked = {
        count: deliveryBlockedSlice.count || (blockedOrderCount !== undefined ? Number(blockedOrderCount) || 0 : 0),
        totalAmount: deliveryBlockedSlice.totalAmount,
        amazonAmount: null,
        s4Amount: deliveryBlockedSlice.s4Amount || deliveryBlockedSlice.totalAmount,
        difference: null,
        currency: deliveryBlockedSlice.currency || "USD"
      };
      const soMismatch = getSlice("/salesOrderAmountMismatch");
      const missingSalesOrder = getSlice("/missingSalesOrder");

      // 2. Refund KBIs slices
      const releasedRefund = getSlice("/releasedRefund");
      const deferredRefund = getSlice("/deferredRefund");
      const deferredReleasedRefund = getSlice("/deferredReleasedRefund");
      const allCreditMemos = getSlice("/allCreditMemos");
      const completedCreditMemos = getSlice("/completedCreditMemos");
      const openCreditMemos = getSlice("/openCreditMemos");
      const blockedRefundCount = kpi.getProperty("/blockedRefundCount");
      const billingBlockedSlice = getSlice("/billingBlocked");
      const billingBlocked = {
        count: billingBlockedSlice.count || (blockedRefundCount !== undefined ? Number(blockedRefundCount) || 0 : 0),
        totalAmount: billingBlockedSlice.totalAmount,
        amazonAmount: null,
        s4Amount: billingBlockedSlice.s4Amount || billingBlockedSlice.totalAmount,
        difference: null,
        currency: billingBlockedSlice.currency || "USD"
      };
      const cmMismatch = getSlice("/creditMemoAmountMismatch");
      const missingCreditMemo = getSlice("/missingCreditMemo");

      // 3. Payment DG KBIs slices
      const allDg = kpi.getProperty("/allDgDocuments") ? getSlice("/allDgDocuments") : getSlice("/allDg");
      const clearedDg = kpi.getProperty("/clearedDgDocuments") ? getSlice("/clearedDgDocuments") : getSlice("/clearedDg");
      const openDg = kpi.getProperty("/openDgDocuments") ? getSlice("/openDgDocuments") : getSlice("/openDg");

      return [
        // ==========================================
        // 1. Shipment KBIs
        // ==========================================
        {
          section: "Sales Order",
          group: "Amazon",
          metric: "1. Released Shipment",
          count: releasedShipment.count,
          amount: releasedShipment.totalAmount,
          amazonAmount: releasedShipment.amazonAmount || releasedShipment.totalAmount,
          sapAmount: null,
          difference: null,
          currency: releasedShipment.currency || "USD",
          criteria: "TransactionType = 'Shipment' AND TransactionStatus = 'RELEASED'"
        },
        {
          section: "Sales Order",
          group: "Amazon",
          metric: "2. Deferred Shipment",
          count: deferredShipment.count,
          amount: deferredShipment.totalAmount,
          amazonAmount: deferredShipment.amazonAmount || deferredShipment.totalAmount,
          sapAmount: null,
          difference: null,
          currency: deferredShipment.currency || "USD",
          criteria: "TransactionType = 'Shipment' AND TransactionStatus = 'DEFERRED'"
        },
        {
          section: "Sales Order",
          group: "Amazon",
          metric: "3. Deferred Released Shipment",
          count: deferredReleasedShipment.count,
          amount: deferredReleasedShipment.totalAmount,
          amazonAmount: deferredReleasedShipment.amazonAmount || deferredReleasedShipment.totalAmount,
          sapAmount: null,
          difference: null,
          currency: deferredReleasedShipment.currency || "USD",
          criteria: "TransactionType = 'Shipment' AND TransactionStatus = 'DEFERRED_RELEASED'"
        },
        {
          section: "Sales Order",
          group: "SAP",
          metric: "4. Total Sales Orders",
          count: allOrders.count,
          amount: allOrders.totalAmount,
          amazonAmount: null,
          sapAmount: allOrders.s4Amount || allOrders.totalAmount,
          difference: null,
          currency: allOrders.currency || "USD",
          criteria: "All matching Amazon sales orders in S/4HANA (PurchaseOrderByCustomer)"
        },
        {
          section: "Sales Order",
          group: "SAP",
          metric: "5. Completed Sales Orders",
          count: completedOrders.count,
          amount: completedOrders.totalAmount,
          amazonAmount: null,
          sapAmount: completedOrders.s4Amount || completedOrders.totalAmount,
          difference: null,
          currency: completedOrders.currency || "USD",
          criteria: "OverallSDProcessStatus = 'C' (Completed sales orders)"
        },
        {
          section: "Sales Order",
          group: "SAP",
          metric: "6. Open Sales Orders",
          count: openOrders.count,
          amount: openOrders.totalAmount,
          amazonAmount: null,
          sapAmount: openOrders.s4Amount || openOrders.totalAmount,
          difference: null,
          currency: openOrders.currency || "USD",
          criteria: "OverallSDProcessStatus = 'A' (Open sales orders)"
        },
        {
          section: "Sales Order",
          group: "S/4 Exception",
          metric: "7. Blocked Sales Order (62)",
          count: deliveryBlocked.count,
          amount: deliveryBlocked.totalAmount,
          amazonAmount: null,
          sapAmount: deliveryBlocked.s4Amount || deliveryBlocked.totalAmount,
          difference: null,
          currency: deliveryBlocked.currency || "USD",
          criteria: "Sales order has delivery block reason 62 (DeliveryBlockReason = '62')"
        },
        {
          section: "Sales Order",
          group: "S/4 Exception",
          metric: "8. Sales Order Amt Mismatch",
          count: soMismatch.count,
          amount: soMismatch.difference !== 0 ? Math.abs(soMismatch.difference) : soMismatch.totalAmount,
          amazonAmount: soMismatch.amazonAmount,
          sapAmount: soMismatch.s4Amount,
          difference: soMismatch.difference,
          currency: soMismatch.currency || "USD",
          criteria: `Shipment found in S/4 but Amazon totalAmount != S/4 TotalNetAmount (Amz Amt: ${this._amountFormat.format(soMismatch.amazonAmount)} ${soMismatch.currency} | SAP Amt: ${this._amountFormat.format(soMismatch.s4Amount)} ${soMismatch.currency} | Difference: ${soMismatch.difference >= 0 ? "+" : ""}${this._amountFormat.format(soMismatch.difference)} ${soMismatch.currency})`
        },
        {
          section: "Sales Order",
          group: "S/4 Exception",
          metric: "9. Missing Sales Order",
          count: missingSalesOrder.count,
          amount: missingSalesOrder.totalAmount,
          amazonAmount: missingSalesOrder.amazonAmount || missingSalesOrder.totalAmount,
          sapAmount: 0,
          difference: missingSalesOrder.amazonAmount || missingSalesOrder.totalAmount,
          currency: missingSalesOrder.currency || "USD",
          criteria: "Shipment has no matching Sales Order in S/4 (PurchaseOrderByCustomer)"
        },

        // ==========================================
        // 2. Credit Memo Request
        // ==========================================
        {
          section: "Credit Memo Request",
          group: "Amazon",
          metric: "1. Released Refund",
          count: releasedRefund.count,
          amount: releasedRefund.totalAmount,
          amazonAmount: releasedRefund.amazonAmount || releasedRefund.totalAmount,
          sapAmount: null,
          difference: null,
          currency: releasedRefund.currency || "USD",
          criteria: "TransactionType = 'Refund' AND TransactionStatus = 'RELEASED'"
        },
        {
          section: "Credit Memo Request",
          group: "Amazon",
          metric: "2. Deferred Refund",
          count: deferredRefund.count,
          amount: deferredRefund.totalAmount,
          amazonAmount: deferredRefund.amazonAmount || deferredRefund.totalAmount,
          sapAmount: null,
          difference: null,
          currency: deferredRefund.currency || "USD",
          criteria: "TransactionType = 'Refund' AND TransactionStatus = 'DEFERRED'"
        },
        {
          section: "Credit Memo Request",
          group: "Amazon",
          metric: "3. Deferred Released Refund",
          count: deferredReleasedRefund.count,
          amount: deferredReleasedRefund.totalAmount,
          amazonAmount: deferredReleasedRefund.amazonAmount || deferredReleasedRefund.totalAmount,
          sapAmount: null,
          difference: null,
          currency: deferredReleasedRefund.currency || "USD",
          criteria: "TransactionType = 'Refund' AND TransactionStatus = 'DEFERRED_RELEASED'"
        },
        {
          section: "Credit Memo Request",
          group: "SAP",
          metric: "4. Total Credit Memo Requests",
          count: allCreditMemos.count,
          amount: allCreditMemos.totalAmount,
          amazonAmount: null,
          sapAmount: allCreditMemos.s4Amount || allCreditMemos.totalAmount,
          difference: null,
          currency: allCreditMemos.currency || "USD",
          criteria: "All matching Amazon Credit Memo Requests (ZCR) in S/4HANA (REFUND_ID)"
        },
        {
          section: "Credit Memo Request",
          group: "SAP",
          metric: "5. Completed Credit Memo Requests",
          count: completedCreditMemos.count,
          amount: completedCreditMemos.totalAmount,
          amazonAmount: null,
          sapAmount: completedCreditMemos.s4Amount || completedCreditMemos.totalAmount,
          difference: null,
          currency: completedCreditMemos.currency || "USD",
          criteria: "OverallSDProcessStatus = 'C' (Completed Credit Memo Requests in S/4HANA)"
        },
        {
          section: "Credit Memo Request",
          group: "SAP",
          metric: "6. Open Credit Memo Requests",
          count: openCreditMemos.count,
          amount: openCreditMemos.totalAmount,
          amazonAmount: null,
          sapAmount: openCreditMemos.s4Amount || openCreditMemos.totalAmount,
          difference: null,
          currency: openCreditMemos.currency || "USD",
          criteria: "OverallSDProcessStatus = 'A' (Open Credit Memo Requests in S/4HANA)"
        },
        {
          section: "Credit Memo Request",
          group: "S/4 Exception",
          metric: "7. Blocked Credit Memo (02)",
          count: billingBlocked.count,
          amount: billingBlocked.totalAmount,
          amazonAmount: null,
          sapAmount: billingBlocked.s4Amount || billingBlocked.totalAmount,
          difference: null,
          currency: billingBlocked.currency || "USD",
          criteria: "Credit memo request has billing block reason 02 (HeaderBillingBlockReason = '02')"
        },
        {
          section: "Credit Memo Request",
          group: "S/4 Exception",
          metric: "8. Credit Memo Amt Mismatch",
          count: cmMismatch.count,
          amount: cmMismatch.difference !== 0 ? Math.abs(cmMismatch.difference) : cmMismatch.totalAmount,
          amazonAmount: cmMismatch.amazonAmount,
          sapAmount: cmMismatch.s4Amount,
          difference: cmMismatch.difference,
          currency: cmMismatch.currency || "USD",
          criteria: `Refund found in S/4 but Amazon totalAmount != S/4 TotalNetAmount (Amz Amt: ${this._amountFormat.format(cmMismatch.amazonAmount)} ${cmMismatch.currency} | SAP Amt: ${this._amountFormat.format(cmMismatch.s4Amount)} ${cmMismatch.currency} | Difference: ${cmMismatch.difference >= 0 ? "+" : ""}${this._amountFormat.format(cmMismatch.difference)} ${cmMismatch.currency})`
        },
        {
          section: "Credit Memo Request",
          group: "S/4 Exception",
          metric: "9. Missing Credit Memo",
          count: missingCreditMemo.count,
          amount: missingCreditMemo.totalAmount,
          amazonAmount: missingCreditMemo.amazonAmount || missingCreditMemo.totalAmount,
          sapAmount: 0,
          difference: missingCreditMemo.amazonAmount || missingCreditMemo.totalAmount,
          currency: missingCreditMemo.currency || "USD",
          criteria: "Refund has no matching Credit Memo Request in S/4 (REFUND_ID)"
        },

        // ==========================================
        // 3. Payment
        // ==========================================
        {
          section: "Payment",
          group: "S/4 Payment",
          metric: "1. Total S/4 Payment DG",
          count: allDg.count,
          amount: allDg.totalAmount,
          amazonAmount: null,
          sapAmount: allDg.s4Amount || allDg.totalAmount,
          difference: null,
          currency: allDg.currency || "USD",
          criteria: "All S/4 DG payment documents for this date"
        },
        {
          section: "Payment",
          group: "S/4 Payment",
          metric: "2. Cleared Payment DG",
          count: clearedDg.count,
          amount: clearedDg.totalAmount,
          amazonAmount: null,
          sapAmount: clearedDg.s4Amount || clearedDg.totalAmount,
          difference: null,
          currency: clearedDg.currency || "USD",
          criteria: "DG documents where ClearingDate is not null"
        },
        {
          section: "Payment",
          group: "S/4 Payment",
          metric: "3. Open Payment DG",
          count: openDg.count,
          amount: openDg.totalAmount,
          amazonAmount: null,
          sapAmount: openDg.s4Amount || openDg.totalAmount,
          difference: null,
          currency: openDg.currency || "USD",
          criteria: "DG documents where ClearingDate is null"
        }
      ];
    },

    _globalCombinedColumns(EdmType) {
      return [
        { label: "Report Section", property: "reportSection", type: EdmType.String, width: 22 },
        { label: "Category / Group", property: "categoryGroup", type: EdmType.String, width: 22 },
        { label: "Metric / Description", property: "metricOrDesc", type: EdmType.String, width: 32 },
        { label: "Count", property: "count", type: EdmType.Number, scale: 0, width: 10 },
        { label: "Amt", property: "kpiAmount", type: EdmType.Number, scale: 2, width: 14 },
        { label: "Amz Amt", property: "amazonAmount", type: EdmType.Number, scale: 2, width: 14 },
        { label: "SAP Amt", property: "s4Amount", type: EdmType.Number, scale: 2, width: 14 },
        { label: "Difference", property: "difference", type: EdmType.Number, scale: 2, width: 14 },
        { label: "Currency", property: "currency", type: EdmType.String, width: 10 },
        { label: "Order ID", property: "orderId", type: EdmType.String, width: 22 },
        { label: "Acct Type", property: "accountType", type: EdmType.String, width: 16 },
        { label: "Amz Document", property: "documentId", type: EdmType.String, width: 22 },
        { label: "Fin Event Group", property: "finEventGroup", type: EdmType.String, width: 20 },
        { label: "Settlement", property: "settlement", type: EdmType.String, width: 18 },
        { label: "SAP SD Document", property: "s4Document", type: EdmType.String, width: 16 },
        { label: "SAP Payment Document", property: "s4PaymentDocument", type: EdmType.String, width: 18 },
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
        { label: "Metric", property: "metric", type: EdmType.String, width: 32 },
        { label: "Count", property: "count", type: EdmType.Number, scale: 0, width: 12 },
        { label: "Amt", property: "amount", type: EdmType.Number, scale: 2, width: 16 },
        { label: "Amz Amt", property: "amazonAmount", type: EdmType.Number, scale: 2, width: 16 },
        { label: "SAP Amt", property: "sapAmount", type: EdmType.Number, scale: 2, width: 16 },
        { label: "Difference", property: "difference", type: EdmType.Number, scale: 2, width: 16 },
        { label: "Currency", property: "currency", type: EdmType.String, width: 10 },
        { label: "Selection Criteria / Rule", property: "criteria", type: EdmType.String, width: 42 }
      ];
    },

    _excelColumns(EdmType) {
      return [
        { label: "Category", property: "categoryLabel", type: EdmType.String, width: 20 },
        { label: "Category code", property: "category", type: EdmType.String, width: 18 },
        { label: "Deferred Date", property: "deferredDate", type: EdmType.String, width: 22 },
        { label: "Deferred Tx ID", property: "deferredTransactionId", type: EdmType.String, width: 22 },
        { label: "Type", property: "transactionType", type: EdmType.String, width: 12 },
        { label: "Acct Type", property: "accountType", type: EdmType.String, width: 16 },
        { label: "Order ID", property: "orderId", type: EdmType.String, width: 22 },
        { label: "Amz document", property: "documentId", type: EdmType.String, width: 22 },
        { label: "Fin Event Group", property: "finEventGroup", type: EdmType.String, width: 20 },
        { label: "Settlement", property: "settlement", type: EdmType.String, width: 18 },
        { label: "Amz amt", property: "amazonAmount", type: EdmType.Number, scale: 2, width: 14 },
        { label: "SAP amt", property: "s4Amount", type: EdmType.Number, scale: 2, width: 14 },
        { label: "Currency", property: "currency", type: EdmType.String, width: 10 },
        { label: "SAP SD document", property: "s4Document", type: EdmType.String, width: 16 },
        { label: "SAP Payment Document", property: "s4PaymentDocument", type: EdmType.String, width: 18 },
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
      this._navigateToExceptionCategory("AMOUNT_MISMATCH", "Sales Order Amt Mismatch");
    },

    onNavMissingSalesOrders() {
      this._navigateToExceptionCategory("MISSING_ORDER", "Missing Sales Orders");
    },

    onNavBillingBlocked() {
      this._navigateToExceptionCategory("BLOCKED_REFUND", "Billing Blocked (02)");
    },

    onNavCreditMemoAmountMismatch() {
      this._navigateToExceptionCategory("AMOUNT_MISMATCH", "Credit Memo Amt Mismatch");
    },

    onNavMissingCreditMemos() {
      this._navigateToExceptionCategory("MISSING_REFUND", "Missing Credit Memos");
    },

    // Quick-filter chip handlers in Exception Report tab
    onFilterMatched() {
      this._navigateToExceptionCategory("MATCHED", "Matched");
    },

    onFilterAmountMismatch() {
      this._navigateToExceptionCategory("AMOUNT_MISMATCH", "Amt Mismatch");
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

        if (next === "ALL") {
          MessageToast.show("Filter cleared: Showing all records");
        } else if (categoryLabel) {
          MessageToast.show(`Filtered: ${categoryLabel}`);
        }
      }
    },

    // Live System Order ID search handlers
    async onFetchLiveOrderByOrderId(event) {
      const exceptionsModel = this.getView().getModel("exceptions");
      if (!exceptionsModel) {
        return;
      }
      const queryParam = event && typeof event.getParameter === "function" ? event.getParameter("query") : null;
      const rawInput = (queryParam !== null && queryParam !== undefined ? queryParam : exceptionsModel.getProperty("/liveOrderIdQuery") || "").trim();

      const isClearPressed = event && typeof event.getParameter === "function" && !!event.getParameter("clearButtonPressed");

      const idList = rawInput
        ? Array.from(new Set(rawInput.split(/[,\s;]+/).map((s) => s.trim()).filter(Boolean)))
        : [];
      const normalizedOrderId = idList.join(",");

      if (!normalizedOrderId) {
        exceptionsModel.setProperty("/liveOrderIdQuery", "");
        if (!isClearPressed) {
          MessageToast.show("Please enter Amazon Order ID(s) to fetch live records.");
        }
        return;
      }

      // Ensure Report tab is active
      const tabBar = this.byId("dashboardTabBar");
      if (tabBar && tabBar.getSelectedKey() !== "exceptions") {
        tabBar.setSelectedKey("exceptions");
      }

      exceptionsModel.setProperty("/busy", true);
      exceptionsModel.setProperty("/error", "");
      exceptionsModel.setProperty("/liveOrderIdQuery", normalizedOrderId);

      const cleanOrderId = normalizedOrderId.replace(/'/g, "''");
      const params = `(orderId='${cleanOrderId}',marketplaceId='${MARKETPLACE_ID}',timezone='${TIMEZONE}')`;
      const url = `${EXCEPTIONS_PATH}${params}`;

      try {
        const response = await fetch(url, {
          method: "GET",
          headers: this._kpiHeaders(),
          credentials: "same-origin"
        });

        if (response.ok) {
          const data = await response.json();
          exceptionsModel.setProperty("/isLiveOrderActive", true);
          exceptionsModel.setProperty("/activeLiveOrderId", normalizedOrderId);
          const activeLabel = idList.length > 1
            ? `Live Orders (${idList.length}): ${normalizedOrderId}`
            : `Live Order: ${normalizedOrderId}`;
          this._applyExceptionsData(exceptionsModel, data, activeLabel);

          const count = (data.items || []).length;
          const orderTargetDesc = idList.length > 1 ? `${idList.length} Order IDs` : `Order ID ${normalizedOrderId}`;
          if (count > 0) {
            MessageToast.show(`Found ${count} live record${count > 1 ? "s" : ""} for ${orderTargetDesc}`);
          } else {
            MessageToast.show(`No live transactions found for ${orderTargetDesc}`);
          }
        } else {
          const errText = await response.text();
          const errMsg = this._extractError(errText, response.status);
          MessageBox.error(`Failed to fetch live order: ${errMsg}`, { title: "Live Query Error" });
          exceptionsModel.setProperty("/error", errMsg);
        }
      } catch (err) {
        const msg = err?.message || "Failed to query live systems.";
        MessageBox.error(msg, { title: "Network Error" });
        exceptionsModel.setProperty("/error", msg);
      } finally {
        exceptionsModel.setProperty("/busy", false);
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
      const amazonAmount = Number(slice.amazonAmount || (slice.totalAmount && !slice.s4Amount ? slice.totalAmount : 0)) || 0;
      const s4Amount = Number(slice.s4Amount) || 0;
      const difference = slice.difference !== undefined ? Number(slice.difference) || 0 : Number((amazonAmount - s4Amount).toFixed(2));
      const isZero = Math.abs(amount) < 0.005;
      const isDiffZero = Math.abs(difference) < 0.005;
      return {
        count,
        totalAmount: amount,
        currency,
        amountDisplay: `${this._amountFormat.format(amount)} ${currency}`,
        countDisplay: this._intFormat.format(count),
        amazonAmount,
        amazonAmountDisplay: `${this._amountFormat.format(amazonAmount)} ${currency}`,
        s4Amount,
        s4AmountDisplay: `${this._amountFormat.format(s4Amount)} ${currency}`,
        difference,
        differenceDisplay: `${difference > 0 ? "+" : ""}${this._amountFormat.format(isDiffZero ? 0 : difference)} ${currency}`,
        isZero,
        isNonZero: !isZero,
        isDiffZero,
        isDiffNonZero: !isDiffZero
      };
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
      const oControl = (oEvent && oEvent.getSource) ? oEvent.getSource() : this.byId("userAvatar");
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

    /* =========================================================================
     * TABLE PERSONALIZATION & COLUMN ADJUSTMENT
     * ========================================================================= */

    _initTablePersoModel() {
      let saved = null;
      try {
        const stored = localStorage.getItem("amz_report_table_perso_v1");
        if (stored) {
          saved = JSON.parse(stored);
        }
      } catch (e) {
        // Ignore localStorage errors
      }

      const columns = DEFAULT_TABLE_COLUMNS.map((col) => {
        const savedCol = saved?.columns?.find((s) => s.key === col.key);
        return {
          ...col,
          visible: savedCol && typeof savedCol.visible === "boolean" ? savedCol.visible : col.visible,
          width: savedCol && savedCol.width ? savedCol.width : col.defaultWidth,
          matchesSearch: true
        };
      });

      const columnsMap = {};
      columns.forEach((c) => {
        columnsMap[c.key] = { visible: c.visible, width: c.width };
      });

      const visibleCount = columns.filter((c) => c.visible).length;

      this._tablePersoModel = new JSONModel({
        columns,
        columnsMap,
        columnSearchTerm: "",
        visibleColumnCount: visibleCount,
        totalColumnCount: columns.length
      });

      this.getView().setModel(this._tablePersoModel, "tablePerso");
    },

    async onOpenColumnPersonalizationDialog() {
      const oView = this.getView();
      if (!this._tablePersoModel) {
        this._initTablePersoModel();
      }
      if (!this._pPersoDialog) {
        this._pPersoDialog = Fragment.load({
          id: oView.getId(),
          name: "amz.dashboard.view.ColumnPersonalizationDialog",
          controller: this
        }).then((oDialog) => {
          oView.addDependent(oDialog);
          return oDialog;
        }).catch((err) => {
          this._pPersoDialog = null;
          throw err;
        });
      }

      // Clone current state for cancel rollback
      const currentCols = this._tablePersoModel.getProperty("/columns") || [];
      this._persoBackupState = currentCols.map((c) => ({ ...c }));

      this._tablePersoModel.setProperty("/columnSearchTerm", "");
      this._filterPersonalizationColumns("");

      const oDialog = await this._pPersoDialog;
      oDialog.open();
    },

    onPersoTabSelect(oEvent) {
      // Handles IconTabBar tab selection if needed
    },

    onCancelColumnPersonalization() {
      if (this._persoBackupState) {
        const columns = this._persoBackupState.map((c) => ({ ...c }));
        const columnsMap = {};
        columns.forEach((c) => {
          columnsMap[c.key] = { visible: c.visible, width: c.width };
        });
        const visibleCount = columns.filter((c) => c.visible).length;
        this._tablePersoModel.setProperty("/columns", columns);
        this._tablePersoModel.setProperty("/columnsMap", columnsMap);
        this._tablePersoModel.setProperty("/visibleColumnCount", visibleCount);
      }
      this.byId("columnPersonalizationDialog")?.close();
    },

    onConfirmColumnPersonalization() {
      this._syncPersoColumnsMap();
      this._saveTablePersoSettings();
      MessageToast.show("Table settings saved.");
      this.byId("columnPersonalizationDialog")?.close();
    },

    onResetColumnPersonalization() {
      const columns = DEFAULT_TABLE_COLUMNS.map((col) => ({
        ...col,
        matchesSearch: true
      }));
      const columnsMap = {};
      columns.forEach((c) => {
        columnsMap[c.key] = { visible: c.visible, width: c.width };
      });
      this._tablePersoModel.setProperty("/columns", columns);
      this._tablePersoModel.setProperty("/columnsMap", columnsMap);
      this._tablePersoModel.setProperty("/visibleColumnCount", columns.length);
      try {
        localStorage.removeItem("amz_report_table_perso_v1");
      } catch (e) {}
      MessageToast.show("Table settings reset to default.");
      this.byId("columnPersonalizationDialog")?.close();
    },

    onSearchPersonalizationColumns(event) {
      const term = (event.getParameter("newValue") || "").trim().toLowerCase();
      this._filterPersonalizationColumns(term);
    },

    _filterPersonalizationColumns(term) {
      const columns = this._tablePersoModel.getProperty("/columns") || [];
      columns.forEach((col) => {
        col.matchesSearch = !term || col.label.toLowerCase().includes(term);
      });
      this._tablePersoModel.setProperty("/columns", columns);
    },

    onSelectAllColumns() {
      const columns = this._tablePersoModel.getProperty("/columns") || [];
      columns.forEach((col) => {
        col.visible = true;
      });
      this._syncPersoColumnsMap();
    },

    onDeselectAllColumns() {
      const columns = this._tablePersoModel.getProperty("/columns") || [];
      columns.forEach((col) => {
        // Keep Order ID visible so table is never completely empty
        col.visible = col.key === "colReportOrderId";
      });
      this._syncPersoColumnsMap();
      MessageToast.show("Order ID retained as minimum visible column.");
    },

    onResetColumnsToDefault() {
      const columns = this._tablePersoModel.getProperty("/columns") || [];
      columns.forEach((col) => {
        col.visible = true;
      });
      this._syncPersoColumnsMap();
    },

    onColumnVisibilityChange() {
      this._syncPersoColumnsMap();
    },

    onToggleSingleColumnVisibility(event) {
      const key = event.getSource()?.data("columnKey");
      if (!key) return;
      const columns = this._tablePersoModel.getProperty("/columns") || [];
      const col = columns.find((c) => c.key === key);
      if (col) {
        col.visible = !col.visible;
        this._syncPersoColumnsMap();
      }
    },

    _syncPersoColumnsMap() {
      const columns = this._tablePersoModel.getProperty("/columns") || [];
      const columnsMap = {};
      columns.forEach((c) => {
        columnsMap[c.key] = { visible: c.visible, width: c.width };
      });
      const visibleCount = columns.filter((c) => c.visible).length;
      this._tablePersoModel.setProperty("/columns", columns);
      this._tablePersoModel.setProperty("/columnsMap", columnsMap);
      this._tablePersoModel.setProperty("/visibleColumnCount", visibleCount);
    },

    _saveTablePersoSettings() {
      const columns = this._tablePersoModel.getProperty("/columns") || [];
      const payload = {
        columns: columns.map((c) => ({
          key: c.key,
          visible: c.visible,
          width: c.width
        }))
      };
      try {
        localStorage.setItem("amz_report_table_perso_v1", JSON.stringify(payload));
      } catch (e) {}
    },

    onApplyDefaultWidths() {
      const columns = this._tablePersoModel.getProperty("/columns") || [];
      columns.forEach((col) => {
        col.width = col.defaultWidth;
      });
      this._syncPersoColumnsMap();
      MessageToast.show("Default balanced column widths applied (100%).");
    },

    onApplyCompactWidths() {
      const COMPACT_MAP = {
        colReportCategory: "6%",
        colReportType: "4.5%",
        colReportAccountType: "5.5%",
        colReportOrderId: "8%",
        colReportDocumentId: "6.5%",
        colReportPostedDate: "7%",
        colReportFinEventGroup: "8.5%",
        colReportSettlement: "8%",
        colReportAmazonAmount: "5%",
        colReportS4Amount: "5%",
        colReportS4Document: "6%",
        colReportS4PaymentDocument: "6%",
        colReportS4DocumentDate: "6%",
        colReportDeferredDate: "6%",
        colReportStatus: "5%"
      };
      const columns = this._tablePersoModel.getProperty("/columns") || [];
      columns.forEach((col) => {
        if (COMPACT_MAP[col.key]) {
          col.width = COMPACT_MAP[col.key];
        }
      });
      this._syncPersoColumnsMap();
      MessageToast.show("Compact density widths applied.");
    },

    onApplyWideWidths() {
      const WIDE_MAP = {
        colReportCategory: "9%",
        colReportType: "6%",
        colReportAccountType: "8%",
        colReportOrderId: "11%",
        colReportDocumentId: "9%",
        colReportPostedDate: "10%",
        colReportFinEventGroup: "13%",
        colReportSettlement: "12%",
        colReportAmazonAmount: "7%",
        colReportS4Amount: "7%",
        colReportS4Document: "9%",
        colReportS4PaymentDocument: "9%",
        colReportS4DocumentDate: "8%",
        colReportDeferredDate: "8%",
        colReportStatus: "7%"
      };
      const columns = this._tablePersoModel.getProperty("/columns") || [];
      columns.forEach((col) => {
        if (WIDE_MAP[col.key]) {
          col.width = WIDE_MAP[col.key];
        }
      });
      this._syncPersoColumnsMap();
      MessageToast.show("Wide spacious widths applied.");
    },

    onRebalanceVisibleWidths() {
      const columns = this._tablePersoModel.getProperty("/columns") || [];
      const visibleCols = columns.filter((c) => c.visible);
      if (!visibleCols.length) return;

      const numDefaults = visibleCols.map((c) => {
        const parsed = parseFloat(c.defaultWidth);
        return isNaN(parsed) ? 10 : parsed;
      });
      const sum = numDefaults.reduce((acc, v) => acc + v, 0) || 1;

      let runningSum = 0;
      visibleCols.forEach((col, idx) => {
        if (idx === visibleCols.length - 1) {
          const lastWidth = Math.max(1, +(100 - runningSum).toFixed(1));
          col.width = `${lastWidth}%`;
        } else {
          const scaled = +((numDefaults[idx] / sum) * 100).toFixed(1);
          col.width = `${scaled}%`;
          runningSum += scaled;
        }
      });
      this._syncPersoColumnsMap();
      MessageToast.show("Visible columns proportionally scaled to 100%.");
    },

    onCustomColumnWidthChange(event) {
      const key = event.getSource()?.data("columnKey");
      let val = (event.getParameter("value") || "").trim();
      if (!key || !val) return;
      if (!val.endsWith("%") && !val.endsWith("rem") && !val.endsWith("px")) {
        val = `${val}%`;
      }
      const columns = this._tablePersoModel.getProperty("/columns") || [];
      const col = columns.find((c) => c.key === key);
      if (col) {
        col.width = val;
        this._syncPersoColumnsMap();
      }
    },

    onResetSingleColumnWidth(event) {
      const key = event.getSource()?.data("columnKey");
      if (!key) return;
      const columns = this._tablePersoModel.getProperty("/columns") || [];
      const col = columns.find((c) => c.key === key);
      if (col) {
        col.width = col.defaultWidth;
        this._syncPersoColumnsMap();
        MessageToast.show(`Reset width for ${col.label}.`);
      }
    },

    onColumnResize(event) {
      const oColumn = event.getParameter("column");
      const sWidth = event.getParameter("width");
      if (!oColumn || !sWidth) return;
      const sColId = oColumn.getId();
      const columns = this._tablePersoModel.getProperty("/columns") || [];
      const col = columns.find((c) => sColId.endsWith(c.key));
      if (col) {
        col.width = sWidth;
        this._tablePersoModel.setProperty(`/columnsMap/${col.key}/width`, sWidth);
        this._saveTablePersoSettings();
      }
    }
  });
});
