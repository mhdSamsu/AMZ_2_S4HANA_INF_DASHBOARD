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

export const AMOUNT_TOLERANCE = Number(
  process.env.AMOUNT_TOLERANCE ||
  process.env.S4_AMOUNT_TOLERANCE ||
  0.01
);

export const EXCEPTION_CATEGORY = Object.freeze({
  MATCHED: 'MATCHED',
  AMOUNT_MISMATCH: 'AMOUNT_MISMATCH',
  MISSING_ORDER: 'MISSING_ORDER',
  MISSING_REFUND: 'MISSING_REFUND',
  BLOCKED_ORDER: 'BLOCKED_ORDER',
  BLOCKED_REFUND: 'BLOCKED_REFUND'
});

export const EXCEPTION_CATEGORY_LABEL = Object.freeze({
  MATCHED: 'Matched',
  AMOUNT_MISMATCH: 'Amount mismatch',
  MISSING_ORDER: 'Missing order',
  MISSING_REFUND: 'Missing refund',
  BLOCKED_ORDER: 'Blocked order',
  BLOCKED_REFUND: 'Blocked credit memo'
});

/**
 * Match transactions against S/4 documents and classify exceptions or matched status.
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
  const filteredTransactions = filterOutAlreadyReleasedDeferred(transactions);

  for (const tx of filteredTransactions) {
    const type = String(tx?.transactionType || '').toUpperCase();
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
    const accountType = String(
      tx?.sellingPartnerMetadata?.accountType ??
      tx?.accountType ??
      ''
    ).trim();

    if (type !== 'SHIPMENT' && type !== 'REFUND') {
      rows.push(
        exceptionRow({
          category: EXCEPTION_CATEGORY.MATCHED,
          transactionType: type,
          transactionId: String(tx?.transactionId || ''),
          orderId,
          documentId: extractRelatedIdentifier(tx, 'SHIPMENT_ID') || extractRelatedIdentifier(tx, 'REFUND_ID') || '',
          amazonAmount,
          s4Amount: 0,
          currency,
          transactionStatus: status,
          postedDate,
          s4Document: '',
          s4DocumentDate: '',
          finEventGroup,
          settlement,
          accountType
        })
      );
      continue;
    }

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
            settlement,
            accountType
          })
        );
        continue;
      }
      let hasException = false;
      if (amountsDiffer(amazonAmount, s4.totalAmount) && isDocumentDateMatch(s4.documentDate, targetCalendarDate)) {
        hasException = true;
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
            settlement,
            accountType
          })
        );
      }
      if (isDeliveryBlocked(s4.deliveryBlockReason)) {
        hasException = true;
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
            settlement,
            accountType
          })
        );
      }
      if (!hasException) {
        rows.push(
          exceptionRow({
            category: EXCEPTION_CATEGORY.MATCHED,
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
            settlement,
            accountType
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
          settlement,
          accountType
        })
      );
      continue;
    }
    let hasException = false;
    if (amountsDiffer(amazonAmount, s4.totalAmount) && isDocumentDateMatch(s4.documentDate, targetCalendarDate)) {
      hasException = true;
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
          settlement,
          accountType
        })
      );
    }
    if (isBillingBlocked(s4.headerBillingBlockReason)) {
      hasException = true;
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
          settlement,
          accountType
        })
      );
    }
    if (!hasException) {
      rows.push(
        exceptionRow({
          category: EXCEPTION_CATEGORY.MATCHED,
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
          settlement,
          accountType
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
  const targetCode = process.env.S4_DELIVERY_BLOCK_REASON || '62';
  return code === targetCode || (code !== '' && code !== '00');
}

function isBillingBlocked(reason) {
  const code = String(reason || '').trim();
  const targetCode = process.env.S4_BILLING_BLOCK_REASON || '02';
  return code === targetCode || (code !== '' && code !== '00');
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
  const deferredReleasedShipment = emptyKpiSlice();
  const releasedRefund = emptyKpiSlice();
  const deferredRefund = emptyKpiSlice();
  const deferredReleasedRefund = emptyKpiSlice();
  const filteredTransactions = filterOutAlreadyReleasedDeferred(transactions);

  for (const tx of filteredTransactions) {
    const type = String(tx?.transactionType || '').toUpperCase();
    const status = String(tx?.transactionStatus || '').toUpperCase();
    const amount = Math.abs(amazonTotal(tx));
    const currency = String(tx?.totalAmount?.currencyCode || 'USD');

    if (type === 'SHIPMENT') {
      if (status === 'RELEASED') {
        releasedShipment.count += 1;
        releasedShipment.totalAmount += amount;
        releasedShipment.amazonAmount += amount;
        releasedShipment.currency = currency;
      } else if (status === 'DEFERRED') {
        deferredShipment.count += 1;
        deferredShipment.totalAmount += amount;
        deferredShipment.amazonAmount += amount;
        deferredShipment.currency = currency;
      } else if (status === 'DEFERRED_RELEASED') {
        deferredReleasedShipment.count += 1;
        deferredReleasedShipment.totalAmount += amount;
        deferredReleasedShipment.amazonAmount += amount;
        deferredReleasedShipment.currency = currency;
      }
    } else if (type === 'REFUND') {
      if (status === 'RELEASED') {
        releasedRefund.count += 1;
        releasedRefund.totalAmount += amount;
        releasedRefund.amazonAmount += amount;
        releasedRefund.currency = currency;
      } else if (status === 'DEFERRED') {
        deferredRefund.count += 1;
        deferredRefund.totalAmount += amount;
        deferredRefund.amazonAmount += amount;
        deferredRefund.currency = currency;
      } else if (status === 'DEFERRED_RELEASED') {
        deferredReleasedRefund.count += 1;
        deferredReleasedRefund.totalAmount += amount;
        deferredReleasedRefund.amazonAmount += amount;
        deferredReleasedRefund.currency = currency;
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
      const amzAmt = Math.abs(Number(row.amazonAmount) || 0);
      const s4Amt = Math.abs(Number(row.s4Amount) || 0);
      if (type === 'SHIPMENT') {
        salesOrderAmountMismatch.count += 1;
        salesOrderAmountMismatch.totalAmount += amzAmt;
        salesOrderAmountMismatch.amazonAmount += amzAmt;
        salesOrderAmountMismatch.s4Amount += s4Amt;
        salesOrderAmountMismatch.currency = currency;
      } else if (type === 'REFUND') {
        creditMemoAmountMismatch.count += 1;
        creditMemoAmountMismatch.totalAmount += amzAmt;
        creditMemoAmountMismatch.amazonAmount += amzAmt;
        creditMemoAmountMismatch.s4Amount += s4Amt;
        creditMemoAmountMismatch.currency = currency;
      }
    } else if (cat === EXCEPTION_CATEGORY.MISSING_ORDER) {
      missingSalesOrder.count += 1;
      missingSalesOrder.totalAmount += amount;
      missingSalesOrder.amazonAmount += amount;
      missingSalesOrder.currency = currency;
    } else if (cat === EXCEPTION_CATEGORY.MISSING_REFUND) {
      missingCreditMemo.count += 1;
      missingCreditMemo.totalAmount += amount;
      missingCreditMemo.amazonAmount += amount;
      missingCreditMemo.currency = currency;
    }
  }

  return {
    releasedShipment: roundKpiSlice(releasedShipment),
    deferredShipment: roundKpiSlice(deferredShipment),
    deferredReleasedShipment: roundKpiSlice(deferredReleasedShipment),
    salesOrderAmountMismatch: roundKpiSlice(salesOrderAmountMismatch),
    missingSalesOrder: roundKpiSlice(missingSalesOrder),
    releasedRefund: roundKpiSlice(releasedRefund),
    deferredRefund: roundKpiSlice(deferredRefund),
    deferredReleasedRefund: roundKpiSlice(deferredReleasedRefund),
    creditMemoAmountMismatch: roundKpiSlice(creditMemoAmountMismatch),
    missingCreditMemo: roundKpiSlice(missingCreditMemo)
  };
}

function roundKpiSlice(slice) {
  const amazonAmount = Number((slice.amazonAmount || slice.totalAmount || 0).toFixed(2));
  const s4Amount = Number((slice.s4Amount || 0).toFixed(2));
  const difference = Number((amazonAmount - s4Amount).toFixed(2));
  return {
    count: slice.count,
    totalAmount: amazonAmount,
    amazonAmount,
    s4Amount,
    difference,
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
  return {
    count: 0,
    totalAmount: 0,
    amazonAmount: 0,
    s4Amount: 0,
    difference: 0,
    currency: 'USD'
  };
}

function exceptionRow(row) {
  return {
    ...row,
    accountType: String(row.accountType || ''),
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

/**
 * Collect matching keys for all RELEASED transactions in a calendar date set.
 *
 * @param {Array<object>} transactions
 * @returns {Set<string>}
 */
