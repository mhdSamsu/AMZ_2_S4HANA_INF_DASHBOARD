'use strict';

/**
 * CAP facade: Accelerator Hub–style S/4 OData entity reads + payment RFC.
 *
 * Entity READ forwards $filter / $select / $top / … to destination S425_ODATA
 * (API_SALES_ORDER_SRV / API_CREDIT_MEMO_REQUEST_SRV) and returns rows as-is.
 */
import cds from '@sap/cds';
import { getS4Config } from './s4-config.js';
import { s4ODataGet, unwrapODataResults } from './s4-http.js';
import { S4PaymentPostingApi } from './s4-payment-posting-api.js';
import { S4DeferredTransactionsApi } from './s4-deferred-transactions-api.js';
import { syncDeferredTransactionsToS4 } from '../enrich/sync-deferred-transactions.js';
import {
  buildCurrentDateOnlyFilter,
  formatODataDates,
  mergeWithCurrentDateFilter,
  resolveS4ResponseTimezone
} from './s4-odata-dates.js';
import { validationError, AppError } from '../shared/app-error.js';

const LOG = cds.log('s4hana');

const SALES_ORDER_PATH = '/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder';
const CREDIT_MEMO_PATH =
  '/sap/opu/odata/sap/API_CREDIT_MEMO_REQUEST_SRV/A_CreditMemoRequest';

const ODATA_QUERY_KEYS = new Set([
  '$filter',
  '$select',
  '$top',
  '$skip',
  '$orderby',
  '$expand',
  '$inlinecount',
  '$format',
  '$count',
  'sap-client',
  'timezone',
  'timeZone',
  'currentDateOnly'
]);

let shared;

async function getApis() {
  if (!shared) {
    shared = getS4Config()
      .then((config) => ({
        config,
        paymentPostingApi: new S4PaymentPostingApi(config),
        deferredTransactionsApi: new S4DeferredTransactionsApi(config)
      }))
      .catch((error) => {
        shared = null;
        throw error;
      });
  }
  return shared;
}

/**
 * READ A_SalesOrder — same query options as Accelerator Hub.
 * @param {import('@sap/cds').Request} req
 */
export async function readSalesOrders(req) {
  return readEntity(req, {
    entityPath: SALES_ORDER_PATH,
    keyField: 'SalesOrder',
    entityName: 'A_SalesOrder',
    documentDateField: 'SalesOrderDate'
  });
}

/**
 * READ A_CreditMemoRequest — same query options as Accelerator Hub.
 * @param {import('@sap/cds').Request} req
 */
export async function readCreditMemos(req) {
  return readEntity(req, {
    entityPath: CREDIT_MEMO_PATH,
    keyField: 'CreditMemoRequest',
    entityName: 'A_CreditMemoRequest',
    documentDateField: 'CreditMemoRequestDate'
  });
}

/**
 * @param {{ lookups?: Array<{ allocNmbr?: string, refKey3?: string }> }} params
 */
export async function checkDocumentPosting(params = {}) {
  const lookups = (params.lookups || [])
    .map((row) => ({
      allocNmbr: String(row?.allocNmbr || '').trim(),
      refKey3: String(row?.refKey3 || '').trim()
    }))
    .filter((row) => row.allocNmbr && row.refKey3);

  if (lookups.length === 0) {
    throw validationError(
      'lookups must include at least one item with allocNmbr and refKey3.'
    );
  }

  const { paymentPostingApi, config } = await getApis();
  const details = await paymentPostingApi.checkLookups(lookups);
  const results = details.map((row) => ({
    ...row,
    destination: config.destinationName,
    functionName: config.paymentRfcFunction
  }));

  LOG.info('checkDocumentPosting completed', {
    lookupCount: lookups.length,
    postedCount: results.filter((row) => row.posted).length
  });
  return results;
}

/**
 * Execute ZAMAZON_DEFERRED_TRANSACTIONS RFC (MODE G or P).
 * @param {object} params
 */
export async function executeDeferredTransactions(params = {}) {
  const { deferredTransactionsApi } = await getApis();
  const res = await deferredTransactionsApi.execute(params);
  LOG.info('ZAMAZON_DEFERRED_TRANSACTIONS completed', {
    mode: res.mode,
    recordCount: res.recordCount,
    success: res.success
  });
  return res;
}

/**
 * Convenience getter for deferred transactions (MODE=G).
 * @param {object} params
 */
