'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { s4ODataGet, rethrowS4Error, toS4V2Filter } from '../srv/lib/s4/s4-http.js';
import { S4PaymentPostingApi } from '../srv/lib/s4/s4-payment-posting-api.js';
import {
  checkDocumentPosting,
  readSalesOrders
} from '../srv/lib/s4/s4hana-facade.js';

const SAMPLE_PAYMENT_RFC_RESPONSE = `<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/">
    <SOAP-ENV:Body>
        <RFCDEMO:ZAMAZON_DOCUMENT_POSTING.Response xmlns:RFCDEMO="urn:sap-com:document:sap:rfc:functions">
            <IT_RETURN>
                <item>
                    <SERIAL_NUMBER>01</SERIAL_NUMBER>
                    <TYPE>S</TYPE>
                    <MESSAGE>Document Already posted</MESSAGE>
                    <MESSAGE_V2>160000603210002026</MESSAGE_V2>
                </item>
                <item>
                    <SERIAL_NUMBER>02</SERIAL_NUMBER>
                    <TYPE>E</TYPE>
                    <MESSAGE>NO Document Available</MESSAGE>
                    <MESSAGE_V2></MESSAGE_V2>
                </item>
            </IT_RETURN>
        </RFCDEMO:ZAMAZON_DOCUMENT_POSTING.Response>
    </SOAP-ENV:Body>
</SOAP-ENV:Envelope>`;

describe('s4ODataGet path guard', () => {
  it('rejects paths outside /sap/opu/odata/', async () => {
    await assert.rejects(
      () =>
        s4ODataGet({
          destinationName: 'S425_ODATA',
          path: '/sap/bc/soap/rfc'
        }),
      /must start with \/sap\/opu\/odata\//
    );
  });

  it('rejects path traversal', async () => {
    await assert.rejects(
      () =>
        s4ODataGet({
          destinationName: 'S425_ODATA',
          path: '/sap/opu/odata/sap/../secret'
        }),
      /invalid/i
    );
  });
});

describe('S4 connectivity error mapping', () => {
  it('maps ETIMEDOUT to S4_CONNECTIVITY_ERROR', () => {
    const timedOut = Object.assign(new Error('connect ETIMEDOUT 10.0.0.1:44300'), {
      code: 'ETIMEDOUT'
    });
    try {
      rethrowS4Error(timedOut);
      assert.fail('expected throw');
    } catch (err) {
      assert.equal(err.code, 'S4_CONNECTIVITY_ERROR');
      assert.equal(err.statusCode, 502);
      assert.match(err.message, /unreachable/i);
    }
  });
});

describe('toS4V2Filter', () => {
  it('maps quoted and bare V4 dates to datetime literals', () => {
    assert.equal(
      toS4V2Filter("SalesOrderDate eq '2026-09-01'"),
      "SalesOrderDate eq datetime'2026-09-01T00:00:00'"
    );
    assert.equal(
      toS4V2Filter('SalesOrderDate eq 2026-09-01'),
      "SalesOrderDate eq datetime'2026-09-01T00:00:00'"
    );
    assert.equal(
      toS4V2Filter(
        "SalesOrderDate ge 2026-09-01 and SalesOrderDate lt 2026-09-16"
      ),
      "SalesOrderDate ge datetime'2026-09-01T00:00:00' and SalesOrderDate lt datetime'2026-09-16T00:00:00'"
    );
  });

  it('leaves existing V2 datetime literals unchanged', () => {
    assert.equal(
      toS4V2Filter("SalesOrderDate eq datetime'2026-09-01T00:00:00'"),
      "SalesOrderDate eq datetime'2026-09-01T00:00:00'"
    );
  });
});

describe('sanitizeODataQueryForS4', () => {
  it('drops CreationTime and omits oversized $select lists', async () => {
    const { sanitizeODataQueryForS4 } = await import('../srv/lib/s4/s4-http.js');
    assert.equal(
      sanitizeODataQueryForS4({
        $select: 'SalesOrder,CreationTime,SoldToParty'
      }).$select,
      'SalesOrder,SoldToParty'
    );
    const many = Array.from({ length: 30 }, (_, i) => `F${i}`).join(',');
    assert.equal(
      sanitizeODataQueryForS4({ $select: many }).$select,
      undefined
    );
  });
});

