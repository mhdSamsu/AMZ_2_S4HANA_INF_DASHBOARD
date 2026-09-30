'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAmazonS4ExceptionRows,
  aggregateAmountMismatchKpis,
  aggregateExceptionKpis
} from '../srv/lib/s4/s4-exception-rows.js';
import { toDocumentDate } from '../srv/lib/s4/s4-odata-dates.js';

function shipmentTx(overrides = {}) {
  return {
    transactionType: 'Shipment',
    transactionId: 'ship-1',
    transactionStatus: 'RELEASED',
    postedDate: '2026-09-16T18:00:00Z',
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
    transactionStatus: 'RELEASED',
    postedDate: '2026-09-16T19:00:00Z',
    relatedIdentifiers: [
      { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' },
      { relatedIdentifierName: 'REFUND_ID', relatedIdentifierValue: 'amzn1.refund.abc123' }
    ],
    totalAmount: { currencyCode: 'USD', currencyAmount: -25.5 },
    ...overrides
  };
}

describe('buildAmazonS4ExceptionRows', () => {
  it('classifies missing order, missing refund, and amount mismatch', () => {
    const rows = buildAmazonS4ExceptionRows(
      [
        shipmentTx(),
        shipmentTx({
          transactionId: 'ship-mismatch',
          relatedIdentifiers: [
            { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' },
            { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'MATCH1' }
          ],
          totalAmount: { currencyCode: 'USD', currencyAmount: 50 }
        }),
        refundTx(),
        refundTx({
          transactionId: 'ref-match',
          relatedIdentifiers: [
            { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' },
            { relatedIdentifierName: 'REFUND_ID', relatedIdentifierValue: 'amzn1.refund.match' }
          ],
          totalAmount: { currencyCode: 'USD', currencyAmount: -10 }
        })
      ],
      [
        {
          customerReference: '111-2222222-3333333-MATCH1',
          salesOrder: '5000001',
          totalAmount: 40,
          currency: 'USD'
        }
      ],
      [
        {
          customerReference: 'amzn1.refund.match',
          creditMemoRequest: '7000001',
          totalAmount: 10,
          currency: 'USD'
        }
      ]
    );

    assert.equal(rows.length, 4);
    assert.equal(rows[0].category, 'MISSING_ORDER');
    assert.equal(rows[0].categoryLabel, 'Missing order');
    assert.equal(rows[0].documentId, 'X1Y2Z3');
    assert.equal(rows[1].category, 'AMOUNT_MISMATCH');
    assert.equal(rows[1].s4Document, '5000001');
    assert.equal(rows[1].amazonAmount, 50);
    assert.equal(rows[1].s4Amount, 40);
    assert.equal(rows[2].category, 'MISSING_REFUND');
    assert.equal(rows[2].documentId, 'amzn1.refund.abc123');
    assert.equal(rows[3].category, 'MATCHED');
    assert.equal(rows[3].categoryLabel, 'Matched');
    assert.equal(rows[3].documentId, 'amzn1.refund.match');
    assert.equal(rows[3].s4Document, '7000001');
    assert.equal(rows[3].amazonAmount, -10);
    assert.equal(rows[3].s4Amount, 10);
  });

  it('classifies matched amounts within 0.01 as MATCHED', () => {
    const rows = buildAmazonS4ExceptionRows(
      [shipmentTx({ totalAmount: { currencyCode: 'USD', currencyAmount: 40.004 } })],
      [
        {
          customerReference: '111-2222222-3333333-X1Y2Z3',
          salesOrder: '5000001',
          totalAmount: 40,
          currency: 'USD'
        }
      ],
      []
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].category, 'MATCHED');
    assert.equal(rows[0].categoryLabel, 'Matched');
    assert.equal(rows[0].s4Document, '5000001');
    assert.equal(rows[0].amazonAmount, 40);
    assert.equal(rows[0].s4Amount, 40);
  });

  it('classifies blocked delivery and blocked billing', () => {
    const rows = buildAmazonS4ExceptionRows(
      [
        shipmentTx({
          transactionId: 'ship-blocked',
          relatedIdentifiers: [
            { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' },
            { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'BLK1' }
          ],
          totalAmount: { currencyCode: 'USD', currencyAmount: 40 }
        }),
        refundTx({
          transactionId: 'ref-blocked',
          relatedIdentifiers: [
            { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' },
            { relatedIdentifierName: 'REFUND_ID', relatedIdentifierValue: 'amzn1.refund.blk' }
          ],
          totalAmount: { currencyCode: 'USD', currencyAmount: -15 }
        })
      ],
      [
        {
          customerReference: '111-2222222-3333333-BLK1',
          salesOrder: '5000002',
          totalAmount: 40,
          currency: 'USD',
          deliveryBlockReason: '62'
        }
      ],
      [
        {
          customerReference: 'amzn1.refund.blk',
          creditMemoRequest: '7000002',
          totalAmount: 15,
          currency: 'USD',
          headerBillingBlockReason: '02'
        }
      ]
    );

    assert.equal(rows.length, 2);
    assert.equal(rows[0].category, 'BLOCKED_ORDER');
    assert.equal(rows[0].categoryLabel, 'Blocked order');
    assert.equal(rows[0].s4Document, '5000002');
    assert.equal(rows[1].category, 'BLOCKED_REFUND');
    assert.equal(rows[1].categoryLabel, 'Blocked credit memo');
    assert.equal(rows[1].s4Document, '7000002');
  });

  it('formats postedDate in Pacific timezone when timeZone is provided', () => {
    const rows = buildAmazonS4ExceptionRows(
      [
        shipmentTx({
          transactionId: 'ship-tz',
          postedDate: '2026-09-16T18:00:00Z'
        })
      ],
      [],
      [],
      'America/Los_Angeles'
    );

    assert.equal(rows.length, 1);
    assert.equal(rows[0].postedDate, '2026-09-16T11:00:00-07:00');
  });

  it('extracts finEventGroup and settlement from relatedIdentifiers', () => {
    const rows = buildAmazonS4ExceptionRows(
      [
        shipmentTx({
          transactionId: 'ship-events',
          relatedIdentifiers: [
            { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' },
            { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'X1Y2Z3' },
            { relatedIdentifierName: 'FINANCIAL_EVENT_GROUP_ID', relatedIdentifierValue: 'FEG-998877' },
            { relatedIdentifierName: 'SETTLEMENT_ID', relatedIdentifierValue: 'SETTLE-12345' }
          ]
        })
      ],
      [],
      []
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].finEventGroup, 'FEG-998877');
    assert.equal(rows[0].settlement, 'SETTLE-12345');
  });

  it('preserves DEFERRED_RELEASED transactions in exception rows', () => {
    const rows = buildAmazonS4ExceptionRows(
      [
        shipmentTx({
          transactionId: 'ship-def-rel',
          transactionStatus: 'DEFERRED_RELEASED'
        })
      ],
      [],
      []
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].transactionStatus, 'DEFERRED_RELEASED');
  });

  it('populates accountType from sellingPartnerMetadata or root field', () => {
    const rows = buildAmazonS4ExceptionRows(
      [
        shipmentTx({
          transactionId: 'ship-acct-1',
          sellingPartnerMetadata: { accountType: 'Standard Orders' }
        }),
        refundTx({
          transactionId: 'ref-acct-2',
          accountType: 'Invoiced'
        })
      ],
      [],
      []
    );
    assert.equal(rows.length, 2);
    assert.equal(rows[0].accountType, 'Standard Orders');
    assert.equal(rows[1].accountType, 'Invoiced');
  });
});

describe('aggregateAmountMismatchKpis', () => {
  it('sums Amazon amounts for shipment and refund mismatches', () => {
    const kpis = aggregateAmountMismatchKpis([
      {
        category: 'AMOUNT_MISMATCH',
        transactionType: 'SHIPMENT',
        amazonAmount: 50,
        currency: 'USD'
      },
      {
        category: 'AMOUNT_MISMATCH',
        transactionType: 'SHIPMENT',
        amazonAmount: 10.25,
        currency: 'USD'
      },
      {
        category: 'AMOUNT_MISMATCH',
        transactionType: 'REFUND',
        amazonAmount: -12.5,
        currency: 'USD'
      },
      {
        category: 'MISSING_ORDER',
        transactionType: 'SHIPMENT',
        amazonAmount: 99,
        currency: 'USD'
      }
    ]);
    assert.equal(kpis.salesOrderAmountMismatch.count, 2);
    assert.equal(kpis.salesOrderAmountMismatch.totalAmount, 60.25);
    assert.equal(kpis.creditMemoAmountMismatch.count, 1);
    assert.equal(kpis.creditMemoAmountMismatch.totalAmount, 12.5);
  });
});

describe('aggregateExceptionKpis', () => {
  it('aggregates all 10 slices across transactions and exception rows', () => {
    const transactions = [
      shipmentTx({ transactionStatus: 'RELEASED', totalAmount: { currencyAmount: 100 } }),
      shipmentTx({ transactionStatus: 'DEFERRED', totalAmount: { currencyAmount: 50 } }),
      shipmentTx({
        transactionId: 'ship-def-rel',
        transactionStatus: 'DEFERRED_RELEASED',
        relatedIdentifiers: [
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '999-0000000-1111111' },
          { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'DEF_SHIP_1' }
        ],
        totalAmount: { currencyAmount: 75 }
      }),
      refundTx({ transactionStatus: 'RELEASED', totalAmount: { currencyAmount: -30 } }),
      refundTx({ transactionStatus: 'DEFERRED', totalAmount: { currencyAmount: -20 } }),
      refundTx({
        transactionId: 'ref-def-rel',
        transactionStatus: 'DEFERRED_RELEASED',
        relatedIdentifiers: [
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '999-0000000-2222222' },
          { relatedIdentifierName: 'REFUND_ID', relatedIdentifierValue: 'amzn1.refund.defrel1' }
        ],
        totalAmount: { currencyAmount: -15 }
      })
    ];

    const exceptionRows = [
      {
        category: 'AMOUNT_MISMATCH',
        transactionType: 'SHIPMENT',
        amazonAmount: 15,
        s4Amount: 12,
        currency: 'USD'
      },
      {
        category: 'MISSING_ORDER',
        transactionType: 'SHIPMENT',
        amazonAmount: 45,
        currency: 'USD'
      },
      {
        category: 'AMOUNT_MISMATCH',
        transactionType: 'REFUND',
        amazonAmount: 10,
        s4Amount: 8.5,
        currency: 'USD'
      },
      {
        category: 'MISSING_REFUND',
        transactionType: 'REFUND',
        amazonAmount: 25,
        currency: 'USD'
      }
    ];

    const result = aggregateExceptionKpis(transactions, exceptionRows);

    assert.equal(result.releasedShipment.count, 1);
    assert.equal(result.releasedShipment.totalAmount, 100);
    assert.equal(result.deferredShipment.count, 1);
    assert.equal(result.deferredShipment.totalAmount, 50);
    assert.equal(result.deferredReleasedShipment.count, 1);
    assert.equal(result.deferredReleasedShipment.totalAmount, 75);

    assert.equal(result.salesOrderAmountMismatch.count, 1);
    assert.equal(result.salesOrderAmountMismatch.totalAmount, 15);
    assert.equal(result.salesOrderAmountMismatch.amazonAmount, 15);
    assert.equal(result.salesOrderAmountMismatch.s4Amount, 12);
    assert.equal(result.salesOrderAmountMismatch.difference, 3);
    assert.equal(result.missingSalesOrder.count, 1);
    assert.equal(result.missingSalesOrder.totalAmount, 45);

    assert.equal(result.releasedRefund.count, 1);
    assert.equal(result.releasedRefund.totalAmount, 30);
    assert.equal(result.deferredRefund.count, 1);
    assert.equal(result.deferredRefund.totalAmount, 20);
    assert.equal(result.deferredReleasedRefund.count, 1);
    assert.equal(result.deferredReleasedRefund.totalAmount, 15);

    assert.equal(result.creditMemoAmountMismatch.count, 1);
    assert.equal(result.creditMemoAmountMismatch.totalAmount, 10);
    assert.equal(result.creditMemoAmountMismatch.amazonAmount, 10);
    assert.equal(result.creditMemoAmountMismatch.s4Amount, 8.5);
    assert.equal(result.creditMemoAmountMismatch.difference, 1.5);
    assert.equal(result.missingCreditMemo.count, 1);
    assert.equal(result.missingCreditMemo.totalAmount, 25);
  });

  it('ignores DEFERRED_RELEASED transactions when matching RELEASED transaction exists in same calendar date', () => {
    const transactions = [
      shipmentTx({
        transactionId: 'ship-rel',
        transactionStatus: 'RELEASED',
        relatedIdentifiers: [
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' },
          { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'X1Y2Z3' }
        ],
        totalAmount: { currencyAmount: 100 }
      }),
      shipmentTx({
        transactionId: 'ship-def-rel-dup',
        transactionStatus: 'DEFERRED_RELEASED',
        relatedIdentifiers: [
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' },
          { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'X1Y2Z3' }
        ],
        totalAmount: { currencyAmount: 100 }
      }),
      shipmentTx({
        transactionId: 'ship-def-rel-standalone',
        transactionStatus: 'DEFERRED_RELEASED',
        relatedIdentifiers: [
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '777-8888888-9999999' },
          { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'OTHER_SHIP' }
        ],
        totalAmount: { currencyAmount: 45 }
      }),
      refundTx({
        transactionId: 'ref-rel',
        transactionStatus: 'RELEASED',
        relatedIdentifiers: [
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' },
          { relatedIdentifierName: 'REFUND_ID', relatedIdentifierValue: 'amzn1.refund.abc123' }
        ],
        totalAmount: { currencyAmount: -30 }
      }),
      refundTx({
        transactionId: 'ref-def-rel-dup',
        transactionStatus: 'DEFERRED_RELEASED',
        relatedIdentifiers: [
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' },
          { relatedIdentifierName: 'REFUND_ID', relatedIdentifierValue: 'amzn1.refund.abc123' }
        ],
        totalAmount: { currencyAmount: -30 }
      }),
      refundTx({
        transactionId: 'ref-def-rel-standalone',
        transactionStatus: 'DEFERRED_RELEASED',
        relatedIdentifiers: [
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '777-8888888-9999999' },
          { relatedIdentifierName: 'REFUND_ID', relatedIdentifierValue: 'amzn1.refund.other' }
        ],
        totalAmount: { currencyAmount: -20 }
      })
    ];

    const kpis = aggregateExceptionKpis(transactions, []);
    // Released shipments & refunds are counted
    assert.equal(kpis.releasedShipment.count, 1);
    assert.equal(kpis.releasedRefund.count, 1);
    // Duplicate DEFERRED_RELEASED records are ignored; only standalone are counted
    assert.equal(kpis.deferredReleasedShipment.count, 1);
    assert.equal(kpis.deferredReleasedShipment.totalAmount, 45);
    assert.equal(kpis.deferredReleasedRefund.count, 1);
    assert.equal(kpis.deferredReleasedRefund.totalAmount, 20);

    // buildAmazonS4ExceptionRows also ignores the already-released DEFERRED_RELEASED records
    const rows = buildAmazonS4ExceptionRows(transactions, [], []);
    const rowTxIds = rows.map((r) => r.transactionId);
    assert.ok(rowTxIds.includes('ship-rel'));
    assert.ok(rowTxIds.includes('ship-def-rel-standalone'));
    assert.ok(!rowTxIds.includes('ship-def-rel-dup'));
    assert.ok(rowTxIds.includes('ref-rel'));
    assert.ok(rowTxIds.includes('ref-def-rel-standalone'));
    assert.ok(!rowTxIds.includes('ref-def-rel-dup'));
  });
});

