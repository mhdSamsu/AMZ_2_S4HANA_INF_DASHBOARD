'use strict';

/**
 * Extract Amazon order IDs and merge shipping addresses onto Finances transactions.
 *
 * responseDetail (request param, default slim):
 * - slim — keep Finances header fields + contexts; project items in Finances
 *   shape (description, relatedIdentifiers, totalAmount, breakdowns, contexts).
 *   SKU/ASIN/qty stay under item contexts (ProductContext), not item root.
 *   Transaction-level breakdowns are omitted. Always adds shippingAddress.
 * - full — spread the entire Finances transaction object + shippingAddress
 *
 * Also: ORDER_ID extraction, SHIPMENT/REFUND helpers (S/4 missing-tx match),
 * DEFERRED/RELEASED partition, and group summaries for the OData response.
 */

import { formatTimestamp } from './timezone.js';

const ORDER_ID_NAME = 'ORDER_ID';
const ALLOWED_TRANSACTION_TYPES = new Set(['SHIPMENT', 'REFUND']);

export const RESPONSE_DETAILS = Object.freeze({
  SLIM: 'slim',
  FULL: 'full'
});

const RESPONSE_DETAIL_VALUES = new Set(Object.values(RESPONSE_DETAILS));

/**
 * Read a Finances relatedIdentifier by name (case-insensitive).
 * @returns {string|null}
 */
export function extractRelatedIdentifier(transaction, name) {
  const wanted = String(name || '').toUpperCase();
  if (!wanted) {
    return null;
  }
  const identifiers = transaction?.relatedIdentifiers;
  if (!Array.isArray(identifiers)) {
    return null;
  }

  for (const item of identifiers) {
    const itemName = String(
      item?.relatedIdentifierName || item?.RelatedIdentifierName || ''
    ).toUpperCase();
    if (itemName !== wanted) {
      continue;
    }
    const value =
      item?.relatedIdentifierValue ?? item?.RelatedIdentifierValue ?? null;
    return value === undefined || value === null || value === ''
      ? null
      : String(value);
  }
  return null;
}

export function extractAmazonOrderId(transaction) {
  return extractRelatedIdentifier(transaction, ORDER_ID_NAME);
}

/**
 * SKUs from item / header ProductContext entries (and SKU related identifiers).
 * @returns {string[]}
 */
export function extractTransactionSkus(transaction) {
  const skus = [];

  const pushSku = (value) => {
    if (value === undefined || value === null || value === '') {
      return;
    }
    skus.push(String(value).trim());
  };

  const collectFromContexts = (contexts) => {
    if (!Array.isArray(contexts)) {
      return;
    }
    for (const ctx of contexts) {
      pushSku(ctx?.sku ?? ctx?.SKU);
    }
  };

  collectFromContexts(transaction?.contexts);

  for (const item of transaction?.items || []) {
    collectFromContexts(item?.contexts);
    for (const rel of item?.relatedIdentifiers || []) {
      const name = String(
        rel?.itemRelatedIdentifierName || rel?.ItemRelatedIdentifierName || ''
      ).toUpperCase();
      if (name === 'SKU' || name === 'SELLER_SKU') {
        pushSku(
          rel?.itemRelatedIdentifierValue ?? rel?.ItemRelatedIdentifierValue
        );
      }
    }
  }

  return skus;
}

/**
 * Keep only Shipment and Refund Finances transaction types.
 */
export function isShipmentOrRefund(transaction) {
  const type = String(transaction?.transactionType || '').toUpperCase();
  return ALLOWED_TRANSACTION_TYPES.has(type);
}

/**
 * In-memory keep predicate for optional transactionType / accountType filters.
 * Returns null when both filters are All (no extra filtering).
 * @param {{ transactionTypes?: string[]|null, accountType?: string|null }} [filters]
 * @returns {((tx: object) => boolean)|null}
 */
