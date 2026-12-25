/**
 * @file Auto-course processor — course progress monitoring and automatic playback.
 *
 * Responsibilities:
 *   1. Read complete course tree from React component state (all chapters, lessons, status).
 *   2. Monitor video playback progress (always active).
 *   3. Auto-click the play button when autoCourse is enabled.
 *   4. Auto-resume paused videos that have been stuck for too long.
 *
 * Integration points:
 *   - Controlled via the UI settings panel toggle (key: `autoCourse`).
 *   - Emits log messages through ui/builder.js `appendLog()`.
 *   - Course data is read from React Fiber (not parsed from DOM).
 *
 * Expected flow:
 *   Page load → click play → video plays → ends → platform auto-navigates
 *   → face verification popup (handled by processor.js) → next course loads → repeat
 */

import { COURSE_CONFIG, STUDY_LIMIT_CONFIG, jitterMs, jitterMsFloor } from '../config.js';
import { getSetting, setSetting, onChange } from '../settings.js';
import { info, debug, warn } from '../utils/logger.js';
import { appendLog, setStatus, updateCourseProgress, updateStudyLimitUI, updateStudyLimitNodes } from '../ui/builder.js';
import { startSession, updateSession, endSession, getProgressData } from '../utils/progress-tracker.js';
import { resetNoRepeatState } from '../pool/image-pool.js';
import {
  initOrResumeLimit,
  tickLimitTime,
  recordCompletedLessons,
  updateLimitConfig,
  resetLimitState,
  flushLimitStateSync,
  buildLimitSnapshot,
  normalizeLimitValue,
  buildCourseCatalog,
  initOrResumeNodeLimit,
  updateNodeLimitConfig,
  evaluateNodeLimitOnProgress,
  evaluateNodeLimitOnVideoEnded,
  getActiveLimitState,
} from '../utils/study-limit.js';
import {
  getDailyQuotaSnapshot,
  recordDailyCompletedLessons,
  onDailyQuotaChange,
} from '../utils/daily-quota.js';
import {
  suspendFaceAutoForLimit,
  resumeFaceAutoFromLimit,
  isFaceModalVisible,
} from './processor.js';
import {
  startRemoteMonitor,
  stopRemoteMonitor,
  updateMonitorSnapshot,
  notifyLimitReached,
  notifyVideoStuck,
  notifyLessonCompleted,
  checkVideoStall,
} from '../utils/remote-monitor.js';

// ---------------------------------------------------------------------------
// DOM Selectors
// ---------------------------------------------------------------------------

const SELECTORS = {
  /** Play button overlay (appears on page load before video starts) */
  PLAY_BTN: '.playIcon___2PP65, .playIcon',
  /** Ant Design collapse container (root of the course directory) */
  COLLAPSE_CONTAINER: '.ant-collapse',
  /** Fallback container: list wrapper (hash class) */
  LIST_CONTAINER: '[class^="list___"]',
  /** Course directory list element for MutationObserver */
  LIST_OBSERVE: '.list___3GtHP, .list',
  /**
   * The sidebar marks the currently-playing lesson with a CSS-module
   * class `playIngName___<hash>`.  We use a prefix match to survive
   * hash changes across platform deployments.
   */
  PLAYING_NAME: '[class*="playIngName"]',
};

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** @type {boolean} Whether the course monitor is running */
let running = false;

/** @type {HTMLVideoElement|null} Cached video element reference */
let videoEl = null;

/** @type {MutationObserver|null} Observer for course directory changes */
let dirObserver = null;

/** @type {Element|null} The DOM element currently observed by dirObserver */
let dirObservedEl = null;

/** @type {number|null} setTimeout handle for periodic progress updates */
let progressInterval = null;

/** @type {number} setTimeout handle for play button retry */
let playRetryTimer = 0;

/** @type {number} setTimeout handle for stuck-video check */
let stuckTimer = 0;

/** @type {number} How many times we've tried to auto-resume */
let resumeAttempts = 0;

/** @type {Array|null} Cached reference to the React state array holding course data */
let cachedCourseData = null;

/** Cached DOM container for the React fiber hook (avoids repeated querySelector). */
let cachedFiberContainer = null;

/** Cached React fiber key on the container (avoids repeated Object.keys scan). */
let cachedFiberKey = null;

/** @type {string|null} Current session ID for progress tracking */
let currentSessionId = null;

/** @type {string|null} Current course ID being tracked */
let currentCourseId = null;

// ---- Study limit runtime helpers ----

/** @type {number} setInterval handle for 1-second timed-limit countdown */
let limitTimer = 0;

/** @type {string|null} Summary shown after a limit target is reached */
let lastLimitReachedSummary = null;

/** @type {boolean} Guard to avoid overwriting limit-reached status in onChange */
let stoppingByLimit = false;

/** @type {boolean} Guard to avoid re-entrant stop inside recordDailyCompletedLessons */
let handlingLessonDelta = false;

/** @type {number} Timestamp of last lesson counted via onVideoEnded fallback (when React unavailable) */
let lastEndedCountAt = 0;

/** @type {number|null} Last observed React completedLessons for currentCourseId */
let lastReactCompletedLessons = null;

/** @type {boolean} Whether the bfw:reset-study-limit listener is registered */
let resetLimitListenerBound = false;

/** @type {import('../utils/study-limit.js').CourseCatalog|null} Latest normalized course catalog */
let latestCourseCatalog = null;

/** Timestamp until which platform-initiated auto-next play() calls are suppressed after limit stop */
let postLimitStopUntil = 0;

/** Count of suppressed auto-next play() events in the current post-stop window */
let postLimitAutoPauseCount = 0;

/** Delayed re-check timer after video ended to verify Baifenwang server/React reached 100% */
let endedRecheckTimer = 0;

/** Effective playback & buffer-stall tracker */
let lastObservedPlayTime = -1;
let lastPlayTimeAdvancedAt = 0;
let stallRecoveryStage = 0; // 0 = healthy, 1 = nudged, 2 = reloaded stream, 3 = page reload attempted
let stallReloadLimitLogged = false;

const STALL_RELOAD_STORAGE_KEY = 'bfw_stall_reloads';

function resetStallTracker() {
  lastObservedPlayTime = -1;
  lastPlayTimeAdvancedAt = 0;
  stallRecoveryStage = 0;
  stallReloadLimitLogged = false;
}

/**
 * Determine whether the video is genuinely advancing playback right now.
 * Returns a human-readable `pausedReason` when duration timing should be frozen.
 *
 * @param {number} [now=Date.now()]
 * @returns {{ active: boolean, pausedReason: string|null }}
 */
function getActivePlaybackState(now = Date.now()) {
  if (isFaceModalVisible()) {
    return { active: false, pausedReason: '人脸验证中，计时已暂停' };
  }
  if (!videoEl || !document.contains(videoEl)) {
    return { active: false, pausedReason: '等待视频加载，计时已暂停' };
  }
  if (videoEl.ended) {
    return { active: false, pausedReason: '等待切课/同步进度，计时已暂停' };
  }
  if (videoEl.paused) {
    return { active: false, pausedReason: '视频已暂停，计时已暂停' };
  }
  if (videoEl.readyState < 2) {
    return { active: false, pausedReason: '视频缓冲中，计时已暂停' };
  }
  if (lastPlayTimeAdvancedAt === 0 || (now - lastPlayTimeAdvancedAt) > 5000) {
    return { active: false, pausedReason: '缓冲卡顿中，计时已暂停' };
  }
  return { active: true, pausedReason: null };
}

/**
 * Check whether an automatic page reload is allowed within the rate-limit window.
 * Prevents infinite reload loops if the network or site is down.
 * @param {number} [now=Date.now()]
 * @returns {boolean}
 */
