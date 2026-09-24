'use strict';

import cds from '@sap/cds';
import {
  checkDocumentPosting,
  readCreditMemos,
  readSalesOrders
} from './lib/s4/s4hana-facade.js';
import { getAmazonSalesOrderKpis } from './lib/s4/s4-sales-order-kpis.js';
import { getAmazonCreditMemoKpis } from './lib/s4/s4-credit-memo-kpis.js';
import { getAmazonPaymentDocumentDgKpis } from './lib/s4/s4-payment-dg-kpis.js';
import { resetS4ConfigCache } from './lib/s4/s4-config.js';
import {
  sanitizeErrorMessage,
  mapErrorToCds as sharedMapErrorToCds
} from './lib/shared/error-mapping.js';

const LOG = cds.log('s4hana');

/**
 * CAP adapter for S4HanaService — Accelerator Hub entity READ proxy + RFC action.
 */
export default class S4HanaService extends cds.ApplicationService {
  async init() {
    const { A_SalesOrder, A_CreditMemoRequest } = this.entities;

    this.on('READ', A_SalesOrder, (req) => handle(req, 'READ A_SalesOrder', readSalesOrders));
    this.on('READ', A_CreditMemoRequest, (req) =>
      handle(req, 'READ A_CreditMemoRequest', readCreditMemos)
    );
    this.on('checkDocumentPosting', (req) =>
      handleAction(req, 'checkDocumentPosting', checkDocumentPosting)
    );
    this.on('getAmazonSalesOrderKpis', (req) =>
      handleAction(req, 'getAmazonSalesOrderKpis', getAmazonSalesOrderKpis)
    );
    this.on('getAmazonCreditMemoKpis', (req) =>
      handleAction(req, 'getAmazonCreditMemoKpis', getAmazonCreditMemoKpis)
    );
    this.on('getAmazonPaymentDocumentDgKpis', (req) =>
      handleAction(req, 'getAmazonPaymentDocumentDgKpis', getAmazonPaymentDocumentDgKpis)
    );
    return super.init();
  }
}

async function handle(req, operationName, runner) {
  try {
    return await runner(req);
  } catch (error) {
    LOG.error(`${operationName} failed`, {
      code: error.code || 'UNEXPECTED_ERROR',
      statusCode: error.statusCode || 500,
      causeCode: error.cause?.code || error.cause?.cause?.code,
      message: sanitizeErrorMessage(error)
    });
    return mapErrorToCds(req, error);
  }
}

async function handleAction(req, operationName, runner) {
  try {
    return await runner(req.data || {});
  } catch (error) {
    LOG.error(`${operationName} failed`, {
      code: error.code || 'UNEXPECTED_ERROR',
      statusCode: error.statusCode || 500,
      causeCode: error.cause?.code || error.cause?.cause?.code,
      message: sanitizeErrorMessage(error)
    });
    return mapErrorToCds(req, error);
  }
}

function mapErrorToCds(req, error) {
  if (
    error?.code === 'S4_DESTINATION_MISSING' ||
    error?.code === 'S4_TLS_CONFIG_ERROR' ||
    error?.statusCode === 401 ||
    error?.statusCode === 403
  ) {
    resetS4ConfigCache();
  }
  return sharedMapErrorToCds(req, error, { upstreamName: 'S/4HANA' });
}
