/**
 * @file Settings state — centralized toggleable configuration for the userscript.
 *
 * Settings are persisted across page reloads via utils/storage-adapter.js.
 * On load, persisted values are merged over defaults; on every change the
 * full state is flushed to storage.
 *
 * Reserved for future expansion: auto-course (自动刷课) settings group.
 */

import { SETTINGS_KEY, STUDY_LIMIT_CONFIG, DAILY_QUOTA_CONFIG, REMOTE_MONITOR_CONFIG } from './config.js';
import { info, debug, warn } from './utils/logger.js';
import { getStorageAdapter } from './utils/storage-adapter.js';

// ---------------------------------------------------------------------------
// Defaults — the source of truth for all setting keys and their initial values
// ---------------------------------------------------------------------------

const DEFAULTS = {
  /** Enable auto-click for face verification UI elements */
  faceAutoClick: true,
  /** Replace the camera video stream with a pool image (getUserMedia interception) */
  videoReplace: true,
  /** Auto-compare after photo — when OFF, pauses after photo for manual confirmation */
  autoCompare: true,

  // ---- Auto-course (自动刷课) ----
  /** Enable auto-course processor — auto-plays course videos and monitors progress */
  autoCourse: false,
  /** Study limit mode: 'none' | 'lessons' | 'minutes' | 'node' */
  studyLimitMode: 'none',
  /** Target lessons per run when studyLimitMode === 'lessons' */
  studyLimitLessons: STUDY_LIMIT_CONFIG.DEFAULT_LESSONS,
  /** Target duration (minutes) per run when studyLimitMode === 'minutes' */
  studyLimitMinutes: STUDY_LIMIT_CONFIG.DEFAULT_MINUTES,
  /** Target course node key when studyLimitMode === 'node' ('chapter:...' or 'lesson:...') */
  studyLimitNodeKey: '',
  /** Course ID that studyLimitNodeKey belongs to (prevents cross-course false stop) */
  studyLimitNodeCourseId: '',
  /** Cached display label for the selected target node (shown before React course tree loads) */
  studyLimitNodeLabel: '',
  /** Daily maximum lessons quota shown in push notifications and optional auto-stop */
  dailyLessonLimit: DAILY_QUOTA_CONFIG.DEFAULT_MAX_LESSONS,
  /** Automatically pause video and stop autoCourse once today's completed lessons reach dailyLessonLimit */
  dailyLessonAutoStop: true,
  /** Prevent the site from detecting tab-switch / window minimization */
  disableVisibilityCheck: false,

  // ---- Remote monitoring & notifications (远程监控与推送) ----
  /** Master toggle for remote heartbeats and push notifications */
  remoteMonitorEnabled: false,
  /** Operating mode: 'direct' (browser push only) | 'worker' (Cloudflare Worker relay + dashboard) */
  remoteMode: 'direct',
  /** Cloudflare Worker base URL for status dashboard, offline alerts, and CORS-free webhook relay */
  remoteEndpoint: '',
  /** Optional Worker MONITOR_TOKEN for authenticated API calls */
  remoteToken: '',
  /** Human-readable device label displayed in alerts and dashboard */
  remoteDeviceName: '',
  /** Push channel: 'none'|'bark'|'telegram'|'feishu'|'dingtalk'|'wecom'|'serverchan'|'webhook' */
  remoteNotifyChannel: 'none',
  /** Channel target URL / SendKey / Telegram Bot Token */
  remoteNotifyUrl: '',
  /** Extra parameter: Telegram Chat ID, or optional DingTalk/Feishu signing secret */
  remoteNotifyExtra: '',
  /** Alert when reaching study limit or target node */
  remoteAlertLimitReached: true,
  /** Alert when face verification retries exhaust / need manual intervention */
  remoteAlertFaceFailure: true,
  /** Alert when video stalls, fails to auto-resume, or tab goes offline */
  remoteAlertVideoStuck: true,
  /** Notify each time a lesson finishes */
  remoteAlertLessonDone: true,
  /** Periodic progress report interval in minutes (0 = disabled) */
  remoteReportIntervalMin: REMOTE_MONITOR_CONFIG.DEFAULT_REPORT_INTERVAL_MIN,
  /** Minutes without heartbeat before Worker triggers an offline alert */
  remoteOfflineThresholdMin: REMOTE_MONITOR_CONFIG.DEFAULT_OFFLINE_THRESHOLD_MIN,

  // ---- Image pool ----
  /** Enable weighted random selection based on per-image quality stats */
  dynamicWeight: true,
};

