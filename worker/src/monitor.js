/**
 * @file Remote monitoring, multi-channel push relay, offline detection, and
 * mobile status dashboard for baifenwang-auto-study Cloudflare Worker.
 *
 * Endpoints (mounted under worker/src/index.js):
 *   POST   /api/v1/monitor/heartbeat        Upsert device status & heartbeat
 *   POST   /api/v1/monitor/notify           Relay push notification + record alert
 *   GET    /api/v1/monitor/status           List devices, online state, alerts, logs
 *   DELETE /api/v1/monitor/devices/:id      Remove a device record
 *   GET    /monitor                         Mobile-friendly live status dashboard
 *
 * Scheduled Cron:
 *   checkOfflineDevices(env)                Alerts when an active device misses heartbeats
 *
 * Storage:
 *   Uses Cloudflare KV binding `env.MONITOR_KV` when configured (required for
 *   multi-isolate persistence and Cron offline alerts); falls back to an
 *   in-memory Map when KV is not yet bound so basic relay works out-of-the-box.
 */

const KV_INDEX_KEY = 'monitor:devices:index';
const KV_DEVICE_PREFIX = 'monitor:device:';
const DEVICE_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const MAX_DEVICES = 30;
const MAX_ALERTS_PER_DEVICE = 25;
const MAX_LOGS_PER_DEVICE = 25;
const DEFAULT_OFFLINE_THRESHOLD_MIN = 15;
const HEARTBEAT_KV_MIN_INTERVAL_MS = 5 * 60 * 1000; // Persist routine heartbeats to KV at most once per 5 min
const MIN_EFFECTIVE_OFFLINE_THRESHOLD_MIN = 12; // Guard against false offline alerts when old clients send 3 min

/** In-memory fallback store when KV is not bound. */
const memoryStore = new Map();

// ---------------------------------------------------------------------------
// Response & security helpers
// ---------------------------------------------------------------------------

export function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Accept, Content-Type, X-Monitor-Token, Authorization',
    ...extra,
  };
}

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: corsHeaders({ 'Content-Type': 'application/json; charset=utf-8' }),
  });
}

function htmlResp(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

/**
 * Constant-time string comparison for bearer/monitor tokens.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/**
 * Verify request authentication when `env.MONITOR_TOKEN` is configured.
 * @param {Request} request
 * @param {URL} url
 * @param {Record<string, any>} env
 * @returns {boolean}
 */
function isAuthorized(request, url, env) {
  const expected = typeof env?.MONITOR_TOKEN === 'string' ? env.MONITOR_TOKEN.trim() : '';
  if (!expected) return true; // Token auth not configured

  const headerToken = (request.headers.get('X-Monitor-Token') || '').trim();
  const authHeader = (request.headers.get('Authorization') || '').trim();
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const queryToken = (url.searchParams.get('token') || '').trim();

  return safeEqual(headerToken, expected)
    || safeEqual(bearerToken, expected)
    || safeEqual(queryToken, expected);
}

/**
 * Guard outbound webhook URLs against SSRF (blocks loopback/private/link-local hosts).
 * @param {string} rawUrl
 * @returns {URL|null}
 */
export function parseSafeOutboundUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return null;

  // Reject localhost, link-local, metadata, and RFC1918 / IPv6 private addresses
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host === '0.0.0.0'
    || host === '::1'
    || host === '::'
    || host.startsWith('fc')
    || host.startsWith('fd')
    || host.startsWith('fe80')
    || /^127\./.test(host)
    || /^10\./.test(host)
    || /^169\.254\./.test(host)
    || /^192\.168\./.test(host)
    || /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
  ) {
    return null;
  }

  return parsed;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function sanitizeDeviceId(raw) {
  const cleaned = String(raw || '').trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64);
  return cleaned || 'default-device';
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function formatAgeZh(ageMs) {
  const sec = Math.max(0, Math.round(ageMs / 1000));
  if (sec < 10) return '刚刚';
  if (sec < 60) return `${sec} 秒前`;
  if (sec < 3600) return `${Math.round(sec / 60)} 分钟前`;
  return `${(sec / 3600).toFixed(1)} 小时前`;
}

/**
 * Build clickable mobile pull & dashboard URLs hosted on this Worker.
 * @param {string} origin
 * @param {string} deviceId
 * @param {Record<string, any>} env
 * @returns {{ pullUrl: string, dashboardUrl: string }|null}
 */
function buildActionLinks(origin, deviceId, env) {
  const cleanOrigin = String(origin || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(cleanOrigin)) return null;

  const token = typeof env?.MONITOR_TOKEN === 'string' ? env.MONITOR_TOKEN.trim() : '';
  const pullQs = new URLSearchParams();
  if (deviceId) pullQs.set('device', deviceId);
  if (token) pullQs.set('token', token);
  const pullQuery = pullQs.toString();

  const dashQuery = token ? `?token=${encodeURIComponent(token)}` : '';
  return {
    pullUrl: `${cleanOrigin}/pull${pullQuery ? `?${pullQuery}` : ''}`,
    dashboardUrl: `${cleanOrigin}/monitor${dashQuery}`,
  };
}

// ---------------------------------------------------------------------------
// Storage adapter (Cloudflare KV with in-memory fallback)
// ---------------------------------------------------------------------------

async function storageGetJson(env, key) {
  if (env?.MONITOR_KV) {
    const raw = await env.MONITOR_KV.get(key);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }
  const entry = memoryStore.get(key);
  return entry ? JSON.parse(JSON.stringify(entry)) : null;
}

async function storagePutJson(env, key, value, ttlSec = DEVICE_TTL_SECONDS) {
  if (env?.MONITOR_KV) {
    await env.MONITOR_KV.put(key, JSON.stringify(value), { expirationTtl: ttlSec });
    return;
  }
  memoryStore.set(key, JSON.parse(JSON.stringify(value)));
}

async function storageDelete(env, key) {
  if (env?.MONITOR_KV) {
    await env.MONITOR_KV.delete(key);
    return;
  }
  memoryStore.delete(key);
}

async function listDeviceIds(env) {
  const list = await storageGetJson(env, KV_INDEX_KEY);
  return Array.isArray(list) ? list : [];
}

async function registerDeviceId(env, deviceId) {
  const ids = await listDeviceIds(env);
  if (ids.includes(deviceId)) return;
  const next = [deviceId, ...ids].slice(0, MAX_DEVICES);
  await storagePutJson(env, KV_INDEX_KEY, next, DEVICE_TTL_SECONDS * 4);
}

async function unregisterDeviceId(env, deviceId) {
  const ids = await listDeviceIds(env);
  const next = ids.filter((id) => id !== deviceId);
  await storagePutJson(env, KV_INDEX_KEY, next, DEVICE_TTL_SECONDS * 4);
}

// ---------------------------------------------------------------------------
// Multi-channel push notification dispatcher
// ---------------------------------------------------------------------------

/**
 * Compute HMAC-SHA256 Base64 signature using Web Crypto (used by DingTalk / Feishu).
 * @param {string} secret
 * @param {string} content
 * @returns {Promise<string>}
 */
async function hmacSha256Base64(secret, content) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(content));
  const bytes = new Uint8Array(sig);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/**
 * Normalize notification channel config from request payload or Worker env defaults.
 * @param {Object|null} cfg
 * @param {Record<string, any>} env
 */
function resolveNotifyConfig(cfg, env) {
  const channel = String(cfg?.channel || env?.DEFAULT_NOTIFY_CHANNEL || 'none').trim().toLowerCase();
  const url = String(cfg?.url || env?.DEFAULT_NOTIFY_URL || '').trim();
  const extra = String(cfg?.extra || env?.DEFAULT_NOTIFY_EXTRA || '').trim();
  return { channel, url, extra };
}

