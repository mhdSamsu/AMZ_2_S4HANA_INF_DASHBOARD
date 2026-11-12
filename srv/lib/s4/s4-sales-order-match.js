'use strict';

/**
 * Match Amazon Finances Shipment / Refund transactions against S/4HANA.
 *
 * | Amazon type        | S/4 source              | Match key                                      |
 * |--------------------|-------------------------|------------------------------------------------|
 * | SHIPMENT           | Sales Order             | CustomerReference = `{ORDER_ID}-{SHIPMENT_ID}` |
 * | RELEASED SHIPMENT  | + ZAMAZON_DOCUMENT_POSTING (MODE=R) | ALLOC_NMBR = Order ID without dashes, REF_KEY_3 = SHIPMENT_ID |
 * | REFUND             | Credit Memo Request     | PurchaseOrderByCustomer = `REFUND_ID`          |
 * | RELEASED REFUND    | + ZAMAZON_DOCUMENT_POSTING (MODE=R) | ALLOC_NMBR = Order ID without dashes, REF_KEY_3 = compact PostedDate |
 *
 * Released Shipment / Released Refund keep/drop:
 *   1. No sales order / credit memo → keep
 *   2. Document exists → RFC payment lookup
 *   3. No FI document (`NO Document Available`) → keep
 *   4. FI document already posted → drop
 *
 * Deferred rows still use sales-order / credit-memo presence only.
 * Rows missing required relatedIdentifiers cannot be matched and stay missing.
 */

import {
  extractAmazonOrderId,
  extractRelatedIdentifier,
  isShipmentOrRefund,
  isDeferredTransaction
} from '../enrich/enrich-transactions.js';
import {
  amazonOrderIdWithoutDashes,
  formatPaymentPostedDateKey,
  paymentLookupKey
} from './s4-payment-posting-api.js';
import { formatTimestamp } from '../enrich/timezone.js';

/**
 * Build Customer Reference used for Shipment matching: `{orderId}-{shipmentId}`.
 * @returns {string|null}
 */
export function buildShipmentCustomerReference(transaction) {
  const orderId = extractAmazonOrderId(transaction);
  const shipmentId = extractRelatedIdentifier(transaction, 'SHIPMENT_ID');
  if (!orderId || !shipmentId) {
    return null;
  }
  return `${orderId}-${shipmentId}`;
}

/**
 * Shipment references for Sales Order lookup.
 * @returns {string[]}
 */
export function collectShipmentCustomerReferences(transactions) {
  const refs = new Set();
  for (const tx of transactions || []) {
    const type = String(tx?.transactionType || '').toUpperCase();
    if (type !== 'SHIPMENT') {
      continue;
    }
    const ref = buildShipmentCustomerReference(tx);
    if (ref) {
      refs.add(ref);
    }
  }
  return [...refs];
}

/**
 * Refund IDs for Credit Memo Request $filter (PurchaseOrderByCustomer).
 * @returns {string[]}
 */
export function collectRefundLookupKeys(transactions) {
  const refundIds = new Set();
  for (const tx of transactions || []) {
    const type = String(tx?.transactionType || '').toUpperCase();
    if (type !== 'REFUND') {
      continue;
    }
    const refundId = extractRelatedIdentifier(tx, 'REFUND_ID');
    if (refundId) {
      refundIds.add(refundId);
    }
  }
  return [...refundIds];
}

/**
 * @param {object} transaction — Amazon Finances transaction
 * @param {Array<{ customerReference: string }>} salesOrders
 * @param {Array<{ customerReference?: string }>} creditMemos
 * @returns {boolean}
 */
export function isTransactionPostedInS4(
  transaction,
  salesOrders,
  creditMemos
) {
  const type = String(transaction?.transactionType || '').toUpperCase();
  const shipmentRows = salesOrders || [];
  const refundRows = creditMemos || [];

  if (type === 'SHIPMENT') {
    const ref = buildShipmentCustomerReference(transaction);
    if (!ref) {
      return false;
    }
    return shipmentRows.some(
      (so) => normalizeRef(so.customerReference) === normalizeRef(ref)
    );
  }

  if (type === 'REFUND') {
    const refundId = extractRelatedIdentifier(transaction, 'REFUND_ID');
    if (!refundId) {
      return false;
    }
    return refundRows.some(
      (cm) => normalizeRef(cm.customerReference) === normalizeRef(refundId)
    );
  }

  return false;
}