// ---------------------------------------------------------------------------
// State & listeners
// ---------------------------------------------------------------------------

/** @type {{ [key: string]: Array<(val: any) => void> }} */
const listeners = {};

/** Runtime state (defaults merged with persisted values after init). */
const state = { ...DEFAULTS };

/** Whether the persisted state has been loaded. */
let loaded = false;

/**
 * Load persisted settings from storage and merge over defaults.
 * Called once during initialization; safe to call multiple times (idempotent).
 */
export async function loadSettings() {
  if (loaded) return;

  try {
    const raw = await getStorageAdapter().get(SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        // Only merge keys that exist in DEFAULTS — ignore unknown/stale keys
        for (const key of Object.keys(DEFAULTS)) {
          if (key in parsed && typeof parsed[key] === typeof DEFAULTS[key]) {
            state[key] = parsed[key];
          }
        }
        // Backward-compat: legacy configs with a Worker endpoint but no remoteMode
        // should default to 'worker' mode so existing setups keep working seamlessly.
        if (!('remoteMode' in parsed) && String(state.remoteEndpoint || '').trim()) {
          state.remoteMode = 'worker';
        }
        if (state.remoteMode !== 'direct' && state.remoteMode !== 'worker') {
          state.remoteMode = String(state.remoteEndpoint || '').trim() ? 'worker' : 'direct';
        }
        debug('Settings: loaded from storage');
      }
    }
  } catch (e) {
    warn('Settings: failed to load from storage, using defaults:', e);
  }

  loaded = true;
  const limitInfo = state.studyLimitMode === 'node'
    ? `node(${state.studyLimitNodeLabel || state.studyLimitNodeKey || '未选'})`
    : `${state.studyLimitMode}(${state.studyLimitLessons}课/${state.studyLimitMinutes}分)`;
  info(`Settings ready: faceAutoClick=${state.faceAutoClick}, videoReplace=${state.videoReplace}, autoCompare=${state.autoCompare}, autoCourse=${state.autoCourse}, studyLimit=${limitInfo}, disableVisibilityCheck=${state.disableVisibilityCheck}, dynamicWeight=${state.dynamicWeight}`);
}

/**
 * Persist the current state to storage (best-effort).
 */
async function saveSettings() {
  try {
    await getStorageAdapter().set(SETTINGS_KEY, JSON.stringify(state));
  } catch (e) {
    warn('Settings: failed to persist:', e);
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Get the value of a setting.
 *
 * When settings have been loaded (the normal case after DOMContentLoaded)
 * the in-memory state is returned.  Before that — during the document-start
 * window when interceptors are already installed but loadSettings() hasn't
 * run yet — a synchronous localStorage read is attempted so that persisted
 * preferences are honoured from the very first intercepted call.
 *
 * @template T
 * @param {string} key
 * @param {T} [fallback]
 * @returns {T}
 */
export function getSetting(key, fallback) {
  // Fast path: settings already loaded
  if (loaded) {
    return key in state ? state[key] : fallback;
  }

  // Pre-init path: try a synchronous localStorage peek so interceptors
  // that fire before DOMContentLoaded (e.g. video-interceptor) see the
  // user's actual preference instead of the hard-coded default.
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object'
          && key in parsed
          && typeof parsed[key] === typeof DEFAULTS[key]) {
        return parsed[key];
      }
    }
  } catch (_) { /* localStorage unavailable or corrupt — use fallback */ }

  return fallback;
}

/**
 * Set a setting value, persist it, and notify listeners.
 * @param {string} key
 * @param {*} value
 */
export function setSetting(key, value) {
  const old = state[key];
  if (old === value) return;
  state[key] = value;

  // Fire-and-forget persistence — never block the UI
  saveSettings();

  if (listeners[key]) {
    listeners[key].forEach((fn) => { try { fn(value); } catch (_) { /* noop */ } });
  }
}

/**
 * Register a listener for changes to a setting.
 * @param {string} key
 * @param {(val: any) => void} fn
 * @returns {() => void} Unsubscribe function
 */
export function onChange(key, fn) {
  if (!listeners[key]) listeners[key] = [];
  listeners[key].push(fn);
  return () => {
    listeners[key] = listeners[key].filter((f) => f !== fn);
  };
}

/**
 * Check whether face auto-click is enabled.
 * Convenience aggregator — used by the auto-processor to decide whether to run.
 * @returns {boolean}
 */
export function isFaceAutoActive() {
  return state.faceAutoClick;
}