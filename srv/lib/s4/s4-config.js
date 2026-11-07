'use strict';

/**
 * S/4HANA lookup settings for missing-transaction matching.
 * Connectivity: Cloud SDK HTTP + BTP destination (see s4-http.js).
 */
import { getDestination } from '@sap-cloud-sdk/connectivity';
import { firstNonEmpty } from '../shared/first-non-empty.js';
import { resetPaymentPostingCache } from './s4-payment-posting-api.js';
import { resetCsrfTokenCache } from './s4-http.js';

export const S4_CONFIG_CACHE_TTL_MS = 15 * 60 * 1000;

export const DEFAULT_DESTINATION = 'S425_ODATA';
export const DEFAULT_CREATED_BY = 'INF_AMZN_QS4';
export const DEFAULT_SALES_ORDER_PATH =
  '/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder';
export const DEFAULT_CREDIT_MEMO_PATH =
  '/sap/opu/odata/sap/API_CREDIT_MEMO_REQUEST_SRV/A_CreditMemoRequest';
export const DEFAULT_GL_LINE_ITEM_PATH =
  '/sap/opu/odata/sap/API_GLACCOUNTLINEITEM/GLAccountLineItem';
export const DEFAULT_SOLD_TO = '1222689';
export const DEFAULT_DELIVERY_BLOCK_REASON = '62';
export const DEFAULT_BILLING_BLOCK_REASON = '02';
export const DEFAULT_OPEN_PROCESS_STATUS = 'A';
export const DEFAULT_COMPLETED_PROCESS_STATUS = 'C';
export const DEFAULT_CUSTOMER_PO_TYPE = 'AMZ';
export const DEFAULT_SALES_ORDER_TYPE = 'SO';
export const DEFAULT_CREDIT_MEMO_TYPE = 'ZCR';
export const DEFAULT_PAYMENT_LEDGER = '0L';
export const DEFAULT_PAYMENT_DOCUMENT_TYPE = 'DG';
export const DEFAULT_PAYMENT_POSTING_KEYS = Object.freeze(['11', '01']);
export const DEFAULT_KPI_PAGE_SIZE = 500;
export const DEFAULT_KPI_MAX_PAGES = 40;
export const DEFAULT_AMOUNT_TOLERANCE = 0.01;
export const DEFAULT_RESPONSE_TIMEZONE = 'America/Los_Angeles';
export const DEFAULT_DEFERRED_RFC_FUNCTION = 'ZAMAZON_DEFERRED_TRANSACTIONS';

let cached;
let cachedAtMs = 0;

/**
 * @returns {Promise<{
 *   destinationName: string,
 *   destinationUser: string|undefined,
 *   defaultCreatedBy: string,
 *   createdByUser: string,
 *   defaultSoldTo: string,
 *   salesOrderPath: string,
 *   creditMemoPath: string,
 *   glLineItemPath: string,
 *   customerPoType: string,
 *   salesOrderType: string,
 *   creditMemoType: string,
 *   deliveryBlockReason: string,
 *   billingBlockReason: string,
 *   openProcessStatus: string,
 *   completedProcessStatus: string,
 *   kpiPageSize: number,
 *   kpiMaxPages: number,
 *   paymentPostingKeys: string[],
 *   paymentLedger: string,
 *   paymentDocumentType: string,
 *   shipmentCustomerRefField: string,
 *   refundCustomerRefField: string,
 *   filterBatchSize: number,
 *   batchMaxRequests: number,
 *   requestTimeoutMs: number,
 *   paymentRfcPath: string,
 *   paymentRfcFunction: string,
 *   paymentRfcMode: string,
 *   paymentRfcBatchSize: number,
 *   paymentItemNoAcc: string,
 *   paymentRfcSoapAction: string|undefined
 * }>}
 */
export async function getS4Config() {
  const now = Date.now();
  if (!cached || now - cachedAtMs >= S4_CONFIG_CACHE_TTL_MS) {
    cached = loadS4Config();
    cachedAtMs = now;
  }
  return cached;
}

export function resetS4ConfigCache() {
  cached = undefined;
  cachedAtMs = 0;
  resetPaymentPostingCache();
  resetCsrfTokenCache();
}

