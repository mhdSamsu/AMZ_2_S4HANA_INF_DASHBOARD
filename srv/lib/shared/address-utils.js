'use strict';

/**
 * Check if a normalized or raw address object contains any identifying geographic value.
 * @param {{ city?: string|null, stateOrRegion?: string|null, countryCode?: string|null }|undefined|null} address
 * @returns {boolean}
 */
export function hasAnyValue(address) {
  return Boolean(address?.city || address?.stateOrRegion || address?.countryCode);
}
