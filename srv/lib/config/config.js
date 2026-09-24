'use strict';

/**
 * Central configuration loader.
 * Credentials come from a BTP Destination (never hard-coded).
 */
import { loadConfigFromDestination } from './destination-config.js';

export const CONFIG_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes TTL

let cached;
let cachedAtMs = 0;

/**
 * Load and cache SP-API config from the destination named by
 * SP_API_DESTINATION (default: Amazon_SP_API).
 * Refreshes after CONFIG_CACHE_TTL_MS to avoid stale credentials.
 */
export async function getConfig() {
  const now = Date.now();
  if (!cached || now - cachedAtMs >= CONFIG_CACHE_TTL_MS) {
    cached = await loadConfigFromDestination();
    cachedAtMs = now;
  }
  return cached;
}

/**
 * Reset config cache to force reloading credentials on next call.
 */
export function resetConfigCache() {
  cached = undefined;
  cachedAtMs = 0;
}
