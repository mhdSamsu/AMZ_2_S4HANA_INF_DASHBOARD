'use strict';

/**
 * Validate listTransactions / listDelta query parameters before calling Amazon.
 * Mirrors SP-API rules so callers get early CAP errors (400) instead of SP-API noise.
 * Also normalizes addressSource (default orders) and responseDetail (default slim).
 * Date-times without an offset use the request timezone when provided; else UTC.
 */

import { parseDateTime } from './timezone.js';
import {
  ADDRESS_SOURCES,
  isValidAddressSource,
  normalizeAddressSource
} from '../address/address-resolver.js';
import {
  RESPONSE_DETAILS,
  isValidResponseDetail,
  normalizeResponseDetail
} from './enrich-transactions.js';
import { validationError } from '../shared/app-error.js';

const TRANSACTION_STATUSES = new Set(['DEFERRED', 'RELEASED', 'DEFERRED_RELEASED']);
const RELATED_IDENTIFIER_NAMES = new Set(['ORDER_ID', 'FINANCIAL_EVENT_GROUP_ID']);
const MAX_RANGE_DAYS = 180;
const MAX_TRANSACTION_TYPES = 50;
const TOKEN_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** Amazon accountType can be a display name, e.g. "Standard Orders". */
const ACCOUNT_TYPE_PATTERN = /^[A-Za-z][A-Za-z0-9 _-]{0,80}$/;

/**
 * Normalize transactionStatus filter.
 * Accepts 'DEFERRED', 'RELEASED', 'DEFERRED_RELEASED',
 * and common variations like 'DEFERRED_RELEASE', 'Deferred Release'.
 * @param {unknown} value
 * @returns {string|undefined}
 */
export function normalizeTransactionStatus(value) {
  if (value === undefined || value === null) {
    return undefined;
  }
  const raw = String(value).trim();
  if (!raw) {
    return undefined;
  }
  const upper = raw.toUpperCase().replace(/[-\s]+/g, '_');
  if (upper === 'DEFERRED') {
    return 'DEFERRED';
  }
  if (upper === 'RELEASED') {
    return 'RELEASED';
  }
  if (upper === 'DEFERRED_RELEASED' || upper === 'DEFERRED_RELEASE') {
    return 'DEFERRED_RELEASED';
  }
  return raw;
}

/**
 * @param {object} params
 * @param {{ timeZone?: string|null }} [options]
 */
