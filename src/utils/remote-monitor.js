/**
 * @file Remote monitoring & push notification client for baifenwang-auto-study.
 *
 * Capabilities:
 *   1. Periodic heartbeat upload to the Cloudflare Worker (/api/v1/monitor/heartbeat),
 *      powering the mobile status dashboard (/monitor) and Cron-based offline alerts.
 *   2. Multi-channel push notifications (Bark, Telegram, Feishu, DingTalk, WeCom,
 *      ServerChan, Custom Webhook) relayed through the Worker (CORS-free) with
 *      direct-fetch fallback when no Worker URL is configured.
 *   3. Alert triggers with per-event toggles and anti-spam cooldowns:
 *      - Study limit / target node reached
 *      - Face verification retry exhaustion / manual intervention needed
 *      - Video stuck / silent stall (no currentTime progress) / offline
 *      - Per-lesson completion and periodic progress reports
 */

import { REMOTE_DEVICE_ID_KEY, REMOTE_MONITOR_CONFIG } from '../config.js';
import { getSetting, onChange } from '../settings.js';
import {
  getDailyQuotaSnapshot,
  formatDailyQuotaLine,
  formatDailyQuotaShort,
  onDailyQuotaChange,
} from './daily-quota.js';
import { info, debug, warn } from './logger.js';

const VALID_CHANNELS = ['none', 'bark', 'telegram', 'feishu', 'dingtalk', 'wecom', 'serverchan', 'webhook'];

/** @type {boolean} Whether the remote monitor lifecycle is running */
let started = false;

/** @type {number} Heartbeat timeout handle */
let heartbeatTimer = 0;

/** @type {number} Periodic progress report interval handle */
let reportTimer = 0;

/** @type {number} Timestamp of last sent heartbeat */
let lastHeartbeatSentAt = 0;

/** @type {number} Last time periodic progress report was sent */
let lastReportSentAt = 0;

/** @type {Map<string, number>} Cooldown map per alert event key */
const lastEventSentAt = new Map();

/** @type {string[]} Ring buffer of recent panel log lines */
const recentLogs = [];

/** @type {Array<(status: { state: string, text: string, lastOkAt: number }) => void>} */
const statusListeners = [];

/** Connection status shown in panel UI */
let connectionStatus = {
  state: 'idle', // 'idle' | 'ok' | 'direct' | 'error'
  text: '未开启',
  lastOkAt: 0,
};

/** Latest runtime snapshot populated by course-processor / builder */
const snapshot = {
  courseId: '',
  courseName: '',
  currentChapter: '',
  currentLesson: '',
  completedLessons: 0,
  totalLessons: 0,
  curChapDone: 0,
  curChapLessons: 0,
  remainingMinutes: 0,
  videoProgress: 0,
  videoPaused: true,
  statusText: '',
  limitSnapshot: null,
};

/** Video silent-stall detector state */
let lastObservedVideoTime = -1;
let lastVideoProgressAt = 0;
let stallAlertFiredForCurrentStall = false;

// ---------------------------------------------------------------------------
// Identity & config helpers
// ---------------------------------------------------------------------------

/**
 * Return a stable per-browser device ID persisted in localStorage.
 * @returns {string}
 */
export function getRemoteDeviceId() {
  try {
    const existing = localStorage.getItem(REMOTE_DEVICE_ID_KEY);
    if (existing && existing.trim()) return existing.trim();
    const generated = `dev-${Math.random().toString(36).slice(2, 10)}`;
    localStorage.setItem(REMOTE_DEVICE_ID_KEY, generated);
    return generated;
  } catch {
    return 'dev-browser';
  }
}

/**
 * Return the human-readable device name (user-configured or fallback deviceId).
 * @returns {string}
 */
export function getRemoteDeviceName() {
  const custom = String(getSetting('remoteDeviceName', '') || '').trim();
  return custom || getRemoteDeviceId();
}

/**
 * Normalize a Cloudflare Worker base URL (strips trailing slashes).
 * @param {string} raw
 * @returns {string}
 */
export function normalizeWorkerEndpoint(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) return '';
  return trimmed;
}