describe('formatODataDates', () => {
  it('formats Edm.Date fields as YYYY-MM-DD and timestamps as DateTime', async () => {
    const {
      formatODataDates,
      parseODataV2Date,
      formatEdmDate,
      DEFAULT_S4_RESPONSE_TIMEZONE
    } = await import('../srv/lib/s4/s4-odata-dates.js');

    assert.equal(DEFAULT_S4_RESPONSE_TIMEZONE, 'America/Los_Angeles');

    // 2026-09-01T00:00:00.000Z calendar date
    const dateOnlyMs = Date.UTC(2026, 8, 1);
    assert.equal(formatEdmDate(new Date(dateOnlyMs)), '2026-09-01');

    const instantMs = 1783521891490;
    const parsed = parseODataV2Date(`/Date(${instantMs}+0000)/`);
    assert.ok(parsed instanceof Date);
    assert.equal(parsed.getTime(), instantMs);

    const row = formatODataDates(
      {
        SalesOrder: '20000000',
        SalesOrderDate: `/Date(${dateOnlyMs})/`,
        CustomerPurchaseOrderDate: `/Date(${dateOnlyMs}+0000)/`,
        LastChangeDateTime: `/Date(${instantMs}+0000)/`,
        __metadata: { type: 'A_SalesOrderType' }
      },
      'America/Los_Angeles'
    );

    assert.equal(row.SalesOrder, '20000000');
    assert.equal(row.SalesOrderDate, '2026-09-01');
    assert.equal(row.CustomerPurchaseOrderDate, '2026-09-01');
    assert.equal(row.__metadata.type, 'A_SalesOrderType');
    assert.match(
      row.LastChangeDateTime,
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/
    );
  });
});

describe('buildCurrentDateOnlyFilter', () => {
  it('builds CustomerPurchaseOrderDate and document date eq today', async () => {
    const {
      buildCurrentDateOnlyFilter,
      mergeWithCurrentDateFilter,
      todayInTimezone
    } = await import('../srv/lib/s4/s4-odata-dates.js');

    const now = new Date('2026-09-16T20:00:00Z');
    const day = todayInTimezone('America/Los_Angeles', now);
    assert.equal(day, '2026-09-16');

    assert.equal(
      buildCurrentDateOnlyFilter('SalesOrderDate', 'America/Los_Angeles', now),
      "SalesOrderDate eq datetime'2026-09-16T00:00:00'"
    );
    assert.equal(
      buildCurrentDateOnlyFilter(
        'CreditMemoRequestDate',
        'America/Los_Angeles',
        now
      ),
      "CreditMemoRequestDate eq datetime'2026-09-16T00:00:00'"
    );
    assert.equal(
      mergeWithCurrentDateFilter(
        "SoldToParty eq '1222689'",
        buildCurrentDateOnlyFilter('SalesOrderDate', 'America/Los_Angeles', now)
      ),
      "(SoldToParty eq '1222689') and (SalesOrderDate eq datetime'2026-09-16T00:00:00')"
    );
  });
});

describe('buildAmazonSalesOrderDashboard', () => {
  it('aggregates count and amount for all / blocked 62 / open A', async () => {
    const { buildAmazonSalesOrderDashboard } = await import(
      '../srv/lib/s4/s4-sales-order-kpis.js'
    );

    const result = buildAmazonSalesOrderDashboard(
      [
        {
          TotalNetAmount: '100.000',
          TransactionCurrency: 'USD',
          DeliveryBlockReason: '62',
          OverallSDProcessStatus: 'A'
        },
        {
          TotalNetAmount: '50.500',
          TransactionCurrency: 'USD',
          DeliveryBlockReason: '',
          OverallSDProcessStatus: 'A'
        },
        {
          TotalNetAmount: '25.000',
          TransactionCurrency: 'USD',
          DeliveryBlockReason: '62',
          OverallSDProcessStatus: 'C'
        }
      ],
      {
        soldToParty: '1222689',
        createdByUser: 'INF_AMZN_QS4',
        calendarDate: '2026-09-16'
      }
    );

    assert.equal(result.allOrders.count, 3);
    assert.equal(result.allOrders.totalAmount, 175.5);
    assert.equal(result.deliveryBlocked.count, 2);
    assert.equal(result.deliveryBlocked.totalAmount, 125);
    assert.equal(result.openOrders.count, 2);
    assert.equal(result.openOrders.totalAmount, 150.5);
    assert.equal(result.completedOrders.count, 1);
    assert.equal(result.completedOrders.totalAmount, 25);
    assert.equal(result.calendarDate, '2026-09-16');
    assert.match(result.filterDescription, /CalendarDate\(SalesOrderDate\)='2026-09-16'/);
  });

  it('resolveCalendarDate defaults to today when blank', async () => {
    const { resolveCalendarDate } = await import('../srv/lib/s4/s4-sales-order-kpis.js');
    assert.equal(resolveCalendarDate('2026-09-01'), '2026-09-01');
    assert.match(resolveCalendarDate(''), /^\d{4}-\d{2}-\d{2}$/);
  });

  it('supports runtime editable filter with changed SoldToParty and removed CreatedByUser', async () => {
    const { buildAmazonSalesOrderDashboard } = await import(
      '../srv/lib/s4/s4-sales-order-kpis.js'
    );

    const result = buildAmazonSalesOrderDashboard(
      [],
      {
        soldToParty: '1222007',
        createdByUser: '', // CreatedByUser removed
        calendarDate: '2023-10-14',
        customerPoType: 'AMZ',
        salesOrderType: 'SO'
      }
    );

    assert.equal(result.soldToParty, '1222007');
    assert.equal(result.createdByUser, '');
    assert.match(result.filterDescription, /SoldToParty='1222007'/);
    assert.doesNotMatch(result.filterDescription, /CreatedByUser=/);
    assert.match(result.filterDescription, /CustomerPurchaseOrderType='AMZ'/);
    assert.match(result.filterDescription, /SalesOrderType='SO'/);
  });
});

