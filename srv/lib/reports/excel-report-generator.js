'use strict';

/**
 * Excel report generator for SAP Integration Suite (CPI) and external consumers.
 * Generates .xlsx workbooks (Full Workbook, Summary only, or Exceptions only)
 * using SheetJS (xlsx) and returns Base64 encoded Excel content + metadata.
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import cds from '@sap/cds';
import { listAmazonS4Exceptions } from '../enrich/transaction-enricher.js';
import { getAmazonSalesOrderKpis } from '../s4/s4-sales-order-kpis.js';
import { getAmazonCreditMemoKpis } from '../s4/s4-credit-memo-kpis.js';
import { getAmazonPaymentDocumentDgKpis } from '../s4/s4-payment-dg-kpis.js';
import { formatTimestamp, resolveTimezone } from '../enrich/timezone.js';

const LOG = cds.log('excel-report-generator');
const require = createRequire(import.meta.url);

let cachedXLSX = null;
function getXLSX() {
  if (!cachedXLSX) {
    // 1. Packaged inside srv/lib/reports/vendor/ as .cjs for production Cloud Foundry containers
    const bundledPath = fileURLToPath(new URL('./vendor/xlsx.full.min.cjs', import.meta.url));
    if (existsSync(bundledPath)) {
      cachedXLSX = require(bundledPath);
      return cachedXLSX;
    }
    // 2. Fallback to local dev path inside app/dashboard/webapp/thirdparty/
    const localDevPath = resolve(process.cwd(), 'app/dashboard/webapp/thirdparty/xlsx.full.min.js');
    if (existsSync(localDevPath)) {
      cachedXLSX = require(localDevPath);
      return cachedXLSX;
    }
    // 3. Fallback to bundled path to produce descriptive require error if missing
    cachedXLSX = require(bundledPath);
  }
  return cachedXLSX;
}

/**
 * Generates an Excel report based on request options.
 *
 * @param {{
 *   calendarDate?: string,
 *   reportType?: string,
 *   marketplaceId?: string,
 *   category?: string,
 *   timezone?: string
 * }} rawParams
 * @returns {Promise<{
 *   fileName: string,
 *   contentType: string,
 *   reportType: string,
 *   calendarDate: string,
 *   recordCount: number,
 *   base64: string
 * }>}
 */
export async function generateReportExcel(rawParams = {}, options = {}) {
  const timeZone = resolveTimezone(rawParams?.timezone || rawParams?.timeZone) || 'America/Los_Angeles';
  const marketplaceId = String(rawParams?.marketplaceId || 'ATVPDKIKX0DER').trim();
  const rawReportType = String(rawParams?.reportType || 'ALL').toUpperCase().trim();
  const reportType = (rawReportType === 'SUMMARY' || rawReportType === 'KPIS')
    ? 'SUMMARY'
    : (rawReportType === 'EXCEPTIONS' ? 'EXCEPTIONS' : 'ALL');

  const category = String(rawParams?.category || 'ALL').toUpperCase().trim();
  let calendarDate = String(rawParams?.calendarDate || '').trim().slice(0, 10);

  if (!calendarDate) {
    const nowParts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(new Date());
    const byType = Object.fromEntries(nowParts.map((p) => [p.type, p.value]));
    calendarDate = `${byType.year}-${byType.month}-${byType.day}`;
  }

  const XLSX = getXLSX();
  const wb = XLSX.utils.book_new();

  let exResult = null;
  let summaryRows = [];
  let exItems = [];

  // Need exceptions data for ALL and EXCEPTIONS, and to complement SUMMARY
  exResult = options?.exceptionsResult || (await listAmazonS4Exceptions({
    calendarDate,
    marketplaceId,
    timezone: timeZone
  }, options));

  if (reportType === 'ALL' || reportType === 'SUMMARY') {
    let soKpis = options?.soKpis || null;
    let cmKpis = options?.cmKpis || null;
    let dgKpis = options?.dgKpis || null;

    if (!soKpis && !cmKpis && !dgKpis) {
      try {
        [soKpis, cmKpis, dgKpis] = await Promise.all([
          getAmazonSalesOrderKpis({ calendarDate }).catch((err) => {
            LOG.warn('getAmazonSalesOrderKpis query failed for Excel summary', { error: err?.message || err });
            return null;
          }),
          getAmazonCreditMemoKpis({ calendarDate }).catch((err) => {
            LOG.warn('getAmazonCreditMemoKpis query failed for Excel summary', { error: err?.message || err });
            return null;
          }),
          getAmazonPaymentDocumentDgKpis({ calendarDate }).catch((err) => {
            LOG.warn('getAmazonPaymentDocumentDgKpis query failed for Excel summary', { error: err?.message || err });
            return null;
          })
        ]);
      } catch (err) {
        LOG.warn('S/4 KPI queries failed for Excel summary', { error: err?.message || err });
      }
    }

    summaryRows = buildSummaryRows(exResult, soKpis, cmKpis, dgKpis);
    const wsSummary = XLSX.utils.json_to_sheet(summaryRows);
    autoFitColumns(wsSummary, summaryRows);
    XLSX.utils.book_append_sheet(wb, wsSummary, 'Dashboard summary');
  }

  if (reportType === 'ALL' || reportType === 'EXCEPTIONS') {
    exItems = mapExceptionItems(exResult?.items || [], category, timeZone);
    const wsExceptions = XLSX.utils.json_to_sheet(exItems);
    autoFitColumns(wsExceptions, exItems);
    XLSX.utils.book_append_sheet(wb, wsExceptions, 'Exceptions');
  }

  let fileName = `Amazon_Interface_Report_${calendarDate}.xlsx`;
  if (reportType === 'SUMMARY') {
    fileName = `Amazon_KBIs_Summary_${calendarDate}.xlsx`;
  } else if (reportType === 'EXCEPTIONS') {
    fileName = category !== 'ALL'
      ? `Amazon_S4_Exceptions_${calendarDate}_${category.toLowerCase()}.xlsx`
      : `Amazon_S4_Exceptions_${calendarDate}.xlsx`;
  }

  const buf = Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  const base64 = buf.toString('base64');
  const recordCount = reportType === 'SUMMARY' ? summaryRows.length : exItems.length;

  LOG.info('generateReportExcel completed', {
    calendarDate,
    reportType,
    category,
    recordCount,
    fileSize: buf.length,
    fileName
  });

  return {
    fileName,
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    reportType,
    calendarDate,
    recordCount,
    base64
  };
}