/**
 * Resolves the createdByUser:
 * 1. Explicit parameter if provided and not the fallback default
 * 2. Environment variable overwrite (S4_CREATED_BY_USER, S4_CREATED_BY, DEFAULT_CREATED_BY, CREATED_BY_USER)
 * 3. S/4HANA destination username
 * 4. Fallback default ('INF_AMZN_QS4')
 *
 * @param {string} [paramUser]
 * @returns {Promise<string>}
 */
export async function resolveCreatedByUser(paramUser) {
  const trimmed = paramUser ? String(paramUser).trim() : '';
  const config = await getS4Config();
  const defaultUser = config.defaultCreatedBy || config.createdByUser || DEFAULT_CREATED_BY;

  if (trimmed && trimmed !== DEFAULT_CREATED_BY) {
    return trimmed;
  }
  return defaultUser || DEFAULT_CREATED_BY;
}

/**
 * Resolves the soldToParty:
 * 1. Explicit parameter if provided and not the fallback default
 * 2. Environment variable overwrite (S4_DEFAULT_SOLD_TO, S4_SOLD_TO_PARTY, DEFAULT_SOLD_TO)
 * 3. Fallback default ('1222689')
 *
 * @param {string} [paramSoldTo]
 * @returns {Promise<string>}
 */
export async function resolveSoldToParty(paramSoldTo) {
  const trimmed = paramSoldTo ? String(paramSoldTo).trim() : '';
  const config = await getS4Config();
  const defaultSoldTo = config.defaultSoldTo || DEFAULT_SOLD_TO;

  if (trimmed && trimmed !== DEFAULT_SOLD_TO) {
    return trimmed;
  }
  return defaultSoldTo || DEFAULT_SOLD_TO;
}

