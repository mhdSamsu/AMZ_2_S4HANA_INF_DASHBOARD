'use strict';

/**
 * Convert S/4 OData V2 JSON dates `/Date(ms[+offset])/`:
 * - Edm.Date fields (SalesOrderDate, …) → YYYY-MM-DD
 * - Edm.DateTimeOffset / Timestamp → ISO DateTime in America/Los_Angeles (default)
 *
 * Also builds default "current date only" $filter fragments for entity reads.
 */
import { formatTimestamp, resolveTimezone } from '../enrich/timezone.js';

export const DEFAULT_S4_RESPONSE_TIMEZONE =
  process.env.S4_RESPONSE_TIMEZONE ||
  process.env.S4_TIMEZONE ||
  process.env.TIMEZONE ||
  'America/Los_Angeles';

/** Edm.Date properties — calendar day only (no time). */
export const EDM_DATE_FIELDS = new Set([
  'SalesOrderDate',
  'CustomerPurchaseOrderDate',
  'CreditMemoRequestDate',
  'PricingDate',
  'BillingDocumentDate',
  'RequestedDeliveryDate',
  'CreationDate',
  'LastChangeDate'
]);

/** Edm.DateTimeOffset / Timestamp — full DateTime with zone. */
export const EDM_DATETIME_FIELDS = new Set(['LastChangeDateTime']);

/** @type {RegExp} */
const ODATA_V2_DATE_RE = /^\/Date\((-?\d+)(?:([+-]\d{4}|[+-]\d{2}:\d{2}))?\)\/$/;

/**
 * @param {unknown} value
 * @returns {Date|null}
 */
export function parseODataV2Date(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const match = value.trim().match(ODATA_V2_DATE_RE);
  if (!match) {
    return null;
  }
  // Milliseconds are absolute UTC; the optional +0000 suffix is informational.
  const date = new Date(Number(match[1]));
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Resolve response timezone for S/4 entity reads.
 * Request `timezone` / `timeZone` wins; otherwise America/Los_Angeles.
 *
 * @param {string|undefined|null} raw
 * @returns {string}
 */
export function resolveS4ResponseTimezone(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_S4_RESPONSE_TIMEZONE;
  }
  return resolveTimezone(String(raw)) || DEFAULT_S4_RESPONSE_TIMEZONE;
}

/**
 * Today's calendar date (YYYY-MM-DD) in the given IANA zone.
 *
 * @param {string} [timeZone]
 * @param {Date} [now]
 * @returns {string}
 */
export function todayInTimezone(
  timeZone = DEFAULT_S4_RESPONSE_TIMEZONE,
  now = new Date()
) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    })
      .formatToParts(now)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value])
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/**
 * S/4 V2 $filter: document date (SalesOrderDate / CreditMemoRequestDate) equals today.
 *
 * @param {'SalesOrderDate'|'CreditMemoRequestDate'} documentDateField
 * @param {string} [timeZone]
 * @param {Date} [now]
 * @returns {string}
 */
export function buildCurrentDateOnlyFilter(
  documentDateField,
  timeZone = DEFAULT_S4_RESPONSE_TIMEZONE,
  now = new Date()
) {
  const day = todayInTimezone(timeZone, now);
  const literal = `datetime'${day}T00:00:00'`;
  return `${documentDateField} eq ${literal}`;
}

/**
 * Merge caller $filter with current-date-only constraint.
 *
 * @param {string|undefined} existingFilter
 * @param {string} currentDateFilter
 * @returns {string}
 */
export function mergeWithCurrentDateFilter(existingFilter, currentDateFilter) {
  const existing = String(existingFilter || '').trim();
  if (!existing) {
    return currentDateFilter;
  }
  return `(${existing}) and (${currentDateFilter})`;
}

/**
 * Format an absolute instant as Edm.Date (YYYY-MM-DD).
 * SAP date-only values are stored at UTC midnight for that calendar day.
 *
 * @param {Date} date
 * @returns {string}
 */
export function formatEdmDate(date) {
  return date.toISOString().slice(0, 10);
}

/**
 * Deep-convert `/Date(...)/` string fields.
 * Leaves `__metadata` and `@…` annotations untouched.
 *
 * @param {unknown} value
 * @param {string} [timeZone]
 * @param {string|null} [fieldName]
 * @returns {unknown}
 */
export function formatODataDates(
  value,
  timeZone = DEFAULT_S4_RESPONSE_TIMEZONE,
  fieldName = null
) {
  if (Array.isArray(value)) {
    const mapped = value.map((item) => formatODataDates(item, timeZone, null));
    if (value.$count != null) {
      mapped.$count = value.$count;
    }
    return mapped;
  }

  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === '__metadata' || key.startsWith('@')) {
        out[key] = child;
        continue;
      }
      out[key] = formatODataDates(child, timeZone, key);
    }
    return out;
  }

  if (typeof value === 'string') {
    const date = parseODataV2Date(value);
    if (date) {
      if (fieldName && EDM_DATE_FIELDS.has(fieldName)) {
        return formatEdmDate(date);
      }
      // Named datetime field, or unknown /Date field → DateTime in zone
      return formatTimestamp(date, timeZone);
    }
  }

  return value;
}

/**
 * Normalize S/4 OData date value (/Date(...)/, ISO string, or Date) to YYYY-MM-DD.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function toDocumentDate(value) {
  if (value == null || value === '') {
    return '';
  }
  if (typeof value === 'string') {
    const parsed = parseODataV2Date(value);
    if (parsed) {
      return formatEdmDate(parsed);
    }
    if (/^\d{4}-\d{2}-\d{2}/.test(value)) {
      return value.slice(0, 10);
    }
  } else if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return formatEdmDate(value);
  }
  return '';
}
