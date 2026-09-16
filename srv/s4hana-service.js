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

function sanitizeErrorMessage(error) {
  const code = error?.code || 'UNEXPECTED_ERROR';
  if (
    code === 'S4_API_ERROR' ||
    code === 'S4_CONNECTIVITY_ERROR' ||
    code === 'S4_DESTINATION_MISSING' ||
    code === 'S4_TLS_CONFIG_ERROR' ||
    code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
  ) {
    // Connectivity: keep a short safe hint (no host/credentials).
    if (code === 'S4_CONNECTIVITY_ERROR') {
      return String(error.message || code).slice(0, 240);
    }
    return code;
  }
  const message = String(error?.message || '');
  if (/certificate|TLS|SSL|S\/4HANA|ETIMEDOUT|ECONNREFUSED/i.test(message)) {
    return code;
  }
  return message.slice(0, 200) || code;
}

function mapErrorToCds(req, error) {
  const status = error.statusCode || 500;
  const code = error.code || 'UNEXPECTED_ERROR';

  if (status === 400 || code === 'VALIDATION_ERROR') {
    return req.error(400, error.message, code);
  }
  if (status === 401 || status === 403) {
    return req.error(403, 'Not authorized to call S/4HANA.', code);
  }
  if (code === 'S4_CONNECTIVITY_ERROR') {
    return req.error(
      502,
      'S/4HANA host unreachable from this runtime. Connect VPN for local runs, or use BTP Connectivity for OnPremise.',
      code
    );
  }
  if (code === 'S4_DESTINATION_MISSING' || code === 'S4_API_ERROR') {
    return req.error(502, 'Upstream S/4HANA call failed.', code);
  }
  if (code === 'S4_TLS_CONFIG_ERROR') {
    return req.error(502, 'Upstream S/4HANA TLS configuration is invalid.', code);
  }
  if (
    code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
  ) {
    return req.error(502, 'Upstream S/4HANA TLS certificate validation failed.', code);
  }
  return req.error(status >= 400 && status < 600 ? status : 500, 'Unexpected error.', code);
}
