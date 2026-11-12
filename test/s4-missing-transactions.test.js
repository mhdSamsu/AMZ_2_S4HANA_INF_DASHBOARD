'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildShipmentCustomerReference,
  collectRefundLookupKeys,
  collectReleasedPaymentLookups,
  collectReleasedShipmentPaymentLookups,
  collectShipmentCustomerReferences,
  filterMissingTransactions,
  isReleasedShipment,
  isTransactionPostedInS4,
  matchReleasedTransactionWithS4,
  applyS4ReconciliationStatus,
  indexS4DocumentsByReference,
  extractDeferredTransactionId,
  isReleasedTransaction,
  matchReleasedWithDeferredTransactions
} from '../srv/lib/s4/s4-sales-order-match.js';
import {
  amazonOrderIdWithoutDashes,
  buildPaymentPostingSoapEnvelope,
  formatPaymentPostedDateKey,
  isDocumentAlreadyPosted,
  isDocumentNotAvailable,
  parsePaymentPostingReturns,
  paymentLookupKey,
  S4PaymentPostingApi
} from '../srv/lib/s4/s4-payment-posting-api.js';
import {
  buildODataBatchBody,
  parseODataBatchResponse,
  splitEntityPath,
  assertTrustAllAllowed
} from '../srv/lib/s4/s4-http.js';
import { S4SalesOrderApi, resetSalesOrderCache } from '../srv/lib/s4/s4-sales-order-api.js';
import {
  buildRefundLookupFilter,
  S4CreditMemoApi,
  resetCreditMemoCache
} from '../srv/lib/s4/s4-credit-memo-api.js';
import {
  extractRelatedIdentifier,
  extractTransactionSkus
} from '../srv/lib/enrich/enrich-transactions.js';

