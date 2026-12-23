/**
 * @file Study limit tracker — manages per-run lesson count, duration, or
 * target course node (chapter / lesson) limits.
 *
 * Persists the active run state across page reloads (e.g. course transitions)
 * so the user's "study N lessons", "study M minutes", or "stop after chapter/lesson X"
 * budget survives reloads.
 * Resets automatically when the target is reached or when autoCourse is turned off.
 */

import { STUDY_LIMIT_STATE_KEY, STUDY_LIMIT_CONFIG } from '../config.js';
import { debug, warn } from './logger.js';

/**
 * @typedef {'none'|'lessons'|'minutes'|'node'} StudyLimitMode
 *
 * @typedef {Object} CourseLessonNode
 * @property {string} key
 * @property {'lesson'} type
 * @property {number} chapterIndex
 * @property {number} lessonIndex
 * @property {number} globalIndex
 * @property {string} chapterKey
 * @property {string} chapterName
 * @property {string} name
 * @property {number} studyStatus
 * @property {number} studyRate
 * @property {number} duration
 * @property {boolean} completed
 * @property {boolean} isCurrent
 *
 * @typedef {Object} CourseChapterNode
 * @property {string} key
 * @property {'chapter'} type
 * @property {number} chapterIndex
 * @property {string} name
 * @property {number} totalLessons
 * @property {number} completedLessons
 * @property {boolean} completed
 * @property {CourseLessonNode[]} lessons
 *
 * @typedef {Object} CourseCatalog
 * @property {string} courseId
 * @property {CourseChapterNode[]} chapters
 * @property {CourseLessonNode[]} flatLessons
 * @property {Map<string, CourseChapterNode|CourseLessonNode>} byKey
 * @property {CourseLessonNode|null} currentLesson
 * @property {CourseChapterNode|null} currentChapter
 * @property {string} signature
 *
 * @typedef {Object} StudyLimitState
 * @property {boolean} active
 * @property {'lessons'|'minutes'|'node'} mode
 * @property {number} [target] - Target lesson count or target seconds
 * @property {number} [completedLessons]
 * @property {number} [elapsedSeconds]
 * @property {string} [courseId] - Course ID for 'node' mode
 * @property {string} [nodeKey] - Target chapter/lesson key for 'node' mode
 * @property {'chapter'|'lesson'} [nodeType]
 * @property {string} [nodeLabel]
 * @property {boolean} [baselineInitialized]
 * @property {boolean} [targetAlreadyCompletedAtStart]
 * @property {boolean} [wasAtOrBeforeTarget]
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
// Course catalog & node helpers
// ---------------------------------------------------------------------------

/**
 * Extract a stable string ID from a React chapter/lesson object if present.
 * @param {Object} item
 * @returns {string|null}
 */
function extractNodeId(item) {
  if (!item || typeof item !== 'object') return null;
  const candidates = [item.id, item.chapterId, item.courseChapterId, item.lessonId, item.videoId];
  for (const raw of candidates) {
    if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
    if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  }
  return null;
}

/**
 * Build a normalized, immutable-style course catalog from React chapter state.
 *
 * @param {string} courseId
 * @param {Array|null} rawChapters
 * @param {string|null} [domLessonName=null] - Currently playing lesson name from sidebar DOM
 * @returns {CourseCatalog|null}
 */
