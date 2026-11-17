'use strict';

import cds from '@sap/cds';
import {
  listTransactionsWithShippingAddress,
  listDeltaTransactionsWithShippingAddress,
  listAmazonS4Exceptions,
  listAmazonS4ExceptionKpis,
  listFinancialEventGroups,
  getStandardTransactions,
  syncDeferredTransactionsToS4,
  getServices,
  resetServicesCache
} from './lib/enrich/transaction-enricher.js';
import {
  sanitizeErrorMessage,
  sanitizeErrorMessageForLog,
  mapErrorToCds as sharedMapErrorToCds
} from './lib/shared/error-mapping.js';
import {
  executeDeferredTransactions,
  getDeferredTransactions,
  upsertDeferredTransactions
} from './lib/s4/s4hana-facade.js';
import { generateReportExcel } from './lib/reports/excel-report-generator.js';

export {
  sanitizeErrorMessageForLog,
  handleGetOrderShippingAddress,
  handleListFinancialEventGroups,
  requestFinancialEventGroupsParamsForLog,
  handleStandardListTransactions,
  requestStandardTransactionsParamsForLog
};

const LOG = cds.log('amazon-transactions');

/**
 * CAP adapter for AmazonTransactionsService.
 * Thin handler: validate auth is CDS/XSUAA; business logic is in
 * srv/lib/enrich/transaction-enricher.js (composition root).
 * Completion logs include address + S/4 metrics from onMetrics.
 */
export default class AmazonTransactionsService extends cds.ApplicationService {
  async init() {
    this.on('listTransactionsWithShippingAddress', (req) =>
      handleList(req, 'listTransactionsWithShippingAddress', listTransactionsWithShippingAddress)
    );

    this.on('listDeltaTransactionsWithShippingAddress', (req) =>
      handleList(
        req,
        'listDeltaTransactionsWithShippingAddress',
        listDeltaTransactionsWithShippingAddress
      )
    );

    this.on('getAmazonS4Exceptions', (req) =>
      handleExceptions(req, 'getAmazonS4Exceptions', listAmazonS4Exceptions)
    );

    this.on('getAmazonS4ExceptionKpis', (req) =>
      handleExceptions(req, 'getAmazonS4ExceptionKpis', listAmazonS4ExceptionKpis)
    );

    this.on('checkConnections', (req) =>
      handleCheckConnections(req)
    );

    this.on('getOrderShippingAddress', (req) =>
      handleGetOrderShippingAddress(req)
    );

    this.on('listFinancialEventGroups', (req) =>
      handleListFinancialEventGroups(req)
    );

    this.on('listTransactions', (req) =>
      handleStandardListTransactions(req)
    );

    this.on('listTransaction', (req) =>
      handleStandardListTransactions(req)
    );

    this.on('ZAMAZON_DEFERRED_TRANSACTIONS', async (req) => {
      try {
        return await executeDeferredTransactions(req.data || {});
      } catch (error) {
        return mapErrorToCds(req, error);
      }
    });

    this.on('getDeferredTransactions', async (req) => {
      try {
        return await getDeferredTransactions(req.data || {});
      } catch (error) {
        return mapErrorToCds(req, error);
      }
    });

    this.on('upsertDeferredTransactions', async (req) => {
      try {
        return await upsertDeferredTransactions(req.data || {});
      } catch (error) {
        return mapErrorToCds(req, error);
      }
    });

    this.on('syncDeferredTransactionsToS4', async (req) => {
      try {
        return await syncDeferredTransactionsToS4(req.data || {});
      } catch (error) {
        return mapErrorToCds(req, error);
      }
    });

    this.on('downloadReportExcel', async (req) => {
      try {
        return await generateReportExcel(req.data || {});
      } catch (error) {
        return mapErrorToCds(req, error);
      }
    });

    return super.init();
  }
}

