'use strict';

/**
 * Composition root for Amazon Finances enrichment (and optional S/4 catch-up).
 *
 * Request pipeline (ops log step names in parentheses):
 *   1. Validate params (addressSource, responseDetail, timezone, …)
 *   2. Finances listTransactions — keep all types unless transactionType /
 *      accountType filters are set ("Pull Transactions")
 *   3. Optional: S/4 Sales Order + Credit Memo match ("Match S/4")
 *      → Released shipments with a sales order and released refunds with a
 *        credit memo also call ZAMAZON_DOCUMENT_POSTING
 *      → keep only Shipment/Refund rows not yet posted (listDelta… operations)
 *   4. Resolve shipping addresses for txs with ORDER_ID ("Resolve Address")
 *      → AddressResolver: getOrder, then one report for misses (default)
 *   5. Merge addresses + project slim|full payload ("Combine Address")
 *   6. Partition DEFERRED vs RELEASED and return ListTransactionsResult
 *
 * Clients are process-wide singletons (see getServices) so LWA tokens and
 * report rate limiters are shared across concurrent CAP requests.
 */
import cds from '@sap/cds';
import { getConfig, resetConfigCache } from '../config/config.js';
import { getS4Config, resetS4ConfigCache } from '../s4/s4-config.js';
import { LwaTokenManager } from '../amazon/lwa-token-manager.js';
import { SpApiClient } from '../amazon/sp-api-client.js';
import { FinancesApi } from '../amazon/finances-api.js';
import { OrdersApi } from '../amazon/orders-api.js';
import { OrdersReportApi } from '../amazon/orders-report-api.js';
import { AddressResolver } from '../address/address-resolver.js';
import { S4SalesOrderApi } from '../s4/s4-sales-order-api.js';
import { S4CreditMemoApi } from '../s4/s4-credit-memo-api.js';
import { S4PaymentPostingApi } from '../s4/s4-payment-posting-api.js';
import {
  validateListTransactionsParams,
  validateListFinancialEventGroupsParams,
  validateStandardListTransactionsParams
} from './validate-params.js';
import {
  createTransactionKeepFilter,
  enrichTransactions,
  extractAmazonOrderId,
  partitionByTransactionStatus,
  summarizeTransactionGroup
} from './enrich-transactions.js';
import {
  collectShipmentCustomerReferences,
  collectRefundLookupKeys,
  collectReleasedPaymentLookups,
  filterMissingTransactions
} from '../s4/s4-sales-order-match.js';
import { calendarDayRange, formatTimestamp, resolveTimezone } from './timezone.js';
import {
  buildAmazonS4ExceptionRows,
  aggregateAmountMismatchKpis,
  aggregateExceptionKpis,
  filterOutAlreadyReleasedDeferred
} from '../s4/s4-exception-rows.js';

const DEFAULT_MARKETPLACE_ID = 'ATVPDKIKX0DER';
const DEFAULT_DASHBOARD_TIMEZONE = 'America/Los_Angeles';

const LOG = cds.log('amazon-transactions');

/** Process-wide service graph (destination config + SP-API / S4 clients). */
export const SERVICES_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes TTL

let shared;
let sharedAtMs = 0;

function createServices() {
  return Promise.all([getConfig(), getS4Config()]).then(([config, s4Config]) => {
    const tokenManager = new LwaTokenManager(config.lwa);
    const client = new SpApiClient({
      endpoint: config.spApi.endpoint,
      userAgent: config.spApi.userAgent,
      tokenManager,
      maxRetries: config.spApi.maxRetries,
      timeoutMs: config.spApi.requestTimeoutMs
    });

    const ordersApi = new OrdersApi(client, {
      ordersPath: config.spApi.ordersPath,
      maxCallsBeforeWait: config.spApi.maxOrdersCallsBeforeWait,
      retryWaitMs: config.spApi.ordersRetryWaitMs
    });

    const reportConfig = config.spApi.report || {};
    const reportApi = new OrdersReportApi(client, reportConfig);

    return {
      config,
      s4Config,
      spApiClient: client,
      ordersApi,
      reportApi,
      timezone: config.timezone || null,
      financesApi: new FinancesApi(client, {
        maxPages: config.spApi.maxTransactionPages,
        financesTransactionsPath: config.spApi.financesTransactionsPath,
        financialEventGroupsPath: config.spApi.financialEventGroupsPath
      }),
      addressResolver: new AddressResolver({
        ordersApi,
        reportApi,
        reportLookbackMs: reportConfig.lookbackMs,
        reportLookaheadMs: reportConfig.lookaheadMs
      }),
      s4SalesOrderApi: new S4SalesOrderApi(s4Config),
      s4CreditMemoApi: new S4CreditMemoApi(s4Config),
      s4PaymentPostingApi: new S4PaymentPostingApi(s4Config)
    };
  });
}