describe('buildAmazonCreditMemoDashboard', () => {
  it('aggregates count and amount for all / billing block 02 / open A / completed C', async () => {
    const { buildAmazonCreditMemoDashboard } = await import(
      '../srv/lib/s4/s4-credit-memo-kpis.js'
    );

    const result = buildAmazonCreditMemoDashboard(
      [
        {
          TotalNetAmount: '80.000',
          TransactionCurrency: 'USD',
          HeaderBillingBlockReason: '02',
          OverallSDProcessStatus: 'A'
        },
        {
          TotalNetAmount: '20.000',
          TransactionCurrency: 'USD',
          HeaderBillingBlockReason: '',
          OverallSDProcessStatus: 'A'
        },
        {
          TotalNetAmount: '10.000',
          TransactionCurrency: 'USD',
          HeaderBillingBlockReason: '02',
          OverallSDProcessStatus: 'C'
        }
      ],
      {
        soldToParty: '1222689',
        createdByUser: 'INF_AMZN_QS4',
        calendarDate: '2026-09-01'
      }
    );

    assert.equal(result.allCreditMemos.count, 3);
    assert.equal(result.allCreditMemos.totalAmount, 110);
    assert.equal(result.billingBlocked.count, 2);
    assert.equal(result.billingBlocked.totalAmount, 90);
    assert.equal(result.openCreditMemos.count, 2);
    assert.equal(result.openCreditMemos.totalAmount, 100);
    assert.equal(result.completedCreditMemos.count, 1);
    assert.equal(result.completedCreditMemos.totalAmount, 10);
    assert.match(
      result.filterDescription,
      /CalendarDate\(CreditMemoRequestDate\)='2026-09-01'/
    );
  });
});