async function handleList(req, operationName, runner) {
  const params = req.data || {};
  let addressMetrics = null;

  try {
    const result = await runner(params, {
      onMetrics: (metrics) => {
        addressMetrics = metrics;
      }
    });

    LOG.info(`${operationName} completed`, {
      request: requestParamsForLog(params),
      deferredTotal: result.deferred?.summary?.total,
      releasedTotal: result.released?.summary?.total,
      deferredShipmentCount: result.deferred?.summary?.ShipmentCount,
      deferredRefundCount: result.deferred?.summary?.RefundCount,
      releasedShipmentCount: result.released?.summary?.ShipmentCount,
      releasedRefundCount: result.released?.summary?.RefundCount,
      deferredUnavailableAddresses: result.deferred?.summary?.unavailableAddresses,
      deferredError: result.deferred?.summary?.Error,
      releasedUnavailableAddresses: result.released?.summary?.unavailableAddresses,
      releasedError: result.released?.summary?.Error,
      processStart: result.processStart,
      processEnd: result.processEnd,
      processTime: result.processTime,
      timezone: result.timezone,
      addressSource: addressMetrics?.source,
      responseDetail: addressMetrics?.responseDetail,
      addressReportUsed: addressMetrics?.reportUsed,
      addressReportFallback: addressMetrics?.reportFallback,
      addressReportFallbackCandidates: addressMetrics?.reportFallbackCandidates,
      addressReportHits: addressMetrics?.reportHits,
      addressOrdersCalls: addressMetrics?.ordersCalls,
      addressOrdersSuccesses: addressMetrics?.ordersSuccesses,
      addressOrdersErrors: addressMetrics?.ordersErrors,
      addressOrders429Count: addressMetrics?.orders429Count,
      addressOrdersSuccessesBeforeFirst429:
        addressMetrics?.ordersSuccessesBeforeFirst429,
      s4ShipmentRefs: addressMetrics?.s4ShipmentRefs,
      s4RefundRefs: addressMetrics?.s4RefundRefs,
      s4SalesOrders: addressMetrics?.s4SalesOrders,
      s4CreditMemos: addressMetrics?.s4CreditMemos,
      s4PaymentLookups: addressMetrics?.s4PaymentLookups,
      s4PaymentPosted: addressMetrics?.s4PaymentPosted,
      deltaCount: addressMetrics?.deltaCount
    });

    return result;
  } catch (error) {
    LOG.error(`${operationName} failed`, {
      request: requestParamsForLog(params),
      code: error.code || 'UNEXPECTED_ERROR',
      statusCode: error.statusCode || 500,
      message: sanitizeErrorMessageForLog(error),
      addressMetrics: sanitizeMetricsForLog(addressMetrics)
    });
    return mapErrorToCds(req, error);
  }
}

async function handleExceptions(req, operationName, runner) {
  const params = req.data || {};
  let metrics = null;
  try {
    const result = await runner(params, {
      onMetrics: (value) => {
        metrics = value;
      }
    });
    LOG.info(`${operationName} completed`, {
      request: requestParamsForLog(params),
      calendarDate: result.calendarDate,
      amountMismatchCount: result.amountMismatchCount,
      missingOrderCount: result.missingOrderCount,
      missingRefundCount: result.missingRefundCount,
      salesOrderMismatchCount: result.salesOrderAmountMismatch?.count,
      creditMemoMismatchCount: result.creditMemoAmountMismatch?.count,
      exceptionCount: result.items?.length,
      processTime: result.processTime,
      timezone: result.timezone,
      s4ShipmentRefs: metrics?.s4ShipmentRefs,
      s4RefundRefs: metrics?.s4RefundRefs,
      s4SalesOrders: metrics?.s4SalesOrders,
      s4CreditMemos: metrics?.s4CreditMemos
    });
    return result;
  } catch (error) {
    LOG.error(`${operationName} failed`, {
      request: requestParamsForLog(params),
      code: error.code || 'UNEXPECTED_ERROR',
      statusCode: error.statusCode || 500,
      message: sanitizeErrorMessageForLog(error),
      addressMetrics: sanitizeMetricsForLog(metrics)
    });
    return mapErrorToCds(req, error);
  }
}