describe('s4DocumentDate in exception rows', () => {
  it('populates s4DocumentDate from S/4 document and leaves blank for missing documents', () => {
    const rows = buildAmazonS4ExceptionRows(
      [
        shipmentTx({
          transactionId: 'ship-miss',
          relatedIdentifiers: [
            { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-0000000-0000001' },
            { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'SH-MISS' }
          ],
          totalAmount: { currencyCode: 'USD', currencyAmount: 50 }
        }),
        shipmentTx({
          transactionId: 'ship-diff',
          relatedIdentifiers: [
            { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-0000000-0000002' },
            { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'SH-DIFF' }
          ],
          totalAmount: { currencyCode: 'USD', currencyAmount: 50 }
        }),
        refundTx({
          transactionId: 'ref-diff',
          relatedIdentifiers: [
            { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-0000000-0000003' },
            { relatedIdentifierName: 'REFUND_ID', relatedIdentifierValue: 'RF-DIFF' }
          ],
          totalAmount: { currencyCode: 'USD', currencyAmount: -20 }
        })
      ],
      [
        {
          customerReference: '111-0000000-0000002-SH-DIFF',
          salesOrder: '5000005',
          documentDate: '2026-09-18',
          totalAmount: 40,
          currency: 'USD'
        }
      ],
      [
        {
          customerReference: 'RF-DIFF',
          creditMemoRequest: '7000005',
          documentDate: '2026-09-19',
          totalAmount: 15,
          currency: 'USD'
        }
      ]
    );

    assert.equal(rows.length, 3);
    assert.equal(rows[0].category, 'MISSING_ORDER');
    assert.equal(rows[0].s4DocumentDate, '');
    assert.equal(rows[1].category, 'AMOUNT_MISMATCH');
    assert.equal(rows[1].s4Document, '5000005');
    assert.equal(rows[1].s4DocumentDate, '2026-09-18');
    assert.equal(rows[2].category, 'AMOUNT_MISMATCH');
    assert.equal(rows[2].s4Document, '7000005');
    assert.equal(rows[2].s4DocumentDate, '2026-09-19');
  });

  it('checks amount mismatch only when SAP document date matches calendar date', () => {
    const transactions = [
      shipmentTx({
        transactionId: 'tx-match-date',
        relatedIdentifiers: [
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-0000000-0000001' },
          { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'SH-MATCH' }
        ],
        totalAmount: { currencyCode: 'USD', currencyAmount: 50 }
      }),
      shipmentTx({
        transactionId: 'tx-diff-date',
        relatedIdentifiers: [
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-0000000-0000002' },
          { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'SH-DIFF' }
        ],
        totalAmount: { currencyCode: 'USD', currencyAmount: 60 }
      }),
      refundTx({
        transactionId: 'ref-match-date',
        relatedIdentifiers: [
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-0000000-0000003' },
          { relatedIdentifierName: 'REFUND_ID', relatedIdentifierValue: 'RF-MATCH' }
        ],
        totalAmount: { currencyCode: 'USD', currencyAmount: -25 }
      }),
      refundTx({
        transactionId: 'ref-diff-date',
        relatedIdentifiers: [
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-0000000-0000004' },
          { relatedIdentifierName: 'REFUND_ID', relatedIdentifierValue: 'RF-DIFF' }
        ],
        totalAmount: { currencyCode: 'USD', currencyAmount: -30 }
      })
    ];

    const salesOrders = [
      {
        customerReference: '111-0000000-0000001-SH-MATCH',
        salesOrder: '5000001',
        documentDate: '2026-09-16',
        totalAmount: 40,
        currency: 'USD'
      },
      {
        customerReference: '111-0000000-0000002-SH-DIFF',
        salesOrder: '5000002',
        documentDate: '2026-09-10',
        totalAmount: 40,
        currency: 'USD'
      }
    ];

    const creditMemos = [
      {
        customerReference: 'RF-MATCH',
        creditMemoRequest: '7000001',
        documentDate: '2026-09-16',
        totalAmount: 15,
        currency: 'USD'
      },
      {
        customerReference: 'RF-DIFF',
        creditMemoRequest: '7000002',
        documentDate: '2026-08-20',
        totalAmount: 15,
        currency: 'USD'
      }
    ];

    const rowsFiltered = buildAmazonS4ExceptionRows(
      transactions,
      salesOrders,
      creditMemos,
      'America/Los_Angeles',
      '2026-09-16'
    );

    assert.equal(rowsFiltered.length, 4);
    const mismatches = rowsFiltered.filter((r) => r.category === 'AMOUNT_MISMATCH');
    const matched = rowsFiltered.filter((r) => r.category === 'MATCHED');
    assert.equal(mismatches.length, 2);
    assert.equal(matched.length, 2);
    assert.equal(mismatches[0].s4Document, '5000001');
    assert.equal(mismatches[0].s4DocumentDate, '2026-09-16');

    assert.equal(mismatches[1].s4Document, '7000001');
    assert.equal(mismatches[1].s4DocumentDate, '2026-09-16');

    const rowsUnfiltered = buildAmazonS4ExceptionRows(
      transactions,
      salesOrders,
      creditMemos,
      'America/Los_Angeles'
    );
    assert.equal(rowsUnfiltered.length, 4);
    assert.equal(rowsUnfiltered.filter((r) => r.category === 'AMOUNT_MISMATCH').length, 4);
  });
});

describe('toDocumentDate', () => {
  it('converts OData V2 date string to YYYY-MM-DD', () => {
    // 1726704000000 = 2024-09-19T00:00:00.000Z
    assert.equal(toDocumentDate('/Date(1726704000000)/'), '2024-09-19');
  });

  it('preserves or normalizes ISO date strings', () => {
    assert.equal(toDocumentDate('2026-09-20T14:30:00.000Z'), '2026-09-20');
    assert.equal(toDocumentDate('2026-09-21'), '2026-09-21');
  });

  it('formats Date objects as YYYY-MM-DD', () => {
    const d = new Date(Date.UTC(2026, 8, 20));
    assert.equal(toDocumentDate(d), '2026-09-20');
  });

  it('returns empty string for missing or invalid values', () => {
    assert.equal(toDocumentDate(null), '');
    assert.equal(toDocumentDate(undefined), '');
    assert.equal(toDocumentDate(''), '');
    assert.equal(toDocumentDate('not-a-date'), '');
  });
});
