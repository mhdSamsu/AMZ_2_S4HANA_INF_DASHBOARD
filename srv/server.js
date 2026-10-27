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
import { createXmlAcceptMiddleware } from './lib/http/xml-accept-middleware.js';
import { getS4Config } from './lib/s4/s4-config.js';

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

  // Serve static files from dashboard webapp so /logout.html and favicon can be reached at root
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