/**
 * Keep Amazon transactions that are not yet represented in S/4.
 * Released shipments and refunds also require a payment document before they are dropped.
 *
 * @param {object[]} transactions
 * @param {Array<{ customerReference: string }>} salesOrders
 * @param {Array<{ customerReference?: string }>} creditMemos
 * @param {Set<string>|string[]} [paymentPostedKeys] `${ALLOC_NMBR}|${REF_KEY_3}`
 * @param {string|null} [timeZone] used to compact refund PostedDate for REF_KEY_3
 * @returns {object[]}
 */
export function filterMissingTransactions(
  transactions,
  salesOrders,
  creditMemos,
  paymentPostedKeys = [],
  timeZone = null
) {
  const postedPayments = toKeySet(paymentPostedKeys);
  return (transactions || []).filter((tx) =>
    isMissingInS4(tx, salesOrders, creditMemos, postedPayments, timeZone)
  );
}

export function isReleasedShipment(transaction) {
  return isReleasedType(transaction, 'SHIPMENT');
}

export function isReleasedRefund(transaction) {
  return isReleasedType(transaction, 'REFUND');
}

/**
 * Released shipments with a sales order, plus released refunds with a credit memo.
 * @returns {Array<{ allocNmbr: string, refKey3: string }>}
 */
export function collectReleasedPaymentLookups(
  transactions,
  salesOrders,
  creditMemos,
  timeZone = null
) {
  return [
    ...collectReleasedShipmentPaymentLookups(transactions, salesOrders),
    ...collectReleasedRefundPaymentLookups(transactions, creditMemos, timeZone)
  ];
}

/**
 * Released shipments that already have a sales order — candidates for RFC.
 * @returns {Array<{ allocNmbr: string, refKey3: string }>}
 */
export function collectReleasedShipmentPaymentLookups(transactions, salesOrders) {
  const lookups = [];
  const seen = new Set();
  const soRefSet = new Set(
    (salesOrders || []).map((so) => normalizeRef(so.customerReference)).filter(Boolean)
  );
  for (const tx of transactions || []) {
    if (!isReleasedShipment(tx)) {
      continue;
    }
    const ref = buildShipmentCustomerReference(tx);
    if (!ref || !soRefSet.has(normalizeRef(ref))) {
      continue;
    }
    const orderId = extractAmazonOrderId(tx);
    const shipmentId = extractRelatedIdentifier(tx, 'SHIPMENT_ID');
    if (!orderId || !shipmentId) {
      continue;
    }
    const allocNmbr = amazonOrderIdWithoutDashes(orderId);
    const key = paymentLookupKey(allocNmbr, shipmentId);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    lookups.push({ allocNmbr, refKey3: shipmentId });
  }
  return lookups;
}

/**
 * Released refunds that already have a credit memo — candidates for RFC.
 * REF_KEY_3 = compact PostedDate (YYYYMMDDHHmmssZZZZ).
 * @returns {Array<{ allocNmbr: string, refKey3: string }>}
 */
export function collectReleasedRefundPaymentLookups(
  transactions,
  creditMemos,
  timeZone = null
) {
  const lookups = [];
  const seen = new Set();
  const cmRefSet = new Set(
    (creditMemos || []).map((cm) => normalizeRef(cm.customerReference)).filter(Boolean)
  );
  for (const tx of transactions || []) {
    if (!isReleasedRefund(tx)) {
      continue;
    }
    const refundId = extractRelatedIdentifier(tx, 'REFUND_ID');
    if (!refundId || !cmRefSet.has(normalizeRef(refundId))) {
      continue;
    }
    const orderId = extractAmazonOrderId(tx);
    const refKey3 = formatPaymentPostedDateKey(tx.postedDate, timeZone);
    if (!orderId || !refKey3) {
      continue;
    }
    const allocNmbr = amazonOrderIdWithoutDashes(orderId);
    const key = paymentLookupKey(allocNmbr, refKey3);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    lookups.push({ allocNmbr, refKey3 });
  }
  return lookups;
}

