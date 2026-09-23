'use strict';

import cds from '@sap/cds';
import {
  listTransactionsWithShippingAddress,
  listMissingTransactionsWithShippingAddress,
  listAmazonS4Exceptions,
  listAmazonS4ExceptionKpis
} from './lib/enrich/transaction-enricher.js';
import { getConfig } from './lib/config/config.js';
import { LwaTokenManager } from './lib/amazon/lwa-token-manager.js';
import { SpApiClient } from './lib/amazon/sp-api-client.js';
import { OrdersApi } from './lib/amazon/orders-api.js';
import { getS4Config } from './lib/s4/s4-config.js';
import { S4SalesOrderApi } from './lib/s4/s4-sales-order-api.js';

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

    this.on('listMissingTransactionsWithShippingAddress', (req) =>
      handleList(
        req,
        'listMissingTransactionsWithShippingAddress',
        listMissingTransactionsWithShippingAddress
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
      missingCount: addressMetrics?.missingCount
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

/** Avoid logging S/4 response bodies / verbose upstream text. */
export function sanitizeErrorMessageForLog(error) {
  const code = error?.code || 'UNEXPECTED_ERROR';
  if (
    code === 'S4_API_ERROR' ||
    code === 'S4_DESTINATION_MISSING' ||
    code === 'S4_TLS_CONFIG_ERROR' ||
    code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'LWA_TOKEN_ERROR'
  ) {
    return code;
  }
  const message = String(error?.message || '');
  if (/certificate|TLS|SSL|S\/4HANA \$batch/i.test(message)) {
    return code;
  }
  return message.slice(0, 200) || code;
}

/** Request params for completion/error logs (omit undefined). */
export function requestParamsForLog(params = {}) {
  const {
    calendarDate,
    postedAfter,
    postedBefore,
    marketplaceId,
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
  const status = error.statusCode || 500;
  const code = error.code || 'UNEXPECTED_ERROR';

  if (status === 400 || code === 'VALIDATION_ERROR') {
    return req.error(400, error.message, code);
  }
  if (code === 'LWA_TOKEN_ERROR') {
    return req.error(
      502,
      'Amazon Login with Amazon token request failed. Check destination Amazon_SP_API (LWA client id, client secret, REFRESH_TOKEN).',
      code
    );
  }
  if (status === 401 || status === 403) {
    return req.error(403, 'Not authorized to call Amazon SP-API.', code);
  }
  if (status === 429 || code === 'SP_API_RATE_LIMIT') {
    return req.error(429, 'Amazon SP-API rate limit exceeded. Retry later.', code);
  }
  if (status === 504 || code === 'REPORT_TIMEOUT') {
    return req.error(504, 'Amazon orders report was not ready in time. Retry later.', code);
  }
  if (code === 'S4_DESTINATION_MISSING' || code === 'S4_API_ERROR') {
    return req.error(502, 'Upstream S/4HANA call failed.', code);
  }
  if (code === 'S4_TLS_CONFIG_ERROR') {
    return req.error(502, 'Upstream S/4HANA TLS configuration is invalid.', code);
  }
  if (
    code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    /certificate|TLS|SSL/i.test(error.message || '')
  ) {
    return req.error(502, 'Upstream S/4HANA TLS certificate validation failed.', code);
  }

  return req.error(502, 'Upstream Amazon SP-API call failed.', code);
}

async function handleCheckConnections(_req) {
  let amazonOk = false;
  let amazonStatus = 'OK';
  let amazonMsg = 'Connected to Amazon SP-API';
  let amazonDetails = '';

  try {
    const config = await getConfig();
    const tokenManager = new LwaTokenManager(config.lwa);
    const token = await tokenManager.getAccessToken();
    if (token) {
      amazonOk = true;
      amazonDetails = `Endpoint: ${config.spApi.endpoint} (Region: ${config.spApi.region})`;
    } else {
      amazonStatus = 'ERROR';
      amazonMsg = 'Failed to obtain Amazon LWA token';
    }
  } catch (err) {
    amazonStatus = 'ERROR';
    amazonMsg = err.message || 'Amazon SP-API connection failed';
  }

  let s4Ok = false;
  let s4Status = 'OK';
  let s4Msg = 'Connected to S/4HANA';
  let s4Details = '';

  try {
    const s4Config = await getS4Config();
    const s4SalesOrderApi = new S4SalesOrderApi(s4Config);
    // Lightweight verification
    await s4SalesOrderApi.findByCustomerReferences([]);
    s4Ok = true;
    s4Details = `Destination: ${s4Config.destinationName}`;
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

async function handleGetOrderShippingAddress(req) {
  const orderId = String(req.data?.orderId || '').trim();
  if (!orderId) {
    return {
      orderId: '',
      shippingAddressStatus: 'UNAVAILABLE',
      shippingAddressMessage: 'Order ID is required'
    };
  }

  try {
    const config = await getConfig();
    const tokenManager = new LwaTokenManager(config.lwa);
    const client = new SpApiClient({
      endpoint: config.spApi.endpoint,
      tokenManager,
      userAgent: config.spApi.userAgent,
      maxRetries: config.spApi.maxRetries,
      timeoutMs: config.spApi.requestTimeoutMs
    });
    const ordersPath = config.spApi.ordersPath || '/orders/2026-01-01/orders';

    let rawAddress = null;
    let orderStatus = 'RESOLVED';
    let orderMessage = '';

    try {
      const response = await client.get(`${ordersPath}/${encodeURIComponent(orderId)}`, {
        query: { includedData: ['RECIPIENT'] }
      });
      const order = response?.order || response?.payload?.order || response?.payload || response;
      rawAddress =
        order?.recipient?.deliveryAddress ||
        order?.shippingAddress ||
        order?.ShippingAddress ||
        null;
    } catch (apiErr) {
      if (apiErr?.statusCode === 404) {
        orderStatus = 'UNAVAILABLE';
        orderMessage = 'Order not found in Amazon SP-API';
      } else {
        orderStatus = 'ERROR';
        orderMessage = apiErr.message || 'Error fetching order';
      }
    }

    if (!rawAddress) {
      // Fallback: try ordersApi if direct lookup had alternative structure
      try {
        const ordersApi = new OrdersApi(client, {
          ordersPath: config.spApi.ordersPath,
          maxCallsBeforeWait: config.spApi.maxOrdersCallsBeforeWait,
          retryWaitMs: config.spApi.ordersRetryWaitMs
        });
        const { addresses } = await ordersApi.getShippingAddressesByOrderIds([orderId]);
        const info = addresses.get(orderId);
        if (info?.address) {
          rawAddress = info.address;
          orderStatus = info.status || 'RESOLVED';
        }
      } catch (fallbackErr) {
        // quiet fallback
      }
    }

    if (!rawAddress) {
      return {
        orderId,
        shippingAddressStatus: orderStatus || 'UNAVAILABLE',
        shippingAddressMessage: orderMessage || 'Shipping address unavailable for this order'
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
      addressType: String(rawAddress.addressType ?? rawAddress.AddressType ?? '').trim()
    };
  } catch (err) {
    LOG.error('getOrderShippingAddress failed', { orderId, error: err.message });
    return {
      orderId,
      shippingAddressStatus: 'ERROR',
      shippingAddressMessage: err.message || 'Failed to fetch shipping address'
    };
  }
}