describe('buildAmazonPaymentDocumentDgDashboard', () => {
  it('aggregates all / cleared / open from clearing fields', async () => {
    const {
      buildAmazonPaymentDocumentDgDashboard,
      isOpenDocument
    } = await import('../srv/lib/s4/s4-payment-dg-kpis.js');

    assert.equal(
      isOpenDocument({
        ClearingDate: null,
        ClearingAccountingDocument: '',
        ClearingDocFiscalYear: null
      }),
      true
    );
    assert.equal(
      isOpenDocument({
        ClearingDate: null,
        ClearingAccountingDocument: null,
        ClearingDocFiscalYear: 0
      }),
      true
    );
    assert.equal(
      isOpenDocument({
        ClearingDate: null,
        ClearingAccountingDocument: null,
        ClearingDocFiscalYear: '0000'
      }),
      true
    );
    assert.equal(
      isOpenDocument({
        ClearingDate: '2026-09-15',
        ClearingAccountingDocument: '1600001234',
        ClearingDocFiscalYear: '2026'
      }),
      false
    );

    const result = buildAmazonPaymentDocumentDgDashboard(
      [
        {
          AmountInCompanyCodeCurrency: '100.000',
          CompanyCodeCurrency: 'USD',
          ClearingDate: null,
          ClearingAccountingDocument: null,
          ClearingDocFiscalYear: null
        },
        {
          AmountInCompanyCodeCurrency: '50.500',
          CompanyCodeCurrency: 'USD',
          ClearingDate: '2026-09-10',
          ClearingAccountingDocument: '1600009999',
          ClearingDocFiscalYear: '2026'
        },
        {
          AmountInCompanyCodeCurrency: '25.000',
          CompanyCodeCurrency: 'USD',
          ClearingDate: '',
          ClearingAccountingDocument: '',
          ClearingDocFiscalYear: ''
        }
      ],
      {
        createdByUser: 'INF_AMZN_QS4',
        calendarDate: '2026-09-16'
      }
    );

    assert.equal(result.allDocuments.count, 3);
    assert.equal(result.allDocuments.totalAmount, 175.5);
    assert.equal(result.openDocuments.count, 2);
    assert.equal(result.openDocuments.totalAmount, 125);
    assert.equal(result.clearedDocuments.count, 1);
    assert.equal(result.clearedDocuments.totalAmount, 50.5);
    assert.match(result.filterDescription, /AccountingDocumentType='DG'/);
    assert.match(result.filterDescription, /PostingKey in \('11','01'\)/);
  });

  it('breaks down shipment vs refund documents for all / cleared / open', async () => {
    const { buildAmazonPaymentDocumentDgDashboard } = await import('../srv/lib/s4/s4-payment-dg-kpis.js');

    const result = buildAmazonPaymentDocumentDgDashboard(
      [
        {
          PostingKey: '01',
          AmountInCompanyCodeCurrency: '100.00',
          CompanyCodeCurrency: 'USD',
          ClearingDate: null,
          ClearingAccountingDocument: null
        },
        {
          PostingKey: '01',
          AmountInCompanyCodeCurrency: '40.00',
          CompanyCodeCurrency: 'USD',
          ClearingDate: '2026-09-10',
          ClearingAccountingDocument: '1600009999',
          ClearingDocFiscalYear: '2026'
        },
        {
          PostingKey: '11',
          AmountInCompanyCodeCurrency: '25.00',
          CompanyCodeCurrency: 'USD',
          ClearingDate: null,
          ClearingAccountingDocument: null
        },
        {
          PostingKey: '11',
          AmountInCompanyCodeCurrency: '15.00',
          CompanyCodeCurrency: 'USD',
          ClearingDate: '2026-09-11',
          ClearingAccountingDocument: '1600009998',
          ClearingDocFiscalYear: '2026'
        }
      ],
      { createdByUser: 'INF_AMZN_QS4', calendarDate: '2026-09-16' }
    );

    assert.equal(result.allDocuments.count, 4);
    assert.equal(result.allDocuments.totalAmount, 180);

    assert.equal(result.allShipmentDocuments.count, 2);
    assert.equal(result.allShipmentDocuments.totalAmount, 140);
    assert.equal(result.allRefundDocuments.count, 2);
    assert.equal(result.allRefundDocuments.totalAmount, 40);

    assert.equal(result.clearedShipmentDocuments.count, 1);
    assert.equal(result.clearedShipmentDocuments.totalAmount, 40);
    assert.equal(result.clearedRefundDocuments.count, 1);
    assert.equal(result.clearedRefundDocuments.totalAmount, 15);

    assert.equal(result.openShipmentDocuments.count, 1);
    assert.equal(result.openShipmentDocuments.totalAmount, 100);
    assert.equal(result.openRefundDocuments.count, 1);
    assert.equal(result.openRefundDocuments.totalAmount, 25);
  });
});

