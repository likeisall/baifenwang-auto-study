/**
 * @file Core configuration constants for baifenwang-auto-study.
 *
 * Domain-specific configs are in config/pool.js and config/media.js.
 */

// Script metadata
export const SCRIPT_NAME = '百分网自动刷课助手';
export const SCRIPT_VERSION = '1.6.1';
export const GITHUB_REPO = 'likeisall/baifenwang-auto-study';
export const GITHUB_URL = `https://github.com/${GITHUB_REPO}`;
export const GREASYFORK_URL = '';
export const UPDATE_API_URL = '';
export const RAW_SCRIPT_URL = `https://raw.githubusercontent.com/${GITHUB_REPO}/master/dist/baifenwang-auto-study.user.js`;

// Log level
export const LOG_LEVEL = {
  DEBUG: 0,
  INFO: 1,
  WARN: 2,
  ERROR: 3,
};

// Current log level (change to LOG_LEVEL.DEBUG for verbose output)
export const CURRENT_LOG_LEVEL = LOG_LEVEL.INFO;

// Settings storage key (shared across GM, localStorage, and in-memory backends)
export const SETTINGS_KEY = 'bfw_settings';

// Progress tracker storage key
export const PROGRESS_TRACKER_KEY = 'bfw_progress';

// Study limit runtime state storage key (persists across page reloads)
export const STUDY_LIMIT_STATE_KEY = 'bfw_study_limit_state';

// Daily lesson quota storage key (persists per calendar day YYYY-MM-DD)
export const DAILY_QUOTA_STATE_KEY = 'bfw_daily_lesson_quota';

// Daily lesson quota (每日刷课上限) defaults and bounds
export const DAILY_QUOTA_CONFIG = {
  /** Default daily maximum lessons (Baifenwang platform daily cap is 8) */
  DEFAULT_MAX_LESSONS: 8,
  MIN_MAX_LESSONS: 1,
  MAX_MAX_LESSONS: 99,
};

// Study limit (单次刷课限额) defaults and bounds
export const STUDY_LIMIT_CONFIG = {
  /** Default lesson count limit */
  DEFAULT_LESSONS: 3,
  MIN_LESSONS: 1,
  MAX_LESSONS: 999,
  /** Default duration limit in minutes */
  DEFAULT_MINUTES: 30,
  MIN_MINUTES: 1,
  MAX_MINUTES: 1440,
  /** Quick preset buttons in UI */
  LESSON_PRESETS: [1, 3, 5, 10],
  MINUTE_PRESETS: [15, 30, 60, 120],
  /** Max age (ms) to resume a persisted limit run across page reloads */
  RESUME_MAX_AGE_MS: 4 * 60 * 60 * 1000,
  /** Max reload gap (seconds) credited to elapsed time on page reload */
  REFRESH_GAP_CAP_S: 300,
  /** Max single tick delta (seconds) to guard against OS sleep jumps */
  TICK_MAX_DELTA_S: 60,
  /** How often to persist elapsed seconds during timed runs (ms) */
  PERSIST_INTERVAL_MS: 5000,
};

// Remote monitor device ID storage key
export const REMOTE_DEVICE_ID_KEY = 'bfw_remote_device_id';

// Remote monitoring & push notification defaults and bounds
export const REMOTE_MONITOR_CONFIG = {
  /** Heartbeat upload interval to Cloudflare Worker (ms) */
  HEARTBEAT_INTERVAL_MS: 5 * 60 * 1000,
  /** Minimum interval between triggered heartbeats (ms) */
  HEARTBEAT_MIN_GAP_MS: 10 * 1000,
  /** Seconds without video currentTime advancing before firing stuck alert */
  STUCK_NO_PROGRESS_S: 180,
  /** Cooldown between duplicate alerts of the same event type (ms) */
  EVENT_COOLDOWN_MS: 120 * 1000,
  /** Default periodic progress report interval in minutes (0 = disabled) */
  DEFAULT_REPORT_INTERVAL_MIN: 30,
  MIN_REPORT_INTERVAL_MIN: 0,
  MAX_REPORT_INTERVAL_MIN: 240,
  /** Default Worker offline alert threshold in minutes */
  DEFAULT_OFFLINE_THRESHOLD_MIN: 15,
  MIN_OFFLINE_THRESHOLD_MIN: 12,
  MAX_OFFLINE_THRESHOLD_MIN: 60,
  /** Max recent log lines included in heartbeat payload */
  MAX_LOG_LINES: 20,
  /** Request timeout for remote push/heartbeat calls (ms) */
  REQUEST_TIMEOUT_MS: 12000,
};