function buildSummaryRows(exResult, soKpis, cmKpis, dgKpis) {
  const getSlice = (kpiSlice) => {
    const s = kpiSlice || {};
    const count = Number(s.count) || 0;
    const totalAmount = Number(s.totalAmount) || 0;
    const amazonAmount = s.amazonAmount !== undefined && s.amazonAmount !== null
      ? Number(s.amazonAmount)
      : (s.totalAmount && !s.s4Amount ? Number(s.totalAmount) : 0);
    const s4Amount = s.s4Amount !== undefined && s.s4Amount !== null
      ? Number(s.s4Amount)
      : (s.totalAmount && !s.amazonAmount ? Number(s.totalAmount) : 0);
    const difference = s.difference !== undefined && s.difference !== null
      ? Number(s.difference)
      : Number((amazonAmount - s4Amount).toFixed(2));
    return {
      count,
      totalAmount,
      amazonAmount,
      s4Amount,
      difference,
      currency: s.currency || 'USD'
    };
  };

  const relShip = getSlice(exResult?.releasedShipment);
  const defShip = getSlice(exResult?.deferredShipment);
  const defRelShip = getSlice(exResult?.deferredReleasedShipment);
  const allOrders = getSlice(soKpis?.allOrders);
  const compOrders = getSlice(soKpis?.completedOrders);
  const openOrders = getSlice(soKpis?.openOrders);
  const delBlocked = getSlice(soKpis?.deliveryBlocked);
  const soMismatch = getSlice(exResult?.salesOrderAmountMismatch);
  const missSo = getSlice(exResult?.missingSalesOrder);

  const relRef = getSlice(exResult?.releasedRefund);
  const defRef = getSlice(exResult?.deferredRefund);
  const defRelRef = getSlice(exResult?.deferredReleasedRefund);
  const allCm = getSlice(cmKpis?.allCreditMemos);
  const compCm = getSlice(cmKpis?.completedCreditMemos);
  const openCm = getSlice(cmKpis?.openCreditMemos);
  const billBlocked = getSlice(cmKpis?.billingBlocked);
  const cmMismatch = getSlice(exResult?.creditMemoAmountMismatch);
  const missCm = getSlice(exResult?.missingCreditMemo);

  const allDg = getSlice(dgKpis?.allDocuments);
  const clrDg = getSlice(dgKpis?.clearedDocuments);
  const opnDg = getSlice(dgKpis?.openDocuments);

  return [
    // 1. Shipment KBIs
    {
      Section: 'Sales Order',
      Group: 'Amazon',
      Metric: '1. Released Shipment',
      Count: relShip.count,
      Amount: relShip.totalAmount,
      'Amazon Amount': relShip.amazonAmount || relShip.totalAmount,
      'SAP Amount': null,
      Difference: null,
      Currency: relShip.currency || 'USD',
      'Selection Criteria / Rule': "TransactionType = 'Shipment' AND TransactionStatus = 'RELEASED'"
    },
    {
      Section: 'Sales Order',
      Group: 'Amazon',
      Metric: '2. Deferred Shipment',
      Count: defShip.count,
      Amount: defShip.totalAmount,
      'Amazon Amount': defShip.amazonAmount || defShip.totalAmount,
      'SAP Amount': null,
      Difference: null,
      Currency: defShip.currency || 'USD',
      'Selection Criteria / Rule': "TransactionType = 'Shipment' AND TransactionStatus = 'DEFERRED'"
    },
    {
      Section: 'Sales Order',
      Group: 'Amazon',
      Metric: '3. Deferred Released Shipment',
      Count: defRelShip.count,
      Amount: defRelShip.totalAmount,
      'Amazon Amount': defRelShip.amazonAmount || defRelShip.totalAmount,
      'SAP Amount': null,
      Difference: null,
      Currency: defRelShip.currency || 'USD',
      'Selection Criteria / Rule': "TransactionType = 'Shipment' AND TransactionStatus = 'DEFERRED_RELEASED'"
    },
    {
      Section: 'Sales Order',
      Group: 'SAP',
      Metric: '4. Total Sales Orders',
      Count: allOrders.count,
      Amount: allOrders.totalAmount,
      'Amazon Amount': null,
      'SAP Amount': allOrders.s4Amount || allOrders.totalAmount,
      Difference: null,
      Currency: allOrders.currency || 'USD',
      'Selection Criteria / Rule': 'All matching Amazon sales orders in S/4HANA (PurchaseOrderByCustomer)'
    },
    {
      Section: 'Sales Order',
      Group: 'SAP',
      Metric: '5. Completed Sales Orders',
      Count: compOrders.count,
      Amount: compOrders.totalAmount,
      'Amazon Amount': null,
      'SAP Amount': compOrders.s4Amount || compOrders.totalAmount,
      Difference: null,
      Currency: compOrders.currency || 'USD',
      'Selection Criteria / Rule': "OverallSDProcessStatus = 'C' (Completed sales orders)"
    },
    {
      Section: 'Sales Order',
      Group: 'SAP',
      Metric: '6. Open Sales Orders',
      Count: openOrders.count,
      Amount: openOrders.totalAmount,
      'Amazon Amount': null,
      'SAP Amount': openOrders.s4Amount || openOrders.totalAmount,
      Difference: null,
      Currency: openOrders.currency || 'USD',
      'Selection Criteria / Rule': "OverallSDProcessStatus = 'A' (Open sales orders)"
    },
    {
      Section: 'Sales Order',
      Group: 'S/4 Exception',
      Metric: '7. Blocked Sales Order (62)',
      Count: delBlocked.count,
      Amount: delBlocked.totalAmount,
      'Amazon Amount': null,
      'SAP Amount': delBlocked.s4Amount || delBlocked.totalAmount,
      Difference: null,
      Currency: delBlocked.currency || 'USD',
      'Selection Criteria / Rule': "Sales order has delivery block reason 62 (DeliveryBlockReason = '62')"
    },
    {
      Section: 'Sales Order',
      Group: 'S/4 Exception',
      Metric: '8. Sales Order Amt Mismatch',
      Count: soMismatch.count,
      Amount: soMismatch.difference !== 0 ? Math.abs(soMismatch.difference) : soMismatch.totalAmount,
      'Amazon Amount': soMismatch.amazonAmount,
      'SAP Amount': soMismatch.s4Amount,
      Difference: soMismatch.difference,
      Currency: soMismatch.currency || 'USD',
      'Selection Criteria / Rule': 'Shipment found in S/4 but Amazon totalAmount != S/4 TotalNetAmount'
    },
    {
      Section: 'Sales Order',
      Group: 'S/4 Exception',
      Metric: '9. Missing Sales Order',
      Count: missSo.count,
      Amount: missSo.totalAmount,
      'Amazon Amount': missSo.amazonAmount || missSo.totalAmount,
      'SAP Amount': 0,
      Difference: missSo.amazonAmount || missSo.totalAmount,
      Currency: missSo.currency || 'USD',
      'Selection Criteria / Rule': 'Shipment has no matching Sales Order in S/4 (PurchaseOrderByCustomer)'
    },

    // 2. Credit Memo KBIs
    {
      Section: 'Credit Memo Request',
      Group: 'Amazon',
      Metric: '1. Released Refund',
      Count: relRef.count,
      Amount: relRef.totalAmount,
      'Amazon Amount': relRef.amazonAmount || relRef.totalAmount,
      'SAP Amount': null,
      Difference: null,
      Currency: relRef.currency || 'USD',
      'Selection Criteria / Rule': "TransactionType = 'Refund' AND TransactionStatus = 'RELEASED'"
    },
    {
      Section: 'Credit Memo Request',
      Group: 'Amazon',
      Metric: '2. Deferred Refund',
      Count: defRef.count,
      Amount: defRef.totalAmount,
      'Amazon Amount': defRef.amazonAmount || defRef.totalAmount,
      'SAP Amount': null,
      Difference: null,
      Currency: defRef.currency || 'USD',
      'Selection Criteria / Rule': "TransactionType = 'Refund' AND TransactionStatus = 'DEFERRED'"
    },
    {
      Section: 'Credit Memo Request',
      Group: 'Amazon',
      Metric: '3. Deferred Released Refund',
      Count: defRelRef.count,
      Amount: defRelRef.totalAmount,
      'Amazon Amount': defRelRef.amazonAmount || defRelRef.totalAmount,
      'SAP Amount': null,
      Difference: null,
      Currency: defRelRef.currency || 'USD',
      'Selection Criteria / Rule': "TransactionType = 'Refund' AND TransactionStatus = 'DEFERRED_RELEASED'"
    },
    {
      Section: 'Credit Memo Request',
      Group: 'SAP',
      Metric: '4. Total Credit Memo Requests',
      Count: allCm.count,
      Amount: allCm.totalAmount,
      'Amazon Amount': null,
      'SAP Amount': allCm.s4Amount || allCm.totalAmount,
      Difference: null,
      Currency: allCm.currency || 'USD',
      'Selection Criteria / Rule': 'All matching Amazon Credit Memo Requests (ZCR) in S/4HANA (REFUND_ID)'
    },
    {
      Section: 'Credit Memo Request',
      Group: 'SAP',
      Metric: '5. Completed Credit Memo Requests',
      Count: compCm.count,
      Amount: compCm.totalAmount,
      'Amazon Amount': null,
      'SAP Amount': compCm.s4Amount || compCm.totalAmount,
      Difference: null,
      Currency: compCm.currency || 'USD',
      'Selection Criteria / Rule': "OverallSDProcessStatus = 'C' (Completed Credit Memo Requests in S/4HANA)"
    },
    {
      Section: 'Credit Memo Request',
      Group: 'SAP',
      Metric: '6. Open Credit Memo Requests',
      Count: openCm.count,
      Amount: openCm.totalAmount,
      'Amazon Amount': null,
      'SAP Amount': openCm.s4Amount || openCm.totalAmount,
      Difference: null,
      Currency: openCm.currency || 'USD',
      'Selection Criteria / Rule': "OverallSDProcessStatus = 'A' (Open Credit Memo Requests in S/4HANA)"
    },
    {
      Section: 'Credit Memo Request',
      Group: 'S/4 Exception',
      Metric: '7. Blocked Credit Memo (02)',
      Count: billBlocked.count,
      Amount: billBlocked.totalAmount,
      'Amazon Amount': null,
      'SAP Amount': billBlocked.s4Amount || billBlocked.totalAmount,
      Difference: null,
      Currency: billBlocked.currency || 'USD',
      'Selection Criteria / Rule': "Credit memo request has billing block reason 02 (HeaderBillingBlockReason = '02')"
    },
    {
      Section: 'Credit Memo Request',
      Group: 'S/4 Exception',
      Metric: '8. Credit Memo Amt Mismatch',
      Count: cmMismatch.count,
      Amount: cmMismatch.difference !== 0 ? Math.abs(cmMismatch.difference) : cmMismatch.totalAmount,
      'Amazon Amount': cmMismatch.amazonAmount,
      'SAP Amount': cmMismatch.s4Amount,
      Difference: cmMismatch.difference,
      Currency: cmMismatch.currency || 'USD',
      'Selection Criteria / Rule': 'Refund found in S/4 but Amazon totalAmount != S/4 TotalNetAmount'
    },
    {
      Section: 'Credit Memo Request',
      Group: 'S/4 Exception',
      Metric: '9. Missing Credit Memo',
      Count: missCm.count,
      Amount: missCm.totalAmount,
      'Amazon Amount': missCm.amazonAmount || missCm.totalAmount,
      'SAP Amount': 0,
      Difference: missCm.amazonAmount || missCm.totalAmount,
      Currency: missCm.currency || 'USD',
      'Selection Criteria / Rule': 'Refund has no matching Credit Memo Request in S/4 (REFUND_ID)'
    },

    // 3. Payment DG KBIs
    {
      Section: 'Payment',
      Group: 'S/4 Payment',
      Metric: '1. Total S/4 Payment DG',
      Count: allDg.count,
      Amount: allDg.totalAmount,
      'Amazon Amount': null,
      'SAP Amount': allDg.s4Amount || allDg.totalAmount,
      Difference: null,
      Currency: allDg.currency || 'USD',
      'Selection Criteria / Rule': 'All S/4 DG payment documents for this date'
    },
    {
      Section: 'Payment',
      Group: 'S/4 Payment',
      Metric: '2. Cleared Payment DG',
      Count: clrDg.count,
      Amount: clrDg.totalAmount,
      'Amazon Amount': null,
      'SAP Amount': clrDg.s4Amount || clrDg.totalAmount,
      Difference: null,
      Currency: clrDg.currency || 'USD',
      'Selection Criteria / Rule': 'DG documents where ClearingDate is not null'
    },
    {
      Section: 'Payment',
      Group: 'S/4 Payment',
      Metric: '3. Open Payment DG',
      Count: opnDg.count,
      Amount: opnDg.totalAmount,
      'Amazon Amount': null,
      'SAP Amount': opnDg.s4Amount || opnDg.totalAmount,
      Difference: null,
      Currency: opnDg.currency || 'USD',
      'Selection Criteria / Rule': 'DG documents where ClearingDate is null'
    }
  ];
}

