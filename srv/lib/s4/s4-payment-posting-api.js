'use strict';

/**
 * Read payment documents via SOAP RFC ZAMAZON_DOCUMENT_POSTING (MODE=R).
 *
 * Lookup keys:
 *   Shipment ALLOC_NMBR = Amazon Order ID without dashes, REF_KEY_3 = SHIPMENT_ID
 *   Refund   ALLOC_NMBR = Amazon Order ID without dashes, REF_KEY_3 = PostedDate
 *            compact form YYYYMMDDHHmmssZZZZ (example 202609021552320700)
 *
 * A return TYPE=S with MESSAGE "Document Already posted" (MESSAGE_V2 = FI doc)
 * means the document exists → drop the shipment.
 * TYPE=E with MESSAGE "NO Document Available" means keep it.
 */

import { getS4Config } from './s4-config.js';
import { s4SoapPost } from './s4-http.js';
import { formatTimestamp } from '../enrich/timezone.js';

const RFC_NS = 'urn:sap-com:document:sap:rfc:functions';
const DEFAULT_FUNCTION = 'ZAMAZON_DOCUMENT_POSTING';
const DEFAULT_PATH = '/sap/bc/soap/rfc';
const DEFAULT_MODE = 'R';
const DEFAULT_ITEMNO_ACC = '0000000001';

export class S4PaymentPostingApi {
  #config;
  #soapPost;

  /**
   * @param {object} [config] — from getS4Config()
   * @param {{ soapPost?: Function }} [deps]
   */
  constructor(config, deps = {}) {
    this.#config = config;
    this.#soapPost = deps.soapPost || s4SoapPost;
  }

  /**
   * @param {Array<{ allocNmbr: string, refKey3: string }>} lookups
   * @returns {Promise<Set<string>>} posted keys `${allocNmbr}|${refKey3}`
   */
  async findPostedKeys(lookups) {
    const details = await this.checkLookups(lookups);
    return new Set(details.filter((row) => row.posted).map((row) => paymentLookupKey(row.allocNmbr, row.refKey3)));
  }

  /**
   * Run ZAMAZON_DOCUMENT_POSTING MODE=R and return one result per lookup
   * with IT_RETURN fields (TYPE, MESSAGE, MESSAGE_V2) mapped by SERIAL_NUMBER.
   *
   * @param {Array<{ allocNmbr: string, refKey3: string }>} lookups
   * @returns {Promise<Array<{
   *   serialNumber: string,
   *   allocNmbr: string,
   *   refKey3: string,
   *   type: string|null,
   *   message: string|null,
   *   messageV2: string|null,
   *   posted: boolean
   * }>>}
   */
  async checkLookups(lookups) {
    const rows = uniqueLookups(lookups);
    if (rows.length === 0) {
      return [];
    }

    const config = this.#config || (await getS4Config());
    const batchSize = Math.max(1, Number(config.paymentRfcBatchSize) || 50);
    const concurrency = Math.max(1, Number(config.paymentRfcConcurrency) || 5);

    const cachedResults = [];
    const uncachedRows = [];

    for (const row of rows) {
      const cached = getCachedPaymentDoc(row.allocNmbr, row.refKey3);
      if (cached) {
        cachedResults.push(cached);
      } else {
        uncachedRows.push(row);
      }
    }

    if (uncachedRows.length === 0) {
      return cachedResults;
    }

    const chunks = [];
    for (let i = 0; i < uncachedRows.length; i += batchSize) {
      chunks.push(uncachedRows.slice(i, i + batchSize));
    }

    const chunkResults = await mapConcurrent(chunks, concurrency, async (chunk) => {
      const items = chunk.map((row, index) => ({
        serial: String(index + 1).padStart(2, '0'),
        allocNmbr: row.allocNmbr,
        refKey3: row.refKey3
      }));

      const body = buildPaymentPostingSoapEnvelope(items, config);
      let xml;
      try {
        xml = await this.#soapPost({
          destinationName: config.destinationName,
          path: config.paymentRfcPath || DEFAULT_PATH,
          soapAction: paymentSoapAction(config),
          timeoutMs: config.requestTimeoutMs,
          body
        });
      } catch (error) {
        wrapS4Error(error, 'S/4HANA payment-posting RFC');
      }

      const returns = parsePaymentPostingReturns(xml);
      const bySerial = new Map(
        returns.map((ret) => [normalizeSerial(ret.serialNumber), ret])
      );

      const chunkOutput = [];
      for (const item of items) {
        const ret = bySerial.get(normalizeSerial(item.serial));
        const posted = ret ? isDocumentAlreadyPosted(ret) : false;
        const res = {
          serialNumber: item.serial,
          allocNmbr: item.allocNmbr,
          refKey3: item.refKey3,
          type: ret?.type || null,
          message: ret?.message || null,
          messageV2: ret?.messageV2 || null,
          posted
        };
        if (posted && res.messageV2) {
          cachePostedPaymentDoc(item.allocNmbr, item.refKey3, res);
        }
        chunkOutput.push(res);
      }
      return chunkOutput;
    });

    return [...cachedResults, ...chunkResults.flat()];
  }
}