/**
 * Dispatch a notification to the configured push channel.
 *
 * Supported channels:
 *   bark | telegram | feishu | dingtalk | wecom | serverchan | webhook
 *
 * @param {{ channel: string, url: string, extra?: string }} notifyCfg
 * @param {{ event: string, level?: string, title: string, body: string, deviceId?: string, deviceName?: string, timestamp?: string, data?: Object }} payload
 * @returns {Promise<{ ok: boolean, channel: string, status?: number, error?: string }>}
 */
export async function dispatchNotification(notifyCfg, payload) {
  const channel = String(notifyCfg?.channel || 'none').toLowerCase();
  const target = String(notifyCfg?.url || '').trim();
  const extra = String(notifyCfg?.extra || '').trim();

  if (!channel || channel === 'none') {
    return { ok: false, channel: 'none', error: '未配置推送渠道' };
  }
  if (!target) {
    return { ok: false, channel, error: '未填写推送地址或密钥' };
  }

  const title = String(payload.title || '百分网刷课提醒').slice(0, 120);
  const body = String(payload.body || '').slice(0, 2000);
  const level = payload.level || 'info';
  const timestamp = payload.timestamp || new Date().toISOString();
  const links = payload.actionLinks && payload.actionLinks.pullUrl ? payload.actionLinks : null;
  const mdFooter = links
    ? `[📲 立即索取最新进度](${links.pullUrl}) ｜ [📊 实时看板](${links.dashboardUrl})`
    : '';

  try {
    if (channel === 'bark') {
      const cleanUrl = target.replace(/\/+$/, '');
      const safe = parseSafeOutboundUrl(cleanUrl);
      if (!safe) return { ok: false, channel, error: 'Bark 地址无效或不安全' };

      const barkBody = {
        title,
        body,
        group: '百分网刷课',
        level: level === 'error' || level === 'warn' ? 'timeSensitive' : 'active',
      };
      if (links?.pullUrl) barkBody.url = links.pullUrl;

      const res = await fetch(safe.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(barkBody),
      });
      return { ok: res.ok, channel, status: res.status, error: res.ok ? undefined : `HTTP ${res.status}` };
    }

    if (channel === 'telegram') {
      if (!extra) return { ok: false, channel, error: '缺少 Telegram Chat ID' };
      // `target` can be either raw bot token ("123456:ABC...") or a full base URL ("https://proxy/bot123:ABC")
      const apiUrl = /^https?:\/\//i.test(target)
        ? `${target.replace(/\/+$/, '')}/sendMessage`
        : `https://api.telegram.org/bot${encodeURIComponent(target)}/sendMessage`;
      const safe = parseSafeOutboundUrl(apiUrl);
      if (!safe) return { ok: false, channel, error: 'Telegram 地址无效或不安全' };

      const tgFooter = links
        ? `\n\n<a href="${escapeHtml(links.pullUrl)}">📲 立即索取最新进度</a> ｜ <a href="${escapeHtml(links.dashboardUrl)}">📊 实时看板</a>`
        : '';
      const htmlText = `<b>${escapeHtml(title)}</b>\n${escapeHtml(body)}${tgFooter}`;
      const res = await fetch(safe.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          chat_id: extra,
          text: htmlText,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
      });
      return { ok: res.ok, channel, status: res.status, error: res.ok ? undefined : `HTTP ${res.status}` };
    }

    if (channel === 'feishu') {
      const safe = parseSafeOutboundUrl(target);
      if (!safe) return { ok: false, channel, error: '飞书 Webhook 地址无效或不安全' };

      const templateColor = level === 'error'
        ? 'red'
        : (level === 'warn' ? 'orange' : (level === 'success' ? 'green' : 'blue'));

      const cardBody = {
        msg_type: 'interactive',
        card: {
          header: {
            template: templateColor,
            title: { tag: 'plain_text', content: title },
          },
          elements: [
            { tag: 'markdown', content: mdFooter ? `${body}\n\n${mdFooter}` : body },
          ],
        },
      };

      // Optional Feishu signature verification when `extra` holds the signing secret
      if (extra) {
        const tsSec = String(Math.floor(Date.now() / 1000));
        cardBody.timestamp = tsSec;
        cardBody.sign = await hmacSha256Base64(`${tsSec}\n${extra}`, '');
      }

      const res = await fetch(safe.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(cardBody),
      });
      return { ok: res.ok, channel, status: res.status, error: res.ok ? undefined : `HTTP ${res.status}` };
    }

    if (channel === 'dingtalk') {
      const safe = parseSafeOutboundUrl(target);
      if (!safe) return { ok: false, channel, error: '钉钉 Webhook 地址无效或不安全' };

      let finalUrl = safe.toString();
      if (extra) {
        const tsMs = String(Date.now());
        const sign = await hmacSha256Base64(extra, `${tsMs}\n${extra}`);
        const sep = finalUrl.includes('?') ? '&' : '?';
        finalUrl = `${finalUrl}${sep}timestamp=${tsMs}&sign=${encodeURIComponent(sign)}`;
      }

      const res = await fetch(finalUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          msgtype: 'markdown',
          markdown: {
            title,
            text: `### ${title}\n\n${body.replace(/\n/g, '  \n')}${mdFooter ? `\n\n> ${mdFooter}` : ''}`,
          },
        }),
      });
      return { ok: res.ok, channel, status: res.status, error: res.ok ? undefined : `HTTP ${res.status}` };
    }

    if (channel === 'wecom') {
      const safe = parseSafeOutboundUrl(target);
      if (!safe) return { ok: false, channel, error: '企业微信 Webhook 地址无效或不安全' };

      const res = await fetch(safe.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          msgtype: 'markdown',
          markdown: {
            content: `### ${title}\n${body}${mdFooter ? `\n\n> ${mdFooter}` : ''}`,
          },
        }),
      });
      return { ok: res.ok, channel, status: res.status, error: res.ok ? undefined : `HTTP ${res.status}` };
    }

    if (channel === 'serverchan') {
      const apiUrl = /^https?:\/\//i.test(target)
        ? target
        : `https://sctapi.ftqq.com/${encodeURIComponent(target)}.send`;
      const safe = parseSafeOutboundUrl(apiUrl);
      if (!safe) return { ok: false, channel, error: 'Server酱地址无效或不安全' };

      const res = await fetch(safe.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ title, desp: mdFooter ? `${body}\n\n---\n${mdFooter}` : body }),
      });
      return { ok: res.ok, channel, status: res.status, error: res.ok ? undefined : `HTTP ${res.status}` };
    }

    if (channel === 'webhook') {
      const safe = parseSafeOutboundUrl(target);
      if (!safe) return { ok: false, channel, error: '自定义 Webhook 地址无效或不安全' };

      const res = await fetch(safe.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          source: 'baifenwang-auto-study',
          event: payload.event || 'custom',
          level,
          title,
          body,
          deviceId: payload.deviceId || '',
          deviceName: payload.deviceName || '',
          timestamp,
          data: payload.data || {},
          links: links || undefined,
        }),
      });
      return { ok: res.ok, channel, status: res.status, error: res.ok ? undefined : `HTTP ${res.status}` };
    }

    return { ok: false, channel, error: `不支持的推送渠道: ${channel}` };
  } catch (e) {
    return { ok: false, channel, error: e?.message || String(e) };
  }
}