/**
 * Return the active remote monitoring mode ('direct' | 'worker').
 * Falls back gracefully when upgrading from older configs.
 * @returns {'direct'|'worker'}
 */
export function getEffectiveRemoteMode() {
  const mode = getSetting('remoteMode', '');
  if (mode === 'direct' || mode === 'worker') return mode;
  return normalizeWorkerEndpoint(getSetting('remoteEndpoint', '')) ? 'worker' : 'direct';
}

/**
 * Return the active Worker endpoint if running in 'worker' mode, or '' in 'direct' mode.
 * Keeping the saved URL intact lets users switch modes without losing configuration.
 * @returns {string}
 */
export function getEffectiveWorkerEndpoint() {
  if (getEffectiveRemoteMode() !== 'worker') return '';
  return normalizeWorkerEndpoint(getSetting('remoteEndpoint', ''));
}

/**
 * Build the mobile dashboard URL for the configured Worker endpoint.
 * @returns {string}
 */
export function getRemoteDashboardUrl() {
  const endpoint = getEffectiveWorkerEndpoint();
  if (!endpoint) return '';
  const token = String(getSetting('remoteToken', '') || '').trim();
  return token
    ? `${endpoint}/monitor?token=${encodeURIComponent(token)}`
    : `${endpoint}/monitor`;
}

/**
 * Build the one-tap mobile pull URL for the configured Worker endpoint.
 * Opening this URL on phone immediately displays and pushes the latest progress.
 * @returns {string}
 */
export function getRemotePullUrl() {
  const endpoint = getEffectiveWorkerEndpoint();
  if (!endpoint) return '';
  const qs = new URLSearchParams();
  qs.set('device', getRemoteDeviceId());
  const token = String(getSetting('remoteToken', '') || '').trim();
  if (token) qs.set('token', token);
  return `${endpoint}/pull?${qs.toString()}`;
}

function getNotifyConfig() {
  const channel = String(getSetting('remoteNotifyChannel', 'none') || 'none').trim().toLowerCase();
  return {
    channel: VALID_CHANNELS.includes(channel) ? channel : 'none',
    url: String(getSetting('remoteNotifyUrl', '') || '').trim(),
    extra: String(getSetting('remoteNotifyExtra', '') || '').trim(),
  };
}

function setConnectionStatus(state, text, okNow = false) {
  connectionStatus = {
    state,
    text,
    lastOkAt: okNow ? Date.now() : connectionStatus.lastOkAt,
  };
  for (const fn of statusListeners) {
    try { fn(connectionStatus); } catch { /* noop */ }
  }
}

export function getRemoteConnectionStatus() {
  return connectionStatus;
}

export function onRemoteStatusChange(fn) {
  statusListeners.push(fn);
  try { fn(connectionStatus); } catch { /* noop */ }
  return () => {
    const idx = statusListeners.indexOf(fn);
    if (idx >= 0) statusListeners.splice(idx, 1);
  };
}

// ---------------------------------------------------------------------------
// State updates from other modules
// ---------------------------------------------------------------------------

/**
 * Record a UI log line into the ring buffer sent with heartbeats.
 * @param {string} line
 */
export function recordMonitorLog(line) {
  if (!line) return;
  const now = new Date();
  const ts = now.toTimeString().slice(0, 8);
  recentLogs.push(`[${ts}] ${String(line).slice(0, 180)}`);
  while (recentLogs.length > REMOTE_MONITOR_CONFIG.MAX_LOG_LINES) {
    recentLogs.shift();
  }
}

/**
 * Update the status text shown on the remote dashboard.
 * @param {string} text
 */
export function updateMonitorStatusText(text) {
  snapshot.statusText = String(text || '').slice(0, 160);
}

/**
 * Merge latest course/video/limit progress into the monitor snapshot.
 * @param {Object} partial
 */
export function updateMonitorSnapshot(partial) {
  if (!partial || typeof partial !== 'object') return;
  Object.assign(snapshot, partial);
}

// ---------------------------------------------------------------------------
// Network helpers (Worker relay + direct fallback)
// ---------------------------------------------------------------------------