const POSTED_DOC_CACHE = new Map();
const MAX_POSTED_CACHE_SIZE = 50000;

export function getCachedPaymentDoc(allocNmbr, refKey3) {
  const key = paymentLookupKey(allocNmbr, refKey3);
  return POSTED_DOC_CACHE.get(key) || null;
}

export function cachePostedPaymentDoc(allocNmbr, refKey3, result) {
  if (!result || !result.posted || !result.messageV2) {
    return;
  }
  if (POSTED_DOC_CACHE.size >= MAX_POSTED_CACHE_SIZE) {
    const keysToEvict = Array.from(POSTED_DOC_CACHE.keys()).slice(
      0,
      Math.floor(MAX_POSTED_CACHE_SIZE * 0.2)
    );
    for (const k of keysToEvict) {
      POSTED_DOC_CACHE.delete(k);
    }
  }
  const key = paymentLookupKey(allocNmbr, refKey3);
  POSTED_DOC_CACHE.set(key, result);
}

export function resetPaymentPostingCache() {
  POSTED_DOC_CACHE.clear();
}

/**
 * Concurrently process an array with an upper bound on in-flight promises.
 * Preserves the original item order.
 */
async function mapConcurrent(items, concurrency, fn) {
  const results = new Array(items.length);
  let currentIndex = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (currentIndex < items.length) {
        const idx = currentIndex++;
        results[idx] = await fn(items[idx], idx);
      }
    }
  );
  await Promise.all(workers);
  return results;
}

export function paymentLookupKey(allocNmbr, refKey3) {
  return `${String(allocNmbr || '').trim()}|${String(refKey3 || '').trim()}`;
}

export function amazonOrderIdWithoutDashes(orderId) {
  return String(orderId || '').replace(/-/g, '');
}

/**
 * Compact PostedDate for refund REF_KEY_3: 2026-09-02T15:52:32-07:00 → 202609021552320700
 * Offset sign is dropped (user example uses 0700, not -0700). UTC Z → 0000.
 *
 * @param {Date|string|number} postedDate
 * @param {string|null} [timeZone]
 * @returns {string|null}
 */
export function formatPaymentPostedDateKey(postedDate, timeZone = null) {
  if (postedDate === undefined || postedDate === null || postedDate === '') {
    return null;
  }

  if (timeZone) {
    return compactIsoPostedDate(formatTimestamp(postedDate, timeZone));
  }

  if (typeof postedDate === 'string') {
    const fromRaw = compactIsoPostedDate(postedDate.trim());
    if (fromRaw) {
      return fromRaw;
    }
  }

  return compactIsoPostedDate(formatTimestamp(postedDate, null));
}

function compactIsoPostedDate(iso) {
  if (!iso) {
    return null;
  }
  const match = String(iso).match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):?(\d{2}))$/i
  );
  if (!match) {
    const digits = String(iso).replace(/\D/g, '');
    return digits || null;
  }
  const offsetHhmm = match[8] != null ? `${match[8]}${match[9] || '00'}` : '0000';
  return `${match[1]}${match[2]}${match[3]}${match[4]}${match[5]}${match[6]}${offsetHhmm}`;
}

