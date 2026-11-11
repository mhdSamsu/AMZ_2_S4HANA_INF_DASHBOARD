'use strict';

/**
 * SAP RFC ZAMAZON_DEFERRED_TRANSACTIONS over SOAP (/sap/bc/soap/rfc).
 * Used to store and retrieve deferred Amazon transactions in S/4HANA.
 *
 * Supported operations:
 * - MODE = 'G' (Get): fetch deferred records by TRANSACTIONID
 * - MODE = 'P' (Put/Upsert): upsert deferred records by TRANSACTIONID
 */

import { getS4Config } from './s4-config.js';
import { s4SoapPost } from './s4-http.js';
import { validationError } from '../shared/app-error.js';

export const RFC_NS = 'urn:sap-com:document:sap:rfc:functions';
export const DEFAULT_FUNCTION = 'ZAMAZON_DEFERRED_TRANSACTIONS';
export const DEFAULT_PATH = '/sap/bc/soap/rfc';

/**
 * Normalize an item for Mode G (parameters with TRANSACTIONID).
 * @param {string|object} item
 * @returns {{ transactionId: string }}
 */
export function normalizeDeferredParameter(item) {
  if (typeof item === 'string') {
    return { transactionId: item.trim() };
  }
  return {
    transactionId: String(item?.transactionId ?? item?.TRANSACTIONID ?? '').trim()
  };
}

/**
 * Normalize an item for Mode P (data record for upsert).
 * Accepts both camelCase and UPPERCASE properties.
 *
 * @param {object} item
 * @param {string} [defaultMandt]
 * @returns {{
 *   mandt: string,
 *   transactionId: string,
 *   transactionType: string,
 *   marketplaceId: string,
 *   transactionStatus: string,
 *   finEventGrpId: string,
 *   shipmentId: string,
 *   settlementId: string,
 *   obfuscatedShipmentId: string,
 *   orderId: string,
 *   postedDate: string,
 *   totalAmount: string
 * }}
 */
export function normalizeDeferredRecord(item = {}, defaultMandt = '200') {
  const isRefund = String(item.transactionType ?? item.TRANSACTIONTYPE ?? '').trim().toUpperCase() === 'REFUND';
  const refundId = item.refundId ?? item.REFUNDID ?? item.refund_id ?? '';
  const shipmentId = item.shipmentId ?? item.SHIPMENTID ?? '';

  return {
    mandt: String(item.mandt ?? item.MANDT ?? defaultMandt ?? '200').trim(),
    transactionId: String(item.transactionId ?? item.TRANSACTIONID ?? '').trim(),
    deferredTransactionId: String(
      item.deferredTransactionId ??
      item.DEFERRED_TRANSACTION_ID ??
      item.deferredTransactionID ??
      item.DEFERRED_TRANSACTIONID ??
      ''
    ).trim(),
    transactionType: String(item.transactionType ?? item.TRANSACTIONTYPE ?? '').trim(),
    marketplaceId: String(item.marketplaceId ?? item.MARKETPLACEID ?? '').trim(),
    transactionStatus: String(item.transactionStatus ?? item.TRANSACTIONSTATUS ?? '').trim(),
    finEventGrpId: String(item.finEventGrpId ?? item.FINEVENTGRPID ?? '').trim(),
    shipmentId: String(shipmentId || (isRefund ? refundId : '')).trim(),
    settlementId: String(item.settlementId ?? item.SETTLEMENTID ?? '').trim(),
    obfuscatedShipmentId: String(item.obfuscatedShipmentId ?? item.OBFUSCATEDSHIPMENTID ?? '').trim(),
    orderId: String(item.orderId ?? item.ORDERID ?? '').trim(),
    postedDate: String(item.postedDate ?? item.POSTEDDATE ?? '').trim(),
    totalAmount:
      item.totalAmount !== undefined && item.totalAmount !== null
        ? String(item.totalAmount).trim()
        : item.TOTALAMOUNT !== undefined && item.TOTALAMOUNT !== null
          ? String(item.TOTALAMOUNT).trim()
          : ''
  };
}

