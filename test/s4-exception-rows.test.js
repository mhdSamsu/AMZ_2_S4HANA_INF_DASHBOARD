'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildAmazonS4ExceptionRows, aggregateAmountMismatchKpis } from '../srv/lib/s4/s4-exception-rows.js';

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

    assert.equal(rows.length, 3);
    assert.equal(rows[0].category, 'MISSING_ORDER');
    assert.equal(rows[0].categoryLabel, 'Missing order');
    assert.equal(rows[0].documentId, 'X1Y2Z3');
    assert.equal(rows[1].category, 'AMOUNT_MISMATCH');
    assert.equal(rows[1].s4Document, '5000001');
    assert.equal(rows[1].amazonAmount, 50);
    assert.equal(rows[1].s4Amount, 40);
    assert.equal(rows[2].category, 'MISSING_REFUND');
    assert.equal(rows[2].documentId, 'amzn1.refund.abc123');
  });

  it('omits matched amounts within 0.01', () => {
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
    assert.equal(rows.length, 0);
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