async function fetchWithTimeout(url, options = {}) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), REMOTE_MONITOR_CONFIG.REQUEST_TIMEOUT_MS)
    : 0;

  try {
    return await fetch(url, {
      ...options,
      signal: controller ? controller.signal : undefined,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function buildWorkerHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  const token = String(getSetting('remoteToken', '') || '').trim();
  if (token) headers['X-Monitor-Token'] = token;
  return headers;
}

/**
 * Attempt a direct browser push when no Worker endpoint is configured.
 * Works for CORS-friendly endpoints (Bark, Telegram, CORS-enabled custom webhooks).
 */
async function sendDirectNotification(notifyCfg, payload) {
  const { channel, url, extra } = notifyCfg;
  if (!channel || channel === 'none') {
    return { ok: false, message: '未选择推送渠道' };
  }
  if (!url) {
    return { ok: false, message: '请填写推送地址或 Token' };
  }

  try {
    if (channel === 'bark') {
      const cleanUrl = url.replace(/\/+$/, '');
      const res = await fetchWithTimeout(cleanUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: payload.title,
          body: payload.body,
          group: '百分网刷课',
        }),
      });
      return res.ok
        ? { ok: true, message: 'Bark 直连推送成功' }
        : { ok: false, message: `Bark 返回 HTTP ${res.status}` };
    }

    if (channel === 'telegram') {
      if (!extra) return { ok: false, message: '请填写 Telegram Chat ID' };
      const apiUrl = /^https?:\/\//i.test(url)
        ? `${url.replace(/\/+$/, '')}/sendMessage`
        : `https://api.telegram.org/bot${encodeURIComponent(url)}/sendMessage`;
      const res = await fetchWithTimeout(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: extra,
          text: `${payload.title}\n${payload.body}`,
          disable_web_page_preview: true,
        }),
      });
      return res.ok
        ? { ok: true, message: 'Telegram 推送成功' }
        : { ok: false, message: `Telegram 返回 HTTP ${res.status}` };
    }

    if (channel === 'webhook') {
      const res = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'baifenwang-auto-study',
          ...payload,
          timestamp: new Date().toISOString(),
        }),
      });
      return res.ok
        ? { ok: true, message: 'Webhook 推送成功' }
        : { ok: false, message: `Webhook 返回 HTTP ${res.status}` };
    }

    return {
      ok: false,
      message: `${channel} 渠道受浏览器跨域限制，请填写 Cloudflare Worker 地址中转`,
    };
  } catch (e) {
    const msg = e?.name === 'AbortError'
      ? '请求超时'
      : '直连失败（可能受浏览器 CORS 限制，建议填写 Cloudflare Worker 地址中转）';
    return { ok: false, message: msg };
  }
}

/**
 * Send an alert/notification via Worker relay (preferred) or direct fetch.
 *
 * @param {string} event - 'limit_reached'|'face_failure'|'video_stuck'|'lesson_done'|'progress_report'|'test'
 * @param {{ level?: 'info'|'success'|'warn'|'error', title: string, body: string, data?: Object, force?: boolean }} opts
 * @returns {Promise<{ ok: boolean, message: string }>}
 */