/**
 * Build SOAP Envelope for Mode 'G' (Get many records by TRANSACTIONID).
 * Matches user's exact specification:
 * <SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" xmlns:RFCDEMO="urn:sap-com:document:sap:rfc:functions">
 *   <SOAP-ENV:Body>
 *     <RFCDEMO:ZAMAZON_DEFERRED_TRANSACTIONS>
 *       <MODE>G</MODE>
 *       <PARAMETERS>
 *         <item>
 *           <TRANSACTIONID>...</TRANSACTIONID>
 *         </item>
 *       </PARAMETERS>
 *     </RFCDEMO:ZAMAZON_DEFERRED_TRANSACTIONS>
 *   </SOAP-ENV:Body>
 * </SOAP-ENV:Envelope>
 *
 * @param {Array<string|object>} transactionIds
 * @param {object} [config]
 * @returns {string} SOAP XML string
 */
export function buildDeferredGetSoapEnvelope(transactionIds = [], config = {}) {
  const functionName = config.deferredRfcFunction || DEFAULT_FUNCTION;
  const items = (transactionIds || [])
    .map(normalizeDeferredParameter)
    .filter((p) => p.transactionId);

  const itemsXml = items
    .map(
      (p) => `\t\t\t\t<item>
\t\t\t\t\t<TRANSACTIONID>${xmlEscape(p.transactionId)}</TRANSACTIONID>
\t\t\t\t</item>`
    )
    .join('\n');

  return `<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" xmlns:RFCDEMO="${RFC_NS}">
\t<SOAP-ENV:Body>
\t\t<RFCDEMO:${functionName}>
\t\t\t<MODE>G</MODE>
\t\t\t<PARAMETERS>
${itemsXml}
\t\t\t</PARAMETERS>
\t\t</RFCDEMO:${functionName}>
\t</SOAP-ENV:Body>
</SOAP-ENV:Envelope>`;
}

/**
 * Build SOAP Envelope for Mode 'P' (Upsert many records by Transaction ID).
 * Matches user's exact specification:
 * <SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" xmlns:RFCDEMO="urn:sap-com:document:sap:rfc:functions">
 *   <SOAP-ENV:Body>
 *     <RFCDEMO:ZAMAZON_DEFERRED_TRANSACTIONS>
 *       <MODE>P</MODE>
 *       <DATA>
 *         <item>
 *           <MANDT>200</MANDT>
 *           <TRANSACTIONID>...</TRANSACTIONID>
 *           <TRANSACTIONTYPE>Shipment</TRANSACTIONTYPE>
 *           <MARKETPLACEID>ATVPDKIKX0DER</MARKETPLACEID>
 *           <TRANSACTIONSTATUS>Deferred</TRANSACTIONSTATUS>
 *           <FINEVENTGRPID>...</FINEVENTGRPID>
 *           <SHIPMENTID>...</SHIPMENTID>
 *           <SETTLEMENTID>...</SETTLEMENTID>
 *           <OBFUSCATEDSHIPMENTID>...</OBFUSCATEDSHIPMENTID>
 *           <ORDERID>...</ORDERID>
 *           <POSTEDDATE>...</POSTEDDATE>
 *           <TOTALAMOUNT>...</TOTALAMOUNT>
 *         </item>
 *       </DATA>
 *     </RFCDEMO:ZAMAZON_DEFERRED_TRANSACTIONS>
 *   </SOAP-ENV:Body>
 * </SOAP-ENV:Envelope>
 *
 * @param {Array<object>} records
 * @param {object} [config]
 * @returns {string} SOAP XML string
 */
