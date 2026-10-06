'use strict';

import cds from '@sap/cds';
import { normalizeApiPath } from './api-path.js';

const LOG = cds.log('amazon-finances');

/**
 * Finances API v2024-06-19 — listTransactions with nextToken paging.
 *
 * listAllTransactions walks pages until nextToken is exhausted or maxPages
 * is hit. Optional keepTransaction predicate filters each page in-memory.
 * The enricher keeps all Finances types; address lookup is skipped later for
 * rows without ORDER_ID.
 */
const DEFAULT_MAX_PAGES = 500;
const DEFAULT_FINANCES_TRANSACTIONS_PATH = '/finances/2024-06-19/transactions';
const DEFAULT_FINANCIAL_EVENT_GROUPS_PATH = '/finances/v0/financialEventGroups';

export class FinancesApi {
  #client;
  #maxPages;
  #transactionsPath;
  #financialEventGroupsPath;

  /**
   * @param {import('./sp-api-client.js').SpApiClient} client
   * @param {{
   *   maxPages?: number,
   *   financesTransactionsPath?: string,
   *   financialEventGroupsPath?: string
   * }} [options]
   */
  constructor(
    client,
    {
      maxPages = DEFAULT_MAX_PAGES,
      financesTransactionsPath = DEFAULT_FINANCES_TRANSACTIONS_PATH,
      financialEventGroupsPath = DEFAULT_FINANCIAL_EVENT_GROUPS_PATH
    } = {}
  ) {
    this.#client = client;
    this.#maxPages = Math.max(1, maxPages);
    this.#transactionsPath = normalizeApiPath(
      financesTransactionsPath,
      DEFAULT_FINANCES_TRANSACTIONS_PATH
    );
    this.#financialEventGroupsPath = normalizeApiPath(
      financialEventGroupsPath,
      DEFAULT_FINANCIAL_EVENT_GROUPS_PATH
    );
  }

  /**
   * Finances API v0 — listFinancialEventGroups.
   * Standard SP-API request query parameters and response structure.
   * @param {object} params
   * @returns {Promise<{
   *   payload: { NextToken: string|null, FinancialEventGroupList: object[] },
   *   errors?: object[]
   * }>}
   */
  async listFinancialEventGroups(params = {}) {
    const query = {};
    const maxResults = params.MaxResultsPerPage ?? params.maxResultsPerPage;
    if (maxResults !== undefined && maxResults !== null && maxResults !== '') {
      query.MaxResultsPerPage = Number(maxResults);
    }
    const startedBefore =
      params.FinancialEventGroupStartedBefore ?? params.financialEventGroupStartedBefore;
    if (startedBefore) {
      query.FinancialEventGroupStartedBefore = startedBefore;
    }
    const startedAfter =
      params.FinancialEventGroupStartedAfter ?? params.financialEventGroupStartedAfter;
    if (startedAfter) {
      query.FinancialEventGroupStartedAfter = startedAfter;
    }
    const nextToken = params.NextToken ?? params.nextToken;
    if (nextToken) {
      query.NextToken = nextToken;
    }

    const response = await this.#client.get(this.#financialEventGroupsPath, { query });

    const payload = response?.payload ?? response ?? {};
    return {
      payload: {
        NextToken: payload.NextToken || null,
        FinancialEventGroupList: Array.isArray(payload.FinancialEventGroupList)
          ? payload.FinancialEventGroupList
          : []
      },
      ...(response?.errors ? { errors: response.errors } : {})
    };
  }

  /**
   * Single-page listTransactions call.
   * @param {object} params — SP-API listTransactions query parameters
   * @returns {Promise<{ transactions: object[], nextToken: string|null }>}
   */
  async listTransactions(params = {}) {
    const response = await this.#client.get(this.#transactionsPath, {
      query: {
        postedAfter: params.postedAfter,
        postedBefore: params.postedBefore,
        marketplaceId: params.marketplaceId,
        transactionStatus: params.transactionStatus,
        relatedIdentifierName: params.relatedIdentifierName,
        relatedIdentifierValue: params.relatedIdentifierValue,
        nextToken: params.nextToken
      }
    });

    const payload = response?.payload ?? response ?? {};
    const txList = Array.isArray(payload.transactions) ? payload.transactions : [];
    const token = payload.nextToken || null;
    return {
      payload: {
        transactions: txList,
        nextToken: token
      },
      transactions: txList,
      nextToken: token,
      ...(response?.errors ? { errors: response.errors } : {})
    };
  }

  /**
   * Page through nextToken until exhausted (or maxPages is reached).
   * Optional keepTransaction drops non-matching rows while paging so
   * callers can still filter in-memory (S/4 missing-tx match uses SHIPMENT/REFUND).
   *
   * @param {object} params
   * @param {{ keepTransaction?: (tx: object) => boolean }} [options]
   * @returns {Promise<{
   *   transactions: object[],
   *   nextToken: null,
   *   financesTransactionsSeen: number
   * }>}
   */
  async listAllTransactions(params = {}, options = {}) {
    const keepTransaction =
      typeof options.keepTransaction === 'function' ? options.keepTransaction : null;
    const transactions = [];
    let financesTransactionsSeen = 0;
    let nextToken = params.nextToken || undefined;
    const seenTokens = new Set();

    for (let page = 1; page <= this.#maxPages; page += 1) {
      if (nextToken) {
        if (seenTokens.has(nextToken)) {
          throw Object.assign(
            new Error('Detected repeated nextToken while paging listTransactions'),
            { statusCode: 502, code: 'PAGINATION_LOOP' }
          );
        }
        seenTokens.add(nextToken);
      }

      const result = await this.listTransactions({
        ...params,
        nextToken
      });

      LOG.info(`[Finances API] Page ${page}: retrieved ${result.transactions.length} transactions (cumulative seen: ${financesTransactionsSeen + result.transactions.length}, hasNextToken: ${Boolean(result.nextToken)})`);

      financesTransactionsSeen += result.transactions.length;
      for (const tx of result.transactions) {
        if (!keepTransaction || keepTransaction(tx)) {
          transactions.push(tx);
        }
      }

      nextToken = result.nextToken || null;
      if (!nextToken) {
        return { transactions, nextToken: null, financesTransactionsSeen };
      }
    }

    throw Object.assign(
      new Error(`Exceeded max pages (${this.#maxPages}) while paging listTransactions`),
      { statusCode: 502, code: 'PAGINATION_LIMIT' }
    );
  }
}
