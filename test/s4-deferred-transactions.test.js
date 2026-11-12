'use strict';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  S4DeferredTransactionsApi,
  buildDeferredGetSoapEnvelope,
  buildDeferredUpsertSoapEnvelope,
  parseDeferredTransactionsResponse,
  normalizeDeferredRecord,
  normalizeDeferredParameter
} from '../srv/lib/s4/s4-deferred-transactions-api.js';
import {
  executeDeferredTransactions,
  getDeferredTransactions,
  upsertDeferredTransactions
} from '../srv/lib/s4/s4hana-facade.js';

const SAMPLE_GET_RESPONSE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/">
    <SOAP-ENV:Body>
        <RFCDEMO:ZAMAZON_DEFERRED_TRANSACTIONSResponse xmlns:RFCDEMO="urn:sap-com:document:sap:rfc:functions">
            <DATA>
                <item>
                    <MANDT>200</MANDT>
                    <TRANSACTIONID>YvWbKbdTDsu95Y4dEF9UIhU0eWmAohkuDV81ZupjOow</TRANSACTIONID>
                    <TRANSACTIONTYPE>Shipment</TRANSACTIONTYPE>
                    <MARKETPLACEID>ATVPDKIKX0DER</MARKETPLACEID>
                    <TRANSACTIONSTATUS>Deferred</TRANSACTIONSTATUS>
                    <FINEVENTGRPID>f7pPEHjAg9nEOGtN4oxPoEbFFkzOnixvSCy1j-HH7Gw</FINEVENTGRPID>
                    <SHIPMENTID>507615669009301</SHIPMENTID>
                    <SETTLEMENTID>27838237611</SETTLEMENTID>
                    <OBFUSCATEDSHIPMENTID>NhyH2FjYJ</OBFUSCATEDSHIPMENTID>
                    <ORDERID>111-2234806-7489055</ORDERID>
                    <POSTEDDATE>2026-10-13T22:08:07Z</POSTEDDATE>
                    <TOTALAMOUNT>13.00</TOTALAMOUNT>
                </item>
            </DATA>
            <RETURN>
                <item>
                    <TYPE>S</TYPE>
                    <ID>ZAMZ</ID>
                    <NUMBER>001</NUMBER>
                    <MESSAGE>Records retrieved successfully</MESSAGE>
                </item>
            </RETURN>
        </RFCDEMO:ZAMAZON_DEFERRED_TRANSACTIONSResponse>
    </SOAP-ENV:Body>
</SOAP-ENV:Envelope>`;

const SAMPLE_UPSERT_RESPONSE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/">
    <SOAP-ENV:Body>
        <RFCDEMO:ZAMAZON_DEFERRED_TRANSACTIONSResponse xmlns:RFCDEMO="urn:sap-com:document:sap:rfc:functions">
            <DATA>
                <item>
                    <MANDT>200</MANDT>
                    <TRANSACTIONID>YvWbKbdTDsu95Y4dEF9UIhU0eWmAohkuDV81ZupjOow</TRANSACTIONID>
                    <TRANSACTIONTYPE>Shipment</TRANSACTIONTYPE>
                    <MARKETPLACEID>ATVPDKIKX0DER</MARKETPLACEID>
                    <TRANSACTIONSTATUS>Deferred</TRANSACTIONSTATUS>
                    <FINEVENTGRPID>f7pPEHjAg9nEOGtN4oxPoEbFFkzOnixvSCy1j-HH7Gw</FINEVENTGRPID>
                    <SHIPMENTID>507615669009301</SHIPMENTID>
                    <SETTLEMENTID>27838237611</SETTLEMENTID>
                    <OBFUSCATEDSHIPMENTID>NhyH2FjYJ</OBFUSCATEDSHIPMENTID>
                    <ORDERID>111-2234806-7489055</ORDERID>
                    <POSTEDDATE>2026-10-13T22:08:07Z</POSTEDDATE>
                    <TOTALAMOUNT>13.00</TOTALAMOUNT>
                </item>
            </DATA>
            <RETURN>
                <item>
                    <TYPE>S</TYPE>
                    <ID>ZAMZ</ID>
                    <NUMBER>002</NUMBER>
                    <MESSAGE>1 record(s) upserted successfully</MESSAGE>
                </item>
            </RETURN>
        </RFCDEMO:ZAMAZON_DEFERRED_TRANSACTIONSResponse>
    </SOAP-ENV:Body>
</SOAP-ENV:Envelope>`;

