'use strict';

/**
 * Classify Amazon Shipment/Refund rows vs S/4 sales orders / credit memos:
 *   MISSING_ORDER  — Shipment with no matching sales order
 *   MISSING_REFUND — Refund with no matching credit memo
 *   AMOUNT_MISMATCH — S/4 document exists but amounts differ
 */

import {
  extractAmazonOrderId,
  extractRelatedIdentifier
} from '../enrich/enrich-transactions.js';
import { buildShipmentCustomerReference } from './s4-sales-order-match.js';
import { formatTimestamp } from '../enrich/timezone.js';
import { toDocumentDate } from './s4-odata-dates.js';

const AMOUNT_TOLERANCE = 0.01;

export const EXCEPTION_CATEGORY = Object.freeze({
  AMOUNT_MISMATCH: 'AMOUNT_MISMATCH',
  MISSING_ORDER: 'MISSING_ORDER',
  MISSING_REFUND: 'MISSING_REFUND',
  BLOCKED_ORDER: 'BLOCKED_ORDER',
  BLOCKED_REFUND: 'BLOCKED_REFUND'
});

export const EXCEPTION_CATEGORY_LABEL = Object.freeze({
  AMOUNT_MISMATCH: 'Amount mismatch',
  MISSING_ORDER: 'Missing order',
  MISSING_REFUND: 'Missing refund',
  BLOCKED_ORDER: 'Blocked order',
  BLOCKED_REFUND: 'Blocked credit memo'
});

/**
 * Match transactions against S/4 documents and classify exceptions.
 *
 * @param {Array<object>} transactions
 * @param {Array<{ customerReference: string, salesOrder?: string, totalAmount?: number, currency?: string, deliveryBlockReason?: string, overallSDProcessStatus?: string, documentDate?: string }>} salesOrders
 * @param {Array<{ customerReference: string, creditMemoRequest?: string, totalAmount?: number, currency?: string, headerBillingBlockReason?: string, overallSDProcessStatus?: string, documentDate?: string }>} creditMemos
 * @param {string|null} [timeZone] optional IANA timezone to format postedDate
 * @param {string|null} [calendarDate] optional calendar date (YYYY-MM-DD) to only flag amount mismatch when SAP document date matches
 * @returns {Array<object>}
 */
