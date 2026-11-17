'use strict';

/**
 * CAP server bootstrap.
 * Loads local .env in development for destination name / local destinations JSON.
 * SP-API LWA secrets come from BTP Destination (not user-provided env credentials).
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import express from 'express';
import dotenv from 'dotenv';
import compression from 'compression';
import cds from '@sap/cds';
import { createXmlAcceptMiddleware, wantsXml } from './lib/http/xml-accept-middleware.js';
import { getS4Config } from './lib/s4/s4-config.js';
import { S4DeferredTransactionsApi } from './lib/s4/s4-deferred-transactions-api.js';
import { syncDeferredTransactionsToS4 } from './lib/enrich/sync-deferred-transactions.js';
import { jsonToXml } from './lib/http/json-to-xml.js';
import { sanitizeErrorMessage } from './lib/shared/error-mapping.js';
import { generateReportExcel } from './lib/reports/excel-report-generator.js';

loadLocalEnvFile();

cds.on('bootstrap', (app) => {
  // Gzip/deflate only when the client sends Accept-Encoding (no forced compression).
  app.use(compression());
  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'UP' });
  });
  app.get('/api/config', async (_req, res) => {
    const delay = Math.max(0, Number(process.env.DASHBOARD_DATE_DELAY_DAYS ?? process.env.DEFAULT_DATE_OFFSET_DAYS ?? 2));
    try {
      const s4Config = await getS4Config();
      res.status(200).json({
        dateDelayDays: delay,
        defaultFilters: {
          soldToParty: s4Config.defaultSoldTo || '1222689',
          createdByUser: s4Config.defaultCreatedBy || s4Config.createdByUser || 'INF_AMZN_QS4',
          customerPoType: s4Config.customerPoType || 'AMZ',
          salesOrderType: s4Config.salesOrderType || 'SO',
          creditMemoType: s4Config.creditMemoType || 'ZCR',
          paymentDocumentType: s4Config.paymentDocumentType || 'DG',
          paymentLedger: s4Config.paymentLedger || '0L',
          paymentPostingKeys: Array.isArray(s4Config.paymentPostingKeys)
            ? s4Config.paymentPostingKeys.join(', ')
            : '11, 01'
        }
      });
    } catch {
      res.status(200).json({
        dateDelayDays: delay,
        defaultFilters: {
          soldToParty: '1222689',
          createdByUser: 'INF_AMZN_QS4',
          customerPoType: 'AMZ',
          salesOrderType: 'SO',
          creditMemoType: 'ZCR',
          paymentDocumentType: 'DG',
          paymentLedger: '0L',
          paymentPostingKeys: '11, 01'
        }
      });
    }
  });

  // User API endpoint for user profile / session details (local development / fallback)
  app.get('/user-api/currentUser', (req, res) => {
    const user = req.user;
    const id = user?.id || 'Mohammed Samsuthin';
    const email = user?.attr?.email || (typeof id === 'string' && id.includes('@') ? id : 'Mohammed.Samsuthin@nordicnaturals.com');
    res.status(200).json({
      firstname: user?.firstname || (typeof id === 'string' ? id.split(' ')[0] : 'Local'),
      lastname: user?.lastname || (typeof id === 'string' && id.includes(' ') ? id.split(' ').slice(1).join(' ') : 'User'),
      email,
      name: id,
      displayName: id
    });
  });

  // Logout handler for local development or direct access
  app.all('/logout', (req, res) => {
    if (req.session) {
      req.session.destroy?.();
    }
    res.clearCookie('connect.sid');
    const referer = req.headers.referer || '';
    if (referer.includes('/dashboard/webapp')) {
      return res.redirect('/dashboard/webapp/logout.html');
    }
    res.redirect('/logout.html');
  });

  
  // REST Endpoint to fetch deferred & deferred_released transactions from Amazon and sync to S/4 via RFC
  app.post(
    ['/api/amazon/sync-deferred-transactions', '/api/s4/sync-deferred-transactions'],
    express.json({ limit: '10mb' }),
    async (req, res) => {
      try {
        const payload = Object.assign({}, req.query, req.body);
        const result = await syncDeferredTransactionsToS4(payload);
        if (wantsXml(req) || req.is('xml') || String(req.headers['content-type'] || '').includes('xml')) {
          const xml = jsonToXml(result, 'SyncDeferredTransactionsResult');
          res.setHeader('Content-Type', 'application/xml; charset=utf-8');
          return res.status(200).send(xml);
        }
        return res.status(200).json(result);
      } catch (error) {
        cds.log('server').error('syncDeferredTransactionsToS4 failed', {
          code: error.code,
          message: error.message,
          detail: error.detail || error.cause?.message
        });
        const statusCode = error.statusCode || error.status || 500;
        return res.status(statusCode).json({
          error: {
            code: error.code || 'SYNC_ERROR',
            message: error.message || 'Deferred transactions sync failed',
            detail: error.detail || undefined
          }
        });
      }
    }
  );

  // Serve static files from dashboard webapp so /logout.html and favicon can be reached at root
    // REST Endpoint for SAP RFC ZAMAZON_DEFERRED_TRANSACTIONS
  // Supports both raw SOAP XML and JSON payloads
  app.post(
    ['/api/s4/deferred-transactions', '/api/s4/ZAMAZON_DEFERRED_TRANSACTIONS'],
    express.text({ type: ['text/xml', 'application/xml', 'text/plain'], limit: '10mb' }),
    express.json({ limit: '10mb' }),
    async (req, res) => {
      try {
        const s4Config = await getS4Config();
        const api = new S4DeferredTransactionsApi(s4Config);
        const isXmlInput = typeof req.body === 'string' && req.body.trim().startsWith('<');

        if (isXmlInput) {
          const result = await api.execute(req.body);
          if (wantsXml(req) || req.is('xml') || String(req.headers['content-type'] || '').includes('xml')) {
            res.setHeader('Content-Type', 'application/xml; charset=utf-8');
            return res.status(200).send(result.rawXml);
          }
          return res.status(200).json(result);
        }

        const result = await api.execute(req.body || {});
        if (wantsXml(req)) {
          const xml = jsonToXml(result, 'ZAMAZON_DEFERRED_TRANSACTIONS_RESULT');
          res.setHeader('Content-Type', 'application/xml; charset=utf-8');
          return res.status(200).send(xml);
        }
        return res.status(200).json(result);
      } catch (error) {
        cds.log('server').error('ZAMAZON_DEFERRED_TRANSACTIONS failed', {
          code: error.code,
          message: error.message,
          detail: error.detail || error.cause?.response?.data
        });
        const statusCode = error.statusCode || error.status || 500;
        return res.status(statusCode).json({
          error: {
            code: error.code || 'S4_API_ERROR',
            message: error.message || 'S/4HANA deferred-transactions request failed',
            detail: error.detail || undefined
          }
        });
      }
    }
  );

  // REST Endpoint to download Excel reports directly as raw binary (.xlsx) or JSON/XML Base64
  app.all(
    ['/api/reports/download-excel', '/api/reports/excel'],
    express.json({ limit: '10mb' }),
    async (req, res) => {
      try {
        const params = Object.assign({}, req.query, req.body);
        const report = await generateReportExcel(params);
        const buf = Buffer.from(report.base64, 'base64');

        const accept = String(req.headers?.accept || '').toLowerCase();
        const format = String(params.$format || params.format || '').toLowerCase();
        const wantsJson = format === 'json' || (accept.includes('application/json') && !accept.includes('*/*'));
        const wantsXmlPayload = format === 'xml' || (!wantsJson && (accept.includes('application/xml') || accept.includes('text/xml')));

        if (wantsJson) {
          return res.status(200).json(report);
        }
        if (wantsXmlPayload) {
          const xml = jsonToXml(report, 'DownloadReportExcelResponse');
          res.setHeader('Content-Type', 'application/xml; charset=utf-8');
          return res.status(200).send(xml);
        }

        // Default: stream RAW BINARY .xlsx file directly
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${report.fileName}"`);
        res.setHeader('Content-Length', buf.length);
        return res.status(200).send(buf);
      } catch (error) {
        cds.log('server').error('download-excel endpoint failed', {
          code: error.code,
          message: error.message
        });
        const statusCode = error.statusCode || error.status || 500;
        return res.status(statusCode).json({
          error: {
            code: error.code || 'REPORT_ERROR',
            message: error.message || 'Excel report generation failed'
          }
        });
      }
    }
  );

  const webappDir = resolve(process.cwd(), 'app/dashboard/webapp');
  if (existsSync(webappDir)) {
    // Override CAP default /favicon.ico with Nordic Naturals favicon
    app.get(['/favicon.ico', '/favicon.png'], (req, res) => {
      const filename = req.path.endsWith('.png') ? 'favicon.png' : 'favicon.ico';
      const filePath = resolve(webappDir, filename);
      if (existsSync(filePath)) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        return res.sendFile(filePath);
      }
      res.status(404).end();
    });
    app.use(express.static(webappDir));
  }

  // Accept: application/xml (or $format=xml) → JSON body converted to XML.
  // Enrich paths: convert slim by default; skip only responseDetail=full
  // (or XML_ACCEPT_ENRICH=false). See xml-accept-middleware.js.
  app.use(createXmlAcceptMiddleware());
});

function loadLocalEnvFile() {
  if (process.env.NODE_ENV === 'production') {
    return;
  }

  const envPath = resolve(process.cwd(), '.env');
  if (existsSync(envPath)) {
    dotenv.config({ path: envPath });
  }
}
