'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateStandardListTransactionsParams } from '../srv/lib/enrich/validate-params.js';
import { FinancesApi } from '../srv/lib/amazon/finances-api.js';
import { getStandardTransactions } from '../srv/lib/enrich/transaction-enricher.js';
import {
  handleStandardListTransactions,
  requestStandardTransactionsParamsForLog
} from '../srv/amazon-transactions-service.js';

describe('validateStandardListTransactionsParams', () => {
  it('requires postedAfter when relatedIdentifierName/Value and nextToken are not provided', () => {
    assert.throws(
      () => validateStandardListTransactionsParams({}),
      (err) =>
        err.statusCode === 400 &&
        /postedAfter is required when relatedIdentifierName\/Value and nextToken are not provided/.test(
          err.message
        )
    );
  });

  it('accepts nextToken alone without postedAfter', () => {
    const res = validateStandardListTransactionsParams({ nextToken: 'token-abc-123' });
    assert.equal(res.nextToken, 'token-abc-123');
    assert.equal(res.postedAfter, undefined);
  });

  it('accepts relatedIdentifierName and Value alone without postedAfter', () => {
    const res = validateStandardListTransactionsParams({
      relatedIdentifierName: 'ORDER_ID',
      relatedIdentifierValue: '123-4567890-1234567'
    });
    assert.equal(res.relatedIdentifierName, 'ORDER_ID');
    assert.equal(res.relatedIdentifierValue, '123-4567890-1234567');
    assert.equal(res.postedAfter, undefined);
  });

  it('validates ISO dates and converts to ISO strings', () => {
    const after = '2026-08-01T00:00:00Z';
    const before = '2026-08-15T00:00:00Z';
    const res = validateStandardListTransactionsParams({
      postedAfter: after,
      postedBefore: before
    });
    assert.equal(res.postedAfter, new Date(after).toISOString());
    assert.equal(res.postedBefore, new Date(before).toISOString());
  });

  it('throws 400 when postedBefore <= postedAfter', () => {
    assert.throws(
      () =>
        validateStandardListTransactionsParams({
          postedAfter: '2026-08-15T00:00:00Z',
          postedBefore: '2026-08-01T00:00:00Z'
        }),
      (err) => err.statusCode === 400 && /postedBefore must be later than postedAfter/.test(err.message)
    );
  });

  it('validates transactionStatus (DEFERRED, RELEASED, DEFERRED_RELEASED)', () => {
    const postedAfter = '2026-08-01T00:00:00Z';
    assert.equal(
      validateStandardListTransactionsParams({ postedAfter, transactionStatus: 'DEFERRED' })
        .transactionStatus,
      'DEFERRED'
    );
    assert.equal(
      validateStandardListTransactionsParams({ postedAfter, transactionStatus: 'RELEASED' })
        .transactionStatus,
      'RELEASED'
    );
    assert.equal(
      validateStandardListTransactionsParams({ postedAfter, transactionStatus: 'DEFERRED_RELEASED' })
        .transactionStatus,
      'DEFERRED_RELEASED'
    );
    assert.throws(
      () => validateStandardListTransactionsParams({ postedAfter, transactionStatus: 'INVALID_STATUS' }),
      (err) => err.statusCode === 400 && /transactionStatus must be one of/.test(err.message)
    );
  });

  it('validates relatedIdentifierName and relatedIdentifierValue pairs', () => {
    const res = validateStandardListTransactionsParams({
      relatedIdentifierName: 'ORDER_ID',
      relatedIdentifierValue: '123-4567890-1234567'
    });
    assert.equal(res.relatedIdentifierName, 'ORDER_ID');
    assert.equal(res.relatedIdentifierValue, '123-4567890-1234567');

    assert.throws(
      () =>
        validateStandardListTransactionsParams({
          relatedIdentifierName: 'ORDER_ID'
        }),
      (err) =>
        err.statusCode === 400 &&
        /relatedIdentifierName and relatedIdentifierValue must be provided together/.test(err.message)
    );

    assert.throws(
      () =>
        validateStandardListTransactionsParams({
          relatedIdentifierValue: '123-4567890-1234567'
        }),
      (err) =>
        err.statusCode === 400 &&
        /relatedIdentifierName and relatedIdentifierValue must be provided together/.test(err.message)
    );
  });

  it('validates marketplaceId format if provided', () => {
    const res = validateStandardListTransactionsParams({
      nextToken: 'abc',
      marketplaceId: 'ATVPDKIKX0DER'
    });
    assert.equal(res.marketplaceId, 'ATVPDKIKX0DER');

    assert.throws(
      () =>
        validateStandardListTransactionsParams({
          nextToken: 'abc',
          marketplaceId: 'bad_id!'
        }),
      (err) => err.statusCode === 400 && /marketplaceId format looks invalid/.test(err.message)
    );
  });
});

