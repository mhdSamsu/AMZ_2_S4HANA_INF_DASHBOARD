'use strict';

/**
 * S/4HANA via BTP Destination + SAP Cloud SDK HTTP client.
 * OData V2 $batch (multipart GET parts) with CSRF, plus SOAP RFC POST
 * for ZAMAZON_DOCUMENT_POSTING. OnPremise destinations need Connectivity.
 */
import cds from '@sap/cds';
import { getDestination } from '@sap-cloud-sdk/connectivity';
import { executeHttpRequest } from '@sap-cloud-sdk/http-client';
import { firstNonEmpty } from '../shared/first-non-empty.js';

const LOG = cds.log('s4-http');

/**
 * Run multiple OData GETs in one or more $batch POSTs.
 *
 * @param {{
 *   destinationName: string,
 *   path: string,
 *   queries: Array<Record<string, string|undefined>>,
 *   timeoutMs?: number,
 *   maxRequestsPerBatch?: number
 * }} opts
 * @returns {Promise<unknown[]>} parsed JSON body per GET part (same order as queries)
 */
export async function s4BatchGet(opts) {
  const {
    destinationName,
    path,
    queries,
    timeoutMs = 120000,
    maxRequestsPerBatch = 50
  } = opts;

  if (!Array.isArray(queries) || queries.length === 0) {
    return [];
  }

  const destination = await resolveDestination(destinationName);
  const { serviceRootPath, entityName } = splitEntityPath(path);
  const maxParts = Math.max(1, Number(maxRequestsPerBatch) || 50);

  const results = [];
  for (let i = 0; i < queries.length; i += maxParts) {
    const slice = queries.slice(i, i + maxParts);
    const parts = await postBatch({
      destination,
      serviceRootPath,
      entityName,
      queries: slice,
      timeoutMs
    });
    results.push(...parts);
  }
  return results;
}

/**
 * POST a SOAP RFC envelope to /sap/bc/soap/rfc (same S/4 destination).
 *
 * @param {{
 *   destinationName: string,
 *   path?: string,
 *   body: string,
 *   soapAction?: string,
 *   timeoutMs?: number
 * }} opts
 * @returns {Promise<string>} response XML
 */
export async function s4SoapPost(opts) {
  const {
    destinationName,
    path = '/sap/bc/soap/rfc',
    body,
    soapAction,
    timeoutMs = 120000
  } = opts;

  const destination = await resolveDestination(destinationName);
  const sapClient = resolveSapClient(destination);
  const rfcPath = normalizePath(path);
  const csrf = await getCachedCsrfToken(destination, rfcPath, timeoutMs);

  try {
    const response = await executeHttpRequest(
      destination,
      {
        method: 'POST',
        url: rfcPath,
        data: body,
        headers: {
          Accept: 'text/xml',
          'Content-Type': 'text/xml; charset=utf-8',
          SOAPAction: soapAction == null || soapAction === '' ? '""' : String(soapAction),
          ...(sapClient ? { 'sap-client': String(sapClient) } : {}),
          ...(csrf.token ? { 'x-csrf-token': csrf.token } : {}),
          ...(csrf.cookie ? { Cookie: csrf.cookie } : {})
        },
        timeout: timeoutMs,
        params: sapClient ? { 'sap-client': String(sapClient) } : undefined
      },
      { fetchCsrfToken: false }
    );

    const status = response.status;
    if (status < 200 || status >= 300) {
      const err = new Error(`S/4HANA SOAP RFC HTTP ${status}`);
      err.code = 'S4_API_ERROR';
      err.statusCode = status >= 400 && status < 600 ? status : 502;
      throw err;
    }

    if (response.data == null) {
      return '';
    }
    return typeof response.data === 'string' ? response.data : String(response.data);
  } catch (error) {
    const rawData = typeof error.response?.data === 'string'
      ? error.response.data
      : error.response?.data != null
        ? String(error.response.data)
        : '';
    if (rawData && /faultstring|SOAP-ENV:Fault/i.test(rawData)) {
      const fault = rawData.match(/<(?:[\w-]+:)?faultstring(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w-]+:)?faultstring>/i);
      const detail = rawData.match(/<(?:[\w-]+:)?detail(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w-]+:)?detail>/i);
      const cleanText = (s) => String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim();
      const faultMsg = [
        fault ? cleanText(fault[1]) : '',
        detail ? cleanText(detail[1]) : ''
      ].filter(Boolean).join(': ');

      const err = new Error(faultMsg ? `S/4HANA SOAP RFC error: ${faultMsg}` : `S/4HANA SOAP RFC HTTP ${error.response?.status || 500}`);
      err.code = /authority|authorization|permission|forbidden/i.test(faultMsg) ? 'S4_AUTH_ERROR' : 'S4_API_ERROR';
      err.statusCode = error.response?.status === 401 || error.response?.status === 403 || err.code === 'S4_AUTH_ERROR' ? 403 : 502;
      err.cause = error;
      err.detail = faultMsg;
      throw err;
    }
    rethrowS4Error(error);
  }
}