function shipmentTx(overrides = {}) {
  return {
    transactionType: 'Shipment',
    transactionId: 'ship-1',
    relatedIdentifiers: [
      { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' },
      { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'X1Y2Z3' }
    ],
    totalAmount: { currencyCode: 'USD', currencyAmount: 40 },
    ...overrides
  };
}

function refundTx(overrides = {}) {
  return {
    transactionType: 'Refund',
    transactionId: 'ref-1',
    relatedIdentifiers: [
      { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' },
      { relatedIdentifierName: 'REFUND_ID', relatedIdentifierValue: 'amzn1.refund.abc123' }
    ],
    totalAmount: { currencyCode: 'USD', currencyAmount: -25.5 },
    items: [
      {
        contexts: [{ contextType: 'ProductContext', sku: 'SKU-A' }],
        relatedIdentifiers: []
      },
      {
        contexts: [{ contextType: 'ProductContext', sku: 'SKU-B' }],
        relatedIdentifiers: []
      }
    ],
    ...overrides
  };
}

describe('OData $batch helpers', () => {
  it('splits entity path into service root and entity', () => {
    assert.deepEqual(
      splitEntityPath('/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder'),
      {
        serviceRootPath: '/sap/opu/odata/sap/API_SALES_ORDER_SRV',
        entityName: 'A_SalesOrder'
      }
    );
  });

  it('builds multipart body with CRLF and GET parts', () => {
    const body = buildODataBatchBody('batch_x', [
      "A_SalesOrder?%24filter=PurchaseOrderByCustomer%20eq%20'a'"
    ]);
    assert.match(body, /^--batch_x\r\n/);
    assert.match(body, /GET A_SalesOrder\?/);
    assert.match(body, /--batch_x--/);
  });

  it('parses multipart batch response JSON parts', () => {
    const boundary = 'batch_resp';
    const payload = JSON.stringify({
      d: { results: [{ SalesOrder: '1' }] }
    });
    const body = [
      `--${boundary}`,
      'Content-Type: application/http',
      '',
      'HTTP/1.1 200 OK',
      'Content-Type: application/json',
      '',
      payload,
      `--${boundary}--`,
      ''
    ].join('\r\n');

    const parts = parseODataBatchResponse(
      `multipart/mixed; boundary=${boundary}`,
      body
    );
    assert.equal(parts.length, 1);
    assert.equal(parts[0].d.results[0].SalesOrder, '1');
  });

  it('fails batch parts without echoing response body', () => {
    const boundary = 'batch_err';
    const body = [
      `--${boundary}`,
      'Content-Type: application/http',
      '',
      'HTTP/1.1 400 Bad Request',
      'Content-Type: application/json',
      '',
      '{"error":{"message":"secret customer ref"}}',
      `--${boundary}--`,
      ''
    ].join('\r\n');

    assert.throws(
      () =>
        parseODataBatchResponse(`multipart/mixed; boundary=${boundary}`, body),
      (err) =>
        err.code === 'S4_API_ERROR' &&
        !String(err.message).includes('secret customer ref')
    );
  });
});

describe('extract helpers for S/4 matching', () => {
  it('reads SHIPMENT_ID and SKUs', () => {
    const tx = shipmentTx();
    assert.equal(extractRelatedIdentifier(tx, 'SHIPMENT_ID'), 'X1Y2Z3');
    assert.deepEqual(extractTransactionSkus(refundTx()), ['SKU-A', 'SKU-B']);
  });
});

describe('buildShipmentCustomerReference', () => {
  it('joins OrderID-ShipmentID', () => {
    assert.equal(
      buildShipmentCustomerReference(shipmentTx()),
      '111-2222222-3333333-X1Y2Z3'
    );
  });

  it('returns null when shipment id is missing', () => {
    assert.equal(
      buildShipmentCustomerReference(
        shipmentTx({
          relatedIdentifiers: [
            { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' }
          ]
        })
      ),
      null
    );
  });
});

describe('isTransactionPostedInS4', () => {
  it('matches shipment by customer reference', () => {
    const salesOrders = [
      {
        customerReference: '111-2222222-3333333-X1Y2Z3'
      }
    ];
    assert.equal(isTransactionPostedInS4(shipmentTx(), salesOrders, []), true);
    assert.equal(
      isTransactionPostedInS4(shipmentTx(), [{ customerReference: 'other' }], []),
      false
    );
  });

  it('matches refund by PurchaseOrderByCustomer = REFUND_ID', () => {
    const creditMemos = [{ customerReference: 'amzn1.refund.abc123' }];
    assert.equal(isTransactionPostedInS4(refundTx(), [], creditMemos), true);
  });

  it('does not match refund PO path on OrderID', () => {
    const creditMemos = [{ customerReference: '111-2222222-3333333' }];
    assert.equal(isTransactionPostedInS4(refundTx(), [], creditMemos), false);
  });

  it('rejects refund when REFUND_ID does not match credit memo', () => {
    const creditMemos = [{ customerReference: 'other-refund' }];
    assert.equal(isTransactionPostedInS4(refundTx(), [], creditMemos), false);
  });

  it('rejects refund when REFUND_ID is missing', () => {
    const tx = refundTx({
      relatedIdentifiers: [
        { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' }
      ]
    });
    const creditMemos = [{ customerReference: 'amzn1.refund.abc123' }];
    assert.equal(isTransactionPostedInS4(tx, [], creditMemos), false);
  });
});

describe('assertTrustAllAllowed', () => {
  it('blocks TrustAll when NODE_ENV=production', () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      assert.throws(
        () =>
          assertTrustAllAllowed({
            originalProperties: { TrustAll: 'true' }
          }),
        /not allowed in production/
      );
    } finally {
      process.env.NODE_ENV = previous;
    }
  });
});

describe('filterMissingTransactions', () => {
  it('keeps only unposted shipment and refund rows', () => {
    const postedShipment = shipmentTx({ transactionId: 'posted' });
    const missingShipment = shipmentTx({
      transactionId: 'missing',
      relatedIdentifiers: [
        { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '999-0000000-0000000' },
        { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'ABC' }
      ]
    });
    const missingRefund = refundTx({ transactionId: 'missing-refund' });

    const salesOrders = [
      {
        customerReference: '111-2222222-3333333-X1Y2Z3'
      }
    ];
    const creditMemos = [];

    const missing = filterMissingTransactions(
      [postedShipment, missingShipment, missingRefund],
      salesOrders,
      creditMemos
    );

    assert.deepEqual(
      missing.map((t) => t.transactionId),
      ['missing', 'missing-refund']
    );
  });

  it('keeps a Released shipment when the sales order exists but payment is missing', () => {
    const released = shipmentTx({
      transactionId: 'released-no-pay',
      transactionStatus: 'RELEASED'
    });
    const missing = filterMissingTransactions(
      [released],
      [{ customerReference: '111-2222222-3333333-X1Y2Z3' }],
      [],
      new Set()
    );
    assert.deepEqual(
      missing.map((t) => t.transactionId),
      ['released-no-pay']
    );
  });

  it('drops a Released shipment when sales order and payment document both exist', () => {
    const released = shipmentTx({
      transactionId: 'released-paid',
      transactionStatus: 'RELEASED'
    });
    const postedKey = paymentLookupKey(
      amazonOrderIdWithoutDashes('111-2222222-3333333'),
      'X1Y2Z3'
    );
    const missing = filterMissingTransactions(
      [released],
      [{ customerReference: '111-2222222-3333333-X1Y2Z3' }],
      [],
      new Set([postedKey])
    );
    assert.deepEqual(missing, []);
  });

  it('keeps a Released shipment when the sales order is missing', () => {
    const released = shipmentTx({
      transactionId: 'released-no-so',
      transactionStatus: 'RELEASED'
    });
    const missing = filterMissingTransactions([released], [], [], new Set());
    assert.deepEqual(
      missing.map((t) => t.transactionId),
      ['released-no-so']
    );
  });

  it('does not call payment keys for Deferred shipments', () => {
    assert.equal(isReleasedShipment(shipmentTx({ transactionStatus: 'DEFERRED' })), false);
    const deferred = shipmentTx({
      transactionId: 'deferred-so',
      transactionStatus: 'DEFERRED'
    });
    const missing = filterMissingTransactions(
      [deferred],
      [{ customerReference: '111-2222222-3333333-X1Y2Z3' }],
      [],
      new Set()
    );
    assert.deepEqual(missing, []);
  });

  it('handles DEFERRED_RELEASED shipments in delta filterMissingTransactions', () => {
    assert.equal(isReleasedShipment(shipmentTx({ transactionStatus: 'DEFERRED_RELEASED' })), false);
    const missingShipment = shipmentTx({
      transactionId: 'def-rel-missing',
      transactionStatus: 'DEFERRED_RELEASED'
    });
    const postedShipment = shipmentTx({
      transactionId: 'def-rel-posted',
      transactionStatus: 'DEFERRED_RELEASED',
      relatedIdentifiers: [
        { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '999-9999999-9999999' },
        { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'SO_EXISTS' }
      ]
    });
    const missing = filterMissingTransactions(
      [missingShipment, postedShipment],
      [{ customerReference: '999-9999999-9999999-SO_EXISTS' }],
      [],
      new Set()
    );
    assert.deepEqual(
      missing.map((t) => t.transactionId),
      ['def-rel-missing']
    );
  });

  it('keeps a Released refund when the credit memo exists but payment is missing', () => {
    const released = refundTx({
      transactionId: 'released-refund-no-pay',
      transactionStatus: 'RELEASED',
      postedDate: '2026-09-02T15:52:32-07:00'
    });
    const missing = filterMissingTransactions(
      [released],
      [],
      [{ customerReference: 'amzn1.refund.abc123' }],
      new Set()
    );
    assert.deepEqual(
      missing.map((t) => t.transactionId),
      ['released-refund-no-pay']
    );
  });

  it('drops a Released refund when credit memo and payment document both exist', () => {
    const postedDate = '2026-09-02T15:52:32-07:00';
    const released = refundTx({
      transactionId: 'released-refund-paid',
      transactionStatus: 'RELEASED',
      postedDate
    });
    const postedKey = paymentLookupKey(
      amazonOrderIdWithoutDashes('111-2222222-3333333'),
      formatPaymentPostedDateKey(postedDate)
    );
    const missing = filterMissingTransactions(
      [released],
      [],
      [{ customerReference: 'amzn1.refund.abc123' }],
      new Set([postedKey])
    );
    assert.deepEqual(missing, []);
  });

  it('keeps a Released refund when the credit memo is missing', () => {
    const released = refundTx({
      transactionId: 'released-refund-no-cm',
      transactionStatus: 'RELEASED',
      postedDate: '2026-09-02T15:52:32-07:00'
    });
    const missing = filterMissingTransactions([released], [], [], new Set());
    assert.deepEqual(
      missing.map((t) => t.transactionId),
      ['released-refund-no-cm']
    );
  });

  it('drops a Deferred refund when the credit memo exists (no payment RFC)', () => {
    const deferred = refundTx({
      transactionId: 'deferred-refund-cm',
      transactionStatus: 'DEFERRED',
      postedDate: '2026-09-02T15:52:32-07:00'
    });
    const missing = filterMissingTransactions(
      [deferred],
      [],
      [{ customerReference: 'amzn1.refund.abc123' }],
      new Set()
    );
    assert.deepEqual(missing, []);
  });

  it('collects RFC lookups for Released refunds that have a credit memo', () => {
    const lookups = collectReleasedPaymentLookups(
      [
        refundTx({
          transactionStatus: 'RELEASED',
          postedDate: '2026-09-02T15:52:32-07:00'
        }),
        refundTx({
          transactionId: 'deferred',
          transactionStatus: 'DEFERRED',
          postedDate: '2026-09-02T15:52:32-07:00'
        }),
        refundTx({
          transactionId: 'no-cm',
          transactionStatus: 'RELEASED',
          postedDate: '2026-09-02T15:52:32-07:00',
          relatedIdentifiers: [
            { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '999-0000000-0000000' },
            { relatedIdentifierName: 'REFUND_ID', relatedIdentifierValue: 'amzn1.refund.other' }
          ]
        })
      ],
      [],
      [{ customerReference: 'amzn1.refund.abc123' }]
    );
    assert.deepEqual(lookups, [
      { allocNmbr: '11122222223333333', refKey3: '202609021552320700' }
    ]);
  });

  it('collects RFC lookups only for Released shipments that have a sales order', () => {
    const lookups = collectReleasedShipmentPaymentLookups(
      [
        shipmentTx({ transactionStatus: 'RELEASED' }),
        shipmentTx({
          transactionStatus: 'DEFERRED',
          relatedIdentifiers: [
            { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-0000000-0000000' },
            { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'DEF' }
          ]
        }),
        shipmentTx({
          transactionId: 'no-so',
          transactionStatus: 'RELEASED',
          relatedIdentifiers: [
            { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '999-0000000-0000000' },
            { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'ABC' }
          ]
        })
      ],
      [{ customerReference: '111-2222222-3333333-X1Y2Z3' }]
    );
    assert.deepEqual(lookups, [
      { allocNmbr: '11122222223333333', refKey3: 'X1Y2Z3' }
    ]);
  });

  it('collects shipment refs and refund IDs separately', () => {
    const shipmentRefs = collectShipmentCustomerReferences([shipmentTx(), refundTx()]);
    const refundIds = collectRefundLookupKeys([shipmentTx(), refundTx()]);
    assert.deepEqual(shipmentRefs, ['111-2222222-3333333-X1Y2Z3']);
    assert.deepEqual(refundIds, ['amzn1.refund.abc123']);
  });
});

describe('S4SalesOrderApi', () => {
  it('queries S/4 via OData $batch with filter chunks', async () => {
    const calls = [];
    const api = new S4SalesOrderApi(
      {
        destinationName: 'S4HANA_SALES',
        salesOrderPath: '/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder',
        shipmentCustomerRefField: 'PurchaseOrderByCustomer',
        filterBatchSize: 2,
        batchMaxRequests: 50
      },
      {
        httpBatch: async (opts) => {
          calls.push(opts);
          return opts.queries.map(() => ({
            d: {
              results: [
                {
                  SalesOrder: '5000001',
                  PurchaseOrderByCustomer: '111-2222222-3333333'
                }
              ]
            }
          }));
        }
      }
    );

    const rows = await api.findByCustomerReferences([
      'ref-1',
      'ref-2',
      'ref-3'
    ]);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].queries.length, 2);
    assert.match(
      calls[0].queries[0].$filter,
      /PurchaseOrderByCustomer eq 'ref-1'/
    );
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], {
      salesOrder: '5000001',
      customerReference: '111-2222222-3333333',
      assignment: '',
      assignmentReference: '',
      documentDate: '',
      totalAmount: 0,
      currency: 'USD',
      deliveryBlockReason: '',
      overallSDProcessStatus: ''
    });
  });

  it('queries findByCustomerReferences live without caching on repeated calls', async () => {
    resetSalesOrderCache();
    let batchCalls = 0;
    const api = new S4SalesOrderApi(
      {
        destinationName: 'S4HANA_SALES',
        salesOrderPath: '/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder',
        shipmentCustomerRefField: 'PurchaseOrderByCustomer',
        filterBatchSize: 10,
        batchMaxRequests: 50
      },
      {
        httpBatch: async (opts) => {
          batchCalls += 1;
          return opts.queries.map(() => ({
            d: {
              results: [
                {
                  SalesOrder: '5000001',
                  PurchaseOrderByCustomer: 'ref-cached-1',
                  TotalNetAmount: '150.00',
                  TransactionCurrency: 'USD'
                }
              ]
            }
          }));
        }
      }
    );

    const rows1 = await api.findByCustomerReferences(['ref-cached-1']);
    assert.equal(batchCalls, 1);
    assert.equal(rows1.length, 1);
    assert.equal(rows1[0].salesOrder, '5000001');

    // Repeated call directly re-invokes $batch (no cache)
    const rows2 = await api.findByCustomerReferences(['ref-cached-1']);
    assert.equal(batchCalls, 2);
    assert.equal(rows2.length, 1);
    assert.equal(rows2[0].salesOrder, '5000001');
  });
});