export async function sendRemoteAlert(event, opts) {
  const force = Boolean(opts?.force);
  if (!force && !getSetting('remoteMonitorEnabled', false)) {
    return { ok: false, message: '远程监控未开启' };
  }

  // Cooldown guard (skipped for test & limit_reached)
  if (!force && event !== 'limit_reached' && event !== 'lesson_done') {
    const prev = lastEventSentAt.get(event) || 0;
    if (Date.now() - prev < REMOTE_MONITOR_CONFIG.EVENT_COOLDOWN_MS) {
      debug(`RemoteMonitor: suppressing "${event}" (cooldown active)`);
      return { ok: false, message: '冷却中已跳过' };
    }
  }

  const endpoint = getEffectiveWorkerEndpoint();
  const notifyConfig = getNotifyConfig();
  const dailyQuota = getDailyQuotaSnapshot();
  const payload = {
    deviceId: getRemoteDeviceId(),
    deviceName: getRemoteDeviceName(),
    event,
    level: opts?.level || 'info',
    title: opts?.title || '百分网刷课提醒',
    body: opts?.body || '',
    data: { dailyQuota, ...(opts?.data || {}) },
    notifyConfig,
  };

  if (!endpoint) {
    const directRes = await sendDirectNotification(notifyConfig, payload);
    if (directRes.ok) {
      lastEventSentAt.set(event, Date.now());
      setConnectionStatus('direct', '直连推送正常', true);
    } else if (!force) {
      warn(`RemoteMonitor: direct alert "${event}" failed: ${directRes.message}`);
    }
    return directRes;
  }

  try {
    const res = await fetchWithTimeout(`${endpoint}/api/v1/monitor/notify`, {
      method: 'POST',
      headers: buildWorkerHeaders(),
      body: JSON.stringify(payload),
    });

    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      setConnectionStatus('error', '密钥错误 (401)');
      return { ok: false, message: 'Worker 认证失败（401），请检查访问密钥 Token' };
    }
    if (res.ok && data.ok !== false) {
      lastEventSentAt.set(event, Date.now());
      setConnectionStatus('ok', 'Worker 已连接', true);
      return { ok: true, message: `推送成功 (${data.delivery?.channel || notifyConfig.channel})` };
    }

    const errMsg = data.delivery?.error || data.message || `HTTP ${res.status}`;
    warn(`RemoteMonitor: worker relay failed for "${event}": ${errMsg}`);
    return { ok: false, message: `推送失败：${errMsg}` };
  } catch (e) {
    const msg = e?.name === 'AbortError' ? '连接 Worker 超时' : `连接 Worker 失败: ${e?.message || e}`;
    setConnectionStatus('error', '连接失败');
    warn(`RemoteMonitor: ${msg}`);
    return { ok: false, message: msg };
  }
}

/**
 * Upload current status heartbeat to Cloudflare Worker.
 * @param {boolean} [force=false]
 * @returns {Promise<boolean>}
 */
export async function sendHeartbeat(force = false, bypassEnabled = false) {
  if (!bypassEnabled && !getSetting('remoteMonitorEnabled', false)) return false;

  const mode = getEffectiveRemoteMode();
  const endpoint = getEffectiveWorkerEndpoint();
  if (!endpoint) {
    const cfg = getNotifyConfig();
    if (mode === 'worker') {
      setConnectionStatus('idle', '待填 Worker 地址');
    } else if (cfg.channel !== 'none' && cfg.url) {
      setConnectionStatus('direct', '直连推送中');
    } else {
      setConnectionStatus('idle', '待配置推送渠道');
    }
    return false;
  }

  const now = Date.now();
  if (!force && now - lastHeartbeatSentAt < REMOTE_MONITOR_CONFIG.HEARTBEAT_MIN_GAP_MS) {
    return false;
  }
  lastHeartbeatSentAt = now;

  const body = {
    deviceId: getRemoteDeviceId(),
    deviceName: getRemoteDeviceName(),
    courseId: snapshot.courseId,
    courseName: snapshot.courseName,
    currentChapter: snapshot.currentChapter,
    currentLesson: snapshot.currentLesson,
    completedLessons: snapshot.completedLessons,
    totalLessons: snapshot.totalLessons,
    curChapDone: snapshot.curChapDone,
    curChapLessons: snapshot.curChapLessons,
    remainingMinutes: snapshot.remainingMinutes,
    videoProgress: snapshot.videoProgress,
    videoPaused: snapshot.videoPaused,
    autoCourse: getSetting('autoCourse', false),
    faceAutoClick: getSetting('faceAutoClick', true),
    statusText: snapshot.statusText,
    limitSnapshot: snapshot.limitSnapshot,
    dailyQuota: getDailyQuotaSnapshot(),
    offlineAlertEnabled: getSetting('remoteAlertVideoStuck', true),
    offlineThresholdMin: getSetting('remoteOfflineThresholdMin', REMOTE_MONITOR_CONFIG.DEFAULT_OFFLINE_THRESHOLD_MIN),
    notifyConfig: getNotifyConfig(),
    recentLogs: recentLogs.slice(-REMOTE_MONITOR_CONFIG.MAX_LOG_LINES),
    force: Boolean(force),
  };

  try {
    const res = await fetchWithTimeout(`${endpoint}/api/v1/monitor/heartbeat`, {
      method: 'POST',
      headers: buildWorkerHeaders(),
      body: JSON.stringify(body),
    });

    if (res.status === 401) {
      setConnectionStatus('error', '密钥错误 (401)');
      return false;
    }
    if (!res.ok) {
      setConnectionStatus('error', `心跳失败 (${res.status})`);
      return false;
    }

    const data = await res.json().catch(() => ({}));
    setConnectionStatus(
      'ok',
      data.kvEnabled === false ? 'Worker 已连 (未绑KV)' : 'Worker 在线同步中',
      true,
    );
    return true;
  } catch (e) {
    debug('RemoteMonitor: heartbeat failed:', e?.message || e);
    setConnectionStatus('error', 'Worker 连接失败');
    return false;
  }
}

