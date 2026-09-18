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
        allOrders: emptySlice(),
        deliveryBlocked: emptySlice(),
        openOrders: emptySlice(),
        soAmountMismatch: emptySlice(),
        shareBlocked: 0,
        shareOpen: 0,
        shareOther: 100,
        shareBlockedLabel: "0%",
        shareOpenLabel: "0%",
        shareOtherLabel: "100%",
        allCreditMemos: emptySlice(),
        billingBlocked: emptySlice(),
        openCreditMemos: emptySlice(),
        cmAmountMismatch: emptySlice(),
        cmShareBlocked: 0,
        cmShareOpen: 0,
        cmShareOther: 100,
        cmShareBlockedLabel: "0%",
        cmShareOpenLabel: "0%",
        cmShareOtherLabel: "100%",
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

      this.getRouter().initialize();
    }
  });
});
