'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { listTransactionsWithShippingAddress } from '../srv/lib/enrich/transaction-enricher.js';

describe('listTransactionsWithShippingAddress deferred RFC reconciliation', () => {
  it('identifies released transactions with DEFERRED_TRANSACTION_ID, matches in S/4 RFC Mode G, sets Revenue Posted & PST date, and ignores SAP and Address calls', async () => {
    // 1. Released shipment with DEFERRED_TRANSACTION_ID (matched in S/4)
    const txReleasedMatched = {
      transactionId: 'tx-rel-matched',
      transactionType: 'Shipment',
      transactionStatus: 'RELEASED',
      postedDate: '2026-10-31T23:39:51Z',
      sellingPartnerMetadata: {
        sellingPartnerId: 'AD4JTYB7A7HOQ',
        marketplaceId: 'ATVPDKIKX0DER',
        accountType: 'Standard Orders'
      },
      relatedIdentifiers: [
        { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-6651003-4821808' },
        { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: '511574823148301' },
        { relatedIdentifierName: 'DEFERRED_TRANSACTION_ID', relatedIdentifierValue: 'DEF-TX-100' }
      ],
      totalAmount: {
        currencyAmount: '15.36',
        currencyCode: 'USD'
      }
    };

    // 2. Released shipment with DEFERRED_TRANSACTION_ID but NOT found in S/4 RFC
    const txReleasedUnmatched = {
      transactionId: 'tx-rel-unmatched',
      transactionType: 'Shipment',
      transactionStatus: 'RELEASED',
      postedDate: '2026-10-31T20:00:00Z',
      sellingPartnerMetadata: {
        sellingPartnerId: 'AD4JTYB7A7HOQ',
        marketplaceId: 'ATVPDKIKX0DER',
        accountType: 'Standard Orders'
      },
      relatedIdentifiers: [
        { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '222-7777777-8888888' },
        { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'SHIP-999' },
        { relatedIdentifierName: 'DEFERRED_TRANSACTION_ID', relatedIdentifierValue: 'DEF-NOT-IN-S4' }
      ],
      totalAmount: {
        currencyAmount: '25.00',
        currencyCode: 'USD'
      }
    };

    // 3. Regular released shipment without DEFERRED_TRANSACTION_ID
    const txReleasedRegular = {
      transactionId: 'tx-rel-regular',
      transactionType: 'Shipment',
      transactionStatus: 'RELEASED',
      postedDate: '2026-10-31T21:00:00Z',
      sellingPartnerMetadata: {
        sellingPartnerId: 'AD4JTYB7A7HOQ',
        marketplaceId: 'ATVPDKIKX0DER',
        accountType: 'Standard Orders'
      },
      relatedIdentifiers: [
        { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '333-8888888-9999999' },
        { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'SHIP-REG' }
      ],
      totalAmount: {
        currencyAmount: '30.00',
        currencyCode: 'USD'
      }
    };

    // 4. Deferred transaction (funds held)
    const txDeferred = {
      transactionId: 'tx-def-1',
      transactionType: 'Shipment',
      transactionStatus: 'DEFERRED',
      postedDate: '2026-10-31T22:00:00Z',
      sellingPartnerMetadata: {
        sellingPartnerId: 'AD4JTYB7A7HOQ',
        marketplaceId: 'ATVPDKIKX0DER',
        accountType: 'Standard Orders'
      },
      relatedIdentifiers: [
        { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '444-9999999-0000000' },
        { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'SHIP-DEF' }
      ]
    };

    let deferredRfcQueriedIds = null;
    let s4SalesOrderQueriedRefs = null;
    let addressResolverQueriedOrderIds = null;

    const mockServices = {
      financesApi: {
        async listAllTransactions() {
          return {
            transactions: [txReleasedMatched, txReleasedUnmatched, txReleasedRegular, txDeferred],
            financesTransactionsSeen: 4
          };
        }
      },
      s4DeferredTransactionsApi: {
        async getDeferredTransactions(ids) {
          deferredRfcQueriedIds = ids;
          return {
            success: true,
            data: [
              {
                transactionId: 'DEF-TX-100',
                postedDate: '2026-10-13T22:08:07Z',
                totalAmount: '15.36'
              }
            ]
          };
        }
      },
      s4SalesOrderApi: {
        async findByCustomerReferences(refs) {
          s4SalesOrderQueriedRefs = refs;
          // Match txReleasedRegular to sales order
          return [
            {
              salesOrder: '5001111',
              customerReference: '333-8888888-9999999-SHIP-REG',
              assignment: '33388888889999999'
            }
          ];
        }
      },
      s4CreditMemoApi: {
        async findByCustomerReferences() {
          return [];
        }
      },
      s4PaymentPostingApi: {
        async findPostedKeys() {
          return new Set();
        }
      },
      addressResolver: {
        async resolve(orderIds) {
          addressResolverQueriedOrderIds = orderIds;
          const map = new Map();
          for (const id of orderIds) {
            map.set(id, {
              status: 'RESOLVED',
              address: { city: 'Los Angeles', stateOrRegion: 'CA', countryCode: 'US' }
            });
          }
          return {
            addresses: map,
            metrics: {
              source: 'orders',
              ordersCalls: orderIds.length,
              ordersSuccesses: orderIds.length,
              ordersErrors: 0,
              orders429Count: 0,
              ordersMs: 10,
              reportUsed: false
            }
          };
        }
      },
      timezone: 'America/Los_Angeles'
    };

    const result = await listTransactionsWithShippingAddress(
      {
        postedAfter: '2026-10-01T00:00:00Z',
        timezone: 'America/Los_Angeles'
      },
      { services: mockServices }
    );

    // 1. Verify S/4 RFC ZAMAZON_DEFERRED_TRANSACTIONS (Mode G) was queried for released transactions with DEFERRED_TRANSACTION_ID
    assert.deepEqual(deferredRfcQueriedIds, ['DEF-TX-100', 'DEF-NOT-IN-S4']);

    // 2. Verify S/4 Sales Order API was NOT queried for txReleasedMatched (customer reference '111-6651003-4821808-511574823148301' was ignored)
    assert.ok(s4SalesOrderQueriedRefs, 'S/4 Sales Order API was called for remaining released transactions');
    assert.ok(!s4SalesOrderQueriedRefs.includes('111-6651003-4821808-511574823148301'), 'S/4 Check was ignored for deferred matched transaction');
    assert.ok(s4SalesOrderQueriedRefs.includes('222-7777777-8888888-SHIP-999'), 'S/4 Check ran for unmatched transaction');
    assert.ok(s4SalesOrderQueriedRefs.includes('333-8888888-9999999-SHIP-REG'), 'S/4 Check ran for regular transaction');

    // 3. Verify Address API was NOT called for txReleasedMatched (orderId '111-6651003-4821808' ignored) or txReleasedRegular (posted in S/4 SO)
    assert.ok(addressResolverQueriedOrderIds, 'Address resolver called for Open transactions');
    assert.ok(!addressResolverQueriedOrderIds.includes('111-6651003-4821808'), 'Address call was ignored for deferred matched transaction');
    assert.ok(!addressResolverQueriedOrderIds.includes('333-8888888-9999999'), 'Address call was ignored for S/4 SO matched transaction');
    assert.ok(addressResolverQueriedOrderIds.includes('222-7777777-8888888'), 'Address call ran for Open transaction');

    // 4. Verify released group results
    const releasedList = result.released.transactions;
    assert.equal(releasedList.length, 3);

    // Transaction 1: Matched via S/4 deferred RFC
    const matchedRow = releasedList.find((t) => t.transactionId === 'tx-rel-matched');
    assert.ok(matchedRow);
    assert.equal(matchedRow.reconcileStatus, 'Revenue Posted');
    // PST date formatted from S/4 postedDate '2026-10-13T22:08:07Z' -> -07:00 (PDT in October)
    assert.equal(matchedRow.deferredTransactionDate, '2026-10-13T15:08:07-07:00');
    assert.equal(matchedRow.shippingAddress.shippingAddressStatus, 'NOT_APPLICABLE');
    assert.equal(
      matchedRow.shippingAddress.shippingAddressMessage,
      'Address lookup skipped: deferred transaction posted in S/4HANA.'
    );

    // Transaction 2: Unmatched in deferred RFC, unmatched in S/4 Sales Order -> Open, Address resolved
    const unmatchedRow = releasedList.find((t) => t.transactionId === 'tx-rel-unmatched');
    assert.ok(unmatchedRow);
    assert.equal(unmatchedRow.reconcileStatus, 'Open');
    assert.equal(unmatchedRow.deferredTransactionDate, null);
    assert.equal(unmatchedRow.shippingAddress.shippingAddressStatus, 'RESOLVED');
    assert.equal(unmatchedRow.shippingAddress.city, 'Los Angeles');

    // Transaction 3: Regular transaction matched in S/4 Sales Order
    const regularRow = releasedList.find((t) => t.transactionId === 'tx-rel-regular');
    assert.ok(regularRow);
    assert.equal(regularRow.reconcileStatus, 'Revenue Posted');
    assert.equal(regularRow.salesOrder, '5001111');
    assert.equal(regularRow.deferredTransactionDate, null);
    assert.equal(regularRow.shippingAddress.shippingAddressStatus, 'NOT_APPLICABLE');

    // 5. Verify deferred group has txDeferred
    const deferredList = result.deferred.transactions;
    assert.equal(deferredList.length, 1);
    assert.equal(deferredList[0].transactionId, 'tx-def-1');
  });
});