describe('S4CreditMemoApi', () => {
  it('queries credit memos by REFUND_ID via OData $batch', async () => {
    const calls = [];
    const api = new S4CreditMemoApi(
      {
        destinationName: 'S4HANA_SALES',
        creditMemoPath:
          '/sap/opu/odata/sap/API_CREDIT_MEMO_REQUEST_SRV/A_CreditMemoRequest',
        refundCustomerRefField: 'PurchaseOrderByCustomer',
        filterBatchSize: 2,
        batchMaxRequests: 50
      },
      {
        httpBatch: async (opts) => {
          calls.push(opts);
          return opts.queries.map(() => ({
            d: {
              results: [
                {
                  PurchaseOrderByCustomer: 'amzn1.refund.abc123'
                }
              ]
            }
          }));
        }
      }
    );

    const rows = await api.findByCustomerReferences(['rid-1', 'rid-2', 'rid-3']);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].queries.length, 2);
    assert.equal(
      calls[0].queries[0].$select,
      'CreditMemoRequest,PurchaseOrderByCustomer,AssignmentReference,TotalNetAmount,TransactionCurrency,HeaderBillingBlockReason,OverallSDProcessStatus,CreditMemoRequestDate,CreationDate'
    );
    assert.equal(calls[0].queries[0].$expand, undefined);
    assert.match(
      calls[0].queries[0].$filter,
      /PurchaseOrderByCustomer eq 'rid-1' or PurchaseOrderByCustomer eq 'rid-2'/
    );
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], {
      creditMemoRequest: null,
      salesOrder: null,
      customerReference: 'amzn1.refund.abc123',
      assignment: '',
      assignmentReference: '',
      documentDate: '',
      totalAmount: 0,
      currency: 'USD',
      headerBillingBlockReason: '',
      overallSDProcessStatus: ''
    });
  });

  it('builds refund lookup filter with REFUND_ID only', () => {
    const filter = buildRefundLookupFilter(
      ['amzn1.refund.xyz', 'amzn1.refund.abc'],
      'PurchaseOrderByCustomer'
    );
    assert.equal(
      filter,
      "PurchaseOrderByCustomer eq 'amzn1.refund.xyz' or PurchaseOrderByCustomer eq 'amzn1.refund.abc'"
    );
  });

  it('queries findByCustomerReferences live without caching on repeated calls', async () => {
    resetCreditMemoCache();
    let batchCalls = 0;
    const api = new S4CreditMemoApi(
      {
        destinationName: 'S4HANA_SALES',
        creditMemoPath: '/sap/opu/odata/sap/API_CREDIT_MEMO_REQUEST_SRV/A_CreditMemoRequest',
        refundCustomerRefField: 'PurchaseOrderByCustomer',
        filterBatchSize: 10,
        batchMaxRequests: 50
      },
      {
        httpBatch: async (opts) => {
          batchCalls += 1;
          return opts.queries.map(() => ({
            d: {
              results: [
                {
                  CreditMemoRequest: '6000001',
                  PurchaseOrderByCustomer: 'amzn-refund-cached-1',
                  TotalNetAmount: '50.00',
                  TransactionCurrency: 'USD'
                }
              ]
            }
          }));
        }
      }
    );

    const rows1 = await api.findByCustomerReferences(['amzn-refund-cached-1']);
    assert.equal(batchCalls, 1);
    assert.equal(rows1.length, 1);
    assert.equal(rows1[0].creditMemoRequest, '6000001');

    // Repeated call directly re-invokes $batch (no cache)
    const rows2 = await api.findByCustomerReferences(['amzn-refund-cached-1']);
    assert.equal(batchCalls, 2);
    assert.equal(rows2.length, 1);
    assert.equal(rows2[0].creditMemoRequest, '6000001');
  });
});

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

