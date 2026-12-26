/**
 * @file Remote Monitor & Push Notification configuration modal.
 *
 * Keeps the 348px edge-drawer panel clean by moving the multi-field remote
 * monitoring settings into a structured, Catppuccin-styled modal matching the
 * existing import/export and face-preview dialogs.
 *
 * Clear separation of concerns:
 *   Step 1 — Mode: Direct browser push vs. Cloudflare Worker relay + dashboard
 *   Step 2 — Worker service (shown only in 'worker' mode)
 *   Step 3 — Push channel, alert triggers, and periodic progress report
 */

import { icons } from './icons.js';
import { REMOTE_MONITOR_CONFIG } from '../config.js';
import { getSetting, setSetting, onChange } from '../settings.js';
import { formatDailyQuotaLine, onDailyQuotaChange } from '../utils/daily-quota.js';
import {
  getEffectiveRemoteMode,
  getRemoteDashboardUrl,
  getRemotePullUrl,
  getRemoteConnectionStatus,
  onRemoteStatusChange,
  sendTestNotification,
} from '../utils/remote-monitor.js';

/** Channel metadata for labels, placeholders, direct-push compatibility, and setup hints. */
export const REMOTE_CHANNEL_META = {
  none: {
    name: '不推送消息',
    shortName: '仅看板',
    directSupported: false,
    hint: '不发送第三方通知，仅在 Cloudflare Worker 网页看板查看实时进度。',
  },
  bark: {
    name: 'Bark（iOS 推送）',
    shortName: 'Bark',
    directSupported: true,
    urlLabel: 'Bark 推送地址',
    urlPlaceholder: 'https://api.day.app/你的DeviceKey',
    hint: '打开 iOS Bark App 复制完整推送 URL 填入即可，支持浏览器直连。',
  },
  telegram: {
    name: 'Telegram Bot',
    shortName: 'Telegram',
    directSupported: true,
    urlLabel: 'Bot Token（或反代地址）',
    urlPlaceholder: '123456:ABC-DEF... 或 https://你的反代/botTOKEN',
    extraLabel: 'Chat ID',
    extraPlaceholder: '接收消息的用户/群组 Chat ID',
    hint: '在 @BotFather 获取 Token，在 @userinfobot 获取 Chat ID；国内网络建议填反代地址或走 Worker 中继。',
  },
  feishu: {
    name: '飞书群机器人',
    shortName: '飞书',
    directSupported: false,
    urlLabel: '飞书 Webhook 地址',
    urlPlaceholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...',
    extraLabel: '签名校验 Secret（选填）',
    extraPlaceholder: '机器人未开启签名校验可留空',
    hint: '在飞书群设置 → 群机器人 → 添加自定义机器人中复制 Webhook 地址。',
  },
  dingtalk: {
    name: '钉钉群机器人',
    shortName: '钉钉',
    directSupported: false,
    urlLabel: '钉钉 Webhook 地址',
    urlPlaceholder: 'https://oapi.dingtalk.com/robot/send?access_token=...',
    extraLabel: '加签 Secret（选填）',
    extraPlaceholder: 'SEC...（未开启加签可留空）',
    hint: '在钉钉群设置 → 智能群助手 → 添加自定义机器人中获取 Webhook 与加签密钥。',
  },
  wecom: {
    name: '企业微信群机器人',
    shortName: '企微',
    directSupported: false,
    urlLabel: '企业微信 Webhook 地址',
    urlPlaceholder: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...',
    hint: '在企业微信群聊右上角 → 群机器人 → 添加机器人中获取 Webhook；每条推送底部都会附带「立即索取最新进度」可点击链接。',
  },
  serverchan: {
    name: 'Server酱（微信推送）',
    shortName: 'Server酱',
    directSupported: false,
    urlLabel: 'SendKey（或完整推送 URL）',
    urlPlaceholder: 'SCT...',
    hint: '登录 sct.ftqq.com 获取 SendKey（以 SCT 开头）填入即可推送到微信。',
  },
  webhook: {
    name: '自定义 Webhook (JSON)',
    shortName: 'Webhook',
    directSupported: true,
    urlLabel: 'Webhook URL',
    urlPlaceholder: 'https://example.com/webhook',
    hint: '将以 JSON POST 发送 { source, deviceName, event, title, body, timestamp }。',
  },
};