const SAMPLE_SOAP_FAULT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/">
    <SOAP-ENV:Body>
        <SOAP-ENV:Fault>
            <faultcode>SOAP-ENV:Server</faultcode>
            <faultstring>RFC function module ZAMAZON_DEFERRED_TRANSACTIONS threw exception</faultstring>
        </SOAP-ENV:Fault>
    </SOAP-ENV:Body>
</SOAP-ENV:Envelope>`;

describe('normalizeDeferredParameter & normalizeDeferredRecord', () => {
  it('normalizes string ID or object with transactionId/TRANSACTIONID', () => {
    assert.deepEqual(normalizeDeferredParameter('tx-123'), { transactionId: 'tx-123' });
    assert.deepEqual(normalizeDeferredParameter({ transactionId: 'tx-456' }), { transactionId: 'tx-456' });
    assert.deepEqual(normalizeDeferredParameter({ TRANSACTIONID: 'tx-789' }), { transactionId: 'tx-789' });
  });

  it('normalizes record with camelCase or UPPERCASE fields', () => {
    const raw = {
      MANDT: '200',
      TRANSACTIONID: 'tx-123',
      TRANSACTIONTYPE: 'Shipment',
      MARKETPLACEID: 'ATVPDKIKX0DER',
      TRANSACTIONSTATUS: 'Deferred',
      FINEVENTGRPID: 'grp-001',
      SHIPMENTID: 'ship-101',
      SETTLEMENTID: 'settle-202',
      OBFUSCATEDSHIPMENTID: 'obf-303',
      ORDERID: '111-2234806-7489055',
      POSTEDDATE: '2026-10-13T22:08:07Z',
      TOTALAMOUNT: 13.00
    };
    const norm = normalizeDeferredRecord(raw);
    assert.equal(norm.mandt, '200');
    assert.equal(norm.transactionId, 'tx-123');
    assert.equal(norm.transactionType, 'Shipment');
    assert.equal(norm.marketplaceId, 'ATVPDKIKX0DER');
    assert.equal(norm.transactionStatus, 'Deferred');
    assert.equal(norm.finEventGrpId, 'grp-001');
    assert.equal(norm.shipmentId, 'ship-101');
    assert.equal(norm.settlementId, 'settle-202');
    assert.equal(norm.obfuscatedShipmentId, 'obf-303');
    assert.equal(norm.orderId, '111-2234806-7489055');
    assert.equal(norm.postedDate, '2026-10-13T22:08:07Z');
    assert.equal(norm.totalAmount, '13');
  });

  it('maps refundId to shipmentId when transactionType is Refund in normalizeDeferredRecord', () => {
    const raw = {
      MANDT: '100',
      TRANSACTIONID: 'tx-refund-1',
      TRANSACTIONTYPE: 'Refund',
      MARKETPLACEID: 'ATVPDKIKX0DER',
      TRANSACTIONSTATUS: 'DEFERRED_RELEASED',
      FINEVENTGRPID: 'grp-001',
      REFUNDID: 'amzn1.refund.123',
      ORDERID: '111-2234806-7489055',
      POSTEDDATE: '2026-09-30T00:19:11Z',
      TOTALAMOUNT: -17.73
    };
    const norm = normalizeDeferredRecord(raw);
    assert.equal(norm.mandt, '100');
    assert.equal(norm.transactionType, 'Refund');
    assert.equal(norm.shipmentId, 'amzn1.refund.123');
    assert.equal(norm.totalAmount, '-17.73');
  });
});

describe('buildDeferredGetSoapEnvelope', () => {
  it('builds exact SOAP XML matching user specification for MODE=G', () => {
    const envelope = buildDeferredGetSoapEnvelope([
      'YvWbKbdTDsu95Y4dEF9UIhU0eWmAohkuDV81ZupjOow'
    ]);
    assert.match(envelope, /<MODE>G<\/MODE>/);
    assert.match(envelope, /<RFCDEMO:ZAMAZON_DEFERRED_TRANSACTIONS>/);
    assert.match(envelope, /<TRANSACTIONID>YvWbKbdTDsu95Y4dEF9UIhU0eWmAohkuDV81ZupjOow<\/TRANSACTIONID>/);
  });

  it('escapes XML special characters in parameters', () => {
    const envelope = buildDeferredGetSoapEnvelope(['tx<>&"\'']);
    assert.match(envelope, /tx&lt;&gt;&amp;&quot;&apos;/);
  });
});

describe('buildDeferredUpsertSoapEnvelope', () => {
  it('builds exact SOAP XML matching user specification for MODE=P', () => {
    const envelope = buildDeferredUpsertSoapEnvelope([
      {
        MANDT: '200',
        TRANSACTIONID: 'YvWbKbdTDsu95Y4dEF9UIhU0eWmAohkuDV81ZupjOow',
        TRANSACTIONTYPE: 'Shipment',
        MARKETPLACEID: 'ATVPDKIKX0DER',
        TRANSACTIONSTATUS: 'Deferred',
        FINEVENTGRPID: 'f7pPEHjAg9nEOGtN4oxPoEbFFkzOnixvSCy1j-HH7Gw',
        SHIPMENTID: '507615669009301',
        SETTLEMENTID: '27838237611',
        OBFUSCATEDSHIPMENTID: 'NhyH2FjYJ',
        ORDERID: '111-2234806-7489055',
        POSTEDDATE: '2026-10-13T22:08:07Z',
        TOTALAMOUNT: '13.00'
      }
    ]);

    assert.match(envelope, /<MODE>P<\/MODE>/);
    assert.match(envelope, /<RFCDEMO:ZAMAZON_DEFERRED_TRANSACTIONS>/);
    assert.match(envelope, /<MANDT>200<\/MANDT>/);
    assert.match(envelope, /<TRANSACTIONID>YvWbKbdTDsu95Y4dEF9UIhU0eWmAohkuDV81ZupjOow<\/TRANSACTIONID>/);
    assert.match(envelope, /<TRANSACTIONTYPE>Shipment<\/TRANSACTIONTYPE>/);
    assert.match(envelope, /<MARKETPLACEID>ATVPDKIKX0DER<\/MARKETPLACEID>/);
    assert.match(envelope, /<TRANSACTIONSTATUS>Deferred<\/TRANSACTIONSTATUS>/);
    assert.match(envelope, /<FINEVENTGRPID>f7pPEHjAg9nEOGtN4oxPoEbFFkzOnixvSCy1j-HH7Gw<\/FINEVENTGRPID>/);
    assert.match(envelope, /<SHIPMENTID>507615669009301<\/SHIPMENTID>/);
    assert.match(envelope, /<SETTLEMENTID>27838237611<\/SETTLEMENTID>/);
    assert.match(envelope, /<OBFUSCATEDSHIPMENTID>NhyH2FjYJ<\/OBFUSCATEDSHIPMENTID>/);
    assert.match(envelope, /<ORDERID>111-2234806-7489055<\/ORDERID>/);
    assert.match(envelope, /<POSTEDDATE>2026-10-13T22:08:07Z<\/POSTEDDATE>/);
    assert.match(envelope, /<TOTALAMOUNT>13\.00<\/TOTALAMOUNT>/);
  });
});

describe('parseDeferredTransactionsResponse', () => {
  it('parses DATA items and RETURN status from SOAP response XML', () => {
    const result = parseDeferredTransactionsResponse(SAMPLE_GET_RESPONSE_XML);
    assert.equal(result.success, true);
    assert.equal(result.data.length, 1);
    assert.equal(result.data[0].mandt, '200');
    assert.equal(result.data[0].transactionId, 'YvWbKbdTDsu95Y4dEF9UIhU0eWmAohkuDV81ZupjOow');
    assert.equal(result.data[0].transactionType, 'Shipment');
    assert.equal(result.data[0].marketplaceId, 'ATVPDKIKX0DER');
    assert.equal(result.data[0].transactionStatus, 'Deferred');
    assert.equal(result.data[0].finEventGrpId, 'f7pPEHjAg9nEOGtN4oxPoEbFFkzOnixvSCy1j-HH7Gw');
    assert.equal(result.data[0].shipmentId, '507615669009301');
    assert.equal(result.data[0].settlementId, '27838237611');
    assert.equal(result.data[0].obfuscatedShipmentId, 'NhyH2FjYJ');
    assert.equal(result.data[0].orderId, '111-2234806-7489055');
    assert.equal(result.data[0].postedDate, '2026-10-13T22:08:07Z');
    assert.equal(result.data[0].totalAmount, '13.00');

    assert.equal(result.returns.length, 1);
    assert.equal(result.returns[0].type, 'S');
    assert.equal(result.returns[0].message, 'Records retrieved successfully');
  });

  it('parses E_DATA items returned by S/4HANA SOAP response', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENC="http://schemas.xmlsoap.org/soap/encoding/" xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/">
  <SOAP-ENV:Body>
    <RFCDEMO:ZAMAZON_DEFERRED_TRANSACTIONS.Response xmlns:RFCDEMO="urn:sap-com:document:sap:rfc:functions">
      <E_DATA>
        <item>
          <MANDT>200</MANDT>
          <TRANSACTIONID>-0ZRSnWDnvqOSMsQCV5r52mBziwM3WqFzDrSWZdxwj4</TRANSACTIONID>
          <TRANSACTIONTYPE>Shipment</TRANSACTIONTYPE>
          <MARKETPLACEID>ATVPDKIKX0DER</MARKETPLACEID>
          <TRANSACTIONSTATUS>DEFERRED_RELEASED</TRANSACTIONSTATUS>
          <FINEVENTGRPID>VuDwpcF66kC0zQKzygg5m7I46xJP0vK2GJanQ3qDD5w</FINEVENTGRPID>
          <SHIPMENTID>509005760223301</SHIPMENTID>
          <SETTLEMENTID>27728839161</SETTLEMENTID>
          <OBFUSCATEDSHIPMENTID>Ntq3PnxBx</OBFUSCATEDSHIPMENTID>
          <ORDERID>114-7385135-5318666</ORDERID>
          <POSTEDDATE>2026-10-21T00:48:52Z</POSTEDDATE>
          <TOTALAMOUNT>59.00</TOTALAMOUNT>
        </item>
      </E_DATA>
      <RESPONSE></RESPONSE>
    </RFCDEMO:ZAMAZON_DEFERRED_TRANSACTIONS.Response>
  </SOAP-ENV:Body>
</SOAP-ENV:Envelope>`;

    const parsed = parseDeferredTransactionsResponse(xml);
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.length, 1);
    assert.equal(parsed.data[0].transactionId, '-0ZRSnWDnvqOSMsQCV5r52mBziwM3WqFzDrSWZdxwj4');
    assert.equal(parsed.data[0].orderId, '114-7385135-5318666');
    assert.equal(parsed.data[0].postedDate, '2026-10-21T00:48:52Z');
  });

  it('throws S4_API_ERROR when SOAP Fault is received', () => {
    assert.throws(
      () => parseDeferredTransactionsResponse(SAMPLE_SOAP_FAULT_XML),
      (err) => err.code === 'S4_API_ERROR' && err.statusCode === 502
    );
  });
});

