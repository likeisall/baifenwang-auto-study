/**
 * @file Daily lesson quota tracker — tracks lessons completed per calendar day
 * against the configurable daily cap (default 8 lessons/day on Baifenwang).
 *
 * Persists state synchronously in localStorage keyed by local YYYY-MM-DD so it
 * survives page reloads, course transitions, and browser restarts, and resets
 * automatically at local midnight (00:00).
 */

import { DAILY_QUOTA_STATE_KEY, DAILY_QUOTA_CONFIG } from '../config.js';
import { getSetting, onChange } from '../settings.js';
import { getTodayStats } from './progress-tracker.js';
import { warn } from './logger.js';

/**
 * @typedef {Object} DailyQuotaState
 * @property {string} date - Local calendar date (YYYY-MM-DD)
 * @property {number} completed - Lessons completed today
 * @property {number} updatedAt - Timestamp of last update
 *
 * @typedef {Object} DailyQuotaSnapshot
 * @property {string} date
 * @property {number} completed
 * @property {number} limit
 * @property {number} remaining
 * @property {boolean} reached
 * @property {boolean} autoStop
 * @property {number} pct
 */

/** @type {DailyQuotaState|null} */
let _state = null;

/** @type {Array<(snapshot: DailyQuotaSnapshot) => void>} */
const listeners = [];

/**
 * Format a timestamp as local YYYY-MM-DD.
 * @param {number} [now=Date.now()]
 * @returns {string}
 */
export function getTodayDateKey(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Clamp and normalize the daily lesson limit.
 * @param {*} raw
 * @returns {number}
 */
export function normalizeDailyLimit(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return DAILY_QUOTA_CONFIG.DEFAULT_MAX_LESSONS;
  return Math.min(
    DAILY_QUOTA_CONFIG.MAX_MAX_LESSONS,
    Math.max(DAILY_QUOTA_CONFIG.MIN_MAX_LESSONS, Math.round(num)),
  );
}

/**
 * Clamp and normalize a completed lesson count (used for manual calibration).
 * @param {*} raw
 * @returns {number}
 */
export function normalizeDailyCompleted(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 0;
  return Math.min(999, Math.max(0, Math.round(num)));
}

function readPersisted(today) {
  try {
    const raw = localStorage.getItem(DAILY_QUOTA_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.date !== today) return null;
    return {
      date: today,
      completed: normalizeDailyCompleted(parsed.completed),
      updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : Date.now(),
    };
  } catch (e) {
    warn('DailyQuota: failed to read persisted state:', e);
    return null;
  }
}

function writePersisted(state) {
  try {
    localStorage.setItem(DAILY_QUOTA_STATE_KEY, JSON.stringify(state));
  } catch (e) {
    warn('DailyQuota: failed to persist state:', e);
  }
}

/**
 * Ensure `_state` matches today's local date, auto-resetting at midnight and
 * seeding from completed sessions already recorded today on first initialization.
 * @param {number} [now=Date.now()]
 * @returns {DailyQuotaState}
 */
function ensureTodayState(now = Date.now()) {
  const today = getTodayDateKey(now);
  if (_state && _state.date === today) return _state;

  const persisted = readPersisted(today);
  if (persisted) {
    _state = persisted;
    return _state;
  }

  let seed = 0;
  try {
    const todayStats = getTodayStats();
    if (todayStats && Number.isFinite(todayStats.lessonsCompleted) && todayStats.lessonsCompleted > 0) {
      seed = normalizeDailyCompleted(todayStats.lessonsCompleted);
    }
  } catch { /* progress-tracker may not be initialized yet */ }

  _state = {
    date: today,
    completed: seed,
    updatedAt: now,
  };
  writePersisted(_state);
  return _state;
}

function buildSnapshot(state) {
  const limit = normalizeDailyLimit(
    getSetting('dailyLessonLimit', DAILY_QUOTA_CONFIG.DEFAULT_MAX_LESSONS),
  );
  const autoStop = Boolean(getSetting('dailyLessonAutoStop', true));
  const completed = normalizeDailyCompleted(state.completed);
  const remaining = Math.max(0, limit - completed);
  const reached = completed >= limit;
  const pct = Math.min(100, Math.round((completed / Math.max(limit, 1)) * 100));

  return {
    date: state.date,
    completed,
    limit,
    remaining,
    reached,
    autoStop,
    pct,
  };
}

function emitChange(now = Date.now()) {
  const snap = buildSnapshot(ensureTodayState(now));
  for (const fn of listeners) {
    try { fn(snap); } catch { /* noop */ }
  }
  return snap;
}

/**
 * Return the latest daily lesson quota snapshot (auto-resets at local midnight).
 * @param {number} [now=Date.now()]
 * @returns {DailyQuotaSnapshot}
 */
export function getDailyQuotaSnapshot(now = Date.now()) {
  return buildSnapshot(ensureTodayState(now));
}

/**
 * Increment today's completed lesson count and persist immediately.
 * @param {number} [count=1]
 * @param {number} [now=Date.now()]
 * @returns {DailyQuotaSnapshot}
 */
export function recordDailyCompletedLessons(count = 1, now = Date.now()) {
  const st = ensureTodayState(now);
  const delta = Math.max(0, Math.round(Number(count) || 0));
  if (delta > 0) {
    st.completed = normalizeDailyCompleted(st.completed + delta);
    st.updatedAt = now;
    writePersisted(st);
    return emitChange(now);
  }
  return buildSnapshot(st);
}

/**
 * Manually set/calibrate today's completed lesson count (e.g. if lessons were
 * already completed on another device or before installing the script).
 * @param {number} count
 * @param {number} [now=Date.now()]
 * @returns {DailyQuotaSnapshot}
 */
export function setDailyCompletedLessons(count, now = Date.now()) {
  const st = ensureTodayState(now);
  const next = normalizeDailyCompleted(count);
  if (st.completed === next) return buildSnapshot(st);
  st.completed = next;
  st.updatedAt = now;
  writePersisted(st);
  return emitChange(now);
}

/**
 * Format a full human-readable daily quota summary line for push notifications.
 * @param {DailyQuotaSnapshot|null} [quota]
 * @returns {string}
 */
export function formatDailyQuotaLine(quota = null) {
  const q = quota || getDailyQuotaSnapshot();
  const suffix = q.completed > q.limit
    ? '（已超今日上限）'
    : (q.reached ? '（今日已满）' : '');
  return `今日课时：已完成 ${q.completed}/${q.limit} 课时，还剩 ${q.remaining} 课时${suffix}`;
}

/**
 * Format a compact daily quota tag for notification titles / badges.
 * @param {DailyQuotaSnapshot|null} [quota]
 * @returns {string}
 */
export function formatDailyQuotaShort(quota = null) {
  const q = quota || getDailyQuotaSnapshot();
  return `今日 ${q.completed}/${q.limit}，剩 ${q.remaining}`;
}

/**
 * Subscribe to daily quota updates (lesson completion, manual calibration, or setting change).
 * @param {(snapshot: DailyQuotaSnapshot) => void} fn
 * @returns {() => void}
 */
export function onDailyQuotaChange(fn) {
  listeners.push(fn);
  return () => {
    const idx = listeners.indexOf(fn);
    if (idx >= 0) listeners.splice(idx, 1);
  };
}

onChange('dailyLessonLimit', () => emitChange());
onChange('dailyLessonAutoStop', () => emitChange());