function consumeStallPageReloadBudget(now = Date.now()) {
  try {
    const raw = sessionStorage.getItem(STALL_RELOAD_STORAGE_KEY);
    const prev = raw ? JSON.parse(raw) : [];
    const recent = Array.isArray(prev)
      ? prev.filter((ts) => typeof ts === 'number' && (now - ts) < COURSE_CONFIG.STALL_RELOAD_WINDOW_MS)
      : [];
    if (recent.length >= COURSE_CONFIG.STALL_MAX_PAGE_RELOADS) {
      return false;
    }
    recent.push(now);
    sessionStorage.setItem(STALL_RELOAD_STORAGE_KEY, JSON.stringify(recent));
    return true;
  } catch {
    return false;
  }
}

/**
 * Observe video `currentTime` and perform tiered recovery when the player is
 * unpaused (`paused === false`) yet frozen on browser cache / HLS buffering.
 *
 * Stage 1 (25s): micro-seek nudge + play()
 * Stage 2 (55s): reload <video> stream & restore position + play()
 * Stage 3 (105s): rate-limited page reload to clear dead player cache
 *
 * @param {{ currentTime: number, duration: number, paused: boolean, ended: boolean }} videoInfo
 * @param {number} [now=Date.now()]
 */
function checkBufferStallAndRecover(videoInfo, now = Date.now()) {
  if (!videoEl || !document.contains(videoEl) || videoInfo.duration <= 0 || videoInfo.ended) {
    resetStallTracker();
    return;
  }

  // Face verification modal or intentional pause is not a buffer stall
  if (isFaceModalVisible() || videoInfo.paused) {
    lastObservedPlayTime = videoInfo.currentTime;
    lastPlayTimeAdvancedAt = 0;
    stallRecoveryStage = 0;
    return;
  }

  // Video is genuinely advancing — mark healthy
  if (lastObservedPlayTime < 0) {
    lastObservedPlayTime = videoInfo.currentTime;
    lastPlayTimeAdvancedAt = now;
    stallRecoveryStage = 0;
    return;
  }

  if (Math.abs(videoInfo.currentTime - lastObservedPlayTime) >= 0.25) {
    lastObservedPlayTime = videoInfo.currentTime;
    lastPlayTimeAdvancedAt = now;
    stallRecoveryStage = 0;
    stallReloadLimitLogged = false;
    return;
  }

  if (lastPlayTimeAdvancedAt === 0) {
    lastPlayTimeAdvancedAt = now;
    return;
  }

  // Only perform active recovery when autoCourse is ON
  if (!running || !getSetting('autoCourse', false)) return;

  const stalledSec = (now - lastPlayTimeAdvancedAt) / 1000;

  if (stalledSec >= COURSE_CONFIG.STALL_PAGE_RELOAD_S && stallRecoveryStage < 3) {
    stallRecoveryStage = 3;
    if (consumeStallPageReloadBudget(now)) {
      warn(`Course: video buffer frozen for ${Math.round(stalledSec)}s — reloading page to clear cache`);
      appendLog(`视频缓存卡死 ${Math.round(stalledSec)} 秒无进度，正在自动刷新页面恢复`);
      try { flushLimitStateSync(); } catch { /* noop */ }
      window.location.reload();
    } else if (!stallReloadLimitLogged) {
      stallReloadLimitLogged = true;
      const msg = `视频持续卡死且自动刷新已达上限（10分钟内 ${COURSE_CONFIG.STALL_MAX_PAGE_RELOADS} 次），请检查网络或手动刷新`;
      warn('Course: stall auto-reload rate limit reached — manual intervention needed');
      appendLog(msg);
      notifyVideoStuck(msg);
    }
    return;
  }

  if (stalledSec >= COURSE_CONFIG.STALL_RELOAD_STREAM_S && stallRecoveryStage < 2) {
    stallRecoveryStage = 2;
    warn(`Course: video buffer frozen for ${Math.round(stalledSec)}s — reloading video stream`);
    appendLog(`视频缓冲卡顿 ${Math.round(stalledSec)} 秒无进度，正在重新加载视频流`);
    try {
      const resumeAt = videoEl.currentTime;
      videoEl.load();
      if (Number.isFinite(resumeAt) && resumeAt > 0) {
        videoEl.currentTime = Math.max(0, resumeAt - 1);
      }
      Promise.resolve(videoEl.play()).catch((e) => {
        warn('Course: stall stream-reload play() rejected:', e);
        tryClickPlay();
      });
    } catch (e) {
      warn('Course: stall stream-reload failed:', e);
      tryClickPlay();
    }
    return;
  }

  if (stalledSec >= COURSE_CONFIG.STALL_NUDGE_THRESHOLD_S && stallRecoveryStage < 1) {
    stallRecoveryStage = 1;
    warn(`Course: video buffer stalled for ${Math.round(stalledSec)}s — nudging playback`);
    appendLog(`检测到缓冲卡住 ${Math.round(stalledSec)} 秒（计时已暂停），尝试恢复播放`);
    try {
      if (videoEl.currentTime > 0.5) {
        videoEl.currentTime = Math.max(0, videoEl.currentTime - 0.5);
      }
      Promise.resolve(videoEl.play()).catch((e) => {
        warn('Course: stall nudge play() rejected:', e);
      });
    } catch (e) {
      warn('Course: stall nudge failed:', e);
    }
  }
}

function getConfiguredLimitTarget(mode) {
  return mode === 'lessons'
    ? normalizeLimitValue('lessons', getSetting('studyLimitLessons', STUDY_LIMIT_CONFIG.DEFAULT_LESSONS))
    : normalizeLimitValue('minutes', getSetting('studyLimitMinutes', STUDY_LIMIT_CONFIG.DEFAULT_MINUTES));
}

function getConfiguredNodeLimit() {
  const courseId = currentCourseId || latestCourseCatalog?.courseId || '';
  return {
    courseId,
    nodeKey: getSetting('studyLimitNodeKey', ''),
    nodeCourseId: getSetting('studyLimitNodeCourseId', ''),
    nodeLabel: getSetting('studyLimitNodeLabel', ''),
  };
}

/**
 * Build and cache the normalized course catalog for the current course.
 * @param {string} courseId
 * @returns {import('../utils/study-limit.js').CourseCatalog|null}
 */
function refreshCourseCatalog(courseId) {
  const rawChapters = getCourseData();
  const domLessonName = getPlayingLessonNameFromDOM();
  latestCourseCatalog = buildCourseCatalog(courseId, rawChapters, domLessonName);
  updateStudyLimitNodes(latestCourseCatalog);
  return latestCourseCatalog;
}

function pushStudyLimitUI(videoProgress = null, timerPausedHint = null) {
  const mode = getSetting('studyLimitMode', 'none');
  const lessonsTarget = getSetting('studyLimitLessons', STUDY_LIMIT_CONFIG.DEFAULT_LESSONS);
  const minutesTarget = getSetting('studyLimitMinutes', STUDY_LIMIT_CONFIG.DEFAULT_MINUTES);
  const autoCourseEnabled = getSetting('autoCourse', false);
  const nodeCfg = getConfiguredNodeLimit();
  const vidPct = videoProgress !== null ? videoProgress : getVideoInfo().progress;
  const hint = (mode === 'minutes' && autoCourseEnabled)
    ? (timerPausedHint !== null ? timerPausedHint : getActivePlaybackState().pausedReason)
    : null;
  const snapshot = buildLimitSnapshot(
    mode,
    lessonsTarget,
    minutesTarget,
    autoCourseEnabled,
    lastLimitReachedSummary,
    {
      ...nodeCfg,
      catalog: latestCourseCatalog,
      videoProgress: vidPct,
    },
    hint,
  );
  updateStudyLimitUI(snapshot);
  updateMonitorSnapshot({ limitSnapshot: snapshot });
}

