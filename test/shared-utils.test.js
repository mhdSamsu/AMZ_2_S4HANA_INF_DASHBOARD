'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { sleep } from '../srv/lib/shared/sleep.js';
import {
  firstNonEmpty,
  firstNonEmptyFromObjects
} from '../srv/lib/shared/first-non-empty.js';
import { hasAnyValue } from '../srv/lib/shared/address-utils.js';
import { AppError, validationError } from '../srv/lib/shared/app-error.js';
import {
  sanitizeErrorMessage,
  mapErrorToCds
} from '../srv/lib/shared/error-mapping.js';
import { S4SalesOrderApi } from '../srv/lib/s4/s4-sales-order-api.js';
import { isProductionRuntime } from '../srv/lib/s4/s4-http.js';
import {
  getConfig,
  resetConfigCache,
  CONFIG_CACHE_TTL_MS
} from '../srv/lib/config/config.js';
import {
  getS4Config,
  resetS4ConfigCache,
  S4_CONFIG_CACHE_TTL_MS
} from '../srv/lib/s4/s4-config.js';
import {
  getServices,
  resetServicesCache,
  SERVICES_CACHE_TTL_MS,
  listDeltaTransactionsWithShippingAddress
} from '../srv/lib/enrich/transaction-enricher.js';
import {
  createXmlAcceptMiddleware,
  MAX_XML_BUFFER_BYTES
} from '../srv/lib/http/xml-accept-middleware.js';

describe('Shared Utilities - sleep', () => {
  it('waits for the specified duration', async () => {
    const start = Date.now();
    await sleep(20);
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= 15, `Expected elapsed >= 15ms, got ${elapsed}ms`);
  });

  it('handles negative or invalid values gracefully', async () => {
    await sleep(-10);
    await sleep(NaN);
    assert.ok(true);
  });
});

describe('Shared Utilities - firstNonEmpty', () => {
  it('returns the first non-empty string among arguments', () => {
    assert.equal(firstNonEmpty(undefined, null, '', 'first', 'second'), 'first');
    assert.equal(firstNonEmpty('   '), '   ');
    assert.equal(firstNonEmpty('', null, undefined), undefined);
  });

  it('firstNonEmptyFromObjects searches across objects by key list', () => {
    const obj1 = { a: '', b: null };
    const obj2 = { b: 'fromObj2', c: 'fromObj2C' };
    const obj3 = { a: 'fromObj3' };

    assert.equal(firstNonEmptyFromObjects([obj1, obj2, obj3], ['a']), 'fromObj3');
    assert.equal(firstNonEmptyFromObjects([obj1, obj2, obj3], ['b']), 'fromObj2');
    assert.equal(firstNonEmptyFromObjects([obj1, obj2, obj3], ['x', 'c']), 'fromObj2C');
    assert.equal(firstNonEmptyFromObjects([obj1], ['nonexistent']), undefined);
  });
});

describe('Shared Utilities - address-utils hasAnyValue', () => {
  it('returns true when at least one field is non-empty', () => {
    assert.equal(hasAnyValue({ city: 'Seattle' }), true);
    assert.equal(hasAnyValue({ stateOrRegion: 'WA' }), true);
    assert.equal(hasAnyValue({ countryCode: 'US' }), true);
  });

  it('returns false when all geographic fields are empty or missing', () => {
    assert.equal(hasAnyValue({}), false);
    assert.equal(hasAnyValue(null), false);
    assert.equal(hasAnyValue(undefined), false);
    assert.equal(hasAnyValue({ city: '', stateOrRegion: null, countryCode: undefined }), false);
  });
});