function isReleasedType(transaction, expectedType) {
  const type = String(transaction?.transactionType || '').toUpperCase();
  const status = String(transaction?.transactionStatus || '').toUpperCase();
  return type === expectedType && status === 'RELEASED';
}

function isMissingInS4(transaction, salesOrders, creditMemos, postedPayments, timeZone) {
  if (transaction?.reconcileStatus === 'Revenue Posted') {
    return false;
  }
  if (!isShipmentOrRefund(transaction)) {
    return false;
  }

  const type = String(transaction?.transactionType || '').toUpperCase();
  if (type === 'REFUND') {
    const hasCreditMemo = isTransactionPostedInS4(transaction, salesOrders, creditMemos);
    if (!isReleasedRefund(transaction)) {
      return !hasCreditMemo;
    }
    if (!hasCreditMemo) {
      return true;
    }
    return !hasPaymentDocument(transaction, postedPayments, timeZone);
  }

  const hasSalesOrder = isTransactionPostedInS4(transaction, salesOrders, creditMemos);
  if (!isReleasedShipment(transaction)) {
    return !hasSalesOrder;
  }

  if (!hasSalesOrder) {
    return true;
  }

  return !hasPaymentDocument(transaction, postedPayments, timeZone);
}

function hasPaymentDocument(transaction, postedPayments, timeZone) {
  const orderId = extractAmazonOrderId(transaction);
  if (!orderId) {
    return false;
  }
  const type = String(transaction?.transactionType || '').toUpperCase();
  const refKey3 =
    type === 'REFUND'
      ? formatPaymentPostedDateKey(transaction.postedDate, timeZone)
      : extractRelatedIdentifier(transaction, 'SHIPMENT_ID');
  if (!refKey3) {
    return false;
  }
  const key = paymentLookupKey(amazonOrderIdWithoutDashes(orderId), refKey3);
  return postedPayments.has(key);
}

function toKeySet(keys) {
  if (keys instanceof Set) {
    return keys;
  }
  return new Set(keys || []);
}

function normalizeRef(value) {
  return String(value ?? '').trim();
}


/**
 * Index S/4 sales orders and credit memos by normalized customerReference for O(1) lookup.
 * @param {Array<object>} salesOrders
 * @param {Array<object>} creditMemos
 * @returns {{ soByRef: Map<string, object>, cmByRef: Map<string, object> }}
 */
export function indexS4DocumentsByReference(salesOrders = [], creditMemos = []) {
  const soByRef = new Map();
  for (const so of salesOrders || []) {
    const key = normalizeRef(so?.customerReference);
    if (key && !soByRef.has(key)) {
      soByRef.set(key, so);
    }
  }

  const cmByRef = new Map();
  for (const cm of creditMemos || []) {
    const key = normalizeRef(cm?.customerReference);
    if (key && !cmByRef.has(key)) {
      cmByRef.set(key, cm);
    }
  }

  return { soByRef, cmByRef };
}

/**
 * Check if a Shipment or Refund transaction is created in S/4HANA.
 * Supports both RELEASED and DEFERRED / non-released transactions.
 * @param {object} transaction
 * @param {Array<object>|Map<string, object>} [salesOrders]
 * @param {Array<object>|Map<string, object>} [creditMemos]
 * @returns {{ isCreated: boolean, salesOrder: string|null, customerReference: string|null, assignment: string|null }}
 */