// ---------------------------------------------------------------------------
// API handlers
// ---------------------------------------------------------------------------

/**
 * Strip sensitive webhook/token fields before exposing device state on /status.
 * @param {Object} device
 * @param {number} now
 */
function effectiveOfflineThresholdMin(device) {
  const configured = clampInt(device?.offlineThresholdMin, 1, 60, DEFAULT_OFFLINE_THRESHOLD_MIN);
  return Math.max(MIN_EFFECTIVE_OFFLINE_THRESHOLD_MIN, configured);
}

function hasMeaningfulHeartbeatChange(existing, next) {
  if (!existing || !existing.deviceId || !existing.lastHeartbeatAt) return true;
  if (existing.offlineAlertSent) return true;

  const scalarFields = [
    'deviceName',
    'workerOrigin',
    'courseId',
    'courseName',
    'currentChapter',
    'currentLesson',
    'completedLessons',
    'totalLessons',
    'curChapDone',
    'curChapLessons',
    'videoPaused',
    'autoCourse',
    'faceAutoClick',
    'offlineAlertEnabled',
    'offlineThresholdMin',
  ];
  for (const field of scalarFields) {
    if (existing[field] !== next[field]) return true;
  }

  const prevDq = existing.dailyQuota || null;
  const nextDq = next.dailyQuota || null;
  if (Boolean(prevDq) !== Boolean(nextDq)) return true;
  if (prevDq && nextDq) {
    if (
      prevDq.date !== nextDq.date
      || prevDq.completed !== nextDq.completed
      || prevDq.limit !== nextDq.limit
      || prevDq.remaining !== nextDq.remaining
      || prevDq.reached !== nextDq.reached
      || prevDq.autoStop !== nextDq.autoStop
    ) {
      return true;
    }
  }

  const prevLim = existing.limitSnapshot || null;
  const nextLim = next.limitSnapshot || null;
  if (Boolean(prevLim) !== Boolean(nextLim)) return true;
  if (prevLim && nextLim) {
    if (
      prevLim.mode !== nextLim.mode
      || prevLim.reached !== nextLim.reached
      || prevLim.label !== nextLim.label
    ) {
      return true;
    }
  }

  const prevCfg = existing.notifyConfig || {};
  const nextCfg = next.notifyConfig || {};
  if (
    (prevCfg.channel || 'none') !== (nextCfg.channel || 'none')
    || (prevCfg.url || '') !== (nextCfg.url || '')
    || (prevCfg.extra || '') !== (nextCfg.extra || '')
  ) {
    return true;
  }

  return false;
}

function toPublicDeviceView(device, now) {
  const thresholdMin = effectiveOfflineThresholdMin(device);
  const ageMs = Math.max(0, now - (device.lastHeartbeatAt || 0));
  const online = ageMs <= thresholdMin * 60 * 1000;

  return {
    deviceId: device.deviceId,
    deviceName: device.deviceName || device.deviceId,
    online,
    offlineThresholdMin: thresholdMin,
    lastHeartbeatAt: device.lastHeartbeatAt || 0,
    ageSeconds: Math.round(ageMs / 1000),
    courseId: device.courseId || '',
    courseName: device.courseName || '',
    currentChapter: device.currentChapter || '',
    currentLesson: device.currentLesson || '',
    completedLessons: device.completedLessons || 0,
    totalLessons: device.totalLessons || 0,
    curChapDone: device.curChapDone || 0,
    curChapLessons: device.curChapLessons || 0,
    remainingMinutes: device.remainingMinutes || 0,
    videoProgress: device.videoProgress || 0,
    videoPaused: Boolean(device.videoPaused),
    autoCourse: Boolean(device.autoCourse),
    faceAutoClick: Boolean(device.faceAutoClick),
    statusText: device.statusText || '',
    limitSnapshot: device.limitSnapshot || null,
    dailyQuota: device.dailyQuota || null,
    notifyChannel: device.notifyConfig?.channel || 'none',
    offlineAlertEnabled: Boolean(device.offlineAlertEnabled),
    alerts: Array.isArray(device.alerts) ? device.alerts : [],
    recentLogs: Array.isArray(device.recentLogs) ? device.recentLogs : [],
  };
}

async function handleHeartbeat(request, url, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ error: 'invalid_json', message: 'Invalid JSON body.' }, 400);
  }

  const now = Date.now();
  const deviceId = sanitizeDeviceId(body?.deviceId);
  const existing = (await storageGetJson(env, `${KV_DEVICE_PREFIX}${deviceId}`)) || {};

  const notifyConfig = body?.notifyConfig && typeof body.notifyConfig === 'object'
    ? {
        channel: String(body.notifyConfig.channel || 'none').trim().toLowerCase(),
        url: String(body.notifyConfig.url || '').trim(),
        extra: String(body.notifyConfig.extra || '').trim(),
      }
    : (existing.notifyConfig || { channel: 'none', url: '', extra: '' });

  const record = {
    ...existing,
    deviceId,
    deviceName: String(body?.deviceName || existing.deviceName || deviceId).trim().slice(0, 60),
    workerOrigin: url?.origin || existing.workerOrigin || '',
    lastHeartbeatAt: now,
    offlineAlertSent: false, // Reset offline alert flag on fresh heartbeat
    courseId: String(body?.courseId || '').slice(0, 120),
    courseName: String(body?.courseName || '').slice(0, 160),
    currentChapter: String(body?.currentChapter || '').slice(0, 160),
    currentLesson: String(body?.currentLesson || '').slice(0, 160),
    completedLessons: clampInt(body?.completedLessons, 0, 10000, 0),
    totalLessons: clampInt(body?.totalLessons, 0, 10000, 0),
    curChapDone: clampInt(body?.curChapDone, 0, 10000, 0),
    curChapLessons: clampInt(body?.curChapLessons, 0, 10000, 0),
    remainingMinutes: clampInt(body?.remainingMinutes, 0, 100000, 0),
    videoProgress: clampInt(body?.videoProgress, 0, 100, 0),
    videoPaused: Boolean(body?.videoPaused),
    autoCourse: Boolean(body?.autoCourse),
    faceAutoClick: Boolean(body?.faceAutoClick),
    statusText: String(body?.statusText || '').slice(0, 160),
    limitSnapshot: body?.limitSnapshot && typeof body.limitSnapshot === 'object'
      ? {
          mode: String(body.limitSnapshot.mode || 'none'),
          label: String(body.limitSnapshot.label || '').slice(0, 160),
          detail: String(body.limitSnapshot.detail || '').slice(0, 160),
          pct: clampInt(body.limitSnapshot.pct, 0, 100, 0),
          reached: Boolean(body.limitSnapshot.reached),
        }
      : null,
    dailyQuota: body?.dailyQuota && typeof body.dailyQuota === 'object'
      ? {
          date: String(body.dailyQuota.date || '').slice(0, 16),
          completed: clampInt(body.dailyQuota.completed, 0, 999, 0),
          limit: clampInt(body.dailyQuota.limit, 1, 99, 8),
          remaining: clampInt(body.dailyQuota.remaining, 0, 99, 0),
          reached: Boolean(body.dailyQuota.reached),
          autoStop: Boolean(body.dailyQuota.autoStop),
        }
      : (existing.dailyQuota || null),
    offlineAlertEnabled: body?.offlineAlertEnabled !== false,
    offlineThresholdMin: clampInt(body?.offlineThresholdMin, 1, 60, DEFAULT_OFFLINE_THRESHOLD_MIN),
    notifyConfig,
    recentLogs: Array.isArray(body?.recentLogs)
      ? body.recentLogs.slice(-MAX_LOGS_PER_DEVICE).map((l) => String(l).slice(0, 200))
      : (existing.recentLogs || []),
    alerts: Array.isArray(existing.alerts) ? existing.alerts : [],
  };

  const elapsedMs = existing.lastHeartbeatAt ? Math.max(0, now - existing.lastHeartbeatAt) : Infinity;
  const forcePersist = Boolean(body?.force);
  const shouldPersist = forcePersist
    || elapsedMs >= HEARTBEAT_KV_MIN_INTERVAL_MS
    || hasMeaningfulHeartbeatChange(existing, record);

  if (!shouldPersist) {
    return jsonResp({
      ok: true,
      deviceId,
      serverTime: now,
      kvEnabled: Boolean(env?.MONITOR_KV),
      persisted: false,
      throttled: true,
      nextPersistInMs: Math.max(0, HEARTBEAT_KV_MIN_INTERVAL_MS - elapsedMs),
    });
  }

  await registerDeviceId(env, deviceId);
  await storagePutJson(env, `${KV_DEVICE_PREFIX}${deviceId}`, record);

  return jsonResp({
    ok: true,
    deviceId,
    serverTime: now,
    kvEnabled: Boolean(env?.MONITOR_KV),
    persisted: true,
    throttled: false,
  });
}