describe('Shared Utilities - AppError and validationError', () => {
  it('constructs an AppError extending Error with proper properties', () => {
    const causeErr = new Error('Root cause');
    const err = new AppError('Something went wrong', {
      code: 'TEST_ERROR',
      statusCode: 502,
      cause: causeErr,
      extraField: 'extraValue'
    });

    assert.ok(err instanceof Error);
    assert.ok(err instanceof AppError);
    assert.equal(err.name, 'AppError');
    assert.equal(err.message, 'Something went wrong');
    assert.equal(err.code, 'TEST_ERROR');
    assert.equal(err.statusCode, 502);
    assert.equal(err.cause, causeErr);
    assert.equal(err.extraField, 'extraValue');
  });

  it('validationError creates a 400 VALIDATION_ERROR', () => {
    const err = validationError('Invalid input parameter');
    assert.ok(err instanceof AppError);
    assert.equal(err.statusCode, 400);
    assert.equal(err.code, 'VALIDATION_ERROR');
    assert.equal(err.message, 'Invalid input parameter');
  });
});

describe('Shared Utilities - error-mapping', () => {
  it('sanitizeErrorMessage redacts sensitive and verbose details', () => {
    assert.equal(
      sanitizeErrorMessage({
        code: 'S4_API_ERROR',
        message: 'https://user:pass@s4.internal:44300/sap/opu/odata/sap/API_SALES_ORDER_SRV/$batch'
      }),
      'S4_API_ERROR'
    );

    assert.equal(
      sanitizeErrorMessage({
        code: 'LWA_TOKEN_ERROR',
        message: 'Failed to obtain token from https://api.amazon.com/auth/o2/token'
      }),
      'LWA_TOKEN_ERROR'
    );

    assert.equal(
      sanitizeErrorMessage({
        code: 'S4_CONNECTIVITY_ERROR',
        message: 'connect ETIMEDOUT to S/4 gateway'
      }),
      'connect ETIMEDOUT to S/4 gateway'
    );

    assert.equal(
      sanitizeErrorMessage({
        message: 'SSL certificate verification failed'
      }),
      'UNEXPECTED_ERROR'
    );
  });

  it('mapErrorToCds maps various error types to req.error', () => {
    const calls = [];
    const mockReq = {
      error: (status, message, code) => {
        calls.push({ status, message, code });
        return { status, message, code };
      }
    };

    mapErrorToCds(mockReq, validationError('bad param'));
    assert.deepEqual(calls[0], {
      status: 400,
      message: 'bad param',
      code: 'VALIDATION_ERROR'
    });

    mapErrorToCds(mockReq, { code: 'LWA_TOKEN_ERROR' });
    assert.equal(calls[1].status, 502);
    assert.equal(calls[1].code, 'LWA_TOKEN_ERROR');

    mapErrorToCds(mockReq, { statusCode: 403 }, { upstreamName: 'Amazon SP-API' });
    assert.equal(calls[2].status, 403);
    assert.equal(calls[2].message, 'Not authorized to call Amazon SP-API.');

    mapErrorToCds(mockReq, { code: 'S4_CONNECTIVITY_ERROR' });
    assert.equal(calls[3].status, 502);
    assert.ok(calls[3].message.includes('S/4HANA host unreachable'));

    mapErrorToCds(mockReq, { code: 'SP_API_RATE_LIMIT' });
    assert.equal(calls[4].status, 429);
  });
});

describe('S4SalesOrderApi.checkConnection', () => {
  it('executes a lightweight OData query to verify S/4 connectivity', async () => {
    let capturedOpts = null;
    const mockHttpBatch = async (opts) => {
      capturedOpts = opts;
      return [{ d: { results: [{ SalesOrder: '1000' }] } }];
    };

    const api = new S4SalesOrderApi(
      {
        destinationName: 'TEST_DEST',
        salesOrderPath: '/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder',
        shipmentCustomerRefField: 'PurchaseOrderByCustomer',
        requestTimeoutMs: 10000
      },
      { httpBatch: mockHttpBatch }
    );

    const result = await api.checkConnection();
    assert.ok(capturedOpts);
    assert.equal(capturedOpts.destinationName, 'TEST_DEST');
    assert.equal(capturedOpts.queries.length, 1);
    assert.equal(capturedOpts.queries[0].$top, '1');
    assert.equal(capturedOpts.queries[0].$select, 'SalesOrder,PurchaseOrderByCustomer');
    assert.ok(result);
  });
});

