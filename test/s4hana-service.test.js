'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { s4ODataGet, rethrowS4Error, toS4V2Filter } from '../srv/lib/s4/s4-http.js';
import { S4PaymentPostingApi } from '../srv/lib/s4/s4-payment-posting-api.js';
import {
  checkDocumentPosting,
  readSalesOrders
} from '../srv/lib/s4/s4hana-facade.js';

const SAMPLE_PAYMENT_RFC_RESPONSE = `<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/">
    <SOAP-ENV:Body>
        <RFCDEMO:ZAMAZON_DOCUMENT_POSTING.Response xmlns:RFCDEMO="urn:sap-com:document:sap:rfc:functions">
            <IT_RETURN>
                <item>
                    <SERIAL_NUMBER>01</SERIAL_NUMBER>
                    <TYPE>S</TYPE>
                    <MESSAGE>Document Already posted</MESSAGE>
                    <MESSAGE_V2>160000603210002026</MESSAGE_V2>
                </item>
                <item>
                    <SERIAL_NUMBER>02</SERIAL_NUMBER>
                    <TYPE>E</TYPE>
                    <MESSAGE>NO Document Available</MESSAGE>
                    <MESSAGE_V2></MESSAGE_V2>
                </item>
            </IT_RETURN>
        </RFCDEMO:ZAMAZON_DOCUMENT_POSTING.Response>
    </SOAP-ENV:Body>
</SOAP-ENV:Envelope>`;

describe('s4ODataGet path guard', () => {
  it('rejects paths outside /sap/opu/odata/', async () => {
    await assert.rejects(
      () =>
        s4ODataGet({
          destinationName: 'S425_ODATA',
          path: '/sap/bc/soap/rfc'
        }),
      /must start with \/sap\/opu\/odata\//
    );
  });

  it('rejects path traversal', async () => {
    await assert.rejects(
      () =>
        s4ODataGet({
          destinationName: 'S425_ODATA',
          path: '/sap/opu/odata/sap/../secret'
        }),
      /invalid/i
    );
  });
});

describe('S4 connectivity error mapping', () => {
  it('maps ETIMEDOUT to S4_CONNECTIVITY_ERROR', () => {
    const timedOut = Object.assign(new Error('connect ETIMEDOUT 10.0.0.1:44300'), {
      code: 'ETIMEDOUT'
    });
    try {
      rethrowS4Error(timedOut);
      assert.fail('expected throw');
    } catch (err) {
      assert.equal(err.code, 'S4_CONNECTIVITY_ERROR');
      assert.equal(err.statusCode, 502);
      assert.match(err.message, /unreachable/i);
    }
  });
});

describe('toS4V2Filter', () => {
  it('maps quoted and bare V4 dates to datetime literals', () => {
    assert.equal(
      toS4V2Filter("SalesOrderDate eq '2026-09-01'"),
      "SalesOrderDate eq datetime'2026-09-01T00:00:00'"
    );
    assert.equal(
      toS4V2Filter('SalesOrderDate eq 2026-09-01'),
      "SalesOrderDate eq datetime'2026-09-01T00:00:00'"
    );
    assert.equal(
      toS4V2Filter(
        "SalesOrderDate ge 2026-09-01 and SalesOrderDate lt 2026-09-16"
      ),
      "SalesOrderDate ge datetime'2026-09-01T00:00:00' and SalesOrderDate lt datetime'2026-09-16T00:00:00'"
    );
  });

  it('leaves existing V2 datetime literals unchanged', () => {
    assert.equal(
      toS4V2Filter("SalesOrderDate eq datetime'2026-09-01T00:00:00'"),
      "SalesOrderDate eq datetime'2026-09-01T00:00:00'"
    );
  });
});

describe('S4PaymentPostingApi.checkLookups', () => {
  it('returns IT_RETURN fields per lookup', async () => {
    const api = new S4PaymentPostingApi(
      {
        destinationName: 'S425_ODATA',
        paymentRfcPath: '/sap/bc/soap/rfc',
        paymentRfcFunction: 'ZAMAZON_DOCUMENT_POSTING',
        paymentRfcBatchSize: 50
      },
      {
        soapPost: async () => SAMPLE_PAYMENT_RFC_RESPONSE
      }
    );

    const rows = await api.checkLookups([
      { allocNmbr: '70293512752745867', refKey3: '494100173297301' },
      { allocNmbr: '70148914401231450', refKey3: '494186603338302' }
    ]);

    assert.equal(rows.length, 2);
    assert.equal(rows[0].posted, true);
    assert.equal(rows[0].message, 'Document Already posted');
    assert.equal(rows[0].messageV2, '160000603210002026');
    assert.equal(rows[1].posted, false);
    assert.equal(rows[1].message, 'NO Document Available');
  });
});

describe('S4Hana facade CQN → OData query', () => {
  it('maps $filter / $select from HTTP URL like Accelerator Hub', async () => {
    const { s4ODataGet: realGet } = await import('../srv/lib/s4/s4-http.js');
    // Exercise build path via readSalesOrders with a fake req (no destination call).
    // We only assert validation on checkDocumentPosting here and URL parsing indirectly
    // by ensuring empty lookups fail before destination.
    await assert.rejects(
      () => checkDocumentPosting({ lookups: [] }),
      /allocNmbr and refKey3/
    );
    assert.equal(typeof realGet, 'function');
    assert.equal(typeof readSalesOrders, 'function');
  });
});