export function buildCourseCatalog(courseId, rawChapters, domLessonName = null) {
  if (!Array.isArray(rawChapters) || rawChapters.length === 0) return null;

  /** @type {CourseChapterNode[]} */
  const chapters = [];
  /** @type {CourseLessonNode[]} */
  const flatLessons = [];
  /** @type {Map<string, CourseChapterNode|CourseLessonNode>} */
  const byKey = new Map();

  let chapterIndex = 0;
  let globalIndex = 0;

  for (const rawChapter of rawChapters) {
    if (!rawChapter || rawChapter.chapterType !== 0) continue;

    const chapterName = String(rawChapter.name || `第${chapterIndex + 1}章`).trim();
    const chapId = extractNodeId(rawChapter);
    const chapterKey = chapId !== null
      ? `chapter:id:${chapId}`
      : `chapter:idx:${chapterIndex}:${chapterName}`;

    const rawLessons = Array.isArray(rawChapter.children)
      ? rawChapter.children.filter((l) => l && l.chapterType === 1)
      : [];

    /** @type {CourseLessonNode[]} */
    const lessons = [];
    let completedInChapter = 0;

    for (let lessonIndex = 0; lessonIndex < rawLessons.length; lessonIndex++) {
      const rawLesson = rawLessons[lessonIndex];
      const lessonName = String(rawLesson.name || `第${lessonIndex + 1}节`).trim();
      const lesId = extractNodeId(rawLesson);
      const lessonKey = lesId !== null
        ? `lesson:id:${lesId}`
        : `lesson:idx:${chapterIndex}-${lessonIndex}:${lessonName}`;

      const studyStatus = typeof rawLesson.studyStatus === 'number' ? rawLesson.studyStatus : 0;
      const studyRate = typeof rawLesson.studyRate === 'number' ? rawLesson.studyRate : 0;
      const duration = typeof rawLesson.duration === 'number' && Number.isFinite(rawLesson.duration)
        ? rawLesson.duration
        : 0;
      const completed = studyStatus === 3;
      if (completed) completedInChapter++;

      /** @type {CourseLessonNode} */
      const lessonNode = {
        key: lessonKey,
        type: 'lesson',
        chapterIndex,
        lessonIndex,
        globalIndex,
        chapterKey,
        chapterName,
        name: lessonName,
        studyStatus,
        studyRate,
        duration,
        completed,
        isCurrent: false,
      };

      lessons.push(lessonNode);
      flatLessons.push(lessonNode);
      byKey.set(lessonKey, lessonNode);
      globalIndex++;
    }

    /** @type {CourseChapterNode} */
    const chapterNode = {
      key: chapterKey,
      type: 'chapter',
      chapterIndex,
      name: chapterName,
      totalLessons: lessons.length,
      completedLessons: completedInChapter,
      completed: lessons.length > 0 && completedInChapter >= lessons.length,
      lessons,
    };

    chapters.push(chapterNode);
    byKey.set(chapterKey, chapterNode);
    chapterIndex++;
  }

  if (chapters.length === 0) return null;

  // Determine the currently playing lesson:
  // 1. Sidebar DOM `playIngName` (most accurate, handles replaying completed lessons)
  // 2. React `studyStatus === 2` (in progress)
  // 3. First unfinished lesson (`studyStatus !== 3`)
  let currentLesson = null;
  const trimmedDomName = typeof domLessonName === 'string' ? domLessonName.trim() : '';
  if (trimmedDomName) {
    const domMatches = flatLessons.filter((l) => l.name === trimmedDomName);
    if (domMatches.length === 1) {
      currentLesson = domMatches[0];
    } else if (domMatches.length > 1) {
      currentLesson = domMatches.find((l) => l.studyStatus === 2) || domMatches[0];
    }
  }
  if (!currentLesson) {
    currentLesson = flatLessons.find((l) => l.studyStatus === 2) || null;
  }
  if (!currentLesson) {
    currentLesson = flatLessons.find((l) => !l.completed) || null;
  }

  if (currentLesson) {
    currentLesson.isCurrent = true;
  }

  const currentChapter = currentLesson
    ? /** @type {CourseChapterNode|null} */ (byKey.get(currentLesson.chapterKey) || null)
    : null;

  // Compact signature so UI only rebuilds <select> options when structure or status changes
  const sigParts = [courseId || '', currentLesson ? currentLesson.key : ''];
  for (const ch of chapters) {
    sigParts.push(`C:${ch.key}:${ch.completedLessons}/${ch.totalLessons}`);
    for (const les of ch.lessons) {
      sigParts.push(`L:${les.key}:${les.studyStatus}:${Math.round(les.studyRate)}`);
    }
  }

  return {
    courseId: courseId || '',
    chapters,
    flatLessons,
    byKey,
    currentLesson,
    currentChapter,
    signature: sigParts.join('|'),
  };
}

/**
 * Get the inclusive ending flat-lesson index of a target chapter or lesson node.
 * @param {CourseChapterNode|CourseLessonNode|null} targetNode
 * @returns {number}
 */
function getTargetEndGlobalIndex(targetNode) {
  if (!targetNode) return -1;
  if (targetNode.type === 'lesson') return targetNode.globalIndex;
  if (targetNode.type === 'chapter' && targetNode.lessons.length > 0) {
    return targetNode.lessons[targetNode.lessons.length - 1].globalIndex;
  }
  return -1;
}