export function buildDeferredUpsertSoapEnvelope(records = [], config = {}) {
  const functionName = config.deferredRfcFunction || DEFAULT_FUNCTION;
  const defaultMandt = config.sapClient || '200';
  const items = (records || [])
    .map((r) => normalizeDeferredRecord(r, defaultMandt))
    .filter((r) => r.transactionId);

  const itemsXml = items
    .map(
      (r) => `\t\t\t\t<item>
\t\t\t\t\t<MANDT>${xmlEscape(r.mandt)}</MANDT>
\t\t\t\t\t<TRANSACTIONID>${xmlEscape(r.transactionId)}</TRANSACTIONID>
\t\t\t\t\t<TRANSACTIONTYPE>${xmlEscape(r.transactionType)}</TRANSACTIONTYPE>
\t\t\t\t\t<MARKETPLACEID>${xmlEscape(r.marketplaceId)}</MARKETPLACEID>
\t\t\t\t\t<TRANSACTIONSTATUS>${xmlEscape(r.transactionStatus)}</TRANSACTIONSTATUS>
\t\t\t\t\t<FINEVENTGRPID>${xmlEscape(r.finEventGrpId)}</FINEVENTGRPID>
\t\t\t\t\t<SHIPMENTID>${xmlEscape(r.shipmentId)}</SHIPMENTID>
\t\t\t\t\t<SETTLEMENTID>${xmlEscape(r.settlementId)}</SETTLEMENTID>
\t\t\t\t\t<OBFUSCATEDSHIPMENTID>${xmlEscape(r.obfuscatedShipmentId)}</OBFUSCATEDSHIPMENTID>
\t\t\t\t\t<ORDERID>${xmlEscape(r.orderId)}</ORDERID>
\t\t\t\t\t<POSTEDDATE>${xmlEscape(r.postedDate)}</POSTEDDATE>
\t\t\t\t\t<TOTALAMOUNT>${xmlEscape(r.totalAmount)}</TOTALAMOUNT>
\t\t\t\t</item>`
    )
    .join('\n');

  return `<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" xmlns:RFCDEMO="${RFC_NS}">
\t<SOAP-ENV:Body>
\t\t<RFCDEMO:${functionName}>
\t\t\t<MODE>P</MODE>
\t\t\t<DATA>
${itemsXml}
\t\t\t</DATA>
\t\t</RFCDEMO:${functionName}>
\t</SOAP-ENV:Body>
</SOAP-ENV:Envelope>`;
}

/**
 * Parse SOAP XML response from ZAMAZON_DEFERRED_TRANSACTIONS.
 * Extracts DATA records and RETURN/IT_RETURN message entries.
 *
 * @param {string} xml
 * @returns {{
 *   success: boolean,
 *   data: Array<object>,
 *   returns: Array<object>
 * }}
 */
export function parseDeferredTransactionsResponse(xml) {
  const text = String(xml || '');
  const fault = text.match(/<(?:[\w-]+:)?faultstring(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w-]+:)?faultstring>/i);
  if (fault) {
    const err = new Error(`S/4HANA deferred-transactions RFC SOAP fault: ${decodeXml(fault[1]).trim()}`);
    err.code = 'S4_API_ERROR';
    err.statusCode = 502;
    throw err;
  }

  // Extract DATA section items (SAP RFC returns E_DATA for exporting table, or ET_DATA / DATA)
  const dataSection =
    extractTaggedSection(text, 'E_DATA') ||
    extractTaggedSection(text, 'ET_DATA') ||
    extractTaggedSection(text, 'DATA');
  const dataItems = [];
  if (dataSection) {
    const itemBlocks = [
      ...dataSection.matchAll(/<(?:[\w-]+:)?item(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w-]+:)?item>/gi)
    ];
    for (const match of itemBlocks) {
      const block = match[1];
      const txId = taggedValue(block, 'TRANSACTIONID');
      if (txId) {
        dataItems.push({
          mandt: taggedValue(block, 'MANDT'),
          transactionId: txId,
          transactionType: taggedValue(block, 'TRANSACTIONTYPE'),
          marketplaceId: taggedValue(block, 'MARKETPLACEID'),
          transactionStatus: taggedValue(block, 'TRANSACTIONSTATUS'),
          finEventGrpId: taggedValue(block, 'FINEVENTGRPID'),
          shipmentId: taggedValue(block, 'SHIPMENTID'),
          settlementId: taggedValue(block, 'SETTLEMENTID'),
          obfuscatedShipmentId: taggedValue(block, 'OBFUSCATEDSHIPMENTID'),
          orderId: taggedValue(block, 'ORDERID'),
          postedDate: taggedValue(block, 'POSTEDDATE'),
          totalAmount: taggedValue(block, 'TOTALAMOUNT')
        });
      }
    }
  }

  // Extract RETURN / IT_RETURN / ET_RETURN section items
  const returnSection =
    extractTaggedSection(text, 'RETURN') ||
    extractTaggedSection(text, 'IT_RETURN') ||
    extractTaggedSection(text, 'ET_RETURN');
  const returnItems = [];
  if (returnSection) {
    const itemBlocks = [
      ...returnSection.matchAll(/<(?:[\w-]+:)?item(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w-]+:)?item>/gi)
    ];
    for (const match of itemBlocks) {
      const block = match[1];
      returnItems.push({
        type: taggedValue(block, 'TYPE'),
        id: taggedValue(block, 'ID'),
        number: taggedValue(block, 'NUMBER'),
        message: taggedValue(block, 'MESSAGE'),
        messageV1: taggedValue(block, 'MESSAGE_V1'),
        messageV2: taggedValue(block, 'MESSAGE_V2'),
        messageV3: taggedValue(block, 'MESSAGE_V3'),
        messageV4: taggedValue(block, 'MESSAGE_V4')
      });
    }
  }

  const hasErrors = returnItems.some(
    (r) =>
      String(r.type || '').toUpperCase() === 'E' ||
      String(r.type || '').toUpperCase() === 'A'
  );

  return {
    success: !hasErrors,
    data: dataItems,
    returns: returnItems
  };
}