async function handleNotify(request, url, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ error: 'invalid_json', message: 'Invalid JSON body.' }, 400);
  }

  const now = Date.now();
  const deviceId = sanitizeDeviceId(body?.deviceId);
  const existing = (await storageGetJson(env, `${KV_DEVICE_PREFIX}${deviceId}`)) || {
    deviceId,
    deviceName: String(body?.deviceName || deviceId).trim().slice(0, 60),
    lastHeartbeatAt: now,
    alerts: [],
    recentLogs: [],
  };

  const event = String(body?.event || 'info').slice(0, 40);
  const level = String(body?.level || 'info').slice(0, 20);
  const title = String(body?.title || '百分网刷课提醒').slice(0, 120);
  const message = String(body?.body || '').slice(0, 2000);
  const workerOrigin = url?.origin || existing.workerOrigin || '';

  const notifyCfg = resolveNotifyConfig(body?.notifyConfig || existing.notifyConfig, env);
  const delivery = await dispatchNotification(notifyCfg, {
    event,
    level,
    title,
    body: message,
    deviceId,
    deviceName: body?.deviceName || existing.deviceName || deviceId,
    timestamp: new Date(now).toISOString(),
    data: body?.data || {},
    actionLinks: buildActionLinks(workerOrigin, deviceId, env),
  });

  // Record alert in device history
  const alertItem = {
    id: `${now}-${Math.random().toString(36).slice(2, 6)}`,
    event,
    level,
    title,
    body: message,
    at: now,
    delivered: delivery.ok,
    channel: delivery.channel,
  };
  const nextAlerts = [alertItem, ...(Array.isArray(existing.alerts) ? existing.alerts : [])]
    .slice(0, MAX_ALERTS_PER_DEVICE);

  existing.deviceName = String(body?.deviceName || existing.deviceName || deviceId).trim().slice(0, 60);
  if (workerOrigin) existing.workerOrigin = workerOrigin;
  existing.alerts = nextAlerts;
  if (body?.notifyConfig && typeof body.notifyConfig === 'object') {
    existing.notifyConfig = {
      channel: notifyCfg.channel,
      url: notifyCfg.url,
      extra: notifyCfg.extra,
    };
  }

  await registerDeviceId(env, deviceId);
  await storagePutJson(env, `${KV_DEVICE_PREFIX}${deviceId}`, existing);

  return jsonResp({
    ok: delivery.ok,
    delivery,
    kvEnabled: Boolean(env?.MONITOR_KV),
  }, delivery.ok ? 200 : 502);
}

async function handleStatus(env) {
  const now = Date.now();
  const ids = await listDeviceIds(env);
  const devices = [];

  for (const id of ids) {
    const rec = await storageGetJson(env, `${KV_DEVICE_PREFIX}${id}`);
    if (rec) {
      devices.push(toPublicDeviceView(rec, now));
    }
  }

  devices.sort((a, b) => (b.lastHeartbeatAt || 0) - (a.lastHeartbeatAt || 0));

  return jsonResp({
    ok: true,
    serverTime: now,
    kvEnabled: Boolean(env?.MONITOR_KV),
    authRequired: Boolean(env?.MONITOR_TOKEN),
    devices,
  });
}

async function handleDeleteDevice(deviceId, env) {
  const cleanId = sanitizeDeviceId(deviceId);
  await storageDelete(env, `${KV_DEVICE_PREFIX}${cleanId}`);
  await unregisterDeviceId(env, cleanId);
  return jsonResp({ ok: true, deleted: cleanId });
}

/**
 * Instant pull: read the latest saved KV snapshot for the requested (or most
 * recently active) device and push a fresh summary to the configured bot channel.
 */
async function handlePull(request, url, env) {
  let reqBody = {};
  if (request.method === 'POST') {
    try { reqBody = await request.json(); } catch { reqBody = {}; }
  }

  const now = Date.now();
  const requestedId = String(reqBody?.deviceId || url.searchParams.get('device') || '').trim();
  const skipPush = Boolean(reqBody?.skipPush);

  let rec = null;
  if (requestedId) {
    rec = await storageGetJson(env, `${KV_DEVICE_PREFIX}${sanitizeDeviceId(requestedId)}`);
  }

  if (!rec) {
    const ids = await listDeviceIds(env);
    const records = [];
    for (const id of ids) {
      const item = await storageGetJson(env, `${KV_DEVICE_PREFIX}${id}`);
      if (item) records.push(item);
    }
    records.sort((a, b) => (b.lastHeartbeatAt || 0) - (a.lastHeartbeatAt || 0));
    rec = records[0] || null;
  }

  if (!rec) {
    return jsonResp({
      ok: false,
      error: 'no_device',
      message: '暂无已上报设备，请先在油猴脚本中开启远程监控并连接当前 Worker。',
    }, 404);
  }

  const view = toPublicDeviceView(rec, now);
  const ageText = formatAgeZh(Math.max(0, now - (rec.lastHeartbeatAt || 0)));
  const deviceName = view.deviceName;
  const dq = view.dailyQuota;
  const dqShort = dq ? `今日 ${dq.completed}/${dq.limit}，剩 ${dq.remaining}` : '';

  const title = view.online
    ? `📲 最新进度汇报${dqShort ? `（${dqShort}）` : ''} — ${deviceName}`
    : `📲 最新进度（已离线 ${Math.max(1, Math.round(view.ageSeconds / 60))} 分${dqShort ? ` · ${dqShort}` : ''}）— ${deviceName}`;

  const lines = [
    view.online
      ? `状态：在线（${view.autoCourse ? '自动刷课中' : '仅监控'} · 心跳 ${ageText}）`
      : `状态：⚠️ 已离线（最后心跳 ${ageText}）`,
    dq
      ? `今日课时：已完成 ${dq.completed}/${dq.limit} 课时，还剩 ${dq.remaining} 课时${dq.reached ? '（今日已满）' : ''}`
      : '',
    view.courseName ? `课程：${view.courseName}` : '',
    view.currentLesson
      ? `当前：${view.currentLesson}${view.currentChapter ? `（${view.currentChapter}）` : ''}`
      : '',
    `视频播放：${view.videoProgress}%${view.videoPaused ? '（暂停）' : '（播放中）'}`,
    view.totalLessons > 0
      ? `课程总进度：${view.completedLessons}/${view.totalLessons} 节${view.remainingMinutes > 0 ? `（预计剩余 ${view.remainingMinutes} 分钟）` : ''}`
      : '',
    view.limitSnapshot && view.limitSnapshot.mode !== 'none'
      ? `单次限额：${view.limitSnapshot.label}${view.limitSnapshot.detail ? `（${view.limitSnapshot.detail}）` : ''}`
      : '',
  ].filter(Boolean);
  const bodyText = lines.join('\n');

  const workerOrigin = url?.origin || rec.workerOrigin || '';
  if (workerOrigin) rec.workerOrigin = workerOrigin;

  let delivery = { ok: true, channel: 'none', skipped: true };
  if (!skipPush) {
    const notifyCfg = resolveNotifyConfig(rec.notifyConfig, env);
    delivery = await dispatchNotification(notifyCfg, {
      event: 'manual_pull',
      level: view.online ? 'info' : 'warn',
      title,
      body: bodyText,
      deviceId: rec.deviceId,
      deviceName,
      timestamp: new Date(now).toISOString(),
      data: {
        online: view.online,
        ageSeconds: view.ageSeconds,
        courseName: view.courseName,
        currentLesson: view.currentLesson,
        videoProgress: view.videoProgress,
        dailyQuota: dq,
      },
      actionLinks: buildActionLinks(workerOrigin, rec.deviceId, env),
    });

    rec.alerts = [
      {
        id: `${now}-pull`,
        event: 'manual_pull',
        level: view.online ? 'info' : 'warn',
        title,
        body: bodyText,
        at: now,
        delivered: delivery.ok,
        channel: delivery.channel,
      },
      ...(Array.isArray(rec.alerts) ? rec.alerts : []),
    ].slice(0, MAX_ALERTS_PER_DEVICE);

    await storagePutJson(env, `${KV_DEVICE_PREFIX}${rec.deviceId}`, rec);
  }

  return jsonResp({
    ok: skipPush ? true : delivery.ok,
    delivery,
    serverTime: now,
    device: toPublicDeviceView(rec, now),
  }, (!skipPush && !delivery.ok) ? 502 : 200);
}

