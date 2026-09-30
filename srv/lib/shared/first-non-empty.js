'use strict';

/**
 * Return the first non-empty string value from a list of arguments.
 * @param {...unknown} values
 * @returns {string|undefined}
 */
export function firstNonEmpty(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value) !== '') {
      return String(value);
    }
  }
  return undefined;
}

/**
 * Look up a list of keys across an ordered array of objects and return the first non-empty string.
 * @param {Array<Record<string, unknown>|undefined|null>} objects
 * @param {string[]} keys
 * @returns {string|undefined}
 */
export function firstNonEmptyFromObjects(objects, keys) {
  for (const key of keys) {
    for (const obj of objects) {
      if (!obj || typeof obj !== 'object') continue;
      const val = obj[key];
      if (val !== undefined && val !== null && String(val) !== '') {
        return String(val);
      }
    }
  }
  return undefined;
}