// ---------------------------------------------------------------------------
// Domain-specific alert helpers
// ---------------------------------------------------------------------------

function buildProgressSummaryLines(extraLines = []) {
  const quota = getDailyQuotaSnapshot();
  const lines = [
    `设备：${getRemoteDeviceName()}`,
    formatDailyQuotaLine(quota),
    snapshot.courseName ? `课程：${snapshot.courseName}` : '',
    snapshot.currentLesson
      ? `当前：${snapshot.currentLesson}${snapshot.currentChapter ? `（${snapshot.currentChapter}）` : ''}`
      : '',
    snapshot.totalLessons > 0
      ? `课程总进度：${snapshot.completedLessons}/${snapshot.totalLessons} 节${snapshot.remainingMinutes > 0 ? `（预计剩余 ${snapshot.remainingMinutes} 分钟）` : ''}`
      : '',
    ...extraLines,
  ];
  return lines.filter(Boolean).join('\n');
}

/**
 * Notify when study limit (lessons / minutes / target chapter or lesson node / daily quota) is reached.
 * @param {string} reasonText
 */
export function notifyLimitReached(reasonText) {
  if (!getSetting('remoteMonitorEnabled', false)) return;
  sendHeartbeat(true);
  if (!getSetting('remoteAlertLimitReached', true)) return;

  sendRemoteAlert('limit_reached', {
    level: 'success',
    title: `🎯 刷课达标已停止（${formatDailyQuotaShort()}）— ${getRemoteDeviceName()}`,
    body: buildProgressSummaryLines([
      `停止原因：${reasonText}`,
      '已自动暂停视频并关闭自动刷课（过人脸设置已保留）。',
    ]),
    data: { reason: reasonText },
  });
}

/**
 * Notify when face verification retries exhaust or require manual intervention.
 * @param {string} detailText
 */
export function notifyFaceFailure(detailText) {
  if (!getSetting('remoteMonitorEnabled', false)) return;
  sendHeartbeat(true);
  if (!getSetting('remoteAlertFaceFailure', true)) return;

  sendRemoteAlert('face_failure', {
    level: 'error',
    title: `🚨 人脸验证异常需处理 — ${getRemoteDeviceName()}`,
    body: buildProgressSummaryLines([
      `异常详情：${detailText}`,
      '请尽快检查页面并手动完成验证或切换真实摄像头。',
    ]),
    data: { detail: detailText },
  });
}

/**
 * Notify when video playback stalls or auto-resume fails.
 * @param {string} detailText
 */
export function notifyVideoStuck(detailText) {
  if (!getSetting('remoteMonitorEnabled', false)) return;
  sendHeartbeat(true);
  if (!getSetting('remoteAlertVideoStuck', true)) return;

  sendRemoteAlert('video_stuck', {
    level: 'warn',
    title: `⚠️ 视频播放异常/卡住 — ${getRemoteDeviceName()}`,
    body: buildProgressSummaryLines([
      `异常详情：${detailText}`,
      `当前视频进度：${snapshot.videoProgress}%${snapshot.videoPaused ? '（已暂停）' : ''}`,
    ]),
    data: { detail: detailText, videoProgress: snapshot.videoProgress },
  });
}

/**
 * Notify when a single lesson finishes playing.
 * @param {string} lessonName
 * @param {string} [limitText='']
 */