// ---------------------------------------------------------------------------
// Scheduled Cron — detect offline tabs and push alert
// ---------------------------------------------------------------------------

/**
 * Scan monitored devices and dispatch an offline alert when an active device
 * stops heartbeating beyond its configured threshold.
 *
 * @param {Record<string, any>} env
 * @param {number} [now=Date.now()]
 * @returns {Promise<{ checked: number, alerted: number }>}
 */
export async function checkOfflineDevices(env, now = Date.now()) {
  const ids = await listDeviceIds(env);
  let checked = 0;
  let alerted = 0;

  for (const id of ids) {
    const rec = await storageGetJson(env, `${KV_DEVICE_PREFIX}${id}`);
    if (!rec) continue;
    checked++;

    // Only alert for devices that were actively auto-studying and opted into offline alerts
    if (!rec.autoCourse || !rec.offlineAlertEnabled || rec.offlineAlertSent) continue;

    const thresholdMin = effectiveOfflineThresholdMin(rec);
    const ageMs = now - (rec.lastHeartbeatAt || 0);
    if (ageMs < thresholdMin * 60 * 1000) continue;

    const notifyCfg = resolveNotifyConfig(rec.notifyConfig, env);
    const title = `⚠️ 页面离线告警 — ${rec.deviceName || rec.deviceId}`;
    const elapsedMin = Math.round(ageMs / 60000);
    const lines = [
      `设备「${rec.deviceName || rec.deviceId}」已超过 ${elapsedMin} 分钟未上报心跳（阈值 ${thresholdMin} 分钟）。`,
      rec.dailyQuota
        ? `今日课时：已完成 ${rec.dailyQuota.completed}/${rec.dailyQuota.limit} 课时，还剩 ${rec.dailyQuota.remaining} 课时${rec.dailyQuota.reached ? '（今日已满）' : ''}`
        : '',
      rec.courseName ? `课程：${rec.courseName}` : '',
      rec.currentLesson ? `最后课时：${rec.currentLesson}` : '',
      rec.totalLessons > 0 ? `课程总进度：${rec.completedLessons}/${rec.totalLessons} 节` : '',
      '可能原因：浏览器标签页被关闭、电脑休眠或网络断开。',
    ].filter(Boolean);
    const bodyText = lines.join('\n');

    const delivery = await dispatchNotification(notifyCfg, {
      event: 'offline',
      level: 'error',
      title,
      body: bodyText,
      deviceId: rec.deviceId,
      deviceName: rec.deviceName,
      timestamp: new Date(now).toISOString(),
      data: {
        ageMinutes: elapsedMin,
        courseName: rec.courseName,
        currentLesson: rec.currentLesson,
        dailyQuota: rec.dailyQuota || null,
      },
      actionLinks: buildActionLinks(rec.workerOrigin, rec.deviceId, env),
    });

    rec.offlineAlertSent = true;
    rec.alerts = [
      {
        id: `${now}-offline`,
        event: 'offline',
        level: 'error',
        title,
        body: bodyText,
        at: now,
        delivered: delivery.ok,
        channel: delivery.channel,
      },
      ...(Array.isArray(rec.alerts) ? rec.alerts : []),
    ].slice(0, MAX_ALERTS_PER_DEVICE);

    await storagePutJson(env, `${KV_DEVICE_PREFIX}${id}`, rec);
    alerted++;
  }

  return { checked, alerted };
}

// ---------------------------------------------------------------------------
// Mobile-first Dashboard HTML (/monitor)
// ---------------------------------------------------------------------------

