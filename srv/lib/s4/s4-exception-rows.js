'use strict';

/**
 * Classify Amazon Shipment/Refund rows vs S/4 sales orders / credit memos:
 *   MISSING_ORDER  — Shipment with no matching sales order
 *   MISSING_REFUND — Refund with no matching credit memo
 *   AMOUNT_MISMATCH — S/4 document exists but amounts differ
 */

import {
  extractAmazonOrderId,
  extractRelatedIdentifier
} from '../enrich/enrich-transactions.js';
import { buildShipmentCustomerReference } from './s4-sales-order-match.js';

const AMOUNT_TOLERANCE = 0.01;

export const EXCEPTION_CATEGORY = Object.freeze({
  AMOUNT_MISMATCH: 'AMOUNT_MISMATCH',
  MISSING_ORDER: 'MISSING_ORDER',
  MISSING_REFUND: 'MISSING_REFUND'
});

export const EXCEPTION_CATEGORY_LABEL = Object.freeze({
  AMOUNT_MISMATCH: 'Amount mismatch',
  MISSING_ORDER: 'Missing order',
  MISSING_REFUND: 'Missing refund'
});

/**
 * @param {Array<object>} transactions
 * @param {Array<{ customerReference: string, salesOrder?: string, totalAmount?: number, currency?: string }>} salesOrders
 * @param {Array<{ customerReference: string, creditMemoRequest?: string, totalAmount?: number, currency?: string }>} creditMemos
 * @returns {Array<object>}
 */
export function buildAmazonS4ExceptionRows(transactions, salesOrders, creditMemos) {
  const soByRef = indexByRef(salesOrders);
  const cmByRef = indexByRef(creditMemos);
  const rows = [];

  for (const tx of transactions || []) {
    const type = String(tx?.transactionType || '').toUpperCase();
    if (type !== 'SHIPMENT' && type !== 'REFUND') {
      continue;
    }

    const amazonAmount = amazonTotal(tx);
    const currency = String(tx?.totalAmount?.currencyCode || 'USD');
    const orderId = extractAmazonOrderId(tx) || '';
    const postedDate = tx?.postedDate ? String(tx.postedDate) : '';
    const status = String(tx?.transactionStatus || '');

    if (type === 'SHIPMENT') {
      const matchKey = buildShipmentCustomerReference(tx) || '';
      const s4 = matchKey ? soByRef.get(normalizeRef(matchKey)) : null;
      const documentId = extractRelatedIdentifier(tx, 'SHIPMENT_ID') || '';
      if (!s4) {
        rows.push(
          exceptionRow({
            category: EXCEPTION_CATEGORY.MISSING_ORDER,
            transactionType: type,
            transactionId: String(tx?.transactionId || ''),
            orderId,
            documentId,
            amazonAmount,
            s4Amount: 0,
            currency,
            transactionStatus: status,
            postedDate,
            s4Document: ''
          })
        );
        continue;
      }
      if (amountsDiffer(amazonAmount, s4.totalAmount)) {
        rows.push(
          exceptionRow({
            category: EXCEPTION_CATEGORY.AMOUNT_MISMATCH,
            transactionType: type,
            transactionId: String(tx?.transactionId || ''),
            orderId,
            documentId,
            amazonAmount,
            s4Amount: Number(s4.totalAmount) || 0,
            currency: s4.currency || currency,
            transactionStatus: status,
            postedDate,
            s4Document: s4.salesOrder || ''
          })
        );
      }
      continue;
    }

    const refundId = extractRelatedIdentifier(tx, 'REFUND_ID') || '';
    const s4 = refundId ? cmByRef.get(normalizeRef(refundId)) : null;
    if (!s4) {
      rows.push(
        exceptionRow({
          category: EXCEPTION_CATEGORY.MISSING_REFUND,
          transactionType: type,
          transactionId: String(tx?.transactionId || ''),
          orderId,
          documentId: refundId,
          amazonAmount,
          s4Amount: 0,
          currency,
          transactionStatus: status,
          postedDate,
          s4Document: ''
        })
      );
      continue;
    }
    if (amountsDiffer(amazonAmount, s4.totalAmount)) {
      rows.push(
        exceptionRow({
          category: EXCEPTION_CATEGORY.AMOUNT_MISMATCH,
          transactionType: type,
          transactionId: String(tx?.transactionId || ''),
          orderId,
          documentId: refundId,
          amazonAmount,
          s4Amount: Number(s4.totalAmount) || 0,
          currency: s4.currency || currency,
          transactionStatus: status,
          postedDate,
          s4Document: s4.creditMemoRequest || ''
        })
      );
    }
  }

  return rows;
}

/**
 * KPI 4 aggregates: amount-mismatch count + Amazon amount for shipments vs refunds.
 * @param {Array<object>} rows
 * @returns {{ salesOrderAmountMismatch: object, creditMemoAmountMismatch: object }}
 */
export function aggregateAmountMismatchKpis(rows) {
  const salesOrderAmountMismatch = emptyKpiSlice();
  const creditMemoAmountMismatch = emptyKpiSlice();

  for (const row of rows || []) {
    if (row?.category !== EXCEPTION_CATEGORY.AMOUNT_MISMATCH) {
      continue;
    }
    const type = String(row.transactionType || '').toUpperCase();
    const slice = type === 'REFUND' ? creditMemoAmountMismatch : salesOrderAmountMismatch;
    slice.count += 1;
    slice.totalAmount += Math.abs(Number(row.amazonAmount) || 0);
    if (row.currency) {
      slice.currency = String(row.currency);
    }
  }

  salesOrderAmountMismatch.totalAmount = Number(salesOrderAmountMismatch.totalAmount.toFixed(2));
  creditMemoAmountMismatch.totalAmount = Number(creditMemoAmountMismatch.totalAmount.toFixed(2));
  return { salesOrderAmountMismatch, creditMemoAmountMismatch };
}

function emptyKpiSlice() {
  return { count: 0, totalAmount: 0, currency: 'USD' };
}

function exceptionRow(row) {
  return {
    ...row,
    categoryLabel: EXCEPTION_CATEGORY_LABEL[row.category] || row.category,
    amazonAmount: Number((Number(row.amazonAmount) || 0).toFixed(2)),
    s4Amount: Number((Number(row.s4Amount) || 0).toFixed(2))
  };
}

function amazonTotal(tx) {
  const raw = tx?.totalAmount?.currencyAmount ?? tx?.totalAmount ?? 0;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

function amountsDiffer(amazonAmount, s4Amount) {
  return Math.abs(Math.abs(Number(amazonAmount) || 0) - Math.abs(Number(s4Amount) || 0)) >
    AMOUNT_TOLERANCE;
}

function indexByRef(rows) {
  const map = new Map();
  for (const row of rows || []) {
    const key = normalizeRef(row?.customerReference);
    if (key && !map.has(key)) {
      map.set(key, row);
    }
  }
  return map;
}

function normalizeRef(value) {
  return String(value ?? '').trim();
}