describe('S4DeferredTransactionsApi execution', () => {
  it('executes Mode G via getDeferredTransactions', async () => {
    let capturedOpts;
    const api = new S4DeferredTransactionsApi(
      {
        destinationName: 'S425_ODATA',
        deferredRfcPath: '/sap/bc/soap/rfc',
        deferredRfcFunction: 'ZAMAZON_DEFERRED_TRANSACTIONS'
      },
      {
        soapPost: async (opts) => {
          capturedOpts = opts;
          return SAMPLE_GET_RESPONSE_XML;
        }
      }
    );

    const result = await api.getDeferredTransactions([
      'YvWbKbdTDsu95Y4dEF9UIhU0eWmAohkuDV81ZupjOow'
    ]);

    assert.equal(result.mode, 'G');
    assert.equal(result.success, true);
    assert.equal(result.recordCount, 1);
    assert.equal(result.data[0].transactionId, 'YvWbKbdTDsu95Y4dEF9UIhU0eWmAohkuDV81ZupjOow');
    assert.match(capturedOpts.body, /<MODE>G<\/MODE>/);
    assert.match(capturedOpts.body, /<TRANSACTIONID>YvWbKbdTDsu95Y4dEF9UIhU0eWmAohkuDV81ZupjOow<\/TRANSACTIONID>/);
  });

  it('executes Mode P via upsertDeferredTransactions', async () => {
    let capturedOpts;
    const api = new S4DeferredTransactionsApi(
      {
        destinationName: 'S425_ODATA',
        deferredRfcPath: '/sap/bc/soap/rfc',
        deferredRfcFunction: 'ZAMAZON_DEFERRED_TRANSACTIONS'
      },
      {
        soapPost: async (opts) => {
          capturedOpts = opts;
          return SAMPLE_UPSERT_RESPONSE_XML;
        }
      }
    );

    const result = await api.upsertDeferredTransactions([
      {
        MANDT: '200',
        TRANSACTIONID: 'YvWbKbdTDsu95Y4dEF9UIhU0eWmAohkuDV81ZupjOow',
        TRANSACTIONTYPE: 'Shipment',
        TOTALAMOUNT: 13.00
      }
    ]);

    assert.equal(result.mode, 'P');
    assert.equal(result.success, true);
    assert.match(capturedOpts.body, /<MODE>P<\/MODE>/);
    assert.match(capturedOpts.body, /<TRANSACTIONID>YvWbKbdTDsu95Y4dEF9UIhU0eWmAohkuDV81ZupjOow<\/TRANSACTIONID>/);
  });

  it('supports raw XML passthrough', async () => {
    let capturedOpts;
    const rawXml = buildDeferredGetSoapEnvelope(['tx-999']);
    const api = new S4DeferredTransactionsApi(
      {
        destinationName: 'S425_ODATA'
      },
      {
        soapPost: async (opts) => {
          capturedOpts = opts;
          return SAMPLE_GET_RESPONSE_XML;
        }
      }
    );

    const result = await api.execute(rawXml);
    assert.equal(result.mode, 'G');
    assert.equal(result.success, true);
    assert.equal(capturedOpts.body, rawXml);
  });

  it('rejects invalid MODE', async () => {
    const api = new S4DeferredTransactionsApi({});
    await assert.rejects(
      () => api.execute({ mode: 'X' }),
      /Invalid MODE 'X'/
    );
  });

  it('rejects empty parameters in Mode G', async () => {
    const api = new S4DeferredTransactionsApi({});
    await assert.rejects(
      () => api.execute({ mode: 'G', parameters: [] }),
      /PARAMETERS must contain at least one item/
    );
  });

  it('rejects empty data in Mode P', async () => {
    const api = new S4DeferredTransactionsApi({});
    await assert.rejects(
      () => api.execute({ mode: 'P', data: [] }),
      /DATA must contain at least one transaction record/
    );
  });
  it('automatically chunks getDeferredTransactions when count exceeds deferredRfcBatchSize', async () => {
    const calls = [];
    const api = new S4DeferredTransactionsApi(
      {
        deferredRfcBatchSize: 2,
        deferredRfcConcurrency: 2,
        destinationName: 'S425_ODATA'
      },
      {
        soapPost: async (opts) => {
          calls.push(opts);
          return SAMPLE_GET_RESPONSE_XML;
        }
      }
    );

    const ids = ['tx-1', 'tx-2', 'tx-3', 'tx-4', 'tx-5'];
    const result = await api.getDeferredTransactions(ids);

    // 5 IDs with batchSize=2 -> 3 chunks (2 + 2 + 1)
    assert.equal(calls.length, 3);
    assert.equal(result.mode, 'G');
    assert.equal(result.success, true);
    assert.equal(result.data.length, 3);
  });

  it('validates facade functions with empty inputs', async () => {
    await assert.rejects(
      () => executeDeferredTransactions({ mode: 'G', parameters: [] }),
      /PARAMETERS must contain at least one item/
    );
    await assert.rejects(
      () => getDeferredTransactions({ transactionIds: [] }),
      /PARAMETERS must contain at least one item/
    );
    await assert.rejects(
      () => upsertDeferredTransactions({ data: [] }),
      /DATA must contain at least one transaction record/
    );
  });
});