/** Drop order ID lists and other high-cardinality identifiers from logs. */
export function sanitizeMetricsForLog(metrics) {
  if (!metrics || typeof metrics !== 'object') {
    return null;
  }
  const { orderIds, ...rest } = metrics;
  return {
    ...rest,
    orderIdCount: Array.isArray(orderIds) ? orderIds.length : undefined
  };
}


/** Request params for completion/error logs (omit undefined). */
export function requestParamsForLog(params = {}) {
  const {
    calendarDate,
    postedAfter,
    postedBefore,
    marketplaceId,
    orderId,
    transactionStatus,
    relatedIdentifierName,
    relatedIdentifierValue,
    transactionType,
    transactionTypes,
    accountType,
    timezone,
    addressSource,
    responseDetail
  } = params;
  return Object.fromEntries(
    Object.entries({
      calendarDate,
      postedAfter,
      postedBefore,
      marketplaceId,
      orderId,
      transactionStatus,
      relatedIdentifierName,
      relatedIdentifierValue,
      transactionType: transactionTypes || transactionType,
      accountType,
      timezone,
      addressSource,
      responseDetail
    }).filter(([, v]) => {
      if (v === undefined || v === null || v === '') {
        return false;
      }
      if (Array.isArray(v) && v.length === 0) {
        return false;
      }
      return true;
    })
  );
}

function mapErrorToCds(req, error) {
  if (
    error?.code === 'LWA_TOKEN_ERROR' ||
    error?.code === 'S4_DESTINATION_MISSING' ||
    error?.code === 'S4_TLS_CONFIG_ERROR' ||
    error?.statusCode === 401 ||
    error?.statusCode === 403
  ) {
    resetServicesCache();
  }
  return sharedMapErrorToCds(req, error, { upstreamName: 'Amazon SP-API' });
}

async function handleCheckConnections(_req) {
  let amazonOk = false;
  let amazonStatus = 'OK';
  let amazonMsg = 'Connected to Amazon SP-API';
  let amazonDetails = '';

  let services;
  try {
    services = await getServices();
    const token = await services.spApiClient.tokenManager.getAccessToken();
    if (token) {
      amazonOk = true;
      amazonDetails = `Endpoint: ${services.config.spApi.endpoint} (Region: ${services.config.spApi.region})`;
    } else {
      amazonStatus = 'ERROR';
      amazonMsg = 'Failed to obtain Amazon LWA token';
    }
  } catch (err) {
    amazonStatus = 'ERROR';
    amazonMsg = err.message || 'Amazon SP-API connection failed';
    resetServicesCache();
  }

  let s4Ok = false;
  let s4Status = 'OK';
  let s4Msg = 'Connected to S/4HANA';
  let s4Details = '';

  try {
    if (!services) {
      services = await getServices();
    }
    // Real verification query hitting S/4
    await services.s4SalesOrderApi.checkConnection();
    s4Ok = true;
    s4Details = `Destination: ${services.s4Config.destinationName}`;
  } catch (err) {
    s4Status = 'ERROR';
    s4Msg = err.message || 'S/4HANA connection failed';
  }

  return {
    amazon: {
      connected: amazonOk,
      status: amazonStatus,
      message: amazonMsg,
      details: amazonDetails
    },
    s4hana: {
      connected: s4Ok,
      status: s4Status,
      message: s4Msg,
      details: s4Details
    },
    allOk: amazonOk && s4Ok,
    timestamp: new Date().toISOString()
  };
}

