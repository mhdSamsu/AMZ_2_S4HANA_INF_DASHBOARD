'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { jsonToXml, sanitizeTag } from '../srv/lib/http/json-to-xml.js';
import {
  wantsXml,
  isLargeEnrichmentPath,
  shouldSkipXmlConversion,
  DEFAULT_MAX_XML_BUFFER_MB,
  resolveMaxXmlBufferBytes
} from '../srv/lib/http/xml-accept-middleware.js';

describe('jsonToXml', () => {
  it('converts nested objects and arrays', () => {
    const xml = jsonToXml(
      {
        deferred: {
          summary: { total: 3, ShipmentCount: 1, RefundCount: 0, ServiceFeeCount: 2 },
          transactions: [{ transactionId: 'tx-1', transactionType: 'Shipment' }]
        }
      },
      'ListTransactionsResult'
    );

    assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
    assert.match(xml, /<ListTransactionsResult>/);
    assert.match(xml, /<ShipmentCount>1<\/ShipmentCount>/);
    assert.match(xml, /<ServiceFeeCount>2<\/ServiceFeeCount>/);
    assert.match(xml, /<transactionId>tx-1<\/transactionId>/);
  });

  it('escapes XML special characters', () => {
    const xml = jsonToXml({ note: 'a < b & c > d' }, 'root');
    assert.match(xml, /<note>a &lt; b &amp; c &gt; d<\/note>/);
  });

  it('sanitizes @odata keys', () => {
    assert.equal(sanitizeTag('@odata.context'), '_odata.context');
  });
});

describe('wantsXml', () => {
  it('detects Accept application/xml', () => {
    assert.equal(wantsXml({ headers: { accept: 'application/xml' }, query: {} }), true);
  });

  it('keeps JSON when Accept is application/json', () => {
    assert.equal(wantsXml({ headers: { accept: 'application/json' }, query: {} }), false);
  });

  it('honors $format=xml', () => {
    assert.equal(wantsXml({ headers: {}, query: { $format: 'xml' } }), true);
  });
});

describe('isLargeEnrichmentPath', () => {
  it('detects listTransactions enrichment paths', () => {
    assert.equal(
      isLargeEnrichmentPath({
        path: '/odata/v4/amazon-transactions/listTransactionsWithShippingAddress()'
      }),
      true
    );
    assert.equal(
      isLargeEnrichmentPath({
        url: '/odata/v4/amazon-transactions/listDeltaTransactionsWithShippingAddress()'
      }),
      true
    );
    assert.equal(isLargeEnrichmentPath({ path: '/health' }), false);
  });
});

describe('shouldSkipXmlConversion', () => {
  it('allows XML for slim enrich requests (default)', () => {
    assert.equal(
      shouldSkipXmlConversion({
        path: "/odata/v4/amazon-transactions/listTransactionsWithShippingAddress(postedAfter='2026-01-01T00:00:00Z')"
      }),
      false
    );
  });

  it('skips XML when responseDetail=full on enrich paths', () => {
    assert.equal(
      shouldSkipXmlConversion({
        path: "/odata/v4/amazon-transactions/listTransactionsWithShippingAddress(responseDetail='full')"
      }),
      true
    );
  });

  it('allows XML when responseDetail=full if XML_ACCEPT_FULL is true', () => {
    const orig = process.env.XML_ACCEPT_FULL;
    try {
      process.env.XML_ACCEPT_FULL = 'true';
      assert.equal(
        shouldSkipXmlConversion({
          path: "/odata/v4/amazon-transactions/listTransactionsWithShippingAddress(responseDetail='full')"
        }),
        false
      );
    } finally {
      if (orig !== undefined) process.env.XML_ACCEPT_FULL = orig;
      else delete process.env.XML_ACCEPT_FULL;
    }
  });

  it('does not skip non-enrich paths', () => {
    assert.equal(shouldSkipXmlConversion({ path: '/health' }), false);
  });
});

describe('resolveMaxXmlBufferBytes', () => {
  it('defaults to 100 MB', () => {
    assert.equal(DEFAULT_MAX_XML_BUFFER_MB, 100);
    const origMb = process.env.MAX_XML_BUFFER_MB;
    const origBytes = process.env.MAX_XML_BUFFER_BYTES;
    delete process.env.MAX_XML_BUFFER_MB;
    delete process.env.MAX_XML_BUFFER_BYTES;
    try {
      assert.equal(resolveMaxXmlBufferBytes(), 100 * 1024 * 1024);
    } finally {
      if (origMb !== undefined) process.env.MAX_XML_BUFFER_MB = origMb;
      if (origBytes !== undefined) process.env.MAX_XML_BUFFER_BYTES = origBytes;
    }
  });

  it('honors MAX_XML_BUFFER_MB from environment', () => {
    const orig = process.env.MAX_XML_BUFFER_MB;
    try {
      process.env.MAX_XML_BUFFER_MB = '50';
      assert.equal(resolveMaxXmlBufferBytes(), 50 * 1024 * 1024);
    } finally {
      if (orig !== undefined) process.env.MAX_XML_BUFFER_MB = orig;
      else delete process.env.MAX_XML_BUFFER_MB;
    }
  });

  it('honors MAX_XML_BUFFER_BYTES from environment', () => {
    const origMb = process.env.MAX_XML_BUFFER_MB;
    const origBytes = process.env.MAX_XML_BUFFER_BYTES;
    delete process.env.MAX_XML_BUFFER_MB;
    try {
      process.env.MAX_XML_BUFFER_BYTES = '20971520';
      assert.equal(resolveMaxXmlBufferBytes(), 20971520);
    } finally {
      if (origMb !== undefined) process.env.MAX_XML_BUFFER_MB = origMb;
      if (origBytes !== undefined) process.env.MAX_XML_BUFFER_BYTES = origBytes;
      else delete process.env.MAX_XML_BUFFER_BYTES;
    }
  });
});