export class S4DeferredTransactionsApi {
  #config;
  #soapPost;

  /**
   * @param {object} [config]
   * @param {{ soapPost?: Function }} [deps]
   */
  constructor(config, deps = {}) {
    this.#config = config;
    this.#soapPost = deps.soapPost || s4SoapPost;
  }

  /**
   * Mode G: fetch deferred transactions by IDs.
   * Automatically chunks into batches of deferredRfcBatchSize (default: 1000)
   * with deferredRfcConcurrency (default: 5) parallel requests.
   *
   * @param {Array<string|object>} transactionIds
   * @param {object} [options]
   */
  async getDeferredTransactions(transactionIds = [], options = {}) {
    const ids = Array.isArray(transactionIds) ? transactionIds : [transactionIds].filter(Boolean);
    const config = this.#config || (await getS4Config());
    const batchSize = Math.max(1, Number(config.deferredRfcBatchSize) || 1000);
    const concurrency = Math.max(1, Number(config.deferredRfcConcurrency) || 5);

    if (ids.length <= batchSize) {
      return this.execute({ mode: 'G', parameters: ids }, options);
    }

    const chunks = [];
    for (let i = 0; i < ids.length; i += batchSize) {
      chunks.push(ids.slice(i, i + batchSize));
    }

    const chunkResults = await mapConcurrent(chunks, concurrency, async (chunk) => {
      return this.execute({ mode: 'G', parameters: chunk }, options);
    });

    const combinedData = [];
    const combinedReturns = [];
    let allSuccess = true;

    for (const res of chunkResults) {
      if (Array.isArray(res.data)) {
        combinedData.push(...res.data);
      }
      if (Array.isArray(res.returns)) {
        combinedReturns.push(...res.returns);
      }
      if (!res.success) {
        allSuccess = false;
      }
    }

    return {
      mode: 'G',
      success: allSuccess,
      recordCount: combinedData.length,
      data: combinedData,
      returns: combinedReturns,
      destination: chunkResults[0]?.destination,
      functionName: chunkResults[0]?.functionName
    };
  }

  /**
   * Mode P: upsert deferred transactions.
   * Automatically chunks into batches of deferredRfcBatchSize (default: 1000)
   * with deferredRfcConcurrency (default: 5) parallel requests.
   *
   * @param {Array<object>} records
   * @param {object} [options]
   */
  async upsertDeferredTransactions(records = [], options = {}) {
    const items = Array.isArray(records) ? records : [records].filter(Boolean);
    const config = this.#config || (await getS4Config());
    const batchSize = Math.max(1, Number(config.deferredRfcBatchSize) || 1000);
    const concurrency = Math.max(1, Number(config.deferredRfcConcurrency) || 5);

    if (items.length <= batchSize) {
      return this.execute({ mode: 'P', data: items }, options);
    }

    const chunks = [];
    for (let i = 0; i < items.length; i += batchSize) {
      chunks.push(items.slice(i, i + batchSize));
    }

    const chunkResults = await mapConcurrent(chunks, concurrency, async (chunk) => {
      return this.execute({ mode: 'P', data: chunk }, options);
    });

    const combinedData = [];
    const combinedReturns = [];
    let allSuccess = true;

    for (const res of chunkResults) {
      if (Array.isArray(res.data)) {
        combinedData.push(...res.data);
      }
      if (Array.isArray(res.returns)) {
        combinedReturns.push(...res.returns);
      }
      if (!res.success) {
        allSuccess = false;
      }
    }

    return {
      mode: 'P',
      success: allSuccess,
      recordCount: combinedData.length,
      data: combinedData,
      returns: combinedReturns,
      destination: chunkResults[0]?.destination,
      functionName: chunkResults[0]?.functionName
    };
  }

