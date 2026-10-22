'use strict';

/**
 * Amazon Credit Memo Request KPI aggregation for the UI5 analytics dashboard.
 * Pages A_CreditMemoRequest via S425_ODATA and sums TotalNetAmount client-side.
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
import { resolveCalendarDate } from './s4-sales-order-kpis.js';

const LOG = cds.log('s4hana-cm-kpi');

export const CREDIT_MEMO_PATH =
  process.env.S4_CREDIT_MEMO_PATH || '/sap/opu/odata/sap/API_CREDIT_MEMO_REQUEST_SRV/A_CreditMemoRequest';
export const PAGE_SIZE = Number(process.env.S4_KPI_PAGE_SIZE || process.env.S4_PAGE_SIZE || 500);
export const MAX_PAGES = Number(process.env.S4_KPI_MAX_PAGES || process.env.S4_MAX_PAGES || 40);

export const DEFAULT_SOLD_TO =
  process.env.S4_DEFAULT_SOLD_TO || process.env.S4_SOLD_TO_PARTY || CFG_SOLD_TO || '1222689';
export const BILLING_BLOCK_REASON = process.env.S4_BILLING_BLOCK_REASON || '02';
export const OPEN_PROCESS_STATUS = process.env.S4_OPEN_PROCESS_STATUS || 'A';
export const COMPLETED_PROCESS_STATUS = process.env.S4_COMPLETED_PROCESS_STATUS || 'C';
export const CREDIT_MEMO_TYPE =
  process.env.S4_CREDIT_MEMO_REQUEST_TYPE || process.env.S4_CREDIT_MEMO_TYPE || 'ZCR';
export const CUSTOMER_PO_TYPE =
  process.env.S4_CUSTOMER_PO_TYPE || process.env.S4_PO_TYPE || 'AMZ';

/**
 * @param {{
 *   soldToParty?: string,
 *   createdByUser?: string,
 *   calendarDate?: string,
 *   creditMemoType?: string,
 *   customerPoType?: string
 * }} params
 */
export async function getAmazonCreditMemoKpis(params = {}) {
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

  const isCmTypeExplicit = params.creditMemoType !== undefined && params.creditMemoType !== null;
  const isCmTypeRemoved = isCmTypeExplicit && (String(params.creditMemoType).trim() === '' || String(params.creditMemoType).trim() === 'NONE' || String(params.creditMemoType).trim() === '*');
  const creditMemoType = isCmTypeRemoved
    ? ''
    : (isCmTypeExplicit ? String(params.creditMemoType).trim() : (config.creditMemoType || CREDIT_MEMO_TYPE));

  const isPoTypeExplicit = params.customerPoType !== undefined && params.customerPoType !== null;
  const isPoTypeRemoved = isPoTypeExplicit && (String(params.customerPoType).trim() === '' || String(params.customerPoType).trim() === 'NONE' || String(params.customerPoType).trim() === '*');
  const customerPoType = isPoTypeRemoved
    ? ''
    : (isPoTypeExplicit ? String(params.customerPoType).trim() : (config.customerPoType || CUSTOMER_PO_TYPE));

  const dayLiteral = `datetime'${calendarDate}T00:00:00'`;
  const filterClauses = [`CreditMemoRequestDate eq ${dayLiteral}`];

  if (creditMemoType) {
    filterClauses.push(`CreditMemoRequestType eq '${escapeLiteral(creditMemoType)}'`);
  }
  if (soldToParty) {
    filterClauses.push(`SoldToParty eq '${escapeLiteral(soldToParty)}'`);
  }
  if (createdByUser) {
    filterClauses.push(`CreatedByUser eq '${escapeLiteral(createdByUser)}'`);
  }
  if (customerPoType) {
    filterClauses.push(`CustomerPurchaseOrderType eq '${escapeLiteral(customerPoType)}'`);
  }

  const baseFilter = filterClauses.join(' and ');
  const rows = await fetchAllCreditMemoKpiRows(config, baseFilter);
  return buildAmazonCreditMemoDashboard(rows, {
    soldToParty,
    createdByUser,
    calendarDate,
    creditMemoType,
    customerPoType
  }, config);
}

/**
 * @param {Array<object>} rows
 * @param {{ soldToParty: string, createdByUser: string, calendarDate: string, creditMemoType?: string, customerPoType?: string }} meta
 * @param {object} [config]
 */
export function buildAmazonCreditMemoDashboard(rows, meta, config = null) {
  const all = emptySlice();
  const completed = emptySlice();
  const billingBlocked = emptySlice();
  const open = emptySlice();

  const completedStatus = config?.completedProcessStatus || process.env.S4_COMPLETED_PROCESS_STATUS || COMPLETED_PROCESS_STATUS;
  const billingBlock = config?.billingBlockReason || process.env.S4_BILLING_BLOCK_REASON || BILLING_BLOCK_REASON;
  const openStatus = config?.openProcessStatus || process.env.S4_OPEN_PROCESS_STATUS || OPEN_PROCESS_STATUS;
  const cmType = meta?.creditMemoType !== undefined ? meta.creditMemoType : (config?.creditMemoType || CREDIT_MEMO_TYPE);
  const poType = meta?.customerPoType !== undefined ? meta.customerPoType : (config?.customerPoType || CUSTOMER_PO_TYPE);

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

    if (String(row.HeaderBillingBlockReason || '') === billingBlock) {
      billingBlocked.count += 1;
      billingBlocked.totalAmount += amount;
      billingBlocked.currency = currency;
    }

    if (String(row.OverallSDProcessStatus || '') === openStatus) {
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

  const filterDescParts = [`CalendarDate(CreditMemoRequestDate)='${meta.calendarDate}'`];
  if (cmType) {
    filterDescParts.push(`CreditMemoRequestType='${cmType}'`);
  }
  if (meta.createdByUser) {
    filterDescParts.push(`CreatedByUser='${meta.createdByUser}'`);
  }
  if (poType) {
    filterDescParts.push(`CustomerPurchaseOrderType='${poType}'`);
  }
  if (meta.soldToParty) {
    filterDescParts.push(`SoldToParty='${meta.soldToParty}'`);
  }

  return {
    allCreditMemos: roundSlice(all),
    completedCreditMemos: roundSlice(completed),
    billingBlocked: roundSlice(billingBlocked),
    openCreditMemos: roundSlice(open),
    asOf: new Date().toISOString(),
    calendarDate: meta.calendarDate,
    soldToParty: meta.soldToParty,
    createdByUser: meta.createdByUser,
    filterDescription: filterDescParts.join(', ')
  };
}

/**
 * @param {object} config
 * @param {string} filter
 */
async function fetchAllCreditMemoKpiRows(config, filter) {
  const rows = [];
  let skip = 0;
  const pageSize = Number(config?.kpiPageSize || process.env.S4_KPI_PAGE_SIZE || process.env.S4_PAGE_SIZE || PAGE_SIZE);
  const maxPages = Number(config?.kpiMaxPages || process.env.S4_KPI_MAX_PAGES || process.env.S4_MAX_PAGES || MAX_PAGES);
  const path = config?.creditMemoPath || process.env.S4_CREDIT_MEMO_PATH || CREDIT_MEMO_PATH;

  for (let page = 0; page < maxPages; page += 1) {
    const payload = await s4ODataGet({
      destinationName: config.destinationName,
      path,
      query: {
        $format: 'json',
        $select:
          'CreditMemoRequest,TotalNetAmount,TransactionCurrency,HeaderBillingBlockReason,OverallSDProcessStatus',
        $filter: filter,
        $top: String(pageSize),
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