/**
 * Whether the current playing position is at or before the target node.
 * @param {CourseCatalog|null} catalog
 * @param {CourseChapterNode|CourseLessonNode|null} targetNode
 * @returns {boolean}
 */
function isCurrentAtOrBeforeTarget(catalog, targetNode) {
  if (!catalog || !catalog.currentLesson || !targetNode) return false;
  const endIdx = getTargetEndGlobalIndex(targetNode);
  if (endIdx < 0) return false;
  return catalog.currentLesson.globalIndex <= endIdx;
}

/**
 * Whether the current playing position has moved strictly past the target node.
 * @param {CourseCatalog|null} catalog
 * @param {CourseChapterNode|CourseLessonNode|null} targetNode
 * @returns {boolean}
 */
function isCurrentStrictlyAfterTarget(catalog, targetNode) {
  if (!catalog || !catalog.currentLesson || !targetNode) return false;
  const endIdx = getTargetEndGlobalIndex(targetNode);
  if (endIdx < 0) return false;
  return catalog.currentLesson.globalIndex > endIdx;
}

/**
 * Format a compact display label for a target node.
 * @param {CourseChapterNode|CourseLessonNode|null} targetNode
 * @param {string} [fallbackLabel='']
 * @returns {string}
 */
export function formatTargetNodeLabel(targetNode, fallbackLabel = '') {
  if (!targetNode) return fallbackLabel || '';
  if (targetNode.type === 'chapter') return `整章「${targetNode.name}」`;
  return `课时「${targetNode.name}」`;
}

/**
 * Format the stop reason message when a target node is completed.
 * @param {CourseChapterNode|CourseLessonNode|null} targetNode
 * @param {string} [fallbackLabel='']
 * @returns {string}
 */
function formatTargetReachedReason(targetNode, fallbackLabel = '') {
  if (targetNode) {
    if (targetNode.type === 'chapter') return `已刷完目标章节（${targetNode.name}）`;
    return `已刷完目标课时（${targetNode.name}）`;
  }
  if (fallbackLabel) return `已刷完目标节点（${fallbackLabel}）`;
  return '已达节点目标';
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

    if (parsed.mode === 'lessons' || parsed.mode === 'minutes') {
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
    }

    if (parsed.mode === 'node') {
      if (typeof parsed.courseId !== 'string' || !parsed.courseId) return null;
      if (typeof parsed.nodeKey !== 'string' || !parsed.nodeKey) return null;
      return {
        active: true,
        mode: 'node',
        courseId: parsed.courseId,
        nodeKey: parsed.nodeKey,
        nodeType: parsed.nodeType === 'chapter' ? 'chapter' : 'lesson',
        nodeLabel: typeof parsed.nodeLabel === 'string' ? parsed.nodeLabel : '',
        baselineInitialized: Boolean(parsed.baselineInitialized),
        targetAlreadyCompletedAtStart: Boolean(parsed.targetAlreadyCompletedAtStart),
        wasAtOrBeforeTarget: Boolean(parsed.wasAtOrBeforeTarget),
        startedAt: Number.isFinite(parsed.startedAt) ? parsed.startedAt : Date.now(),
        lastTickAt: Number.isFinite(parsed.lastTickAt) ? parsed.lastTickAt : Date.now(),
      };
    }

    return null;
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
// Core state transitions — lessons / minutes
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
  if (state.mode === 'minutes') {
    return state.elapsedSeconds >= state.target;
  }
  return false;
}

/**
 * Start a new limit run or resume an unfinished persisted run of the same mode
 * (for 'lessons' and 'minutes').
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
 * Update limit mode or target value while potentially running (lessons/minutes).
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

// ---------------------------------------------------------------------------
// Core state transitions — target course node (chapter / lesson)
// ---------------------------------------------------------------------------

/**
 * Check whether the configured node target applies to the given courseId.
 * @param {{ courseId: string, nodeKey: string, nodeCourseId: string }} cfg
 * @returns {boolean}
 */
function isNodeTargetConfiguredForCourse(cfg) {
  if (!cfg || !cfg.nodeKey || !cfg.courseId) return false;
  if (cfg.nodeCourseId && cfg.nodeCourseId !== cfg.courseId) return false;
  return true;
}

/**
 * Start or resume a node-targeted study limit run.
 *
 * @param {{ courseId: string, nodeKey: string, nodeCourseId: string, nodeLabel?: string }} nodeConfig
 * @param {CourseCatalog|null} catalog
 * @param {number} [now=Date.now()]
 * @returns {{ state: StudyLimitState|null, resumed: boolean, reached: boolean, reason: string|null, label: string }}
 */
