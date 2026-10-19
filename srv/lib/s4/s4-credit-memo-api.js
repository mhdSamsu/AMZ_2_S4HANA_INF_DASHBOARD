'use strict';

/**
 * Read S/4HANA Credit Memo Requests via OData V2 $batch.
 *
 * Lookup filter: PurchaseOrderByCustomer eq '{REFUND_ID}'
 */
import { getS4Config } from './s4-config.js';
import {
  odataStringLiteral,
  s4BatchGet,
  unwrapODataResults
} from './s4-http.js';
import { toDocumentDate } from './s4-odata-dates.js';

const CM_CACHE = new Map();
const MAX_CM_CACHE_SIZE = 50000;

export function resetCreditMemoCache() {
  CM_CACHE.clear();
}

export class S4CreditMemoApi {
  #config;
  #httpBatch;

  /**
   * @param {object} [config] — from getS4Config()
   * @param {{ httpBatch?: Function }} [deps] — injectable $batch runner for tests
   */
  constructor(config, deps = {}) {
    this.#config = config;
    this.#httpBatch = deps.httpBatch || s4BatchGet;
  }

  /**
   * @param {string[]} refundIds — Amazon REFUND_ID values
   * @returns {Promise<Array<{ customerReference: string }>>}
   */
  async findByCustomerReferences(refundIds) {
    const ids = uniqueNonEmpty(refundIds);
    if (ids.length === 0) {
      return [];
    }

    const cachedResults = [];
    const uncachedIds = [];
    for (const id of ids) {
      if (CM_CACHE.has(id)) {
        const cached = CM_CACHE.get(id);
        if (Array.isArray(cached)) {
          cachedResults.push(...cached);
        }
      } else {
        uncachedIds.push(id);
      }
    }

    if (uncachedIds.length === 0) {
      return cachedResults;
    }

    const config = this.#config || (await getS4Config());
    const poField = config.refundCustomerRefField || 'PurchaseOrderByCustomer';
    const batchSize = Math.max(1, Number(config.filterBatchSize) || 50);

    const filterParts = buildRefundFilterParts(uncachedIds, poField);
    const queries = [];

    for (let i = 0; i < filterParts.length; i += batchSize) {
      const chunk = filterParts.slice(i, i + batchSize);
      queries.push({
        $format: 'json',
        $select: `CreditMemoRequest,${poField},TotalNetAmount,TransactionCurrency,HeaderBillingBlockReason,OverallSDProcessStatus,CreditMemoRequestDate,CreationDate`,
        $filter: chunk.join(' or ')
      });
    }

    try {
      const bodies = await this.#httpBatch({
        destinationName: config.destinationName,
        path: config.creditMemoPath,
        timeoutMs: config.requestTimeoutMs,
        maxRequestsPerBatch: config.batchMaxRequests,
        queries
      });

      const mappedRows = bodies.flatMap((data) =>
        unwrapODataResults(data).map((row) => mapCreditMemo(row, poField))
      );

      const byRef = new Map();
      for (const id of uncachedIds) {
        byRef.set(id, []);
      }
      for (const row of mappedRows) {
        if (byRef.has(row.customerReference)) {
          byRef.get(row.customerReference).push(row);
        }
      }
      for (const [id, items] of byRef.entries()) {
        if (CM_CACHE.size >= MAX_CM_CACHE_SIZE) {
          const keysToEvict = Array.from(CM_CACHE.keys()).slice(0, Math.floor(MAX_CM_CACHE_SIZE * 0.2));
          for (const k of keysToEvict) {
            CM_CACHE.delete(k);
          }
        }
        CM_CACHE.set(id, items);
      }

      return [...cachedResults, ...mappedRows];
    } catch (error) {
      wrapS4Error(error, 'S/4HANA credit-memo');
    }
  }
}

/**
 * @param {string[]} refundIds
 * @param {string} poField
 * @returns {string[]}
 */
export function buildRefundFilterParts(refundIds, poField) {
  return uniqueNonEmpty(refundIds).map(
    (refundId) => `${poField} eq ${odataStringLiteral(refundId)}`
  );
}

/**
 * PurchaseOrderByCustomer eq '{REFUND_ID}' (joined with or for multiple ids).
 */
export function buildRefundLookupFilter(refundIds, poField) {
  return buildRefundFilterParts(refundIds, poField).join(' or ');
}

function mapCreditMemo(row, poField) {
  const customerReference = row?.[poField] ?? null;
  return {
    creditMemoRequest:
      row?.CreditMemoRequest != null ? String(row.CreditMemoRequest) : null,
    customerReference:
      customerReference === undefined || customerReference === null
        ? ''
        : String(customerReference),
    documentDate: toDocumentDate(row?.CreditMemoRequestDate ?? row?.CreationDate),
    totalAmount: toAmount(row?.TotalNetAmount),
    currency:
      row?.TransactionCurrency != null && row.TransactionCurrency !== ''
        ? String(row.TransactionCurrency)
        : 'USD',
    headerBillingBlockReason:
      row?.HeaderBillingBlockReason != null ? String(row.HeaderBillingBlockReason) : '',
    overallSDProcessStatus:
      row?.OverallSDProcessStatus != null ? String(row.OverallSDProcessStatus) : ''
  };
}

function toAmount(value) {
  if (value == null || value === '') {
    return 0;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function wrapS4Error(error, label) {
  if (
    error.code === 'S4_DESTINATION_MISSING' ||
    error.code === 'S4_API_ERROR' ||
    error.code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    error.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    error.code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
  ) {
    throw error;
  }
  const err = new Error(
    `${label} request failed: ${error.message || 'unknown error'}`
  );
  err.code = 'S4_API_ERROR';
  err.statusCode = error.statusCode || error.status || 502;
  err.cause = error;
  throw err;
}

function uniqueNonEmpty(values) {
  const set = new Set();
  for (const value of values || []) {
    const trimmed = String(value ?? '').trim();
    if (trimmed) set.add(trimmed);
  }
  return [...set];
}