  /**
   * Execute ZAMAZON_DEFERRED_TRANSACTIONS RFC.
   * Supports:
   * - { mode: 'G', parameters: [{ transactionId: '...' }] }
   * - { mode: 'P', data: [{ transactionId: '...', ... }] }
   * - Raw XML string or { rawXml: '...' }
   *
   * @param {object|string} params
   * @param {object} [options]
   * @returns {Promise<{
   *   mode: string,
   *   success: boolean,
   *   recordCount: number,
   *   data: Array<object>,
   *   returns: Array<object>,
   *   rawXml?: string,
   *   destination: string,
   *   functionName: string
   * }>}
   */
  async execute(params = {}, options = {}) {
    const config = this.#config || (await getS4Config());
    const functionName = config.deferredRfcFunction || DEFAULT_FUNCTION;
    const rfcPath = config.deferredRfcPath || DEFAULT_PATH;
    const timeoutMs = options.timeoutMs || config.requestTimeoutMs || 120000;
    const destinationName = config.destinationName || 'S425_ODATA';

    // 1. Raw XML passthrough
    if (typeof params === 'string' || params.rawXml) {
      const xmlBody = typeof params === 'string' ? params : params.rawXml;
      let responseXml;
      try {
        responseXml = await this.#soapPost({
          destinationName,
          path: rfcPath,
          soapAction: deferredSoapAction(config),
          timeoutMs,
          body: xmlBody
        });
      } catch (error) {
        wrapS4Error(error, `S/4HANA ${functionName} RFC`);
      }

      const parsed = parseDeferredTransactionsResponse(responseXml);
      const modeMatch = xmlBody.match(/<MODE>([\s\S]*?)<\/MODE>/i);
      const mode = modeMatch ? modeMatch[1].trim().toUpperCase() : 'UNKNOWN';

      return {
        mode,
        success: parsed.success,
        recordCount: parsed.data.length,
        data: parsed.data,
        returns: parsed.returns,
        rawXml: responseXml,
        destination: destinationName,
        functionName
      };
    }

    // 2. Structured JSON params
    const mode = String(params.mode || params.MODE || 'G').trim().toUpperCase();
    if (mode !== 'G' && mode !== 'P') {
      throw validationError(
        `Invalid MODE '${mode}'. Supported modes are 'G' (Get) and 'P' (Upsert).`
      );
    }

    let body;
    if (mode === 'G') {
      const rawParams =
        params.parameters ||
        params.PARAMETERS ||
        params.transactionIds ||
        params.transactions ||
        [];
      const ids = Array.isArray(rawParams) ? rawParams : [rawParams];
      if (ids.length === 0) {
        throw validationError('PARAMETERS must contain at least one item with TRANSACTIONID.');
      }
      body = buildDeferredGetSoapEnvelope(ids, config);
    } else {
      const rawData =
        params.data ||
        params.DATA ||
        params.transactions ||
        params.records ||
        [];
      const records = Array.isArray(rawData) ? rawData : [rawData];
      if (records.length === 0) {
        throw validationError('DATA must contain at least one transaction record to upsert.');
      }
      body = buildDeferredUpsertSoapEnvelope(records, config);
    }

    let responseXml;
    try {
      responseXml = await this.#soapPost({
        destinationName,
        path: rfcPath,
        soapAction: deferredSoapAction(config),
        timeoutMs,
        body
      });
    } catch (error) {
      wrapS4Error(error, `S/4HANA ${functionName} RFC`);
    }

    const parsed = parseDeferredTransactionsResponse(responseXml);
    return {
      mode,
      success: parsed.success,
      recordCount: parsed.data.length,
      data: parsed.data,
      returns: parsed.returns,
      rawXml: responseXml,
      destination: destinationName,
      functionName
    };
  }
}

export function xmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function decodeXml(value) {
  return String(value || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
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

function deferredSoapAction(config) {
  if (config.deferredRfcSoapAction) {
    return config.deferredRfcSoapAction;
  }
  const functionName = config.deferredRfcFunction || DEFAULT_FUNCTION;
  return `${RFC_NS}:${functionName}`;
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