export function initOrResumeNodeLimit(nodeConfig, catalog, now = Date.now()) {
  if (!isNodeTargetConfiguredForCourse(nodeConfig)) {
    resetLimitState();
    return { state: null, resumed: false, reached: false, reason: null, label: '' };
  }

  const { courseId, nodeKey, nodeLabel = '' } = nodeConfig;
  const matchingCatalog = catalog && catalog.courseId === courseId ? catalog : null;
  const targetNode = matchingCatalog ? matchingCatalog.byKey.get(nodeKey) || null : null;
  const resolvedLabel = formatTargetNodeLabel(targetNode, nodeLabel);

  const existing = _state || readPersistedState();
  if (existing && existing.active && existing.mode === 'node'
      && existing.courseId === courseId && existing.nodeKey === nodeKey) {
    const ageMs = now - existing.lastTickAt;
    if (ageMs >= 0 && ageMs <= STUDY_LIMIT_CONFIG.RESUME_MAX_AGE_MS) {
      _state = {
        ...existing,
        nodeType: targetNode ? targetNode.type : existing.nodeType,
        nodeLabel: resolvedLabel || existing.nodeLabel,
        lastTickAt: now,
      };
      writePersistedState(_state);

      if (matchingCatalog && targetNode) {
        const evalRes = evaluateNodeLimitOnProgress(matchingCatalog, now);
        return {
          state: _state,
          resumed: true,
          reached: evalRes.reached,
          reason: evalRes.reason,
          label: _state.nodeLabel,
        };
      }

      debug(`StudyLimit: resumed node run (${_state.nodeLabel || nodeKey})`);
      return { state: _state, resumed: true, reached: false, reason: null, label: _state.nodeLabel };
    }
  }

  const wasAtOrBefore = targetNode ? isCurrentAtOrBeforeTarget(matchingCatalog, targetNode) : false;
  const alreadyCompleted = targetNode ? targetNode.completed : false;

  _state = {
    active: true,
    mode: 'node',
    courseId,
    nodeKey,
    nodeType: targetNode ? targetNode.type : (nodeKey.startsWith('chapter:') ? 'chapter' : 'lesson'),
    nodeLabel: resolvedLabel,
    baselineInitialized: Boolean(targetNode),
    targetAlreadyCompletedAtStart: alreadyCompleted,
    wasAtOrBeforeTarget: wasAtOrBefore,
    startedAt: now,
    lastTickAt: now,
  };
  writePersistedState(_state);

  // If the target node is already completed AND the player is already strictly past it
  // (or there is no unfinished current lesson left), stop immediately.
  if (targetNode && alreadyCompleted && !wasAtOrBefore) {
    return {
      state: _state,
      resumed: false,
      reached: true,
      reason: formatTargetReachedReason(targetNode, resolvedLabel),
      label: resolvedLabel,
    };
  }

  debug(`StudyLimit: started new node run (${resolvedLabel || nodeKey})`);
  return { state: _state, resumed: false, reached: false, reason: null, label: resolvedLabel };
}

/**
 * Update node limit config while potentially running.
 *
 * @param {{ courseId: string, nodeKey: string, nodeCourseId: string, nodeLabel?: string }} nodeConfig
 * @param {CourseCatalog|null} catalog
 * @param {boolean} autoCourseEnabled
 * @param {number} [now=Date.now()]
 * @returns {{ state: StudyLimitState|null, reached: boolean, reason: string|null, label: string, changed: boolean }}
 */
export function updateNodeLimitConfig(nodeConfig, catalog, autoCourseEnabled, now = Date.now()) {
  if (!autoCourseEnabled || !isNodeTargetConfiguredForCourse(nodeConfig)) {
    resetLimitState();
    return { state: null, reached: false, reason: null, label: '', changed: false };
  }

  if (_state && _state.active && _state.mode === 'node'
      && _state.courseId === nodeConfig.courseId
      && _state.nodeKey === nodeConfig.nodeKey) {
    const evalRes = catalog ? evaluateNodeLimitOnProgress(catalog, now) : { reached: false, reason: null };
    return {
      state: _state,
      reached: evalRes.reached,
      reason: evalRes.reason,
      label: _state.nodeLabel || nodeConfig.nodeLabel || '',
      changed: false,
    };
  }

  // Target node changed (or switched from another mode) — start fresh baseline
  resetLimitState();
  const res = initOrResumeNodeLimit(nodeConfig, catalog, now);
  return {
    state: res.state,
    reached: res.reached,
    reason: res.reason,
    label: res.label,
    changed: true,
  };
}