describe('S4PaymentPostingApi', () => {
  it('compacts PostedDate to REF_KEY_3 YYYYMMDDHHmmssZZZZ', () => {
    assert.equal(
      formatPaymentPostedDateKey('2026-09-02T15:52:32-07:00'),
      '202609021552320700'
    );
    assert.equal(
      formatPaymentPostedDateKey('2026-09-02T22:52:32Z'),
      '202609022252320000'
    );
    assert.equal(
      formatPaymentPostedDateKey('2026-09-02T22:52:32Z', 'America/Los_Angeles'),
      '202609021552320700'
    );
  });

  it('builds MODE=R SOAP with ALLOC_NMBR without dashes and REF_KEY_3=SHIPMENT_ID', () => {
    const xml = buildPaymentPostingSoapEnvelope(
      [
        {
          serial: '01',
          allocNmbr: amazonOrderIdWithoutDashes('111-2222222-3333333'),
          refKey3: 'X1Y2Z3'
        }
      ]
    );
    assert.match(xml, /<MODE>R<\/MODE>/);
    assert.match(xml, /<ALLOC_NMBR>11122222223333333<\/ALLOC_NMBR>/);
    assert.match(xml, /<REF_KEY_3>X1Y2Z3<\/REF_KEY_3>/);
    assert.match(xml, /<SERIAL_NUMBER>01<\/SERIAL_NUMBER>/);
    assert.doesNotMatch(xml, /<GL_ACCOUNT>/);
    assert.doesNotMatch(xml, /<COMP_CODE>/);
    assert.doesNotMatch(xml, /<ITEM_TEXT>/);
  });

  it('parses Document Already posted vs NO Document Available', () => {
    const returns = parsePaymentPostingReturns(SAMPLE_PAYMENT_RFC_RESPONSE);
    assert.equal(returns.length, 2);
    assert.equal(isDocumentAlreadyPosted(returns[0]), true);
    assert.equal(isDocumentNotAvailable(returns[0]), false);
    assert.equal(isDocumentAlreadyPosted(returns[1]), false);
    assert.equal(isDocumentNotAvailable(returns[1]), true);
  });

  it('maps RFC returns to posted ALLOC_NMBR|REF_KEY_3 keys', async () => {
    const calls = [];
    const api = new S4PaymentPostingApi(
      {
        destinationName: 'S425_ODATA',
        paymentRfcPath: '/sap/bc/soap/rfc',
        paymentRfcFunction: 'ZAMAZON_DOCUMENT_POSTING',
        paymentRfcBatchSize: 50
      },
      {
        soapPost: async (opts) => {
          calls.push(opts);
          return SAMPLE_PAYMENT_RFC_RESPONSE;
        }
      }
    );

    const posted = await api.findPostedKeys([
      { allocNmbr: '70293512752745867', refKey3: '494100173297301' },
      { allocNmbr: '70148914401231450', refKey3: '494186603338302' }
    ]);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, '/sap/bc/soap/rfc');
    assert.match(calls[0].body, /<ALLOC_NMBR>70293512752745867<\/ALLOC_NMBR>/);
    assert.deepEqual([...posted], ['70293512752745867|494100173297301']);
  });

  it('throws on SOAP fault without echoing the body', () => {
    const xml = `<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/">
      <SOAP-ENV:Body>
        <SOAP-ENV:Fault><faultstring>secret dump</faultstring></SOAP-ENV:Fault>
      </SOAP-ENV:Body>
    </SOAP-ENV:Envelope>`;
    assert.throws(
      () => parsePaymentPostingReturns(xml),
      (err) =>
        err.code === 'S4_API_ERROR' && !String(err.message).includes('secret dump')
    );
  });
});