export function collectReleasedTransactionKeys(transactions) {
  const releasedKeys = new Set();
  for (const tx of transactions || []) {
    const status = String(tx?.transactionStatus || '').toUpperCase();
    if (status !== 'RELEASED') {
      continue;
    }
    const txId = String(tx?.transactionId || '').trim();
    if (txId) {
      releasedKeys.add(`TXID:${txId}`);
    }
    const type = String(tx?.transactionType || '').toUpperCase();
    const orderId = extractAmazonOrderId(tx);

    if (type === 'SHIPMENT') {
      const shipmentRef = buildShipmentCustomerReference(tx);
      if (shipmentRef) {
        releasedKeys.add(`SHIPMENT_REF:${normalizeRef(shipmentRef)}`);
      }
      const shipmentId = extractRelatedIdentifier(tx, 'SHIPMENT_ID');
      if (shipmentId) {
        releasedKeys.add(`SHIPMENT_ID:${normalizeRef(shipmentId)}`);
        if (orderId) {
          releasedKeys.add(`ORDER_SHIPMENT:${orderId}:${normalizeRef(shipmentId)}`);
        }
      } else if (orderId) {
        releasedKeys.add(`SHIPMENT_ORDER:${orderId}`);
      }
    } else if (type === 'REFUND') {
      const refundId = extractRelatedIdentifier(tx, 'REFUND_ID');
      if (refundId) {
        releasedKeys.add(`REFUND_ID:${normalizeRef(refundId)}`);
        if (orderId) {
          releasedKeys.add(`ORDER_REFUND:${orderId}:${normalizeRef(refundId)}`);
        }
      } else if (orderId) {
        releasedKeys.add(`REFUND_ORDER:${orderId}`);
      }
    } else {
      if (orderId) {
        releasedKeys.add(`OTHER:${type}:${orderId}`);
      }
    }
  }
  return releasedKeys;
}