/**
 * Evaluate node-limit completion against the latest parsed course catalog.
 *
 * @param {CourseCatalog|null} catalog
 * @param {number} [now=Date.now()]
 * @returns {{ reached: boolean, reason: string|null, state: StudyLimitState|null }}
 */
export function evaluateNodeLimitOnProgress(catalog, now = Date.now()) {
  if (!_state || !_state.active || _state.mode !== 'node' || !catalog) {
    return { reached: false, reason: null, state: _state };
  }
  if (catalog.courseId !== _state.courseId) {
    return { reached: false, reason: null, state: _state };
  }

  const targetNode = catalog.byKey.get(_state.nodeKey) || null;
  if (!targetNode) {
    return { reached: false, reason: null, state: _state };
  }

  let dirty = false;
  const freshLabel = formatTargetNodeLabel(targetNode, _state.nodeLabel);
  if (freshLabel && freshLabel !== _state.nodeLabel) {
    _state.nodeLabel = freshLabel;
    dirty = true;
  }
  if (targetNode.type !== _state.nodeType) {
    _state.nodeType = targetNode.type;
    dirty = true;
  }

  // Deferred baseline init when React course data wasn't ready during startCourseMonitor()
  if (!_state.baselineInitialized) {
    _state.baselineInitialized = true;
    _state.targetAlreadyCompletedAtStart = targetNode.completed;
    _state.wasAtOrBeforeTarget = isCurrentAtOrBeforeTarget(catalog, targetNode);
    _state.lastTickAt = now;
    writePersistedState(_state);

    if (targetNode.completed && !_state.wasAtOrBeforeTarget) {
      return {
        reached: true,
        reason: formatTargetReachedReason(targetNode, _state.nodeLabel),
        state: _state,
      };
    }
    return { reached: false, reason: null, state: _state };
  }

  if (isCurrentAtOrBeforeTarget(catalog, targetNode) && !_state.wasAtOrBeforeTarget) {
    _state.wasAtOrBeforeTarget = true;
    dirty = true;
  }

  // Stop Condition 1: target node was unfinished at start and is now 100% completed in React state
  if (!_state.targetAlreadyCompletedAtStart && targetNode.completed) {
    return {
      reached: true,
      reason: formatTargetReachedReason(targetNode, _state.nodeLabel),
      state: _state,
    };
  }

  // Stop Condition 2: we were playing at/before target and platform moved strictly past target
  // (only when target is genuinely completed or we were replaying an already-completed node)
  if (_state.wasAtOrBeforeTarget
      && (targetNode.completed || _state.targetAlreadyCompletedAtStart)
      && isCurrentStrictlyAfterTarget(catalog, targetNode)) {
    return {
      reached: true,
      reason: formatTargetReachedReason(targetNode, _state.nodeLabel),
      state: _state,
    };
  }

  if (dirty || now - _lastPersistAt >= STUDY_LIMIT_CONFIG.PERSIST_INTERVAL_MS * 3) {
    _state.lastTickAt = now;
    writePersistedState(_state);
  }

  return { reached: false, reason: null, state: _state };
}

/**
 * Evaluate node-limit completion immediately when the active <video> fires `ended`.
 *
 * For unfinished targets, requires Baifenwang's React state to confirm real
 * completion (`studyStatus === 3` or `studyRate >= 98`) before stopping
 * immediately; otherwise returns `pendingSync: true` so the caller waits for
 * React state sync instead of falsely stopping on a cache/buffering glitch.
 *
 * @param {CourseCatalog|null} catalog
 * @param {string|null} [endedLessonKey=null]
 * @returns {{ reached: boolean, pendingSync?: boolean, reason: string|null, state: StudyLimitState|null }}
 */