// Progress tracker behavior thresholds
export const PROGRESS_TRACKER_CONFIG = {
  /** Sessions shorter than this (seconds) with 0 lessons completed are discarded on end. */
  MIN_SESSION_DURATION_S: 30,
  /** Unfinished sessions older than this (ms) are not resumed — treated as abandoned. */
  RESUME_MAX_AGE_MS: 4 * 60 * 60 * 1000,  // 4 hours
};

// Import / export constants
export const IMPORT_EXPORT_CONFIG = {
  /** Current backup format version. Increment when the ZIP layout changes. */
  FORMAT_VERSION: 1,
  /** Estimated average cropped JPEG size for file-size prediction (bytes). */
  EST_CROPPED_JPEG_SIZE: 50 * 1024,   // 50 KB
  /** Estimated average original JPEG size for file-size prediction (bytes). */
  EST_ORIG_JPEG_SIZE: 100 * 1024,     // 100 KB
  /** Per-image JSON overhead in pool-meta.json + pool-stats.json (bytes). */
  EST_PER_IMAGE_JSON: 400,
};

// Retry settings for auto-processor
export const AUTO_CONFIG = {
  /** Delay before initial sequence kickoff (ms) */
  CLICK_DELAY_MS: 300,
  /** Delay after clicking "open camera" before trying the photo button (ms) */
  CAMERA_OPEN_DELAY_MS: 1500,
  /** Delay after clicking "take photo" before trying the compare button (ms) */
  PHOTO_DELAY_MS: 1000,
  /** Max retries when compare button is not yet in the DOM */
  MAX_COMPARE_RETRIES: 5,
  /** Retry interval for compare button polling (ms) */
  COMPARE_RETRY_DELAY_MS: 400,
  /** Max consecutive retry cycles per round before entering long cooldown */
  RETRY_MAX_ATTEMPTS: 3,
  /** Max automatic cooldown recovery rounds before pausing for manual intervention */
  RETRY_MAX_ROUNDS: 4,
  /** Long cooldown duration (ms) between rounds when a round exhausts retries (3 min) */
  ROUND_COOLDOWN_MS: 3 * 60 * 1000,
  /** Immediate long cooldown duration (ms) when a platform rate-limit notice is detected (3 min) */
  RATE_LIMIT_COOLDOWN_MS: 3 * 60 * 1000,
  /** Base delay for exponential backoff on retry button (ms) */
  RETRY_BASE_DELAY_MS: 10000,
  /** Maximum backoff delay cap for retry button (ms) */
  RETRY_MAX_DELAY_MS: 35000,
  /** Minimum wait after clicking "开始对比" before handleCompareFailRecovery
   *  may fire.  The server needs time to respond; without this cooldown any
   *  DOM mutation during the server round-trip is misidentified as a failure
   *  because the page still shows both "重新拍照" and "开始对比" buttons.
   *
   *  Fixed per attempt — server response time doesn't change between retries.
   *  COMPARE_RETRY_GAPS_MS handles pacing between attempts; this only covers
   *  the ambiguous "still waiting or already rejected?" window. */
  COMPARE_COOLDOWN_MS: 10000,
  /** Extra wait (ms) when the compare button is still disabled/loading */
  LOADING_WAIT_EXTENSION_MS: 4000,
  /** Max total wait (ms) while compare button remains busy/loading before treating as failed */
  LOADING_MAX_WAIT_MS: 30000,
  /** Explicit per-attempt pacing gaps (ms) within one round: 10s → 20s → 35s */
  COMPARE_RETRY_GAPS_MS: [10000, 20000, 35000],
  /** Base retry gap fallback (ms) */
  COMPARE_RETRY_GAP_BASE_MS: 10000,
  /** Maximum retry gap cap (ms) */
  COMPARE_RETRY_GAP_MAX_MS: 35000,
  /** Delay after clicking retry button before camera-open click (ms).
   *  Used by onRetry() as a bridge between retry and the normal pipeline. */
  RETRY_CAMERA_DELAY_MS: 800,
};

