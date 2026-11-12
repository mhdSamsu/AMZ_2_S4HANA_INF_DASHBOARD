'use strict';

/**
 * Service to sync Deferred and Deferred_Released transactions from Amazon Finances API
 * to SAP S/4HANA via RFC ZAMAZON_DEFERRED_TRANSACTIONS (MODE=P / Upsert).
 *
 * Capabilities:
 * - Query filters:
 *   - postedAfter, postedBefore (ISO 8601 timestamps)
 *   - calendarDate (convenience for YYYY-MM-DD day range in request timezone)
 *   - marketplaceId (defaults to ATVPDKIKX0DER)
 *   - relatedIdentifierName & relatedIdentifierValue (e.g. ORDER_ID, FINANCIAL_EVENT_GROUP_ID)
 *   - transactionTypes (e.g. Shipment, Refund, or All)
 *   - accountType (e.g. Standard Orders, Invoicing, or All)
 *   - transactionStatus (DEFERRED, DEFERRED_RELEASED, or omitted/ALL to fetch both)
 *   - dryRun (boolean to simulate extraction & mapping without calling SAP RFC)
 *   - mandt (SAP client to store in MANDT, defaults to configured client or '200')
 * - Automatically filters and deduplicates deferred and deferred_released transactions
 * - Maps Amazon transactions to the exact SAP RFC DATA record schema
 * - Upserts records via S4DeferredTransactionsApi
 * - Emits structured observability logs and detailed execution metrics
 */

import cds from '@sap/cds';
import { getServices } from './transaction-enricher.js';
import {
  extractAmazonOrderId,
  extractRelatedIdentifier,
  createTransactionKeepFilter
} from './enrich-transactions.js';
import {
  validateListTransactionsParams,
  normalizeTransactionStatus
} from './validate-params.js';
import {
  calendarDayRange,
  formatTimestamp,
  resolveTimezone
} from './timezone.js';
import { validationError } from '../shared/app-error.js';

const LOG = cds.log('amazon-sync-deferred');
const DEFAULT_MARKETPLACE_ID = 'ATVPDKIKX0DER';
const DEFAULT_TIMEZONE = 'America/Los_Angeles';

/**
 * Amazon listTransactions requires timestamps more than two minutes in the past.
 * @param {string} postedAfter
 * @param {string} postedBefore
 * @returns {{ postedAfter: string, postedBefore: string }}
 */
