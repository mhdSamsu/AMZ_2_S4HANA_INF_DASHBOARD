'use strict';

/**
 * Amazon Sales Order KPI aggregation for the UI5 analytics dashboard.
 * Pages A_SalesOrder via S425_ODATA and sums TotalNetAmount client-side.
 * Defaults to a single calendar day (America/Los_Angeles today).
 */
import cds from '@sap/cds';
import {
  getS4Config,
  resolveCreatedByUser,
  resolveSoldToParty,
  DEFAULT_CREATED_BY,
  DEFAULT_SOLD_TO as CFG_SOLD_TO
} from './s4-config.js';
import { s4ODataGet, unwrapODataResults } from './s4-http.js';
import {
  DEFAULT_S4_RESPONSE_TIMEZONE,
  todayInTimezone
} from './s4-odata-dates.js';

const LOG = cds.log('s4hana-kpi');

export const SALES_ORDER_PATH =
  process.env.S4_SALES_ORDER_PATH || '/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder';
export const PAGE_SIZE = Number(process.env.S4_KPI_PAGE_SIZE || process.env.S4_PAGE_SIZE || 500);
export const MAX_PAGES = Number(process.env.S4_KPI_MAX_PAGES || process.env.S4_MAX_PAGES || 40);

export const DEFAULT_SOLD_TO =
  process.env.S4_DEFAULT_SOLD_TO || process.env.S4_SOLD_TO_PARTY || CFG_SOLD_TO || '1222689';
export const DELIVERY_BLOCK_REASON = process.env.S4_DELIVERY_BLOCK_REASON || '62';
export const OPEN_PROCESS_STATUS = process.env.S4_OPEN_PROCESS_STATUS || 'A';
export const COMPLETED_PROCESS_STATUS = process.env.S4_COMPLETED_PROCESS_STATUS || 'C';
export const SALES_ORDER_TYPE = process.env.S4_SALES_ORDER_TYPE || 'SO';
export const CUSTOMER_PO_TYPE = process.env.S4_CUSTOMER_PO_TYPE || process.env.S4_PO_TYPE || 'AMZ';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * @param {{
 *   soldToParty?: string,
 *   createdByUser?: string,
 *   calendarDate?: string,
 *   customerPoType?: string,
 *   salesOrderType?: string
 * }} params
 */
export async function getAmazonSalesOrderKpis(params = {}) {
  const config = await getS4Config();
  const calendarDate = resolveCalendarDate(params.calendarDate);

  const isSoldToExplicit = params.soldToParty !== undefined && params.soldToParty !== null;
  const isSoldToRemoved = isSoldToExplicit && (String(params.soldToParty).trim() === '' || String(params.soldToParty).trim() === 'NONE' || String(params.soldToParty).trim() === '*');
  const soldToParty = isSoldToRemoved
    ? ''
    : (isSoldToExplicit ? String(params.soldToParty).trim() : await resolveSoldToParty());

  const isCreatedByExplicit = params.createdByUser !== undefined && params.createdByUser !== null;
  const isCreatedByRemoved = isCreatedByExplicit && (String(params.createdByUser).trim() === '' || String(params.createdByUser).trim() === 'NONE' || String(params.createdByUser).trim() === '*');
  const createdByUser = isCreatedByRemoved
    ? ''
    : (isCreatedByExplicit ? String(params.createdByUser).trim() : await resolveCreatedByUser());

  const isPoTypeExplicit = params.customerPoType !== undefined && params.customerPoType !== null;
  const isPoTypeRemoved = isPoTypeExplicit && (String(params.customerPoType).trim() === '' || String(params.customerPoType).trim() === 'NONE' || String(params.customerPoType).trim() === '*');
  const customerPoType = isPoTypeRemoved
    ? ''
    : (isPoTypeExplicit ? String(params.customerPoType).trim() : (config.customerPoType || CUSTOMER_PO_TYPE));

  const isSoTypeExplicit = params.salesOrderType !== undefined && params.salesOrderType !== null;
  const isSoTypeRemoved = isSoTypeExplicit && (String(params.salesOrderType).trim() === '' || String(params.salesOrderType).trim() === 'NONE' || String(params.salesOrderType).trim() === '*');
  const salesOrderType = isSoTypeRemoved
    ? ''
    : (isSoTypeExplicit ? String(params.salesOrderType).trim() : (config.salesOrderType || SALES_ORDER_TYPE));

  const dayLiteral = `datetime'${calendarDate}T00:00:00'`;
  const filterClauses = [];

  if (createdByUser) {
    filterClauses.push(`CreatedByUser eq '${escapeLiteral(createdByUser)}'`);
  }
  if (customerPoType) {
    filterClauses.push(`CustomerPurchaseOrderType eq '${escapeLiteral(customerPoType)}'`);
  }
  if (salesOrderType) {
    filterClauses.push(`SalesOrderType eq '${escapeLiteral(salesOrderType)}'`);
  }
  if (soldToParty) {
    filterClauses.push(`SoldToParty eq '${escapeLiteral(soldToParty)}'`);
  }
  filterClauses.push(`SalesOrderDate eq ${dayLiteral}`);

  const baseFilter = filterClauses.join(' and ');
  const rows = await fetchAllSalesOrderKpiRows(config, baseFilter);
  return buildAmazonSalesOrderDashboard(rows, {
    soldToParty,
    createdByUser,
    calendarDate,
    customerPoType,
    salesOrderType
  }, config);
}