export async function getDeferredTransactions(params = {}) {
  const { deferredTransactionsApi } = await getApis();
  const rawParams =
    params.parameters ||
    params.PARAMETERS ||
    params.transactionIds ||
    params.transactions ||
    [];
  const res = await deferredTransactionsApi.getDeferredTransactions(rawParams);
  LOG.info('getDeferredTransactions completed', {
    recordCount: res.recordCount,
    success: res.success
  });
  return res;
}

/**
 * Convenience upsert for deferred transactions (MODE=P).
 * @param {object} params
 */
export async function upsertDeferredTransactions(params = {}) {
  const { deferredTransactionsApi } = await getApis();
  const rawData =
    params.data ||
    params.DATA ||
    params.transactions ||
    params.records ||
    [];
  const res = await deferredTransactionsApi.upsertDeferredTransactions(rawData);
  LOG.info('upsertDeferredTransactions completed', {
    recordCount: res.recordCount,
    success: res.success
  });
  return res;
}

export { syncDeferredTransactionsToS4 };


/**
 * @param {import('@sap/cds').Request} req
 * @param {{
 *   entityPath: string,
 *   keyField: string,
 *   entityName: string,
 *   documentDateField: 'SalesOrderDate'|'CreditMemoRequestDate'
 * }} opts
 */
async function readEntity(req, opts) {
  const { config } = await getApis();
  const keyValue = req.data?.[opts.keyField];
  const isSingle = keyValue != null && String(keyValue) !== '';
  // /$count → count only.  ?$count=true → rows + @odata.count (not count-only).
  const countOnly = isCountOnlyRequest(req);
  const includeCount = wantsInlineCount(req);
  const timeZone = resolveResponseTimezone(req);

  const path = isSingle
    ? `${opts.entityPath}('${escapeODataKey(keyValue)}')`
    : opts.entityPath;

  const query = buildODataQuery(req, {
    isSingle,
    keyField: opts.keyField,
    countOnly,
    includeCount
  });

  // Default: only today's SalesOrderDate / CreditMemoRequestDate.
  // Opt out with currentDateOnly=false. Skip for single-key reads.
  if (!isSingle && wantsCurrentDateOnly(req)) {
    const dateFilter = buildCurrentDateOnlyFilter(
      opts.documentDateField,
      timeZone
    );
    query.$filter = mergeWithCurrentDateFilter(query.$filter, dateFilter);
  }

  if (countOnly) {
    const count = await fetchEntityCount(config, opts.entityPath, query.$filter);
    LOG.info(`${opts.entityName} $count completed`, {
      count,
      hasFilter: Boolean(query.$filter),
      currentDateOnly: !isSingle && wantsCurrentDateOnly(req)
    });
    // CAP OData adapter reads result.$count for /$count (not a bare number).
    return { $count: count };
  }

  const payload = await s4ODataGet({
    destinationName: config.destinationName,
    path,
    query,
    timeoutMs: config.requestTimeoutMs
  });

  if (isSingle) {
    const rows = unwrapODataResults(payload);
    const row = rows[0] || unwrapSingle(payload);
    LOG.info(`${opts.entityName} read by key`, {
      key: String(keyValue),
      found: Boolean(row)
    });
    return row ? formatODataDates(row, timeZone) : null;
  }

  const rows = unwrapODataResults(payload);
  if (includeCount) {
    const inline = readInlineCount(payload);
    rows.$count = inline != null ? inline : rows.length;
  }

  const formatted = formatODataDates(rows, timeZone);

  LOG.info(`${opts.entityName} query completed`, {
    returned: Array.isArray(formatted) ? formatted.length : 0,
    hasFilter: Boolean(query.$filter),
    hasSelect: Boolean(query.$select),
    top: query.$top || null,
    count: includeCount ? rows.$count : undefined,
    timeZone,
    currentDateOnly: wantsCurrentDateOnly(req)
  });
  return formatted;
}

/**
 * Prefer raw Accelerator Hub–style query options from the HTTP URL;
 * fall back to a minimal CQN → OData mapping.
 *
 * @param {import('@sap/cds').Request} req
 * @param {{ isSingle: boolean, keyField: string }} ctx
 */