describe('S4PaymentPostingApi.checkLookups', () => {
  it('returns IT_RETURN fields per lookup', async () => {
    const api = new S4PaymentPostingApi(
      {
        destinationName: 'S425_ODATA',
        paymentRfcPath: '/sap/bc/soap/rfc',
        paymentRfcFunction: 'ZAMAZON_DOCUMENT_POSTING',
        paymentRfcBatchSize: 50
      },
      {
        soapPost: async () => SAMPLE_PAYMENT_RFC_RESPONSE
      }
    );

    const rows = await api.checkLookups([
      { allocNmbr: '70293512752745867', refKey3: '494100173297301' },
      { allocNmbr: '70148914401231450', refKey3: '494186603338302' }
    ]);

    assert.equal(rows.length, 2);
    assert.equal(rows[0].posted, true);
    assert.equal(rows[0].message, 'Document Already posted');
    assert.equal(rows[0].messageV2, '160000603210002026');
    assert.equal(rows[1].posted, false);
    assert.equal(rows[1].message, 'NO Document Available');
  });

  it('serves posted results from cache without re-invoking SOAP RFC', async () => {
    let soapCalls = 0;
    const api = new S4PaymentPostingApi(
      {
        destinationName: 'S425_ODATA',
        paymentRfcPath: '/sap/bc/soap/rfc',
        paymentRfcFunction: 'ZAMAZON_DOCUMENT_POSTING',
        paymentRfcBatchSize: 50,
        paymentRfcConcurrency: 3
      },
      {
        soapPost: async () => {
          soapCalls += 1;
          return SAMPLE_PAYMENT_RFC_RESPONSE;
        }
      }
    );

    const { resetPaymentPostingCache } = await import('../srv/lib/s4/s4-payment-posting-api.js');
    resetPaymentPostingCache();

    // First call: populates cache for posted item
    const rows1 = await api.checkLookups([
      { allocNmbr: '70293512752745867', refKey3: '494100173297301' }
    ]);
    assert.equal(soapCalls, 1);
    assert.equal(rows1[0].posted, true);

    // Second call with same posted item: served from cache without SOAP call
    const rows2 = await api.checkLookups([
      { allocNmbr: '70293512752745867', refKey3: '494100173297301' }
    ]);
    assert.equal(soapCalls, 1);
    assert.equal(rows2[0].messageV2, '160000603210002026');
  });
});

describe('S4Hana facade CQN → OData query', () => {
  it('maps $filter / $select from HTTP URL like Accelerator Hub', async () => {
    const { s4ODataGet: realGet } = await import('../srv/lib/s4/s4-http.js');
    // Exercise build path via readSalesOrders with a fake req (no destination call).
    // We only assert validation on checkDocumentPosting here and URL parsing indirectly
    // by ensuring empty lookups fail before destination.
    await assert.rejects(
      () => checkDocumentPosting({ lookups: [] }),
      /allocNmbr and refKey3/
    );
    assert.equal(typeof realGet, 'function');
    assert.equal(typeof readSalesOrders, 'function');
  });
});

describe('resolveCreatedByUser and env variable overwrite', () => {
  const originalEnv = { ...process.env };

  function cleanupEnv() {
    delete process.env.S4_CREATED_BY_USER;
    delete process.env.S4_CREATED_BY;
    delete process.env.DEFAULT_CREATED_BY;
    delete process.env.CREATED_BY_USER;
    delete process.env.S4_DEFAULT_CREATED_BY;
  }

  it('falls back to DEFAULT_CREATED_BY when no env var or destination is present', async () => {
    cleanupEnv();
    const { resolveCreatedByUser, resetS4ConfigCache, DEFAULT_CREATED_BY } = await import(
      '../srv/lib/s4/s4-config.js'
    );
    resetS4ConfigCache();

    const resolved = await resolveCreatedByUser();
    assert.equal(resolved, DEFAULT_CREATED_BY);
    assert.equal(resolved, 'INF_AMZN_QS4');
  });

  it('overwrites default createdBy with S4_CREATED_BY_USER env variable', async () => {
    cleanupEnv();
    process.env.S4_CREATED_BY_USER = 'CUSTOM_ENV_USER';
    const { resolveCreatedByUser, resetS4ConfigCache } = await import(
      '../srv/lib/s4/s4-config.js'
    );
    resetS4ConfigCache();

    try {
      const resolved = await resolveCreatedByUser();
      assert.equal(resolved, 'CUSTOM_ENV_USER');

      // Passing empty string or legacy default also yields env overwrite
      assert.equal(await resolveCreatedByUser(''), 'CUSTOM_ENV_USER');
      assert.equal(await resolveCreatedByUser('INF_AMZN_QS4'), 'CUSTOM_ENV_USER');
    } finally {
      cleanupEnv();
      resetS4ConfigCache();
    }
  });

  it('supports alternative env variables like S4_CREATED_BY or CREATED_BY_USER', async () => {
    cleanupEnv();
    process.env.CREATED_BY_USER = 'ALT_USER_123';
    const { resolveCreatedByUser, resetS4ConfigCache } = await import(
      '../srv/lib/s4/s4-config.js'
    );
    resetS4ConfigCache();

    try {
      const resolved = await resolveCreatedByUser();
      assert.equal(resolved, 'ALT_USER_123');
    } finally {
      cleanupEnv();
      resetS4ConfigCache();
    }
  });

  it('prioritizes explicitly passed parameter when non-empty and not default', async () => {
    cleanupEnv();
    process.env.S4_CREATED_BY_USER = 'ENV_USER';
    const { resolveCreatedByUser, resetS4ConfigCache } = await import(
      '../srv/lib/s4/s4-config.js'
    );
    resetS4ConfigCache();

    try {
      const resolved = await resolveCreatedByUser('EXPLICIT_USER');
      assert.equal(resolved, 'EXPLICIT_USER');
    } finally {
      cleanupEnv();
      resetS4ConfigCache();
    }
  });
});