function stopLimitTimer() {
  if (limitTimer) {
    clearInterval(limitTimer);
    limitTimer = 0;
  }
}

function startLimitTimerIfNeeded() {
  stopLimitTimer();
  const mode = getSetting('studyLimitMode', 'none');
  if (!running || !getSetting('autoCourse', false) || mode !== 'minutes') return;

  limitTimer = setInterval(() => {
    if (!running || !getSetting('autoCourse', false)) {
      stopLimitTimer();
      return;
    }
    const { active, pausedReason } = getActivePlaybackState();
    const { reached } = tickLimitTime(Date.now(), active);
    if (reached) {
      const targetMin = getConfiguredLimitTarget('minutes');
      handleLimitReached(`已达有效时长目标（${targetMin} 分钟）`);
    } else {
      pushStudyLimitUI(null, pausedReason);
    }
  }, 1000);
}

/**
 * Pause video and stop autoCourse when the study limit is met.
 * Face auto-click is suspended in memory ONLY (the user's `faceAutoClick`
 * setting stays checked and automatically resumes on the next study run).
 * @param {string} reasonText
 */
function handleLimitReached(reasonText) {
  if (stoppingByLimit) return;
  stoppingByLimit = true;

  stopLimitTimer();
  clearTimeout(playRetryTimer);
  playRetryTimer = 0;
  clearTimeout(stuckTimer);
  stuckTimer = 0;
  clearTimeout(endedRecheckTimer);
  endedRecheckTimer = 0;
  resumeAttempts = 0;

  // Suppress platform's immediate auto-next playback right after hitting the limit
  postLimitStopUntil = Date.now() + 4500;
  postLimitAutoPauseCount = 0;

  // Pause active video immediately
  if (videoEl && !videoEl.paused) {
    try {
      videoEl.pause();
    } catch (e) {
      warn('Course: failed to pause video on limit reached:', e);
    }
  }

  // Suspend face auto-click in memory without unchecking the user's setting
  suspendFaceAutoForLimit();

  resetLimitState();
  lastLimitReachedSummary = reasonText;

  try {
    setSetting('autoCourse', false);
  } finally {
    stoppingByLimit = false;
  }

  info(`Course: study limit reached — ${reasonText}`);
  appendLog(`🎯 ${reasonText}，已暂停视频并停止自动刷课（过人脸设置已保留）`);
  setStatus(false, `已达目标 — ${reasonText}`);
  pushStudyLimitUI();
  notifyLimitReached(reasonText);
}

/**
 * Initialize or resume the study limit run when autoCourse is active.
 */
function activateStudyLimitRun() {
  const mode = getSetting('studyLimitMode', 'none');
  lastLimitReachedSummary = null;
  postLimitStopUntil = 0;
  postLimitAutoPauseCount = 0;
  resumeFaceAutoFromLimit();

  const dailyQuota = getDailyQuotaSnapshot();
  if (dailyQuota.autoStop && dailyQuota.reached) {
    handleLimitReached(`已达今日刷课上限（${dailyQuota.completed}/${dailyQuota.limit} 课时）`);
    return;
  }

  if (mode === 'none') {
    stopLimitTimer();
    resetLimitState();
    pushStudyLimitUI();
    return;
  }

  if (mode === 'node') {
    stopLimitTimer();
    const courseId = currentCourseId || parseCourseProgress().courseId;
    if (courseId) refreshCourseCatalog(courseId);
    const nodeCfg = getConfiguredNodeLimit();
    const { resumed, reached, reason, label } = initOrResumeNodeLimit(nodeCfg, latestCourseCatalog);

    if (reached) {
      handleLimitReached(reason || `已刷完目标节点（${label || '所选节点'}）`);
      return;
    }

    if (label) {
      appendLog(resumed
        ? `刷课节点限额已续计：刷完 ${label} 后停止`
        : `刷课节点限额已启动：刷完 ${label} 后停止`);
    } else {
      appendLog('刷课限额已设为「到节点」，请在面板中选择目标章节或课时');
    }

    pushStudyLimitUI();
    return;
  }

  const targetVal = getConfiguredLimitTarget(mode);
  const { resumed, reached } = initOrResumeLimit(mode, targetVal);

  if (reached) {
    const label = mode === 'lessons' ? `已达节数目标（${targetVal} 节）` : `已达有效时长目标（${targetVal} 分钟）`;
    handleLimitReached(label);
    return;
  }

  if (mode === 'lessons') {
    appendLog(resumed
      ? `刷课限额已续计：目标 ${targetVal} 节课`
      : `刷课限额已启动：目标 ${targetVal} 节课`);
  } else {
    appendLog(resumed
      ? `刷课限额已续计：目标 ${targetVal} 分钟（仅计有效播放）`
      : `刷课限额已启动：目标 ${targetVal} 分钟（仅计有效播放）`);
  }

  startLimitTimerIfNeeded();
  pushStudyLimitUI();
}

// ---------------------------------------------------------------------------
// React Fiber helpers — read course data from component state
// ---------------------------------------------------------------------------

/**
 * Find the React Fiber key on a DOM element.
 * Results are cached per element so subsequent scans are O(1).
 * @param {Element} el
 * @returns {string|null}
 */
function findFiberKey(el) {
  if (cachedFiberContainer === el && cachedFiberKey) return cachedFiberKey;

  cachedFiberKey = Object.keys(el).find(k =>
    k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'),
  ) || null;

  if (cachedFiberKey) cachedFiberContainer = el;
  return cachedFiberKey;
}

/**
 * Check whether a value looks like the course data array we want.
 * The course data is an array of chapter objects, each having `children`
 * (an array of lesson objects), and lessons have `studyRate`, `studyStatus`.
 *
 * @param {*} obj
 * @returns {boolean}
 */
function isCourseData(obj) {
  if (!Array.isArray(obj) || obj.length === 0) return false;
  // First item should be a chapter: has name, children array, chapterType
  const first = obj[0];
  if (!first || typeof first !== 'object') return false;
  if (first.$$typeof || first.stateNode) return false;              // React internal
  if (typeof first.name !== 'string') return false;
  if (!Array.isArray(first.children)) return false;
  // Check that at least one child has studyRate/studyStatus
  if (first.children.length > 0) {
    const child = first.children[0];
    if (typeof child !== 'object' || child === null) return false;
    return typeof child.studyRate === 'number' && typeof child.studyStatus === 'number';
  }
  // Chapter with no children is still valid if it has chapterType
  return typeof first.chapterType === 'number';
}

/**
 * Walk up the React Fiber tree from a DOM element, searching component
 * memoizedState chains for the course data array.
 *
 * @param {Element} container - DOM element to start from
 * @returns {Array|null} The course data array, or null if not found
 */
function readCourseDataFromReact(container) {
  const fiberKey = findFiberKey(container);
  if (!fiberKey) return null;

  let fiber = container[fiberKey];

  while (fiber) {
    let hook = fiber.memoizedState;
    while (hook) {
      const val = hook.memoizedState;
      if (val) {
        // Direct match: the hook state IS the course array
        if (isCourseData(val)) return val;

        // Nested match: hook state is an object containing the array
        if (typeof val === 'object' && !Array.isArray(val)) {
          for (const key of Object.keys(val)) {
            if (Object.prototype.hasOwnProperty.call(val, key) && isCourseData(val[key])) {
              return val[key];
            }
          }
        }
      }
      hook = hook.next;
    }
    fiber = fiber.return;
  }
  return null;
}