export function validateListTransactionsParams(params = {}, options = {}) {
  const timeZone = options.timeZone || null;
  const {
    postedAfter,
    postedBefore,
    marketplaceId,
    transactionStatus,
    relatedIdentifierName,
    relatedIdentifierValue,
    transactionType,
    transactionTypes,
    accountType,
    addressSource,
    responseDetail
  } = params;

  const hasRelatedFilter = Boolean(relatedIdentifierName || relatedIdentifierValue);

  if (hasRelatedFilter) {
    if (!relatedIdentifierName || !relatedIdentifierValue) {
      throw validationError(
        'relatedIdentifierName and relatedIdentifierValue must be provided together.'
      );
    }
    if (!RELATED_IDENTIFIER_NAMES.has(relatedIdentifierName)) {
      throw validationError(
        `relatedIdentifierName must be one of: ${[...RELATED_IDENTIFIER_NAMES].join(', ')}`
      );
    }
  }

  if (!postedAfter && !hasRelatedFilter) {
    throw validationError(
      'postedAfter is required when relatedIdentifierName/Value are not provided.'
    );
  }

  const after = postedAfter ? parseIsoDate(postedAfter, 'postedAfter', timeZone) : null;
  let before = postedBefore ? parseIsoDate(postedBefore, 'postedBefore', timeZone) : null;

  // Amazon requires timestamps more than two minutes in the past.
  // Clamp postedBefore if later than two minutes ago to avoid race conditions.
  const twoMinutesAgo = Date.now() - 2 * 60 * 1000;
  if (after && after.getTime() > twoMinutesAgo) {
    throw validationError('postedAfter must be more than two minutes before the request time.');
  }
  if (before && before.getTime() > twoMinutesAgo) {
    before = new Date(twoMinutesAgo);
  }

  if (after && before && before <= after) {
    throw validationError('postedBefore must be later than postedAfter.');
  }

  if (after && before) {
    const dayMs = 24 * 60 * 60 * 1000;
    if ((before - after) / dayMs > MAX_RANGE_DAYS) {
      throw validationError(
        `postedAfter and postedBefore must be at most ${MAX_RANGE_DAYS} days apart.`
      );
    }
  }

  const normalizedStatus = normalizeTransactionStatus(transactionStatus);
  if (normalizedStatus && !TRANSACTION_STATUSES.has(normalizedStatus)) {
    throw validationError(
      `transactionStatus must be one of: ${[...TRANSACTION_STATUSES].join(', ')}`
    );
  }

  if (marketplaceId && !/^[A-Z0-9]{10,20}$/i.test(marketplaceId)) {
    throw validationError('marketplaceId format looks invalid.');
  }

  if (!isValidAddressSource(addressSource)) {
    throw validationError(
      `addressSource must be one of: ${Object.values(ADDRESS_SOURCES).join(', ')}`
    );
  }

  if (!isValidResponseDetail(responseDetail)) {
    throw validationError(
      `responseDetail must be one of: ${Object.values(RESPONSE_DETAILS).join(', ')}`
    );
  }

  const transactionTypeFilter = transactionTypes ?? transactionType;
  const transactionTypesNormalized = normalizeTransactionTypeFilter(transactionTypeFilter);
  const accountTypeFilter = normalizeAccountTypeFilter(accountType);

  return {
    // Amazon listTransactions expects UTC instants
    postedAfter: after ? after.toISOString() : undefined,
    postedBefore: before ? before.toISOString() : undefined,
    marketplaceId: marketplaceId || undefined,
    transactionStatus: normalizedStatus || undefined,
    relatedIdentifierName: relatedIdentifierName || undefined,
    relatedIdentifierValue: relatedIdentifierValue || undefined,
    transactionTypes: transactionTypesNormalized,
    accountType: accountTypeFilter,
    addressSource: normalizeAddressSource(addressSource),
    responseDetail: normalizeResponseDetail(responseDetail)
  };
}

/**
 * transactionType filter. Default All (null) when omitted, empty, or All/*.
 * Accepts OData collection, a single string, or comma-separated values.
 * @param {unknown} value
 * @returns {string[]|null} uppercase types, or null for All
 */
export function normalizeTransactionTypeFilter(value) {
  const tokens = collectFilterTokens(value);
  if (tokens.length === 0) {
    return null;
  }
  if (tokens.length > MAX_TRANSACTION_TYPES) {
    throw validationError(
      `transactionType accepts at most ${MAX_TRANSACTION_TYPES} values.`
    );
  }
  if (tokens.some((token) => token === 'ALL' || token === '*')) {
    if (tokens.length > 1) {
      throw validationError("transactionType 'All' cannot be combined with other types.");
    }
    return null;
  }
  for (const token of tokens) {
    if (!TOKEN_PATTERN.test(token)) {
      throw validationError(`transactionType '${token}' looks invalid.`);
    }
  }
  return [...new Set(tokens)];
}

/**
 * accountType filter. Default All (null) when omitted, empty, or All/*.
 * @param {unknown} value
 * @returns {string|null}
 */
export function normalizeAccountTypeFilter(value) {
  const tokens = collectFilterTokens(value);
  if (tokens.length === 0) {
    return null;
  }
  if (tokens.length > 1) {
    throw validationError('accountType accepts a single value (or All).');
  }
  const token = tokens[0];
  if (token === 'ALL' || token === '*') {
    return null;
  }
  if (!ACCOUNT_TYPE_PATTERN.test(token)) {
    throw validationError('accountType format looks invalid.');
  }
  return token;
}

/**
 * @param {unknown} value
 * @returns {string[]} uppercase non-empty tokens
 */
function collectFilterTokens(value) {
  if (value === undefined || value === null) {
    return [];
  }
  const chunks = Array.isArray(value) ? value : [value];
  const tokens = [];
  for (const chunk of chunks) {
    if (chunk === undefined || chunk === null) {
      continue;
    }
    const text = String(chunk).trim();
    if (!text) {
      continue;
    }
    for (const part of text.split(',')) {
      const token = part.trim().toUpperCase();
      if (token) {
        tokens.push(token);
      }
    }
  }
  return tokens;
}