export function notifyLessonCompleted(lessonName, limitText = '') {
  if (!getSetting('remoteMonitorEnabled', false)) return;
  sendHeartbeat(true);
  if (!getSetting('remoteAlertLessonDone', true)) return;

  sendRemoteAlert('lesson_done', {
    level: 'info',
    title: `✅ 已完成一节课（${formatDailyQuotaShort()}）— ${getRemoteDeviceName()}`,
    body: buildProgressSummaryLines([
      lessonName ? `刚完成：${lessonName}` : '',
      limitText ? `单次限额：${limitText}` : '',
    ]),
    data: { lessonName },
  });
}

/**
 * Send periodic progress summary report.
 */
function sendPeriodicProgressReport() {
  if (!getSetting('remoteMonitorEnabled', false)) return;
  if (!getSetting('autoCourse', false)) return;
  const intervalMin = Number(getSetting('remoteReportIntervalMin', REMOTE_MONITOR_CONFIG.DEFAULT_REPORT_INTERVAL_MIN)) || 0;
  if (intervalMin <= 0) return;

  const now = Date.now();
  if (now - lastReportSentAt < intervalMin * 60 * 1000 - 15000) return;
  lastReportSentAt = now;

  const limitLine = snapshot.limitSnapshot && snapshot.limitSnapshot.mode !== 'none'
    ? `单次限额：${snapshot.limitSnapshot.label}（${snapshot.limitSnapshot.detail}）`
    : '';

  sendRemoteAlert('progress_report', {
    level: 'info',
    title: `📊 定时进度汇报（${formatDailyQuotaShort()}）— ${getRemoteDeviceName()}`,
    body: buildProgressSummaryLines([
      `视频播放：${snapshot.videoProgress}%${snapshot.videoPaused ? '（暂停）' : '（播放中）'}`,
      limitLine,
    ]),
  });
}

/**
 * Check whether video playback has silently stalled (currentTime unchanged for STUCK_NO_PROGRESS_S).
 * Called periodically from course-processor's pushProgress().
 *
 * @param {{ currentTime: number, duration: number, paused: boolean, ended: boolean }} videoInfo
 * @param {number} [now=Date.now()]
 */
export function checkVideoStall(videoInfo, now = Date.now()) {
  if (!getSetting('autoCourse', false) || !videoInfo || videoInfo.duration <= 0 || videoInfo.ended) {
    lastObservedVideoTime = -1;
    lastVideoProgressAt = 0;
    stallAlertFiredForCurrentStall = false;
    return;
  }

  const curTime = Number(videoInfo.currentTime) || 0;
  if (lastObservedVideoTime < 0 || Math.abs(curTime - lastObservedVideoTime) >= 0.5) {
    lastObservedVideoTime = curTime;
    lastVideoProgressAt = now;
    stallAlertFiredForCurrentStall = false;
    return;
  }

  const stalledSec = (now - lastVideoProgressAt) / 1000;
  if (!stallAlertFiredForCurrentStall && stalledSec >= REMOTE_MONITOR_CONFIG.STUCK_NO_PROGRESS_S) {
    stallAlertFiredForCurrentStall = true;
    const min = Math.round(stalledSec / 60);
    notifyVideoStuck(`视频画面已连续 ${min} 分钟无进度推进（可能缓冲卡死、被弹窗阻断或需登录）`);
  }
}

/**
 * Send a test notification (and test Worker heartbeat if endpoint is configured).
 * @returns {Promise<{ ok: boolean, message: string }>}
 */
export async function sendTestNotification() {
  const mode = getEffectiveRemoteMode();
  const endpoint = getEffectiveWorkerEndpoint();
  const notifyCfg = getNotifyConfig();

  if (mode === 'worker' && !endpoint) {
    return { ok: false, message: '请先填写有效的 Cloudflare Worker 地址（以 http:// 或 https:// 开头）' };
  }

  // If Worker is configured, test heartbeat too even if channel is 'none'
  if (endpoint && notifyCfg.channel === 'none') {
    const hbOk = await sendHeartbeat(true, true);
    return hbOk
      ? { ok: true, message: 'Worker 心跳连通成功（当前仅使用看板，未开启消息推送）' }
      : { ok: false, message: 'Worker 连接失败，请检查地址和访问密钥' };
  }

  if (endpoint) {
    await sendHeartbeat(true, true);
  }

  return sendRemoteAlert('test', {
    level: 'info',
    force: true,
    title: `🔔 测试推送 — ${getRemoteDeviceName()}`,
    body: buildProgressSummaryLines([
      '这是一条来自「百分网自动刷课助手」的远程监控测试消息。',
      endpoint ? `监控看板：${endpoint}/monitor` : '当前为直连推送模式（未启用 Worker 中继）',
    ]),
  });
}