/**
 * Pure aggregation used by the dashboard KPI endpoint (and unit tests).
 *
 * @param {Array<object>} rows
 * @param {{ soldToParty: string, createdByUser: string, calendarDate: string, customerPoType?: string, salesOrderType?: string }} meta
 * @param {object} [config]
 */
export function buildAmazonSalesOrderDashboard(rows, meta, config = null) {
  const all = emptySlice();
  const completed = emptySlice();
  const blocked = emptySlice();
  const open = emptySlice();

  const completedStatus = config?.completedProcessStatus || process.env.S4_COMPLETED_PROCESS_STATUS || COMPLETED_PROCESS_STATUS;
  const deliveryBlock = config?.deliveryBlockReason || process.env.S4_DELIVERY_BLOCK_REASON || DELIVERY_BLOCK_REASON;
  const openStatus = config?.openProcessStatus || process.env.S4_OPEN_PROCESS_STATUS || OPEN_PROCESS_STATUS;
  const poType = meta?.customerPoType !== undefined ? meta.customerPoType : (config?.customerPoType || CUSTOMER_PO_TYPE);
  const soType = meta?.salesOrderType !== undefined ? meta.salesOrderType : (config?.salesOrderType || SALES_ORDER_TYPE);

  for (const row of rows) {
    const amount = toNumber(row.TotalNetAmount);
    const currency = String(row.TransactionCurrency || all.currency || 'USD');

    all.count += 1;
    all.totalAmount += amount;
    all.currency = currency;

    if (String(row.OverallSDProcessStatus || '') === completedStatus) {
      completed.count += 1;
      completed.totalAmount += amount;
      completed.currency = currency;
    }

    if (String(row.DeliveryBlockReason || '') === deliveryBlock) {
      blocked.count += 1;
      blocked.totalAmount += amount;
      blocked.currency = currency;
    }

    if (String(row.OverallSDProcessStatus || '') === openStatus) {
      open.count += 1;
      open.totalAmount += amount;
      open.currency = currency;
    }
  }

  LOG.info('getAmazonSalesOrderKpis completed', {
    soldToParty: meta.soldToParty,
    createdByUser: meta.createdByUser,
    calendarDate: meta.calendarDate,
    allCount: all.count,
    completedCount: completed.count,
    blockedCount: blocked.count,
    openCount: open.count
  });

  const filterDescParts = [`CalendarDate(SalesOrderDate)='${meta.calendarDate}'`];
  if (meta.createdByUser) {
    filterDescParts.push(`CreatedByUser='${meta.createdByUser}'`);
  }
  if (poType) {
    filterDescParts.push(`CustomerPurchaseOrderType='${poType}'`);
  }
  if (soType) {
    filterDescParts.push(`SalesOrderType='${soType}'`);
  }
  if (meta.soldToParty) {
    filterDescParts.push(`SoldToParty='${meta.soldToParty}'`);
  }

  return {
    allOrders: roundSlice(all),
    completedOrders: roundSlice(completed),
    deliveryBlocked: roundSlice(blocked),
    openOrders: roundSlice(open),
    asOf: new Date().toISOString(),
    calendarDate: meta.calendarDate,
    soldToParty: meta.soldToParty,
    createdByUser: meta.createdByUser,
    filterDescription: filterDescParts.join(', ')
  };
}

/**
 * @param {unknown} raw
 * @returns {string} YYYY-MM-DD
 */
export function resolveCalendarDate(raw) {
  const value = String(raw || '').trim();
  if (DATE_RE.test(value)) {
    return value;
  }
  return todayInTimezone(DEFAULT_S4_RESPONSE_TIMEZONE);
}

/**
 * @param {object} config
 * @param {string} filter
 */
async function fetchAllSalesOrderKpiRows(config, filter) {
  const rows = [];
  let skip = 0;
  const pageSize = Number(config?.kpiPageSize || process.env.S4_KPI_PAGE_SIZE || process.env.S4_PAGE_SIZE || PAGE_SIZE);
  const maxPages = Number(config?.kpiMaxPages || process.env.S4_KPI_MAX_PAGES || process.env.S4_MAX_PAGES || MAX_PAGES);
  const path = config?.salesOrderPath || process.env.S4_SALES_ORDER_PATH || SALES_ORDER_PATH;

  for (let page = 0; page < maxPages; page += 1) {
    const payload = await s4ODataGet({
      destinationName: config.destinationName,
      path,
      query: {
        $format: 'json',
        $select:
          'SalesOrder,TotalNetAmount,TransactionCurrency,DeliveryBlockReason,OverallSDProcessStatus',
        $filter: filter,
        $top: String(pageSize),
        $skip: String(skip),
        $orderby: 'SalesOrder'
      },
      timeoutMs: config.requestTimeoutMs
    });

    const batch = unwrapODataResults(payload);
    if (!batch.length) {
      break;
    }
    rows.push(...batch);
    if (batch.length < pageSize) {
      break;
    }
    skip += pageSize;
  }

  return rows;
}

function emptySlice() {
  return { count: 0, totalAmount: 0, currency: 'USD' };
}

function roundSlice(slice) {
  return {
    count: slice.count,
    totalAmount: Number(slice.totalAmount.toFixed(3)),
    currency: slice.currency || 'USD'
  };
}

function toNumber(value) {
  if (value == null || value === '') return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function escapeLiteral(value) {
  return String(value).replace(/'/g, "''");
}
