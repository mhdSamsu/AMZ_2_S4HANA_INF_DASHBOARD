'use strict';

import cds from '@sap/cds';
import {
  checkDocumentPosting,
  readCreditMemos,
  readSalesOrders,
  executeDeferredTransactions,
  getDeferredTransactions,
  upsertDeferredTransactions,
  syncDeferredTransactionsToS4
} from './lib/s4/s4hana-facade.js';
import { getAmazonSalesOrderKpis } from './lib/s4/s4-sales-order-kpis.js';
import { getAmazonCreditMemoKpis } from './lib/s4/s4-credit-memo-kpis.js';
import { getAmazonPaymentDocumentDgKpis } from './lib/s4/s4-payment-dg-kpis.js';
import { getS4Config, resetS4ConfigCache } from './lib/s4/s4-config.js';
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
    this.on('ZAMAZON_DEFERRED_TRANSACTIONS', (req) =>
      handleAction(req, 'ZAMAZON_DEFERRED_TRANSACTIONS', executeDeferredTransactions)
    );
    this.on('getDeferredTransactions', (req) =>
      handleAction(req, 'getDeferredTransactions', getDeferredTransactions)
    );
    this.on('upsertDeferredTransactions', (req) =>
      handleAction(req, 'upsertDeferredTransactions', upsertDeferredTransactions)
    );
    this.on('syncDeferredTransactionsToS4', (req) =>
      handleAction(req, 'syncDeferredTransactionsToS4', syncDeferredTransactionsToS4)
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
    this.on('getDashboardFilterDefaults', async () => {
      const delay = Math.max(0, Number(process.env.DASHBOARD_DATE_DELAY_DAYS ?? process.env.DEFAULT_DATE_OFFSET_DAYS ?? 2));
      const s4Config = await getS4Config();
      return {
        soldToParty: s4Config.defaultSoldTo || '1222689',
        createdByUser: s4Config.defaultCreatedBy || s4Config.createdByUser || 'INF_AMZN_QS4',
        customerPoType: s4Config.customerPoType || 'AMZ',
        salesOrderType: s4Config.salesOrderType || 'SO',
        creditMemoType: s4Config.creditMemoType || 'ZCR',
        paymentDocumentType: s4Config.paymentDocumentType || 'DG',
        paymentLedger: s4Config.paymentLedger || '0L',
        paymentPostingKeys: Array.isArray(s4Config.paymentPostingKeys)
          ? s4Config.paymentPostingKeys.join(', ')
          : '11, 01',
        dateDelayDays: delay
      };
    });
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