export async function getServices() {
  const now = Date.now();
  if (!shared || now - sharedAtMs >= SERVICES_CACHE_TTL_MS) {
    shared = createServices().catch((error) => {
      shared = null;
      sharedAtMs = 0;
      throw error;
    });
    sharedAtMs = now;
  }
  return shared;
}

export function resetServicesCache() {
  shared = null;
  sharedAtMs = 0;
  resetConfigCache();
  resetS4ConfigCache();
}

/** Prefer request timezone; otherwise configured / env; otherwise UTC formatting. */
function resolveRequestTimezone(rawParams, configuredTimezone) {
  const fromRequest = rawParams?.timezone ?? rawParams?.timeZone;
  if (fromRequest !== undefined && fromRequest !== null && String(fromRequest).trim() !== '') {
    return resolveTimezone(fromRequest);
  }
  return resolveTimezone(configuredTimezone);
}

/**
 * @param {object} rawParams — OData function parameters
 * @param {{ onMetrics?: (metrics: object) => void }} [options]
 */
export async function listTransactionsWithShippingAddress(rawParams, options = {}) {
  return runEnrichment(rawParams, options, { missingOnly: false });
}

/**
 * Same request / response as listTransactionsWithShippingAddress, but only
 * returns Shipment / Refund rows that are not yet posted in S/4HANA.
 * Released shipments: keep unless a sales order AND payment document exist.
 * Released refunds: keep unless a credit memo AND payment document exist.
 *
 * @param {object} rawParams
 * @param {{ onMetrics?: (metrics: object) => void }} [options]
 */
export async function listDeltaTransactionsWithShippingAddress(
  rawParams,
  options = {}
) {
  return runEnrichment(rawParams, options, { deltaOnly: true });
}

/**
 * Amazon Shipment/Refund vs S/4 exceptions for one calendar day.
 * Skips address lookup and payment RFC (document presence + amount only).
 */
