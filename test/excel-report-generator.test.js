'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { generateReportExcel } from '../srv/lib/reports/excel-report-generator.js';

const require = createRequire(import.meta.url);
const XLSX = require(resolve(process.cwd(), 'app/dashboard/webapp/thirdparty/xlsx.full.min.js'));

function mockExceptionsResult() {
  return {
    calendarDate: '2026-10-29',
    marketplaceId: 'ATVPDKIKX0DER',
    timezone: 'America/Los_Angeles',
    releasedShipment: { count: 10, totalAmount: 1000, currency: 'USD' },
    deferredShipment: { count: 5, totalAmount: 500, currency: 'USD' },
    deferredReleasedShipment: { count: 2, totalAmount: 200, currency: 'USD' },
    salesOrderAmountMismatch: { count: 1, totalAmount: 50, difference: 10, currency: 'USD' },
    missingSalesOrder: { count: 1, totalAmount: 100, currency: 'USD' },
    releasedRefund: { count: 3, totalAmount: 150, currency: 'USD' },
    deferredRefund: { count: 1, totalAmount: 50, currency: 'USD' },
    deferredReleasedRefund: { count: 0, totalAmount: 0, currency: 'USD' },
    creditMemoAmountMismatch: { count: 0, totalAmount: 0, difference: 0, currency: 'USD' },
    missingCreditMemo: { count: 0, totalAmount: 0, currency: 'USD' },
    items: [
      {
        category: 'MATCHED',
        categoryLabel: 'Matched Order',
        transactionType: 'SHIPMENT',
        accountType: 'Standard Orders',
        orderId: '111-2222222-3333333',
        documentId: 'SHIP001',
        finEventGroup: 'GRP01',
        settlement: 'SETT01',
        amazonAmount: 100,
        s4Amount: 100,
        currency: 'USD',
        s4Document: '10000001',
        s4PaymentDocument: '1600000001',
        s4DocumentDate: '2026-10-29',
        transactionStatus: 'Released',
        postedDate: '2026-10-29T10:00:00Z',
        transactionId: 'TX001'
      },
      {
        category: 'AMOUNT_MISMATCH',
        categoryLabel: 'Amount Mismatch',
        transactionType: 'SHIPMENT',
        accountType: 'Standard Orders',
        orderId: '111-4444444-5555555',
        documentId: 'SHIP002',
        finEventGroup: 'GRP01',
        settlement: 'SETT01',
        amazonAmount: 60,
        s4Amount: 50,
        currency: 'USD',
        s4Document: '10000002',
        s4PaymentDocument: '',
        s4DocumentDate: '2026-10-29',
        transactionStatus: 'Released',
        postedDate: '2026-10-29T11:00:00Z',
        transactionId: 'TX002'
      },
      {
        category: 'MISSING_ORDER',
        categoryLabel: 'Missing Order',
        transactionType: 'SHIPMENT',
        accountType: 'Standard Orders',
        orderId: '111-6666666-7777777',
        documentId: 'SHIP003',
        finEventGroup: 'GRP01',
        settlement: 'SETT01',
        amazonAmount: 100,
        s4Amount: 0,
        currency: 'USD',
        s4Document: '',
        s4PaymentDocument: '',
        s4DocumentDate: '',
        transactionStatus: 'Released',
        postedDate: '2026-10-29T12:00:00Z',
        transactionId: 'TX003'
      }
    ]
  };
}

const mockOptions = {
  exceptionsResult: mockExceptionsResult(),
  soKpis: {
    allOrders: { count: 9, totalAmount: 900, currency: 'USD' },
    completedOrders: { count: 8, totalAmount: 800, currency: 'USD' },
    openOrders: { count: 1, totalAmount: 100, currency: 'USD' },
    deliveryBlocked: { count: 0, totalAmount: 0, currency: 'USD' }
  },
  cmKpis: {
    allCreditMemos: { count: 3, totalAmount: 150, currency: 'USD' },
    completedCreditMemos: { count: 3, totalAmount: 150, currency: 'USD' },
    openCreditMemos: { count: 0, totalAmount: 0, currency: 'USD' },
    billingBlocked: { count: 0, totalAmount: 0, currency: 'USD' }
  },
  dgKpis: {
    allDocuments: { count: 10, totalAmount: 950, currency: 'USD' },
    clearedDocuments: { count: 10, totalAmount: 950, currency: 'USD' },
    openDocuments: { count: 0, totalAmount: 0, currency: 'USD' }
  }
};

