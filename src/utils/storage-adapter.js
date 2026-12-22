/**
 * @file Storage adapter — unified multi-backend persistent storage.
 *
 * Backends (tried in order):
 *   1. localStorage (per-origin, persistent, ~5 MB)
 *   2. In-memory Map (session-only fallback)
 *
 * All public methods return Promises so callers never need to distinguish
 * between sync and async backends.
 *
 * Note: GM sandbox storage (GM_setValue / GM.getValue) is intentionally NOT
 * used because it would require @grant annotations that sandbox the script
 * away from page globals — every DOM / navigator access would then need
 * unsafeWindow.*, which is a disproportionate refactor for the modest quota
 * gain.  localStorage is reliable and sufficient for a compressed face-image
 * pool.
 *
 * @module utils/storage-adapter
 */

import { debug, warn } from './logger.js';

// ---------------------------------------------------------------------------
// Adapter type
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} StorageAdapter
 * @property {(key: string) => Promise<string|null>} get
 * @property {(key: string, value: string) => Promise<void>} set
 * @property {(key: string) => Promise<void>} remove
 * @property {() => Promise<string[]>} keys
 */

// ---------------------------------------------------------------------------
// Cached singleton
// ---------------------------------------------------------------------------

/** @type {StorageAdapter|null} */
let _adapter = null;

// ---------------------------------------------------------------------------
// Backend detectors
// ---------------------------------------------------------------------------

/**
 * Try localStorage (per-origin, persistent).
 * @returns {StorageAdapter|null}
 */
function detectLocalStorage() {
  try {
    // 1. Verify read access first (throws SecurityError in blocked/private contexts)
    const testKey = '__bfw_storage_test__';
    localStorage.getItem(testKey);

    // 2. Verify write access, but treat QuotaExceededError as "available, just full"
    //    so a full pool never gets silently hidden behind an empty in-memory fallback.
    try {
      localStorage.setItem(testKey, '1');
      localStorage.removeItem(testKey);
    } catch (writeErr) {
      const isQuota = writeErr && (
        writeErr.name === 'QuotaExceededError'
        || writeErr.name === 'NS_ERROR_DOM_QUOTA_REACHED'
        || writeErr.code === 22
        || writeErr.code === 1014
      );
      if (!isQuota) throw writeErr;
      warn('Storage: localStorage is at quota on startup, keeping persistent backend');
    }

    return {
      get: (key) => {
        try {
          return Promise.resolve(localStorage.getItem(key));
        } catch (e) {
          return Promise.reject(e);
        }
      },
      set: (key, value) => {
        try {
          localStorage.setItem(key, value);
          return Promise.resolve();
        } catch (e) {
          return Promise.reject(e);
        }
      },
      remove: (key) => {
        try {
          localStorage.removeItem(key);
          return Promise.resolve();
        } catch (e) {
          return Promise.reject(e);
        }
      },
      keys: () => {
        try {
          const out = [];
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k) out.push(k);
          }
          return Promise.resolve(out);
        } catch (e) {
          return Promise.reject(e);
        }
      },
    };
  } catch (_) { /* unavailable (private browsing, SecurityError, etc.) */ }
  return null;
}

/**
 * Build an in-memory fallback adapter (session-only, always available).
 * @returns {StorageAdapter}
 */
function createMemoryAdapter() {
  const store = new Map();
  return {
    get: (key) => Promise.resolve(store.get(key) ?? null),
    set: (key, value) => { store.set(key, value); return Promise.resolve(); },
    remove: (key) => { store.delete(key); return Promise.resolve(); },
    keys: () => Promise.resolve(Array.from(store.keys())),
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Return the best available storage adapter (cached after first call).
 *
 * Detection order: localStorage → in-memory.
 *
 * @returns {StorageAdapter}
 */
export function getStorageAdapter() {
  if (_adapter) return _adapter;

  // 1. localStorage
  _adapter = detectLocalStorage();
  if (_adapter) { debug('Storage: using localStorage adapter'); return _adapter; }

  // 2. In-memory fallback
  warn('Storage: no persistent backend available, using in-memory (session-only)');
  _adapter = createMemoryAdapter();
  return _adapter;
}