export function createTransactionKeepFilter(filters = {}) {
  const typeSet =
    Array.isArray(filters.transactionTypes) && filters.transactionTypes.length > 0
      ? new Set(filters.transactionTypes.map((type) => String(type).toUpperCase()))
      : null;
  const account = filters.accountType
    ? String(filters.accountType).trim().toUpperCase()
    : '';
  const accountFilter = account && account !== 'ALL' && account !== '*' ? account : null;

  if (!typeSet && !accountFilter) {
    return null;
  }

  return function keepTransaction(tx) {
    if (typeSet) {
      const type = String(tx?.transactionType || '').toUpperCase();
      if (!typeSet.has(type)) {
        return false;
      }
    }
    if (accountFilter) {
      const actual =
        tx?.sellingPartnerMetadata?.accountType ??
        tx?.sellingPartnerMetadata?.AccountType ??
        '';
      if (String(actual).toUpperCase() !== accountFilter) {
        return false;
      }
    }
    return true;
  };
}

/**
 * Currently deferred (funds not yet released).
 */
export function isDeferredTransaction(transaction) {
  const status = String(transaction?.transactionStatus || '').toUpperCase().replace(/[-\s]+/g, '_');
  return status === 'DEFERRED' || status === 'DEFERRED_RELEASED' || status === 'DEFERRED_RELEASE';
}

/** Amazon DEFERRED_RELEASED rows. */
export function isDeferredReleasedTransaction(transaction) {
  const status = String(transaction?.transactionStatus || '').toUpperCase().replace(/[-\s]+/g, '_');
  return status === 'DEFERRED_RELEASED' || status === 'DEFERRED_RELEASE';
}

/**
 * Split enriched transactions into deferred vs released lists.
 * Both DEFERRED and DEFERRED_RELEASED rows are added to the deferred list.
 * @returns {{ deferred: object[], released: object[] }}
 */
export function partitionByTransactionStatus(transactions) {
  const deferred = [];
  const released = [];

  for (const tx of transactions || []) {
    if (isDeferredTransaction(tx) || isDeferredReleasedTransaction(tx)) {
      deferred.push(tx);
    } else {
      released.push(tx);
    }
  }

  return { deferred, released };
}

/**
 * Summary field for a Finances transactionType (Shipment → ShipmentCount).
 * SHIPMENT / REFUND are canonicalized so mixed case still hits the existing fields.
 * @param {unknown} transactionType
 * @returns {string}
 */
export function transactionTypeCountKey(transactionType) {
  const raw = String(transactionType ?? '').trim();
  if (!raw) {
    return 'UnknownCount';
  }
  const upper = raw.toUpperCase();
  if (upper === 'SHIPMENT') {
    return 'ShipmentCount';
  }
  if (upper === 'REFUND') {
    return 'RefundCount';
  }

  const pascal = raw
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  return `${pascal || 'Unknown'}Count`;
}

/**
 * Build deferred/released group payload with type and address stats.
 * Always includes ShipmentCount and RefundCount (0 when none). Other Finances
 * types get a `{Type}Count` field when at least one row is present.
 * @param {object[]} transactions
 * @param {{ postedAfter?: string, postedBefore?: string, transactionStatus?: string }} [period]
 */
export function summarizeTransactionGroup(transactions, period = {}) {
  const list = transactions || [];
  const typeCounts = {
    ShipmentCount: 0,
    RefundCount: 0
  };
  let unavailableAddresses = 0;
  let errorCount = 0;

  for (const tx of list) {
    const key = transactionTypeCountKey(tx?.transactionType);
    typeCounts[key] = (typeCounts[key] || 0) + 1;

    const addressStatus = tx?.shippingAddress?.shippingAddressStatus;
    if (addressStatus === 'UNAVAILABLE') {
      unavailableAddresses += 1;
    } else if (addressStatus === 'ERROR') {
      errorCount += 1;
    }
  }

  const extraTypeCounts = Object.fromEntries(
    Object.entries(typeCounts)
      .filter(([key]) => key !== 'ShipmentCount' && key !== 'RefundCount')
      .sort(([a], [b]) => a.localeCompare(b))
  );

  return {
    transactions: list,
    summary: {
      PostedAfter: period.postedAfter ?? null,
      PostedBefore: period.postedBefore ?? null,
      transactionStatus: period.transactionStatus ?? null,
      ShipmentCount: typeCounts.ShipmentCount,
      RefundCount: typeCounts.RefundCount,
      ...extraTypeCounts,
      unavailableAddresses,
      Error: errorCount,
      total: list.length
    }
  };
}