function renderDashboardHtml(authRequired) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1" />
<title>百分网刷课 · 远程监控看板</title>
<style>
  :root {
    --bg: #11111b; --surface: #1e1e2e; --card: #232336; --border: #313244;
    --text: #cdd6f4; --sub: #a6adc8; --muted: #7f849c;
    --blue: #89b4fa; --green: #a6e3a1; --yellow: #f9e2af; --red: #f38ba8;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg); color: var(--text); min-height: 100vh; padding: 16px;
  }
  .wrap { max-width: 760px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
  header {
    display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px;
    padding: 14px 16px; background: var(--surface); border: 1px solid var(--border); border-radius: 12px;
  }
  h1 { font-size: 16px; font-weight: 700; color: var(--blue); }
  .meta { font-size: 12px; color: var(--sub); display: flex; align-items: center; gap: 8px; }
  .btn {
    background: #313244; color: var(--text); border: 1px solid #45475a; border-radius: 6px;
    padding: 5px 10px; font-size: 12px; cursor: pointer;
  }
  .btn:hover { border-color: var(--blue); color: var(--blue); }
  .btn-danger { color: var(--red); border-color: rgba(243, 139, 168, 0.35); }
  .auth-box {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px;
    padding: 16px; display: flex; gap: 8px; flex-wrap: wrap; align-items: center;
  }
  .auth-box input {
    flex: 1; min-width: 180px; background: #181825; color: var(--text);
    border: 1px solid #45475a; border-radius: 6px; padding: 8px 10px; font-size: 13px;
  }
  .card {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px;
    padding: 14px 16px; display: flex; flex-direction: column; gap: 10px;
  }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .dev-name { font-size: 15px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
  .badge {
    font-size: 11px; padding: 2px 8px; border-radius: 999px; font-weight: 600;
  }
  .badge.on { background: rgba(166, 227, 161, 0.16); color: var(--green); }
  .badge.off { background: rgba(243, 139, 168, 0.16); color: var(--red); }
  .badge.tag { background: rgba(137, 180, 250, 0.16); color: var(--blue); }
  .row { font-size: 13px; color: var(--sub); display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .row strong { color: var(--text); font-weight: 600; }
  .bar-group { display: flex; flex-direction: column; gap: 6px; }
  .bar-row { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--sub); }
  .bar-track { flex: 1; height: 6px; background: #181825; border-radius: 999px; overflow: hidden; }
  .bar-fill { height: 100%; background: var(--blue); border-radius: 999px; transition: width .3s; }
  .bar-fill.green { background: var(--green); }
  .limit-pill {
    background: var(--card); border: 1px solid var(--border); border-radius: 8px;
    padding: 8px 10px; font-size: 12px; display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap;
  }
  details { background: #181825; border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; }
  summary { cursor: pointer; font-size: 12px; color: var(--sub); font-weight: 600; }
  .list { margin-top: 8px; display: flex; flex-direction: column; gap: 6px; max-height: 220px; overflow-y: auto; }
  .alert-item {
    font-size: 12px; padding: 6px 8px; border-radius: 6px; background: var(--card);
    border-left: 3px solid var(--blue);
  }
  .alert-item.error { border-left-color: var(--red); }
  .alert-item.warn { border-left-color: var(--yellow); }
  .alert-item.success { border-left-color: var(--green); }
  .log-line { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 11px; color: var(--sub); word-break: break-all; }
  .empty { text-align: center; padding: 36px 16px; color: var(--muted); font-size: 13px; background: var(--surface); border-radius: 12px; border: 1px solid var(--border); }
  .kv-warn { font-size: 12px; color: var(--yellow); background: rgba(249,226,175,0.1); border: 1px solid rgba(249,226,175,0.25); padding: 8px 12px; border-radius: 8px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>百分网刷课 · 远程监控看板</h1>
      <div class="meta" id="meta-info">正在加载…</div>
    </div>
    <div style="display:flex;gap:8px;">
      <button class="btn" id="btn-refresh">立即刷新</button>
    </div>
  </header>
  <div class="auth-box" id="auth-box" style="display:${authRequired ? 'flex' : 'none'}">
    <input type="password" id="token-input" placeholder="输入 MONITOR_TOKEN 访问密钥" />
    <button class="btn" id="btn-save-token">保存并连接</button>
  </div>
  <div id="kv-banner" class="kv-warn" style="display:none;">
    提示：当前 Worker 未绑定 KV 命名空间（MONITOR_KV），状态仅保存在内存且无法持久化，Cron 离线告警需绑定 KV 后生效。
  </div>
  <div id="devices"></div>
</div>
<script>
  const qs = new URLSearchParams(location.search);
  let token = qs.get('token') || localStorage.getItem('bfw_monitor_token') || '';
  if (qs.get('token')) localStorage.setItem('bfw_monitor_token', token);

  const authBox = document.getElementById('auth-box');
  const tokenInput = document.getElementById('token-input');
  const devicesEl = document.getElementById('devices');
  const metaEl = document.getElementById('meta-info');
  const kvBanner = document.getElementById('kv-banner');
  tokenInput.value = token;

  function esc(s) {
    return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  }
  function relTime(sec) {
    if (sec < 60) return sec + ' 秒前';
    if (sec < 3600) return Math.floor(sec / 60) + ' 分钟前';
    return Math.floor(sec / 3600) + ' 小时前';
  }
  function fmtTime(ts) {
    try { return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false }); } catch { return ''; }
  }

  async function loadStatus() {
    try {
      const headers = token ? { 'X-Monitor-Token': token } : {};
      const res = await fetch('/api/v1/monitor/status', { headers });
      if (res.status === 401) {
        authBox.style.display = 'flex';
        metaEl.textContent = '需要访问密钥（401）';
        devicesEl.innerHTML = '<div class="empty">请输入正确的 MONITOR_TOKEN 后查看监控状态</div>';
        return;
      }
      const data = await res.json();
      authBox.style.display = 'none';
      kvBanner.style.display = data.kvEnabled ? 'none' : 'block';
      metaEl.textContent = '设备数: ' + (data.devices?.length || 0) + ' · 更新于 ' + fmtTime(data.serverTime || Date.now());
      renderDevices(data.devices || []);
    } catch (e) {
      metaEl.textContent = '连接失败: ' + (e.message || e);
    }
  }

  async function removeDevice(id) {
    const headers = token ? { 'X-Monitor-Token': token } : {};
    await fetch('/api/v1/monitor/devices/' + encodeURIComponent(id), { method: 'DELETE', headers });
    loadStatus();
  }

  async function pullDevice(id, btn) {
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = '推送中…';
    try {
      const headers = Object.assign({ 'Content-Type': 'application/json' }, token ? { 'X-Monitor-Token': token } : {});
      const res = await fetch('/api/v1/monitor/pull', {
        method: 'POST',
        headers,
        body: JSON.stringify({ deviceId: id }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok !== false) {
        btn.textContent = '已推送 ✓';
        metaEl.textContent = '已向 ' + (data.delivery?.channel || '推送渠道') + ' 推送最新进度 · ' + fmtTime(Date.now());
        setTimeout(() => { btn.textContent = orig; btn.disabled = false; loadStatus(); }, 1800);
      } else {
        btn.textContent = '推送失败';
        metaEl.textContent = '索取推送失败: ' + (data.delivery?.error || data.message || ('HTTP ' + res.status));
        setTimeout(() => { btn.textContent = orig; btn.disabled = false; }, 2200);
      }
    } catch (e) {
      btn.textContent = '请求异常';
      metaEl.textContent = '索取请求异常: ' + (e.message || e);
      setTimeout(() => { btn.textContent = orig; btn.disabled = false; }, 2200);
    }
  }

  function renderDevices(list) {
    if (!list.length) {
      devicesEl.innerHTML = '<div class="empty">暂无已上报设备。请在油猴脚本面板中开启「远程监控」并填写当前 Worker 地址。</div>';
      return;
    }
    devicesEl.innerHTML = list.map((d) => {
      const totalPct = d.totalLessons > 0 ? Math.round((d.completedLessons / d.totalLessons) * 100) : 0;
      const chapPct = d.curChapLessons > 0 ? Math.round((d.curChapDone / d.curChapLessons) * 100) : 0;
      const dq = d.dailyQuota;
      const dailyPct = dq && dq.limit > 0 ? Math.min(100, Math.round((dq.completed / dq.limit) * 100)) : 0;
      const dailyHtml = dq
        ? '<div class="limit-pill">'
          + '<span>📅 今日课时：<strong>已完成 ' + dq.completed + '/' + dq.limit + '</strong>，还剩 <strong>' + dq.remaining + '</strong> 课时' + (dq.reached ? '（今日已满）' : '') + '</span>'
          + '<span style="color:var(--sub)">' + (dq.date ? esc(dq.date) + ' · ' : '') + (dq.autoStop ? '满额自停开' : '仅统计') + '</span>'
          + '</div>'
        : '';
      const limitHtml = d.limitSnapshot && d.limitSnapshot.mode !== 'none'
        ? '<div class="limit-pill"><span>🎯 ' + esc(d.limitSnapshot.label || '已设限额') + '</span><span style="color:var(--sub)">' + esc(d.limitSnapshot.detail || '') + '</span></div>'
        : '';
      const alertsHtml = (d.alerts || []).length
        ? (d.alerts || []).map((a) => '<div class="alert-item ' + esc(a.level) + '"><div><strong>' + esc(a.title) + '</strong> <span style="color:var(--muted)">' + fmtTime(a.at) + '</span></div><div style="margin-top:2px;white-space:pre-line;color:var(--sub)">' + esc(a.body) + '</div></div>').join('')
        : '<div class="log-line">暂无告警记录</div>';
      const logsHtml = (d.recentLogs || []).length
        ? (d.recentLogs || []).slice().reverse().map((l) => '<div class="log-line">' + esc(l) + '</div>').join('')
        : '<div class="log-line">暂无日志</div>';
      return '<div class="card">'
        + '<div class="card-head">'
        + '<div class="dev-name">' + esc(d.deviceName)
        + '<span class="badge ' + (d.online ? 'on' : 'off') + '">' + (d.online ? '在线' : '离线') + '</span>'
        + (d.autoCourse ? '<span class="badge tag">自动刷课中</span>' : '')
        + '</div>'
        + '<div class="meta"><span>心跳: ' + relTime(d.ageSeconds) + '</span>'
        + '<button class="btn" data-pull="' + esc(d.deviceId) + '">📲 立即索取</button>'
        + '<button class="btn btn-danger" data-del="' + esc(d.deviceId) + '">移除</button></div>'
        + '</div>'
        + '<div class="row"><span>课程: <strong>' + esc(d.courseName || '未进入课程') + '</strong></span><span>状态: ' + esc(d.statusText || '-') + '</span></div>'
        + '<div class="row"><span>当前: <strong>' + esc(d.currentLesson || '-') + '</strong>' + (d.currentChapter ? '（' + esc(d.currentChapter) + '）' : '') + '</span><span>视频: ' + d.videoProgress + '%' + (d.videoPaused ? ' (暂停)' : ' (播放中)') + '</span></div>'
        + '<div class="bar-group">'
        + (dq ? '<div class="bar-row"><span style="width:42px">今日</span><div class="bar-track"><div class="bar-fill' + (dq.reached ? ' green' : '') + '" style="width:' + dailyPct + '%"></div></div><span style="width:72px;text-align:right">' + dq.completed + '/' + dq.limit + ' (剩' + dq.remaining + ')</span></div>' : '')
        + '<div class="bar-row"><span style="width:42px">本章</span><div class="bar-track"><div class="bar-fill" style="width:' + chapPct + '%"></div></div><span style="width:72px;text-align:right">' + d.curChapDone + '/' + d.curChapLessons + ' (' + chapPct + '%)</span></div>'
        + '<div class="bar-row"><span style="width:42px">总计</span><div class="bar-track"><div class="bar-fill green" style="width:' + totalPct + '%"></div></div><span style="width:72px;text-align:right">' + d.completedLessons + '/' + d.totalLessons + ' (' + totalPct + '%)</span></div>'
        + '</div>'
        + dailyHtml
        + limitHtml
        + '<details><summary>最近告警 (' + (d.alerts || []).length + ')</summary><div class="list">' + alertsHtml + '</div></details>'
        + '<details><summary>运行日志 (' + (d.recentLogs || []).length + ')</summary><div class="list">' + logsHtml + '</div></details>'
        + '</div>';
    }).join('');

    devicesEl.querySelectorAll('[data-pull]').forEach((btn) => {
      btn.addEventListener('click', () => pullDevice(btn.getAttribute('data-pull'), btn));
    });
    devicesEl.querySelectorAll('[data-del]').forEach((btn) => {
      btn.addEventListener('click', () => removeDevice(btn.getAttribute('data-del')));
    });
  }

  document.getElementById('btn-refresh').addEventListener('click', loadStatus);
  document.getElementById('btn-save-token').addEventListener('click', () => {
    token = tokenInput.value.trim();
    localStorage.setItem('bfw_monitor_token', token);
    loadStatus();
  });

  loadStatus();
  setInterval(loadStatus, 10000);
</script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// One-tap Mobile Pull Page (/pull — opened directly from WeCom / Bot links)
// ---------------------------------------------------------------------------

function renderPullHtml(authRequired) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1" />
<title>立即索取刷课进度 · 百分网助手</title>
<style>
  :root {
    --bg: #11111b; --surface: #1e1e2e; --card: #232336; --border: #313244;
    --text: #cdd6f4; --sub: #a6adc8; --muted: #7f849c;
    --blue: #89b4fa; --green: #a6e3a1; --yellow: #f9e2af; --red: #f38ba8;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg); color: var(--text); min-height: 100vh; padding: 16px;
  }
  .wrap { max-width: 520px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
  .banner {
    padding: 12px 14px; border-radius: 12px; font-size: 13px; font-weight: 600;
    background: rgba(137, 180, 250, 0.14); border: 1px solid rgba(137, 180, 250, 0.35); color: var(--blue);
  }
  .banner.ok { background: rgba(166, 227, 161, 0.14); border-color: rgba(166, 227, 161, 0.35); color: var(--green); }
  .banner.err { background: rgba(243, 139, 168, 0.14); border-color: rgba(243, 139, 168, 0.35); color: var(--red); }
  .card {
    background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
    padding: 16px; display: flex; flex-direction: column; gap: 10px;
  }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .name { font-size: 16px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
  .badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; font-weight: 600; }
  .badge.on { background: rgba(166, 227, 161, 0.16); color: var(--green); }
  .badge.off { background: rgba(243, 139, 168, 0.16); color: var(--red); }
  .badge.tag { background: rgba(137, 180, 250, 0.16); color: var(--blue); }
  .daily-box {
    background: var(--card); border: 1px solid rgba(166, 227, 161, 0.3); border-radius: 10px;
    padding: 12px; display: flex; flex-direction: column; gap: 6px;
  }
  .daily-main { font-size: 15px; font-weight: 700; color: var(--green); }
  .daily-sub { font-size: 12px; color: var(--sub); }
  .row { font-size: 13px; color: var(--sub); display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .row strong { color: var(--text); }
  .bar-row { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--sub); }
  .bar-track { flex: 1; height: 7px; background: #181825; border-radius: 999px; overflow: hidden; }
  .bar-fill { height: 100%; background: var(--blue); border-radius: 999px; transition: width .3s; }
  .bar-fill.green { background: var(--green); }
  .actions { display: flex; flex-direction: column; gap: 10px; }
  .btn {
    width: 100%; padding: 12px 14px; border-radius: 10px; font-size: 14px; font-weight: 600;
    border: 1px solid #45475a; background: #313244; color: var(--text); cursor: pointer;
    text-align: center; text-decoration: none; display: block;
  }
  .btn-primary { background: var(--blue); border-color: var(--blue); color: #11111b; }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .auth-box {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px;
    padding: 14px; display: flex; gap: 8px; flex-wrap: wrap;
  }
  .auth-box input {
    flex: 1; min-width: 180px; background: #181825; color: var(--text);
    border: 1px solid #45475a; border-radius: 8px; padding: 10px; font-size: 13px;
  }
</style>
</head>
<body>
<div class="wrap">
  <div id="banner" class="banner">正在索取最新刷课进度并推送至机器人…</div>
  <div class="auth-box" id="auth-box" style="display:${authRequired ? 'flex' : 'none'}">
    <input type="password" id="token-input" placeholder="输入 MONITOR_TOKEN 访问密钥" />
    <button class="btn btn-primary" id="btn-auth" style="width:auto;padding:10px 16px;">连接</button>
  </div>
  <div id="card"></div>
  <div class="actions">
    <button class="btn btn-primary" id="btn-pull">📲 再次立即索取并推送到群</button>
    <a class="btn" id="btn-dash" href="/monitor">📊 打开完整监控看板</a>
  </div>
</div>
<script>
  const qs = new URLSearchParams(location.search);
  const deviceId = qs.get('device') || '';
  let token = qs.get('token') || localStorage.getItem('bfw_monitor_token') || '';
  if (qs.get('token')) localStorage.setItem('bfw_monitor_token', token);

  const bannerEl = document.getElementById('banner');
  const authBox = document.getElementById('auth-box');
  const tokenInput = document.getElementById('token-input');
  const cardEl = document.getElementById('card');
  const pullBtn = document.getElementById('btn-pull');
  const dashLink = document.getElementById('btn-dash');
  tokenInput.value = token;

  function updateDashLink() {
    dashLink.href = token ? ('/monitor?token=' + encodeURIComponent(token)) : '/monitor';
  }
  function esc(s) {
    return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  }
  function relTime(sec) {
    if (sec < 10) return '刚刚';
    if (sec < 60) return sec + ' 秒前';
    if (sec < 3600) return Math.floor(sec / 60) + ' 分钟前';
    return (sec / 3600).toFixed(1) + ' 小时前';
  }
  function fmtTime(ts) {
    try { return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false }); } catch { return ''; }
  }

  function renderDevice(d) {
    if (!d) { cardEl.innerHTML = ''; return; }
    const dq = d.dailyQuota;
    const dailyPct = dq && dq.limit > 0 ? Math.min(100, Math.round((dq.completed / dq.limit) * 100)) : 0;
    const totalPct = d.totalLessons > 0 ? Math.round((d.completedLessons / d.totalLessons) * 100) : 0;
    const dailyHtml = dq
      ? '<div class="daily-box">'
        + '<div class="daily-main">今日已完成 ' + dq.completed + '/' + dq.limit + ' 课时 · 还剩 ' + dq.remaining + ' 课时' + (dq.reached ? '（已满）' : '') + '</div>'
        + '<div class="bar-row"><div class="bar-track"><div class="bar-fill green" style="width:' + dailyPct + '%"></div></div><span>' + dailyPct + '%</span></div>'
        + '<div class="daily-sub">' + (dq.date ? esc(dq.date) + ' · ' : '') + (dq.autoStop ? '满额自动停止已开启' : '满额自停已关闭') + '</div>'
        + '</div>'
      : '';
    cardEl.innerHTML = '<div class="card">'
      + '<div class="head">'
      + '<div class="name">' + esc(d.deviceName)
      + '<span class="badge ' + (d.online ? 'on' : 'off') + '">' + (d.online ? '在线' : '离线') + '</span>'
      + (d.autoCourse ? '<span class="badge tag">刷课中</span>' : '')
      + '</div>'
      + '<span style="font-size:12px;color:var(--muted)">心跳: ' + relTime(d.ageSeconds) + '</span>'
      + '</div>'
      + dailyHtml
      + '<div class="row"><span>课程：<strong>' + esc(d.courseName || '未进入课程') + '</strong></span></div>'
      + '<div class="row"><span>当前：<strong>' + esc(d.currentLesson || '-') + '</strong>' + (d.currentChapter ? '（' + esc(d.currentChapter) + '）' : '') + '</span></div>'
      + '<div class="row"><span>视频进度：<strong>' + d.videoProgress + '%</strong>' + (d.videoPaused ? '（暂停）' : '（播放中）') + '</span><span>课程总计：<strong>' + d.completedLessons + '/' + d.totalLessons + '</strong> (' + totalPct + '%)</span></div>'
      + (d.limitSnapshot && d.limitSnapshot.mode !== 'none'
          ? '<div class="row"><span>单次限额：<strong>' + esc(d.limitSnapshot.label) + '</strong></span><span>' + esc(d.limitSnapshot.detail || '') + '</span></div>'
          : '')
      + '</div>';
  }

  async function triggerPull() {
    updateDashLink();
    pullBtn.disabled = true;
    bannerEl.className = 'banner';
    bannerEl.textContent = '正在索取最新进度并推送到群…';
    try {
      const headers = Object.assign({ 'Content-Type': 'application/json' }, token ? { 'X-Monitor-Token': token } : {});
      const res = await fetch('/api/v1/monitor/pull', {
        method: 'POST',
        headers,
        body: JSON.stringify(deviceId ? { deviceId } : {}),
      });
      if (res.status === 401) {
        authBox.style.display = 'flex';
        bannerEl.className = 'banner err';
        bannerEl.textContent = '需要访问密钥（401），请在下方输入 MONITOR_TOKEN';
        return;
      }
      const data = await res.json().catch(() => ({}));
      authBox.style.display = 'none';
      if (data.device) renderDevice(data.device);
      if (res.ok && data.ok !== false) {
        bannerEl.className = 'banner ok';
        bannerEl.textContent = '✅ 已于 ' + fmtTime(data.serverTime || Date.now()) + ' 推送最新进度至 ' + (data.delivery?.channel || '机器人');
      } else {
        bannerEl.className = 'banner err';
        bannerEl.textContent = '⚠️ 推送失败：' + (data.delivery?.error || data.message || ('HTTP ' + res.status));
      }
    } catch (e) {
      bannerEl.className = 'banner err';
      bannerEl.textContent = '⚠️ 请求失败：' + (e.message || e);
    } finally {
      pullBtn.disabled = false;
    }
  }

  pullBtn.addEventListener('click', triggerPull);
  document.getElementById('btn-auth').addEventListener('click', () => {
    token = tokenInput.value.trim();
    localStorage.setItem('bfw_monitor_token', token);
    triggerPull();
  });

  updateDashLink();
  triggerPull();
</script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Route dispatcher (called from worker/src/index.js)
// ---------------------------------------------------------------------------

/**
 * Handle `/monitor`, `/pull`, and `/api/v1/monitor/*` routes.
 * Returns `null` if the path does not belong to the monitor subsystem.
 *
 * @param {Request} request
 * @param {URL} url
 * @param {string} path
 * @param {Record<string, any>} env
 * @returns {Promise<Response|null>}
 */
export async function handleMonitorRequest(request, url, path, env) {
  // Mobile dashboard HTML (auth is checked by the page's API call)
  if (request.method === 'GET' && path === '/monitor') {
    return htmlResp(renderDashboardHtml(Boolean(env?.MONITOR_TOKEN)));
  }

  // One-tap mobile pull page (opened directly from WeCom / Bot message link)
  if (request.method === 'GET' && path === '/pull') {
    return htmlResp(renderPullHtml(Boolean(env?.MONITOR_TOKEN)));
  }

  if (!path.startsWith('/api/v1/monitor')) return null;

  if (!isAuthorized(request, url, env)) {
    return jsonResp({ error: 'unauthorized', message: 'Invalid or missing monitor token.' }, 401);
  }

  if (request.method === 'POST' && path === '/api/v1/monitor/heartbeat') {
    return handleHeartbeat(request, url, env);
  }

  if (request.method === 'POST' && path === '/api/v1/monitor/notify') {
    return handleNotify(request, url, env);
  }

  if ((request.method === 'POST' || request.method === 'GET') && path === '/api/v1/monitor/pull') {
    return handlePull(request, url, env);
  }

  if (request.method === 'GET' && path === '/api/v1/monitor/status') {
    return handleStatus(env);
  }

  const delMatch = path.match(/^\/api\/v1\/monitor\/devices\/([^/]+)$/);
  if (request.method === 'DELETE' && delMatch) {
    return handleDeleteDevice(decodeURIComponent(delMatch[1]), env);
  }

  return jsonResp({ error: 'not_found', message: 'Monitor endpoint not found.' }, 404);
}