export function buildPaymentPostingSoapEnvelope(items, config = {}) {
  const functionName = config.paymentRfcFunction || DEFAULT_FUNCTION;
  const mode = config.paymentRfcMode || DEFAULT_MODE;
  const itemNoAcc = config.paymentItemNoAcc || DEFAULT_ITEMNO_ACC;

  const headersXml = (items || [])
    .map(
      (item) => `                <DOCUMENTHEADER>
                    <SERIAL_NUMBER>${xmlEscape(item.serial)}</SERIAL_NUMBER>
                </DOCUMENTHEADER>`
    )
    .join('\n');

  const glXml = (items || [])
    .map(
      (item) => `                <item>
                    <SERIAL_NUMBER>${xmlEscape(item.serial)}</SERIAL_NUMBER>
                    <ITEMNO_ACC>${xmlEscape(itemNoAcc)}</ITEMNO_ACC>
                    <ALLOC_NMBR>${xmlEscape(item.allocNmbr)}</ALLOC_NMBR>
                    <REF_KEY_3>${xmlEscape(item.refKey3)}</REF_KEY_3>
                </item>`
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"
      xmlns:RFCDEMO="${RFC_NS}">
    <SOAP-ENV:Body>
        <RFCDEMO:${functionName}>
            <MODE>${xmlEscape(mode)}</MODE>
            <IT_DOCUMENTHEADER>
${headersXml}
            </IT_DOCUMENTHEADER>
            <IT_ACCOUNTGL>
${glXml}
            </IT_ACCOUNTGL>
            <IT_RETURN/>
        </RFCDEMO:${functionName}>
    </SOAP-ENV:Body>
</SOAP-ENV:Envelope>`;
}

export function parsePaymentPostingReturns(xml) {
  const text = String(xml || '');
  const fault = text.match(/<(?:[\w-]+:)?faultstring(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w-]+:)?faultstring>/i);
  if (fault) {
    const err = new Error(`S/4HANA payment-posting RFC SOAP fault`);
    err.code = 'S4_API_ERROR';
    err.statusCode = 502;
    throw err;
  }

  const section = extractTaggedSection(text, 'IT_RETURN');
  if (!section) {
    return [];
  }

  const itemBlocks = [
    ...section.matchAll(/<(?:[\w-]+:)?item(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w-]+:)?item>/gi)
  ];

  return itemBlocks.map((match) => {
    const block = match[1];
    return {
      serialNumber: taggedValue(block, 'SERIAL_NUMBER'),
      type: taggedValue(block, 'TYPE'),
      message: taggedValue(block, 'MESSAGE'),
      messageV2: taggedValue(block, 'MESSAGE_V2')
    };
  });
}

export function isDocumentAlreadyPosted(ret = {}) {
  if (isDocumentNotAvailable(ret)) {
    return false;
  }
  const message = String(ret.message || '');
  if (/already posted/i.test(message)) {
    return true;
  }
  const type = String(ret.type || '').toUpperCase();
  return type === 'S' && hasDocumentNumber(ret.messageV2);
}

/** RFC TYPE=E MESSAGE "NO Document Available" — keep the shipment. */
export function isDocumentNotAvailable(ret = {}) {
  return /no document available/i.test(String(ret.message || ''));
}

export function xmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function paymentSoapAction(config) {
  if (config.paymentRfcSoapAction) {
    return config.paymentRfcSoapAction;
  }
  const functionName = config.paymentRfcFunction || DEFAULT_FUNCTION;
  return `${RFC_NS}:${functionName}`;
}

function uniqueLookups(lookups) {
  const seen = new Set();
  const rows = [];
  for (const row of lookups || []) {
    const allocNmbr = String(row?.allocNmbr || '').trim();
    const refKey3 = String(row?.refKey3 || '').trim();
    if (!allocNmbr || !refKey3) {
      continue;
    }
    const key = paymentLookupKey(allocNmbr, refKey3);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    rows.push({ allocNmbr, refKey3 });
  }
  return rows;
}

function normalizeSerial(value) {
  return String(value ?? '').trim().replace(/^0+(?=\d)/, '');
}

function hasDocumentNumber(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 10 && /[1-9]/.test(digits);
}

function extractTaggedSection(xml, tag) {
  const re = new RegExp(
    `<(?:[\\w-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`,
    'i'
  );
  const match = xml.match(re);
  return match ? match[1] : '';
}

function taggedValue(xml, tag) {
  const re = new RegExp(
    `<(?:[\\w-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`,
    'i'
  );
  const match = xml.match(re);
  return match ? decodeXml(match[1]).trim() : '';
}

function decodeXml(value) {
  return String(value || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function wrapS4Error(error, label) {
  if (
    error.code === 'S4_DESTINATION_MISSING' ||
    error.code === 'S4_API_ERROR' ||
    error.code === 'S4_TLS_CONFIG_ERROR' ||
    error.code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    error.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    error.code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
  ) {
    throw error;
  }
  const err = new Error(`${label} request failed: ${error.message || 'unknown error'}`);
  err.code = 'S4_API_ERROR';
  err.statusCode = error.statusCode || error.status || 502;
  err.cause = error;
  throw err;
}
