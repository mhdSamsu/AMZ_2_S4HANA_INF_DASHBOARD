'use strict';

/**
 * Amazon Credit Memo Request KPI aggregation for the UI5 analytics dashboard.
 * Pages A_CreditMemoRequest via S425_ODATA and sums TotalNetAmount client-side.
 * Defaults to a single calendar day (America/Los_Angeles today).
 */
import cds from '@sap/cds';
import { getS4Config } from './s4-config.js';
import { s4ODataGet, unwrapODataResults } from './s4-http.js';
import { resolveCalendarDate } from './s4-sales-order-kpis.js';

const LOG = cds.log('s4hana-cm-kpi');

const CREDIT_MEMO_PATH =
  '/sap/opu/odata/sap/API_CREDIT_MEMO_REQUEST_SRV/A_CreditMemoRequest';
const PAGE_SIZE = 500;
const MAX_PAGES = 40;

const DEFAULT_CREATED_BY = 'INF_AMZN_QS4';
const DEFAULT_SOLD_TO = '1222689';
const BILLING_BLOCK_REASON = '02';
const OPEN_PROCESS_STATUS = 'A';
const COMPLETED_PROCESS_STATUS = 'C';

/**
 * @param {{
 *   soldToParty?: string,
 *   createdByUser?: string,
 *   calendarDate?: string
 * }} params
 */
export async function getAmazonCreditMemoKpis(params = {}) {
  const soldToParty = String(params.soldToParty || DEFAULT_SOLD_TO).trim() || DEFAULT_SOLD_TO;
  const createdByUser =
    String(params.createdByUser || DEFAULT_CREATED_BY).trim() || DEFAULT_CREATED_BY;
  const calendarDate = resolveCalendarDate(params.calendarDate);

  const dayLiteral = `datetime'${calendarDate}T00:00:00'`;
  const baseFilter =
    `CreditMemoRequestDate eq ${dayLiteral}` +
    ` and CreditMemoRequestType eq 'ZCR'` +
    ` and SoldToParty eq '${escapeLiteral(soldToParty)}'` +
    ` and CreatedByUser eq '${escapeLiteral(createdByUser)}'` +
    ` and CustomerPurchaseOrderType eq 'AMZ'`;

  const config = await getS4Config();
  const rows = await fetchAllCreditMemoKpiRows(config, baseFilter);
  return buildAmazonCreditMemoDashboard(rows, {
    soldToParty,
    createdByUser,
    calendarDate
  });
}

/**
 * @param {Array<object>} rows
 * @param {{ soldToParty: string, createdByUser: string, calendarDate: string }} meta
 */
export function buildAmazonCreditMemoDashboard(rows, meta) {
  const all = emptySlice();
  const completed = emptySlice();
  const billingBlocked = emptySlice();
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

    if (String(row.HeaderBillingBlockReason || '') === BILLING_BLOCK_REASON) {
      billingBlocked.count += 1;
      billingBlocked.totalAmount += amount;
      billingBlocked.currency = currency;
    }

    if (String(row.OverallSDProcessStatus || '') === OPEN_PROCESS_STATUS) {
      open.count += 1;
      open.totalAmount += amount;
      open.currency = currency;
    }
  }

  LOG.info('getAmazonCreditMemoKpis completed', {
    soldToParty: meta.soldToParty,
    createdByUser: meta.createdByUser,
    calendarDate: meta.calendarDate,
    allCount: all.count,
    completedCount: completed.count,
    billingBlockedCount: billingBlocked.count,
    openCount: open.count
  });

  return {
    allCreditMemos: roundSlice(all),
    completedCreditMemos: roundSlice(completed),
    billingBlocked: roundSlice(billingBlocked),
    openCreditMemos: roundSlice(open),
    asOf: new Date().toISOString(),
    calendarDate: meta.calendarDate,
    soldToParty: meta.soldToParty,
    createdByUser: meta.createdByUser,
    filterDescription:
      `CalendarDate(CreditMemoRequestDate)='${meta.calendarDate}', ` +
      `CreditMemoRequestType='ZCR', CreatedByUser='${meta.createdByUser}', ` +
      `CustomerPurchaseOrderType='AMZ', SoldToParty='${meta.soldToParty}'`
  };
}

/**
 * @param {object} config
 * @param {string} filter
 */
async function fetchAllCreditMemoKpiRows(config, filter) {
  const rows = [];
  let skip = 0;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const payload = await s4ODataGet({
      destinationName: config.destinationName,
      path: CREDIT_MEMO_PATH,
      query: {
        $format: 'json',
        $select:
          'CreditMemoRequest,TotalNetAmount,TransactionCurrency,HeaderBillingBlockReason,OverallSDProcessStatus',
        $filter: filter,
        $top: String(PAGE_SIZE),
        $skip: String(skip),
        $orderby: 'CreditMemoRequest'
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