/**
 * @param {object[]} transactions — Finances transactions
 * @param {Map<string, { status: string, address?: object, message?: string }>} addressByOrderId
 * @param {string} [timeZone]
 * @param {{ responseDetail?: string }} [options]
 */
export function enrichTransactions(
  transactions,
  addressByOrderId,
  timeZone,
  options = {}
) {
  const detail = normalizeResponseDetail(options.responseDetail);
  return transactions.map((tx) => {
    const isRevenuePosted =
      tx.reconcileStatus === 'Revenue Posted' || tx.ReconcileStatus === 'Revenue Posted';
    const orderId = extractAmazonOrderId(tx);
    const enrichment = (!isRevenuePosted && orderId) ? addressByOrderId.get(orderId) : null;
    const rawLastUpdate =
      enrichment?.lastUpdatedTime ||
      enrichment?.lastUpdateDate ||
      enrichment?.address?.lastUpdatedTime ||
      enrichment?.address?.lastUpdateDate ||
      null;
    const shippingAddress = {
      orderId,
      shippingAddressStatus: isRevenuePosted
        ? 'NOT_APPLICABLE'
        : orderId
          ? enrichment?.status || 'UNAVAILABLE'
          : 'NOT_APPLICABLE',
      shippingAddressMessage: isRevenuePosted
        ? (tx.deferredTransactionDate
            ? 'Address lookup skipped: deferred transaction posted in S/4HANA.'
            : 'Address lookup skipped: transaction already posted in S/4HANA.')
        : orderId
          ? enrichment?.message || null
          : 'Transaction has no ORDER_ID related identifier.',
      city: enrichment?.address?.city ?? null,
      stateOrRegion: enrichment?.address?.stateOrRegion ?? null,
      countryCode: enrichment?.address?.countryCode ?? null,
      lastUpdateDate: rawLastUpdate,
      lastUpdateDatePst: rawLastUpdate ? formatPostedDate(rawLastUpdate, timeZone) : null
    };
    const postedDate = formatPostedDate(tx.postedDate, timeZone);

    const reconcileFields = {
      reconcileStatus: tx.reconcileStatus ?? tx.ReconcileStatus ?? 'Open',
      salesOrder: tx.salesOrder ?? tx.Salesorder ?? null,
      customerReference: tx.customerReference ?? tx.CustomerReference ?? null,
      assignment: tx.assignment ?? tx.Assignment ?? null,
      deferredTransactionDate: tx.deferredTransactionDate ?? null
    };

    if (detail === RESPONSE_DETAILS.FULL) {
      return {
        ...tx,
        ...reconcileFields,
        postedDate,
        shippingAddress
      };
    }

    return {
      sellingPartnerMetadata: tx.sellingPartnerMetadata ?? null,
      relatedIdentifiers: Array.isArray(tx.relatedIdentifiers)
        ? tx.relatedIdentifiers
        : [],
      transactionType: tx.transactionType ?? null,
      transactionId: tx.transactionId ?? null,
      transactionStatus: tx.transactionStatus ?? null,
      description: tx.description ?? null,
      postedDate,
      totalAmount: tx.totalAmount ?? null,
      marketplaceDetails: tx.marketplaceDetails ?? null,
      contexts: Array.isArray(tx.contexts) ? tx.contexts : [],
      items: projectSlimItems(tx),
      shippingAddress,
      ...reconcileFields
    };
  });
}