describe('FinancesApi.listTransactions', () => {
  it('calls SP-API path with query parameters and returns standard response structure', async () => {
    let capturedPath = null;
    let capturedQuery = null;

    const mockClient = {
      async get(path, { query }) {
        capturedPath = path;
        capturedQuery = query;
        return {
          payload: {
            nextToken: 'next-tok-1',
            transactions: [
              {
                transactionId: 'tx-001',
                transactionType: 'Shipment',
                postedDate: '2026-08-01T12:00:00Z',
                totalAmount: { currencyCode: 'USD', currencyAmount: 25.5 }
              }
            ]
          }
        };
      }
    };

    const financesApi = new FinancesApi(mockClient);
    const res = await financesApi.listTransactions({
      postedAfter: '2026-08-01T00:00:00Z',
      postedBefore: '2026-08-02T00:00:00Z',
      marketplaceId: 'ATVPDKIKX0DER',
      transactionStatus: 'RELEASED'
    });

    assert.equal(capturedPath, '/finances/2024-06-19/transactions');
    assert.equal(capturedQuery.postedAfter, '2026-08-01T00:00:00Z');
    assert.equal(capturedQuery.postedBefore, '2026-08-02T00:00:00Z');
    assert.equal(capturedQuery.marketplaceId, 'ATVPDKIKX0DER');
    assert.equal(capturedQuery.transactionStatus, 'RELEASED');

    // Standard SP-API payload
    assert.equal(res.payload.nextToken, 'next-tok-1');
    assert.equal(res.payload.transactions.length, 1);
    assert.equal(res.payload.transactions[0].transactionId, 'tx-001');

    // Backward compatibility aliases for listAllTransactions
    assert.equal(res.nextToken, 'next-tok-1');
    assert.equal(res.transactions.length, 1);
  });
});

describe('getStandardTransactions', () => {
  it('delegates to financesApi without address enrichment and returns ListTransactionsResponse', async () => {
    const mockFinancesApi = {
      async listTransactions(params) {
        assert.equal(params.marketplaceId, 'ATVPDKIKX0DER');
        return {
          payload: {
            nextToken: 'tok-xyz',
            transactions: [
              { transactionId: 'tx-std-1', transactionType: 'Refund' }
            ]
          }
        };
      }
    };

    const result = await getStandardTransactions(
      { postedAfter: '2026-08-01T00:00:00Z', marketplaceId: 'ATVPDKIKX0DER' },
      { financesApi: mockFinancesApi, timezone: 'UTC' }
    );

    assert.deepEqual(result, {
      payload: {
        transactions: [{ transactionId: 'tx-std-1', transactionType: 'Refund' }],
        nextToken: 'tok-xyz'
      }
    });
  });
});

describe('handleStandardListTransactions', () => {
  it('returns standard ListTransactionsResponse on success', async () => {
    const mockFinancesApi = {
      async listTransactions() {
        return {
          payload: {
            nextToken: null,
            transactions: [{ transactionId: 'tx-100' }]
          }
        };
      }
    };

    const req = {
      data: { postedAfter: '2026-08-01T00:00:00Z' }
    };

    const res = await handleStandardListTransactions(req, {
      financesApi: mockFinancesApi,
      timezone: 'UTC'
    });

    assert.equal(res.payload.transactions.length, 1);
    assert.equal(res.payload.transactions[0].transactionId, 'tx-100');
    assert.equal(res.payload.nextToken, null);
  });

  it('maps error to CDS when upstream call fails', async () => {
    const mockFinancesApi = {
      async listTransactions() {
        const err = new Error('SP-API rate limit exceeded');
        err.statusCode = 429;
        err.code = 'SP_API_RATE_LIMIT';
        throw err;
      }
    };

    let rejectedStatus = null;
    let rejectedMessage = null;
    let rejectedCode = null;
    const req = {
      data: { postedAfter: '2026-08-01T00:00:00Z' },
      error(status, message, code) {
        rejectedStatus = status;
        rejectedMessage = message;
        rejectedCode = code;
        return { status, message, code };
      }
    };

    await handleStandardListTransactions(req, {
      financesApi: mockFinancesApi,
      timezone: 'UTC'
    });

    assert.equal(rejectedStatus, 429);
    assert.match(rejectedMessage, /rate limit exceeded/);
    assert.equal(rejectedCode, 'SP_API_RATE_LIMIT');
  });
});

describe('requestStandardTransactionsParamsForLog', () => {
  it('extracts non-empty log params and flags hasNextToken', () => {
    const logged = requestStandardTransactionsParamsForLog({
      postedAfter: '2026-08-01T00:00:00Z',
      postedBefore: '',
      marketplaceId: 'ATVPDKIKX0DER',
      transactionStatus: 'RELEASED',
      nextToken: 'abc',
      internalField: 'hidden'
    });

    assert.deepEqual(logged, {
      postedAfter: '2026-08-01T00:00:00Z',
      marketplaceId: 'ATVPDKIKX0DER',
      transactionStatus: 'RELEASED',
      hasNextToken: true
    });
  });
});