export function matchTransactionWithS4(
  transaction,
  salesOrders = [],
  creditMemos = []
) {
  const type = String(transaction?.transactionType || '').toUpperCase();
  if (type !== 'SHIPMENT' && type !== 'REFUND') {
    return {
      isCreated: false,
      salesOrder: null,
      customerReference: null,
      assignment: null
    };
  }

  const { soByRef, cmByRef } =
    salesOrders instanceof Map && creditMemos instanceof Map
      ? { soByRef: salesOrders, cmByRef: creditMemos }
      : indexS4DocumentsByReference(salesOrders, creditMemos);

  const orderId = extractAmazonOrderId(transaction) || '';

  if (type === 'SHIPMENT') {
    const ref = buildShipmentCustomerReference(transaction);
    const match =
      (ref ? soByRef.get(normalizeRef(ref)) : null) ||
      (orderId ? soByRef.get(normalizeRef(orderId)) : null);

    if (match && match.salesOrder) {
      return {
        isCreated: true,
        salesOrder: String(match.salesOrder),
        customerReference: match.customerReference
          ? String(match.customerReference)
          : (ref || orderId),
        assignment: match.assignment
          ? String(match.assignment)
          : match.assignmentReference
            ? String(match.assignmentReference)
            : ''
      };
    }
  }

  if (type === 'REFUND') {
    const refundId = extractRelatedIdentifier(transaction, 'REFUND_ID');
    const match =
      (refundId ? cmByRef.get(normalizeRef(refundId)) : null) ||
      (orderId ? cmByRef.get(normalizeRef(orderId)) : null);

    if (match && (match.creditMemoRequest || match.salesOrder)) {
      const docNo = String(match.creditMemoRequest || match.salesOrder);
      return {
        isCreated: true,
        salesOrder: docNo,
        customerReference: match.customerReference
          ? String(match.customerReference)
          : (refundId || orderId),
        assignment: match.assignment
          ? String(match.assignment)
          : match.assignmentReference
            ? String(match.assignmentReference)
            : ''
      };
    }
  }

  return {
    isCreated: false,
    salesOrder: null,
    customerReference: null,
    assignment: null
  };
}

export const matchReleasedTransactionWithS4 = matchTransactionWithS4;

/**
 * Assign ReconcileStatus and S/4 fields to all transactions:
 * - If available in S/4: ReconcileStatus = "Revenue Posted", Salesorder number, customerReference, Assignment
 * - If not available: ReconcileStatus = "Open", Salesorder = null, customerReference = null, Assignment = null
 *
 * @param {Array<object>} transactions
 * @param {Array<object>|Map<string, object>} [salesOrders]
 * @param {Array<object>|Map<string, object>} [creditMemos]
 * @returns {Array<object>}
 */
export function applyS4ReconciliationStatus(
  transactions,
  salesOrders = [],
  creditMemos = []
) {
  const { soByRef, cmByRef } =
    salesOrders instanceof Map && creditMemos instanceof Map
      ? { soByRef: salesOrders, cmByRef: creditMemos }
      : indexS4DocumentsByReference(salesOrders, creditMemos);

  return (transactions || []).map((tx) => {
    if (tx?.reconcileStatus === 'Revenue Posted') {
      return tx;
    }
    const match = matchTransactionWithS4(tx, soByRef, cmByRef);
    if (match.isCreated) {
      return {
        ...tx,
        reconcileStatus: 'Revenue Posted',
        salesOrder: match.salesOrder,
        customerReference: match.customerReference,
        assignment: match.assignment
      };
    }
    return {
      ...tx,
      reconcileStatus: 'Open',
      salesOrder: null,
      customerReference: null,
      assignment: null
    };
  });
}


/**
 * Extract DEFERRED_TRANSACTION_ID from relatedIdentifiers or direct property.
 * @param {object} transaction
 * @returns {string|null}
 */
export function extractDeferredTransactionId(transaction) {
  return (
    extractRelatedIdentifier(transaction, 'DEFERRED_TRANSACTION_ID') ||
    extractRelatedIdentifier(transaction, 'DEFERRED_TRANSACTIONID') ||
    (transaction?.deferredTransactionId ? String(transaction.deferredTransactionId).trim() : null) ||
    (transaction?.DEFERRED_TRANSACTION_ID ? String(transaction.DEFERRED_TRANSACTION_ID).trim() : null) ||
    null
  );
}