describe('isProductionRuntime environment detection', () => {
  it('detects Kyma and Kubernetes environments', () => {
    const origKube = process.env.KUBERNETES_SERVICE_HOST;
    const origNodeEnv = process.env.NODE_ENV;
    const origVcap = process.env.VCAP_APPLICATION;
    const origKyma = process.env.KYMA_NAMESPACE;

    delete process.env.VCAP_APPLICATION;
    delete process.env.NODE_ENV;
    delete process.env.KUBERNETES_SERVICE_HOST;
    delete process.env.KYMA_NAMESPACE;

    try {
      assert.equal(isProductionRuntime(), false);

      process.env.KUBERNETES_SERVICE_HOST = '10.0.0.1';
      assert.equal(isProductionRuntime(), true);
      delete process.env.KUBERNETES_SERVICE_HOST;

      process.env.KYMA_NAMESPACE = 'production-ns';
      assert.equal(isProductionRuntime(), true);
      delete process.env.KYMA_NAMESPACE;

      process.env.NODE_ENV = 'production';
      assert.equal(isProductionRuntime(), true);
    } finally {
      if (origKube) process.env.KUBERNETES_SERVICE_HOST = origKube;
      else delete process.env.KUBERNETES_SERVICE_HOST;
      if (origNodeEnv) process.env.NODE_ENV = origNodeEnv;
      else delete process.env.NODE_ENV;
      if (origVcap) process.env.VCAP_APPLICATION = origVcap;
      else delete process.env.VCAP_APPLICATION;
      if (origKyma) process.env.KYMA_NAMESPACE = origKyma;
      else delete process.env.KYMA_NAMESPACE;
    }
  });
});

describe('Cache TTL Constants and Invalidation', () => {
  it('defines 15 minute TTL constants', () => {
    assert.equal(CONFIG_CACHE_TTL_MS, 15 * 60 * 1000);
    assert.equal(S4_CONFIG_CACHE_TTL_MS, 15 * 60 * 1000);
    assert.equal(SERVICES_CACHE_TTL_MS, 15 * 60 * 1000);
  });

  it('exposes reset methods for all cache singletons', () => {
    assert.doesNotThrow(() => resetConfigCache());
    assert.doesNotThrow(() => resetS4ConfigCache());
    assert.doesNotThrow(() => resetServicesCache());
  });
});

describe('XML Middleware Buffer Overflow Guard', () => {
  it('guards against bodies exceeding MAX_XML_BUFFER_BYTES', (t, done) => {
    const middleware = createXmlAcceptMiddleware();
    const req = {
      headers: { accept: 'application/xml' },
      url: '/odata/v4/amazon-transactions/listTransactionsWithShippingAddress()'
    };

    let originalEndCalled = false;
    let writtenData = [];

    const res = {
      getHeader: (h) => (h.toLowerCase() === 'content-type' ? 'application/json' : null),
      setHeader: () => {},
      removeHeader: () => {},
      write: (data) => {
        writtenData.push(data);
      },
      end: (data) => {
        if (data) writtenData.push(data);
        originalEndCalled = true;
      }
    };

    middleware(req, res, () => {});

    // Write a huge chunk exceeding MAX_XML_BUFFER_BYTES
    const oversizedChunk = Buffer.alloc(MAX_XML_BUFFER_BYTES + 1024, 'a');
    res.write(oversizedChunk);
    res.end();

    assert.ok(originalEndCalled);
    assert.equal(writtenData.length, 1);
    assert.equal(writtenData[0].byteLength, oversizedChunk.byteLength);
    done();
  });
});

describe('listDeltaTransactionsWithShippingAddress export', () => {
  it('exports listDeltaTransactionsWithShippingAddress as an async function', () => {
    assert.equal(typeof listDeltaTransactionsWithShippingAddress, 'function');
  });
});