// Auto-course (自动刷课) configuration
export const COURSE_CONFIG = {
  /** Delay before clicking the play button after page load (ms) */
  PLAY_CLICK_DELAY_MS: 1000,
  /** Max retries for finding and clicking the play button */
  PLAY_MAX_RETRIES: 10,
  /** Retry interval for play button polling (ms) */
  PLAY_RETRY_DELAY_MS: 500,
  /** How often to update the progress display (ms) */
  PROGRESS_UPDATE_INTERVAL_MS: 3000,
  /** Seconds of paused playback before auto-resuming */
  STUCK_THRESHOLD_S: 30,
  /** Max auto-resume attempts before giving up */
  MAX_RESUME_ATTEMPTS: 3,
  /** Resume attempt cooldown (ms) */
  RESUME_COOLDOWN_MS: 5000,
  /** Seconds without currentTime advancing while unpaused before stage-1 nudge */
  STALL_NUDGE_THRESHOLD_S: 25,
  /** Seconds without currentTime advancing before stage-2 stream reload */
  STALL_RELOAD_STREAM_S: 55,
  /** Seconds without currentTime advancing before stage-3 page reload (clears dead cache) */
  STALL_PAGE_RELOAD_S: 105,
  /** Max automatic page reloads within STALL_RELOAD_WINDOW_MS (anti-loop guard) */
  STALL_MAX_PAGE_RELOADS: 3,
  /** Time window (ms) for counting automatic stall page reloads */
  STALL_RELOAD_WINDOW_MS: 10 * 60 * 1000,
  /** Delay (ms) after video ended to re-check React completion status */
  ENDED_SYNC_RECHECK_MS: 2500,
};

// ---------------------------------------------------------------------------
// Delay jitter — prevents bot-detection via fixed-interval timing analysis.
// Human reaction times have a coefficient of variation (CV) in the 0.3–0.8
// range; fixed delays are CV=0.  Apply jitter at every usage site so the
// timing fingerprint becomes unpredictable.
// ---------------------------------------------------------------------------

/**
 * Apply symmetric random jitter to a base delay.
 * Returns `baseMs * (1 ± factor)` — the delay can be SHORTER or LONGER.
 * Suitable for click delays, polling intervals, and general wait times.
 *
 * @param {number} baseMs - base delay in milliseconds
 * @param {number} [factor=0.3] - jitter range (0.3 = ±30%)
 * @returns {number} jittered delay (always ≥ 1ms)
 */
export function jitterMs(baseMs, factor = 0.3) {
  const f = Math.min(Math.max(factor, 0), 1);
  return Math.max(1, Math.round(baseMs * (1 + (Math.random() - 0.5) * 2 * f)));
}

/**
 * Apply asymmetric jitter — delay is ONLY lengthened, never shortened.
 * Suitable for cooldowns, thresholds, and minimum-wait guards where
 * going below the base value risks a false positive (e.g. mistaking
 * a slow server response for a comparison failure).
 *
 * @param {number} baseMs - floor delay in milliseconds
 * @param {number} [factor=0.3] - maximum increase relative to baseMs
 * @returns {number} jittered delay in [baseMs, baseMs × (1 + factor)]
 */
export function jitterMsFloor(baseMs, factor = 0.3) {
  const f = Math.min(Math.max(factor, 0), 1);
  return Math.round(baseMs * (1 + Math.random() * f));
}

// Re-export domain configs for backward compatibility
export {
  IMAGE_POOL_CONFIG,
  FACE_DETECT_CONFIG,
  CROP_EDITOR_CONFIG,
} from './config/pool.js';

export {
  VIDEO_REPLACE_CONFIG,
  VIDEO_CAPTURE_SELECTORS,
  VIDEO_OVERLAY_SELECTORS,
} from './config/media.js';
