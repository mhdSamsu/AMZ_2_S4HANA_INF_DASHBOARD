'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateListFinancialEventGroupsParams } from '../srv/lib/enrich/validate-params.js';
import { FinancesApi } from '../srv/lib/amazon/finances-api.js';
import {
  handleListFinancialEventGroups,
  requestFinancialEventGroupsParamsForLog
} from '../srv/amazon-transactions-service.js';

describe('validateListFinancialEventGroupsParams', () => {
  it('accepts empty parameters', () => {
    const res = validateListFinancialEventGroupsParams({});
    assert.deepEqual(res, {
      MaxResultsPerPage: undefined,
      FinancialEventGroupStartedAfter: undefined,
      FinancialEventGroupStartedBefore: undefined,
      NextToken: undefined
    });
  });

  it('validates MaxResultsPerPage range (1..100)', () => {
    assert.equal(validateListFinancialEventGroupsParams({ MaxResultsPerPage: 10 }).MaxResultsPerPage, 10);
    assert.equal(validateListFinancialEventGroupsParams({ maxResultsPerPage: '50' }).MaxResultsPerPage, 50);

    assert.throws(
      () => validateListFinancialEventGroupsParams({ MaxResultsPerPage: 0 }),
      /MaxResultsPerPage must be an integer between 1 and 100/
    );
    assert.throws(
      () => validateListFinancialEventGroupsParams({ MaxResultsPerPage: 101 }),
      /MaxResultsPerPage must be an integer between 1 and 100/
    );
    assert.throws(
      () => validateListFinancialEventGroupsParams({ MaxResultsPerPage: 12.5 }),
      /MaxResultsPerPage must be an integer between 1 and 100/
    );
  });

  it('validates date range within 180 days and startedBefore > startedAfter', () => {
    const startedAfter = '2026-08-01T00:00:00Z';
    const startedBefore = '2026-08-15T00:00:00Z';
    const res = validateListFinancialEventGroupsParams({
      FinancialEventGroupStartedAfter: startedAfter,
      FinancialEventGroupStartedBefore: startedBefore
    });
    assert.equal(res.FinancialEventGroupStartedAfter, new Date(startedAfter).toISOString());
    assert.equal(res.FinancialEventGroupStartedBefore, new Date(startedBefore).toISOString());

    // startedBefore <= startedAfter
    assert.throws(
      () =>
        validateListFinancialEventGroupsParams({
          FinancialEventGroupStartedAfter: '2026-08-15T00:00:00Z',
          FinancialEventGroupStartedBefore: '2026-08-01T00:00:00Z'
        }),
      /FinancialEventGroupStartedBefore must be later than FinancialEventGroupStartedAfter/
    );

    // Range > 180 days
    assert.throws(
      () =>
        validateListFinancialEventGroupsParams({
          FinancialEventGroupStartedAfter: '2026-01-01T00:00:00Z',
          FinancialEventGroupStartedBefore: '2026-08-01T00:00:00Z'
        }),
      /at most 180 days apart/
    );
  });

  it('supports camelCase and PascalCase NextToken', () => {
    assert.equal(
      validateListFinancialEventGroupsParams({ NextToken: 'token-abc' }).NextToken,
      'token-abc'
    );
    assert.equal(
      validateListFinancialEventGroupsParams({ nextToken: 'token-xyz' }).NextToken,
      'token-xyz'
    );
  });
});

describe('FinancesApi.listFinancialEventGroups', () => {
  it('calls SP-API path with query parameters and returns standard response', async () => {
    let capturedPath = null;
    let capturedQuery = null;

    const mockClient = {
      async get(path, { query }) {
        capturedPath = path;
        capturedQuery = query;
        return {
          payload: {
            NextToken: 'next-12345',
            FinancialEventGroupList: [
              {
                FinancialEventGroupId: 'FEG-001',
                ProcessingStatus: 'Closed',
                FundTransferStatus: 'Successful',
                OriginalTotal: {
                  CurrencyCode: 'USD',
                  CurrencyAmount: 1250.5
                },
                ConvertedTotal: {
                  CurrencyCode: 'USD',
                  CurrencyAmount: 1250.5
                },
                FundTransferDate: '2026-08-15T12:00:00Z',
                TraceId: 'TR-999',
                AccountTail: '1234',
                BeginningBalance: {
                  CurrencyCode: 'USD',
                  CurrencyAmount: 0.0
                },
                FinancialEventGroupStart: '2026-08-01T00:00:00Z',
                FinancialEventGroupEnd: '2026-08-15T00:00:00Z'
              }
            ]
          }
        };
      }
    };

    const financesApi = new FinancesApi(mockClient, {
      financialEventGroupsPath: '/finances/v0/financialEventGroups'
    });

    const res = await financesApi.listFinancialEventGroups({
      MaxResultsPerPage: 20,
      FinancialEventGroupStartedAfter: '2026-08-01T00:00:00Z',
      FinancialEventGroupStartedBefore: '2026-08-15T00:00:00Z',
      NextToken: 'prev-token'
    });

    assert.equal(capturedPath, '/finances/v0/financialEventGroups');
    assert.deepEqual(capturedQuery, {
      MaxResultsPerPage: 20,
      FinancialEventGroupStartedBefore: '2026-08-15T00:00:00Z',
      FinancialEventGroupStartedAfter: '2026-08-01T00:00:00Z',
      NextToken: 'prev-token'
    });

    assert.equal(res.payload.NextToken, 'next-12345');
    assert.equal(res.payload.FinancialEventGroupList.length, 1);
    assert.equal(res.payload.FinancialEventGroupList[0].FinancialEventGroupId, 'FEG-001');
    assert.equal(res.payload.FinancialEventGroupList[0].OriginalTotal.CurrencyAmount, 1250.5);
  });
});

describe('handleListFinancialEventGroups', () => {
  it('handles request and logs cleanly', async () => {
    const mockServices = {
      timezone: 'America/Los_Angeles',
      financesApi: {
        async listFinancialEventGroups() {
          return {
            payload: {
              NextToken: null,
              FinancialEventGroupList: [
                {
                  FinancialEventGroupId: 'GRP-100',
                  ProcessingStatus: 'Open'
                }
              ]
            }
          };
        }
      }
    };

    const req = {
      data: {
        MaxResultsPerPage: 10,
        FinancialEventGroupStartedAfter: '2026-08-01T00:00:00Z'
      }
    };

    const result = await handleListFinancialEventGroups(req, mockServices);
    assert.equal(result.payload.FinancialEventGroupList.length, 1);
    assert.equal(result.payload.FinancialEventGroupList[0].FinancialEventGroupId, 'GRP-100');
  });

  it('formats request log params without sensitive tokens', () => {
    const params = {
      MaxResultsPerPage: 15,
      FinancialEventGroupStartedAfter: '2026-08-01T00:00:00Z',
      NextToken: 'secret-long-token-value'
    };
    const logged = requestFinancialEventGroupsParamsForLog(params);
    assert.equal(logged.MaxResultsPerPage, 15);
    assert.equal(logged.FinancialEventGroupStartedAfter, '2026-08-01T00:00:00Z');
    assert.equal(logged.hasNextToken, true);
    assert.equal(logged.NextToken, undefined);
  });
});