/**
 * Try to find and cache the course data from React state.
 * Returns cached copy if available; re-scans if not found yet.
 * @returns {Array|null}
 */
function getCourseData() {
  if (cachedCourseData) return cachedCourseData;

  const container = document.querySelector(SELECTORS.COLLAPSE_CONTAINER)
    || document.querySelector(SELECTORS.LIST_CONTAINER);

  if (!container) return null;

  cachedCourseData = readCourseDataFromReact(container);
  if (cachedCourseData) {
    info(`Course: read ${cachedCourseData.length} chapters from React state`);
  }
  return cachedCourseData;
}

/**
 * Invalidate the cached course data and fiber references so the next call re-scans.
 */
function invalidateCourseCache() {
  cachedCourseData = null;
  cachedFiberContainer = null;
  cachedFiberKey = null;
}

// ---------------------------------------------------------------------------
// Progress helpers
// ---------------------------------------------------------------------------

/**
 * Read the name of the currently-playing lesson from the sidebar DOM.
 *
 * The platform's sidebar marks the active lesson's name element with a
 * CSS-module class `playIngName___<hash>`.  We use a prefix attribute
 * selector to survive hash changes across platform redeploys.
 *
 * This is more reliable than React `studyStatus` for determining which
 * lesson the user is watching, because `studyStatus` does NOT change
 * from 3 (DONE) back to 2 (IN_PROGRESS) when the user replays a
 * completed lesson — but the sidebar DOM always updates.
 *
 * @returns {string|null} The lesson name text, or null if not found.
 */
function getPlayingLessonNameFromDOM() {
  const el = document.querySelector(SELECTORS.PLAYING_NAME);
  if (!el) return null;
  const name = (el.textContent || '').trim();
  return name || null;
}

/**
 * Resolve chapter progress for a specific chapter identified by the DOM
 * sidebar (rather than by React studyStatus).
 *
 * When the user replays a completed lesson, React keeps its studyStatus
 * at 3, so the `studyStatus=2` heuristic points at a different (stale)
 * chapter.  This helper overrides the chapter selection when the sidebar
 * DOM tells us a different lesson is actually playing.
 *
 * @param {Array} chapters - React course data array
 * @param {string} lessonName - Lesson name from the sidebar DOM
 * @param {Object} result - The result object to mutate
 */
function applyDOMChapterHint(chapters, lessonName, result) {
  for (const chapter of chapters) {
    if (chapter.chapterType !== 0) continue;
    const lessons = (chapter.children || []).filter(l => l.chapterType === 1);
    const match = lessons.find(l => l.name === lessonName);
    if (match) {
      // Only override if the DOM says we're in a different chapter than
      // what React studyStatus=2 indicates (or if React had no opinion).
      if (chapter.name !== result.currentChapter) {
        result.currentChapter = chapter.name || '';
        result.currentName = match.name || '';
        result.currentPct = Math.round(match.studyRate || 0);
        result.curChapLessons = lessons.length;
        result.curChapDone = lessons.filter(l => l.studyStatus === 3).length;
      }
      return;
    }
  }
}

/**
 * Compute progress stats from the React course data.
 *
 * Two-level progress model:
 *   本章 = lessons completed (studyStatus 3) / total lessons in the CURRENT chapter
 *   总   = all lessons completed / all lessons across every chapter
 *
 * In-progress lessons (studyStatus 2) are NOT counted as "done" for either bar
 * — only fully-completed (studyStatus 3) count.
 *
 * Chapter detection uses two sources, in priority order:
 *   1. React `studyStatus === 2` — the canonical "in progress" signal
 *   2. DOM sidebar `playIngName___` class — more reliable when the user
 *      replays a completed lesson (React keeps studyStatus=3).
 *
 * @returns {{
 *   chapterCount: number,
 *   totalLessons: number,
 *   completedLessons: number,
 *   completedChapters: number,
 *   currentChapter: string,
 *   currentName: string,
 *   currentPct: number,
 *   curChapLessons: number,
 *   curChapDone: number,
 *   remainingMinutes: number,
 *   courseId: string,
 *   courseName: string
 * }}
 */
function parseCourseProgress() {
  const chapters = getCourseData();
  const result = {
    chapterCount: 0,
    totalLessons: 0,
    completedLessons: 0,
    completedChapters: 0,
    currentChapter: '',
    currentName: '',
    currentPct: 0,
    curChapLessons: 0,      // total lessons in the current chapter
    curChapDone: 0,         // completed (studyStatus 3) in the current chapter
    remainingMinutes: 0,
    courseId: '',
    courseName: '',
  };

  // ---- Extract course identification info (MUST run before early return) ----
  // Create a stable course ID from URL pathname.
  // Prioritize extracting numeric course ID from URL (e.g., /course/12345).
  const pathname = window.location.pathname;
  const urlMatch = pathname.match(/\/(?:course|study|learn|class)\/(\d+)/i);
  result.courseId = urlMatch ? `course-${urlMatch[1]}` : pathname;

  // For course name: check if we've already cached a name for this courseId
  // (prevents name drift when document.title changes dynamically).
  const progressData = getProgressData();
  const existingCourse = progressData?.courses?.[result.courseId];
  if (existingCourse && existingCourse.name) {
    result.courseName = existingCourse.name;
  } else {
    // First time seeing this course — extract name from document title
    let title = document.title || '百分网在线学习';
    title = title.replace(/\s*[-–—]\s*(百分网|在线学习|正在学习).*$/, '').trim();

    // Fallback to first chapter name if title cleanup resulted in empty string
    const firstChapterName = (chapters && chapters.length > 0 && chapters[0].chapterType === 0)
      ? chapters[0].name
      : '';
    result.courseName = title || firstChapterName || pathname || '百分网在线学习';
  }

  // ---- Return early if no React data available yet ----
  // courseId and courseName are already populated above, so the session can
  // still be tied to the correct course even before React renders.
  if (!chapters) return result;

  // ---- First pass: compute overall stats, find in-progress lesson ----
  for (const chapter of chapters) {
    if (chapter.chapterType !== 0) continue;

    result.chapterCount++;
    const lessons = (chapter.children || []).filter(l => l.chapterType === 1);

    for (const lesson of lessons) {
      result.totalLessons++;

      if (lesson.studyStatus === 3) {
        result.completedLessons++;
      } else {
        // Unfinished — accumulate remaining time
        const dur = lesson.duration || 0;
        const rate = lesson.studyRate || 0;
        result.remainingMinutes += Math.round(dur * (1 - rate / 100) / 60);
      }

      // Track the first studyStatus=2 lesson as "current"
      if (lesson.studyStatus === 2 && !result.currentName) {
        result.currentChapter = chapter.name || '';
        result.currentName = lesson.name || '';
        result.currentPct = Math.round(lesson.studyRate || 0);
      }
    }
  }

  // ---- Second pass: fill curChapLessons/curChapDone for the current chapter ----
  if (result.currentChapter && chapters.length > 0) {
    const curChap = chapters.find(
      c => c.chapterType === 0 && c.name === result.currentChapter,
    );
    if (curChap) {
      const curLessons = (curChap.children || []).filter(l => l.chapterType === 1);
      result.curChapLessons = curLessons.length;
      result.curChapDone = curLessons.filter(l => l.studyStatus === 3).length;
    }
  }

  // ---- DOM hint: the sidebar's `playIngName___` class reflects which lesson
  //      the user is actually watching.  When the user replays a completed
  //      lesson, React keeps studyStatus=3 on that lesson, so the studyStatus=2
  //      heuristic picks a stale chapter.  The DOM sidebar is always correct.
  const domLessonName = getPlayingLessonNameFromDOM();
  if (domLessonName) {
    applyDOMChapterHint(chapters, domLessonName, result);
  }

  // ---- Third pass: compute completed chapters count ----
  result.completedChapters = chapters.filter(chapter => {
    if (chapter.chapterType !== 0) return false;
    const lessons = (chapter.children || []).filter(l => l.chapterType === 1);
    return lessons.length > 0 && lessons.every(l => l.studyStatus === 3);
  }).length;

  // ---- Fallback: no in-progress lesson found.  Use the first chapter that
  //      still has unfinished lessons as the "current" one. ----
  if (!result.currentName && chapters.length > 0) {
    for (const chapter of chapters) {
      if (chapter.chapterType !== 0) continue;
      const lessons = (chapter.children || []).filter(l => l.chapterType === 1);
      const allDone = lessons.every(l => l.studyStatus === 3);
      if (!allDone && lessons.length > 0) {
        result.currentChapter = chapter.name || '';
        result.currentName = lessons.find(l => l.studyStatus !== 3)?.name || lessons[0].name || '';
        result.curChapLessons = lessons.length;
        result.curChapDone = lessons.filter(l => l.studyStatus === 3).length;
        break;
      }
    }
  }

  return result;
}