function buildODataQuery(req, ctx) {
  const fromUrl = odataQueryFromHttp(req);
  if (Object.keys(fromUrl).length > 0) {
    // Key is already in the path for single reads; drop redundant filter.
    if (ctx.isSingle) {
      delete fromUrl.$filter;
    }
    if (!fromUrl.$format) {
      fromUrl.$format = 'json';
    }
    // CAP/OData V4 $count=true → S/4 V2 $inlinecount=allpages (keep rows).
    if (fromUrl.$count != null) {
      delete fromUrl.$count;
      if (ctx.includeCount && !ctx.countOnly) {
        fromUrl.$inlinecount = 'allpages';
      }
    } else if (ctx.includeCount && !ctx.countOnly) {
      fromUrl.$inlinecount = 'allpages';
    }
    applyDefaultTop(fromUrl, ctx);
    // Custom CAP query options — not forwarded to S/4 Gateway.
    delete fromUrl.timezone;
    delete fromUrl.timeZone;
    delete fromUrl.currentDateOnly;
    return fromUrl;
  }

  const query = { $format: 'json' };
  const select = req.query?.SELECT;
  if (!select) {
    applyDefaultTop(query, ctx);
    if (ctx.includeCount && !ctx.countOnly) {
      query.$inlinecount = 'allpages';
    }
    return query;
  }

  const columns = select.columns;
  if (Array.isArray(columns) && columns.length > 0 && columns[0] !== '*') {
    const names = columns
      .map((col) => {
        if (typeof col === 'string') return col;
        if (col?.ref) return col.ref.join('/');
        if (col?.as) return col.as;
        return null;
      })
      .filter(Boolean);
    // Avoid forwarding CAP's full-entity $select (every modeled column) —
    // let S/4 return defaults unless the caller narrowed columns via URL.
    // URL $select from odataQueryFromHttp is preferred (handled above).
    if (names.length > 0 && names.length <= 12) {
      query.$select = names.join(',');
    }
  }

  if (!ctx.isSingle && select.where) {
    const filter = cqnWhereToODataFilter(select.where);
    if (filter) {
      query.$filter = filter;
    }
  }

  if (select.limit?.rows != null) {
    query.$top = String(select.limit.rows.val ?? select.limit.rows);
  }
  if (select.limit?.offset != null) {
    query.$skip = String(select.limit.offset.val ?? select.limit.offset);
  }

  if (Array.isArray(select.orderBy) && select.orderBy.length > 0) {
    query.$orderby = select.orderBy
      .map((ord) => {
        const field = ord.ref ? ord.ref.join('/') : null;
        if (!field) return null;
        return ord.sort === 'desc' ? `${field} desc` : field;
      })
      .filter(Boolean)
      .join(',');
  }

  if (ctx.includeCount && !ctx.countOnly) {
    query.$inlinecount = 'allpages';
  }

  applyDefaultTop(query, ctx);
  return query;
}

/** Open list without $top can hang Gateway; default a safe page size. */
function applyDefaultTop(query, ctx) {
  if (ctx.isSingle || ctx.countOnly) return;
  if (query.$top != null && query.$top !== '') return;
  query.$top = '50';
}

/** GET …/EntitySet/$count — return count only. */
function isCountOnlyRequest(req) {
  const httpReq = req.req || req._?.req || req.http?.req;
  const url = String(httpReq?.url || httpReq?.originalUrl || '');
  return /\/\$count(?:\?|$)/.test(url);
}

/** ?$count=true (or SELECT.count) — include @odata.count with the page of rows. */
function wantsInlineCount(req) {
  if (req.query?.SELECT?.count === true) return true;
  const fromUrl = odataQueryFromHttp(req);
  const flag = String(fromUrl.$count || '').toLowerCase();
  return flag === 'true' || flag === '1';
}

function resolveResponseTimezone(req) {
  const fromUrl = odataQueryFromHttp(req);
  return resolveS4ResponseTimezone(fromUrl.timezone || fromUrl.timeZone);
}

/**
 * Default true — restrict list/count to today's SalesOrderDate /
 * CreditMemoRequestDate. Pass currentDateOnly=false to disable.
 */
function wantsCurrentDateOnly(req) {
  const fromUrl = odataQueryFromHttp(req);
  const flag = String(fromUrl.currentDateOnly ?? 'true').toLowerCase();
  return flag !== 'false' && flag !== '0' && flag !== 'no';
}

/**
 * Prefer $inlinecount (filter-aware on SAP Gateway). Fall back to /$count.
 * @param {object} config
 * @param {string} entityPath
 * @param {string|undefined} filter
 */
