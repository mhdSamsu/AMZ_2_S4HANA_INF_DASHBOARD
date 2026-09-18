sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "sap/ui/core/format/NumberFormat",
  "sap/ui/core/format/DateFormat",
  "sap/m/MessageBox",
  "sap/m/MessageToast"
], (Controller, JSONModel, NumberFormat, DateFormat, MessageBox, MessageToast) => {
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
      this.loadExceptions();
    },

    onNavBack() {
      this.getOwnerComponent().getRouter().navTo("dashboard");
    },

    onRefresh() {
      this.loadExceptions();
    },

    onCalendarDateChange(event) {
      if (!event.getParameter("valid")) {
        return;
      }
      this.loadExceptions();
    },

    onCategoryFilterChange() {
      this._applyCategoryFilter();
    },

    onExportExcel() {
      const model = this.getView().getModel("exceptions");
      const rows = model.getProperty("/visibleItems") || [];
      if (!rows.length) {
        MessageBox.information("There are no exception rows to download.");
        return;
      }

      const kpi = this.getView().getModel("kpi");
      const calendarDate = this._toIsoDate(kpi.getProperty("/calendarDate"));
      const filter = model.getProperty("/categoryFilter") || "ALL";
      const filterSlug = filter === "ALL" ? "all" : String(filter).toLowerCase();
      const fileName = `Amazon_S4_Exceptions_${calendarDate}_${filterSlug}.xlsx`;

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
            dataSource: rows,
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
        { label: "Order ID", property: "orderId", type: EdmType.String, width: 22 },
        { label: "Amazon document", property: "documentId", type: EdmType.String, width: 22 },
        { label: "Amazon amount", property: "amazonAmount", type: EdmType.Number, scale: 2, width: 14 },
        { label: "S/4 amount", property: "s4Amount", type: EdmType.Number, scale: 2, width: 14 },
        { label: "Currency", property: "currency", type: EdmType.String, width: 10 },
        { label: "S/4 document", property: "s4Document", type: EdmType.String, width: 16 },
        { label: "Status", property: "transactionStatus", type: EdmType.String, width: 12 },
        { label: "Posted date", property: "postedDate", type: EdmType.String, width: 24 },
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
        model.setProperty("/amountMismatchCount", mismatch);
        model.setProperty("/amountMismatchDisplay", this._intFormat.format(mismatch));
        model.setProperty("/missingOrderCount", missingOrder);
        model.setProperty("/missingOrderDisplay", this._intFormat.format(missingOrder));
        model.setProperty("/missingRefundCount", missingRefund);
        model.setProperty("/missingRefundDisplay", this._intFormat.format(missingRefund));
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
      const visible = filter === "ALL" ? items : items.filter((row) => row.category === filter);
      model.setProperty("/visibleItems", visible);
      model.setProperty("/hasVisibleRows", visible.length > 0);
      model.setProperty(
        "/visibleCountDisplay",
        `${this._intFormat.format(visible.length)} row${visible.length === 1 ? "" : "s"}`
      );
    },

    _formatRow(row) {
      const amazonAmount = Number(row.amazonAmount) || 0;
      const s4Amount = Number(row.s4Amount) || 0;
      const type = String(row.transactionType || "").toUpperCase();
      const status = String(row.transactionStatus || "").toUpperCase();
      return {
        ...row,
        transactionType: type,
        transactionStatus: status,
        amazonAmountDisplay: this._amountFormat.format(amazonAmount),
        s4AmountDisplay: this._amountFormat.format(s4Amount),
        categoryState:
          row.category === "AMOUNT_MISMATCH" ? "Warning" : "Error",
        statusState: status === "RELEASED" ? "Success" : "Information"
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