// ---------------------------------------------------------------------------
// Lifecycle timers
// ---------------------------------------------------------------------------

function scheduleNextHeartbeat() {
  clearTimeout(heartbeatTimer);
  heartbeatTimer = 0;
  if (!started || !getSetting('remoteMonitorEnabled', false)) return;

  heartbeatTimer = setTimeout(async () => {
    await sendHeartbeat(false);
    scheduleNextHeartbeat();
  }, REMOTE_MONITOR_CONFIG.HEARTBEAT_INTERVAL_MS);
}

function restartReportTimer() {
  clearInterval(reportTimer);
  reportTimer = 0;
  if (!started || !getSetting('remoteMonitorEnabled', false)) return;

  const intervalMin = Number(getSetting('remoteReportIntervalMin', REMOTE_MONITOR_CONFIG.DEFAULT_REPORT_INTERVAL_MIN)) || 0;
  if (intervalMin <= 0) return;

  if (!lastReportSentAt) lastReportSentAt = Date.now();
  // Poll every 30s so interval changes take effect promptly
  reportTimer = setInterval(sendPeriodicProgressReport, 30 * 1000);
}

/**
 * Start the remote monitoring lifecycle (idempotent).
 */
export function startRemoteMonitor() {
  if (started) return;
  started = true;

  if (getSetting('remoteMonitorEnabled', false)) {
    info('RemoteMonitor: started');
    sendHeartbeat(true);
    scheduleNextHeartbeat();
    restartReportTimer();
  } else {
    setConnectionStatus('idle', '未开启');
  }
}

/**
 * Stop all remote monitoring timers.
 */
export function stopRemoteMonitor() {
  started = false;
  clearTimeout(heartbeatTimer);
  heartbeatTimer = 0;
  clearInterval(reportTimer);
  reportTimer = 0;
}

// React to setting changes dynamically
function onRemoteConfigChange() {
  if (!getSetting('remoteMonitorEnabled', false)) {
    clearTimeout(heartbeatTimer);
    heartbeatTimer = 0;
    clearInterval(reportTimer);
    reportTimer = 0;
    setConnectionStatus('idle', '未开启');
    return;
  }

  if (!started) started = true;
  sendHeartbeat(true);
  scheduleNextHeartbeat();
  restartReportTimer();
}

onChange('remoteMonitorEnabled', onRemoteConfigChange);
onChange('remoteMode', onRemoteConfigChange);
onChange('remoteEndpoint', onRemoteConfigChange);
onChange('remoteToken', onRemoteConfigChange);
onChange('remoteDeviceName', () => { if (getSetting('remoteMonitorEnabled', false)) sendHeartbeat(true); });
onChange('remoteNotifyChannel', () => { if (getSetting('remoteMonitorEnabled', false)) sendHeartbeat(true); });
onChange('remoteNotifyUrl', () => { if (getSetting('remoteMonitorEnabled', false)) sendHeartbeat(true); });
onChange('remoteNotifyExtra', () => { if (getSetting('remoteMonitorEnabled', false)) sendHeartbeat(true); });
onChange('remoteOfflineThresholdMin', () => { if (getSetting('remoteMonitorEnabled', false)) sendHeartbeat(true); });
onChange('remoteAlertVideoStuck', () => { if (getSetting('remoteMonitorEnabled', false)) sendHeartbeat(true); });
onChange('remoteReportIntervalMin', restartReportTimer);
onChange('autoCourse', () => {
  if (getSetting('remoteMonitorEnabled', false)) {
    lastReportSentAt = Date.now();
    sendHeartbeat(true);
    restartReportTimer();
  }
});
onDailyQuotaChange(() => {
  if (getSetting('remoteMonitorEnabled', false)) {
    sendHeartbeat(true);
  }
});