/**
 * Slim line items in Finances shape: description, amount, relatedIdentifiers,
 * breakdowns, and contexts (unchanged). No extra root sku/asin/qty fields.
 * Prefers Finances `items[]`; falls back to header ProductContext entries.
 * @param {object} transaction
 * @returns {object[]}
 */
export function projectSlimItems(transaction) {
  const items = Array.isArray(transaction?.items) ? transaction.items : [];
  if (items.length > 0) {
    return items.map(projectSlimItem);
  }

  const slim = [];
  for (const ctx of transaction?.contexts || []) {
    const product = readProductFields(ctx);
    if (!product) {
      continue;
    }
    slim.push({
      description: null,
      totalAmount: null,
      relatedIdentifiers: [],
      breakdowns: [],
      contexts: [ctx]
    });
  }
  return slim;
}

function projectSlimItem(item) {
  return {
    description: item?.description ?? null,
    totalAmount: item?.totalAmount ?? null,
    relatedIdentifiers: Array.isArray(item?.relatedIdentifiers)
      ? item.relatedIdentifiers
      : [],
    breakdowns: projectSlimBreakdowns(item?.breakdowns),
    // Keep Finances item contexts exactly as returned by Amazon.
    contexts: Array.isArray(item?.contexts) ? item.contexts : []
  };
}

/**
 * Keep Finances breakdown tree (type + amount + nested breakdowns) without
 * dropping nested levels Amazon returns on the item.
 * @param {unknown} breakdowns
 * @returns {object[]}
 */
function projectSlimBreakdowns(breakdowns) {
  if (!Array.isArray(breakdowns)) {
    return [];
  }
  return breakdowns.map((row) => {
    if (!row || typeof row !== 'object') {
      return {
        breakdownType: null,
        breakdownAmount: null,
        breakdowns: []
      };
    }
    return {
      breakdownType: row.breakdownType ?? row.BreakdownType ?? null,
      breakdownAmount: row.breakdownAmount ?? row.BreakdownAmount ?? null,
      breakdowns: projectSlimBreakdowns(row.breakdowns ?? row.Breakdowns)
    };
  });
}

function readProductFields(ctx) {
  if (!ctx || typeof ctx !== 'object') {
    return null;
  }
  const type = String(ctx.contextType || ctx.ContextType || '').toUpperCase();
  const sku = ctx.sku ?? ctx.SKU ?? null;
  const asin = ctx.asin ?? ctx.ASIN ?? null;
  const quantityRaw =
    ctx.quantityShipped ?? ctx.QuantityShipped ?? ctx.quantity ?? ctx.Quantity;
  const quantityShipped =
    quantityRaw === undefined || quantityRaw === null || quantityRaw === ''
      ? null
      : Number(quantityRaw);

  const looksLikeProduct =
    type.includes('PRODUCT') ||
    sku !== null ||
    asin !== null ||
    quantityRaw !== undefined;

  if (!looksLikeProduct) {
    return null;
  }

  return {
    sku: sku === undefined || sku === null || sku === '' ? null : String(sku),
    asin: asin === undefined || asin === null || asin === '' ? null : String(asin),
    quantityShipped: Number.isFinite(quantityShipped) ? quantityShipped : null
  };
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeResponseDetail(value) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return RESPONSE_DETAILS.SLIM;
  }
  const normalized = String(value).trim().toLowerCase();
  return RESPONSE_DETAIL_VALUES.has(normalized)
    ? normalized
    : RESPONSE_DETAILS.SLIM;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidResponseDetail(value) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return true;
  }
  return RESPONSE_DETAIL_VALUES.has(String(value).trim().toLowerCase());
}

function formatPostedDate(value, timeZone) {
  if (value === undefined || value === null || value === '') {
    return value ?? null;
  }
  return formatTimestamp(value, timeZone) ?? value;
}
