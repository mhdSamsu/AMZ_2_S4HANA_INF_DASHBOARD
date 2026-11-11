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
import {
  buildShipmentCustomerReference,
  extractDeferredTransactionId
} from './s4-sales-order-match.js';
import { formatTimestamp } from '../enrich/timezone.js';
import { toDocumentDate } from './s4-odata-dates.js';
import {
  amazonOrderIdWithoutDashes,
  formatPaymentPostedDateKey,
  paymentLookupKey
} from './s4-payment-posting-api.js';

export const AMOUNT_TOLERANCE = Number(
  process.env.AMOUNT_TOLERANCE ||
  process.env.S4_AMOUNT_TOLERANCE ||
  0.01
);

export const EXCEPTION_CATEGORY = Object.freeze({
  MATCHED: 'MATCHED',
  POSTED_IN_1809: 'POSTED_IN_1809',
  AMOUNT_MISMATCH: 'AMOUNT_MISMATCH',
  MISSING_ORDER: 'MISSING_ORDER',
  MISSING_REFUND: 'MISSING_REFUND',
  BLOCKED_ORDER: 'BLOCKED_ORDER',
  BLOCKED_REFUND: 'BLOCKED_REFUND'
});

export const EXCEPTION_CATEGORY_LABEL = Object.freeze({
  MATCHED: 'Matched',
  POSTED_IN_1809: 'Posted in 1809',
  AMOUNT_MISMATCH: 'Amount mismatch',
  MISSING_ORDER: 'Missing order',
  MISSING_REFUND: 'Missing refund',
  BLOCKED_ORDER: 'Blocked order',
  BLOCKED_REFUND: 'Blocked credit memo'
});

/**
 * Helper to resolve the SAP Payment Document ID (FI doc) for a transaction.
 * Checks transaction properties, then paymentDocuments Map/Object by lookup keys.
 *
 * @param {object} tx
 * @param {string} type
 * @param {string|null} timeZone
 * @param {Map|object|null} paymentDocuments
 * @returns {string}
 */
function resolvePaymentDocument(tx, type, timeZone, paymentDocuments) {
  const directDoc =
    tx?.s4PaymentDocument ||
    tx?.paymentDocument ||
    tx?.paymentDocumentId ||
    tx?.fiDocument ||
    '';
  if (directDoc) {
    return String(directDoc).trim();
  }
  if (!paymentDocuments) {
    return '';
  }

  const orderId = extractAmazonOrderId(tx) || '';
  const allocNmbr = amazonOrderIdWithoutDashes(orderId);
  let refKey3 = '';
  if (type === 'SHIPMENT') {
    refKey3 = extractRelatedIdentifier(tx, 'SHIPMENT_ID') || '';
  } else if (type === 'REFUND') {
    refKey3 = formatPaymentPostedDateKey(tx?.postedDate, timeZone) || '';
  }

  const lookupKey = allocNmbr && refKey3 ? paymentLookupKey(allocNmbr, refKey3) : '';
  const keysToTry = [
    lookupKey,
    String(tx?.transactionId || ''),
    orderId,
    refKey3
  ].filter(Boolean);

  for (const k of keysToTry) {
    let val = null;
    if (paymentDocuments instanceof Map) {
      val = paymentDocuments.get(k);
    } else if (typeof paymentDocuments === 'object' && paymentDocuments !== null) {
      val = paymentDocuments[k];
    }
    if (val !== undefined && val !== null) {
      if (typeof val === 'string') {
        const s = val.trim();
        if (s) return s;
      } else if (typeof val === 'object') {
        const doc =
          val.messageV2 ||
          val.s4PaymentDocument ||
          val.paymentDocument ||
          val.documentId ||
          '';
        if (doc) return String(doc).trim();
      }
    }
  }

  return '';
}

/**
 * Match transactions against S/4 documents and classify exceptions or matched status.
 *
 * @param {Array<object>} transactions
 * @param {Array<{ customerReference: string, salesOrder?: string, totalAmount?: number, currency?: string, deliveryBlockReason?: string, overallSDProcessStatus?: string, documentDate?: string }>} salesOrders
 * @param {Array<{ customerReference: string, creditMemoRequest?: string, totalAmount?: number, currency?: string, headerBillingBlockReason?: string, overallSDProcessStatus?: string, documentDate?: string }>} creditMemos
 * @param {string|null} [timeZone] optional IANA timezone to format postedDate
 * @param {string|null} [calendarDate] optional calendar date (YYYY-MM-DD) to only flag amount mismatch when SAP document date matches
 * @param {Map|object|null} [paymentDocuments] optional Map/object of SAP payment documents
 * @returns {Array<object>}
 */
