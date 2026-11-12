'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  listTransactionsWithShippingAddress,
  listDeltaTransactionsWithShippingAddress
} from '../srv/lib/enrich/transaction-enricher.js';

describe('Deferred transactions S/4 Sales Order matching and delta exclusion', () => {
  // Amazon Order 1: 114-9923603-9992209-512036714629301 (Status: DEFERRED, created in SAP)
  const txDeferred1 = {
    transactionId: '7-EecMymrxDZORlMkzaW3fw6frbJwYW-4MocsxDg6Ns',
    transactionType: 'Shipment',
    transactionStatus: 'DEFERRED',
    postedDate: '2026-11-02T23:00:55-08:00',
    sellingPartnerMetadata: {
      sellingPartnerId: 'AD4JTYB7A7HOQ',
      marketplaceId: 'ATVPDKIKX0DER',
      accountType: 'Standard Orders'
    },
    relatedIdentifiers: [
      { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '114-9923603-9992209' },
      { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: '512036714629301' }
    ],
    totalAmount: { currencyAmount: '22.59', currencyCode: 'USD' }
  };

  // Amazon Order 2: 113-1548941-0803447-511866022454301 (Status: DEFERRED, created in SAP)
  const txDeferred2 = {
    transactionId: '_B9jRjzxkgZKao2sPy67LhZ7HM0gkfnd-3zw7QpVeTw',
    transactionType: 'Shipment',
    transactionStatus: 'DEFERRED',
    postedDate: '2026-11-02T23:00:56-08:00',
    sellingPartnerMetadata: {
      sellingPartnerId: 'AD4JTYB7A7HOQ',
      marketplaceId: 'ATVPDKIKX0DER',
      accountType: 'Standard Orders'
    },
    relatedIdentifiers: [
      { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '113-1548941-0803447' },
      { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: '511866022454301' }
    ],
    totalAmount: { currencyAmount: '24.71', currencyCode: 'USD' }
  };

  // Amazon Order 3: 112-0000000-0000000-511999999999901 (Status: DEFERRED, NOT yet created in SAP)
  const txDeferredNotCreated = {
    transactionId: 'uncreated-def-tx-3',
    transactionType: 'Shipment',
    transactionStatus: 'DEFERRED',
    postedDate: '2026-11-02T23:10:00-08:00',
    sellingPartnerMetadata: {
      sellingPartnerId: 'AD4JTYB7A7HOQ',
      marketplaceId: 'ATVPDKIKX0DER',
      accountType: 'Standard Orders'
    },
    relatedIdentifiers: [
      { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '112-0000000-0000000' },
      { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: '511999999999901' }
    ],
    totalAmount: { currencyAmount: '19.99', currencyCode: 'USD' }
  };

  function createMockServices() {
    let queriedRefs = [];
    return {
      getQueriedRefs: () => queriedRefs,
      services: {
        financesApi: {
          async listAllTransactions() {
            return {
              transactions: [txDeferred1, txDeferred2, txDeferredNotCreated],
              financesTransactionsSeen: 3
            };
          }
        },
        s4DeferredTransactionsApi: {
          async getDeferredTransactions() {
            return { success: true, data: [] };
          }
        },
        s4SalesOrderApi: {
          async findByCustomerReferences(refs) {
            queriedRefs = refs;
            const found = [];
            if (refs.includes('114-9923603-9992209-512036714629301')) {
              found.push({
                salesOrder: '90000101',
                customerReference: '114-9923603-9992209-512036714629301',
                assignment: '11499236039992209'
              });
            }
            if (refs.includes('113-1548941-0803447-511866022454301')) {
              found.push({
                salesOrder: '90000102',
                customerReference: '113-1548941-0803447-511866022454301',
                assignment: '11315489410803447'
              });
            }
            return found;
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
            const map = new Map();
            for (const id of orderIds) {
              map.set(id, {
                status: 'RESOLVED',
                address: { city: 'Seattle', stateOrRegion: 'WA', countryCode: 'US' }
              });
            }
            return {
              addresses: map,
              metrics: { source: 'orders', ordersCalls: orderIds.length }
            };
          }
        },
        timezone: 'America/Los_Angeles'
      }
    };
  }

  it('listDeltaTransactionsWithShippingAddress queries S/4 for deferred shipments and drops orders already created in SAP', async () => {
    const mock = createMockServices();
    const result = await listDeltaTransactionsWithShippingAddress(
      {
        postedAfter: '2026-11-02T00:00:00-08:00',
        timezone: 'America/Los_Angeles'
      },
      { services: mock.services }
    );

    // S/4 Sales Order API MUST be queried for deferred shipment customer references
    const queriedRefs = mock.getQueriedRefs();
    assert.ok(
      queriedRefs.includes('114-9923603-9992209-512036714629301'),
      '114-9923603-9992209-512036714629301 must be checked against S/4'
    );
    assert.ok(
      queriedRefs.includes('113-1548941-0803447-511866022454301'),
      '113-1548941-0803447-511866022454301 must be checked against S/4'
    );
    assert.ok(
      queriedRefs.includes('112-0000000-0000000-511999999999901'),
      '112-0000000-0000000-511999999999901 must be checked against S/4'
    );

    // In delta catch-up, the two already-created orders must be DROPPED, only the uncreated order kept
    const deltaTransactions = result.deferred.transactions;
    assert.equal(deltaTransactions.length, 1, 'Only uncreated deferred shipment should remain in delta');
    assert.equal(deltaTransactions[0].transactionId, 'uncreated-def-tx-3');
    assert.equal(deltaTransactions[0].reconcileStatus, 'Open');
  });

  it('listTransactionsWithShippingAddress populates reconcileStatus=Revenue Posted and S/4 document numbers for created DEFERRED orders', async () => {
    const mock = createMockServices();
    const result = await listTransactionsWithShippingAddress(
      {
        postedAfter: '2026-11-02T00:00:00-08:00',
        timezone: 'America/Los_Angeles'
      },
      { services: mock.services }
    );

    const deferredTransactions = result.deferred.transactions;
    assert.equal(deferredTransactions.length, 3);

    // 1. First order already created in SAP
    const order1 = deferredTransactions.find(
      (tx) => tx.transactionId === '7-EecMymrxDZORlMkzaW3fw6frbJwYW-4MocsxDg6Ns'
    );
    assert.ok(order1);
    assert.equal(order1.reconcileStatus, 'Revenue Posted');
    assert.equal(order1.salesOrder, '90000101');
    assert.equal(order1.customerReference, '114-9923603-9992209-512036714629301');
    assert.equal(order1.assignment, '11499236039992209');
    assert.equal(order1.shippingAddress.shippingAddressStatus, 'NOT_APPLICABLE');

    // 2. Second order already created in SAP
    const order2 = deferredTransactions.find(
      (tx) => tx.transactionId === '_B9jRjzxkgZKao2sPy67LhZ7HM0gkfnd-3zw7QpVeTw'
    );
    assert.ok(order2);
    assert.equal(order2.reconcileStatus, 'Revenue Posted');
    assert.equal(order2.salesOrder, '90000102');
    assert.equal(order2.customerReference, '113-1548941-0803447-511866022454301');
    assert.equal(order2.assignment, '11315489410803447');
    assert.equal(order2.shippingAddress.shippingAddressStatus, 'NOT_APPLICABLE');

    // 3. Third order not yet created in SAP
    const order3 = deferredTransactions.find(
      (tx) => tx.transactionId === 'uncreated-def-tx-3'
    );
    assert.ok(order3);
    assert.equal(order3.reconcileStatus, 'Open');
    assert.equal(order3.salesOrder, null);
    assert.equal(order3.shippingAddress.shippingAddressStatus, 'RESOLVED');
  });
});