async function handleGetOrderShippingAddress(req, servicesOverride = null) {
  const orderId = String(req.data?.orderId || '').trim();
  if (!orderId) {
    return {
      orderId: '',
      shippingAddressStatus: 'UNAVAILABLE',
      shippingAddressMessage: 'Order ID is required'
    };
  }

  try {
    const services = servicesOverride || await getServices();
    const { config, spApiClient: client, ordersApi } = services;
    const ordersPath = config?.spApi?.ordersPath || '/orders/2026-01-01/orders';

    let rawAddress = null;
    let orderStatus = 'UNAVAILABLE';
    let orderMessage = 'Shipping address unavailable for this order';
    let lastUpdateDate = null;

    const hasAddressContent = (addr) => {
      if (!addr || typeof addr !== 'object') return false;
      return Object.values(addr).some(
        (val) => val !== null && val !== undefined && String(val).trim() !== ''
      );
    };

    try {
      const response = await client.get(`${ordersPath}/${encodeURIComponent(orderId)}`, {
        query: { includedData: ['RECIPIENT'] }
      });
      const order = response?.order || response?.payload?.order || response?.payload || response;
      const candidateAddress =
        order?.recipient?.deliveryAddress ||
        order?.shippingAddress ||
        order?.ShippingAddress ||
        null;
      if (hasAddressContent(candidateAddress)) {
        rawAddress = candidateAddress;
        orderStatus = 'RESOLVED';
        orderMessage = '';
      }
      lastUpdateDate =
        order?.lastUpdatedTime ||
        order?.LastUpdatedTime ||
        order?.lastUpdateDate ||
        order?.LastUpdateDate ||
        order?.lastUpdatedDate ||
        order?.LastUpdatedDate ||
        order?.lastUpdate ||
        order?.LastUpdate ||
        null;
    } catch (apiErr) {
      if (apiErr?.statusCode === 404) {
        orderStatus = 'UNAVAILABLE';
        orderMessage = 'Order not found in Amazon SP-API';
      } else if (apiErr?.statusCode === 403) {
        orderStatus = 'UNAVAILABLE';
        orderMessage = 'Access denied — Direct-to-Consumer Shipping role required to view address';
      } else {
        orderStatus = 'ERROR';
        orderMessage = apiErr.message || 'Error fetching order';
      }
    }

    if (!rawAddress && ordersApi) {
      // Fallback: try singleton ordersApi if direct lookup had alternative structure
      try {
        const { addresses } = await ordersApi.getShippingAddressesByOrderIds([orderId]);
        const info = addresses?.get(orderId);
        if (info?.address && hasAddressContent(info.address)) {
          rawAddress = info.address;
          orderStatus = 'RESOLVED';
          orderMessage = '';
        } else if (info?.status) {
          orderStatus = info.status === 'RESOLVED' ? 'UNAVAILABLE' : info.status;
          if (info.message) {
            orderMessage = info.message;
          }
        }
        if (info?.lastUpdatedTime || info?.LastUpdatedTime || info?.lastUpdateDate || info?.LastUpdateDate) {
          lastUpdateDate =
            info.lastUpdatedTime ||
            info.LastUpdatedTime ||
            info.lastUpdateDate ||
            info.LastUpdateDate;
        }
      } catch (fallbackErr) {
        // quiet fallback
      }
    }

    const formattedLastUpdatePst = formatToPstString(lastUpdateDate);

    if (!rawAddress || !hasAddressContent(rawAddress)) {
      return {
        orderId,
        shippingAddressStatus: orderStatus === 'RESOLVED' ? 'UNAVAILABLE' : (orderStatus || 'UNAVAILABLE'),
        shippingAddressMessage: orderMessage || 'Shipping address unavailable for this order',
        lastUpdateDate: lastUpdateDate ? String(lastUpdateDate).trim() : null,
        lastUpdateDatePst: formattedLastUpdatePst || null
      };
    }

    return {
      orderId,
      shippingAddressStatus: 'RESOLVED',
      shippingAddressMessage: '',
      name: String(rawAddress.name ?? rawAddress.Name ?? '').trim(),
      addressLine1: String(rawAddress.addressLine1 ?? rawAddress.AddressLine1 ?? '').trim(),
      addressLine2: String(rawAddress.addressLine2 ?? rawAddress.AddressLine2 ?? '').trim(),
      addressLine3: String(rawAddress.addressLine3 ?? rawAddress.AddressLine3 ?? '').trim(),
      city: String(rawAddress.city ?? rawAddress.City ?? '').trim(),
      county: String(rawAddress.county ?? rawAddress.County ?? '').trim(),
      district: String(rawAddress.district ?? rawAddress.District ?? '').trim(),
      stateOrRegion: String(rawAddress.stateOrRegion ?? rawAddress.StateOrRegion ?? '').trim(),
      postalCode: String(rawAddress.postalCode ?? rawAddress.PostalCode ?? '').trim(),
      countryCode: String(rawAddress.countryCode ?? rawAddress.CountryCode ?? '').trim(),
      phone: String(rawAddress.phone ?? rawAddress.Phone ?? '').trim(),
      addressType: String(rawAddress.addressType ?? rawAddress.AddressType ?? '').trim(),
      lastUpdateDate: lastUpdateDate ? String(lastUpdateDate).trim() : null,
      lastUpdateDatePst: formattedLastUpdatePst || null
    };
  } catch (err) {
    LOG.error('getOrderShippingAddress failed', { orderId, error: err.message });
    return {
      orderId,
      shippingAddressStatus: 'ERROR',
      shippingAddressMessage: err.message || 'Failed to fetch shipping address',
      lastUpdateDate: null,
      lastUpdateDatePst: null
    };
  }
}

