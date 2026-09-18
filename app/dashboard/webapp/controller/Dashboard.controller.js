sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/core/format/NumberFormat",
  "sap/ui/core/format/DateFormat",
  "sap/m/MessageBox",
  "sap/m/HBox"
], (Controller, NumberFormat, DateFormat, MessageBox, HBox) => {
  "use strict";

  const SO_KPI_PATH = "/odata/v4/s4hana/getAmazonSalesOrderKpis";
  const CM_KPI_PATH = "/odata/v4/s4hana/getAmazonCreditMemoKpis";
  const DG_KPI_PATH = "/odata/v4/s4hana/getAmazonPaymentDocumentDgKpis";
  const EX_KPI_PATH = "/odata/v4/amazon-transactions/getAmazonS4ExceptionKpis";
  const MARKETPLACE_ID = "ATVPDKIKX0DER";
  const TIMEZONE = "America/Los_Angeles";

  return Controller.extend("amz.dashboard.controller.Dashboard", {
    onInit() {
      this._amountFormat = NumberFormat.getCurrencyInstance({
        currencyCode: false,
        decimals: 2
      });
      this._intFormat = NumberFormat.getIntegerInstance({
        groupingEnabled: true
      });
      this._isoDateFormat = DateFormat.getDateInstance({
        pattern: "yyyy-MM-dd"
      });
      this.loadKpis();
    },

    onOpenExceptions() {
      this.getOwnerComponent().getRouter().navTo("exceptions");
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

    async loadKpis() {
      const kpi = this.getView().getModel("kpi");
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

      try {
        const headers = this._kpiHeaders();
        const [soRes, cmRes, dgRes, exRes] = await Promise.all([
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
          fetch(`${EX_KPI_PATH}${exParams}`, {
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
        if (exRes.ok) {
          this._applyExceptionKpis(kpi, await exRes.json());
        } else {
          this._applyExceptionKpis(kpi, {});
        }
      } catch (error) {
        const message = error?.message || "Failed to load KPIs";
        kpi.setProperty("/error", message);
        MessageBox.error(message, { title: "Dashboard load failed" });
      } finally {
        kpi.setProperty("/busy", false);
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
      const blocked = data.deliveryBlocked || {};
      const open = data.openOrders || {};

      kpi.setProperty("/allOrders", this._formatSlice(all));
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
      const blocked = data.billingBlocked || {};
      const open = data.openCreditMemos || {};

      kpi.setProperty("/allCreditMemos", this._formatSlice(all));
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

    _applyExceptionKpis(kpi, data) {
      kpi.setProperty(
        "/soAmountMismatch",
        this._formatSlice(data.salesOrderAmountMismatch || {})
      );
      kpi.setProperty(
        "/cmAmountMismatch",
        this._formatSlice(data.creditMemoAmountMismatch || {})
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

      // Cleared uses the "blocked/warn" mix slot; open uses open; remainder other.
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

      // Overlap (blocked + open > total): normalize those two to 100%.
      if (barBlocked + barOpen > 100) {
        const sum = barBlocked + barOpen || 1;
        barBlocked = (barBlocked / sum) * 100;
        barOpen = (barOpen / sum) * 100;
        barOther = 0;
      }

      // Keep tiny non-zero segments visible on the bar.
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
