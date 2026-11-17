'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { jsonToXml, sanitizeTag } from '../srv/lib/http/json-to-xml.js';
import {
  wantsXml,
  isLargeEnrichmentPath,
  shouldSkipXmlConversion,
  pickRootTag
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

describe('pickRootTag', () => {
  it('returns ListFinancialEventGroupsResponse for listFinancialEventGroups path', () => {
    assert.equal(
      pickRootTag({ path: '/odata/v4/amazon-transactions/listFinancialEventGroups' }),
      'ListFinancialEventGroupsResponse'
    );
  });

  it('returns DownloadReportExcelResponse for downloadReportExcel path', () => {
    assert.equal(
      pickRootTag({ path: '/odata/v4/amazon-transactions/downloadReportExcel' }),
      'DownloadReportExcelResponse'
    );
  });

  it('returns ListTransactionsResponse for standard listTransactions and listTransaction paths', () => {
    assert.equal(
      pickRootTag({ path: '/odata/v4/amazon-transactions/listTransactions' }),
      'ListTransactionsResponse'
    );
    assert.equal(
      pickRootTag({ path: '/odata/v4/amazon-transactions/listTransaction' }),
      'ListTransactionsResponse'
    );
  });

  it('returns ListTransactionsResult for listTransactions paths', () => {
    assert.equal(
      pickRootTag({ path: '/odata/v4/amazon-transactions/listTransactionsWithShippingAddress' }),
      'ListTransactionsResult'
    );
  });

  it('returns response as fallback', () => {
    assert.equal(pickRootTag({ path: '/other' }), 'response');
  });
});