describe('Excel Report Generator for SAP Integration Suite', () => {
  it('generates Full Workbook with 2 sheets by default (reportType=ALL)', async () => {
    const result = await generateReportExcel(
      {
        calendarDate: '2026-10-29',
        marketplaceId: 'ATVPDKIKX0DER'
      },
      mockOptions
    );

    assert.equal(result.reportType, 'ALL');
    assert.equal(result.calendarDate, '2026-10-29');
    assert.equal(result.contentType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.match(result.fileName, /^Amazon_Interface_Report_2026-10-29\.xlsx$/);
    assert.ok(typeof result.base64 === 'string' && result.base64.length > 0);

    // Verify binary workbook contents by parsing the generated Base64
    const buf = Buffer.from(result.base64, 'base64');
    const wb = XLSX.read(buf, { type: 'buffer' });

    assert.deepEqual(wb.SheetNames, ['Dashboard summary', 'Exceptions']);

    const summarySheet = XLSX.utils.sheet_to_json(wb.Sheets['Dashboard summary']);
    assert.ok(summarySheet.length >= 20, 'Dashboard summary has KBI metrics rows');
    assert.equal(summarySheet[0].Section, 'Sales Order');

    const exceptionsSheet = XLSX.utils.sheet_to_json(wb.Sheets['Exceptions']);
    assert.equal(exceptionsSheet.length, 3);
    assert.equal(exceptionsSheet[0]['Order ID'], '111-2222222-3333333');
    assert.equal(exceptionsSheet[0]['SAP Payment Document'], '1600000001');
  });

  it('generates Dashboard Summary sheet only when reportType=SUMMARY', async () => {
    const result = await generateReportExcel(
      {
        calendarDate: '2026-10-29',
        reportType: 'SUMMARY'
      },
      mockOptions
    );

    assert.equal(result.reportType, 'SUMMARY');
    assert.equal(result.calendarDate, '2026-10-29');
    assert.match(result.fileName, /^Amazon_KBIs_Summary_2026-10-29\.xlsx$/);

    const buf = Buffer.from(result.base64, 'base64');
    const wb = XLSX.read(buf, { type: 'buffer' });

    assert.deepEqual(wb.SheetNames, ['Dashboard summary']);
    const summarySheet = XLSX.utils.sheet_to_json(wb.Sheets['Dashboard summary']);
    assert.ok(summarySheet.length >= 20);
  });

  it('generates Exceptions sheet only when reportType=EXCEPTIONS', async () => {
    const result = await generateReportExcel(
      {
        calendarDate: '2026-10-29',
        reportType: 'EXCEPTIONS'
      },
      mockOptions
    );

    assert.equal(result.reportType, 'EXCEPTIONS');
    assert.equal(result.calendarDate, '2026-10-29');
    assert.match(result.fileName, /^Amazon_S4_Exceptions_2026-10-29\.xlsx$/);

    const buf = Buffer.from(result.base64, 'base64');
    const wb = XLSX.read(buf, { type: 'buffer' });

    assert.deepEqual(wb.SheetNames, ['Exceptions']);
    const exceptionsSheet = XLSX.utils.sheet_to_json(wb.Sheets['Exceptions']);
    assert.equal(exceptionsSheet.length, 3);
  });

  it('filters exceptions by category when category option is provided', async () => {
    const result = await generateReportExcel(
      {
        calendarDate: '2026-10-29',
        reportType: 'EXCEPTIONS',
        category: 'AMOUNT_MISMATCH'
      },
      mockOptions
    );

    assert.equal(result.reportType, 'EXCEPTIONS');
    assert.match(result.fileName, /^Amazon_S4_Exceptions_2026-10-29_amount_mismatch\.xlsx$/);

    const buf = Buffer.from(result.base64, 'base64');
    const wb = XLSX.read(buf, { type: 'buffer' });
    const rows = XLSX.utils.sheet_to_json(wb.Sheets['Exceptions']);

    assert.equal(rows.length, 1);
    assert.equal(rows[0]['Category Code'], 'AMOUNT_MISMATCH');
    assert.equal(rows[0]['Order ID'], '111-4444444-5555555');
  });

  it('falls back to default calendarDate when omitted', async () => {
    const result = await generateReportExcel({}, mockOptions);
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(result.calendarDate));
    assert.equal(result.reportType, 'ALL');
    assert.ok(result.base64.length > 0);
  });
});