export function buildAmazonS4ExceptionRows(
  transactions,
  salesOrders,
  creditMemos,
  timeZone = null,
  calendarDate = null,
  paymentDocuments = null
) {
  const targetCalendarDate = calendarDate
    ? toDocumentDate(calendarDate) || String(calendarDate).trim().slice(0, 10)
    : null;
  const soByRef = indexByRef(salesOrders);
  const cmByRef = indexByRef(creditMemos);
  const matchedSalesOrderNumbers = new Set();
  const matchedCreditMemoNumbers = new Set();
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
    const s4PaymentDocument = resolvePaymentDocument(tx, type, timeZone, paymentDocuments);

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
          s4PaymentDocument,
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
      const s4 = (matchKey ? soByRef.get(normalizeRef(matchKey)) : null) || (orderId ? soByRef.get(normalizeRef(orderId)) : null);
      if (s4?.salesOrder) {
        matchedSalesOrderNumbers.add(s4.salesOrder);
      }
      const documentId = extractRelatedIdentifier(tx, 'SHIPMENT_ID') || '';
      const isPostedIn1809 =
        (tx?.reconcileStatus === 'Revenue Posted' && Boolean(tx?.deferredTransactionDate)) ||
        Boolean(tx?.deferredTransactionDate) ||
        Boolean(tx?.deferredDate);
      if (isPostedIn1809) {
        rows.push(
          exceptionRow({
            category: EXCEPTION_CATEGORY.POSTED_IN_1809,
            transactionType: type,
            transactionId: String(tx?.transactionId || ''),
            orderId,
            documentId,
            amazonAmount,
            s4Amount: s4 ? (Number(s4.totalAmount) || 0) : 0,
            currency: s4?.currency || currency,
            transactionStatus: status,
            postedDate,
            deferredDate: tx.deferredTransactionDate || tx.deferredDate || '',
            deferredTransactionId: tx.deferredTransactionId || extractDeferredTransactionId(tx) || '',
            s4Document: s4?.salesOrder || '',
            s4PaymentDocument,
            s4DocumentDate: s4?.documentDate || '',
            overallSDProcessStatus: s4?.overallSDProcessStatus || '',
            deliveryBlockReason: s4?.deliveryBlockReason || '',
            finEventGroup,
            settlement,
            accountType
          })
        );
        continue;
      }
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
            s4PaymentDocument,
            s4DocumentDate: '',
            finEventGroup,
            settlement,
            accountType
          })
        );
        continue;
      }
      let hasException = false;
      if (amountsDiffer(amazonAmount, s4.totalAmount)) {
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
            s4PaymentDocument,
            s4DocumentDate: s4.documentDate || '',
            overallSDProcessStatus: s4.overallSDProcessStatus || '',
            deliveryBlockReason: s4.deliveryBlockReason || '',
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
            s4PaymentDocument,
            s4DocumentDate: s4.documentDate || '',
            overallSDProcessStatus: s4.overallSDProcessStatus || '',
            deliveryBlockReason: s4.deliveryBlockReason || '',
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
            s4PaymentDocument,
            s4DocumentDate: s4.documentDate || '',
            overallSDProcessStatus: s4.overallSDProcessStatus || '',
            deliveryBlockReason: s4.deliveryBlockReason || '',
            finEventGroup,
            settlement,
            accountType
          })
        );
      }
      continue;
    }

    const refundId = extractRelatedIdentifier(tx, 'REFUND_ID') || '';
    const s4 = (refundId ? cmByRef.get(normalizeRef(refundId)) : null) || (orderId ? cmByRef.get(normalizeRef(orderId)) : null);
    if (s4?.creditMemoRequest) {
      matchedCreditMemoNumbers.add(s4.creditMemoRequest);
    }
    const isPostedIn1809 =
      (tx?.reconcileStatus === 'Revenue Posted' && Boolean(tx?.deferredTransactionDate)) ||
      Boolean(tx?.deferredTransactionDate) ||
      Boolean(tx?.deferredDate);
    if (isPostedIn1809) {
      rows.push(
        exceptionRow({
          category: EXCEPTION_CATEGORY.POSTED_IN_1809,
          transactionType: type,
          transactionId: String(tx?.transactionId || ''),
          orderId,
          documentId: refundId,
          amazonAmount,
          s4Amount: s4 ? (Number(s4.totalAmount) || 0) : 0,
          currency: s4?.currency || currency,
          transactionStatus: status,
          postedDate,
          deferredDate: tx.deferredTransactionDate || tx.deferredDate || '',
          deferredTransactionId: tx.deferredTransactionId || extractDeferredTransactionId(tx) || '',
          s4Document: s4?.creditMemoRequest || '',
          s4PaymentDocument,
          s4DocumentDate: s4?.documentDate || '',
          overallSDProcessStatus: s4?.overallSDProcessStatus || '',
          headerBillingBlockReason: s4?.headerBillingBlockReason || '',
          finEventGroup,
          settlement,
          accountType
        })
      );
      continue;
    }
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
          s4PaymentDocument,
          s4DocumentDate: '',
          finEventGroup,
          settlement,
          accountType
        })
      );
      continue;
    }
    let hasException = false;
    if (amountsDiffer(amazonAmount, s4.totalAmount)) {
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
          s4PaymentDocument,
          s4DocumentDate: s4.documentDate || '',
          overallSDProcessStatus: s4.overallSDProcessStatus || '',
          headerBillingBlockReason: s4.headerBillingBlockReason || '',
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
          s4PaymentDocument,
          s4DocumentDate: s4.documentDate || '',
          overallSDProcessStatus: s4.overallSDProcessStatus || '',
          headerBillingBlockReason: s4.headerBillingBlockReason || '',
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
          s4PaymentDocument,
          s4DocumentDate: s4.documentDate || '',
          overallSDProcessStatus: s4.overallSDProcessStatus || '',
          headerBillingBlockReason: s4.headerBillingBlockReason || '',
          finEventGroup,
          settlement,
          accountType
        })
      );
    }
  }

  const unmatchedSalesOrders = (Array.isArray(salesOrders) ? salesOrders : []).filter(
    (so) => !matchedSalesOrderNumbers.has(so.salesOrder)
  );
  if ((filteredTransactions.length === 0 || !targetCalendarDate) && unmatchedSalesOrders.length > 0) {
    for (const so of unmatchedSalesOrders) {
      const deliveryBlocked = isDeliveryBlocked(so.deliveryBlockReason);
      const cat = deliveryBlocked ? EXCEPTION_CATEGORY.BLOCKED_ORDER : EXCEPTION_CATEGORY.MISSING_ORDER;
      rows.push(
        exceptionRow({
          category: cat,
          transactionType: 'SHIPMENT',
          transactionId: '',
          orderId: so.customerReference || '',
          documentId: deliveryBlocked ? `Block ${so.deliveryBlockReason}` : '',
          amazonAmount: 0,
          s4Amount: Number(so.totalAmount) || 0,
          currency: so.currency || 'USD',
          transactionStatus: 'S4_ONLY',
          postedDate: so.documentDate || '',
          s4Document: so.salesOrder || '',
          s4PaymentDocument: '',
          s4DocumentDate: so.documentDate || '',
          overallSDProcessStatus: so.overallSDProcessStatus || '',
          deliveryBlockReason: so.deliveryBlockReason || '',
          finEventGroup: '',
          settlement: '',
          accountType: ''
        })
      );
    }
  }

  const unmatchedCreditMemos = (Array.isArray(creditMemos) ? creditMemos : []).filter(
    (cm) => !matchedCreditMemoNumbers.has(cm.creditMemoRequest)
  );
  if ((filteredTransactions.length === 0 || !targetCalendarDate) && unmatchedCreditMemos.length > 0) {
    for (const cm of unmatchedCreditMemos) {
      const billingBlocked = isBillingBlocked(cm.headerBillingBlockReason);
      const cat = billingBlocked ? EXCEPTION_CATEGORY.BLOCKED_REFUND : EXCEPTION_CATEGORY.MISSING_REFUND;
      rows.push(
        exceptionRow({
          category: cat,
          transactionType: 'REFUND',
          transactionId: '',
          orderId: cm.customerReference || '',
          documentId: billingBlocked ? `Block ${cm.headerBillingBlockReason}` : '',
          amazonAmount: 0,
          s4Amount: Number(cm.totalAmount) || 0,
          currency: cm.currency || 'USD',
          transactionStatus: 'S4_ONLY',
          postedDate: cm.documentDate || '',
          s4Document: cm.creditMemoRequest || '',
          s4PaymentDocument: '',
          s4DocumentDate: cm.documentDate || '',
          overallSDProcessStatus: cm.overallSDProcessStatus || '',
          headerBillingBlockReason: cm.headerBillingBlockReason || '',
          finEventGroup: '',
          settlement: '',
          accountType: ''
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
 * @param {string|null} [calendarDate] — optional target calendar date (YYYY-MM-DD) to only tally SAP documents for that date
 * @returns {object}
 */
export function aggregateExceptionKpis(transactions = [], exceptionRows = [], calendarDate = null) {
  const releasedShipment = emptyKpiSlice();
  const deferredShipment = emptyKpiSlice();
  const deferredReleasedShipment = emptyKpiSlice();
  const releasedRefund = emptyKpiSlice();
  const deferredRefund = emptyKpiSlice();
  const deferredReleasedRefund = emptyKpiSlice();

  const targetCalendarDate = calendarDate
    ? toDocumentDate(calendarDate) || String(calendarDate).trim().slice(0, 10)
    : null;

  const hasTransactions = Array.isArray(transactions) && transactions.length > 0;

  // Aggregate Amazon Feed KBIs from raw Amazon transactions whenever available
  if (hasTransactions) {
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
  }

  const salesOrderAmountMismatch = emptyKpiSlice();
  const missingSalesOrder = emptyKpiSlice();
  const sapReleasedOrders = emptyKpiSlice();
  const sapDeferredOrders = emptyKpiSlice();
  const sapDeferredReleasedOrders = emptyKpiSlice();
  const sapReleasedCompletedOrders = emptyKpiSlice();
  const sapDeferredCompletedOrders = emptyKpiSlice();
  const sapDeferredReleasedCompletedOrders = emptyKpiSlice();
  const sapReleasedOpenOrders = emptyKpiSlice();
  const sapDeferredOpenOrders = emptyKpiSlice();
  const sapDeferredReleasedOpenOrders = emptyKpiSlice();

  const creditMemoAmountMismatch = emptyKpiSlice();
  const missingCreditMemo = emptyKpiSlice();
  const sapReleasedCreditMemos = emptyKpiSlice();
  const sapDeferredCreditMemos = emptyKpiSlice();
  const sapDeferredReleasedCreditMemos = emptyKpiSlice();
  const sapReleasedCompletedCreditMemos = emptyKpiSlice();
  const sapDeferredCompletedCreditMemos = emptyKpiSlice();
  const sapDeferredReleasedCompletedCreditMemos = emptyKpiSlice();
  const sapReleasedOpenCreditMemos = emptyKpiSlice();
  const sapDeferredOpenCreditMemos = emptyKpiSlice();
  const sapDeferredReleasedOpenCreditMemos = emptyKpiSlice();

  for (const row of exceptionRows || []) {
    const type = String(row.transactionType || '').toUpperCase();
    const status = String(row.transactionStatus || '').toUpperCase();
    const cat = String(row.category || '').toUpperCase();
    const amount = Math.abs(Number(row.amazonAmount) || 0);
    const s4Amt = Math.abs(Number(row.s4Amount) || 0);
    const currency = String(row.currency || 'USD');
    const hasS4Doc = Boolean(row.s4Document) && cat !== EXCEPTION_CATEGORY.MISSING_ORDER && cat !== EXCEPTION_CATEGORY.MISSING_REFUND;
    const processStatus = String(row.overallSDProcessStatus || '').trim().toUpperCase();
    const isDocDateMatch = isDocumentDateMatch(row.s4DocumentDate, targetCalendarDate);

    // Amazon Feed KBIs (Released / Deferred / Deferred Released):
    // Fallback: If raw transactions were not provided, count all transactions originating from
    // the Amazon settlement feed for this batch/date from exception rows, regardless of when
    // the earlier SAP Sales Order or Credit Memo document was created.
    if (!hasTransactions && status !== 'S4_ONLY') {
      const kbiAmt = amount || s4Amt;
      if (type === 'SHIPMENT') {
        if (status === 'RELEASED') {
          releasedShipment.count += 1;
          releasedShipment.totalAmount += kbiAmt;
          releasedShipment.amazonAmount += amount;
          releasedShipment.s4Amount += s4Amt;
          releasedShipment.currency = currency;
        } else if (status === 'DEFERRED') {
          deferredShipment.count += 1;
          deferredShipment.totalAmount += kbiAmt;
          deferredShipment.amazonAmount += amount;
          deferredShipment.s4Amount += s4Amt;
          deferredShipment.currency = currency;
        } else if (status === 'DEFERRED_RELEASED') {
          deferredReleasedShipment.count += 1;
          deferredReleasedShipment.totalAmount += kbiAmt;
          deferredReleasedShipment.amazonAmount += amount;
          deferredReleasedShipment.s4Amount += s4Amt;
          deferredReleasedShipment.currency = currency;
        }
      } else if (type === 'REFUND') {
        if (status === 'RELEASED') {
          releasedRefund.count += 1;
          releasedRefund.totalAmount += kbiAmt;
          releasedRefund.amazonAmount += amount;
          releasedRefund.s4Amount += s4Amt;
          releasedRefund.currency = currency;
        } else if (status === 'DEFERRED') {
          deferredRefund.count += 1;
          deferredRefund.totalAmount += kbiAmt;
          deferredRefund.amazonAmount += amount;
          deferredRefund.s4Amount += s4Amt;
          deferredRefund.currency = currency;
        } else if (status === 'DEFERRED_RELEASED') {
          deferredReleasedRefund.count += 1;
          deferredReleasedRefund.totalAmount += kbiAmt;
          deferredReleasedRefund.amazonAmount += amount;
          deferredReleasedRefund.s4Amount += s4Amt;
          deferredReleasedRefund.currency = currency;
        }
      }
    }

    if (type === 'SHIPMENT' && hasS4Doc && isDocDateMatch) {
      if (status === 'RELEASED') {
        sapReleasedOrders.count += 1;
        sapReleasedOrders.totalAmount += s4Amt;
        sapReleasedOrders.s4Amount += s4Amt;
        sapReleasedOrders.currency = currency;
        if (processStatus === 'C') {
          sapReleasedCompletedOrders.count += 1;
          sapReleasedCompletedOrders.totalAmount += s4Amt;
          sapReleasedCompletedOrders.s4Amount += s4Amt;
          sapReleasedCompletedOrders.currency = currency;
        } else if (processStatus === 'A') {
          sapReleasedOpenOrders.count += 1;
          sapReleasedOpenOrders.totalAmount += s4Amt;
          sapReleasedOpenOrders.s4Amount += s4Amt;
          sapReleasedOpenOrders.currency = currency;
        }
      } else if (status === 'DEFERRED') {
        sapDeferredOrders.count += 1;
        sapDeferredOrders.totalAmount += s4Amt;
        sapDeferredOrders.s4Amount += s4Amt;
        sapDeferredOrders.currency = currency;
        if (processStatus === 'C') {
          sapDeferredCompletedOrders.count += 1;
          sapDeferredCompletedOrders.totalAmount += s4Amt;
          sapDeferredCompletedOrders.s4Amount += s4Amt;
          sapDeferredCompletedOrders.currency = currency;
        } else if (processStatus === 'A') {
          sapDeferredOpenOrders.count += 1;
          sapDeferredOpenOrders.totalAmount += s4Amt;
          sapDeferredOpenOrders.s4Amount += s4Amt;
          sapDeferredOpenOrders.currency = currency;
        }
      } else if (status === 'DEFERRED_RELEASED') {
        sapDeferredReleasedOrders.count += 1;
        sapDeferredReleasedOrders.totalAmount += s4Amt;
        sapDeferredReleasedOrders.s4Amount += s4Amt;
        sapDeferredReleasedOrders.currency = currency;
        if (processStatus === 'C') {
          sapDeferredReleasedCompletedOrders.count += 1;
          sapDeferredReleasedCompletedOrders.totalAmount += s4Amt;
          sapDeferredReleasedCompletedOrders.s4Amount += s4Amt;
          sapDeferredReleasedCompletedOrders.currency = currency;
        } else if (processStatus === 'A') {
          sapDeferredReleasedOpenOrders.count += 1;
          sapDeferredReleasedOpenOrders.totalAmount += s4Amt;
          sapDeferredReleasedOpenOrders.s4Amount += s4Amt;
          sapDeferredReleasedOpenOrders.currency = currency;
        }
      }
    } else if (type === 'REFUND' && hasS4Doc && isDocDateMatch) {
      if (status === 'RELEASED') {
        sapReleasedCreditMemos.count += 1;
        sapReleasedCreditMemos.totalAmount += s4Amt;
        sapReleasedCreditMemos.s4Amount += s4Amt;
        sapReleasedCreditMemos.currency = currency;
        if (processStatus === 'C') {
          sapReleasedCompletedCreditMemos.count += 1;
          sapReleasedCompletedCreditMemos.totalAmount += s4Amt;
          sapReleasedCompletedCreditMemos.s4Amount += s4Amt;
          sapReleasedCompletedCreditMemos.currency = currency;
        } else if (processStatus === 'A') {
          sapReleasedOpenCreditMemos.count += 1;
          sapReleasedOpenCreditMemos.totalAmount += s4Amt;
          sapReleasedOpenCreditMemos.s4Amount += s4Amt;
          sapReleasedOpenCreditMemos.currency = currency;
        }
      } else if (status === 'DEFERRED') {
        sapDeferredCreditMemos.count += 1;
        sapDeferredCreditMemos.totalAmount += s4Amt;
        sapDeferredCreditMemos.s4Amount += s4Amt;
        sapDeferredCreditMemos.currency = currency;
        if (processStatus === 'C') {
          sapDeferredCompletedCreditMemos.count += 1;
          sapDeferredCompletedCreditMemos.totalAmount += s4Amt;
          sapDeferredCompletedCreditMemos.s4Amount += s4Amt;
          sapDeferredCompletedCreditMemos.currency = currency;
        } else if (processStatus === 'A') {
          sapDeferredOpenCreditMemos.count += 1;
          sapDeferredOpenCreditMemos.totalAmount += s4Amt;
          sapDeferredOpenCreditMemos.s4Amount += s4Amt;
          sapDeferredOpenCreditMemos.currency = currency;
        }
      } else if (status === 'DEFERRED_RELEASED') {
        sapDeferredReleasedCreditMemos.count += 1;
        sapDeferredReleasedCreditMemos.totalAmount += s4Amt;
        sapDeferredReleasedCreditMemos.s4Amount += s4Amt;
        sapDeferredReleasedCreditMemos.currency = currency;
        if (processStatus === 'C') {
          sapDeferredReleasedCompletedCreditMemos.count += 1;
          sapDeferredReleasedCompletedCreditMemos.totalAmount += s4Amt;
          sapDeferredReleasedCompletedCreditMemos.s4Amount += s4Amt;
          sapDeferredReleasedCompletedCreditMemos.currency = currency;
        } else if (processStatus === 'A') {
          sapDeferredReleasedOpenCreditMemos.count += 1;
          sapDeferredReleasedOpenCreditMemos.totalAmount += s4Amt;
          sapDeferredReleasedOpenCreditMemos.s4Amount += s4Amt;
          sapDeferredReleasedOpenCreditMemos.currency = currency;
        }
      }
    }

    if (cat === EXCEPTION_CATEGORY.AMOUNT_MISMATCH) {
      if (!targetCalendarDate || isDocDateMatch) {
        const amzAmt = Math.abs(Number(row.amazonAmount) || 0);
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
      }
    } else if (cat === EXCEPTION_CATEGORY.MISSING_ORDER) {
      const isMissingMatch = !targetCalendarDate || isDocumentDateMatch(row.s4DocumentDate || row.postedDate, targetCalendarDate);
      if (isMissingMatch) {
        missingSalesOrder.count += 1;
        missingSalesOrder.totalAmount += amount;
        missingSalesOrder.amazonAmount += amount;
        missingSalesOrder.currency = currency;
      }
    } else if (cat === EXCEPTION_CATEGORY.MISSING_REFUND) {
      const isMissingMatch = !targetCalendarDate || isDocumentDateMatch(row.s4DocumentDate || row.postedDate, targetCalendarDate);
      if (isMissingMatch) {
        missingCreditMemo.count += 1;
        missingCreditMemo.totalAmount += amount;
        missingCreditMemo.amazonAmount += amount;
        missingCreditMemo.currency = currency;
      }
    }
  }

  return {
    releasedShipment: roundKpiSlice(releasedShipment),
    deferredShipment: roundKpiSlice(deferredShipment),
    deferredReleasedShipment: roundKpiSlice(deferredReleasedShipment),
    sapReleasedOrders: roundKpiSlice(sapReleasedOrders),
    sapDeferredOrders: roundKpiSlice(sapDeferredOrders),
    sapDeferredReleasedOrders: roundKpiSlice(sapDeferredReleasedOrders),
    sapReleasedCompletedOrders: roundKpiSlice(sapReleasedCompletedOrders),
    sapDeferredCompletedOrders: roundKpiSlice(sapDeferredCompletedOrders),
    sapDeferredReleasedCompletedOrders: roundKpiSlice(sapDeferredReleasedCompletedOrders),
    sapReleasedOpenOrders: roundKpiSlice(sapReleasedOpenOrders),
    sapDeferredOpenOrders: roundKpiSlice(sapDeferredOpenOrders),
    sapDeferredReleasedOpenOrders: roundKpiSlice(sapDeferredReleasedOpenOrders),
    salesOrderAmountMismatch: roundKpiSlice(salesOrderAmountMismatch),
    missingSalesOrder: roundKpiSlice(missingSalesOrder),
    releasedRefund: roundKpiSlice(releasedRefund),
    deferredRefund: roundKpiSlice(deferredRefund),
    deferredReleasedRefund: roundKpiSlice(deferredReleasedRefund),
    sapReleasedCreditMemos: roundKpiSlice(sapReleasedCreditMemos),
    sapDeferredCreditMemos: roundKpiSlice(sapDeferredCreditMemos),
    sapDeferredReleasedCreditMemos: roundKpiSlice(sapDeferredReleasedCreditMemos),
    sapReleasedCompletedCreditMemos: roundKpiSlice(sapReleasedCompletedCreditMemos),
    sapDeferredCompletedCreditMemos: roundKpiSlice(sapDeferredCompletedCreditMemos),
    sapDeferredReleasedCompletedCreditMemos: roundKpiSlice(sapDeferredReleasedCompletedCreditMemos),
    sapReleasedOpenCreditMemos: roundKpiSlice(sapReleasedOpenCreditMemos),
    sapDeferredOpenCreditMemos: roundKpiSlice(sapDeferredOpenCreditMemos),
    sapDeferredReleasedOpenCreditMemos: roundKpiSlice(sapDeferredReleasedOpenCreditMemos),
    creditMemoAmountMismatch: roundKpiSlice(creditMemoAmountMismatch),
    missingCreditMemo: roundKpiSlice(missingCreditMemo)
  };
}

function roundKpiSlice(slice) {
  const totalAmount = Number((slice.totalAmount !== undefined ? slice.totalAmount : (slice.amazonAmount || 0)).toFixed(2));
  const amazonAmount = Number((slice.amazonAmount || (slice.s4Amount ? 0 : slice.totalAmount) || 0).toFixed(2));
  const s4Amount = Number((slice.s4Amount || 0).toFixed(2));
  const difference = Number((amazonAmount - s4Amount).toFixed(2));
  return {
    count: slice.count,
    totalAmount,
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
    deferredDate: String(row.deferredDate || ''),
    deferredTransactionId: String(row.deferredTransactionId || ''),
    amazonAmount: Number((Number(row.amazonAmount) || 0).toFixed(2)),
    s4Amount: Number((Number(row.s4Amount) || 0).toFixed(2)),
    s4Document: String(row.s4Document || ''),
    s4PaymentDocument: String(row.s4PaymentDocument || ''),
    s4DocumentDate: String(row.s4DocumentDate || ''),
    overallSDProcessStatus: String(row.overallSDProcessStatus || '')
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

