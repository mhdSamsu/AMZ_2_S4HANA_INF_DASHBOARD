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
  'sap-client'
]);

let shared;

async function getApis() {
  if (!shared) {
    shared = getS4Config()
      .then((config) => ({
        config,
        paymentPostingApi: new S4PaymentPostingApi(config)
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
    entityName: 'A_SalesOrder'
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
    entityName: 'A_CreditMemoRequest'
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
 * @param {import('@sap/cds').Request} req
 * @param {{ entityPath: string, keyField: string, entityName: string }} opts
 */
async function readEntity(req, opts) {
  const { config } = await getApis();
  const keyValue = req.data?.[opts.keyField];
  const isSingle = keyValue != null && String(keyValue) !== '';
  const wantsCount = isCountRequest(req);

  // Collection browse without $filter/$top can time out or be rejected by Gateway.
  // Cap open list reads; keyed reads and filtered calls stay as requested.
  const path = isSingle
    ? `${opts.entityPath}('${escapeODataKey(keyValue)}')`
    : opts.entityPath;

  const query = buildODataQuery(req, {
    isSingle,
    keyField: opts.keyField,
    wantsCount
  });

  if (wantsCount) {
    const count = await fetchEntityCount(config, opts.entityPath, query.$filter);
    LOG.info(`${opts.entityName} $count completed`, {
      count,
      hasFilter: Boolean(query.$filter)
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
    return row || null;
  }

  const rows = unwrapODataResults(payload);
  LOG.info(`${opts.entityName} query completed`, {
    returned: rows.length,
    hasFilter: Boolean(query.$filter),
    hasSelect: Boolean(query.$select),
    top: query.$top || null
  });
  return rows;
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
    applyDefaultTop(fromUrl, ctx);
    return fromUrl;
  }

  const query = { $format: 'json' };
  const select = req.query?.SELECT;
  if (!select) {
    applyDefaultTop(query, ctx);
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

  applyDefaultTop(query, ctx);
  return query;
}

/** Open list without $top can hang Gateway; default a safe page size. */
function applyDefaultTop(query, ctx) {
  if (ctx.isSingle || ctx.wantsCount) return;
  if (query.$top != null && query.$top !== '') return;
  query.$top = '50';
}

function isCountRequest(req) {
  if (req.query?.SELECT?.count === true) return true;
  const httpReq = req.req || req._?.req || req.http?.req;
  const url = String(httpReq?.url || httpReq?.originalUrl || '');
  return /\/\$count(?:\?|$)/.test(url);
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
      return 'substringof'; // not used; callers should send $filter on URL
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

function validationError(message) {
  return Object.assign(new Error(message), {
    statusCode: 400,
    code: 'VALIDATION_ERROR'
  });
}