function parseIsoDate(value, field, timeZone) {
  const date = parseDateTime(value, timeZone);
  if (Number.isNaN(date.getTime())) {
    throw validationError(
      `${field} must be a valid ISO 8601 date-time` +
        (timeZone
          ? ` (offset optional; without offset uses ${timeZone}).`
          : ' (offset optional; without offset treated as UTC).')
    );
  }
  return date;
}

/**
 * Validate SP-API listFinancialEventGroups query parameters.
 * Reference: https://developer-docs.amazon/sp-api/reference/listfinancialeventgroups
 *
 * Parameters:
 * - MaxResultsPerPage: integer (1..100)
 * - FinancialEventGroupStartedBefore: ISO 8601 date-time (> startedAfter, > 2 min ago, <= 180 days apart)
 * - FinancialEventGroupStartedAfter: ISO 8601 date-time (> 2 min ago)
 * - NextToken: string
 *
 * @param {object} params
 * @param {{ timeZone?: string|null }} [options]
 * @returns {{
 *   MaxResultsPerPage?: number,
 *   FinancialEventGroupStartedBefore?: string,
 *   FinancialEventGroupStartedAfter?: string,
 *   NextToken?: string
 * }}
 */
export function validateListFinancialEventGroupsParams(params = {}, options = {}) {
  const timeZone = options.timeZone || null;
  const maxResultsRaw = params.MaxResultsPerPage ?? params.maxResultsPerPage;
  const startedBeforeRaw =
    params.FinancialEventGroupStartedBefore ?? params.financialEventGroupStartedBefore;
  const startedAfterRaw =
    params.FinancialEventGroupStartedAfter ?? params.financialEventGroupStartedAfter;
  const nextTokenRaw = params.NextToken ?? params.nextToken;

  let maxResults;
  if (maxResultsRaw !== undefined && maxResultsRaw !== null && maxResultsRaw !== '') {
    maxResults = Number(maxResultsRaw);
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 100) {
      throw validationError('MaxResultsPerPage must be an integer between 1 and 100.');
    }
  }

  const after = startedAfterRaw
    ? parseIsoDate(startedAfterRaw, 'FinancialEventGroupStartedAfter', timeZone)
    : null;
  let before = startedBeforeRaw
    ? parseIsoDate(startedBeforeRaw, 'FinancialEventGroupStartedBefore', timeZone)
    : null;

  const twoMinutesAgo = Date.now() - 2 * 60 * 1000;
  if (after && after.getTime() > twoMinutesAgo) {
    throw validationError(
      'FinancialEventGroupStartedAfter must be more than two minutes before the request time.'
    );
  }
  if (before && before.getTime() > twoMinutesAgo) {
    before = new Date(twoMinutesAgo);
  }

  if (after && before && before <= after) {
    throw validationError(
      'FinancialEventGroupStartedBefore must be later than FinancialEventGroupStartedAfter.'
    );
  }

  if (after && before) {
    const dayMs = 24 * 60 * 60 * 1000;
    if ((before - after) / dayMs > MAX_RANGE_DAYS) {
      throw validationError(
        `FinancialEventGroupStartedAfter and FinancialEventGroupStartedBefore must be at most ${MAX_RANGE_DAYS} days apart.`
      );
    }
  }

  return {
    MaxResultsPerPage: maxResults,
    FinancialEventGroupStartedAfter: after ? after.toISOString() : undefined,
    FinancialEventGroupStartedBefore: before ? before.toISOString() : undefined,
    NextToken: nextTokenRaw ? String(nextTokenRaw).trim() : undefined
  };
}