export function evaluateNodeLimitOnVideoEnded(catalog, endedLessonKey = null) {
  if (!_state || !_state.active || _state.mode !== 'node' || !catalog) {
    return { reached: false, reason: null, state: _state };
  }
  if (catalog.courseId !== _state.courseId) {
    return { reached: false, reason: null, state: _state };
  }

  const targetNode = catalog.byKey.get(_state.nodeKey) || null;
  const endedLesson = (endedLessonKey ? catalog.byKey.get(endedLessonKey) : null) || catalog.currentLesson;
  if (!targetNode || !endedLesson || endedLesson.type !== 'lesson') {
    return { reached: false, reason: null, state: _state };
  }

  const endedConfirmedNearComplete = endedLesson.completed || (endedLesson.studyRate || 0) >= 98;

  if (targetNode.type === 'lesson') {
    if (endedLesson.key === targetNode.key) {
      if (_state.targetAlreadyCompletedAtStart || endedConfirmedNearComplete) {
        return {
          reached: true,
          reason: formatTargetReachedReason(targetNode, _state.nodeLabel),
          state: _state,
        };
      }
      // Video ended but Baifenwang progress is still well below 100% — wait for sync check
      return { reached: false, pendingSync: true, reason: null, state: _state };
    }
    return { reached: false, reason: null, state: _state };
  }

  // Target is a chapter
  if (endedLesson.chapterKey !== targetNode.key || targetNode.lessons.length === 0) {
    return { reached: false, reason: null, state: _state };
  }

  if (!_state.targetAlreadyCompletedAtStart) {
    // Normal run: if every other lesson in the chapter is already completed,
    // verify this final unfinished lesson is actually at ~100% before stopping.
    const allOthersDone = targetNode.lessons.every(
      (l) => l.key === endedLesson.key || l.completed,
    );
    if (allOthersDone) {
      if (endedConfirmedNearComplete) {
        return {
          reached: true,
          reason: formatTargetReachedReason(targetNode, _state.nodeLabel),
          state: _state,
        };
      }
      return { reached: false, pendingSync: true, reason: null, state: _state };
    }
  } else {
    // Replaying an already-completed chapter: stop after its final lesson finishes.
    const lastLesson = targetNode.lessons[targetNode.lessons.length - 1];
    if (lastLesson && endedLesson.key === lastLesson.key) {
      return {
        reached: true,
        reason: formatTargetReachedReason(targetNode, _state.nodeLabel),
        state: _state,
      };
    }
  }

  return { reached: false, reason: null, state: _state };
}

/**
 * Clear active and persisted limit state.
 */
export function resetLimitState() {
  _state = null;
  writePersistedState(null);
}

/**
 * Synchronously flush active run state before page unload.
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
 * Build a UI-friendly snapshot for node mode.
 * @param {boolean} autoCourseEnabled
 * @param {{
 *   courseId?: string,
 *   nodeKey?: string,
 *   nodeCourseId?: string,
 *   nodeLabel?: string,
 *   catalog?: CourseCatalog|null,
 *   videoProgress?: number,
 * }|null} nodeContext
 */
