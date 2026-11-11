'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAmazonS4ExceptionRows,
  aggregateAmountMismatchKpis,
  aggregateExceptionKpis
} from '../srv/lib/s4/s4-exception-rows.js';
import { toDocumentDate } from '../srv/lib/s4/s4-odata-dates.js';
import {
  paymentLookupKey,
  formatPaymentPostedDateKey
} from '../srv/lib/s4/s4-payment-posting-api.js';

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
  it('classifies released transactions available in ZAMAZON_DEFERRED_TRANSACTIONS as POSTED_IN_1809 with deferredDate', () => {
    const rows = buildAmazonS4ExceptionRows(
      [
        {
          transactionId: 'TX-REL-1809-REF',
          transactionType: 'Refund',
          transactionStatus: 'DEFERRED_RELEASED',
          reconcileStatus: 'Revenue Posted',
          deferredTransactionDate: '2026-09-29 17:19:11 PDT',
          deferredTransactionId: 'TX-ORIG-DEF',
          postedDate: '2026-10-22T10:45:00Z',
          totalAmount: { currencyAmount: -17.73, currencyCode: 'USD' },
          relatedIdentifiers: [
            { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '113-3285904-8777860' },
            { relatedIdentifierName: 'REFUND_ID', relatedIdentifierValue: 'amzn1:crow:Sm5DLFMJQzimip' }
          ]
        },
        {
          transactionId: 'TX-REL-1809-SHIP',
          transactionType: 'Shipment',
          transactionStatus: 'RELEASED',
          reconcileStatus: 'Revenue Posted',
          deferredTransactionDate: '2026-09-29 18:00:00 PDT',
          deferredTransactionId: 'TX-DEF-SHIP',
          postedDate: '2026-10-22T11:00:00Z',
          totalAmount: { currencyAmount: 50.00, currencyCode: 'USD' },
          relatedIdentifiers: [
            { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2234806-7489055' },
            { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'SHIP-99' }
          ]
        }
      ],
      [],
      []
    );

    assert.equal(rows.length, 2);
    assert.equal(rows[0].category, 'POSTED_IN_1809');
    assert.equal(rows[0].categoryLabel, 'Posted in 1809');
    assert.equal(rows[0].deferredDate, '2026-09-29 17:19:11 PDT');
    assert.equal(rows[0].s4DocumentDate, '');

    assert.equal(rows[1].category, 'POSTED_IN_1809');
    assert.equal(rows[1].categoryLabel, 'Posted in 1809');
    assert.equal(rows[1].deferredDate, '2026-09-29 18:00:00 PDT');
    assert.equal(rows[1].s4DocumentDate, '');
  });

  it('marks record as POSTED_IN_1809 even if found in S/4 sales order and also found in ZAMAZON_DEFERRED_TRANSACTIONS', () => {
    const rows = buildAmazonS4ExceptionRows(
      [
        {
          transactionId: 'TX-REL-SO-1809',
          transactionType: 'Shipment',
          transactionStatus: 'DEFERRED_RELEASED',
          reconcileStatus: 'Revenue Posted',
          deferredTransactionDate: '2026-09-29 18:30:00 PDT',
          deferredTransactionId: 'DEF-TX-12345',
          postedDate: '2026-10-22T11:15:00Z',
          totalAmount: { currencyAmount: 99.50, currencyCode: 'USD' },
          relatedIdentifiers: [
            { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '114-1234567-8901234' },
            { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'SHIP-SO-1809' }
          ]
        },
        {
          transactionId: 'TX-REL-CM-1809',
          transactionType: 'Refund',
          transactionStatus: 'DEFERRED_RELEASED',
          reconcileStatus: 'Revenue Posted',
          deferredTransactionDate: '2026-09-29 19:00:00 PDT',
          deferredTransactionId: 'DEF-TX-67890',
          postedDate: '2026-10-22T11:30:00Z',
          totalAmount: { currencyAmount: -25.00, currencyCode: 'USD' },
          relatedIdentifiers: [
            { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '114-7654321-0987654' },
            { relatedIdentifierName: 'REFUND_ID', relatedIdentifierValue: 'REF-CM-1809' }
          ]
        }
      ],
      [
        {
          salesOrder: '0010005555',
          customerReference: '114-1234567-8901234-SHIP-SO-1809',
          totalAmount: 99.50,
          currency: 'USD',
          documentDate: '2026-09-30'
        }
      ],
      [
        {
          creditMemoRequest: '0060007777',
          customerReference: 'REF-CM-1809',
          totalAmount: -25.00,
          currency: 'USD',
          documentDate: '2026-09-30'
        }
      ]
    );

    assert.equal(rows.length, 2);

    // Shipment row: marked as POSTED_IN_1809, has both deferredDate and s4 sales order fields
    assert.equal(rows[0].category, 'POSTED_IN_1809');
    assert.equal(rows[0].categoryLabel, 'Posted in 1809');
    assert.equal(rows[0].deferredDate, '2026-09-29 18:30:00 PDT');
    assert.equal(rows[0].deferredTransactionId, 'DEF-TX-12345');
    assert.equal(rows[0].s4Document, '0010005555');
    assert.equal(rows[0].s4Amount, 99.50);
    assert.equal(rows[0].s4DocumentDate, '2026-09-30');

    // Refund row: marked as POSTED_IN_1809, has both deferredDate and s4 credit memo fields
    assert.equal(rows[1].category, 'POSTED_IN_1809');
    assert.equal(rows[1].categoryLabel, 'Posted in 1809');
    assert.equal(rows[1].deferredDate, '2026-09-29 19:00:00 PDT');
    assert.equal(rows[1].deferredTransactionId, 'DEF-TX-67890');
    assert.equal(rows[1].s4Document, '0060007777');
    assert.equal(rows[1].s4Amount, -25.00);
    assert.equal(rows[1].s4DocumentDate, '2026-09-30');
  });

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

  it('aggregates sapReleasedOrders, sapDeferredOrders, and sapDeferredReleasedOrders', () => {
    const exceptionRows = [
      {
        category: 'MATCHED',
        transactionType: 'SHIPMENT',
        transactionStatus: 'RELEASED',
        s4Document: 'SO_REL_1',
        amazonAmount: 100,
        s4Amount: 100,
        currency: 'USD'
      },
      {
        category: 'AMOUNT_MISMATCH',
        transactionType: 'SHIPMENT',
        transactionStatus: 'RELEASED',
        s4Document: 'SO_REL_2',
        amazonAmount: 50,
        s4Amount: 48,
        currency: 'USD'
      },
      {
        category: 'MATCHED',
        transactionType: 'SHIPMENT',
        transactionStatus: 'DEFERRED',
        s4Document: 'SO_DEF_1',
        amazonAmount: 30,
        s4Amount: 30,
        currency: 'USD'
      },
      {
        category: 'MATCHED',
        transactionType: 'SHIPMENT',
        transactionStatus: 'DEFERRED_RELEASED',
        s4Document: 'SO_DEFREL_1',
        amazonAmount: 20,
        s4Amount: 20,
        currency: 'USD'
      },
      {
        category: 'MISSING_ORDER',
        transactionType: 'SHIPMENT',
        transactionStatus: 'RELEASED',
        amazonAmount: 15,
        s4Amount: 0,
        currency: 'USD'
      }
    ];

    const result = aggregateExceptionKpis([], exceptionRows);

    assert.equal(result.sapReleasedOrders.count, 2);
    assert.equal(result.sapReleasedOrders.totalAmount, 148);
    assert.equal(result.sapDeferredOrders.count, 1);
    assert.equal(result.sapDeferredOrders.totalAmount, 30);
    assert.equal(result.sapDeferredReleasedOrders.count, 1);
    assert.equal(result.sapDeferredReleasedOrders.totalAmount, 20);
  });

  it('tallies SAP Sales Order and Credit Memo breakdown only for matching calendarDate', () => {
    const exceptionRows = [
      {
        category: 'MATCHED',
        transactionType: 'SHIPMENT',
        transactionStatus: 'RELEASED',
        s4Document: 'SO_PREV',
        s4DocumentDate: '2026-09-29',
        amazonAmount: 558559.49,
        s4Amount: 558559.49,
        currency: 'USD'
      },
      {
        category: 'MATCHED',
        transactionType: 'SHIPMENT',
        transactionStatus: 'DEFERRED',
        s4Document: 'SO_TODAY',
        s4DocumentDate: '2026-10-06',
        amazonAmount: 535094.91,
        s4Amount: 535094.91,
        currency: 'USD'
      },
      {
        category: 'MATCHED',
        transactionType: 'REFUND',
        transactionStatus: 'RELEASED',
        s4Document: 'CM_PREV',
        s4DocumentDate: '2026-09-30',
        amazonAmount: 1200,
        s4Amount: 1200,
        currency: 'USD'
      },
      {
        category: 'MATCHED',
        transactionType: 'REFUND',
        transactionStatus: 'DEFERRED',
        s4Document: 'CM_TODAY',
        s4DocumentDate: '2026-10-06',
        amazonAmount: 800,
        s4Amount: 800,
        currency: 'USD'
      }
    ];

    // Filtered by 2026-10-06: previous date documents are excluded
    const filtered = aggregateExceptionKpis([], exceptionRows, '2026-10-06');
    assert.equal(filtered.sapReleasedOrders.count, 0);
    assert.equal(filtered.sapReleasedOrders.totalAmount, 0);
    assert.equal(filtered.sapDeferredOrders.count, 1);
    assert.equal(filtered.sapDeferredOrders.totalAmount, 535094.91);
    assert.equal(filtered.sapDeferredReleasedOrders.count, 0);
    assert.equal(filtered.sapDeferredReleasedOrders.totalAmount, 0);

    // Sum of breakdown matches today's total amount
    const totalOrderBreakdownAmount =
      filtered.sapReleasedOrders.totalAmount +
      filtered.sapDeferredOrders.totalAmount +
      filtered.sapDeferredReleasedOrders.totalAmount;
    assert.equal(totalOrderBreakdownAmount, 535094.91);

    // Credit Memos: only today's document is counted
    assert.equal(filtered.sapReleasedCreditMemos.count, 0);
    assert.equal(filtered.sapReleasedCreditMemos.totalAmount, 0);
    assert.equal(filtered.sapDeferredCreditMemos.count, 1);
    assert.equal(filtered.sapDeferredCreditMemos.totalAmount, 800);

    const totalCmBreakdownAmount =
      filtered.sapReleasedCreditMemos.totalAmount +
      filtered.sapDeferredCreditMemos.totalAmount +
      filtered.sapDeferredReleasedCreditMemos.totalAmount;
    assert.equal(totalCmBreakdownAmount, 800);

    // Without calendarDate (unfiltered): all documents are counted
    const unfiltered = aggregateExceptionKpis([], exceptionRows);
    assert.equal(unfiltered.sapReleasedOrders.count, 1);
    assert.equal(unfiltered.sapReleasedOrders.totalAmount, 558559.49);
    assert.equal(unfiltered.sapDeferredOrders.count, 1);
    assert.equal(unfiltered.sapDeferredOrders.totalAmount, 535094.91);
  });

  it('tallies Amazon shipments, refunds, and amount mismatches for filtered calendarDate processed in SAP', () => {
    const rawTransactions = [
      shipmentTx({ transactionId: 'TX1', transactionStatus: 'RELEASED', totalAmount: { currencyAmount: 525855.66 } }),
      shipmentTx({ transactionId: 'TX2', transactionStatus: 'DEFERRED', totalAmount: { currencyAmount: 502796.65 } })
    ];
    const exceptionRows = [
      // Released shipments on 2026-10-13 totaling $166.98
      {
        category: 'MATCHED',
        transactionType: 'SHIPMENT',
        transactionStatus: 'RELEASED',
        s4Document: 'SO_OCT13_1',
        s4DocumentDate: '2026-10-13',
        amazonAmount: 166.98,
        s4Amount: 166.98,
        currency: 'USD'
      },
      // Deferred shipments on 2026-10-13 totaling $502796.65
      {
        category: 'MATCHED',
        transactionType: 'SHIPMENT',
        transactionStatus: 'DEFERRED',
        s4Document: 'SO_OCT13_2',
        s4DocumentDate: '2026-10-13',
        amazonAmount: 502796.65,
        s4Amount: 502796.65,
        currency: 'USD'
      },
      // Released shipments processed in SAP on 2026-10-14 (other date)
      {
        category: 'MATCHED',
        transactionType: 'SHIPMENT',
        transactionStatus: 'RELEASED',
        s4Document: 'SO_OCT14_1',
        s4DocumentDate: '2026-10-14',
        amazonAmount: 525688.68,
        s4Amount: 525688.68,
        currency: 'USD'
      },
      // Amount mismatches created on 2026-10-03
      {
        category: 'AMOUNT_MISMATCH',
        transactionType: 'SHIPMENT',
        transactionStatus: 'RELEASED',
        s4Document: 'SO_OCT03_MM',
        s4DocumentDate: '2026-10-03',
        amazonAmount: 252.65,
        s4Amount: 247.09,
        currency: 'USD'
      }
    ];

    // Filtered by 2026-10-13:
    const kpis = aggregateExceptionKpis(rawTransactions, exceptionRows, '2026-10-13');
    // Amazon Feed KBIs come from rawTransactions (total Amazon feed for the date)
    assert.equal(kpis.releasedShipment.count, 1);
    assert.equal(kpis.releasedShipment.totalAmount, 525855.66);
    assert.equal(kpis.deferredShipment.count, 1);
    assert.equal(kpis.deferredShipment.totalAmount, 502796.65);
    // SAP breakdown KBIs only include Oct 13 processed data
    assert.equal(kpis.sapReleasedOrders.count, 1);
    assert.equal(kpis.sapReleasedOrders.totalAmount, 166.98);
    assert.equal(kpis.sapDeferredOrders.count, 1);
    assert.equal(kpis.sapDeferredOrders.totalAmount, 502796.65);
    // Amount Mismatch KPI on Oct 13 is 0 because the mismatch belongs to Oct 03
    assert.equal(kpis.salesOrderAmountMismatch.count, 0);
    assert.equal(kpis.salesOrderAmountMismatch.totalAmount, 0);

    // Unfiltered:
    const unfilteredKpis = aggregateExceptionKpis(rawTransactions, exceptionRows, null);
    // Unfiltered released shipment comes from raw transactions (total batch)
    assert.equal(unfilteredKpis.releasedShipment.count, 1);
    assert.equal(unfilteredKpis.releasedShipment.totalAmount, 525855.66);
    // Unfiltered amount mismatch includes the Oct 03 mismatch
    assert.equal(unfilteredKpis.salesOrderAmountMismatch.count, 1);
    assert.equal(unfilteredKpis.salesOrderAmountMismatch.totalAmount, 252.65);
  });

  it('aggregates Sales Order Completed and Open breakdowns by status', () => {
    const exceptionRows = [
      {
        category: 'MATCHED',
        transactionType: 'SHIPMENT',
        transactionStatus: 'RELEASED',
        overallSDProcessStatus: 'C',
        s4Document: 'SO_REL_C',
        amazonAmount: 100,
        s4Amount: 100,
        currency: 'USD'
      },
      {
        category: 'MATCHED',
        transactionType: 'SHIPMENT',
        transactionStatus: 'RELEASED',
        overallSDProcessStatus: 'A',
        s4Document: 'SO_REL_A',
        amazonAmount: 40,
        s4Amount: 40,
        currency: 'USD'
      },
      {
        category: 'MATCHED',
        transactionType: 'SHIPMENT',
        transactionStatus: 'DEFERRED',
        overallSDProcessStatus: 'C',
        s4Document: 'SO_DEF_C',
        amazonAmount: 30,
        s4Amount: 30,
        currency: 'USD'
      },
      {
        category: 'MATCHED',
        transactionType: 'SHIPMENT',
        transactionStatus: 'DEFERRED',
        overallSDProcessStatus: 'A',
        s4Document: 'SO_DEF_A',
        amazonAmount: 25,
        s4Amount: 25,
        currency: 'USD'
      },
      {
        category: 'MATCHED',
        transactionType: 'SHIPMENT',
        transactionStatus: 'DEFERRED_RELEASED',
        overallSDProcessStatus: 'C',
        s4Document: 'SO_DEFREL_C',
        amazonAmount: 20,
        s4Amount: 20,
        currency: 'USD'
      },
      {
        category: 'MATCHED',
        transactionType: 'SHIPMENT',
        transactionStatus: 'DEFERRED_RELEASED',
        overallSDProcessStatus: 'A',
        s4Document: 'SO_DEFREL_A',
        amazonAmount: 15,
        s4Amount: 15,
        currency: 'USD'
      }
    ];

    const result = aggregateExceptionKpis([], exceptionRows);

    // Completed Sales Orders
    assert.equal(result.sapReleasedCompletedOrders.count, 1);
    assert.equal(result.sapReleasedCompletedOrders.totalAmount, 100);
    assert.equal(result.sapDeferredCompletedOrders.count, 1);
    assert.equal(result.sapDeferredCompletedOrders.totalAmount, 30);
    assert.equal(result.sapDeferredReleasedCompletedOrders.count, 1);
    assert.equal(result.sapDeferredReleasedCompletedOrders.totalAmount, 20);

    // Open Sales Orders
    assert.equal(result.sapReleasedOpenOrders.count, 1);
    assert.equal(result.sapReleasedOpenOrders.totalAmount, 40);
    assert.equal(result.sapDeferredOpenOrders.count, 1);
    assert.equal(result.sapDeferredOpenOrders.totalAmount, 25);
    assert.equal(result.sapDeferredReleasedOpenOrders.count, 1);
    assert.equal(result.sapDeferredReleasedOpenOrders.totalAmount, 15);
  });

  it('aggregates Credit Memo Total, Completed and Open breakdowns by status', () => {
    const exceptionRows = [
      {
        category: 'MATCHED',
        transactionType: 'REFUND',
        transactionStatus: 'RELEASED',
        overallSDProcessStatus: 'C',
        s4Document: 'CM_REL_C',
        amazonAmount: 50,
        s4Amount: 50,
        currency: 'USD'
      },
      {
        category: 'MATCHED',
        transactionType: 'REFUND',
        transactionStatus: 'RELEASED',
        overallSDProcessStatus: 'A',
        s4Document: 'CM_REL_A',
        amazonAmount: 30,
        s4Amount: 30,
        currency: 'USD'
      },
      {
        category: 'MATCHED',
        transactionType: 'REFUND',
        transactionStatus: 'DEFERRED',
        overallSDProcessStatus: 'C',
        s4Document: 'CM_DEF_C',
        amazonAmount: 20,
        s4Amount: 20,
        currency: 'USD'
      },
      {
        category: 'MATCHED',
        transactionType: 'REFUND',
        transactionStatus: 'DEFERRED',
        overallSDProcessStatus: 'A',
        s4Document: 'CM_DEF_A',
        amazonAmount: 15,
        s4Amount: 15,
        currency: 'USD'
      },
      {
        category: 'MATCHED',
        transactionType: 'REFUND',
        transactionStatus: 'DEFERRED_RELEASED',
        overallSDProcessStatus: 'C',
        s4Document: 'CM_DEFREL_C',
        amazonAmount: 10,
        s4Amount: 10,
        currency: 'USD'
      },
      {
        category: 'MATCHED',
        transactionType: 'REFUND',
        transactionStatus: 'DEFERRED_RELEASED',
        overallSDProcessStatus: 'A',
        s4Document: 'CM_DEFREL_A',
        amazonAmount: 5,
        s4Amount: 5,
        currency: 'USD'
      }
    ];

    const result = aggregateExceptionKpis([], exceptionRows);

    // Total Credit Memos breakdown
    assert.equal(result.sapReleasedCreditMemos.count, 2);
    assert.equal(result.sapReleasedCreditMemos.totalAmount, 80);
    assert.equal(result.sapDeferredCreditMemos.count, 2);
    assert.equal(result.sapDeferredCreditMemos.totalAmount, 35);
    assert.equal(result.sapDeferredReleasedCreditMemos.count, 2);
    assert.equal(result.sapDeferredReleasedCreditMemos.totalAmount, 15);

    // Completed Credit Memos breakdown
    assert.equal(result.sapReleasedCompletedCreditMemos.count, 1);
    assert.equal(result.sapReleasedCompletedCreditMemos.totalAmount, 50);
    assert.equal(result.sapDeferredCompletedCreditMemos.count, 1);
    assert.equal(result.sapDeferredCompletedCreditMemos.totalAmount, 20);
    assert.equal(result.sapDeferredReleasedCompletedCreditMemos.count, 1);
    assert.equal(result.sapDeferredReleasedCompletedCreditMemos.totalAmount, 10);

    // Open Credit Memos breakdown
    assert.equal(result.sapReleasedOpenCreditMemos.count, 1);
    assert.equal(result.sapReleasedOpenCreditMemos.totalAmount, 30);
    assert.equal(result.sapDeferredOpenCreditMemos.count, 1);
    assert.equal(result.sapDeferredOpenCreditMemos.totalAmount, 15);
    assert.equal(result.sapDeferredReleasedOpenCreditMemos.count, 1);
    assert.equal(result.sapDeferredReleasedOpenCreditMemos.totalAmount, 5);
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

  it('checks amount mismatch across all records regardless of SAP document date', () => {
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

    const rowsWithCalendarDate = buildAmazonS4ExceptionRows(
      transactions,
      salesOrders,
      creditMemos,
      'America/Los_Angeles',
      '2026-09-16'
    );

    assert.equal(rowsWithCalendarDate.length, 4);
    assert.equal(rowsWithCalendarDate.filter((r) => r.category === 'AMOUNT_MISMATCH').length, 4);

    const rowsUnfiltered = buildAmazonS4ExceptionRows(
      transactions,
      salesOrders,
      creditMemos,
      'America/Los_Angeles'
    );
    assert.equal(rowsUnfiltered.length, 4);
    assert.equal(rowsUnfiltered.filter((r) => r.category === 'AMOUNT_MISMATCH').length, 4);
  });

  it('populates s4PaymentDocument from paymentDocuments lookup map and transaction properties', () => {
    const tx1 = shipmentTx({
      transactionId: 'ship-pay-1',
      relatedIdentifiers: [
        { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2222222-3333333' },
        { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'SHIP-123' }
      ]
    });
    const tx2 = refundTx({
      transactionId: 'ref-pay-1',
      postedDate: '2026-09-16T19:00:00Z',
      relatedIdentifiers: [
        { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '444-5555555-6666666' },
        { relatedIdentifierName: 'REFUND_ID', relatedIdentifierValue: 'REF-789' }
      ]
    });
    const tx3 = shipmentTx({
      transactionId: 'ship-pay-direct',
      s4PaymentDocument: '1400000003'
    });

    const paymentMap = new Map();
    // For shipment: allocNmbr is order ID without dashes '11122222223333333', refKey3 is SHIPMENT_ID 'SHIP-123'
    paymentMap.set(paymentLookupKey('11122222223333333', 'SHIP-123'), '1400000001');
    // For refund: allocNmbr is '44455555556666666', refKey3 is compact date from formatPaymentPostedDateKey in America/Los_Angeles
    const refundRefKey = formatPaymentPostedDateKey('2026-09-16T19:00:00Z', 'America/Los_Angeles');
    paymentMap.set(paymentLookupKey('44455555556666666', refundRefKey), '1400000002');

    const rows = buildAmazonS4ExceptionRows(
      [tx1, tx2, tx3],
      [],
      [],
      'America/Los_Angeles',
      null,
      paymentMap
    );

    assert.equal(rows.length, 3);
    assert.equal(rows[0].s4PaymentDocument, '1400000001');
    assert.equal(rows[1].s4PaymentDocument, '1400000002');
    assert.equal(rows[2].s4PaymentDocument, '1400000003');
  });

  it('matches S/4 sales order by orderId when matchKey is not identical', () => {
    const tx = shipmentTx({
      relatedIdentifiers: [
        { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-9999999-8888888' },
        { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'DIFF_SHIP' }
      ],
      totalAmount: { currencyCode: 'USD', currencyAmount: 75 }
    });
    const so = {
      customerReference: '111-9999999-8888888',
      salesOrder: 'SO-999',
      totalAmount: 75,
      currency: 'USD',
      documentDate: '2026-09-16'
    };
    const rows = buildAmazonS4ExceptionRows([tx], [so], [], null, '2026-09-16');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].category, 'MATCHED');
    assert.equal(rows[0].s4Document, 'SO-999');
  });

  it('creates S/4-only exception rows when Amazon has 0 transactions', () => {
    const so = {
      customerReference: '111-4444444-5555555',
      salesOrder: 'SO-444',
      totalAmount: 120,
      currency: 'USD',
      documentDate: '2026-09-16',
      deliveryBlockReason: '62'
    };
    const rows = buildAmazonS4ExceptionRows([], [so], []);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].category, 'BLOCKED_ORDER');
    assert.equal(rows[0].s4Document, 'SO-444');
    assert.equal(rows[0].s4Amount, 120);
    assert.equal(rows[0].amazonAmount, 0);
  });

  it('handles multiple orders with distinct matched and S4-only documents', () => {
    const tx1 = shipmentTx({
      transactionId: 'ship-order-1',
      relatedIdentifiers: [
        { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '112-0895624-0901002' },
        { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'SHIP-1' }
      ],
      totalAmount: { currencyCode: 'USD', currencyAmount: 50 }
    });
    const so1 = {
      customerReference: '112-0895624-0901002',
      salesOrder: 'SO-101',
      totalAmount: 50,
      currency: 'USD',
      documentDate: '2026-10-10'
    };
    const so2 = {
      customerReference: '114-3716751-8038633',
      salesOrder: 'SO-102',
      totalAmount: 90,
      currency: 'USD',
      documentDate: '2026-10-12',
      deliveryBlockReason: '62'
    };

    // When querying multiple orders, targetCalendarDate is null
    const rows = buildAmazonS4ExceptionRows([tx1], [so1, so2], [], null, null);
    assert.equal(rows.length, 2);
    const row1 = rows.find((r) => r.orderId === '112-0895624-0901002');
    const row2 = rows.find((r) => r.orderId === '114-3716751-8038633');
    assert.ok(row1);
    assert.equal(row1.category, 'MATCHED');
    assert.equal(row1.s4Document, 'SO-101');
    assert.ok(row2);
    assert.equal(row2.category, 'BLOCKED_ORDER');
    assert.equal(row2.s4Document, 'SO-102');
    assert.equal(row2.transactionStatus, 'S4_ONLY');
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
