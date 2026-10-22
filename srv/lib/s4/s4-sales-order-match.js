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
  isShipmentOrRefund
} from '../enrich/enrich-transactions.js';
import {
  amazonOrderIdWithoutDashes,
  formatPaymentPostedDateKey,
  paymentLookupKey
} from './s4-payment-posting-api.js';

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
