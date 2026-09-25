'use strict';

/**
 * Express middleware: when Accept prefers application/xml (or $format=xml),
 * convert JSON response bodies to XML.
 *
 * Enrich list endpoints convert by default (root ListTransactionsResult).
 * Skip only when responseDetail=full on those paths (payload too large),
 * or when XML_ACCEPT_ENRICH=false.
 */

import { jsonToXml } from './json-to-xml.js';

export const DEFAULT_MAX_XML_BUFFER_MB = 100;

/**
 * Resolve maximum buffered bytes for XML conversion.
 * Reads MAX_XML_BUFFER_MB (e.g. 100) or MAX_XML_BUFFER_BYTES from environment;
 * defaults to 100 MB.
 * @returns {number}
 */
export function resolveMaxXmlBufferBytes() {
  const mbFromEnv = Number(process.env.MAX_XML_BUFFER_MB);
  if (Number.isFinite(mbFromEnv) && mbFromEnv > 0) {
    return mbFromEnv * 1024 * 1024;
  }
  const bytesFromEnv = Number(process.env.MAX_XML_BUFFER_BYTES);
  if (Number.isFinite(bytesFromEnv) && bytesFromEnv > 0) {
    return bytesFromEnv;
  }
  return DEFAULT_MAX_XML_BUFFER_MB * 1024 * 1024;
}

export const MAX_XML_BUFFER_BYTES = resolveMaxXmlBufferBytes();

export function createXmlAcceptMiddleware() {
  return function xmlAcceptMiddleware(req, res, next) {
    if (shouldSkipXmlConversion(req)) {
      return next();
    }

    if (!wantsXml(req)) {
      return next();
    }

    const maxBufferBytes = resolveMaxXmlBufferBytes();
    const chunks = [];
    let totalBufferedBytes = 0;
    let bufferOverflow = false;
    const originalWrite = res.write.bind(res);
    const originalEnd = res.end.bind(res);
    let ended = false;

    res.write = (chunk, encoding, callback) => {
      if (chunk !== undefined && chunk !== null && chunk !== '') {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding || 'utf8');
        totalBufferedBytes += buf.byteLength;
        if (totalBufferedBytes > maxBufferBytes) {
          bufferOverflow = true;
        }
        chunks.push(buf);
      }
      if (typeof encoding === 'function') {
        encoding();
      } else if (typeof callback === 'function') {
        callback();
      }
      return true;
    };

    res.end = (chunk, encoding, callback) => {
      if (ended) {
        return res;
      }
      ended = true;

      if (typeof chunk === 'function') {
        callback = chunk;
        chunk = undefined;
        encoding = undefined;
      } else if (typeof encoding === 'function') {
        callback = encoding;
        encoding = undefined;
      }

      if (chunk !== undefined && chunk !== null && chunk !== '') {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding || 'utf8');
        totalBufferedBytes += buf.byteLength;
        if (totalBufferedBytes > maxBufferBytes) {
          bufferOverflow = true;
        }
        chunks.push(buf);
      }

      if (!bufferOverflow) {
        const raw = Buffer.concat(chunks).toString('utf8');
        const contentType = String(res.getHeader('Content-Type') || '');

        if (raw && /json/i.test(contentType)) {
          try {
            const parsed = JSON.parse(raw);
            const xml = jsonToXml(parsed, pickRootTag(req));
            res.setHeader('Content-Type', 'application/xml; charset=utf-8');
            res.removeHeader('Content-Length');
            return originalEnd(xml, 'utf8', callback);
          } catch {
            // Fall through and send original body
          }
        }
      }

      res.write = originalWrite;
      res.end = originalEnd;
      for (const part of chunks) {
        originalWrite(part);
      }
      return originalEnd(callback);
    };

    return next();
  };
}

/**
 * @param {import('express').Request} req
 */
export function wantsXml(req) {
  const format = String(req.query?.$format || '').toLowerCase();
  if (format === 'xml' || format === 'application/xml' || format === 'text/xml') {
    return true;
  }

  const accept = String(req.headers?.accept || '');
  if (!accept || accept === '*/*') {
    return false;
  }

  const xmlQ = mediaQuality(accept, /application\/xml|text\/xml/i);
  if (xmlQ <= 0) {
    return false;
  }

  const jsonQ = mediaQuality(accept, /application\/json/i);
  // Prefer XML when explicitly accepted and not lower than JSON
  return xmlQ >= jsonQ;
}

/** listTransactions / listDelta enrichment function paths. */
export function isLargeEnrichmentPath(req) {
  const path = String(req.path || req.url || '');
  return (
    path.includes('listTransactionsWithShippingAddress') ||
    path.includes('listDeltaTransactionsWithShippingAddress')
  );
}

/**
 * Keep JSON→XML for slim enrich responses; skip only the heaviest full payloads
 * (or when XML_ACCEPT_ENRICH=false).
 * @param {import('express').Request} req
 */
export function shouldSkipXmlConversion(req) {
  if (!isLargeEnrichmentPath(req)) {
    return false;
  }
  if (String(process.env.XML_ACCEPT_ENRICH || 'true').toLowerCase() === 'false') {
    return true;
  }
  if (String(process.env.XML_ACCEPT_FULL || 'false').toLowerCase() === 'true') {
    return false;
  }
  return requestsFullResponseDetail(req);
}

/** True when the request explicitly asks for responseDetail=full. */
export function requestsFullResponseDetail(req) {
  const fromQuery = String(req.query?.responseDetail || '').trim().toLowerCase();
  if (fromQuery === 'full') {
    return true;
  }
  const path = String(req.path || req.url || '');
  try {
    return /responseDetail\s*=\s*'?full'?/i.test(decodeURIComponent(path));
  } catch {
    return /responseDetail\s*=\s*'?full'?/i.test(path);
  }
}

function mediaQuality(accept, pattern) {
  const parts = accept.split(',').map((part) => part.trim());
  let best = 0;
  for (const part of parts) {
    if (!pattern.test(part)) {
      continue;
    }
    const qMatch = part.match(/;\s*q=([0-9.]+)/i);
    const q = qMatch ? Number(qMatch[1]) : 1;
    if (!Number.isNaN(q) && q > best) {
      best = q;
    }
  }
  return best;
}

function pickRootTag(req) {
  const path = String(req.path || req.url || '');
  if (
    path.includes('listTransactionsWithShippingAddress') ||
    path.includes('listDeltaTransactionsWithShippingAddress')
  ) {
    return 'ListTransactionsResult';
  }
  return 'response';
}