/**
 * GET a single S/4 OData resource; returns the JSON body as-is (V2 `d` / V4 `value`).
 *
 * Path must start with /sap/opu/odata/ (SSRF guard on the destination host).
 *
 * @param {{
 *   destinationName: string,
 *   path: string,
 *   query?: string|Record<string, string|undefined>,
 *   timeoutMs?: number
 * }} opts
 * @returns {Promise<unknown>}
 */
export async function s4ODataGet(opts) {
  const {
    destinationName,
    path,
    query,
    timeoutMs = 120000,
    accept
  } = opts;

  const odataPath = assertAllowedODataPath(path);
  const destination = await resolveDestination(destinationName);
  const sapClient = resolveSapClient(destination);
  let queryObject = normalizeQuery(query);

  // Translate CAP/OData V4 date literals to S/4 V2 datetime'…' in $filter.
  if (queryObject.$filter) {
    queryObject.$filter = toS4V2Filter(queryObject.$filter);
  }
  queryObject = sanitizeODataQueryForS4(queryObject);

  const acceptHeader =
    accept ||
    (odataPath.includes('/$count') ? 'text/plain,application/json' : 'application/json');

  // Retry when Gateway rejects an unknown $select property (release-dependent fields).
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const qs = serializeODataQuery({
      ...(sapClient ? { 'sap-client': String(sapClient) } : {}),
      ...queryObject
    });
    const url = qs ? `${odataPath}?${qs}` : odataPath;

    try {
      const response = await executeHttpRequest(
        destination,
        {
          method: 'GET',
          url,
          headers: {
            Accept: acceptHeader,
            ...(sapClient ? { 'sap-client': String(sapClient) } : {})
          },
          timeout: timeoutMs
        },
        { fetchCsrfToken: false }
      );

      const status = response.status;
      if (status < 200 || status >= 300) {
        const err = new Error(`S/4HANA OData GET HTTP ${status}`);
        err.code = 'S4_API_ERROR';
        err.statusCode = status >= 400 && status < 600 ? status : 502;
        err.response = response;
        throw err;
      }

      return response.data ?? null;
    } catch (error) {
      const unknown = extractUnknownSelectSegment(error);
      if (unknown && queryObject.$select) {
        LOG.warn('Pruning unknown $select field from S/4 query and retrying', {
          field: unknown,
          attempt: attempt + 1,
          odataPath
        });
        const next = removeSelectField(queryObject.$select, unknown);
        if (next !== queryObject.$select) {
          if (next) {
            queryObject = { ...queryObject, $select: next };
          } else {
            const { $select, ...rest } = queryObject;
            queryObject = rest;
          }
          continue;
        }
      }
      rethrowS4Error(error);
    }
  }

  const err = new Error('S/4HANA OData GET failed after $select retries');
  err.code = 'S4_API_ERROR';
  err.statusCode = 502;
  throw err;
}

/**
 * Drop CAP "select all" lists and fields known to be missing on some on-prem releases.
 * @param {Record<string, string>} query
 */
export function sanitizeODataQueryForS4(query) {
  const out = { ...query };
  if (!out.$select) return out;

  const drop = new Set([
    'CreationTime' // not present on this system's A_SalesOrder / A_CreditMemoRequest
  ]);
  const fields = String(out.$select)
    .split(',')
    .map((s) => s.trim())
    .filter((f) => f && !drop.has(f));

  // CAP/OData console often $selects every modeled property; S/4 releases differ.
  // Omitting $select returns the backend's native property set.
  if (fields.length === 0 || fields.length > 25) {
    LOG.warn('Dropping $select from S/4 query to use native backend property set', {
      originalFieldCount: fields.length,
      reason: fields.length === 0 ? 'EMPTY_SELECT' : 'EXCEEDS_MAX_SELECT_LIMIT'
    });
    delete out.$select;
    return out;
  }

  out.$select = fields.join(',');
  return out;
}

