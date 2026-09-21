'use strict';

/**
 * Amazon Sales Order KPI aggregation for the UI5 analytics dashboard.
 * Pages A_SalesOrder via S425_ODATA and sums TotalNetAmount client-side.
 * Defaults to a single calendar day (America/Los_Angeles today).
 */
import cds from '@sap/cds';
import { getS4Config } from './s4-config.js';
import { s4ODataGet, unwrapODataResults } from './s4-http.js';
import {
  DEFAULT_S4_RESPONSE_TIMEZONE,
  todayInTimezone
} from './s4-odata-dates.js';

const LOG = cds.log('s4hana-kpi');

const SALES_ORDER_PATH = '/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder';
const PAGE_SIZE = 500;
const MAX_PAGES = 40; // safety cap (~20k rows)

const DEFAULT_CREATED_BY = 'INF_AMZN_QS4';
const DEFAULT_SOLD_TO = '1222689';
const DELIVERY_BLOCK_REASON = '62';
const OPEN_PROCESS_STATUS = 'A';
const COMPLETED_PROCESS_STATUS = 'C';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * @param {{
 *   soldToParty?: string,
 *   createdByUser?: string,
 *   calendarDate?: string
 * }} params
 */
export async function getAmazonSalesOrderKpis(params = {}) {
  const soldToParty = String(params.soldToParty || DEFAULT_SOLD_TO).trim() || DEFAULT_SOLD_TO;
  const createdByUser =
    String(params.createdByUser || DEFAULT_CREATED_BY).trim() || DEFAULT_CREATED_BY;
  const calendarDate = resolveCalendarDate(params.calendarDate);

  const dayLiteral = `datetime'${calendarDate}T00:00:00'`;
  const baseFilter =
    `CreatedByUser eq '${escapeLiteral(createdByUser)}'` +
    ` and CustomerPurchaseOrderType eq 'AMZ'` +
    ` and SalesOrderType eq 'SO'` +
    ` and SoldToParty eq '${escapeLiteral(soldToParty)}'` +
    ` and SalesOrderDate eq ${dayLiteral}`;

  const config = await getS4Config();
  const rows = await fetchAllSalesOrderKpiRows(config, baseFilter);
  return buildAmazonSalesOrderDashboard(rows, {
    soldToParty,
    createdByUser,
    calendarDate
  });
}

/**
 * Pure aggregation used by the dashboard KPI endpoint (and unit tests).
 *
 * @param {Array<object>} rows
 * @param {{ soldToParty: string, createdByUser: string, calendarDate: string }} meta
 */
export function buildAmazonSalesOrderDashboard(rows, meta) {
  const all = emptySlice();
  const completed = emptySlice();
  const blocked = emptySlice();
  const open = emptySlice();

  for (const row of rows) {
    const amount = toNumber(row.TotalNetAmount);
    const currency = String(row.TransactionCurrency || all.currency || 'USD');

    all.count += 1;
    all.totalAmount += amount;
    all.currency = currency;

    if (String(row.OverallSDProcessStatus || '') === COMPLETED_PROCESS_STATUS) {
      completed.count += 1;
      completed.totalAmount += amount;
      completed.currency = currency;
    }

    if (String(row.DeliveryBlockReason || '') === DELIVERY_BLOCK_REASON) {
      blocked.count += 1;
      blocked.totalAmount += amount;
      blocked.currency = currency;
    }

    if (String(row.OverallSDProcessStatus || '') === OPEN_PROCESS_STATUS) {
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

  return {
    allOrders: roundSlice(all),
    completedOrders: roundSlice(completed),
    deliveryBlocked: roundSlice(blocked),
    openOrders: roundSlice(open),
    asOf: new Date().toISOString(),
    calendarDate: meta.calendarDate,
    soldToParty: meta.soldToParty,
    createdByUser: meta.createdByUser,
    filterDescription:
      `CalendarDate(SalesOrderDate)='${meta.calendarDate}', CreatedByUser='${meta.createdByUser}', ` +
      `CustomerPurchaseOrderType='AMZ', SalesOrderType='SO', SoldToParty='${meta.soldToParty}'`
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

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const payload = await s4ODataGet({
      destinationName: config.destinationName,
      path: SALES_ORDER_PATH,
      query: {
        $format: 'json',
        $select:
          'SalesOrder,TotalNetAmount,TransactionCurrency,DeliveryBlockReason,OverallSDProcessStatus',
        $filter: filter,
        $top: String(PAGE_SIZE),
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
    if (batch.length < PAGE_SIZE) {
      break;
    }
    skip += PAGE_SIZE;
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
