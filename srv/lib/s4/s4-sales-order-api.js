'use strict';

/**
 * Read S/4HANA sales orders via OData V2 $batch.
 */
import { getS4Config } from './s4-config.js';
import {
  odataInFilter,
  s4BatchGet,
  unwrapODataResults
} from './s4-http.js';
import { toDocumentDate } from './s4-odata-dates.js';

const SO_CACHE = new Map();
const MAX_SO_CACHE_SIZE = 50000;

export function resetSalesOrderCache() {
  SO_CACHE.clear();
}

export class S4SalesOrderApi {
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
   * Real health check verifying destination connectivity with a lightweight OData query.
   * @returns {Promise<unknown[]>}
   */
  async checkConnection() {
    const config = this.#config || (await getS4Config());
    const field = config.shipmentCustomerRefField || 'PurchaseOrderByCustomer';
    return this.#httpBatch({
      destinationName: config.destinationName,
      path: config.salesOrderPath,
      timeoutMs: Math.min(config.requestTimeoutMs || 30000, 15000),
      maxRequestsPerBatch: 1,
      queries: [
        {
          $format: 'json',
          $top: '1',
          $select: `SalesOrder,${field}`
        }
      ]
    });
  }

  /**
   * @param {string[]} customerReferences
   * @returns {Promise<Array<{ salesOrder: string|null, customerReference: string }>>}
   */
  async findByCustomerReferences(customerReferences) {
    const refs = uniqueNonEmpty(customerReferences);
    if (refs.length === 0) {
      return [];
    }

    const cachedResults = [];
    const uncachedRefs = [];
    for (const ref of refs) {
      if (SO_CACHE.has(ref)) {
        const cached = SO_CACHE.get(ref);
        if (Array.isArray(cached)) {
          cachedResults.push(...cached);
        }
      } else {
        uncachedRefs.push(ref);
      }
    }

    if (uncachedRefs.length === 0) {
      return cachedResults;
    }

    const config = this.#config || (await getS4Config());
    const field = config.shipmentCustomerRefField || 'PurchaseOrderByCustomer';
    const batchSize = Math.max(1, Number(config.filterBatchSize) || 50);
    const queries = [];

    for (let i = 0; i < uncachedRefs.length; i += batchSize) {
      const chunk = uncachedRefs.slice(i, i + batchSize);
      queries.push({
        $format: 'json',
        $select: `SalesOrder,${field},TotalNetAmount,TransactionCurrency,DeliveryBlockReason,OverallSDProcessStatus,SalesOrderDate,CreationDate`,
        $filter: odataInFilter(field, chunk)
      });
    }

    try {
      const bodies = await this.#httpBatch({
        destinationName: config.destinationName,
        path: config.salesOrderPath,
        timeoutMs: config.requestTimeoutMs,
        maxRequestsPerBatch: config.batchMaxRequests,
        queries
      });

      const mappedRows = bodies.flatMap((data) =>
        unwrapODataResults(data).map((row) => ({
          salesOrder: row?.SalesOrder != null ? String(row.SalesOrder) : null,
          customerReference:
            row?.[field] === undefined || row?.[field] === null
              ? ''
              : String(row[field]),
          documentDate: toDocumentDate(row?.SalesOrderDate ?? row?.CreationDate),
          totalAmount: toAmount(row?.TotalNetAmount),
          currency:
            row?.TransactionCurrency != null && row.TransactionCurrency !== ''
              ? String(row.TransactionCurrency)
              : 'USD',
          deliveryBlockReason:
            row?.DeliveryBlockReason != null ? String(row.DeliveryBlockReason) : '',
          overallSDProcessStatus:
            row?.OverallSDProcessStatus != null ? String(row.OverallSDProcessStatus) : ''
        }))
      );

      const byRef = new Map();
      for (const ref of uncachedRefs) {
        byRef.set(ref, []);
      }
      for (const row of mappedRows) {
        if (byRef.has(row.customerReference)) {
          byRef.get(row.customerReference).push(row);
        }
      }
      for (const [ref, items] of byRef.entries()) {
        if (SO_CACHE.size >= MAX_SO_CACHE_SIZE) {
          const keysToEvict = Array.from(SO_CACHE.keys()).slice(0, Math.floor(MAX_SO_CACHE_SIZE * 0.2));
          for (const k of keysToEvict) {
            SO_CACHE.delete(k);
          }
        }
        SO_CACHE.set(ref, items);
      }

      return [...cachedResults, ...mappedRows];
    } catch (error) {
      wrapS4Error(error, 'S/4HANA sales-order');
    }
  }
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
    if (trimmed) {
      set.add(trimmed);
    }
  }
  return [...set];
}

function toAmount(value) {
  if (value == null || value === '') {
    return 0;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}