/**
 * Get current video playback info from the <video> element.
 * @returns {{ currentTime: number, duration: number, progress: number, paused: boolean, ended: boolean }}
 */
function getVideoInfo() {
  const v = videoEl || document.querySelector('#player_html5_api, #player video');
  if (!v || v.tagName !== 'VIDEO') return { currentTime: 0, duration: 0, progress: 0, paused: true, ended: false };

  const duration = v.duration || 0;
  const currentTime = v.currentTime || 0;
  const progress = duration > 0 ? Math.round((currentTime / duration) * 100) : 0;

  return {
    currentTime,
    duration,
    progress,
    paused: v.paused,
    ended: v.ended,
  };
}

// ---------------------------------------------------------------------------
// Auto-play logic (only runs when autoCourse is ON)
// ---------------------------------------------------------------------------

/**
 * Attempt to click the play button.
 * @returns {boolean} true if the button was found and clicked
 */
function tryClickPlay() {
  const btn = document.querySelector(SELECTORS.PLAY_BTN);
  if (!btn) return false;

  try {
    btn.click();
    info('Course: auto-clicked play button');
    appendLog('已自动开始播放课程视频');
    return true;
  } catch (e) {
    warn('Course: failed to click play button:', e);
    return false;
  }
}

/**
 * Start retrying the play button click until success or max retries.
 */
function startPlayRetry() {
  // Clear any existing timer to prevent orphaned timeouts when re-entered
  // (e.g. if the UI checkbox fires onChange during init while already running)
  if (playRetryTimer) {
    clearTimeout(playRetryTimer);
    playRetryTimer = 0;
  }

  let attempts = 0;
  const maxRetries = COURSE_CONFIG.PLAY_MAX_RETRIES;

  function scheduleNext() {
    if (!running || !getSetting('autoCourse', false)) {
      playRetryTimer = 0;
      return;
    }
    if (videoEl && !videoEl.paused) {
      playRetryTimer = 0;
      return;
    }

    attempts++;
    if (tryClickPlay()) {
      playRetryTimer = 0;
      resumeAttempts = 0;
      return;
    }

    if (attempts >= maxRetries) {
      playRetryTimer = 0;
      debug(`Course: play button not found after ${maxRetries} retries`);
      return;
    }

    // Recursive setTimeout with per-tick jitter — avoids the fixed-interval
    // fingerprint of setInterval.
    playRetryTimer = setTimeout(scheduleNext, jitterMs(COURSE_CONFIG.PLAY_RETRY_DELAY_MS, 0.3));
  }

  // First attempt after initial delay (also jittered)
  playRetryTimer = setTimeout(scheduleNext, jitterMs(COURSE_CONFIG.PLAY_CLICK_DELAY_MS, 0.4));
}

// ---------------------------------------------------------------------------
// Stuck-video detection and auto-resume
// ---------------------------------------------------------------------------

/**
 * Schedule a check for stuck video playback.
 * If the video is paused (not ended) for longer than STUCK_THRESHOLD_S, auto-resume.
 */
function scheduleStuckCheck() {
  clearTimeout(stuckTimer);

  if (!running || !getSetting('autoCourse', false)) return;
  if (!videoEl || videoEl.ended) return;

  stuckTimer = setTimeout(() => {
    if (!running || !getSetting('autoCourse', false)) return;
    if (!videoEl) return;

    if (videoEl.paused && !videoEl.ended) {
      if (resumeAttempts >= COURSE_CONFIG.MAX_RESUME_ATTEMPTS) {
        warn('Course: max resume attempts reached, giving up');
        appendLog('视频自动恢复失败，请手动播放');
        notifyVideoStuck(`视频自动恢复播放失败（已重试 ${COURSE_CONFIG.MAX_RESUME_ATTEMPTS} 次），请手动播放`);
        return;
      }

      resumeAttempts++;
      warn(`Course: video stuck, auto-resuming (attempt ${resumeAttempts}/${COURSE_CONFIG.MAX_RESUME_ATTEMPTS})`);
      appendLog(`视频暂停超过 ${COURSE_CONFIG.STUCK_THRESHOLD_S} 秒，自动恢复播放 (${resumeAttempts}/${COURSE_CONFIG.MAX_RESUME_ATTEMPTS})`);

      try {
        Promise.resolve(videoEl.play()).catch((e) => {
          warn('Course: auto-resume play() rejected:', e);
        });
      } catch (e) {
        warn('Course: auto-resume play() failed:', e);
      }
    }

    // Re-schedule for continuous stuck monitoring
    scheduleStuckCheck();
  }, jitterMsFloor(COURSE_CONFIG.STUCK_THRESHOLD_S * 1000, 0.25));
}

// ---------------------------------------------------------------------------
// UI update helper
// ---------------------------------------------------------------------------

/**
 * Push current course progress and video info to the UI.
 * Also updates the current progress tracking session.
 */