const REPORT_PRESETS = [
  { label: '关闭', value: 0 },
  { label: '15 分', value: 15 },
  { label: '30 分', value: 30 },
  { label: '60 分', value: 60 },
];

let activeOverlay = null;
let activeCleanup = null;

/**
 * Close and destroy the remote monitor configuration modal if open.
 */
export function closeRemoteMonitorModal() {
  if (activeCleanup) {
    try { activeCleanup(); } catch { /* noop */ }
    activeCleanup = null;
  }
  if (activeOverlay) {
    if (activeOverlay.parentNode) activeOverlay.parentNode.removeChild(activeOverlay);
    activeOverlay = null;
  }
}

/**
 * Open the remote monitoring & push notification configuration modal.
 * @param {{ onLog?: (msg: string) => void }} [opts]
 */
export function openRemoteMonitorModal(opts = {}) {
  closeRemoteMonitorModal();

  // Remove any stale overlay from an older script instance
  document.querySelectorAll('.bfw-rm-overlay').forEach((el) => el.remove());

  const onLog = typeof opts.onLog === 'function' ? opts.onLog : () => {};

  const overlay = document.createElement('div');
  overlay.className = 'bfw-rm-overlay';
  overlay.id = 'bfw-remote-modal';
  activeOverlay = overlay;

  overlay.innerHTML = `
    <div class="bfw-rm-modal" role="dialog" aria-modal="true" aria-labelledby="bfw-rm-title">
      <div class="bfw-rm-header">
        <div class="bfw-rm-header-left">
          <span class="bfw-rm-title" id="bfw-rm-title">${icons.send} 远程监控与推送配置</span>
          <span class="bfw-rm-status-pill" id="bfw-rm-modal-badge">未开启</span>
        </div>
        <button type="button" class="bfw-rm-close" id="bfw-rm-close" title="关闭">${icons.x}</button>
      </div>

      <div class="bfw-rm-body">
        <!-- Enable banner -->
        <div class="bfw-rm-enable-bar">
          <div class="bfw-rm-enable-info">
            <div class="bfw-rm-enable-title">启用远程监控与推送</div>
            <div class="bfw-rm-enable-desc">挂机刷课时自动上报进度、检测异常并发送通知；所有修改自动保存</div>
          </div>
          <label class="bfw-toggle">
            <input type="checkbox" class="bfw-toggle-input" id="bfw-rm-enabled" />
            <span class="bfw-toggle-slider"></span>
          </label>
        </div>

        <!-- Step 1: Operating Mode -->
        <div class="bfw-rm-section">
          <div class="bfw-rm-section-head">
            <span class="bfw-rm-step">1</span>
            <span class="bfw-rm-section-title">选择运行模式</span>
          </div>
          <div class="bfw-rm-mode-grid">
            <button type="button" class="bfw-rm-mode-card" data-rm-mode="direct">
              <div class="bfw-rm-mode-top">
                <span class="bfw-rm-mode-name">${icons.send} 仅消息推送（直连）</span>
                <span class="bfw-rm-mode-tag">免部署</span>
              </div>
              <div class="bfw-rm-mode-desc">浏览器直接推送至 Bark / Telegram / Webhook；无网页看板与离线告警</div>
            </button>
            <button type="button" class="bfw-rm-mode-card" data-rm-mode="worker">
              <div class="bfw-rm-mode-top">
                <span class="bfw-rm-mode-name">${icons.server} Worker 中继 + 看板</span>
                <span class="bfw-rm-mode-tag is-rec">全功能</span>
              </div>
              <div class="bfw-rm-mode-desc">支持手机实时看板、页面崩溃/断网离线告警，并解决飞书/钉钉/企微跨域</div>
            </button>
          </div>
        </div>

        <!-- Step 2: Cloudflare Worker Settings (only in worker mode) -->
        <div class="bfw-rm-section" id="bfw-rm-worker-section">
          <div class="bfw-rm-section-head">
            <span class="bfw-rm-step">2</span>
            <span class="bfw-rm-section-title">Cloudflare Worker 服务</span>
            <span class="bfw-rm-section-sub">部署本仓库 worker/ 后填入</span>
          </div>
          <div class="bfw-rm-field">
            <label for="bfw-rm-endpoint">Worker 地址 <span class="bfw-rm-req">必填</span></label>
            <input type="url" class="bfw-rm-input" id="bfw-rm-endpoint" placeholder="https://your-worker.workers.dev" />
            <div class="bfw-rm-field-hint">填写部署后的根地址（无需加 /monitor），用于心跳同步、看板和推送中转</div>
          </div>
          <div class="bfw-rm-grid-2">
            <div class="bfw-rm-field">
              <label for="bfw-rm-token">访问密钥 <span class="bfw-rm-opt">选填</span></label>
              <div class="bfw-rm-input-wrap">
                <input type="password" class="bfw-rm-input" id="bfw-rm-token" placeholder="未设置请留空" />
                <button type="button" class="bfw-rm-eye-btn" id="bfw-rm-token-eye" title="显示/隐藏密钥">${icons.eye}</button>
              </div>
              <div class="bfw-rm-field-hint">对应 Worker 密钥 MONITOR_TOKEN</div>
            </div>
            <div class="bfw-rm-field">
              <label for="bfw-rm-offline-min">离线判定阈值</label>
              <div class="bfw-rm-unit-wrap">
                <input type="number" class="bfw-rm-input" id="bfw-rm-offline-min" min="12" max="60" step="1" value="15" />
                <span class="bfw-rm-unit">分钟</span>
              </div>
              <div class="bfw-rm-field-hint">超过该时间无心跳则发离线告警（约每 5 分钟同步一次，建议 ≥ 15 分钟）</div>
            </div>
          </div>
        </div>

        <!-- Step 3: Device & Push Channel -->
        <div class="bfw-rm-section">
          <div class="bfw-rm-section-head">
            <span class="bfw-rm-step" id="bfw-rm-push-step">3</span>
            <span class="bfw-rm-section-title">设备标识与消息推送</span>
          </div>
          <div class="bfw-rm-grid-2">
            <div class="bfw-rm-field">
              <label for="bfw-rm-device-name">设备名称 <span class="bfw-rm-opt">选填</span></label>
              <input type="text" class="bfw-rm-input" id="bfw-rm-device-name" placeholder="如：宿舍电脑 / 备用手机" maxlength="60" />
            </div>
            <div class="bfw-rm-field">
              <label for="bfw-rm-channel">消息推送渠道</label>
              <select class="bfw-rm-select" id="bfw-rm-channel">
                <option value="none">不推送（仅看板监控）</option>
                <option value="bark">Bark（iOS · 支持直连）</option>
                <option value="telegram">Telegram Bot（支持直连）</option>
                <option value="feishu">飞书群机器人（需 Worker）</option>
                <option value="dingtalk">钉钉群机器人（需 Worker）</option>
                <option value="wecom">企业微信机器人（需 Worker）</option>
                <option value="serverchan">Server酱（需 Worker）</option>
                <option value="webhook">自定义 Webhook (JSON)</option>
              </select>
            </div>
          </div>

          <div class="bfw-rm-warn-banner" id="bfw-rm-cors-warn" style="display: none;">
            <span class="bfw-rm-warn-text" id="bfw-rm-cors-warn-text"></span>
            <button type="button" class="bfw-rm-warn-btn" id="bfw-rm-switch-worker">切换为 Worker 模式</button>
          </div>

          <div class="bfw-rm-field" id="bfw-rm-url-field" style="display: none;">
            <label for="bfw-rm-notify-url" id="bfw-rm-url-label">推送地址</label>
            <input type="text" class="bfw-rm-input" id="bfw-rm-notify-url" placeholder="" />
          </div>

          <div class="bfw-rm-field" id="bfw-rm-extra-field" style="display: none;">
            <label for="bfw-rm-notify-extra" id="bfw-rm-extra-label">附加参数</label>
            <input type="text" class="bfw-rm-input" id="bfw-rm-notify-extra" placeholder="" />
          </div>

          <div class="bfw-rm-channel-hint" id="bfw-rm-channel-hint"></div>
        </div>

        <!-- Step 4: Triggers & Report Schedule -->
        <div class="bfw-rm-section">
          <div class="bfw-rm-section-head">
            <span class="bfw-rm-step" id="bfw-rm-rule-step">4</span>
            <span class="bfw-rm-section-title">提醒时机与定时汇报</span>
          </div>
          <div class="bfw-rm-alert-grid">
            <label class="bfw-rm-alert-card">
              <input type="checkbox" id="bfw-rm-alert-limit" />
              <div class="bfw-rm-alert-content">
                <span class="bfw-rm-alert-name">达标 / 到节点停</span>
                <span class="bfw-rm-alert-desc">完成限额自动暂停时</span>
              </div>
            </label>
            <label class="bfw-rm-alert-card">
              <input type="checkbox" id="bfw-rm-alert-face" />
              <div class="bfw-rm-alert-content">
                <span class="bfw-rm-alert-name">人脸验证失败</span>
                <span class="bfw-rm-alert-desc">多次重试仍失败需干预</span>
              </div>
            </label>
            <label class="bfw-rm-alert-card">
              <input type="checkbox" id="bfw-rm-alert-stuck" />
              <div class="bfw-rm-alert-content">
                <span class="bfw-rm-alert-name">卡住 / 页面离线</span>
                <span class="bfw-rm-alert-desc">视频停滞或心跳断开</span>
              </div>
            </label>
            <label class="bfw-rm-alert-card">
              <input type="checkbox" id="bfw-rm-alert-lesson" />
              <div class="bfw-rm-alert-content">
                <span class="bfw-rm-alert-name">每节完成通知</span>
                <span class="bfw-rm-alert-desc">每刷完一课时推送进度</span>
              </div>
            </label>
          </div>

          <div class="bfw-rm-report-row">
            <div class="bfw-rm-report-label">定时进度汇报</div>
            <div class="bfw-rm-report-controls">
              <div class="bfw-rm-report-chips" id="bfw-rm-report-chips">
                ${REPORT_PRESETS.map((p) => `<button type="button" class="bfw-rm-chip" data-report-min="${p.value}">${p.label}</button>`).join('')}
              </div>
              <div class="bfw-rm-unit-wrap bfw-rm-unit-compact">
                <input type="number" class="bfw-rm-input" id="bfw-rm-report-min" min="0" max="240" step="5" value="30" />
                <span class="bfw-rm-unit">分</span>
              </div>
            </div>
          </div>

          <div class="bfw-rm-daily-banner">
            <span class="bfw-rm-daily-text" id="bfw-rm-daily-text"></span>
            <span class="bfw-rm-daily-sub">所有手机推送与 Worker 看板均自动附带已完成与剩余课时（可在主面板微调/校准）</span>
          </div>
        </div>
      </div>

      <div class="bfw-rm-footer">
        <div class="bfw-rm-feedback" id="bfw-rm-feedback"></div>
        <div class="bfw-rm-footer-actions">
          <button type="button" class="bfw-rm-btn bfw-rm-btn-ghost" id="bfw-rm-btn-test">${icons.send} 发送测试</button>
          <button type="button" class="bfw-rm-btn bfw-rm-btn-ghost" id="bfw-rm-btn-copy-pull" disabled>${icons.refresh} 复制索取链接</button>
          <button type="button" class="bfw-rm-btn bfw-rm-btn-ghost" id="bfw-rm-btn-dashboard" disabled>${icons.externalLink} 打开看板</button>
          <button type="button" class="bfw-rm-btn bfw-rm-btn-primary" id="bfw-rm-btn-done">完成</button>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  // ---- DOM references ----
  const closeBtn = overlay.querySelector('#bfw-rm-close');
  const doneBtn = overlay.querySelector('#bfw-rm-btn-done');
  const modalBadge = overlay.querySelector('#bfw-rm-modal-badge');
  const enabledEl = overlay.querySelector('#bfw-rm-enabled');
  const modeCards = overlay.querySelectorAll('.bfw-rm-mode-card');
  const workerSection = overlay.querySelector('#bfw-rm-worker-section');
  const pushStepEl = overlay.querySelector('#bfw-rm-push-step');
  const ruleStepEl = overlay.querySelector('#bfw-rm-rule-step');
  const endpointEl = overlay.querySelector('#bfw-rm-endpoint');
  const tokenEl = overlay.querySelector('#bfw-rm-token');
  const tokenEyeBtn = overlay.querySelector('#bfw-rm-token-eye');
  const offlineMinEl = overlay.querySelector('#bfw-rm-offline-min');
  const deviceNameEl = overlay.querySelector('#bfw-rm-device-name');
  const channelEl = overlay.querySelector('#bfw-rm-channel');
  const corsWarnEl = overlay.querySelector('#bfw-rm-cors-warn');
  const corsWarnTextEl = overlay.querySelector('#bfw-rm-cors-warn-text');
  const switchWorkerBtn = overlay.querySelector('#bfw-rm-switch-worker');
  const urlField = overlay.querySelector('#bfw-rm-url-field');
  const urlLabel = overlay.querySelector('#bfw-rm-url-label');
  const urlInput = overlay.querySelector('#bfw-rm-notify-url');
  const extraField = overlay.querySelector('#bfw-rm-extra-field');
  const extraLabel = overlay.querySelector('#bfw-rm-extra-label');
  const extraInput = overlay.querySelector('#bfw-rm-notify-extra');
  const channelHintEl = overlay.querySelector('#bfw-rm-channel-hint');
  const alertLimitEl = overlay.querySelector('#bfw-rm-alert-limit');
  const alertFaceEl = overlay.querySelector('#bfw-rm-alert-face');
  const alertStuckEl = overlay.querySelector('#bfw-rm-alert-stuck');
  const alertLessonEl = overlay.querySelector('#bfw-rm-alert-lesson');
  const reportChips = overlay.querySelectorAll('.bfw-rm-chip');
  const reportMinEl = overlay.querySelector('#bfw-rm-report-min');
  const dailyTextEl = overlay.querySelector('#bfw-rm-daily-text');
  const testBtn = overlay.querySelector('#bfw-rm-btn-test');
  const copyPullBtn = overlay.querySelector('#bfw-rm-btn-copy-pull');
  const dashboardBtn = overlay.querySelector('#bfw-rm-btn-dashboard');
  const feedbackEl = overlay.querySelector('#bfw-rm-feedback');

  function setFeedback(text, kind = '') {
    feedbackEl.textContent = text;
    feedbackEl.className = `bfw-rm-feedback${kind ? ` is-${kind}` : ''}`;
  }

  function refreshDashboardBtn() {
    const url = getRemoteDashboardUrl();
    dashboardBtn.disabled = !url;
    dashboardBtn.title = url ? `打开远程监控看板 (${url})` : '切换到 Worker 模式并填写地址后可打开看板';

    const pullUrl = getRemotePullUrl();
    if (copyPullBtn) {
      copyPullBtn.disabled = !pullUrl;
      copyPullBtn.title = pullUrl
        ? `复制一键索取链接 (${pullUrl})，可发到企业微信置顶/收藏随时点开索取进度`
        : '切换到 Worker 模式并填写地址后可复制一键索取链接';
    }
  }

  function syncReportChips(val) {
    reportChips.forEach((chip) => {
      chip.classList.toggle('active', Number(chip.dataset.reportMin) === val);
    });
  }

  function syncAlertCardVisuals() {
    overlay.querySelectorAll('.bfw-rm-alert-card').forEach((card) => {
      const cb = card.querySelector('input[type="checkbox"]');
      card.classList.toggle('checked', Boolean(cb?.checked));
    });
  }

  function renderModeAndChannel() {
    const mode = getEffectiveRemoteMode();
    const isWorker = mode === 'worker';

    modeCards.forEach((card) => {
      card.classList.toggle('active', card.dataset.rmMode === mode);
    });

    workerSection.style.display = isWorker ? '' : 'none';
    pushStepEl.textContent = isWorker ? '3' : '2';
    ruleStepEl.textContent = isWorker ? '4' : '3';

    const ch = getSetting('remoteNotifyChannel', 'none');
    channelEl.value = ch;
    const meta = REMOTE_CHANNEL_META[ch] || REMOTE_CHANNEL_META.none;

    if (meta.urlLabel) {
      urlField.style.display = '';
      urlLabel.textContent = meta.urlLabel;
      urlInput.placeholder = meta.urlPlaceholder || '';
    } else {
      urlField.style.display = 'none';
    }

    if (meta.extraLabel) {
      extraField.style.display = '';
      extraLabel.textContent = meta.extraLabel;
      extraInput.placeholder = meta.extraPlaceholder || '';
    } else {
      extraField.style.display = 'none';
    }

    channelHintEl.textContent = meta.hint || '';

    // Show helpful CORS / mode guidance when user picks an incompatible combination
    if (!isWorker && ch === 'none') {
      corsWarnEl.style.display = '';
      corsWarnTextEl.textContent = '直连模式下未选择推送渠道不会发出任何通知；如需仅用看板，请切到 Worker 模式。';
    } else if (!isWorker && !meta.directSupported) {
      corsWarnEl.style.display = '';
      corsWarnTextEl.textContent = `「${meta.shortName}」受浏览器跨域限制，直连会失败；请切换至 Worker 模式中转。`;
    } else {
      corsWarnEl.style.display = 'none';
    }

    refreshDashboardBtn();
  }

  function syncAllFromSettings() {
    enabledEl.checked = Boolean(getSetting('remoteMonitorEnabled', false));
    if (document.activeElement !== endpointEl) endpointEl.value = getSetting('remoteEndpoint', '');
    if (document.activeElement !== tokenEl) tokenEl.value = getSetting('remoteToken', '');
    if (document.activeElement !== deviceNameEl) deviceNameEl.value = getSetting('remoteDeviceName', '');
    if (document.activeElement !== urlInput) urlInput.value = getSetting('remoteNotifyUrl', '');
    if (document.activeElement !== extraInput) extraInput.value = getSetting('remoteNotifyExtra', '');

    alertLimitEl.checked = Boolean(getSetting('remoteAlertLimitReached', true));
    alertFaceEl.checked = Boolean(getSetting('remoteAlertFaceFailure', true));
    alertStuckEl.checked = Boolean(getSetting('remoteAlertVideoStuck', true));
    alertLessonEl.checked = Boolean(getSetting('remoteAlertLessonDone', true));
    syncAlertCardVisuals();

    const reportMin = Number(getSetting('remoteReportIntervalMin', REMOTE_MONITOR_CONFIG.DEFAULT_REPORT_INTERVAL_MIN)) || 0;
    if (document.activeElement !== reportMinEl) reportMinEl.value = String(reportMin);
    syncReportChips(reportMin);

    const rawOfflineMin = Number(getSetting('remoteOfflineThresholdMin', REMOTE_MONITOR_CONFIG.DEFAULT_OFFLINE_THRESHOLD_MIN)) || REMOTE_MONITOR_CONFIG.DEFAULT_OFFLINE_THRESHOLD_MIN;
    const offlineMin = Math.max(REMOTE_MONITOR_CONFIG.MIN_OFFLINE_THRESHOLD_MIN, Math.min(REMOTE_MONITOR_CONFIG.MAX_OFFLINE_THRESHOLD_MIN, Math.round(rawOfflineMin)));
    if (document.activeElement !== offlineMinEl) offlineMinEl.value = String(offlineMin);

    renderModeAndChannel();
  }

  function flushPendingInputs() {
    setSetting('remoteEndpoint', endpointEl.value.trim());
    setSetting('remoteToken', tokenEl.value.trim());
    setSetting('remoteDeviceName', deviceNameEl.value.trim().slice(0, 60));
    setSetting('remoteNotifyUrl', urlInput.value.trim());
    setSetting('remoteNotifyExtra', extraInput.value.trim());

    const rawReport = Number(reportMinEl.value);
    const clampedReport = Number.isFinite(rawReport)
      ? Math.min(REMOTE_MONITOR_CONFIG.MAX_REPORT_INTERVAL_MIN, Math.max(REMOTE_MONITOR_CONFIG.MIN_REPORT_INTERVAL_MIN, Math.round(rawReport)))
      : REMOTE_MONITOR_CONFIG.DEFAULT_REPORT_INTERVAL_MIN;
    reportMinEl.value = String(clampedReport);
    setSetting('remoteReportIntervalMin', clampedReport);
    syncReportChips(clampedReport);

    const rawOffline = Number(offlineMinEl.value);
    const clampedOffline = Number.isFinite(rawOffline)
      ? Math.min(REMOTE_MONITOR_CONFIG.MAX_OFFLINE_THRESHOLD_MIN, Math.max(REMOTE_MONITOR_CONFIG.MIN_OFFLINE_THRESHOLD_MIN, Math.round(rawOffline)))
      : REMOTE_MONITOR_CONFIG.DEFAULT_OFFLINE_THRESHOLD_MIN;
    offlineMinEl.value = String(clampedOffline);
    setSetting('remoteOfflineThresholdMin', clampedOffline);
  }

  // ---- Event bindings ----
  enabledEl.addEventListener('change', () => {
    setSetting('remoteMonitorEnabled', enabledEl.checked);
    onLog(enabledEl.checked ? '远程监控与推送已开启' : '远程监控与推送已关闭');
  });

  modeCards.forEach((card) => {
    card.addEventListener('click', () => {
      const nextMode = card.dataset.rmMode;
      if (nextMode !== 'direct' && nextMode !== 'worker') return;
      setSetting('remoteMode', nextMode);
      renderModeAndChannel();
    });
  });

  switchWorkerBtn.addEventListener('click', () => {
    setSetting('remoteMode', 'worker');
    renderModeAndChannel();
    endpointEl.focus();
  });

  tokenEyeBtn.addEventListener('click', () => {
    const showing = tokenEl.type === 'text';
    tokenEl.type = showing ? 'password' : 'text';
    tokenEyeBtn.innerHTML = showing ? icons.eye : icons.eyeOff;
  });

  endpointEl.addEventListener('change', () => {
    setSetting('remoteEndpoint', endpointEl.value.trim());
    refreshDashboardBtn();
  });
  endpointEl.addEventListener('input', () => {
    // Live-enable dashboard button as soon as a valid URL is typed
    const trimmed = endpointEl.value.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      setSetting('remoteEndpoint', trimmed);
      refreshDashboardBtn();
    }
  });

  tokenEl.addEventListener('change', () => {
    setSetting('remoteToken', tokenEl.value.trim());
    refreshDashboardBtn();
  });

  deviceNameEl.addEventListener('change', () => {
    setSetting('remoteDeviceName', deviceNameEl.value.trim().slice(0, 60));
  });

  channelEl.addEventListener('change', () => {
    setSetting('remoteNotifyChannel', channelEl.value);
    renderModeAndChannel();
  });

  urlInput.addEventListener('change', () => setSetting('remoteNotifyUrl', urlInput.value.trim()));
  extraInput.addEventListener('change', () => setSetting('remoteNotifyExtra', extraInput.value.trim()));

  alertLimitEl.addEventListener('change', () => { setSetting('remoteAlertLimitReached', alertLimitEl.checked); syncAlertCardVisuals(); });
  alertFaceEl.addEventListener('change', () => { setSetting('remoteAlertFaceFailure', alertFaceEl.checked); syncAlertCardVisuals(); });
  alertStuckEl.addEventListener('change', () => { setSetting('remoteAlertVideoStuck', alertStuckEl.checked); syncAlertCardVisuals(); });
  alertLessonEl.addEventListener('change', () => { setSetting('remoteAlertLessonDone', alertLessonEl.checked); syncAlertCardVisuals(); });

  reportChips.forEach((chip) => {
    chip.addEventListener('click', () => {
      const val = Number(chip.dataset.reportMin) || 0;
      reportMinEl.value = String(val);
      setSetting('remoteReportIntervalMin', val);
      syncReportChips(val);
    });
  });

  reportMinEl.addEventListener('change', () => {
    const raw = Number(reportMinEl.value);
    const clamped = Number.isFinite(raw)
      ? Math.min(REMOTE_MONITOR_CONFIG.MAX_REPORT_INTERVAL_MIN, Math.max(REMOTE_MONITOR_CONFIG.MIN_REPORT_INTERVAL_MIN, Math.round(raw)))
      : REMOTE_MONITOR_CONFIG.DEFAULT_REPORT_INTERVAL_MIN;
    reportMinEl.value = String(clamped);
    setSetting('remoteReportIntervalMin', clamped);
    syncReportChips(clamped);
  });

  offlineMinEl.addEventListener('change', () => {
    const raw = Number(offlineMinEl.value);
    const clamped = Number.isFinite(raw)
      ? Math.min(REMOTE_MONITOR_CONFIG.MAX_OFFLINE_THRESHOLD_MIN, Math.max(REMOTE_MONITOR_CONFIG.MIN_OFFLINE_THRESHOLD_MIN, Math.round(raw)))
      : REMOTE_MONITOR_CONFIG.DEFAULT_OFFLINE_THRESHOLD_MIN;
    offlineMinEl.value = String(clamped);
    setSetting('remoteOfflineThresholdMin', clamped);
  });

  testBtn.addEventListener('click', async () => {
    flushPendingInputs();
    refreshDashboardBtn();

    testBtn.disabled = true;
    setFeedback('正在发送测试请求…', 'info');
    try {
      const res = await sendTestNotification();
      setFeedback(res.message, res.ok ? 'ok' : 'error');
      onLog(res.ok ? `远程监控测试成功：${res.message}` : `远程监控测试失败：${res.message}`);
    } catch (e) {
      setFeedback(`测试异常：${e?.message || e}`, 'error');
    } finally {
      testBtn.disabled = false;
    }
  });

  if (copyPullBtn) {
    copyPullBtn.addEventListener('click', async () => {
      flushPendingInputs();
      const pullUrl = getRemotePullUrl();
      if (!pullUrl) return;
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(pullUrl);
          setFeedback('已复制一键索取链接，可发到企业微信群置顶或收藏随时点开', 'ok');
          onLog('已复制手机端一键索取链接');
        } else {
          window.prompt('复制以下链接到企业微信收藏或群公告：', pullUrl);
        }
      } catch {
        window.prompt('复制以下链接到企业微信收藏或群公告：', pullUrl);
      }
    });
  }

  dashboardBtn.addEventListener('click', () => {
    flushPendingInputs();
    const url = getRemoteDashboardUrl();
    if (url) window.open(url, '_blank', 'noopener,noreferrer');
  });

  const handleClose = () => {
    flushPendingInputs();
    closeRemoteMonitorModal();
  };

  closeBtn.addEventListener('click', handleClose);
  doneBtn.addEventListener('click', handleClose);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) handleClose();
  });

  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      handleClose();
    }
  };
  document.addEventListener('keydown', onKeyDown, true);

  // Sync status badge & external setting updates while modal is open
  const unsubStatus = onRemoteStatusChange((st) => {
    modalBadge.textContent = st.text || '未开启';
    modalBadge.className = `bfw-rm-status-pill${st.state && st.state !== 'idle' ? ` is-${st.state}` : ''}`;
  });

  const unsubs = [
    unsubStatus,
    onDailyQuotaChange((q) => {
      if (dailyTextEl) dailyTextEl.textContent = formatDailyQuotaLine(q);
    }),
    onChange('remoteMonitorEnabled', syncAllFromSettings),
    onChange('remoteMode', syncAllFromSettings),
    onChange('remoteEndpoint', syncAllFromSettings),
    onChange('remoteNotifyChannel', syncAllFromSettings),
  ];

  activeCleanup = () => {
    document.removeEventListener('keydown', onKeyDown, true);
    unsubs.forEach((fn) => { try { fn(); } catch { /* noop */ } });
  };

  // Initial render
  if (dailyTextEl) dailyTextEl.textContent = formatDailyQuotaLine();
  const initialSt = getRemoteConnectionStatus();
  modalBadge.textContent = initialSt.text || '未开启';
  modalBadge.className = `bfw-rm-status-pill${initialSt.state && initialSt.state !== 'idle' ? ` is-${initialSt.state}` : ''}`;
  syncAllFromSettings();
}