function formatToPstString(value) {
  if (!value) return '';
  try {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Los_Angeles',
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      })
        .formatToParts(date)
        .filter((p) => p.type !== 'literal')
        .map((p) => [p.type, p.value])
    );
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} PST`;
  } catch {
    return String(value);
  }
}

async function handleListFinancialEventGroups(req, servicesOverride = null) {
  const params = req.data || {};
  try {
    const result = await listFinancialEventGroups(params, servicesOverride);
    LOG.info('listFinancialEventGroups completed', {
      request: requestFinancialEventGroupsParamsForLog(params),
      groupCount: result?.payload?.FinancialEventGroupList?.length ?? 0,
      hasNextToken: Boolean(result?.payload?.NextToken)
    });
    return result;
  } catch (error) {
    LOG.error('listFinancialEventGroups failed', {
      request: requestFinancialEventGroupsParamsForLog(params),
      code: error.code || 'UNEXPECTED_ERROR',
      statusCode: error.statusCode || 500,
      message: sanitizeErrorMessageForLog(error)
    });
    return mapErrorToCds(req, error);
  }
}

function requestFinancialEventGroupsParamsForLog(params = {}) {
  const maxResults = params.MaxResultsPerPage ?? params.maxResultsPerPage;
  const startedBefore =
    params.FinancialEventGroupStartedBefore ?? params.financialEventGroupStartedBefore;
  const startedAfter =
    params.FinancialEventGroupStartedAfter ?? params.financialEventGroupStartedAfter;
  const nextToken = params.NextToken ?? params.nextToken;
  return Object.fromEntries(
    Object.entries({
      MaxResultsPerPage: maxResults,
      FinancialEventGroupStartedBefore: startedBefore,
      FinancialEventGroupStartedAfter: startedAfter,
      hasNextToken: Boolean(nextToken)
    }).filter(([, v]) => v !== undefined && v !== null && v !== '')
  );
}

async function handleStandardListTransactions(req, servicesOverride = null) {
  const params = req.data || {};
  try {
    const result = await getStandardTransactions(params, servicesOverride);
    LOG.info('listTransactions completed', {
      request: requestStandardTransactionsParamsForLog(params),
      transactionCount: result?.payload?.transactions?.length ?? 0,
      hasNextToken: Boolean(result?.payload?.nextToken)
    });
    return result;
  } catch (error) {
    LOG.error('listTransactions failed', {
      request: requestStandardTransactionsParamsForLog(params),
      code: error.code || 'UNEXPECTED_ERROR',
      statusCode: error.statusCode || 500,
      message: sanitizeErrorMessageForLog(error)
    });
    return mapErrorToCds(req, error);
  }
}

function requestStandardTransactionsParamsForLog(params = {}) {
  return Object.fromEntries(
    Object.entries({
      postedAfter: params.postedAfter,
      postedBefore: params.postedBefore,
      marketplaceId: params.marketplaceId,
      transactionStatus: params.transactionStatus,
      relatedIdentifierName: params.relatedIdentifierName,
      relatedIdentifierValue: params.relatedIdentifierValue,
      hasNextToken: Boolean(params.nextToken)
    }).filter(([, v]) => v !== undefined && v !== null && v !== '')
  );
}