/**
 * Validate standard Amazon SP-API Finances v2024-06-19 listTransactions query parameters.
 * Reference: https://developer-docs.amazon.com/sp-api/docs/finances-api-v2024-06-19-reference
 *
 * Parameters:
 * - postedAfter: ISO 8601 date-time (> 2 min ago; required if relatedIdentifier and nextToken are not provided)
 * - postedBefore: ISO 8601 date-time (> postedAfter, > 2 min ago, <= 180 days apart)
 * - marketplaceId: string
 * - transactionStatus: DEFERRED | RELEASED | DEFERRED_RELEASED
 * - relatedIdentifierName: FINANCIAL_EVENT_GROUP_ID | ORDER_ID
 * - relatedIdentifierValue: string
 * - nextToken: string
 *
 * @param {object} params
 * @param {{ timeZone?: string|null }} [options]
 * @returns {{
 *   postedAfter?: string,
 *   postedBefore?: string,
 *   marketplaceId?: string,
 *   transactionStatus?: string,
 *   relatedIdentifierName?: string,
 *   relatedIdentifierValue?: string,
 *   nextToken?: string
 * }}
 */
export function validateStandardListTransactionsParams(params = {}, options = {}) {
  const timeZone = options.timeZone || null;
  const postedAfter = params.postedAfter ?? params.PostedAfter;
  const postedBefore = params.postedBefore ?? params.PostedBefore;
  const marketplaceId = params.marketplaceId ?? params.MarketplaceId;
  const transactionStatus = params.transactionStatus ?? params.TransactionStatus;
  const relatedIdentifierName = params.relatedIdentifierName ?? params.RelatedIdentifierName;
  const relatedIdentifierValue = params.relatedIdentifierValue ?? params.RelatedIdentifierValue;
  const nextToken = params.nextToken ?? params.NextToken;

  const hasRelatedFilter = Boolean(relatedIdentifierName || relatedIdentifierValue);

  if (hasRelatedFilter) {
    if (!relatedIdentifierName || !relatedIdentifierValue) {
      throw validationError(
        'relatedIdentifierName and relatedIdentifierValue must be provided together.'
      );
    }
    if (!RELATED_IDENTIFIER_NAMES.has(relatedIdentifierName)) {
      throw validationError(
        `relatedIdentifierName must be one of: ${[...RELATED_IDENTIFIER_NAMES].join(', ')}`
      );
    }
  }

  if (!postedAfter && !hasRelatedFilter && !nextToken) {
    throw validationError(
      'postedAfter is required when relatedIdentifierName/Value and nextToken are not provided.'
    );
  }

  const after = postedAfter ? parseIsoDate(postedAfter, 'postedAfter', timeZone) : null;
  let before = postedBefore ? parseIsoDate(postedBefore, 'postedBefore', timeZone) : null;

  const twoMinutesAgo = Date.now() - 2 * 60 * 1000;
  if (after && after.getTime() > twoMinutesAgo) {
    throw validationError('postedAfter must be more than two minutes before the request time.');
  }
  if (before && before.getTime() > twoMinutesAgo) {
    before = new Date(twoMinutesAgo);
  }

  if (after && before && before <= after) {
    throw validationError('postedBefore must be later than postedAfter.');
  }

  if (after && before) {
    const dayMs = 24 * 60 * 60 * 1000;
    if ((before - after) / dayMs > MAX_RANGE_DAYS) {
      throw validationError(
        `postedAfter and postedBefore must be at most ${MAX_RANGE_DAYS} days apart.`
      );
    }
  }

  const VALID_STATUSES = new Set(['DEFERRED', 'RELEASED', 'DEFERRED_RELEASED']);
  const normalizedStatus = normalizeTransactionStatus(transactionStatus);
  if (normalizedStatus && !VALID_STATUSES.has(normalizedStatus)) {
    throw validationError(
      `transactionStatus must be one of: ${[...VALID_STATUSES].join(', ')}`
    );
  }

  if (marketplaceId && !/^[A-Z0-9]{10,20}$/i.test(marketplaceId)) {
    throw validationError('marketplaceId format looks invalid.');
  }

  return {
    postedAfter: after ? after.toISOString() : undefined,
    postedBefore: before ? before.toISOString() : undefined,
    marketplaceId: marketplaceId || undefined,
    transactionStatus: normalizedStatus || undefined,
    relatedIdentifierName: relatedIdentifierName || undefined,
    relatedIdentifierValue: relatedIdentifierValue || undefined,
    nextToken: nextToken ? String(nextToken).trim() : undefined
  };
}