export function buildAmazonS4ExceptionRows(
  transactions,
  salesOrders,
  creditMemos,
  timeZone = null,
  calendarDate = null
) {
  const targetCalendarDate = calendarDate
    ? toDocumentDate(calendarDate) || String(calendarDate).trim().slice(0, 10)
    : null;
  const soByRef = indexByRef(salesOrders);
  const cmByRef = indexByRef(creditMemos);
  const rows = [];

  for (const tx of transactions || []) {
    const type = String(tx?.transactionType || '').toUpperCase();
    if (type !== 'SHIPMENT' && type !== 'REFUND') {
      continue;
    }

    const amazonAmount = amazonTotal(tx);
    const currency = String(tx?.totalAmount?.currencyCode || 'USD');
    const orderId = extractAmazonOrderId(tx) || '';
    const rawPosted = tx?.postedDate ? String(tx.postedDate) : '';
    const postedDate = timeZone ? (formatTimestamp(rawPosted, timeZone) || rawPosted) : rawPosted;
    const status = String(tx?.transactionStatus || '');
    const finEventGroup =
      extractRelatedIdentifier(tx, 'FINANCIAL_EVENT_GROUP_ID') ||
      tx?.financialEventGroupId ||
      tx?.financialEventGroup ||
      tx?.financialEventId ||
      '';
    const settlement =
      extractRelatedIdentifier(tx, 'SETTLEMENT_ID') ||
      tx?.settlementId ||
      tx?.settlement ||
      '';

    if (type === 'SHIPMENT') {
      const matchKey = buildShipmentCustomerReference(tx) || '';
      const s4 = matchKey ? soByRef.get(normalizeRef(matchKey)) : null;
      const documentId = extractRelatedIdentifier(tx, 'SHIPMENT_ID') || '';
      if (!s4) {
        rows.push(
          exceptionRow({
            category: EXCEPTION_CATEGORY.MISSING_ORDER,
            transactionType: type,
            transactionId: String(tx?.transactionId || ''),
            orderId,
            documentId,
            amazonAmount,
            s4Amount: 0,
            currency,
            transactionStatus: status,
            postedDate,
            s4Document: '',
            s4DocumentDate: '',
            finEventGroup,
            settlement
          })
        );
        continue;
      }
      if (amountsDiffer(amazonAmount, s4.totalAmount) && isDocumentDateMatch(s4.documentDate, targetCalendarDate)) {
        rows.push(
          exceptionRow({
            category: EXCEPTION_CATEGORY.AMOUNT_MISMATCH,
            transactionType: type,
            transactionId: String(tx?.transactionId || ''),
            orderId,
            documentId,
            amazonAmount,
            s4Amount: Number(s4.totalAmount) || 0,
            currency: s4.currency || currency,
            transactionStatus: status,
            postedDate,
            s4Document: s4.salesOrder || '',
            s4DocumentDate: s4.documentDate || '',
            finEventGroup,
            settlement
          })
        );
      }
      if (isDeliveryBlocked(s4.deliveryBlockReason)) {
        rows.push(
          exceptionRow({
            category: EXCEPTION_CATEGORY.BLOCKED_ORDER,
            transactionType: type,
            transactionId: String(tx?.transactionId || ''),
            orderId,
            documentId: documentId || `Block ${s4.deliveryBlockReason}`,
            amazonAmount,
            s4Amount: Number(s4.totalAmount) || 0,
            currency: s4.currency || currency,
            transactionStatus: status,
            postedDate,
            s4Document: s4.salesOrder || '',
            s4DocumentDate: s4.documentDate || '',
            finEventGroup,
            settlement
          })
        );
      }
      continue;
    }

    const refundId = extractRelatedIdentifier(tx, 'REFUND_ID') || '';
    const s4 = refundId ? cmByRef.get(normalizeRef(refundId)) : null;
    if (!s4) {
      rows.push(
        exceptionRow({
          category: EXCEPTION_CATEGORY.MISSING_REFUND,
          transactionType: type,
          transactionId: String(tx?.transactionId || ''),
          orderId,
          documentId: refundId,
          amazonAmount,
          s4Amount: 0,
          currency,
          transactionStatus: status,
          postedDate,
          s4Document: '',
          s4DocumentDate: '',
          finEventGroup,
          settlement
        })
      );
      continue;
    }
    if (amountsDiffer(amazonAmount, s4.totalAmount) && isDocumentDateMatch(s4.documentDate, targetCalendarDate)) {
      rows.push(
        exceptionRow({
          category: EXCEPTION_CATEGORY.AMOUNT_MISMATCH,
          transactionType: type,
          transactionId: String(tx?.transactionId || ''),
          orderId,
          documentId: refundId,
          amazonAmount,
          s4Amount: Number(s4.totalAmount) || 0,
          currency: s4.currency || currency,
          transactionStatus: status,
          postedDate,
          s4Document: s4.creditMemoRequest || '',
          s4DocumentDate: s4.documentDate || '',
          finEventGroup,
          settlement
        })
      );
    }
    if (isBillingBlocked(s4.headerBillingBlockReason)) {
      rows.push(
        exceptionRow({
          category: EXCEPTION_CATEGORY.BLOCKED_REFUND,
          transactionType: type,
          transactionId: String(tx?.transactionId || ''),
          orderId,
          documentId: refundId || `Block ${s4.headerBillingBlockReason}`,
          amazonAmount,
          s4Amount: Number(s4.totalAmount) || 0,
          currency: s4.currency || currency,
          transactionStatus: status,
          postedDate,
          s4Document: s4.creditMemoRequest || '',
          s4DocumentDate: s4.documentDate || '',
          finEventGroup,
          settlement
        })
      );
    }
  }

  return rows;
}

function isDocumentDateMatch(s4DocumentDate, targetDate) {
  if (!targetDate) {
    return true;
  }
  const docDate = toDocumentDate(s4DocumentDate);
  return Boolean(docDate && docDate === targetDate);
}

function isDeliveryBlocked(reason) {
  const code = String(reason || '').trim();
  return code === '62' || (code !== '' && code !== '00');
}

function isBillingBlocked(reason) {
  const code = String(reason || '').trim();
  return code === '02' || (code !== '' && code !== '00');
}

/**
 * KPI aggregates for all 8 metrics:
 * Released / Deferred Shipments & Refunds, Missing SO & CM, Amount Mismatch SO & CM.
 *
 * @param {Array<object>} transactions — all Amazon Finances transactions
 * @param {Array<object>} exceptionRows — exception rows from buildAmazonS4ExceptionRows
 * @returns {object}
 */