function pushProgress() {
  const courseProgress = parseCourseProgress();
  const videoInfo = getVideoInfo();

  // Track effective playback & auto-recover from cache/buffer freezes
  checkBufferStallAndRecover(videoInfo);

  // Detect course transition (SPA navigation to a new course).
  // When the platform auto-navigates to the next course after face
  // verification, reset the no-repeat exclusion so images used in the
  // previous course are eligible again.
  let courseTransitioned = false;
  if (currentCourseId && courseProgress.courseId && currentCourseId !== courseProgress.courseId) {
    debug(`Course: transition detected "${currentCourseId}" → "${courseProgress.courseId}" — resetting no-repeat state`);
    resetNoRepeatState();
    resetStallTracker();
    currentCourseId = courseProgress.courseId;
    lastReactCompletedLessons = courseProgress.totalLessons > 0 ? courseProgress.completedLessons : null;
    courseTransitioned = true;
  } else if (!currentCourseId && courseProgress.courseId) {
    currentCourseId = courseProgress.courseId;
  }

  // Keep normalized course catalog and node picker dropdown in sync
  const catalog = refreshCourseCatalog(courseProgress.courseId);

  // Keep remote monitor snapshot fresh and check for silent playback stalls
  updateMonitorSnapshot({
    courseId: courseProgress.courseId,
    courseName: courseProgress.courseName,
    currentChapter: courseProgress.currentChapter,
    currentLesson: courseProgress.currentName,
    completedLessons: courseProgress.completedLessons,
    totalLessons: courseProgress.totalLessons,
    curChapDone: courseProgress.curChapDone,
    curChapLessons: courseProgress.curChapLessons,
    remainingMinutes: courseProgress.remainingMinutes,
    videoProgress: videoInfo.progress,
    videoPaused: videoInfo.paused,
  });
  checkVideoStall(videoInfo);

  if (courseTransitioned && getSetting('studyLimitMode', 'none') === 'node') {
    if (getSetting('autoCourse', false)) {
      activateStudyLimitRun();
    } else {
      pushStudyLimitUI(videoInfo.progress);
    }
  }

  // Update progress tracker BEFORE any early return on limit reached so the
  // current session accurately reflects the final completed lesson too.
  if (currentSessionId && courseProgress.totalLessons > 0) {
    updateSession(courseProgress.completedChapters, courseProgress.completedLessons, courseProgress.totalLessons);
  }

  // Primary lesson counter (daily quota + optional single-run lesson limit):
  // trust Baifenwang's real React `studyStatus === 3` (100% completed) count
  // rather than raw <video> `ended` events, which can fire prematurely when
  // browser cache/buffering glitches.
  if (courseProgress.totalLessons > 0) {
    if (lastReactCompletedLessons !== null
        && courseProgress.completedLessons > lastReactCompletedLessons) {
      const delta = courseProgress.completedLessons - lastReactCompletedLessons;
      lastReactCompletedLessons = courseProgress.completedLessons;

      handlingLessonDelta = true;
      let dailyQuota;
      try {
        dailyQuota = recordDailyCompletedLessons(delta);
      } finally {
        handlingLessonDelta = false;
      }

      const autoCourseOn = getSetting('autoCourse', false);
      const dailyReached = autoCourseOn && dailyQuota.autoStop && dailyQuota.reached;

      let lessonLimitReached = false;
      let lessonLimitState = null;
      if (autoCourseOn && getSetting('studyLimitMode', 'none') === 'lessons') {
        const res = recordCompletedLessons(delta);
        lessonLimitReached = res.reached;
        lessonLimitState = res.state;
      }

      if (dailyReached || lessonLimitReached) {
        const targetLessons = getConfiguredLimitTarget('lessons');
        const reason = (dailyReached && lessonLimitReached)
          ? `已达节数目标（${targetLessons} 节）且已满今日上限（${dailyQuota.completed}/${dailyQuota.limit} 课时）`
          : (dailyReached
            ? `已达今日刷课上限（${dailyQuota.completed}/${dailyQuota.limit} 课时）`
            : `已达节数目标（${targetLessons} 节）`);
        handleLimitReached(reason);
        return;
      }

      appendLog(`今日课时：已完成 ${dailyQuota.completed}/${dailyQuota.limit} 课时，还剩 ${dailyQuota.remaining} 课时`);
      if (lessonLimitState) {
        appendLog(`刷课限额进度：已真实完成 ${lessonLimitState.completedLessons}/${lessonLimitState.target} 节`);
        pushStudyLimitUI(videoInfo.progress);
      }
    } else {
      lastReactCompletedLessons = courseProgress.completedLessons;
    }
  }

  // Evaluate target-node stop condition on React state / chapter progression updates
  if (getSetting('studyLimitMode', 'none') === 'node') {
    if (getSetting('autoCourse', false) && catalog) {
      const { reached, reason } = evaluateNodeLimitOnProgress(catalog);
      if (reached) {
        handleLimitReached(reason || '已刷完目标节点');
        return;
      }
    }
    pushStudyLimitUI(videoInfo.progress);
  }

  updateCourseProgress({
    ...courseProgress,
    videoProgress: videoInfo.progress,
    videoPaused: videoInfo.paused,
    autoCourseEnabled: getSetting('autoCourse', false),
  });
}

// ---------------------------------------------------------------------------
// Video event handlers
// ---------------------------------------------------------------------------

/** Throttle timestamp for high-frequency video timeupdate events (~4-5/sec). */
let lastTimeUpdateAt = 0;

function onTimeUpdate() {
  if (!videoEl) return;
  const now = Date.now();
  if (now - lastTimeUpdateAt < 1000) return;
  lastTimeUpdateAt = now;
  pushProgress();
}

function onVideoPlay() {
  // Block platform's immediate auto-next playback right after we stopped at a study limit
  if (!getSetting('autoCourse', false) && Date.now() < postLimitStopUntil && postLimitAutoPauseCount < 2) {
    postLimitAutoPauseCount++;
    if (videoEl && !videoEl.paused) {
      try {
        videoEl.pause();
        if (postLimitAutoPauseCount === 1) {
          appendLog('已拦截平台自动连播下一节');
        }
      } catch (e) {
        warn('Course: failed to pause platform auto-next video:', e);
      }
    }
    return;
  }

  resumeAttempts = 0;
  if (videoEl) {
    lastObservedPlayTime = videoEl.currentTime || 0;
    lastPlayTimeAdvancedAt = Date.now();
    stallRecoveryStage = 0;
  }
  scheduleStuckCheck();
  pushProgress();
}

function onVideoPause() {
  if (!running) return;
  scheduleStuckCheck();
  if (getSetting('studyLimitMode', 'none') === 'minutes') {
    pushStudyLimitUI(null, '视频已暂停，计时已暂停');
  }
}