function mapExceptionItems(items, categoryFilter, timeZone) {
  const normCat = categoryFilter ? String(categoryFilter).toUpperCase().trim() : 'ALL';
  const filtered = items.filter((row) => {
    if (!normCat || normCat === 'ALL') return true;
    if (normCat === 'MATCHED') return row.category === 'MATCHED' || row.category === 'POSTED_IN_1809';
    return String(row.category || '').toUpperCase() === normCat;
  });

  return filtered.map((row) => {
    let s4Amount = Number(row.s4Amount) || 0;
    const type = String(row.transactionType || '').toUpperCase();
    const category = String(row.category || '').toUpperCase();
    if ((type === 'REFUND' || category === 'BLOCKED_REFUND' || category === 'MISSING_REFUND') && s4Amount !== 0) {
      s4Amount = -Math.abs(s4Amount);
    }

    const postedDateFormatted = row.postedDate
      ? (formatTimestamp(row.postedDate, timeZone) || String(row.postedDate))
      : '';

    return {
      Category: row.categoryLabel || row.category || '',
      'Category Code': row.category || '',
      'Deferred Date': row.deferredDate || '',
      'Deferred Tx ID': row.deferredTransactionId || '',
      Type: row.transactionType || '',
      'Acct Type': row.accountType || '',
      'Order ID': row.orderId || '',
      'Amz Document': row.documentId || '',
      'Fin Event Group': row.finEventGroup || '',
      Settlement: row.settlement || '',
      'Amz Amt': row.amazonAmount !== null && row.amazonAmount !== undefined ? Number(row.amazonAmount) : null,
      'SAP Amt': s4Amount !== 0 ? s4Amount : (row.s4Amount !== null && row.s4Amount !== undefined ? Number(row.s4Amount) : null),
      Currency: row.currency || 'USD',
      'SAP SD Document': row.s4Document || '',
      'SAP Payment Document': row.s4PaymentDocument || '',
      'SAP Document Date': row.s4DocumentDate || '',
      Status: row.transactionStatus || '',
      'Posted Date (PST)': postedDateFormatted,
      'Transaction ID': row.transactionId || ''
    };
  });
}

function autoFitColumns(ws, rows) {
  if (!rows || !rows.length) return;
  const keys = Object.keys(rows[0]);
  const colWidths = {};
  keys.forEach((key) => {
    colWidths[key] = key.length;
  });
  rows.forEach((row) => {
    keys.forEach((key) => {
      const val = row[key];
      const len = val !== null && val !== undefined ? String(val).length : 0;
      if (len > colWidths[key]) {
        colWidths[key] = Math.min(len, 45);
      }
    });
  });
  ws['!cols'] = keys.map((key) => ({ wch: Math.max(colWidths[key] + 3, 12) }));
}