describe('matchReleasedTransactionWithS4 and applyS4ReconciliationStatus', () => {
  const salesOrders = [
    {
      salesOrder: '5000001',
      customerReference: '111-2222222-3333333-X1Y2Z3',
      assignment: '11122222223333333',
      assignmentReference: '11122222223333333'
    }
  ];

  const creditMemos = [
    {
      creditMemoRequest: '6000002',
      customerReference: 'amzn1.refund.abc123',
      assignment: '11144444445555555',
      assignmentReference: '11144444445555555'
    }
  ];

  it('matches Released Shipment to S/4 sales order and extracts assignment', () => {
    const tx = shipmentTx({ transactionStatus: 'RELEASED' });
    const match = matchReleasedTransactionWithS4(tx, salesOrders, creditMemos);
    assert.equal(match.isCreated, true);
    assert.equal(match.salesOrder, '5000001');
    assert.equal(match.customerReference, '111-2222222-3333333-X1Y2Z3');
    assert.equal(match.assignment, '11122222223333333');
  });

  it('matches Released Refund to S/4 credit memo and extracts assignment', () => {
    const tx = refundTx({ transactionStatus: 'RELEASED' });
    const match = matchReleasedTransactionWithS4(tx, salesOrders, creditMemos);
    assert.equal(match.isCreated, true);
    assert.equal(match.salesOrder, '6000002');
    assert.equal(match.customerReference, 'amzn1.refund.abc123');
    assert.equal(match.assignment, '11144444445555555');
  });

  it('returns isCreated: false when transaction is not in S/4', () => {
    const tx = shipmentTx({
      transactionStatus: 'RELEASED',
      relatedIdentifiers: [
        { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '999-9999999-9999999' },
        { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'NOTFOUND' }
      ]
    });
    const match = matchReleasedTransactionWithS4(tx, salesOrders, creditMemos);
    assert.equal(match.isCreated, false);
    assert.equal(match.salesOrder, null);
    assert.equal(match.customerReference, null);
    assert.equal(match.assignment, null);
  });

  it('matches DEFERRED Shipment to S/4 sales order when present in S/4', () => {
    const tx = shipmentTx({ transactionStatus: 'DEFERRED' });
    const match = matchReleasedTransactionWithS4(tx, salesOrders, creditMemos);
    assert.equal(match.isCreated, true);
    assert.equal(match.salesOrder, '5000001');
    assert.equal(match.customerReference, '111-2222222-3333333-X1Y2Z3');
    assert.equal(match.assignment, '11122222223333333');
  });

  it('returns isCreated: false for non-shipment / non-refund transactions', () => {
    const tx = { transactionType: 'ServiceFee', transactionStatus: 'DEFERRED' };
    const match = matchReleasedTransactionWithS4(tx, salesOrders, creditMemos);
    assert.equal(match.isCreated, false);
  });

  it('applyS4ReconciliationStatus sets ReconcileStatus=Revenue Posted when in S4 and Open when not in S4', () => {
    const txs = [
      shipmentTx({ transactionStatus: 'RELEASED' }),
      refundTx({ transactionStatus: 'RELEASED' }),
      shipmentTx({
        transactionStatus: 'RELEASED',
        relatedIdentifiers: [
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '999-0000000-0000000' },
          { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'OPEN1' }
        ]
      }),
      shipmentTx({ transactionStatus: 'DEFERRED' }),
      shipmentTx({
        transactionStatus: 'DEFERRED',
        relatedIdentifiers: [
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '999-0000000-0000000' },
          { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'DEFOPEN' }
        ]
      })
    ];

    const result = applyS4ReconciliationStatus(txs, salesOrders, creditMemos);

    // 1. Matched Shipment
    assert.equal(result[0].reconcileStatus, 'Revenue Posted');
    assert.equal(result[0].salesOrder, '5000001');
    assert.equal(result[0].customerReference, '111-2222222-3333333-X1Y2Z3');
    assert.equal(result[0].assignment, '11122222223333333');
    assert.equal(result[0].ReconcileStatus, undefined);
    assert.equal(result[0].Salesorder, undefined);
    assert.equal(result[0].CustomerReference, undefined);
    assert.equal(result[0].Assignment, undefined);

    // 2. Matched Refund
    assert.equal(result[1].reconcileStatus, 'Revenue Posted');
    assert.equal(result[1].salesOrder, '6000002');
    assert.equal(result[1].customerReference, 'amzn1.refund.abc123');
    assert.equal(result[1].assignment, '11144444445555555');

    // 3. Unmatched Shipment
    assert.equal(result[2].reconcileStatus, 'Open');
    assert.equal(result[2].salesOrder, null);
    assert.equal(result[2].customerReference, null);
    assert.equal(result[2].assignment, null);

    // 4. Matched Deferred Shipment
    assert.equal(result[3].reconcileStatus, 'Revenue Posted');
    assert.equal(result[3].salesOrder, '5000001');
    assert.equal(result[3].customerReference, '111-2222222-3333333-X1Y2Z3');
    assert.equal(result[3].assignment, '11122222223333333');

    // 5. Unmatched Deferred Shipment
    assert.equal(result[4].reconcileStatus, 'Open');
    assert.equal(result[4].salesOrder, null);
    assert.equal(result[4].customerReference, null);
    assert.equal(result[4].assignment, null);
  });
});

