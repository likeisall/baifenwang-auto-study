/**
 * @file Study limit tracker — manages per-run lesson count or duration limits.
 *
 * Persists the active run state across page reloads (e.g. course transitions)
 * so the user's "study N lessons" or "study M minutes" budget survives reloads.
 * Resets automatically when the target is reached or when autoCourse is turned off.
 */

import { STUDY_LIMIT_STATE_KEY, STUDY_LIMIT_CONFIG } from '../config.js';
import { debug, warn } from './logger.js';

/**
 * @typedef {'none'|'lessons'|'minutes'} StudyLimitMode
 *
 * @typedef {Object} StudyLimitState
 * @property {boolean} active
 * @property {'lessons'|'minutes'} mode
 * @property {number} target - Target lesson count or target seconds
 * @property {number} completedLessons
 * @property {number} elapsedSeconds
 * @property {number} startedAt
 * @property {number} lastTickAt
 */

/** @type {StudyLimitState|null} */
let _state = null;

/** Last time `_state` was flushed to localStorage. */
let _lastPersistAt = 0;

// ---------------------------------------------------------------------------
// Validation & formatting helpers
// ---------------------------------------------------------------------------

/**
 * Clamp and normalize a numeric limit value.
 * @param {'lessons'|'minutes'} mode
 * @param {*} raw
 * @returns {number}
 */
export function normalizeLimitValue(mode, raw) {
  const num = Number(raw);
  if (mode === 'lessons') {
    if (!Number.isFinite(num)) return STUDY_LIMIT_CONFIG.DEFAULT_LESSONS;
    return Math.min(
      STUDY_LIMIT_CONFIG.MAX_LESSONS,
      Math.max(STUDY_LIMIT_CONFIG.MIN_LESSONS, Math.round(num)),
    );
  }
  if (!Number.isFinite(num)) return STUDY_LIMIT_CONFIG.DEFAULT_MINUTES;
  return Math.min(
    STUDY_LIMIT_CONFIG.MAX_MINUTES,
    Math.max(STUDY_LIMIT_CONFIG.MIN_MINUTES, Math.round(num)),
  );
}

/**
 * Format seconds as MM:SS or H:MM:SS.
 * @param {number} totalSeconds
 * @returns {string}
 */