export function aggregateExceptionKpis(transactions = [], exceptionRows = []) {
  const releasedShipment = emptyKpiSlice();
  const deferredShipment = emptyKpiSlice();
  const releasedRefund = emptyKpiSlice();
  const deferredRefund = emptyKpiSlice();

  for (const tx of transactions || []) {
    const type = String(tx?.transactionType || '').toUpperCase();
    const status = String(tx?.transactionStatus || '').toUpperCase();
    const amount = Math.abs(amazonTotal(tx));
    const currency = String(tx?.totalAmount?.currencyCode || 'USD');

    if (type === 'SHIPMENT') {
      if (status === 'RELEASED') {
        releasedShipment.count += 1;
        releasedShipment.totalAmount += amount;
        releasedShipment.currency = currency;
      } else if (status === 'DEFERRED') {
        deferredShipment.count += 1;
        deferredShipment.totalAmount += amount;
        deferredShipment.currency = currency;
      }
    } else if (type === 'REFUND') {
      if (status === 'RELEASED') {
        releasedRefund.count += 1;
        releasedRefund.totalAmount += amount;
        releasedRefund.currency = currency;
      } else if (status === 'DEFERRED') {
        deferredRefund.count += 1;
        deferredRefund.totalAmount += amount;
        deferredRefund.currency = currency;
      }
    }
  }

  const salesOrderAmountMismatch = emptyKpiSlice();
  const missingSalesOrder = emptyKpiSlice();
  const creditMemoAmountMismatch = emptyKpiSlice();
  const missingCreditMemo = emptyKpiSlice();

  for (const row of exceptionRows || []) {
    const type = String(row.transactionType || '').toUpperCase();
    const cat = String(row.category || '').toUpperCase();
    const amount = Math.abs(Number(row.amazonAmount) || 0);
    const currency = String(row.currency || 'USD');

    if (cat === EXCEPTION_CATEGORY.AMOUNT_MISMATCH) {
      if (type === 'SHIPMENT') {
        salesOrderAmountMismatch.count += 1;
        salesOrderAmountMismatch.totalAmount += amount;
        salesOrderAmountMismatch.currency = currency;
      } else if (type === 'REFUND') {
        creditMemoAmountMismatch.count += 1;
        creditMemoAmountMismatch.totalAmount += amount;
        creditMemoAmountMismatch.currency = currency;
      }
    } else if (cat === EXCEPTION_CATEGORY.MISSING_ORDER) {
      missingSalesOrder.count += 1;
      missingSalesOrder.totalAmount += amount;
      missingSalesOrder.currency = currency;
    } else if (cat === EXCEPTION_CATEGORY.MISSING_REFUND) {
      missingCreditMemo.count += 1;
      missingCreditMemo.totalAmount += amount;
      missingCreditMemo.currency = currency;
    }
  }

  return {
    releasedShipment: roundKpiSlice(releasedShipment),
    deferredShipment: roundKpiSlice(deferredShipment),
    salesOrderAmountMismatch: roundKpiSlice(salesOrderAmountMismatch),
    missingSalesOrder: roundKpiSlice(missingSalesOrder),
    releasedRefund: roundKpiSlice(releasedRefund),
    deferredRefund: roundKpiSlice(deferredRefund),
    creditMemoAmountMismatch: roundKpiSlice(creditMemoAmountMismatch),
    missingCreditMemo: roundKpiSlice(missingCreditMemo)
  };
}

function roundKpiSlice(slice) {
  return {
    count: slice.count,
    totalAmount: Number(slice.totalAmount.toFixed(2)),
    currency: slice.currency || 'USD'
  };
}

/**
 * Backward-compatible KPI 4 helper.
 * @param {Array<object>} rows
 * @returns {{ salesOrderAmountMismatch: object, creditMemoAmountMismatch: object }}
 */
export function aggregateAmountMismatchKpis(rows) {
  const kpis = aggregateExceptionKpis([], rows);
  return {
    salesOrderAmountMismatch: kpis.salesOrderAmountMismatch,
    creditMemoAmountMismatch: kpis.creditMemoAmountMismatch
  };
}

function emptyKpiSlice() {
  return { count: 0, totalAmount: 0, currency: 'USD' };
}

function exceptionRow(row) {
  return {
    ...row,
    categoryLabel: EXCEPTION_CATEGORY_LABEL[row.category] || row.category,
    amazonAmount: Number((Number(row.amazonAmount) || 0).toFixed(2)),
    s4Amount: Number((Number(row.s4Amount) || 0).toFixed(2)),
    s4DocumentDate: String(row.s4DocumentDate || '')
  };
}

function amazonTotal(tx) {
  const raw = tx?.totalAmount?.currencyAmount ?? tx?.totalAmount ?? 0;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

function amountsDiffer(amazonAmount, s4Amount) {
  return Math.abs(Math.abs(Number(amazonAmount) || 0) - Math.abs(Number(s4Amount) || 0)) >
    AMOUNT_TOLERANCE;
}

function indexByRef(rows) {
  const map = new Map();
  for (const row of rows || []) {
    const key = normalizeRef(row?.customerReference);
    if (key && !map.has(key)) {
      map.set(key, row);
    }
  }
  return map;
}

function normalizeRef(value) {
  return String(value ?? '').trim();
}