function onVideoEnded() {
  clearTimeout(stuckTimer);
  clearTimeout(endedRecheckTimer);
  endedRecheckTimer = 0;

  const videoInfo = getVideoInfo();
  const courseProgress = parseCourseProgress();
  // Capture catalog + ended lesson BEFORE invalidating cache or letting platform navigate
  const catalogBeforeNav = refreshCourseCatalog(courseProgress.courseId);
  const endedLessonKey = catalogBeforeNav?.currentLesson?.key || null;
  const endedLessonName = courseProgress.currentName || '';
  const prevCompleted = courseProgress.completedLessons;

  appendLog(`视频播放完成 (${endedLessonName || '当前课程'})`);
  info(`Course: video ended — ${endedLessonName}`);

  updateCourseProgress({
    ...courseProgress,
    videoProgress: 100,
    videoPaused: false,
    autoCourseEnabled: getSetting('autoCourse', false),
  });

  updateMonitorSnapshot({
    courseId: courseProgress.courseId,
    courseName: courseProgress.courseName,
    currentChapter: courseProgress.currentChapter,
    currentLesson: endedLessonName,
    completedLessons: courseProgress.completedLessons,
    totalLessons: courseProgress.totalLessons,
    videoProgress: 100,
    videoPaused: false,
  });

  // Re-invalidate cache — platform may update React studyStatus or navigate to next lesson
  invalidateCourseCache();

  if (!running || !getSetting('autoCourse', false)) return;

  const limitMode = getSetting('studyLimitMode', 'none');

  // Node mode immediate stop check (only fires right away if target is confirmed >=98% / studyStatus=3
  // or if replaying an already-completed target; otherwise waits for the sync recheck below).
  if (limitMode === 'node') {
    const nodeEval = evaluateNodeLimitOnVideoEnded(catalogBeforeNav, endedLessonKey);
    if (nodeEval.reached) {
      handleLimitReached(nodeEval.reason || '已刷完目标节点');
      return;
    }
    if (nodeEval.pendingSync) {
      appendLog(`目标节点视频已播完，等待百分网同步 100% 进度后再确认停止…`);
    }
    pushStudyLimitUI(100);
  }

  // When React course tree is available, verify real 100% completion (studyStatus === 3)
  // after a short sync delay instead of blindly trusting <video> `ended`.
  if (courseProgress.totalLessons > 0) {
    endedRecheckTimer = setTimeout(() => {
      endedRecheckTimer = 0;
      if (!running || !getSetting('autoCourse', false)) return;

      invalidateCourseCache();
      const fresh = parseCourseProgress();
      // Let pushProgress() process any real completedLessons / node completion first
      pushProgress();

      // If autoCourse was stopped by reaching the real target, we're done
      if (!getSetting('autoCourse', false)) return;

      // Still on the exact same lesson AND total completed count didn't increase
      // AND React shows currentPct < 100 -> server didn't record 100% (cache/network drop)!
      if (endedLessonName
          && fresh.currentName === endedLessonName
          && fresh.completedLessons <= prevCompleted
          && fresh.currentPct < 100
          && videoEl && videoEl.ended) {
        warn(`Course: "${endedLessonName}" ended but platform progress is ${fresh.currentPct}% (<100%), replaying to complete`);
        appendLog(`⚠️ 视频已播完但百分网进度仅 ${fresh.currentPct}%（未达 100%），不计入完成，正在重播补全`);
        try {
          videoEl.currentTime = 0;
          Promise.resolve(videoEl.play()).catch((e) => {
            warn('Course: incomplete-lesson replay play() rejected:', e);
            tryClickPlay();
          });
        } catch (e) {
          warn('Course: incomplete-lesson replay failed:', e);
        }
        return;
      }

      // Lesson genuinely completed or platform moved on — notify remote monitor
      let activeLimitHint = '';
      const activeLimitState = getActiveLimitState();
      if (activeLimitState && activeLimitState.active && activeLimitState.mode === 'lessons') {
        const remain = Math.max(0, activeLimitState.target - activeLimitState.completedLessons);
        activeLimitHint = `已完成 ${activeLimitState.completedLessons}/${activeLimitState.target} 节（还剩 ${remain} 节）`;
      }
      notifyLessonCompleted(endedLessonName || '当前课时', activeLimitHint);
    }, COURSE_CONFIG.ENDED_SYNC_RECHECK_MS);
    return;
  }

  // Fallback ONLY when React course data is completely unavailable:
  // require actual playback to have reached >=95% of duration before counting.
  let stoppedByLimit = false;
  let limitHint = '';
  const reachedEnd = videoInfo.duration > 0 && videoInfo.currentTime >= videoInfo.duration * 0.95;
  if (!reachedEnd) {
    warn(`Course: video ended prematurely (${videoInfo.progress}%), not counting towards lesson limit`);
    appendLog(`⚠️ 视频异常提前结束（${videoInfo.progress}%），不计入已完成节数`);
    return;
  }

  const now = Date.now();
  if (now - lastEndedCountAt > 3000) {
    lastEndedCountAt = now;

    handlingLessonDelta = true;
    let dailyQuota;
    try {
      dailyQuota = recordDailyCompletedLessons(1);
    } finally {
      handlingLessonDelta = false;
    }

    const dailyReached = dailyQuota.autoStop && dailyQuota.reached;
    let lessonLimitReached = false;
    let lessonLimitState = null;

    if (limitMode === 'lessons') {
      const res = recordCompletedLessons(1);
      lessonLimitReached = res.reached;
      lessonLimitState = res.state;
    }

    if (dailyReached || lessonLimitReached) {
      const targetLessons = getConfiguredLimitTarget('lessons');
      const reason = (dailyReached && lessonLimitReached)
        ? `已达节数目标（${targetLessons} 节）且已满今日上限（${dailyQuota.completed}/${dailyQuota.limit} 课时）`
        : (dailyReached
          ? `已达今日刷课上限（${dailyQuota.completed}/${dailyQuota.limit} 课时）`
          : `已达节数目标（${targetLessons} 节）`);
      handleLimitReached(reason);
      stoppedByLimit = true;
    } else {
      appendLog(`今日课时：已完成 ${dailyQuota.completed}/${dailyQuota.limit} 课时，还剩 ${dailyQuota.remaining} 课时`);
      if (lessonLimitState) {
        const remain = Math.max(0, lessonLimitState.target - lessonLimitState.completedLessons);
        limitHint = `已完成 ${lessonLimitState.completedLessons}/${lessonLimitState.target} 节（还剩 ${remain} 节）`;
        appendLog(`刷课限额进度：${limitHint}`);
        pushStudyLimitUI(100);
      }
    }
  }

  if (!stoppedByLimit) {
    notifyLessonCompleted(endedLessonName || '当前课时', limitHint);
  }
}

// ---------------------------------------------------------------------------
// Directory monitoring
// ---------------------------------------------------------------------------

/**
 * Start observing the course directory for changes (collapse/expand, navigation).
 * Re-checks React state on mutation (may capture data refreshes).
 */
