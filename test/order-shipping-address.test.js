'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { handleGetOrderShippingAddress } from '../srv/amazon-transactions-service.js';

describe('handleGetOrderShippingAddress', () => {
  it('returns UNAVAILABLE when orderId is empty', async () => {
    const res = await handleGetOrderShippingAddress({ data: { orderId: '   ' } });
    assert.equal(res.shippingAddressStatus, 'UNAVAILABLE');
    assert.equal(res.shippingAddressMessage, 'Order ID is required');
  });

  it('returns UNAVAILABLE (not RESOLVED) when order exists in Amazon SP-API but has no shipping address', async () => {
    const mockServices = {
      config: { spApi: { ordersPath: '/orders/2026-01-01/orders' } },
      spApiClient: {
        async get() {
          // Amazon SP-API responds 200 OK, but order has no recipient / delivery address (e.g. FBA or restricted role)
          return {
            order: {
              orderId: '111-4345750-9509806',
              orderStatus: 'Shipped'
            }
          };
        }
      },
      ordersApi: {
        async getShippingAddressesByOrderIds(ids) {
          const map = new Map();
          map.set(ids[0], { status: 'UNAVAILABLE', address: null, message: null });
          return { addresses: map };
        }
      }
    };

    const res = await handleGetOrderShippingAddress(
      { data: { orderId: '111-4345750-9509806' } },
      mockServices
    );

    assert.equal(res.orderId, '111-4345750-9509806');
    assert.equal(res.shippingAddressStatus, 'UNAVAILABLE');
    assert.equal(res.shippingAddressMessage, 'Shipping address unavailable for this order');
  });

  it('returns UNAVAILABLE when deliveryAddress contains only empty/whitespace values', async () => {
    const mockServices = {
      config: { spApi: { ordersPath: '/orders/2026-01-01/orders' } },
      spApiClient: {
        async get() {
          return {
            order: {
              recipient: {
                deliveryAddress: {
                  addressLine1: '  ',
                  city: '',
                  stateOrRegion: null,
                  postalCode: undefined
                }
              }
            }
          };
        }
      },
      ordersApi: {
        async getShippingAddressesByOrderIds() {
          return { addresses: new Map() };
        }
      }
    };

    const res = await handleGetOrderShippingAddress(
      { data: { orderId: '111-2222222-3333333' } },
      mockServices
    );

    assert.equal(res.shippingAddressStatus, 'UNAVAILABLE');
  });

  it('returns RESOLVED with formatted address fields when Amazon SP-API returns deliveryAddress', async () => {
    const mockServices = {
      config: { spApi: { ordersPath: '/orders/2026-01-01/orders' } },
      spApiClient: {
        async get() {
          return {
            order: {
              recipient: {
                deliveryAddress: {
                  name: 'Jane Doe',
                  addressLine1: '123 Main St',
                  addressLine2: 'Apt 4B',
                  city: 'Seattle',
                  stateOrRegion: 'WA',
                  postalCode: '98101',
                  countryCode: 'US'
                }
              }
            }
          };
        }
      },
      ordersApi: null
    };

    const res = await handleGetOrderShippingAddress(
      { data: { orderId: '111-9999999-8888888' } },
      mockServices
    );

    assert.equal(res.orderId, '111-9999999-8888888');
    assert.equal(res.shippingAddressStatus, 'RESOLVED');
    assert.equal(res.shippingAddressMessage, '');
    assert.equal(res.name, 'Jane Doe');
    assert.equal(res.addressLine1, '123 Main St');
    assert.equal(res.addressLine2, 'Apt 4B');
    assert.equal(res.city, 'Seattle');
    assert.equal(res.stateOrRegion, 'WA');
    assert.equal(res.postalCode, '98101');
    assert.equal(res.countryCode, 'US');
  });

  it('returns UNAVAILABLE when SP-API returns 404', async () => {
    const mockServices = {
      config: { spApi: { ordersPath: '/orders/2026-01-01/orders' } },
      spApiClient: {
        async get() {
          throw Object.assign(new Error('Not found'), { statusCode: 404 });
        }
      },
      ordersApi: null
    };

    const res = await handleGetOrderShippingAddress(
      { data: { orderId: '111-0000000-0000000' } },
      mockServices
    );

    assert.equal(res.shippingAddressStatus, 'UNAVAILABLE');
    assert.equal(res.shippingAddressMessage, 'Order not found in Amazon SP-API');
  });

  it('returns UNAVAILABLE with informative message when SP-API returns 403', async () => {
    const mockServices = {
      config: { spApi: { ordersPath: '/orders/2026-01-01/orders' } },
      spApiClient: {
        async get() {
          throw Object.assign(new Error('Forbidden'), { statusCode: 403 });
        }
      },
      ordersApi: null
    };

    const res = await handleGetOrderShippingAddress(
      { data: { orderId: '111-0000000-0000000' } },
      mockServices
    );

    assert.equal(res.shippingAddressStatus, 'UNAVAILABLE');
    assert.match(res.shippingAddressMessage, /Direct-to-Consumer/i);
  });

  it('resolves address via ordersApi fallback when direct lookup has no address', async () => {
    const mockServices = {
      config: { spApi: { ordersPath: '/orders/2026-01-01/orders' } },
      spApiClient: {
        async get() {
          return { order: null };
        }
      },
      ordersApi: {
        async getShippingAddressesByOrderIds(ids) {
          const map = new Map();
          map.set(ids[0], {
            status: 'RESOLVED',
            address: {
              city: 'Portland',
              stateOrRegion: 'OR',
              countryCode: 'US'
            }
          });
          return { addresses: map };
        }
      }
    };

    const res = await handleGetOrderShippingAddress(
      { data: { orderId: '111-7777777-6666666' } },
      mockServices
    );

    assert.equal(res.shippingAddressStatus, 'RESOLVED');
    assert.equal(res.city, 'Portland');
    assert.equal(res.stateOrRegion, 'OR');
    assert.equal(res.countryCode, 'US');
  });

  it('returns lastUpdateDate and lastUpdateDatePst when SP-API returns order with lastUpdateDate', async () => {
    const mockServices = {
      config: { spApi: { ordersPath: '/orders/2026-01-01/orders' } },
      spApiClient: {
        async get() {
          return {
            order: {
              lastUpdateDate: '2026-10-04T23:59:48Z',
              recipient: {
                deliveryAddress: {
                  city: 'mayaguez',
                  stateOrRegion: 'PR',
                  countryCode: 'US'
                }
              }
            }
          };
        }
      },
      ordersApi: null
    };

    const res = await handleGetOrderShippingAddress(
      { data: { orderId: '112-3644986-1365002' } },
      mockServices
    );

    assert.equal(res.orderId, '112-3644986-1365002');
    assert.equal(res.shippingAddressStatus, 'RESOLVED');
    assert.equal(res.city, 'mayaguez');
    assert.equal(res.lastUpdateDate, '2026-10-04T23:59:48Z');
    assert.ok(res.lastUpdateDatePst);
    assert.match(res.lastUpdateDatePst, /PST/);
  });

  it('returns lastUpdateDate and lastUpdateDatePst when SP-API returns lastUpdatedTime (v2026-01-01 format)', async () => {
    const mockServices = {
      config: { spApi: { ordersPath: '/orders/2026-01-01/orders' } },
      spApiClient: {
        async get() {
          return {
            order: {
              orderId: '112-3844986-1365002',
              lastUpdatedTime: '2026-10-05T06:59:39.139Z',
              recipient: {
                deliveryAddress: {
                  city: 'mayaguez',
                  stateOrRegion: 'PR',
                  countryCode: 'US'
                }
              }
            }
          };
        }
      },
      ordersApi: null
    };

    const res = await handleGetOrderShippingAddress(
      { data: { orderId: '112-3844986-1365002' } },
      mockServices
    );

    assert.equal(res.orderId, '112-3844986-1365002');
    assert.equal(res.shippingAddressStatus, 'RESOLVED');
    assert.equal(res.city, 'mayaguez');
    assert.equal(res.lastUpdateDate, '2026-10-05T06:59:39.139Z');
    assert.equal(res.lastUpdateDatePst, '2026-10-04 23:59:39 PST');
  });
});