function extractUnknownSelectSegment(error) {
  const body = error?.response?.data;
  const text =
    typeof body === 'string'
      ? body
      : body?.error?.message?.value ||
        body?.error?.message ||
        JSON.stringify(body || '');
  const match = String(text).match(
    /Resource not found for the segment '([^']+)'/i
  );
  return match ? match[1] : null;
}

function removeSelectField(select, field) {
  return String(select || '')
    .split(',')
    .map((s) => s.trim())
    .filter((f) => f && f !== field)
    .join(',');
}

/**
 * Map OData V4 / quoted date filters to S/4 OData V2 datetime literals.
 * Leaves existing datetime'…' / datetimeoffset'…' unchanged.
 *
 * @param {string} filter
 * @returns {string}
 */
export function toS4V2Filter(filter) {
  let text = String(filter || '');
  if (!text) return text;

  // SalesOrderDate eq '2026-09-01'  →  … eq datetime'2026-09-01T00:00:00'
  text = text.replace(
    /\b(eq|ne|gt|ge|lt|le)\s+'(\d{4}-\d{2}-\d{2})(T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?'/gi,
    (_, op, day, time) =>
      `${op} datetime'${day}${normalizeTimePart(time)}'`
  );

  // SalesOrderDate eq 2026-09-01  →  … eq datetime'2026-09-01T00:00:00'
  text = text.replace(
    /\b(eq|ne|gt|ge|lt|le)\s+(\d{4}-\d{2}-\d{2})(?!T|\d)(?!\s*')/gi,
    (_, op, day) => `${op} datetime'${day}T00:00:00'`
  );

  // SalesOrderDate eq 2026-09-01T00:00:00Z  →  datetime'…'
  text = text.replace(
    /\b(eq|ne|gt|ge|lt|le)\s+(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)(?!')/gi,
    (_, op, ts) => `${op} datetime'${stripZulu(ts)}'`
  );

  return text;
}

function normalizeTimePart(time) {
  if (!time) return 'T00:00:00';
  return stripZulu(time.startsWith('T') ? time : `T${time}`);
}

function stripZulu(ts) {
  return String(ts).replace(/Z$/i, '');
}

/**
 * Build OData V2 multipart $batch request body (CRLF).
 * @param {string} boundary
 * @param {string[]} relativeGetUrls — e.g. A_SalesOrder?$filter=...
 */
export function buildODataBatchBody(boundary, relativeGetUrls) {
  const chunks = [];
  for (const relativeUrl of relativeGetUrls) {
    chunks.push(
      `--${boundary}`,
      'Content-Type: application/http',
      'Content-Transfer-Encoding: binary',
      '',
      `GET ${relativeUrl} HTTP/1.1`,
      'Accept: application/json',
      '',
      ''
    );
  }
  chunks.push(`--${boundary}--`, '');
  return chunks.join('\r\n');
}

/**
 * Parse OData V2 multipart $batch response into JSON bodies.
 * Throws if any part has a non-2xx status (message has no response body).
 * @param {string} contentType
 * @param {string} body
 * @returns {unknown[]}
 */
export function parseODataBatchResponse(contentType, body) {
  const boundary = extractBoundary(contentType);
  if (!boundary) {
    throw Object.assign(
      new Error('S/4HANA $batch response missing multipart boundary'),
      {
        code: 'S4_API_ERROR',
        statusCode: 502
      }
    );
  }

  const text = typeof body === 'string' ? body : String(body ?? '');
  const delimiter = `--${boundary}`;
  const rawParts = text.split(delimiter).slice(1);
  const results = [];

  for (const raw of rawParts) {
    if (raw.trim() === '--' || raw.trim().startsWith('--')) {
      continue;
    }
    const httpStart = raw.indexOf('HTTP/');
    if (httpStart < 0) {
      continue;
    }
    const httpPart = raw.slice(httpStart);
    const headerEnd = httpPart.indexOf('\r\n\r\n');
    const headerEndLf = httpPart.indexOf('\n\n');
    const splitAt =
      headerEnd >= 0
        ? headerEnd
        : headerEndLf >= 0
          ? headerEndLf
          : -1;
    if (splitAt < 0) {
      continue;
    }
    const headerBlock = httpPart.slice(0, splitAt);
    let payload = httpPart.slice(splitAt + (headerEnd >= 0 ? 4 : 2));
    payload = payload.replace(/\r?\n--$/, '').trim();

    const statusMatch = headerBlock.match(/HTTP\/[\d.]+\s+(\d{3})/);
    const status = statusMatch ? Number(statusMatch[1]) : 0;
    if (status < 200 || status >= 300) {
      const err = new Error(`S/4HANA $batch part failed HTTP ${status}`);
      err.code = 'S4_API_ERROR';
      err.statusCode = status >= 400 && status < 600 ? status : 502;
      throw err;
    }

    if (!payload) {
      results.push(null);
      continue;
    }
    try {
      results.push(JSON.parse(payload));
    } catch {
      const err = new Error('S/4HANA $batch part returned non-JSON');
      err.code = 'S4_API_ERROR';
      err.statusCode = 502;
      throw err;
    }
  }

  return results;
}

/**
 * OData V2 string literal: wrap and escape single quotes.
 * @param {string} value
 */
export function odataStringLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * @param {string} field
 * @param {string[]} values
 */
export function odataInFilter(field, values) {
  return values
    .map((v) => `${field} eq ${odataStringLiteral(v)}`)
    .join(' or ');
}

/**
 * @param {Record<string, string|undefined>} query
 */
export function serializeODataQuery(query) {
  return Object.entries(query || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(
      ([k, v]) =>
        `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`
    )
    .join('&');
}

/**
 * Unwrap OData V2/V4 list payloads.
 * @param {unknown} data
 * @returns {object[]}
 */
export function unwrapODataResults(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.value)) return data.value;
  if (Array.isArray(data.d)) return data.d;
  if (Array.isArray(data.d?.results)) return data.d.results;
  if (data.d && typeof data.d === 'object' && !Array.isArray(data.d)) {
    return [data.d];
  }
  return [];
}

/**
 * Split entity path into service root + entity set name.
 * @param {string} path
 * @returns {{ serviceRootPath: string, entityName: string }}
 */
export function splitEntityPath(path) {
  const normalized = normalizePath(path).replace(/\/$/, '');
  const idx = normalized.lastIndexOf('/');
  if (idx <= 0) {
    const err = new Error(
      `Invalid S/4 OData entity path '${path}'. Expected /sap/opu/odata/sap/SERVICE/EntitySet`
    );
    err.code = 'S4_API_ERROR';
    err.statusCode = 500;
    throw err;
  }
  return {
    serviceRootPath: normalized.slice(0, idx),
    entityName: normalized.slice(idx + 1)
  };
}

/** @internal exported for tests */
export function isProductionRuntime() {
  return (
    Boolean(process.env.VCAP_APPLICATION) ||
    Boolean(process.env.KUBERNETES_SERVICE_HOST) ||
    Boolean(process.env.KYMA_NAMESPACE) ||
    process.env.NODE_ENV === 'production' ||
    process.env.CDS_ENV === 'production'
  );
}

/** @internal exported for tests */
export function assertTrustAllAllowed(destination) {
  if (!isProductionRuntime()) {
    return;
  }
  if (isTrustAllEnabled(destination)) {
    const err = new Error(
      'S/4HANA TrustAll / S4_TRUST_ALL is not allowed in production. ' +
        'Use a destination URL whose hostname matches the TLS certificate.'
    );
    err.code = 'S4_TLS_CONFIG_ERROR';
    err.statusCode = 502;
    throw err;
  }
}

async function postBatch({
  destination,
  serviceRootPath,
  entityName,
  queries,
  timeoutMs
}) {
  const csrf = await getCachedCsrfToken(destination, serviceRootPath, timeoutMs);
  const boundary = `batch_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const relativeUrls = queries.map((query) => {
    const qs = serializeODataQuery(query);
    return qs ? `${entityName}?${qs}` : entityName;
  });
  const body = buildODataBatchBody(boundary, relativeUrls);
  const sapClient = resolveSapClient(destination);

  try {
    const response = await executeHttpRequest(
      destination,
      {
        method: 'POST',
        url: `${serviceRootPath}/$batch`,
        data: body,
        headers: {
          Accept: 'multipart/mixed',
          'Content-Type': `multipart/mixed;boundary=${boundary}`,
          ...(sapClient ? { 'sap-client': String(sapClient) } : {}),
          ...(csrf.token ? { 'x-csrf-token': csrf.token } : {}),
          ...(csrf.cookie ? { Cookie: csrf.cookie } : {})
        },
        timeout: timeoutMs,
        params: sapClient ? { 'sap-client': String(sapClient) } : undefined
      },
      { fetchCsrfToken: false }
    );

    const status = response.status;
    if (status < 200 || status >= 300) {
      const err = new Error(`S/4HANA $batch HTTP ${status}`);
      err.code = 'S4_API_ERROR';
      err.statusCode = status >= 400 && status < 600 ? status : 502;
      throw err;
    }

    const contentType =
      headerValue(response.headers, 'content-type') ||
      headerValue(response.headers, 'Content-Type') ||
      '';
    const data =
      typeof response.data === 'string'
        ? response.data
        : response.data == null
          ? ''
          : String(response.data);
    return parseODataBatchResponse(contentType, data);
  } catch (error) {
    rethrowS4Error(error);
  }
}

const CSRF_CACHE = new Map();
const CSRF_TTL_MS = 10 * 60 * 1000; // 10 minutes

export function resetCsrfTokenCache() {
  CSRF_CACHE.clear();
}

async function getCachedCsrfToken(destination, serviceRootPath, timeoutMs) {
  const destName = destination.name || destination.url || 'default';
  const cacheKey = `${destName}:${serviceRootPath}`;
  const cached = CSRF_CACHE.get(cacheKey);
  const now = Date.now();
  if (cached && now - cached.timestamp < CSRF_TTL_MS && cached.csrf?.token) {
    return cached.csrf;
  }
  const csrf = await fetchCsrfToken(destination, serviceRootPath, timeoutMs);
  if (csrf?.token) {
    CSRF_CACHE.set(cacheKey, { csrf, timestamp: now });
  }
  return csrf;
}

async function fetchCsrfToken(destination, serviceRootPath, timeoutMs) {
  const sapClient = resolveSapClient(destination);
  const headers = {
    'x-csrf-token': 'Fetch',
    Accept: 'application/json',
    ...(sapClient ? { 'sap-client': String(sapClient) } : {})
  };
  const params = sapClient ? { 'sap-client': String(sapClient) } : undefined;

  const tryRequest = async (url, method) => {
    const response = await executeHttpRequest(
      destination,
      {
        method,
        url,
        headers,
        timeout: timeoutMs,
        params
      },
      { fetchCsrfToken: false }
    );
    const token =
      headerValue(response.headers, 'x-csrf-token') ||
      headerValue(response.headers, 'X-CSRF-Token');
    const setCookie = response.headers?.['set-cookie'];
    const cookie = Array.isArray(setCookie)
      ? setCookie.map((c) => String(c).split(';')[0]).join('; ')
      : setCookie
        ? String(setCookie).split(';')[0]
        : undefined;
    return {
      token:
        token && String(token).toLowerCase() !== 'required'
          ? String(token)
          : null,
      cookie
    };
  };

  try {
    let csrf = await tryRequest(`${serviceRootPath}/`, 'head');
    if (!csrf.token) {
      csrf = await tryRequest(serviceRootPath, 'get');
    }
    return csrf;
  } catch {
    return { token: null, cookie: undefined };
  }
}

async function resolveDestination(destinationName) {
  const destination = await getDestination({ destinationName });
  if (!destination) {
    const err = new Error(
      `BTP destination '${destinationName}' was not found. ` +
        `Create an HTTP destination for S/4HANA OData access.`
    );
    err.code = 'S4_DESTINATION_MISSING';
    err.statusCode = 502;
    throw err;
  }

  const baseUrl = String(destination.url || '').replace(/\/$/, '');
  if (!baseUrl) {
    const err = new Error(`Destination '${destinationName}' has no URL.`);
    err.code = 'S4_DESTINATION_MISSING';
    err.statusCode = 502;
    throw err;
  }

  assertTrustAllAllowed(destination);
  return destination;
}

function isTrustAllEnabled(destination) {
  const props = destination?.originalProperties || {};
  return (
    isTrue(props.TrustAll) ||
    isTrue(props.trustAll) ||
    isTrue(process.env.S4_TRUST_ALL) ||
    destination?.isTrustingAllCertificates === true
  );
}

function resolveSapClient(destination) {
  const props = destination?.originalProperties || {};
  return (
    firstNonEmpty(
      props['sap-client'],
      props.sapClient,
      process.env.S4_SAP_CLIENT
    ) || undefined
  );
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') {
    return headers.get(name) || headers.get(name.toLowerCase());
  }
  return headers[name] || headers[name.toLowerCase()];
}

function extractBoundary(contentType) {
  const match = String(contentType || '').match(/boundary="?([^";]+)"?/i);
  return match ? match[1] : null;
}

/** @internal exported for tests */
export function rethrowS4Error(error) {
  if (
    error.code === 'S4_API_ERROR' ||
    error.code === 'S4_CONNECTIVITY_ERROR' ||
    error.code === 'S4_DESTINATION_MISSING' ||
    error.code === 'S4_TLS_CONFIG_ERROR' ||
    error.code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    error.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    error.code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
  ) {
    throw error;
  }

  const causeCode =
    error.cause?.code ||
    error.code ||
    error.cause?.cause?.code ||
    error.rootCause?.code;
  const causeMessage = String(
    error.cause?.message || error.message || causeCode || ''
  );

  if (isConnectivityFailure(causeCode, causeMessage)) {
    const err = new Error(
      `S/4HANA host unreachable (${causeCode || 'network error'}). ` +
        'For local runs, connect to the corporate network/VPN that can reach the destination URL; ' +
        'on BTP use an OnPremise destination with Connectivity + Cloud Connector.'
    );
    err.code = 'S4_CONNECTIVITY_ERROR';
    err.statusCode = 502;
    err.cause = error;
    throw err;
  }

  if (
    causeCode === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    causeCode === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    causeCode === 'DEPTH_ZERO_SELF_SIGNED_CERT'
  ) {
    const err = new Error('S/4HANA TLS certificate validation failed');
    err.code = causeCode;
    err.statusCode = 502;
    err.cause = error;
    throw err;
  }

  const httpStatus = error.response?.status || error.status;
  if (httpStatus && httpStatus >= 400) {
    const err = new Error(`S/4HANA OData HTTP ${httpStatus}`);
    err.code = 'S4_API_ERROR';
    err.statusCode = httpStatus >= 400 && httpStatus < 600 ? httpStatus : 502;
    err.cause = error;
    throw err;
  }

  const err = new Error('S/4HANA request failed');
  err.code = 'S4_API_ERROR';
  err.statusCode = 502;
  err.cause = error;
  throw err;
}

function isConnectivityFailure(code, message) {
  const c = String(code || '');
  if (
    c === 'ETIMEDOUT' ||
    c === 'ECONNREFUSED' ||
    c === 'ENOTFOUND' ||
    c === 'EHOSTUNREACH' ||
    c === 'ENETUNREACH' ||
    c === 'ECONNRESET' ||
    c === 'EAI_AGAIN'
  ) {
    return true;
  }
  return /ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|getaddrinfo|socket hang up|network/i.test(
    String(message || '')
  );
}

function normalizePath(path) {
  if (!path) return '/';
  return path.startsWith('/') ? path : `/${path}`;
}

function assertAllowedODataPath(path) {
  const normalized = normalizePath(String(path || '').trim());
  if (!normalized.startsWith('/sap/opu/odata/')) {
    const err = new Error(
      'S/4 OData path must start with /sap/opu/odata/ (absolute service path on the destination).'
    );
    err.code = 'VALIDATION_ERROR';
    err.statusCode = 400;
    throw err;
  }
  if (normalized.includes('..') || normalized.includes('\\')) {
    const err = new Error('S/4 OData path is invalid.');
    err.code = 'VALIDATION_ERROR';
    err.statusCode = 400;
    throw err;
  }
  return normalized;
}

function normalizeQuery(query) {
  if (!query) {
    return {};
  }
  if (typeof query === 'object' && !Array.isArray(query)) {
    return Object.fromEntries(
      Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '')
    );
  }
  const text = String(query).replace(/^\?/, '').trim();
  if (!text) {
    return {};
  }
  const params = {};
  for (const part of text.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq < 0) {
      params[decodeURIComponent(part)] = '';
      continue;
    }
    const key = decodeURIComponent(part.slice(0, eq));
    const value = decodeURIComponent(part.slice(eq + 1));
    if (key) {
      params[key] = value;
    }
  }
  return params;
}

function isTrue(value) {
  return String(value ?? '').toLowerCase() === 'true';
}