/**
 * Check if transaction is in RELEASED status (not held / deferred).
 * @param {object} transaction
 * @returns {boolean}
 */
export function isReleasedTransaction(transaction) {
  const status = String(transaction?.transactionStatus || '')
    .toUpperCase()
    .replace(/[-\s]+/g, '_');
  return status === 'RELEASED' || (!isDeferredTransaction(transaction) && status !== '');
}

/**
 * Check released transactions against S/4HANA ZAMAZON_DEFERRED_TRANSACTIONS RFC (Mode G)
 * by DEFERRED_TRANSACTION_ID.
 *
 * If matched in S/4:
 * - reconcileStatus = 'Revenue Posted'
 * - deferredTransactionDate = formatted in PST (America/Los_Angeles)
 * - salesOrder = null, customerReference = null, assignment = null
 *
 * If not matched or no DEFERRED_TRANSACTION_ID:
 * - left unchanged to continue the standard pipeline (SAP Sales Order / Credit Memo check & address call).
 *
 * @param {Array<object>} transactions
 * @param {object} s4DeferredTransactionsApi
 * @param {string} [timeZone]
 * @returns {Promise<Array<object>>}
 */
export async function matchReleasedWithDeferredTransactions(
  transactions = [],
  s4DeferredTransactionsApi,
  timeZone = 'America/Los_Angeles'
) {
  if (!Array.isArray(transactions) || transactions.length === 0) {
    return transactions || [];
  }
  if (
    !s4DeferredTransactionsApi ||
    typeof s4DeferredTransactionsApi.getDeferredTransactions !== 'function'
  ) {
    return transactions;
  }

  // 1. Identify released transactions that have a DEFERRED_TRANSACTION_ID
  const deferredIds = new Set();
  for (const tx of transactions) {
    if (tx?.reconcileStatus === 'Revenue Posted') {
      continue;
    }
    if (!isReleasedTransaction(tx)) {
      continue;
    }
    const defId =
      extractDeferredTransactionId(tx) ||
      (String(tx?.transactionStatus || '').toUpperCase().includes('DEFERRED_RELEASED')
        ? String(tx?.transactionId || '').trim()
        : null);
    if (defId) {
      deferredIds.add(defId);
    }
  }

  if (deferredIds.size === 0) {
    return transactions;
  }

  // 2. Query S/4 RFC ZAMAZON_DEFERRED_TRANSACTIONS with MODE=G
  const rfcResult = await s4DeferredTransactionsApi.getDeferredTransactions([...deferredIds]);
  const foundMap = new Map();
  for (const record of rfcResult?.data || []) {
    const id = String(record?.transactionId || record?.TRANSACTIONID || '').trim();
    if (id) {
      foundMap.set(id, record);
    }
  }

  if (foundMap.size === 0) {
    return transactions;
  }

  // 3. Update matched transactions with ReconcileStatus = "Revenue Posted" and PST date
  const targetZone = timeZone || 'America/Los_Angeles';

  return transactions.map((tx) => {
    if (tx?.reconcileStatus === 'Revenue Posted') {
      return tx;
    }
    if (!isReleasedTransaction(tx)) {
      return tx;
    }
    const defId =
      extractDeferredTransactionId(tx) ||
      (String(tx?.transactionStatus || '').toUpperCase().includes('DEFERRED_RELEASED')
        ? String(tx?.transactionId || '').trim()
        : null);
    if (!defId || !foundMap.has(defId)) {
      return tx;
    }
    const rec = foundMap.get(defId);
    const deferredPst = rec?.postedDate
      ? formatTimestamp(rec.postedDate, targetZone) || String(rec.postedDate)
      : null;

    return {
      ...tx,
      reconcileStatus: 'Revenue Posted',
      deferredTransactionDate: deferredPst,
      deferredTransactionId: defId,
      salesOrder: tx?.salesOrder ?? null,
      customerReference: tx?.customerReference ?? null,
      assignment: tx?.assignment ?? null
    };
  });
}