async function loadS4Config() {
  const destinationName =
    process.env.S4_DESTINATION || DEFAULT_DESTINATION;

  let props = {};
  let destinationUser;
  try {
    const destination = await getDestination({ destinationName });
    if (destination) {
      props = destination.originalProperties || {};
      destinationUser =
        destination.username ||
        props.User ||
        props.user ||
        props.username ||
        props['User-Name'];
    }
  } catch {
    // Destination may be unavailable in unit tests with injected httpBatch.
  }

  const envCreatedBy = firstNonEmpty(
    process.env.S4_CREATED_BY_USER,
    process.env.S4_CREATED_BY,
    process.env.DEFAULT_CREATED_BY,
    process.env.CREATED_BY_USER,
    process.env.S4_DEFAULT_CREATED_BY,
    props.S4_CREATED_BY_USER,
    props.DEFAULT_CREATED_BY
  );

  const defaultCreatedBy = envCreatedBy || destinationUser || DEFAULT_CREATED_BY;

  const cfg = (key, fallback) =>
    firstNonEmpty(process.env[key], props[key], fallback);

  const postingKeysRaw = firstNonEmpty(
    process.env.S4_PAYMENT_POSTING_KEYS,
    props.S4_PAYMENT_POSTING_KEYS
  );
  const paymentPostingKeys = postingKeysRaw
    ? String(postingKeysRaw)
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean)
    : [...DEFAULT_PAYMENT_POSTING_KEYS];

  return {
    destinationName,
    destinationUser,
    defaultCreatedBy,
    createdByUser: defaultCreatedBy,
    defaultSoldTo: firstNonEmpty(
      process.env.S4_DEFAULT_SOLD_TO,
      process.env.S4_SOLD_TO_PARTY,
      process.env.DEFAULT_SOLD_TO,
      props.S4_DEFAULT_SOLD_TO,
      props.DEFAULT_SOLD_TO,
      DEFAULT_SOLD_TO
    ),
    salesOrderPath: cfg('S4_SALES_ORDER_PATH', DEFAULT_SALES_ORDER_PATH),
    creditMemoPath: cfg('S4_CREDIT_MEMO_PATH', DEFAULT_CREDIT_MEMO_PATH),
    glLineItemPath: cfg('S4_GL_LINE_ITEM_PATH', DEFAULT_GL_LINE_ITEM_PATH),
    customerPoType: firstNonEmpty(
      process.env.S4_CUSTOMER_PO_TYPE,
      process.env.S4_PO_TYPE,
      props.S4_CUSTOMER_PO_TYPE,
      props.S4_PO_TYPE,
      DEFAULT_CUSTOMER_PO_TYPE
    ),
    salesOrderType: cfg('S4_SALES_ORDER_TYPE', DEFAULT_SALES_ORDER_TYPE),
    creditMemoType: firstNonEmpty(
      process.env.S4_CREDIT_MEMO_REQUEST_TYPE,
      process.env.S4_CREDIT_MEMO_TYPE,
      props.S4_CREDIT_MEMO_REQUEST_TYPE,
      props.S4_CREDIT_MEMO_TYPE,
      DEFAULT_CREDIT_MEMO_TYPE
    ),
    deliveryBlockReason: cfg('S4_DELIVERY_BLOCK_REASON', DEFAULT_DELIVERY_BLOCK_REASON),
    billingBlockReason: cfg('S4_BILLING_BLOCK_REASON', DEFAULT_BILLING_BLOCK_REASON),
    openProcessStatus: cfg('S4_OPEN_PROCESS_STATUS', DEFAULT_OPEN_PROCESS_STATUS),
    completedProcessStatus: cfg('S4_COMPLETED_PROCESS_STATUS', DEFAULT_COMPLETED_PROCESS_STATUS),
    kpiPageSize: Number(
      firstNonEmpty(
        process.env.S4_KPI_PAGE_SIZE,
        process.env.S4_PAGE_SIZE,
        props.S4_KPI_PAGE_SIZE,
        String(DEFAULT_KPI_PAGE_SIZE)
      )
    ),
    kpiMaxPages: Number(
      firstNonEmpty(
        process.env.S4_KPI_MAX_PAGES,
        process.env.S4_MAX_PAGES,
        props.S4_KPI_MAX_PAGES,
        String(DEFAULT_KPI_MAX_PAGES)
      )
    ),
    paymentPostingKeys,
    paymentLedger: cfg('S4_PAYMENT_LEDGER', DEFAULT_PAYMENT_LEDGER),
    paymentDocumentType: cfg('S4_PAYMENT_DOCUMENT_TYPE', DEFAULT_PAYMENT_DOCUMENT_TYPE),
    shipmentCustomerRefField: cfg(
      'S4_SHIPMENT_CUSTOMER_REF_FIELD',
      cfg('S4_CUSTOMER_REF_FIELD', 'PurchaseOrderByCustomer')
    ),
    refundCustomerRefField: cfg(
      'S4_REFUND_CUSTOMER_REF_FIELD',
      cfg('S4_CUSTOMER_REF_FIELD', 'PurchaseOrderByCustomer')
    ),
    filterBatchSize: Number(cfg('S4_FILTER_BATCH_SIZE', '50')),
    batchMaxRequests: Number(cfg('S4_BATCH_MAX_REQUESTS', '50')),
    requestTimeoutMs: Number(cfg('S4_TIMEOUT_MS', '120000')),
    paymentRfcPath: cfg('S4_PAYMENT_RFC_PATH', '/sap/bc/soap/rfc'),
    paymentRfcFunction: cfg('S4_PAYMENT_RFC_FUNCTION', 'ZAMAZON_DOCUMENT_POSTING'),
    paymentRfcMode: cfg('S4_PAYMENT_RFC_MODE', 'R'),
    paymentRfcBatchSize: Number(cfg('S4_PAYMENT_RFC_BATCH_SIZE', '50')),
    paymentRfcConcurrency: Number(cfg('S4_PAYMENT_RFC_CONCURRENCY', '5')),
    paymentItemNoAcc: cfg('S4_PAYMENT_ITEMNO_ACC', '0000000001'),
    paymentRfcSoapAction: cfg('S4_PAYMENT_RFC_SOAP_ACTION', undefined),
    deferredRfcPath: cfg('S4_DEFERRED_RFC_PATH', '/sap/bc/soap/rfc'),
    deferredRfcFunction: cfg('S4_DEFERRED_RFC_FUNCTION', DEFAULT_DEFERRED_RFC_FUNCTION),
    deferredRfcSoapAction: cfg('S4_DEFERRED_RFC_SOAP_ACTION', undefined),
    deferredRfcBatchSize: Number(cfg('S4_DEFERRED_RFC_BATCH_SIZE', '1000')),
    deferredRfcConcurrency: Number(cfg('S4_DEFERRED_RFC_CONCURRENCY', '5')),
    sapClient: firstNonEmpty(process.env.S4_SAP_CLIENT, props['sap-client'], '100')
  };
}