export function formatCountdown(totalSeconds) {
  const secs = Math.max(0, Math.ceil(totalSeconds));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

// ---------------------------------------------------------------------------
// Persistence (sync localStorage for reliable cross-reload & beforeunload)
// ---------------------------------------------------------------------------

function readPersistedState() {
  try {
    const raw = localStorage.getItem(STUDY_LIMIT_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.active) return null;
    if (parsed.mode !== 'lessons' && parsed.mode !== 'minutes') return null;
    if (typeof parsed.target !== 'number' || !Number.isFinite(parsed.target) || parsed.target <= 0) return null;
    return {
      active: true,
      mode: parsed.mode,
      target: parsed.target,
      completedLessons: Number.isFinite(parsed.completedLessons) && parsed.completedLessons >= 0 ? parsed.completedLessons : 0,
      elapsedSeconds: Number.isFinite(parsed.elapsedSeconds) && parsed.elapsedSeconds >= 0 ? parsed.elapsedSeconds : 0,
      startedAt: Number.isFinite(parsed.startedAt) ? parsed.startedAt : Date.now(),
      lastTickAt: Number.isFinite(parsed.lastTickAt) ? parsed.lastTickAt : Date.now(),
    };
  } catch (e) {
    warn('StudyLimit: failed to read persisted state:', e);
    return null;
  }
}

function writePersistedState(state) {
  try {
    if (!state) {
      localStorage.removeItem(STUDY_LIMIT_STATE_KEY);
    } else {
      localStorage.setItem(STUDY_LIMIT_STATE_KEY, JSON.stringify(state));
    }
    _lastPersistAt = Date.now();
  } catch (e) {
    warn('StudyLimit: failed to persist state:', e);
  }
}

// ---------------------------------------------------------------------------
// Core state transitions
// ---------------------------------------------------------------------------

function toTargetUnits(mode, limitValue) {
  const clean = normalizeLimitValue(mode, limitValue);
  return mode === 'minutes' ? clean * 60 : clean;
}

function isReached(state) {
  if (!state || !state.active) return false;
  if (state.mode === 'lessons') {
    return state.completedLessons >= state.target;
  }
  return state.elapsedSeconds >= state.target;
}

/**
 * Start a new limit run or resume an unfinished persisted run of the same mode.
 *
 * @param {StudyLimitMode} mode
 * @param {number} limitValue - Lesson count (if 'lessons') or minutes (if 'minutes')
 * @param {number} [now=Date.now()]
 * @returns {{ state: StudyLimitState|null, resumed: boolean, reached: boolean }}
 */
export function initOrResumeLimit(mode, limitValue, now = Date.now()) {
  if (mode !== 'lessons' && mode !== 'minutes') {
    resetLimitState();
    return { state: null, resumed: false, reached: false };
  }

  const target = toTargetUnits(mode, limitValue);
  const existing = _state || readPersistedState();

  if (existing && existing.active && existing.mode === mode) {
    const ageMs = now - existing.lastTickAt;
    if (ageMs >= 0 && ageMs <= STUDY_LIMIT_CONFIG.RESUME_MAX_AGE_MS) {
      // Do NOT credit reload/offline gap time to elapsedSeconds — only real
      // active playback time should count toward the duration budget.
      const next = { ...existing, target, lastTickAt: now };
      _state = next;
      writePersistedState(_state);
      debug(`StudyLimit: resumed ${mode} run (progress=${mode === 'lessons' ? next.completedLessons : Math.round(next.elapsedSeconds)}/${target})`);
      return { state: _state, resumed: true, reached: isReached(_state) };
    }
  }

  _state = {
    active: true,
    mode,
    target,
    completedLessons: 0,
    elapsedSeconds: 0,
    startedAt: now,
    lastTickAt: now,
  };
  writePersistedState(_state);
  debug(`StudyLimit: started new ${mode} run (target=${target})`);
  return { state: _state, resumed: false, reached: false };
}

/**
 * Advance elapsed time for a duration-limited run.
 *
 * When `isActivelyPlaying` is false (video paused, buffering/stalled, or
 * blocked by face verification), `lastTickAt` still advances so the idle gap
 * is discarded rather than credited later, while `elapsedSeconds` stays frozen.
 *
 * @param {number} [now=Date.now()]
 * @param {boolean} [isActivelyPlaying=true]
 * @returns {{ reached: boolean, state: StudyLimitState|null, credited: boolean }}
 */
export function tickLimitTime(now = Date.now(), isActivelyPlaying = true) {
  if (!_state || !_state.active || _state.mode !== 'minutes') {
    return { reached: false, state: _state, credited: false };
  }

  const rawDeltaSec = (now - _state.lastTickAt) / 1000;
  const deltaSec = Math.min(Math.max(0, rawDeltaSec), STUDY_LIMIT_CONFIG.TICK_MAX_DELTA_S);
  _state.lastTickAt = now;

  if (!isActivelyPlaying) {
    return { reached: false, state: _state, credited: false };
  }

  _state.elapsedSeconds += deltaSec;

  const reached = isReached(_state);
  if (reached || now - _lastPersistAt >= STUDY_LIMIT_CONFIG.PERSIST_INTERVAL_MS) {
    writePersistedState(_state);
  }

  return { reached, state: _state, credited: deltaSec > 0 };
}

/**
 * Record one or more completed lessons for a lesson-limited run.
 *
 * @param {number} [count=1]
 * @returns {{ reached: boolean, state: StudyLimitState|null }}
 */
export function recordCompletedLessons(count = 1) {
  if (!_state || !_state.active || _state.mode !== 'lessons' || count <= 0) {
    return { reached: false, state: _state };
  }

  _state.completedLessons += count;
  _state.lastTickAt = Date.now();
  writePersistedState(_state);

  return { reached: isReached(_state), state: _state };
}

/**
 * Update limit mode or target value while potentially running.
 *
 * @param {StudyLimitMode} mode
 * @param {number} limitValue
 * @param {boolean} autoCourseEnabled
 * @param {number} [now=Date.now()]
 * @returns {{ state: StudyLimitState|null, reached: boolean }}
 */
export function updateLimitConfig(mode, limitValue, autoCourseEnabled, now = Date.now()) {
  if (!autoCourseEnabled || (mode !== 'lessons' && mode !== 'minutes')) {
    resetLimitState();
    return { state: null, reached: false };
  }

  const target = toTargetUnits(mode, limitValue);

  // Switching mode restarts from 0
  if (!_state || !_state.active || _state.mode !== mode) {
    _state = {
      active: true,
      mode,
      target,
      completedLessons: 0,
      elapsedSeconds: 0,
      startedAt: now,
      lastTickAt: now,
    };
    writePersistedState(_state);
    return { state: _state, reached: false };
  }

  // Same mode — preserve accumulated progress and update target
  _state.target = target;
  _state.lastTickAt = now;
  writePersistedState(_state);
  return { state: _state, reached: isReached(_state) };
}

/**
 * Clear active and persisted limit state.
 */
export function resetLimitState() {
  _state = null;
  writePersistedState(null);
}

/**
 * Synchronously flush active timed run state before page unload.
 * Only refreshes `lastTickAt` (does NOT credit unverified wall-clock time).
 */
export function flushLimitStateSync() {
  if (!_state || !_state.active) return;
  _state.lastTickAt = Date.now();
  writePersistedState(_state);
}

/**
 * Return current active runtime state (or null).
 * @returns {StudyLimitState|null}
 */
export function getActiveLimitState() {
  return _state;
}

/**
 * Build a UI-friendly snapshot of the current limit status.
 *
 * @param {StudyLimitMode} mode
 * @param {number} lessonsTarget
 * @param {number} minutesTarget
 * @param {boolean} autoCourseEnabled
 * @param {string|null} [reachedSummary=null] - Non-null right after auto-stopping on target
 * @param {string|null} [timerPausedHint=null] - Non-null when duration timer is frozen due to pause/buffer/face modal
 * @returns {{
 *   mode: StudyLimitMode,
 *   active: boolean,
 *   reached: boolean,
 *   pct: number,
 *   label: string,
 *   detail: string,
 *   canReset: boolean,
 * }}
 */
export function buildLimitSnapshot(
  mode,
  lessonsTarget,
  minutesTarget,
  autoCourseEnabled,
  reachedSummary = null,
  timerPausedHint = null,
) {
  if (reachedSummary) {
    return {
      mode,
      active: false,
      reached: true,
      pct: 100,
      label: reachedSummary,
      detail: '已暂停视频并关闭自动刷课（过人脸设置已保留）',
      canReset: false,
    };
  }

  if (mode === 'none') {
    return {
      mode: 'none',
      active: false,
      reached: false,
      pct: 0,
      label: '',
      detail: '',
      canReset: false,
    };
  }

  const cleanLessons = normalizeLimitValue('lessons', lessonsTarget);
  const cleanMinutes = normalizeLimitValue('minutes', minutesTarget);

  if (!autoCourseEnabled || !_state || !_state.active || _state.mode !== mode) {
    const goalText = mode === 'lessons' ? `${cleanLessons} 节课` : `${cleanMinutes} 分钟`;
    return {
      mode,
      active: false,
      reached: false,
      pct: 0,
      label: `目标 ${goalText}`,
      detail: '开启「自动刷课」后开始计时/计数',
      canReset: false,
    };
  }

  if (mode === 'lessons') {
    const done = _state.completedLessons;
    const target = _state.target;
    const remain = Math.max(0, target - done);
    const pct = Math.min(100, Math.round((done / Math.max(target, 1)) * 100));
    return {
      mode,
      active: true,
      reached: false,
      pct,
      label: `已刷 ${done} / ${target} 节`,
      detail: remain > 0 ? `剩余 ${remain} 节（以百分网 100% 进度为准）` : '即将停止',
      canReset: done > 0,
    };
  }

  const elapsed = _state.elapsedSeconds;
  const targetSec = _state.target;
  const remainSec = Math.max(0, targetSec - elapsed);
  const pct = Math.min(100, Math.round((elapsed / Math.max(targetSec, 1)) * 100));
  const label = timerPausedHint
    ? `剩余 ${formatCountdown(remainSec)}（已暂停计时）`
    : `剩余 ${formatCountdown(remainSec)}`;
  const detail = timerPausedHint
    ? `${timerPausedHint} · 已有效学习 ${formatCountdown(elapsed)}`
    : `已有效学习 ${formatCountdown(elapsed)} / ${Math.round(targetSec / 60)} 分钟`;
  return {
    mode,
    active: true,
    reached: false,
    pct,
    label,
    detail,
    canReset: elapsed >= 1,
  };
}