function buildNodeLimitSnapshot(autoCourseEnabled, nodeContext) {
  const courseId = nodeContext?.courseId || '';
  const nodeKey = nodeContext?.nodeKey || '';
  const nodeCourseId = nodeContext?.nodeCourseId || '';
  const nodeLabel = nodeContext?.nodeLabel || '';
  const catalog = nodeContext?.catalog || null;
  const videoProgress = nodeContext?.videoProgress || 0;

  if (!nodeKey || (nodeCourseId && courseId && nodeCourseId !== courseId)) {
    return {
      mode: 'node',
      active: false,
      reached: false,
      pct: 0,
      label: '未选择目标节点',
      detail: '请在上方选择要刷到的章节或课时',
      canReset: false,
    };
  }

  if (!catalog || catalog.flatLessons.length === 0) {
    return {
      mode: 'node',
      active: Boolean(autoCourseEnabled),
      reached: false,
      pct: 0,
      label: nodeLabel ? `停在：${nodeLabel}` : '等待课程目录加载…',
      detail: autoCourseEnabled ? '课程目录加载后自动监控目标节点' : '开启「自动刷课」后生效',
      canReset: false,
    };
  }

  const targetNode = catalog.byKey.get(nodeKey) || null;
  if (!targetNode) {
    return {
      mode: 'node',
      active: false,
      reached: false,
      pct: 0,
      label: '目标节点未匹配',
      detail: '当前课程未找到所选节点，请重新选择',
      canReset: false,
    };
  }

  const targetEndIndex = getTargetEndGlobalIndex(targetNode);
  const current = catalog.currentLesson;
  const currentIndex = current ? current.globalIndex : -1;
  const lessonsUpToTarget = targetEndIndex >= 0 ? catalog.flatLessons.slice(0, targetEndIndex + 1) : [];

  // Count unfinished lessons remaining on the path from current to target (inclusive)
  let unfinishedRemaining = [];
  if (currentIndex >= 0 && currentIndex <= targetEndIndex) {
    if (targetNode.type === 'chapter' && current.chapterKey === targetNode.key) {
      unfinishedRemaining = targetNode.lessons.filter((l) => !l.completed);
    } else {
      unfinishedRemaining = catalog.flatLessons
        .slice(currentIndex, targetEndIndex + 1)
        .filter((l) => !l.completed);
    }
  }

  const remainMin = unfinishedRemaining.reduce((sum, l) => {
    const dur = l.duration || 0;
    const rate = l.studyRate || 0;
    return sum + Math.round(dur * (1 - rate / 100) / 60);
  }, 0);

  let pct = 0;
  if (targetNode.type === 'lesson' && current && current.key === targetNode.key) {
    pct = Math.min(100, Math.max(Math.round(targetNode.studyRate || 0), Math.round(videoProgress || 0)));
  } else if (targetNode.type === 'chapter' && current && current.chapterKey === targetNode.key && targetNode.totalLessons > 0) {
    const vidFrac = current.completed ? 0 : (videoProgress || 0) / 100;
    pct = Math.min(100, Math.round(((targetNode.completedLessons + vidFrac) / targetNode.totalLessons) * 100));
  } else if (lessonsUpToTarget.length > 0) {
    const doneUpToTarget = lessonsUpToTarget.filter((l) => l.completed).length;
    pct = Math.min(100, Math.round((doneUpToTarget / lessonsUpToTarget.length) * 100));
  }

  const label = `停在：${formatTargetNodeLabel(targetNode, nodeLabel)}`;
  const timeHint = remainMin > 0 ? ` · 约 ${remainMin} 分钟` : '';
  const isAlreadyPassed = targetNode.completed && (currentIndex < 0 || currentIndex > targetEndIndex);

  let detail = '';
  if (!autoCourseEnabled) {
    if (isAlreadyPassed) {
      detail = '目标节点已完成，开启「自动刷课」后将立即停止';
    } else if (unfinishedRemaining.length > 0) {
      detail = `距目标还剩 ${unfinishedRemaining.length} 节${timeHint} · 开启「自动刷课」后生效`;
    } else {
      detail = '开启「自动刷课」后，播完目标节点即停';
    }
  } else if (isAlreadyPassed) {
    detail = '目标节点已完成，即将停止';
  } else if (unfinishedRemaining.length > 0) {
    detail = `距目标还剩 ${unfinishedRemaining.length} 节${timeHint}`;
  } else {
    const replayCount = Math.max(1, targetEndIndex - currentIndex + 1);
    detail = `重播模式 · 距目标还剩 ${replayCount} 节`;
  }

  return {
    mode: 'node',
    active: Boolean(autoCourseEnabled && _state && _state.active && _state.mode === 'node'),
    reached: false,
    pct,
    label,
    detail,
    canReset: false,
  };
}

/**
 * Build a UI-friendly snapshot of the current limit status.
 *
 * @param {StudyLimitMode} mode
 * @param {number} lessonsTarget
 * @param {number} minutesTarget
 * @param {boolean} autoCourseEnabled
 * @param {string|null} [reachedSummary=null] - Non-null right after auto-stopping on target
 * @param {Object|null} [nodeContext=null] - Context for 'node' mode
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
  nodeContext = null,
  timerPausedHint = null,
) {
  // Backward-compatible: if caller passed timerPausedHint string as 6th arg
  const resolvedNodeCtx = (nodeContext && typeof nodeContext === 'object') ? nodeContext : null;
  const resolvedPausedHint = typeof nodeContext === 'string' ? nodeContext : timerPausedHint;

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

  if (mode === 'node') {
    return buildNodeLimitSnapshot(autoCourseEnabled, resolvedNodeCtx);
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
  const label = resolvedPausedHint
    ? `剩余 ${formatCountdown(remainSec)}（已暂停计时）`
    : `剩余 ${formatCountdown(remainSec)}`;
  const detail = resolvedPausedHint
    ? `${resolvedPausedHint} · 已有效学习 ${formatCountdown(elapsed)}`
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