async function fetchEntityCount(config, entityPath, filter) {
  const shared = {
    destinationName: config.destinationName,
    timeoutMs: config.requestTimeoutMs
  };

  try {
    const payload = await s4ODataGet({
      ...shared,
      path: entityPath,
      query: {
        $format: 'json',
        $top: '0',
        $inlinecount: 'allpages',
        ...(filter ? { $filter: filter } : {})
      }
    });
    const inline = readInlineCount(payload);
    if (inline != null) {
      return inline;
    }
  } catch {
    // Fall through to /$count
  }

  const payload = await s4ODataGet({
    ...shared,
    path: `${entityPath}/$count`,
    query: filter ? { $filter: filter } : {}
  });
  return parseCountPayload(payload);
}

function readInlineCount(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const raw =
    payload.d?.__count ??
    payload['@odata.count'] ??
    payload['odata.count'] ??
    null;
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function parseCountPayload(payload) {
  if (typeof payload === 'number' && Number.isFinite(payload)) {
    return payload;
  }
  if (typeof payload === 'string' && /^\d+$/.test(payload.trim())) {
    return Number(payload.trim());
  }
  if (payload && typeof payload === 'object') {
    if (typeof payload.d === 'number') return payload.d;
    if (typeof payload.d === 'string' && /^\d+$/.test(payload.d)) {
      return Number(payload.d);
    }
  }
  return Number(payload) || 0;
}

function odataQueryFromHttp(req) {
  const httpReq = req.req || req._?.req || req.http?.req;
  const url = httpReq?.url || httpReq?.originalUrl || '';
  const qIdx = String(url).indexOf('?');
  if (qIdx < 0) {
    return {};
  }
  const params = new URLSearchParams(String(url).slice(qIdx + 1));
  const out = {};
  for (const [key, value] of params.entries()) {
    if (ODATA_QUERY_KEYS.has(key) && value !== '') {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Minimal CQN where → OData V2 $filter (eq / ne / and / or / comparisons).
 * @param {unknown[]} where
 */
function cqnWhereToODataFilter(where) {
  if (!Array.isArray(where) || where.length === 0) {
    return null;
  }
  const parts = [];
  let i = 0;
  while (i < where.length) {
    const token = where[i];
    if (token === 'and' || token === 'or') {
      parts.push(token);
      i += 1;
      continue;
    }
    if (token === 'not' || token === 'xpr' || token === '(' || token === ')') {
      // Unsupported / grouping — skip structural tokens we cannot map safely
      i += 1;
      continue;
    }
    if (Array.isArray(token)) {
      const nested = cqnWhereToODataFilter(token);
      if (nested) parts.push(`(${nested})`);
      i += 1;
      continue;
    }
    if (token?.ref && i + 2 < where.length) {
      const field = token.ref.join('/');
      const op = where[i + 1];
      const rhs = where[i + 2];
      const odataOp = mapOperator(op);
      if (odataOp) {
        parts.push(`${field} ${odataOp} ${literal(rhs)}`);
      }
      i += 3;
      continue;
    }
    i += 1;
  }
  return parts.length > 0 ? parts.join(' ') : null;
}

function mapOperator(op) {
  switch (op) {
    case '=':
      return 'eq';
    case '!=':
    case '<>':
      return 'ne';
    case '>':
      return 'gt';
    case '>=':
      return 'ge';
    case '<':
      return 'lt';
    case '<=':
      return 'le';
    case 'like':
      return null; // OData functions (substringof) cannot be mapped as infix comparison operators
    default:
      return null;
  }
}

function literal(node) {
  if (node == null) return 'null';
  if (typeof node === 'object' && 'val' in node) {
    const v = node.val;
    if (v == null) return 'null';
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    return `'${String(v).replace(/'/g, "''")}'`;
  }
  if (typeof node === 'number' || typeof node === 'boolean') return String(node);
  return `'${String(node).replace(/'/g, "''")}'`;
}

function unwrapSingle(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.d && typeof payload.d === 'object' && !Array.isArray(payload.d)) {
    return payload.d;
  }
  if (!Array.isArray(payload) && payload.SalesOrder != null) {
    return payload;
  }
  if (!Array.isArray(payload) && payload.CreditMemoRequest != null) {
    return payload;
  }
  return null;
}

function escapeODataKey(value) {
  return String(value).replace(/'/g, "''");
}