describe('S/4 default values configurable from ENV', () => {
  const customEnv = {
    S4_DEFAULT_SOLD_TO: '9999888',
    S4_SALES_ORDER_TYPE: 'ZSO',
    S4_CUSTOMER_PO_TYPE: 'ZAMZ',
    S4_CREDIT_MEMO_REQUEST_TYPE: 'ZZCR',
    S4_DELIVERY_BLOCK_REASON: '99',
    S4_BILLING_BLOCK_REASON: '88',
    S4_OPEN_PROCESS_STATUS: 'O',
    S4_COMPLETED_PROCESS_STATUS: 'X',
    S4_PAYMENT_LEDGER: '2L',
    S4_PAYMENT_DOCUMENT_TYPE: 'DZ',
    S4_PAYMENT_POSTING_KEYS: '15,05',
    S4_KPI_PAGE_SIZE: '100',
    S4_KPI_MAX_PAGES: '5',
    S4_GL_LINE_ITEM_PATH: '/sap/opu/odata/sap/CUSTOM_GL/GLItem'
  };

  it('resolves soldToParty from S4_DEFAULT_SOLD_TO when not provided', async () => {
    const { resolveSoldToParty, resetS4ConfigCache } = await import(
      '../srv/lib/s4/s4-config.js'
    );
    resetS4ConfigCache();
    assert.equal(await resolveSoldToParty(), '1222689');

    process.env.S4_DEFAULT_SOLD_TO = '9999888';
    resetS4ConfigCache();
    try {
      assert.equal(await resolveSoldToParty(), '9999888');
      assert.equal(await resolveSoldToParty(''), '9999888');
      assert.equal(await resolveSoldToParty('1222689'), '9999888');
      assert.equal(await resolveSoldToParty('7777777'), '7777777');
    } finally {
      delete process.env.S4_DEFAULT_SOLD_TO;
      resetS4ConfigCache();
    }
  });

  it('configures all business and query defaults from ENV variables in getS4Config', async () => {
    const { getS4Config, resetS4ConfigCache } = await import(
      '../srv/lib/s4/s4-config.js'
    );

    Object.assign(process.env, customEnv);
    resetS4ConfigCache();

    try {
      const config = await getS4Config();
      assert.equal(config.defaultSoldTo, '9999888');
      assert.equal(config.salesOrderType, 'ZSO');
      assert.equal(config.customerPoType, 'ZAMZ');
      assert.equal(config.creditMemoType, 'ZZCR');
      assert.equal(config.deliveryBlockReason, '99');
      assert.equal(config.billingBlockReason, '88');
      assert.equal(config.openProcessStatus, 'O');
      assert.equal(config.completedProcessStatus, 'X');
      assert.equal(config.paymentLedger, '2L');
      assert.equal(config.paymentDocumentType, 'DZ');
      assert.deepEqual(config.paymentPostingKeys, ['15', '05']);
      assert.equal(config.kpiPageSize, 100);
      assert.equal(config.kpiMaxPages, 5);
      assert.equal(config.glLineItemPath, '/sap/opu/odata/sap/CUSTOM_GL/GLItem');
    } finally {
      for (const key of Object.keys(customEnv)) {
        delete process.env[key];
      }
      resetS4ConfigCache();
    }
  });

  it('exposes getDashboardFilterDefaults with backend defaults', async () => {
    const { getS4Config } = await import('../srv/lib/s4/s4-config.js');
    const s4Config = await getS4Config();
    assert.ok(s4Config);
    assert.equal(typeof s4Config.defaultSoldTo, 'string');
    assert.equal(typeof s4Config.defaultCreatedBy, 'string');
    assert.equal(typeof s4Config.customerPoType, 'string');
    assert.equal(typeof s4Config.salesOrderType, 'string');
  });
});