export async function listAmazonS4Exceptions(rawParams, options = {}) {
  const processStartMs = Date.now();
  const {
    financesApi,
    s4SalesOrderApi,
    s4CreditMemoApi,
    timezone: configuredTimezone
  } = await getServices();

  const timeZone = resolveRequestTimezone(
    {
      timezone:
        rawParams?.timezone || rawParams?.timeZone || configuredTimezone || DEFAULT_DASHBOARD_TIMEZONE
    },
    configuredTimezone || DEFAULT_DASHBOARD_TIMEZONE
  );

  const marketplaceId =
    String(rawParams?.marketplaceId || '').trim() || DEFAULT_MARKETPLACE_ID;

  let postedAfter = rawParams?.postedAfter;
  let postedBefore = rawParams?.postedBefore;
  let calendarDate = String(rawParams?.calendarDate || '').trim().slice(0, 10);

  if (!postedAfter) {
    if (!calendarDate) {
      const nowParts = new Intl.DateTimeFormat('en-CA', {
        timeZone: timeZone || 'UTC',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).formatToParts(new Date());
      const byType = Object.fromEntries(nowParts.map((p) => [p.type, p.value]));
      calendarDate = `${byType.year}-${byType.month}-${byType.day}`;
    }
    const range = calendarDayRange(calendarDate, timeZone);
    postedAfter = range.postedAfter.toISOString();
    postedBefore = range.postedBefore.toISOString();
    calendarDate = range.calendarDate;
  } else if (!calendarDate) {
    calendarDate = String(postedAfter).slice(0, 10);
  }

  const clamped = clampPostedRangeToAmazon(postedAfter, postedBefore);
  postedAfter = clamped.postedAfter;
  postedBefore = clamped.postedBefore;

  const params = validateListTransactionsParams(
    {
      postedAfter,
      postedBefore,
      marketplaceId,
      transactionTypes: rawParams?.transactionTypes || 'Shipment,Refund',
      timezone: timeZone
    },
    { timeZone }
  );

  const processStart = formatTimestamp(processStartMs, timeZone);
  let stepStartMs = Date.now();
  const keepTransaction = createTransactionKeepFilter({
    transactionTypes: params.transactionTypes,
    accountType: params.accountType
  });
  const { transactions, financesTransactionsSeen } = await financesApi.listAllTransactions(
    params,
    { keepTransaction }
  );
  logStepCompleted('Pull Transactions', stepStartMs, timeZone, {
    financesTransactions: financesTransactionsSeen,
    transactionCount: transactions.length
  });

  stepStartMs = Date.now();
  const workingTransactions = filterOutAlreadyReleasedDeferred(transactions);
  const shipmentRefs = collectShipmentCustomerReferences(workingTransactions);
  const refundIds = collectRefundLookupKeys(workingTransactions);
  const [salesOrders, creditMemos] = await Promise.all([
    s4SalesOrderApi.findByCustomerReferences(shipmentRefs),
    s4CreditMemoApi.findByCustomerReferences(refundIds)
  ]);
  const items = buildAmazonS4ExceptionRows(workingTransactions, salesOrders, creditMemos, timeZone, calendarDate);
  const amountMismatchCount = items.filter((r) => r.category === 'AMOUNT_MISMATCH').length;
  const missingOrderCount = items.filter((r) => r.category === 'MISSING_ORDER').length;
  const missingRefundCount = items.filter((r) => r.category === 'MISSING_REFUND').length;
  const blockedOrderCount = items.filter((r) => r.category === 'BLOCKED_ORDER').length;
  const blockedRefundCount = items.filter((r) => r.category === 'BLOCKED_REFUND').length;
  const matchedCount = items.filter((r) => r.category === 'MATCHED').length;
  const totalCount = items.length;
  logStepCompleted('Match S/4 exceptions', stepStartMs, timeZone, {
    s4ShipmentRefs: shipmentRefs.length,
    s4RefundRefs: refundIds.length,
    s4SalesOrders: salesOrders.length,
    s4CreditMemos: creditMemos.length,
    transactionCount: items.length,
    matchedCount,
    amountMismatchCount,
    missingOrderCount,
    missingRefundCount,
    blockedOrderCount,
    blockedRefundCount
  });

  if (typeof options.onMetrics === 'function') {
    options.onMetrics({
      financesTransactions: financesTransactionsSeen,
      s4ShipmentRefs: shipmentRefs.length,
      s4RefundRefs: refundIds.length,
      s4SalesOrders: salesOrders.length,
      s4CreditMemos: creditMemos.length,
      transactionCount: items.length,
      matchedCount,
      exceptionCount: items.length - matchedCount
    });
  }

  const processEndMs = Date.now();
  const kpis = aggregateExceptionKpis(workingTransactions, items);
  return {
    calendarDate,
    marketplaceId,
    timezone: timeZone,
    postedAfter: formatTimestamp(params.postedAfter, timeZone),
    postedBefore: formatTimestamp(params.postedBefore, timeZone),
    amountMismatchCount,
    missingOrderCount,
    missingRefundCount,
    blockedOrderCount,
    blockedRefundCount,
    matchedCount,
    totalCount,
    items,
    transactions: workingTransactions,
    processStart,
    processEnd: formatTimestamp(processEndMs, timeZone),
    processTime: `${processEndMs - processStartMs}ms`,
    ...kpis
  };
}

export async function listAmazonS4ExceptionKpis(rawParams, options = {}) {
  const result = await listAmazonS4Exceptions(rawParams, options);
  return {
    calendarDate: result.calendarDate,
    marketplaceId: result.marketplaceId,
    timezone: result.timezone,
    postedAfter: result.postedAfter,
    postedBefore: result.postedBefore,
    processTime: result.processTime,
    releasedShipment: result.releasedShipment,
    deferredShipment: result.deferredShipment,
    deferredReleasedShipment: result.deferredReleasedShipment,
    salesOrderAmountMismatch: result.salesOrderAmountMismatch,
    missingSalesOrder: result.missingSalesOrder,
    releasedRefund: result.releasedRefund,
    deferredRefund: result.deferredRefund,
    deferredReleasedRefund: result.deferredReleasedRefund,
    creditMemoAmountMismatch: result.creditMemoAmountMismatch,
    missingCreditMemo: result.missingCreditMemo
  };
}

async function runEnrichment(rawParams, options, { deltaOnly } = {}) {
  const processStartMs = Date.now();
  const {
    financesApi,
    addressResolver,
    s4SalesOrderApi,
    s4CreditMemoApi,
    s4PaymentPostingApi,
    timezone: configuredTimezone
  } = await getServices();
  const timeZone = resolveRequestTimezone(rawParams || {}, configuredTimezone);
  const processStart = formatTimestamp(processStartMs, timeZone);

  const params = validateListTransactionsParams(rawParams, { timeZone });
  const summaryPeriod = {
    postedAfter: params.postedAfter ? formatTimestamp(params.postedAfter, timeZone) : null,
    postedBefore: params.postedBefore ? formatTimestamp(params.postedBefore, timeZone) : null
  };

  let stepStartMs = Date.now();
  const keepTransaction = createTransactionKeepFilter({
    transactionTypes: params.transactionTypes,
    accountType: params.accountType
  });
  const {
    transactions,
    financesTransactionsSeen
  } = await financesApi.listAllTransactions(params, { keepTransaction });
  logStepCompleted('Pull Transactions', stepStartMs, timeZone, {
    financesTransactions: financesTransactionsSeen,
    transactionCount: transactions.length,
    transactionType: params.transactionTypes || 'ALL',
    accountType: params.accountType || 'ALL',
    responseDetail: params.responseDetail
  });

  let working = transactions;
  let s4Metrics = null;

  if (deltaOnly) {
    stepStartMs = Date.now();
    const shipmentRefs = collectShipmentCustomerReferences(working);
    const refundIds = collectRefundLookupKeys(working);
    const [salesOrders, creditMemos] = await Promise.all([
      s4SalesOrderApi.findByCustomerReferences(shipmentRefs),
      s4CreditMemoApi.findByCustomerReferences(refundIds)
    ]);
    const paymentLookups = collectReleasedPaymentLookups(
      working,
      salesOrders,
      creditMemos,
      timeZone
    );
    const paymentPostedKeys = await s4PaymentPostingApi.findPostedKeys(paymentLookups);
    const beforeCount = working.length;
    working = filterMissingTransactions(
      working,
      salesOrders,
      creditMemos,
      paymentPostedKeys,
      timeZone
    );
    s4Metrics = {
      s4ShipmentRefs: shipmentRefs.length,
      s4RefundRefs: refundIds.length,
      s4SalesOrders: salesOrders.length,
      s4CreditMemos: creditMemos.length,
      s4PaymentLookups: paymentLookups.length,
      s4PaymentPosted: paymentPostedKeys.size,
      amzShipmentRefunds: beforeCount,
      deltaCount: working.length
    };
    logStepCompleted('Match S/4', stepStartMs, timeZone, s4Metrics);
  }

  // Address lookup is ORDER_ID-keyed; txs without ORDER_ID stay NOT_APPLICABLE.
  const orderIds = [
    ...new Set(working.map(extractAmazonOrderId).filter(Boolean))
  ];

  stepStartMs = Date.now();
  const { addresses: addressByOrderId, metrics } = await addressResolver.resolve(
    orderIds,
    {
      marketplaceId: params.marketplaceId,
      postedAfter: params.postedAfter,
      postedBefore: params.postedBefore,
      source: params.addressSource
    }
  );
  logStepCompleted('Resolve Address', stepStartMs, timeZone, {
    orderIdCount: orderIds.length,
    addressSource: metrics.source,
    ordersCalls: metrics.ordersCalls,
    ordersSuccesses: metrics.ordersSuccesses,
    ordersErrors: metrics.ordersErrors,
    orders429Count: metrics.orders429Count,
    ordersMs: metrics.ordersMs,
    reportUsed: metrics.reportUsed,
    reportFallback: metrics.reportFallback,
    reportHits: metrics.reportHits,
    reportMs: metrics.reportMs,
    reportError: metrics.reportError
  });

  if (typeof options.onMetrics === 'function') {
    options.onMetrics({
      ...metrics,
      financesTransactions: financesTransactionsSeen,
      responseDetail: params.responseDetail,
      ...(s4Metrics || {})
    });
  }

  stepStartMs = Date.now();
  const enriched = enrichTransactions(working, addressByOrderId, timeZone, {
    responseDetail: params.responseDetail
  });
  const { deferred, released } = partitionByTransactionStatus(enriched);
  logStepCompleted('Combine Address', stepStartMs, timeZone, {
    enrichedCount: enriched.length,
    deferredCount: deferred.length,
    releasedCount: released.length,
    responseDetail: params.responseDetail
  });

  const processEndMs = Date.now();

  return {
    deferred: summarizeTransactionGroup(deferred, {
      ...summaryPeriod,
      transactionStatus: 'DEFERRED'
    }),
    released: summarizeTransactionGroup(released, {
      ...summaryPeriod,
      transactionStatus: 'RELEASED'
    }),
    timezone: timeZone,
    processStart,
    processEnd: formatTimestamp(processEndMs, timeZone),
    processTime: `${processEndMs - processStartMs}ms`
  };
}

/**
 * Ops log after each pipeline stage finishes (counts + elapsed time).
 * @param {string} step
 * @param {number} startedAtMs
 * @param {string|null} timeZone
 * @param {object} [fields]
 */
function logStepCompleted(step, startedAtMs, timeZone, fields = {}) {
  const endedAtMs = Date.now();
  const elapsedMs = endedAtMs - startedAtMs;
  LOG.info(`${step} completed`, {
    ...fields,
    stepStart: formatTimestamp(startedAtMs, timeZone),
    stepEnd: formatTimestamp(endedAtMs, timeZone),
    elapsedMs,
    duration: `${elapsedMs}ms`
  });
}

/** Amazon listTransactions requires postedBefore more than two minutes in the past. */
function clampPostedRangeToAmazon(postedAfter, postedBefore) {
  const twoMinutesAgo = Date.now() - 2 * 60 * 1000;
  const after = new Date(postedAfter);
  let before = new Date(postedBefore);
  if (Number.isNaN(after.getTime()) || Number.isNaN(before.getTime())) {
    return { postedAfter, postedBefore };
  }
  if (before.getTime() > twoMinutesAgo) {
    before = new Date(twoMinutesAgo);
  }
  return {
    postedAfter: after.toISOString(),
    postedBefore: before.toISOString()
  };
}

/**
 * SP-API Finances v0 — listFinancialEventGroups.
 * @param {object} params
 * @param {object} [servicesOverride]
 * @returns {Promise<object>}
 */
export async function listFinancialEventGroups(params = {}, servicesOverride = null) {
  const services = servicesOverride || await getServices();
  const validated = validateListFinancialEventGroupsParams(params, {
    timeZone: services.timezone
  });
  return services.financesApi.listFinancialEventGroups(validated);
}

/**
 * Standard Amazon SP-API Finances v2024-06-19 — listTransactions.
 * Direct pass-through without address enrichment or S/4 matching.
 * @param {object} params
 * @param {object} [servicesOverride]
 * @returns {Promise<object>} — SP-API ListTransactionsResponse ({ payload: { transactions, nextToken } })
 */
export async function getStandardTransactions(params = {}, servicesOverride = null) {
  const services = servicesOverride || await getServices();
  const validated = validateStandardListTransactionsParams(params, {
    timeZone: services.timezone
  });
  const result = await services.financesApi.listTransactions(validated);
  return {
    payload: {
      transactions: result.payload?.transactions ?? result.transactions ?? [],
      nextToken: result.payload?.nextToken ?? result.nextToken ?? null
    },
    ...(result.errors ? { errors: result.errors } : {})
  };
}


