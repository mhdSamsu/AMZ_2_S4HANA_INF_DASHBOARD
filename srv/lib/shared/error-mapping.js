'use strict';

/**
 * Avoid logging S/4 response bodies / verbose upstream text / credentials.
 * Redacts TLS, certificates, batch failure payloads, while keeping safe error codes.
 *
 * @param {unknown} error
 * @returns {string}
 */
export function sanitizeErrorMessage(error) {
  const code = error?.code || 'UNEXPECTED_ERROR';
  if (
    code === 'S4_API_ERROR' ||
    code === 'S4_CONNECTIVITY_ERROR' ||
    code === 'S4_DESTINATION_MISSING' ||
    code === 'S4_TLS_CONFIG_ERROR' ||
    code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'LWA_TOKEN_ERROR'
  ) {
    if (code === 'S4_CONNECTIVITY_ERROR') {
      return String(error?.message || code).slice(0, 240);
    }
    return code;
  }
  const message = String(error?.message || '');
  if (/certificate|TLS|SSL|S\/4HANA \$batch|S\/4HANA|ETIMEDOUT|ECONNREFUSED/i.test(message)) {
    return code;
  }
  return message.slice(0, 200) || code;
}

/** Alias for test/caller compatibility */
export const sanitizeErrorMessageForLog = sanitizeErrorMessage;

/**
 * Map runtime and upstream errors to CDS request errors.
 *
 * @param {object} req - CDS request object with .error(status, message, code)
 * @param {Error & { statusCode?: number, code?: string, message?: string }} error
 * @param {{ upstreamName?: string }} [options]
 */
export function mapErrorToCds(req, error, { upstreamName = 'Amazon SP-API' } = {}) {
  const status = error?.statusCode || 500;
  const code = error?.code || 'UNEXPECTED_ERROR';

  if (status === 400 || code === 'VALIDATION_ERROR') {
    return req.error(400, error.message, code);
  }
  if (code === 'LWA_TOKEN_ERROR') {
    return req.error(
      502,
      'Amazon Login with Amazon token request failed. Check destination Amazon_SP_API (LWA client id, client secret, REFRESH_TOKEN).',
      code
    );
  }
  if (code === 'S4_AUTH_ERROR') {
    return req.error(403, error.message, code);
  }
  if (status === 401 || status === 403) {
    return req.error(403, `Not authorized to call ${upstreamName}.`, code);
  }
  if (status === 429 || code === 'SP_API_RATE_LIMIT') {
    return req.error(429, 'Amazon SP-API rate limit exceeded. Retry later.', code);
  }
  if (status === 504 || code === 'REPORT_TIMEOUT') {
    return req.error(504, 'Amazon orders report was not ready in time. Retry later.', code);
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
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    /certificate|TLS|SSL/i.test(error?.message || '')
  ) {
    return req.error(502, 'Upstream S/4HANA TLS certificate validation failed.', code);
  }

  if (upstreamName === 'S/4HANA') {
    return req.error(status >= 400 && status < 600 ? status : 500, 'Unexpected error.', code);
  }

  return req.error(502, `Upstream ${upstreamName} call failed.`, code);
}
