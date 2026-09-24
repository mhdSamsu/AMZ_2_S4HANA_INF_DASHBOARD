'use strict';

/**
 * Idiomatic application error class for OTC_I011 services.
 * Retains error properties (code, statusCode, cause, etc.) for CAP and HTTP handling.
 */
export class AppError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, statusCode?: number, cause?: unknown, [key: string]: unknown }} [options]
   */
  constructor(message, options = {}) {
    const { code, statusCode, cause, ...extra } = options;
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = this.constructor.name;
    if (code) {
      this.code = code;
    }
    if (statusCode) {
      this.statusCode = statusCode;
    }
    Object.assign(this, extra);
  }
}

/**
 * Factory for HTTP 400 validation errors.
 * @param {string} message
 * @param {Record<string, unknown>} [extra]
 * @returns {AppError}
 */
export function validationError(message, extra = {}) {
  return new AppError(message, {
    statusCode: 400,
    code: 'VALIDATION_ERROR',
    ...extra
  });
}
