'use strict';

/**
 * Amazon Payment Document (DG) KPI aggregation for the UI5 analytics dashboard.
 * Pages GLAccountLineItem via S425_ODATA and sums AmountInCompanyCodeCurrency.
 *
 * Open = ClearingDate, ClearingAccountingDocument, and ClearingDocFiscalYear
 * are all empty (fiscal year 0 counts as empty); otherwise Cleared.
 */
import cds from '@sap/cds';
import { getS4Config } from './s4-config.js';
import { s4ODataGet, unwrapODataResults } from './s4-http.js';
import { resolveCalendarDate } from './s4-sales-order-kpis.js';

const LOG = cds.log('s4hana-dg-kpi');

const GL_LINE_ITEM_PATH =
  '/sap/opu/odata/sap/API_GLACCOUNTLINEITEM/GLAccountLineItem';
const PAGE_SIZE = 500;
const MAX_PAGES = 40;

const DEFAULT_CREATED_BY = 'INF_AMZN_QS4';
const POSTING_KEYS = ['11', '01'];
const LEDGER = '0L';
const DOCUMENT_TYPE = 'DG';

/**
 * @param {{
 *   createdByUser?: string,
 *   calendarDate?: string
 * }} params
 */
export async function getAmazonPaymentDocumentDgKpis(params = {}) {
  const createdByUser =
    String(params.createdByUser || DEFAULT_CREATED_BY).trim() || DEFAULT_CREATED_BY;
  const calendarDate = resolveCalendarDate(params.calendarDate);

  const dayLiteral = `datetime'${calendarDate}T00:00:00'`;
  const postingKeyFilter = POSTING_KEYS.map((key) => `PostingKey eq '${key}'`).join(' or ');
  const baseFilter =
    `(${postingKeyFilter})` +
    ` and Ledger eq '${LEDGER}'` +
    ` and AccountingDocumentType eq '${DOCUMENT_TYPE}'` +
    ` and AccountingDocCreatedByUser eq '${escapeLiteral(createdByUser)}'` +
    ` and PostingDate eq ${dayLiteral}`;

  const config = await getS4Config();
  const rows = await fetchAllPaymentDgKpiRows(config, baseFilter);
  return buildAmazonPaymentDocumentDgDashboard(rows, {
    createdByUser,
    calendarDate
  });
}

/**
 * Pure aggregation used by the dashboard KPI endpoint (and unit tests).
 *
 * @param {Array<object>} rows
 * @param {{ createdByUser: string, calendarDate: string }} meta
 */
export function buildAmazonPaymentDocumentDgDashboard(rows, meta) {
  const all = emptySlice();
  const cleared = emptySlice();
  const open = emptySlice();

  for (const row of rows) {
    const amount = toNumber(row.AmountInCompanyCodeCurrency ?? row.AmountInTransactionCurrency);
    const currency = String(
      row.CompanyCodeCurrency || row.TransactionCurrency || all.currency || 'USD'
    );

    all.count += 1;
    all.totalAmount += amount;
    all.currency = currency;

    if (isOpenDocument(row)) {
      open.count += 1;
      open.totalAmount += amount;
      open.currency = currency;
    } else {
      cleared.count += 1;
      cleared.totalAmount += amount;
      cleared.currency = currency;
    }
  }

  LOG.info('getAmazonPaymentDocumentDgKpis completed', {
    createdByUser: meta.createdByUser,
    calendarDate: meta.calendarDate,
    allCount: all.count,
    clearedCount: cleared.count,
    openCount: open.count
  });

  return {
    allDocuments: roundSlice(all),
    clearedDocuments: roundSlice(cleared),
    openDocuments: roundSlice(open),
    asOf: new Date().toISOString(),
    calendarDate: meta.calendarDate,
    createdByUser: meta.createdByUser,
    filterDescription:
      `CalendarDate(PostingDate)='${meta.calendarDate}', PostingKey in ('${POSTING_KEYS.join("','")}'), ` +
      `Ledger='${LEDGER}', AccountingDocumentType='${DOCUMENT_TYPE}', ` +
      `AccountingDocCreatedByUser='${meta.createdByUser}'`
  };
}

/**
 * Open when ClearingDate, ClearingAccountingDocument, and ClearingDocFiscalYear
 * are all empty (ClearingDocFiscalYear 0 / '0000' counts as empty); otherwise cleared.
 *
 * @param {object} row
 * @returns {boolean}
 */
export function isOpenDocument(row) {
  return (
    isEmptyClearingValue(row?.ClearingDate) &&
    isEmptyClearingValue(row?.ClearingAccountingDocument) &&
    isEmptyClearingFiscalYear(row?.ClearingDocFiscalYear)
  );
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isEmptyClearingFiscalYear(value) {
  if (isEmptyClearingValue(value)) {
    return true;
  }
  // S/4 often returns 0 / '0' / '0000' for uncleared items.
  const n = Number(String(value).trim());
  return Number.isFinite(n) && n === 0;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isEmptyClearingValue(value) {
  if (value == null) {
    return true;
  }
  if (typeof value === 'object') {
    // OData V2 Edm.DateTime often arrives as { __null: true } or Date
    if (value.__null === true) {
      return true;
    }
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) || value.getTime() === 0;
    }
  }
  const s = String(value).trim();
  if (!s || s === 'null' || s === 'undefined') {
    return true;
  }
  if (s === '00000000' || s === '0000-00-00' || s.startsWith('0000-00-00')) {
    return true;
  }
  // /Date(0)/ or /Date(0+0000)/
  if (/^\/Date\(0([+-]\d+)?\)\/$/.test(s)) {
    return true;
  }
  return false;
}

/**
 * @param {object} config
 * @param {string} filter
 */
async function fetchAllPaymentDgKpiRows(config, filter) {
  const rows = [];
  let skip = 0;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const payload = await s4ODataGet({
      destinationName: config.destinationName,
      path: GL_LINE_ITEM_PATH,
      query: {
        $format: 'json',
        $select:
          'AccountingDocument,CompanyCode,FiscalYear,LedgerGLLineItem,' +
          'AmountInCompanyCodeCurrency,CompanyCodeCurrency,' +
          'ClearingDate,ClearingAccountingDocument,ClearingDocFiscalYear,PostingDate',
        $filter: filter,
        $top: String(PAGE_SIZE),
        $skip: String(skip),
        $orderby: 'AccountingDocument,LedgerGLLineItem'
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