function startDirectoryObserver() {
  if (dirObserver) return;

  const listContainer = document.querySelector(SELECTORS.LIST_OBSERVE);
  if (!listContainer) {
    debug('Course: directory container not found, skipping observer');
    return;
  }

  let dirDebounceTimer = 0;
  dirObserver = new MutationObserver(() => {
    clearTimeout(dirDebounceTimer);
    dirDebounceTimer = setTimeout(() => {
      if (!running) return;
      invalidateCourseCache();
      pushProgress();
    }, 200);
  });

  dirObserver.observe(listContainer, { childList: true, subtree: true });
  dirObservedEl = listContainer;
  debug('Course: directory observer started');
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

/**
 * Cache the video element and bind event listeners.
 * Aliplayer wraps the <video> inside #player div; actual element is #player_html5_api.
 *
 * If another element was previously tracked, its listeners are removed first
 * so that orphaned listeners don't prevent GC of detached DOM nodes after
 * SPA navigation.
 *
 * @returns {HTMLVideoElement|null}
 */
function initVideoMonitor() {
  // If we already have a video element that is still in the DOM, reuse it
  if (videoEl && document.contains(videoEl)) return videoEl;

  // Old element is gone — remove listeners before dropping the reference
  if (videoEl) {
    unbindVideoListeners(videoEl);
    videoEl = null;
  }

  // Try actual video selectors first; fall back to any <video>
  videoEl = document.querySelector('#player_html5_api, #player video, #playerHtml5_api');
  if (!videoEl) {
    debug('Course: video element not found (will retry)');
    return null;
  }

  if (videoEl.tagName !== 'VIDEO') {
    debug('Course: matched element is not <video>, skipping event bind');
    videoEl = null;
    return null;
  }

  videoEl.addEventListener('timeupdate', onTimeUpdate);
  videoEl.addEventListener('play', onVideoPlay);
  videoEl.addEventListener('pause', onVideoPause);
  videoEl.addEventListener('ended', onVideoEnded);

  debug('Course: video event listeners bound');
  return videoEl;
}

/**
 * Remove bound event listeners from a video element.
 * Called before dropping the reference after SPA navigation replaces the
 * element, so the old (detached) node can be garbage-collected.
 * @param {HTMLVideoElement} el
 */
function unbindVideoListeners(el) {
  el.removeEventListener('timeupdate', onTimeUpdate);
  el.removeEventListener('play', onVideoPlay);
  el.removeEventListener('pause', onVideoPause);
  el.removeEventListener('ended', onVideoEnded);
  debug('Course: video event listeners unbound');
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Start the course monitor.
 * Always monitors progress; only auto-plays when autoCourse setting is ON.
 */
export function startCourseMonitor() {
  if (running) return;

  running = true;
  info('Course monitor started');
  appendLog('课程监控已启动');

  // Initialize progress tracking session
  // courseId is always populated from URL pathname, even before React renders
  const courseProgress = parseCourseProgress();
  currentCourseId = courseProgress.courseId;
  const courseName = courseProgress.courseName || '百分网在线学习';
  currentSessionId = startSession(currentCourseId, courseName);

  debug(`Course monitor: tracking session ${currentSessionId} for "${courseName}" (id: ${currentCourseId})`);

  // Bind video events
  initVideoMonitor();

  // Start directory observer
  startDirectoryObserver();

  // Periodic progress update (recursive setTimeout with per-tick jitter —
  // avoids the fixed-interval fingerprint of setInterval).
  function scheduleProgress() {
    if (!running) return;

    // Catch SPA navigation: if video element was replaced, rebind
    if (!videoEl || !document.contains(videoEl)) {
      invalidateCourseCache();
      initVideoMonitor();
    }

    // Catch SPA navigation: if the directory list container was replaced
    // (e.g. after switching courses in the sidebar), the old MutationObserver
    // is silently detached from the DOM and stops firing.  Detect that and
    // re-establish the observer + invalidate the React fiber cache so
    // pushProgress() below re-reads fresh course data.
    if (dirObserver && dirObservedEl && !document.contains(dirObservedEl)) {
      dirObserver.disconnect();
      dirObserver = null;
      dirObservedEl = null;
      invalidateCourseCache();
    }
    // Also handle the case where the observer was never started (e.g. element
    // wasn't present at init but appeared after navigation)
    if (!dirObserver) {
      startDirectoryObserver();
    }

    pushProgress();

    // Schedule next tick with jitter
    progressInterval = setTimeout(scheduleProgress, jitterMs(COURSE_CONFIG.PROGRESS_UPDATE_INTERVAL_MS, 0.2));
  }

  // Kick off the first tick after an initial short delay
  progressInterval = setTimeout(scheduleProgress, jitterMs(COURSE_CONFIG.PROGRESS_UPDATE_INTERVAL_MS, 0.2));

  // Auto-play if enabled
  if (getSetting('autoCourse', false)) {
    startPlayRetry();
    setStatus(true, '运行中 — 自动刷课已启用');
    activateStudyLimitRun();
  } else {
    pushStudyLimitUI();
  }

  if (!resetLimitListenerBound) {
    resetLimitListenerBound = true;
    document.addEventListener('bfw:reset-study-limit', () => {
      if (!getSetting('autoCourse', false)) {
        resetLimitState();
        lastLimitReachedSummary = null;
        pushStudyLimitUI();
        return;
      }
      resetLimitState();
      lastLimitReachedSummary = null;
      activateStudyLimitRun();
      appendLog('已重置本次刷课限额计数');
    });
  }

  // Initial progress push & start remote monitor
  pushProgress();
  startRemoteMonitor();
}

/**
 * Stop the course monitor.
 * Cleans up observers, timers, and event listeners.
 */
export async function stopCourseMonitor() {
  if (!running) return;

  running = false;

  clearTimeout(progressInterval);
  progressInterval = 0;
  clearTimeout(playRetryTimer);
  playRetryTimer = 0;
  clearTimeout(stuckTimer);
  stuckTimer = 0;
  clearTimeout(endedRecheckTimer);
  endedRecheckTimer = 0;
  stopLimitTimer();
  stopRemoteMonitor();

  if (dirObserver) {
    dirObserver.disconnect();
    dirObserver = null;
    dirObservedEl = null;
  }

  if (videoEl) {
    videoEl.removeEventListener('timeupdate', onTimeUpdate);
    videoEl.removeEventListener('play', onVideoPlay);
    videoEl.removeEventListener('pause', onVideoPause);
    videoEl.removeEventListener('ended', onVideoEnded);
    videoEl = null;
  }

  resumeAttempts = 0;
  postLimitStopUntil = 0;
  postLimitAutoPauseCount = 0;
  resetStallTracker();
  latestCourseCatalog = null;
  invalidateCourseCache();

  // End the current progress tracking session
  if (currentSessionId) {
    try {
      await endSession();
      debug('Course monitor: progress session ended successfully');
    } catch (e) {
      warn('Course monitor: failed to end progress session:', e);
    }
    currentSessionId = null;
    currentCourseId = null;
  }

  info('Course monitor stopped');
  appendLog('课程监控已停止');
}

/**
 * Check whether the course monitor is currently active.
 * @returns {boolean}
 */
export function isCourseActive() {
  return running;
}

// ---------------------------------------------------------------------------
// Settings listener — react to toggle changes from the UI panel
// ---------------------------------------------------------------------------

onChange('autoCourse', (enabled) => {
  if (enabled) {
    lastLimitReachedSummary = null;
    postLimitStopUntil = 0;
    postLimitAutoPauseCount = 0;
    resumeFaceAutoFromLimit();
    if (!running) {
      startCourseMonitor();
    } else {
      startPlayRetry();
      setStatus(true, '运行中 — 自动刷课已启用');
      appendLog('自动刷课已启用');
      activateStudyLimitRun();
    }
  } else {
    stopLimitTimer();
    clearTimeout(endedRecheckTimer);
    endedRecheckTimer = 0;
    if (!stoppingByLimit) {
      // Manual turn-off resets current run progress so next enable starts fresh
      resetLimitState();
      lastLimitReachedSummary = null;
      postLimitStopUntil = 0;
      postLimitAutoPauseCount = 0;
      resetStallTracker();
      resumeFaceAutoFromLimit();
      if (running) {
        clearTimeout(playRetryTimer);
        playRetryTimer = 0;
        clearTimeout(stuckTimer);
        stuckTimer = 0;
        resumeAttempts = 0;

        setStatus(true, '运行中 — 课程监控 (自动刷课已关闭)');
        appendLog('自动刷课已关闭 — 仅监控进度');
      }
      pushStudyLimitUI();
    }
  }
});

function onStudyLimitSettingChange() {
  lastLimitReachedSummary = null;
  const mode = getSetting('studyLimitMode', 'none');
  const autoCourseEnabled = getSetting('autoCourse', false);

  if (mode === 'node') {
    stopLimitTimer();
    const courseId = currentCourseId || parseCourseProgress().courseId;
    if (courseId && !latestCourseCatalog) {
      refreshCourseCatalog(courseId);
    }
    const nodeCfg = getConfiguredNodeLimit();
    const { reached, reason, label, changed } = updateNodeLimitConfig(nodeCfg, latestCourseCatalog, autoCourseEnabled);

    if (reached && autoCourseEnabled) {
      handleLimitReached(reason || `已刷完目标节点（${label || '所选节点'}）`);
      return;
    }

    if (autoCourseEnabled && changed && label) {
      appendLog(`刷课节点目标已更新：刷完 ${label} 后停止`);
    }
    pushStudyLimitUI();
    return;
  }

  const targetVal = getConfiguredLimitTarget(mode);
  const { reached } = updateLimitConfig(mode, targetVal, autoCourseEnabled);

  if (reached && autoCourseEnabled) {
    const label = mode === 'lessons' ? `已达节数目标（${targetVal} 节）` : `已达有效时长目标（${targetVal} 分钟）`;
    handleLimitReached(label);
    return;
  }

  startLimitTimerIfNeeded();
  pushStudyLimitUI();
}

onChange('studyLimitMode', onStudyLimitSettingChange);
onChange('studyLimitLessons', onStudyLimitSettingChange);
onChange('studyLimitMinutes', onStudyLimitSettingChange);
onChange('studyLimitNodeKey', onStudyLimitSettingChange);

onDailyQuotaChange((quota) => {
  if (handlingLessonDelta || stoppingByLimit) return;
  if (running && getSetting('autoCourse', false) && quota.autoStop && quota.reached) {
    handleLimitReached(`已达今日刷课上限（${quota.completed}/${quota.limit} 课时）`);
  }
});