/**
 * Check if a DEFERRED_RELEASED transaction already has a RELEASED record in the same date dataset.
 *
 * @param {object} tx
 * @param {Set<string>} releasedKeys
 * @returns {boolean}
 */
export function isDeferredReleasedAlreadyReleased(tx, releasedKeys) {
  if (!releasedKeys || releasedKeys.size === 0) {
    return false;
  }
  const status = String(tx?.transactionStatus || '').toUpperCase();
  if (status !== 'DEFERRED_RELEASED') {
    return false;
  }
  const txId = String(tx?.transactionId || '').trim();
  if (txId && releasedKeys.has(`TXID:${txId}`)) {
    return true;
  }
  const type = String(tx?.transactionType || '').toUpperCase();
  const orderId = extractAmazonOrderId(tx);

  if (type === 'SHIPMENT') {
    const shipmentRef = buildShipmentCustomerReference(tx);
    if (shipmentRef && releasedKeys.has(`SHIPMENT_REF:${normalizeRef(shipmentRef)}`)) {
      return true;
    }
    const shipmentId = extractRelatedIdentifier(tx, 'SHIPMENT_ID');
    if (shipmentId) {
      if (releasedKeys.has(`SHIPMENT_ID:${normalizeRef(shipmentId)}`)) {
        return true;
      }
      if (orderId && releasedKeys.has(`ORDER_SHIPMENT:${orderId}:${normalizeRef(shipmentId)}`)) {
        return true;
      }
    } else if (orderId && releasedKeys.has(`SHIPMENT_ORDER:${orderId}`)) {
      return true;
    }
  } else if (type === 'REFUND') {
    const refundId = extractRelatedIdentifier(tx, 'REFUND_ID');
    if (refundId) {
      if (releasedKeys.has(`REFUND_ID:${normalizeRef(refundId)}`)) {
        return true;
      }
      if (orderId && releasedKeys.has(`ORDER_REFUND:${orderId}:${normalizeRef(refundId)}`)) {
        return true;
      }
    } else if (orderId && releasedKeys.has(`REFUND_ORDER:${orderId}`)) {
      return true;
    }
  } else {
    if (orderId && releasedKeys.has(`OTHER:${type}:${orderId}`)) {
      return true;
    }
  }

  return false;
}

/**
 * Filter out DEFERRED_RELEASED transactions that already exist in RELEASED status for that date.
 *
 * @param {Array<object>} transactions
 * @returns {Array<object>}
 */
export function filterOutAlreadyReleasedDeferred(transactions) {
  const list = transactions || [];
  const releasedKeys = collectReleasedTransactionKeys(list);
  if (releasedKeys.size === 0) {
    return list;
  }
  return list.filter((tx) => !isDeferredReleasedAlreadyReleased(tx, releasedKeys));
}