describe('matchReleasedWithDeferredTransactions and deferred RFC matching', () => {
  it('extractDeferredTransactionId extracts from relatedIdentifiers or properties', () => {
    assert.equal(
      extractDeferredTransactionId({
        relatedIdentifiers: [
          { relatedIdentifierName: 'DEFERRED_TRANSACTION_ID', relatedIdentifierValue: 'DEF-100' }
        ]
      }),
      'DEF-100'
    );
    assert.equal(
      extractDeferredTransactionId({
        relatedIdentifiers: [
          { relatedIdentifierName: 'DEFERRED_TRANSACTIONID', relatedIdentifierValue: 'DEF-200' }
        ]
      }),
      'DEF-200'
    );
    assert.equal(
      extractDeferredTransactionId({
        deferredTransactionId: 'DEF-300'
      }),
      'DEF-300'
    );
    assert.equal(
      extractDeferredTransactionId({
        relatedIdentifiers: [
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' }
        ]
      }),
      null
    );
  });

  it('matches released transactions with S/4 ZAMAZON_DEFERRED_TRANSACTIONS RFC (Mode G)', async () => {
    const transactions = [
      {
        transactionId: 'rel-tx-1',
        transactionType: 'Shipment',
        transactionStatus: 'RELEASED',
        relatedIdentifiers: [
          { relatedIdentifierName: 'DEFERRED_TRANSACTION_ID', relatedIdentifierValue: 'DEF-MATCH' },
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-1111111-1111111' },
          { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'SHIP-1' }
        ]
      },
      {
        transactionId: 'rel-tx-2',
        transactionType: 'Refund',
        transactionStatus: 'RELEASED',
        relatedIdentifiers: [
          { relatedIdentifierName: 'DEFERRED_TRANSACTION_ID', relatedIdentifierValue: 'DEF-NOMATCH' },
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-2222222' }
        ]
      },
      {
        transactionId: 'def-tx-3',
        transactionType: 'Shipment',
        transactionStatus: 'DEFERRED',
        relatedIdentifiers: [
          { relatedIdentifierName: 'DEFERRED_TRANSACTION_ID', relatedIdentifierValue: 'DEF-MATCH' }
        ]
      }
    ];

    let queriedIds = null;
    const fakeApi = {
      async getDeferredTransactions(ids) {
        queriedIds = ids;
        return {
          success: true,
          data: [
            {
              transactionId: 'DEF-MATCH',
              postedDate: '2026-10-13T22:08:07Z',
              totalAmount: '13.00'
            }
          ]
        };
      }
    };

    const result = await matchReleasedWithDeferredTransactions(transactions, fakeApi, 'America/Los_Angeles');

    // Only released transactions with DEFERRED_TRANSACTION_ID queried
    assert.deepEqual(queriedIds, ['DEF-MATCH', 'DEF-NOMATCH']);

    // 1. Matched released transaction -> Revenue Posted + deferredTransactionDate in PST
    assert.equal(result[0].reconcileStatus, 'Revenue Posted');
    assert.equal(result[0].deferredTransactionDate, '2026-10-13T15:08:07-07:00');
    assert.equal(result[0].salesOrder, null);
    assert.equal(result[0].customerReference, null);

    // 2. Unmatched released transaction -> left unchanged
    assert.equal(result[1].reconcileStatus, undefined);
    assert.equal(result[1].deferredTransactionDate, undefined);

    // 3. Deferred transaction -> left unchanged (not queried)
    assert.equal(result[2].reconcileStatus, undefined);
  });

  it('preserves existing Revenue Posted status in applyS4ReconciliationStatus', () => {
    const transactions = [
      {
        transactionId: 'rel-1',
        transactionType: 'Shipment',
        transactionStatus: 'RELEASED',
        reconcileStatus: 'Revenue Posted',
        deferredTransactionDate: '2026-10-13T15:08:07-07:00'
      },
      {
        transactionId: 'rel-2',
        transactionType: 'Shipment',
        transactionStatus: 'RELEASED',
        relatedIdentifiers: [
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '999-0000000-0000000' },
          { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'OPEN1' }
        ]
      }
    ];

    const result = applyS4ReconciliationStatus(transactions, [], []);
    assert.equal(result[0].reconcileStatus, 'Revenue Posted');
    assert.equal(result[0].deferredTransactionDate, '2026-10-13T15:08:07-07:00');
    assert.equal(result[1].reconcileStatus, 'Open');
  });

  it('filterMissingTransactions drops transactions with Revenue Posted', () => {
    const tx = {
      transactionType: 'Shipment',
      transactionStatus: 'RELEASED',
      reconcileStatus: 'Revenue Posted'
    };
    const missing = filterMissingTransactions([tx], [], [], new Set());
    assert.deepEqual(missing, []);
  });
});
