'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isDeferredOrDeferredReleased,
  matchesDeferredStatusFilter,
  mapAmazonTransactionToDeferredRecord,
  filterDeferredTransactions,
  validateSyncDeferredParams,
  clampPostedRangeToAmazon,
  syncDeferredTransactionsToS4
} from '../srv/lib/enrich/sync-deferred-transactions.js';
import AmazonTransactionsService from '../srv/amazon-transactions-service.js';
import S4HanaService from '../srv/s4hana-service.js';

describe('sync-deferred-transactions logic', () => {
  describe('clampPostedRangeToAmazon', () => {
    it('leaves timestamps in the past unchanged', () => {
      const pastAfter = '2026-10-01T00:00:00.000Z';
      const pastBefore = '2026-10-02T00:00:00.000Z';
      const result = clampPostedRangeToAmazon(pastAfter, pastBefore);
      assert.equal(result.postedAfter, pastAfter);
      assert.equal(result.postedBefore, pastBefore);
    });

    it('clamps postedBefore if it is in the future or within 2 minutes of now', () => {
      const pastAfter = '2026-10-01T00:00:00.000Z';
      const futureBefore = new Date(Date.now() + 60000).toISOString();
      const result = clampPostedRangeToAmazon(pastAfter, futureBefore);
      assert.equal(result.postedAfter, pastAfter);
      assert.ok(new Date(result.postedBefore).getTime() <= Date.now() - 110000);
    });
  });

  describe('isDeferredOrDeferredReleased', () => {
    it('returns true for DEFERRED status', () => {
      assert.equal(isDeferredOrDeferredReleased({ transactionStatus: 'DEFERRED' }), true);
      assert.equal(isDeferredOrDeferredReleased({ transactionStatus: 'Deferred' }), true);
      assert.equal(isDeferredOrDeferredReleased({ transactionStatus: 'deferred' }), true);
    });

    it('returns true for DEFERRED_RELEASED status', () => {
      assert.equal(isDeferredOrDeferredReleased({ transactionStatus: 'DEFERRED_RELEASED' }), true);
      assert.equal(isDeferredOrDeferredReleased({ transactionStatus: 'Deferred Release' }), true);
      assert.equal(isDeferredOrDeferredReleased({ transactionStatus: 'DEFERRED-RELEASE' }), true);
    });

    it('returns true when DeferredContext or deferralReason exists in contexts', () => {
      const tx = {
        transactionStatus: 'RELEASED',
        contexts: [
          { contextType: 'DeferredContext', deferralReason: 'DD7', maturityDate: '2026-11-08T12:00:00Z' }
        ]
      };
      assert.equal(isDeferredOrDeferredReleased(tx), true);
    });

    it('returns false for RELEASED transaction without deferred contexts', () => {
      const tx = {
        transactionStatus: 'RELEASED',
        contexts: [{ contextType: 'AddressContext' }]
      };
      assert.equal(isDeferredOrDeferredReleased(tx), false);
    });
  });

  describe('matchesDeferredStatusFilter', () => {
    const deferredTx = { transactionStatus: 'DEFERRED' };
    const deferredReleasedTx = { transactionStatus: 'DEFERRED_RELEASED' };
    const releasedTx = { transactionStatus: 'RELEASED' };

    it('matches both when filter is null, empty, or ALL', () => {
      assert.equal(matchesDeferredStatusFilter(deferredTx, null), true);
      assert.equal(matchesDeferredStatusFilter(deferredReleasedTx, ''), true);
      assert.equal(matchesDeferredStatusFilter(deferredTx, 'ALL'), true);
      assert.equal(matchesDeferredStatusFilter(deferredReleasedTx, 'All'), true);
      assert.equal(matchesDeferredStatusFilter(releasedTx, 'ALL'), false);
    });

    it('filters specifically for DEFERRED when requested', () => {
      assert.equal(matchesDeferredStatusFilter(deferredTx, 'DEFERRED'), true);
      assert.equal(matchesDeferredStatusFilter(deferredReleasedTx, 'DEFERRED'), false);
    });

    it('filters specifically for DEFERRED_RELEASED when requested', () => {
      assert.equal(matchesDeferredStatusFilter(deferredTx, 'DEFERRED_RELEASED'), false);
      assert.equal(matchesDeferredStatusFilter(deferredReleasedTx, 'DEFERRED_RELEASED'), true);
      assert.equal(matchesDeferredStatusFilter(deferredReleasedTx, 'Deferred Release'), true);
    });
  });

  describe('mapAmazonTransactionToDeferredRecord', () => {
    it('correctly maps all Amazon transaction fields to SAP RFC Mode P schema', () => {
      const amazonTx = {
        transactionId: 'TX123456789',
        transactionType: 'Shipment',
        transactionStatus: 'Deferred',
        postedDate: '2026-10-13T22:08:07Z',
        sellingPartnerMetadata: {
          marketplaceId: 'ATVPDKIKX0DER',
          accountType: 'Standard Orders'
        },
        marketplaceDetails: {
          marketplaceId: 'ATVPDKIKX0DER',
          marketplaceName: 'Amazon.com'
        },
        relatedIdentifiers: [
          { relatedIdentifierName: 'FINANCIAL_EVENT_GROUP_ID', relatedIdentifierValue: 'FEG-999' },
          { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: 'SHIP-555' },
          { relatedIdentifierName: 'SETTLEMENT_ID', relatedIdentifierValue: 'SETTL-111' },
          { relatedIdentifierName: 'OBFUSCATED_SHIPMENT_ID', relatedIdentifierValue: 'OBF-222' },
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2234806-7489055' }
        ],
        totalAmount: {
          currencyAmount: 42.50,
          currencyCode: 'USD'
        }
      };

      const record = mapAmazonTransactionToDeferredRecord(amazonTx, { mandt: '200' });

      assert.equal(record.mandt, '200');
      assert.equal(record.transactionId, 'TX123456789');
      assert.equal(record.transactionType, 'Shipment');
      assert.equal(record.marketplaceId, 'ATVPDKIKX0DER');
      assert.equal(record.transactionStatus, 'Deferred');
      assert.equal(record.finEventGrpId, 'FEG-999');
      assert.equal(record.shipmentId, 'SHIP-555');
      assert.equal(record.settlementId, 'SETTL-111');
      assert.equal(record.obfuscatedShipmentId, 'OBF-222');
      assert.equal(record.orderId, '111-2234806-7489055');
      assert.equal(record.postedDate, '2026-10-13T22:08:07Z');
      assert.equal(record.totalAmount, '42.5');
      assert.equal(record.MANDT, undefined);
      assert.equal(record.TRANSACTIONID, undefined);
    });

    it('maps REFUND_ID to shipmentId when transactionType is Refund', () => {
      const amazonRefundTx = {
        transactionId: 'YU-xS227cSKmdRkZBuUWPoapDgpcKC05gOchXyxnmYU',
        transactionType: 'Refund',
        marketplaceDetails: {
          marketplaceId: 'ATVPDKIKX0DER',
          marketplaceName: 'Amazon.com'
        },
        transactionStatus: 'DEFERRED_RELEASED',
        relatedIdentifiers: [
          { relatedIdentifierName: 'FINANCIAL_EVENT_GROUP_ID', relatedIdentifierValue: '55hi5BGGcVQiyiUsYsO2h7r3g3WZ51iGAlqfmMMcr6M' },
          { relatedIdentifierName: 'REFUND_ID', relatedIdentifierValue: 'amzn1.refund.YU-xS227cSKmd' },
          { relatedIdentifierName: 'SETTLEMENT_ID', relatedIdentifierValue: '27609389761' },
          { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '113-3285904-8777860' }
        ],
        postedDate: '2026-09-30T00:19:11Z',
        totalAmount: {
          currencyAmount: -17.73,
          currencyCode: 'USD'
        }
      };

      const record = mapAmazonTransactionToDeferredRecord(amazonRefundTx, { mandt: '100' });

      assert.equal(record.mandt, '100');
      assert.equal(record.transactionId, 'YU-xS227cSKmdRkZBuUWPoapDgpcKC05gOchXyxnmYU');
      assert.equal(record.transactionType, 'Refund');
      assert.equal(record.marketplaceId, 'ATVPDKIKX0DER');
      assert.equal(record.transactionStatus, 'DEFERRED_RELEASED');
      assert.equal(record.finEventGrpId, '55hi5BGGcVQiyiUsYsO2h7r3g3WZ51iGAlqfmMMcr6M');
      assert.equal(record.shipmentId, 'amzn1.refund.YU-xS227cSKmd');
      assert.equal(record.settlementId, '27609389761');
      assert.equal(record.obfuscatedShipmentId, '');
      assert.equal(record.orderId, '113-3285904-8777860');
      assert.equal(record.postedDate, '2026-09-30T00:19:11Z');
      assert.equal(record.totalAmount, '-17.73');
    });

    it('handles numeric and string totalAmount directly', () => {
      const recordNum = mapAmazonTransactionToDeferredRecord({
        transactionId: 'TX1',
        totalAmount: 19.99
      });
      assert.equal(recordNum.totalAmount, '19.99');

      const recordStr = mapAmazonTransactionToDeferredRecord({
        transactionId: 'TX2',
        TOTALAMOUNT: '55.00'
      });
      assert.equal(recordStr.totalAmount, '55.00');
    });
  });

  describe('filterDeferredTransactions', () => {
    it('filters out non-deferred transactions and deduplicates by transactionId', () => {
      const list = [
        { transactionId: 'TX1', transactionStatus: 'DEFERRED' },
        { transactionId: 'TX2', transactionStatus: 'RELEASED' },
        { transactionId: 'TX1', transactionStatus: 'DEFERRED' }, // Duplicate
        { transactionId: 'TX3', transactionStatus: 'DEFERRED_RELEASED' },
        { transactionId: '', transactionStatus: 'DEFERRED' } // Missing id
      ];

      const result = filterDeferredTransactions(list);
      assert.equal(result.length, 2);
      assert.equal(result[0].transactionId, 'TX1');
      assert.equal(result[1].transactionId, 'TX3');
    });
  });

  describe('validateSyncDeferredParams', () => {
    it('accepts calendarDate without postedAfter and computes date range', () => {
      const validated = validateSyncDeferredParams(
        { calendarDate: '2026-10-15', marketplaceId: 'ATVPDKIKX0DER' },
        'America/Los_Angeles'
      );
      assert.ok(validated.postedAfter);
      assert.ok(validated.postedBefore);
      assert.equal(validated.calendarDate, '2026-10-15');
      assert.equal(validated.marketplaceId, 'ATVPDKIKX0DER');
      assert.equal(validated.dryRun, false);
    });

    it('recognizes dryRun flag', () => {
      const res1 = validateSyncDeferredParams({
        postedAfter: '2026-10-01T00:00:00Z',
        postedBefore: '2026-10-02T00:00:00Z',
        dryRun: true
      });
      assert.equal(res1.dryRun, true);

      const res2 = validateSyncDeferredParams({
        postedAfter: '2026-10-01T00:00:00Z',
        postedBefore: '2026-10-02T00:00:00Z',
        dryRun: 'true'
      });
      assert.equal(res2.dryRun, true);
    });

    it('throws validationError when no dates and no related filter are given', () => {
      assert.throws(() => validateSyncDeferredParams({}), {
        statusCode: 400
      });
    });
  });

  describe('syncDeferredTransactionsToS4 execution', () => {
    it('executes full pipeline: retrieves Amazon transactions, filters deferred, and calls S/4 RFC Mode P', async () => {
      let rfcCalledWith = null;

      const mockFinancesApi = {
        listAllTransactions: async (params, opts) => {
          return {
            transactions: [
              {
                transactionId: 'TX-DEF-1',
                transactionType: 'Shipment',
                transactionStatus: 'DEFERRED',
                postedDate: '2026-10-13T22:08:07Z',
                totalAmount: { currencyAmount: 13.00, currencyCode: 'USD' },
                relatedIdentifiers: [
                  { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '111-2234806-7489055' },
                  { relatedIdentifierName: 'SHIPMENT_ID', relatedIdentifierValue: '507615669009301' }
                ]
              },
              {
                transactionId: 'TX-REL-1',
                transactionType: 'Shipment',
                transactionStatus: 'RELEASED',
                postedDate: '2026-10-13T22:15:00Z',
                totalAmount: { currencyAmount: 50.00, currencyCode: 'USD' }
              },
              {
                transactionId: 'TX-DEF-2',
                transactionType: 'Refund',
                transactionStatus: 'DEFERRED_RELEASED',
                postedDate: '2026-10-13T22:20:00Z',
                totalAmount: { currencyAmount: -10.00, currencyCode: 'USD' }
              }
            ],
            financesTransactionsSeen: 3
          };
        }
      };

      const mockDeferredApi = {
        upsertDeferredTransactions: async (records) => {
          rfcCalledWith = records;
          return {
            mode: 'P',
            success: true,
            recordCount: records.length,
            returns: [
              { type: 'S', id: 'ZAMZ', number: '001', message: 'Transactions upserted successfully' }
            ]
          };
        }
      };

      const services = {
        timezone: 'America/Los_Angeles',
        financesApi: mockFinancesApi,
        s4DeferredTransactionsApi: mockDeferredApi,
        s4Config: { sapClient: '200' }
      };

      const result = await syncDeferredTransactionsToS4(
        {
          postedAfter: '2026-10-13T00:00:00Z',
          postedBefore: '2026-10-14T00:00:00Z',
          marketplaceId: 'ATVPDKIKX0DER'
        },
        { services }
      );

      assert.equal(result.success, true);
      assert.equal(result.amazonTransactionsRetrieved, 3);
      assert.equal(result.deferredTransactionsFound, 2);
      assert.equal(result.s4UpsertSuccess, true);
      assert.equal(result.s4RecordsUpserted, 2);
      assert.equal(result.dryRun, false);
      assert.equal(result.s4Returns.length, 1);
      assert.equal(result.transactions.length, 2);
      assert.ok(result.message.includes('Successfully retrieved 3 Amazon transactions'));

      assert.ok(rfcCalledWith);
      assert.equal(rfcCalledWith.length, 2);
      assert.equal(rfcCalledWith[0].transactionId, 'TX-DEF-1');
      assert.equal(rfcCalledWith[0].orderId, '111-2234806-7489055');
      assert.equal(rfcCalledWith[0].shipmentId, '507615669009301');
      assert.equal(rfcCalledWith[1].transactionId, 'TX-DEF-2');
    });

    it('honors dryRun flag without calling S/4 RFC', async () => {
      let rfcCalled = false;

      const mockFinancesApi = {
        listAllTransactions: async () => ({
          transactions: [
            {
              transactionId: 'TX-DEF-1',
              transactionType: 'Shipment',
              transactionStatus: 'DEFERRED',
              postedDate: '2026-10-13T22:08:07Z',
              totalAmount: { currencyAmount: 25.00, currencyCode: 'USD' }
            }
          ],
          financesTransactionsSeen: 1
        })
      };

      const mockDeferredApi = {
        upsertDeferredTransactions: async () => {
          rfcCalled = true;
          return { success: true };
        }
      };

      const services = {
        timezone: 'UTC',
        financesApi: mockFinancesApi,
        s4DeferredTransactionsApi: mockDeferredApi,
        s4Config: { sapClient: '200' }
      };

      const result = await syncDeferredTransactionsToS4(
        {
          postedAfter: '2026-10-13T00:00:00Z',
          postedBefore: '2026-10-14T00:00:00Z',
          dryRun: true
        },
        { services }
      );

      assert.equal(result.success, true);
      assert.equal(result.amazonTransactionsRetrieved, 1);
      assert.equal(result.deferredTransactionsFound, 1);
      assert.equal(result.s4UpsertSuccess, null);
      assert.equal(result.s4RecordsUpserted, 0);
      assert.equal(result.dryRun, true);
      assert.equal(rfcCalled, false);
      assert.ok(result.message.includes('Dry run: found 1 deferred/deferred_released transaction(s)'));
    });

    it('returns clean result when no deferred transactions are found', async () => {
      let rfcCalled = false;

      const mockFinancesApi = {
        listAllTransactions: async () => ({
          transactions: [
            {
              transactionId: 'TX-REL-1',
              transactionType: 'Shipment',
              transactionStatus: 'RELEASED'
            }
          ],
          financesTransactionsSeen: 1
        })
      };

      const mockDeferredApi = {
        upsertDeferredTransactions: async () => {
          rfcCalled = true;
          return { success: true };
        }
      };

      const services = {
        timezone: 'UTC',
        financesApi: mockFinancesApi,
        s4DeferredTransactionsApi: mockDeferredApi,
        s4Config: { sapClient: '200' }
      };

      const result = await syncDeferredTransactionsToS4(
        {
          postedAfter: '2026-10-13T00:00:00Z',
          postedBefore: '2026-10-14T00:00:00Z'
        },
        { services }
      );

      assert.equal(result.success, true);
      assert.equal(result.amazonTransactionsRetrieved, 1);
      assert.equal(result.deferredTransactionsFound, 0);
      assert.equal(result.s4RecordsUpserted, 0);
      assert.equal(rfcCalled, false);
      assert.ok(result.message.includes('No deferred or deferred_released transactions found'));
    });
  });

  describe('Service handler registration', () => {
    it('registers syncDeferredTransactionsToS4 on AmazonTransactionsService', () => {
      const events = [];
      const fakeService = {
        on: (event) => events.push(typeof event === 'string' ? event : event?.name)
      };
      // Run init logic on fake service
      const amzProto = AmazonTransactionsService.prototype;
      const fakeSuper = { init: () => {} };
      Object.setPrototypeOf(fakeService, { ...amzProto });
      
      const handlers = [];
      fakeService.on = (evt) => handlers.push(evt);
      
      // Check that the method body registers syncDeferredTransactionsToS4
      const initSource = amzProto.init.toString();
      assert.ok(
        initSource.includes("'syncDeferredTransactionsToS4'") || initSource.includes('"syncDeferredTransactionsToS4"'),
        'AmazonTransactionsService must register syncDeferredTransactionsToS4 handler'
      );
    });

    it('registers syncDeferredTransactionsToS4 on S4HanaService', () => {
      const s4Proto = S4HanaService.prototype;
      const initSource = s4Proto.init.toString();
      assert.ok(
        initSource.includes("'syncDeferredTransactionsToS4'") || initSource.includes('"syncDeferredTransactionsToS4"'),
        'S4HanaService must register syncDeferredTransactionsToS4 handler'
      );
    });
  });
});