export function clampPostedRangeToAmazon(postedAfter, postedBefore) {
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
 * Check whether a transaction is deferred or deferred_released.
 * @param {object} tx - Amazon Finances transaction
 * @returns {boolean}
 */
export function isDeferredOrDeferredReleased(tx) {
  const status = String(tx?.transactionStatus || tx?.TRANSACTIONSTATUS || '')
    .toUpperCase()
    .replace(/[-\s]+/g, '_');
  if (status === 'DEFERRED' || status === 'DEFERRED_RELEASED' || status === 'DEFERRED_RELEASE') {
    return true;
  }
  // Check transaction contexts for DeferredContext or deferral indicators
  if (Array.isArray(tx?.contexts)) {
    for (const ctx of tx.contexts) {
      const type = String(ctx?.contextType || ctx?.ContextType || '').toUpperCase();
      if (type.includes('DEFERRED') || ctx?.deferralReason || ctx?.maturityDate) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Check if a transaction matches the specifically requested status filter.
 * If status is omitted, null, or 'ALL', matches any deferred or deferred_released transaction.
 * @param {object} tx
 * @param {string|null} requestedStatus
 * @returns {boolean}
 */
export function matchesDeferredStatusFilter(tx, requestedStatus) {
  if (!requestedStatus || String(requestedStatus).trim().toUpperCase() === 'ALL') {
    return isDeferredOrDeferredReleased(tx);
  }
  const target = String(requestedStatus).trim().toUpperCase().replace(/[-\s]+/g, '_');
  const txStatus = String(tx?.transactionStatus || tx?.TRANSACTIONSTATUS || '')
    .trim()
    .toUpperCase()
    .replace(/[-\s]+/g, '_');

  if (target === 'DEFERRED') {
    return txStatus === 'DEFERRED';
  }
  if (target === 'DEFERRED_RELEASED' || target === 'DEFERRED_RELEASE') {
    if (txStatus === 'DEFERRED_RELEASED' || txStatus === 'DEFERRED_RELEASE') {
      return true;
    }
    if (Array.isArray(tx?.contexts)) {
      return tx.contexts.some((c) => c?.deferralReason || c?.maturityDate);
    }
    return false;
  }
  return txStatus === target;
}

/**
 * Map an Amazon Finances API transaction to an S/4 ZAMAZON_DEFERRED_TRANSACTIONS DATA record.
 * Generates both camelCase and UPPERCASE properties for seamless compatibility with CDS and SOAP builders.
 *
 * @param {object} tx - Amazon Finances transaction
 * @param {{ mandt?: string, defaultMarketplaceId?: string }} [options]
 * @returns {object}
 */
/**
 * Extract DEFERRED_TRANSACTION_ID from relatedIdentifiers or direct properties.
 * @param {object} tx
 * @returns {string|null}
 */
export function extractDeferredTransactionId(tx) {
  return (
    extractRelatedIdentifier(tx, 'DEFERRED_TRANSACTION_ID') ||
    extractRelatedIdentifier(tx, 'DEFERRED_TRANSACTIONID') ||
    (tx?.deferredTransactionId ? String(tx.deferredTransactionId).trim() : null) ||
    (tx?.DEFERRED_TRANSACTION_ID ? String(tx.DEFERRED_TRANSACTION_ID).trim() : null) ||
    null
  );
}

export function mapAmazonTransactionToDeferredRecord(tx, options = {}) {
  const defaultMandt = options.mandt || '200';
  const defaultMarketplace = options.defaultMarketplaceId || DEFAULT_MARKETPLACE_ID;

  const transactionId = String(tx?.transactionId || tx?.TRANSACTIONID || '').trim();
  const transactionType = String(tx?.transactionType || tx?.TRANSACTIONTYPE || '').trim();
  const marketplaceId = String(
    tx?.marketplaceDetails?.marketplaceId ||
    tx?.sellingPartnerMetadata?.marketplaceId ||
    tx?.marketplaceId ||
    tx?.MARKETPLACEID ||
    defaultMarketplace
  ).trim();
  const transactionStatus = String(
    tx?.transactionStatus || tx?.TRANSACTIONSTATUS || 'Deferred'
  ).trim();

  const finEventGrpId = String(
    extractRelatedIdentifier(tx, 'FINANCIAL_EVENT_GROUP_ID') ||
    tx?.financialEventGroupId ||
    tx?.finEventGrpId ||
    tx?.FINEVENTGRPID ||
    ''
  ).trim();

  const isRefund = String(transactionType).trim().toUpperCase() === 'REFUND';

  const shipmentId = String(
    (isRefund
      ? (extractRelatedIdentifier(tx, 'REFUND_ID') ||
         tx?.refundId ||
         tx?.REFUNDID ||
         tx?.refund_id ||
         extractRelatedIdentifier(tx, 'SHIPMENT_ID') ||
         tx?.shipmentId ||
         tx?.SHIPMENTID)
      : (extractRelatedIdentifier(tx, 'SHIPMENT_ID') ||
         tx?.shipmentId ||
         tx?.SHIPMENTID ||
         extractRelatedIdentifier(tx, 'REFUND_ID') ||
         tx?.refundId ||
         tx?.REFUNDID)) || ''
  ).trim();

  const settlementId = String(
    extractRelatedIdentifier(tx, 'SETTLEMENT_ID') ||
    tx?.settlementId ||
    tx?.SETTLEMENTID ||
    ''
  ).trim();

  const obfuscatedShipmentId = String(
    extractRelatedIdentifier(tx, 'OBFUSCATED_SHIPMENT_ID') ||
    tx?.obfuscatedShipmentId ||
    tx?.OBFUSCATEDSHIPMENTID ||
    ''
  ).trim();

  const orderId = String(
    extractAmazonOrderId(tx) ||
    tx?.orderId ||
    tx?.ORDERID ||
    ''
  ).trim();

  const postedDate = String(tx?.postedDate || tx?.POSTEDDATE || '').trim();

  let totalAmount = '';
  if (tx?.totalAmount?.currencyAmount !== undefined && tx?.totalAmount?.currencyAmount !== null) {
    totalAmount = String(tx.totalAmount.currencyAmount).trim();
  } else if (tx?.totalAmount !== undefined && tx?.totalAmount !== null && typeof tx.totalAmount !== 'object') {
    totalAmount = String(tx.totalAmount).trim();
  } else if (tx?.TOTALAMOUNT !== undefined && tx?.TOTALAMOUNT !== null) {
    totalAmount = String(tx.TOTALAMOUNT).trim();
  }

  const deferredTransactionId = String(
    extractDeferredTransactionId(tx) ||
    tx?.deferredTransactionId ||
    tx?.DEFERRED_TRANSACTION_ID ||
    ''
  ).trim();

  return {
    mandt: defaultMandt,
    transactionId,
    deferredTransactionId,
    transactionType,
    marketplaceId,
    transactionStatus,
    finEventGrpId,
    shipmentId,
    settlementId,
    obfuscatedShipmentId,
    orderId,
    postedDate,
    totalAmount
  };
}

/**
 * Filter and deduplicate transactions for deferred records.
 * @param {Array<object>} transactions
 * @param {string|null} [requestedStatus]
 * @returns {Array<object>}
 */
export function filterDeferredTransactions(transactions = [], requestedStatus = null) {
  const seenIds = new Set();
  const filtered = [];

  for (const tx of transactions) {
    if (!matchesDeferredStatusFilter(tx, requestedStatus)) {
      continue;
    }
    const txId = String(tx?.transactionId || tx?.TRANSACTIONID || '').trim();
    if (!txId) {
      LOG.warn('Encountered deferred transaction with missing transactionId; skipping', { tx });
      continue;
    }
    if (seenIds.has(txId)) {
      continue;
    }
    seenIds.add(txId);
    filtered.push(tx);
  }

  return filtered;
}

/**
 * Validate and normalize syncDeferredTransactions parameters.
 * @param {object} rawParams
 * @param {string|null} timeZone
 * @returns {object}
 */
export function validateSyncDeferredParams(rawParams = {}, timeZone = DEFAULT_TIMEZONE) {
  let postedAfter = rawParams.postedAfter || rawParams.PostedAfter;
  let postedBefore = rawParams.postedBefore || rawParams.PostedBefore;
  let calendarDate = String(rawParams.calendarDate || rawParams.CalendarDate || '').trim().slice(0, 10);

  const relatedIdentifierName = rawParams.relatedIdentifierName || rawParams.RelatedIdentifierName;
  const relatedIdentifierValue = rawParams.relatedIdentifierValue || rawParams.RelatedIdentifierValue;
  const hasRelatedFilter = Boolean(relatedIdentifierName || relatedIdentifierValue);

  if (!hasRelatedFilter && !postedAfter && calendarDate) {
    const range = calendarDayRange(calendarDate, timeZone);
    postedAfter = range.postedAfter.toISOString();
    postedBefore = range.postedBefore.toISOString();
  }

  if (postedAfter) {
    const clamped = clampPostedRangeToAmazon(postedAfter, postedBefore || new Date().toISOString());
    postedAfter = clamped.postedAfter;
    if (postedBefore) {
      postedBefore = clamped.postedBefore;
    }
  }

  const validated = validateListTransactionsParams(
    {
      ...rawParams,
      postedAfter,
      postedBefore,
      marketplaceId: rawParams.marketplaceId || DEFAULT_MARKETPLACE_ID,
      transactionStatus: rawParams.transactionStatus
    },
    { timeZone }
  );

  return {
    ...validated,
    calendarDate: calendarDate || undefined,
    dryRun: Boolean(rawParams.dryRun === true || rawParams.dryRun === 'true' || rawParams.DRYRUN === true),
    mandt: rawParams.mandt || rawParams.MANDT || undefined
  };
}

/**
 * Fetch deferred / deferred_released transactions from Amazon Finances API and store in S/4HANA
 * via RFC ZAMAZON_DEFERRED_TRANSACTIONS (MODE=P).
 *
 * @param {object} rawParams - Query filters and control flags
 * @param {{
 *   services?: object,
 *   onMetrics?: (metrics: object) => void
 * }} [options]
 * @returns {Promise<{
 *   success: boolean,
 *   amazonTransactionsRetrieved: number,
 *   deferredTransactionsFound: number,
 *   s4UpsertSuccess: boolean|null,
 *   s4RecordsUpserted: number,
 *   s4Returns: Array<object>,
 *   transactions: Array<object>,
 *   message: string,
 *   dryRun: boolean,
 *   processTimeMs: number
 * }>}
 */
export async function syncDeferredTransactionsToS4(rawParams = {}, options = {}) {
  const startMs = Date.now();
  const services = options.services || (await getServices());
  const configuredTimezone = services.timezone || DEFAULT_TIMEZONE;
  const reqTimezone = rawParams.timezone || rawParams.timeZone || configuredTimezone;
  const timeZone = resolveTimezone(reqTimezone);

  const params = validateSyncDeferredParams(rawParams, timeZone);
  const marketplaceId = params.marketplaceId || DEFAULT_MARKETPLACE_ID;
  const defaultMandt = params.mandt || services.s4Config?.sapClient || '200';

  const rawOrderIdInput = String(
    (params.relatedIdentifierName === 'ORDER_ID' ? params.relatedIdentifierValue : '') ||
    rawParams.orderId ||
    ''
  ).trim();

  const orderIds = rawOrderIdInput
    ? Array.from(
      new Set(
        rawOrderIdInput
          .split(/[,\s;]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      )
    )
    : [];

  const isMultiOrder = orderIds.length > 1;
  const keepTransaction = createTransactionKeepFilter({
    transactionTypes: params.transactionTypes,
    accountType: params.accountType
  });

  let allRetrievedTransactions = [];
  let financesTransactionsSeen = 0;

  LOG.info('Starting Amazon Finances sync for deferred transactions', {
    postedAfter: params.postedAfter,
    postedBefore: params.postedBefore,
    marketplaceId,
    transactionTypes: params.transactionTypes || 'ALL',
    accountType: params.accountType || 'ALL',
    transactionStatus: params.transactionStatus || 'DEFERRED + DEFERRED_RELEASED',
    dryRun: params.dryRun,
    orderIdCount: orderIds.length || undefined
  });

  if (isMultiOrder) {
    const results = await Promise.all(
      orderIds.map(async (id) => {
        try {
          const idParams = validateListTransactionsParams(
            {
              postedAfter: params.postedAfter,
              postedBefore: params.postedBefore,
              marketplaceId,
              relatedIdentifierName: 'ORDER_ID',
              relatedIdentifierValue: id,
              transactionTypes: params.transactionTypes,
              accountType: params.accountType,
              timezone: timeZone
            },
            { timeZone }
          );
          return await services.financesApi.listAllTransactions(idParams, { keepTransaction });
        } catch (err) {
          if (err?.code === 'LWA_TOKEN_ERROR' || err?.statusCode === 401 || err?.statusCode === 403) {
            throw err;
          }
          LOG.warn(`Failed pulling transactions for order ${id}`, { error: err?.message || err });
          return { transactions: [], financesTransactionsSeen: 0 };
        }
      })
    );

    const seenTxKeys = new Set();
    for (const res of results) {
      financesTransactionsSeen += Number(res.financesTransactionsSeen || 0);
      for (const tx of res.transactions || []) {
        const key = tx?.transactionId || `${tx?.transactionType}_${tx?.postedDate}`;
        if (!seenTxKeys.has(key)) {
          seenTxKeys.add(key);
          allRetrievedTransactions.push(tx);
        }
      }
    }
  } else {
    // If user explicitly asked for DEFERRED only, pass to SP-API to optimize fetch.
    // If user asked for DEFERRED_RELEASED or omitted status, do not pass to SP-API query so all rows return.
    const spApiQueryStatus = params.transactionStatus === 'DEFERRED' ? 'DEFERRED' : undefined;

    const pullResult = await services.financesApi.listAllTransactions(
      {
        postedAfter: params.postedAfter,
        postedBefore: params.postedBefore,
        marketplaceId,
        transactionStatus: spApiQueryStatus,
        relatedIdentifierName: params.relatedIdentifierName,
        relatedIdentifierValue: params.relatedIdentifierValue
      },
      { keepTransaction }
    );
    allRetrievedTransactions = pullResult.transactions || [];
    financesTransactionsSeen = pullResult.financesTransactionsSeen || allRetrievedTransactions.length;
  }

  // Filter for deferred and deferred_released transactions
  const deferredTransactions = filterDeferredTransactions(
    allRetrievedTransactions,
    params.transactionStatus
  );

  // Map to S/4 RFC Mode P DATA records
  const recordsToUpsert = deferredTransactions.map((tx) =>
    mapAmazonTransactionToDeferredRecord(tx, {
      mandt: defaultMandt,
      defaultMarketplaceId: marketplaceId
    })
  );

  let s4UpsertSuccess = null;
  let s4Returns = [];
  let s4RecordsUpserted = 0;
  let message = '';

  if (recordsToUpsert.length === 0) {
    message = `No deferred or deferred_released transactions found matching the specified filters (retrieved ${allRetrievedTransactions.length} Amazon transaction(s)).`;
    LOG.info(message);
  } else if (params.dryRun) {
    message = `Dry run: found ${recordsToUpsert.length} deferred/deferred_released transaction(s) to store in S/4HANA (out of ${allRetrievedTransactions.length} retrieved).`;
    LOG.info(message);
  } else {
    // Execute RFC ZAMAZON_DEFERRED_TRANSACTIONS in MODE P
    if (!services.s4DeferredTransactionsApi) {
      throw validationError('S/4HANA Deferred Transactions API client is not configured.');
    }

    const rfcResult = await services.s4DeferredTransactionsApi.upsertDeferredTransactions(
      recordsToUpsert
    );

    s4UpsertSuccess = Boolean(rfcResult.success);
    s4Returns = rfcResult.returns || [];
    s4RecordsUpserted = recordsToUpsert.length;
    message = `Successfully retrieved ${allRetrievedTransactions.length} Amazon transactions, identified ${recordsToUpsert.length} deferred/deferred_released transactions, and upserted ${s4RecordsUpserted} records into S/4HANA via ZAMAZON_DEFERRED_TRANSACTIONS.`;

    LOG.info(message, {
      s4UpsertSuccess,
      s4RecordsUpserted,
      returnsCount: s4Returns.length
    });
  }

  const processTimeMs = Date.now() - startMs;

  const result = {
    success: s4UpsertSuccess !== false,
    amazonTransactionsRetrieved: allRetrievedTransactions.length,
    deferredTransactionsFound: recordsToUpsert.length,
    s4UpsertSuccess,
    s4RecordsUpserted,
    s4Returns,
    transactions: recordsToUpsert,
    message,
    dryRun: params.dryRun,
    processTimeMs
  };

  if (typeof options.onMetrics === 'function') {
    options.onMetrics(result);
  }

  return result;
}
