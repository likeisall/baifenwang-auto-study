/**
 * @file UI event handlers — edge-drawer hover/pin, action buttons, image pool interactions.
 */

import { addImages, removeImage, clearPool, poolSize, poolCapacity, addImageFromDataURI } from '../pool/image-pool.js';
import { findVideoElement, captureFrame, isFrameUseful } from '../utils/video-capture.js';
import { IMAGE_POOL_CONFIG, VIDEO_CAPTURE_SELECTORS, STUDY_LIMIT_CONFIG, REMOTE_MONITOR_CONFIG } from '../config.js';
import { getSetting, setSetting, onChange } from '../settings.js';
import { normalizeLimitValue, formatTargetNodeLabel } from '../utils/study-limit.js';
import {
  sendTestNotification,
  getRemoteDashboardUrl,
  onRemoteStatusChange,
} from '../utils/remote-monitor.js';
import { icons } from './icons.js';
import {
  refreshPoolUI,
  appendLog,
  setStatus,
  hideStatsPopup,
  showExportModal,
  showImportModal,
  closeIEModal,
  getLatestCourseCatalog,
  syncStudyLimitNodeSelection,
  flushPendingNodeSelectRefresh,
} from './builder.js';
import { openFacePreview } from './face-preview.js';

// ---------------------------------------------------------------------------
// Edge-drawer behaviour — hover to reveal, pin to lock
// ---------------------------------------------------------------------------

/**
 * Bind edge-drawer click-toggle / pin behaviour.
 *
 * - Click the handle: toggle panel open / close.
 * - Pin button: toggles pinned state — when pinned the panel stays open and
 *   Escape won't close it.  Clicking the handle while pinned unpins and
 *   closes in one action.
 * - Hover no longer triggers open / close.
 *
 * @param {HTMLElement} panel - The panel root element (`.bfw-panel`)
 */
export function bindDrawer(panel) {
  const handle = panel.querySelector('.bfw-panel-handle');
  const pinBtn = panel.querySelector('.bfw-pin-btn');

  if (!handle || !pinBtn) return;

  // ---- Handle click: toggle open / close ----

  handle.addEventListener('click', () => {
    const isOpen = panel.classList.contains('open');

    if (isOpen) {
      // Close — also unpin if currently pinned
      panel.classList.remove('open', 'pinned');
      pinBtn.innerHTML = icons.pin;
      pinBtn.title = '固定面板';
    } else {
      panel.classList.add('open');
    }
  });

  // ---- Pin toggle ----

  pinBtn.addEventListener('click', () => {
    const isPinned = panel.classList.toggle('pinned');

    if (isPinned) {
      pinBtn.innerHTML = icons.pinFilled;
      pinBtn.title = '取消固定';
      // Ensure panel is open when pinning
      panel.classList.add('open');
    } else {
      pinBtn.innerHTML = icons.pin;
      pinBtn.title = '固定面板';
      // Don't close on unpin — user may just want to allow toggle again
    }
  });

  // ---- Click outside to close (non-pinned only) ----
  // Use capture phase so the check runs before innerHTML mutations in
  // panel-internal handlers (e.g. eye toggle replaces its SVG children).

  document.addEventListener('click', (e) => {
    if (!panel.classList.contains('open') || panel.classList.contains('pinned')) return;
    // Don't close on clicks inside the panel or the crop editor modal
    if (panel.contains(e.target) || e.target.closest('.bfw-ce-overlay, .bfw-thumb-stats-popup')) return;
    panel.classList.remove('open');
  }, true);

  // ---- Escape key (non-pinned only) ----

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && panel.classList.contains('open') && !panel.classList.contains('pinned')) {
      // Don't close panel when a stats popup, crop editor, or face preview is open —
      // let their own Escape handlers dismiss them first.
      if (document.querySelector('.bfw-thumb-stats-popup') || document.querySelector('.bfw-ce-overlay') || document.querySelector('.bfw-fp-overlay')) return;
      panel.classList.remove('open');
    }
  });
}

// ---------------------------------------------------------------------------
// Action button bindings
// ---------------------------------------------------------------------------

/**
 * Bind action buttons inside the panel.
 * @param {HTMLElement} panel - The panel root element
 */
export function bindActions(panel) {
  const retryBtn = panel.querySelector('#bfw-btn-retry');
  const clearBtn = panel.querySelector('#bfw-btn-clear');

  if (retryBtn) {
    retryBtn.addEventListener('click', () => {
      // Dispatch a custom event that bubbles to document so the
      // auto-processor (which listens on document) can react.
      panel.dispatchEvent(new CustomEvent('bfw:retry', { bubbles: true }));
    });
  }

  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      const logArea = panel.querySelector('#bfw-log-area');
      if (logArea) logArea.innerHTML = '';
    });
  }
}

// ---------------------------------------------------------------------------
// Import / Export button bindings
// ---------------------------------------------------------------------------

/**
 * Bind import and export buttons in the data management section.
 * @param {HTMLElement} panel
 */
export function bindImportExport(panel) {
  const exportBtn = panel.querySelector('#bfw-btn-export-data');
  const importBtn = panel.querySelector('#bfw-btn-import-data');

  if (exportBtn) {
    exportBtn.addEventListener('click', () => {
      showExportModal();
    });
  }

  if (importBtn) {
    importBtn.addEventListener('click', () => {
      showImportModal(panel);
    });
  }
}

// ---------------------------------------------------------------------------
// Settings toggle bindings
// ---------------------------------------------------------------------------

/**
 * Bind toggle switches in the settings section.
 * Syncs DOM state ↔ settings.js state and reacts to external changes.
 * @param {HTMLElement} panel
 */
export function bindSettings(panel) {
  // Map DOM IDs to settings keys
  const bindings = [
    { inputId: 'bfw-toggle-face-autoclick', key: 'faceAutoClick' },
    { inputId: 'bfw-toggle-video-replace', key: 'videoReplace' },
    { inputId: 'bfw-toggle-auto-compare', key: 'autoCompare' },
    { inputId: 'bfw-toggle-auto-course', key: 'autoCourse' },
    { inputId: 'bfw-toggle-disable-visibility-check', key: 'disableVisibilityCheck' },
  ];

  for (const { inputId, key } of bindings) {
    const input = panel.querySelector(`#${inputId}`);
    if (!input) continue;

    // Read settings state into DOM
    input.checked = getSetting(key, false);

    // User toggles → update settings
    input.addEventListener('change', () => {
      setSetting(key, input.checked);
      updateSettingUI(panel, key, input.checked);
    });

    // React to programmatic setting changes
    onChange(key, (val) => {
      input.checked = val;
      updateSettingUI(panel, key, val);
    });
  }

  // Initial UI state sync
  for (const { key } of bindings) {
    updateSettingUI(panel, key, getSetting(key, false));
  }

  // ---- Dynamic weight setting sync (button, not checkbox) ----
  onChange('dynamicWeight', (val) => {
    const weightBtn = panel.querySelector('#bfw-btn-weight');
    if (weightBtn) {
      weightBtn.classList.toggle('active', val);
      weightBtn.title = val
        ? '动态权重: 开 — 根据图片成功率自动调整选中概率'
        : '动态权重: 关 — 所有图片等概率随机选取';
    }
  });

  // ---- Study limit controls (none / lessons / minutes / node) ----
  bindStudyLimit(panel);

  // ---- Remote monitoring & push notifications ----
  bindRemoteMonitor(panel);
}

/**
 * Bind study limit mode selector, numeric input, quick presets, node picker, and reset button.
 * @param {HTMLElement} panel
 */
function bindStudyLimit(panel) {
  const segBtns = panel.querySelectorAll('.bfw-limit-seg-btn');
  const configEl = panel.querySelector('#bfw-limit-config');
  const nodeConfigEl = panel.querySelector('#bfw-limit-node-config');
  const nodeSelectEl = panel.querySelector('#bfw-limit-node-select');
  const quickBtns = panel.querySelectorAll('.bfw-limit-quick-btn');
  const inputEl = panel.querySelector('#bfw-limit-value');
  const unitEl = panel.querySelector('#bfw-limit-unit');
  const presetsEl = panel.querySelector('#bfw-limit-presets');
  const resetBtn = panel.querySelector('#bfw-limit-reset');

  if (!segBtns.length || !configEl || !inputEl || !unitEl || !presetsEl) return;

  function applySelectedNode(nodeKey) {
    if (!nodeKey) {
      setSetting('studyLimitNodeCourseId', '');
      setSetting('studyLimitNodeLabel', '');
      setSetting('studyLimitNodeKey', '');
      return;
    }

    const catalog = getLatestCourseCatalog();
    const targetNode = catalog?.byKey?.get(nodeKey) || null;
    const courseId = catalog?.courseId || '';
    const label = targetNode ? formatTargetNodeLabel(targetNode) : getSetting('studyLimitNodeLabel', '');

    // Persist courseId & label before nodeKey so studyLimitNodeKey listeners see fresh metadata
    setSetting('studyLimitNodeCourseId', courseId);
    setSetting('studyLimitNodeLabel', label);
    setSetting('studyLimitNodeKey', nodeKey);
  }

  function renderLimitControls() {
    const mode = getSetting('studyLimitMode', 'none');
    segBtns.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.limitMode === mode);
    });

    if (mode === 'none') {
      configEl.style.display = 'none';
      if (nodeConfigEl) nodeConfigEl.style.display = 'none';
      return;
    }

    if (mode === 'node') {
      configEl.style.display = 'none';
      if (nodeConfigEl) nodeConfigEl.style.display = '';
      syncStudyLimitNodeSelection();
      return;
    }

    if (nodeConfigEl) nodeConfigEl.style.display = 'none';
    configEl.style.display = '';
    const isLessons = mode === 'lessons';
    const currentVal = normalizeLimitValue(
      mode,
      getSetting(
        isLessons ? 'studyLimitLessons' : 'studyLimitMinutes',
        isLessons ? STUDY_LIMIT_CONFIG.DEFAULT_LESSONS : STUDY_LIMIT_CONFIG.DEFAULT_MINUTES,
      ),
    );

    inputEl.min = String(isLessons ? STUDY_LIMIT_CONFIG.MIN_LESSONS : STUDY_LIMIT_CONFIG.MIN_MINUTES);
    inputEl.max = String(isLessons ? STUDY_LIMIT_CONFIG.MAX_LESSONS : STUDY_LIMIT_CONFIG.MAX_MINUTES);
    inputEl.value = String(currentVal);
    unitEl.textContent = isLessons ? '节' : '分钟';

    const presets = isLessons ? STUDY_LIMIT_CONFIG.LESSON_PRESETS : STUDY_LIMIT_CONFIG.MINUTE_PRESETS;
    presetsEl.textContent = '';
    for (const val of presets) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `bfw-limit-preset-btn${val === currentVal ? ' active' : ''}`;
      btn.textContent = isLessons ? `${val} 节` : `${val} 分钟`;
      btn.addEventListener('click', () => {
        setSetting(isLessons ? 'studyLimitLessons' : 'studyLimitMinutes', val);
      });
      presetsEl.appendChild(btn);
    }
  }

  function commitInputValue() {
    const mode = getSetting('studyLimitMode', 'none');
    if (mode !== 'lessons' && mode !== 'minutes') return;
    const clamped = normalizeLimitValue(mode, inputEl.value);
    inputEl.value = String(clamped);
    setSetting(mode === 'lessons' ? 'studyLimitLessons' : 'studyLimitMinutes', clamped);
    renderLimitControls();
  }

  segBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextMode = btn.dataset.limitMode;
      if (nextMode === 'none' || nextMode === 'lessons' || nextMode === 'minutes' || nextMode === 'node') {
        setSetting('studyLimitMode', nextMode);
      }
    });
  });

  if (nodeSelectEl) {
    nodeSelectEl.addEventListener('change', () => {
      applySelectedNode(nodeSelectEl.value);
    });
    nodeSelectEl.addEventListener('blur', () => {
      flushPendingNodeSelectRefresh();
    });
  }

  quickBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const catalog = getLatestCourseCatalog();
      if (!catalog) return;
      const curLesson = catalog.currentLesson;
      const curChapter = catalog.currentChapter;
      const kind = btn.dataset.quickNode;

      let targetKey = '';
      if (kind === 'current-lesson' && curLesson) {
        targetKey = curLesson.key;
      } else if (kind === 'current-chapter' && curChapter) {
        targetKey = curChapter.key;
      } else if (kind === 'next-lesson' && curLesson && curLesson.globalIndex + 1 < catalog.flatLessons.length) {
        targetKey = catalog.flatLessons[curLesson.globalIndex + 1].key;
      }

      if (targetKey) {
        applySelectedNode(targetKey);
      }
    });
  });

  inputEl.addEventListener('change', commitInputValue);
  inputEl.addEventListener('blur', commitInputValue);
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitInputValue();
      inputEl.blur();
    }
  });

  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      panel.dispatchEvent(new CustomEvent('bfw:reset-study-limit', { bubbles: true }));
    });
  }

  onChange('studyLimitMode', renderLimitControls);
  onChange('studyLimitLessons', renderLimitControls);
  onChange('studyLimitMinutes', renderLimitControls);
  onChange('studyLimitNodeKey', renderLimitControls);
  onChange('studyLimitNodeCourseId', renderLimitControls);

  renderLimitControls();
}

const REMOTE_CHANNEL_UI = {
  bark: {
    urlLabel: 'Bark 推送地址',
    urlPlaceholder: 'https://api.day.app/你的DeviceKey',
  },
  telegram: {
    urlLabel: 'Telegram Bot Token（或反代地址）',
    urlPlaceholder: '123456:ABC-DEF...',
    extraLabel: 'Telegram Chat ID',
    extraPlaceholder: '接收消息的 Chat ID',
  },
  feishu: {
    urlLabel: '飞书 Webhook 地址',
    urlPlaceholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...',
    extraLabel: '签名校验 Secret（可选）',
    extraPlaceholder: '未开启签名校验可留空',
  },
  dingtalk: {
    urlLabel: '钉钉 Webhook 地址',
    urlPlaceholder: 'https://oapi.dingtalk.com/robot/send?access_token=...',
    extraLabel: '加签 Secret（可选）',
    extraPlaceholder: 'SEC...（未开启加签可留空）',
  },
  wecom: {
    urlLabel: '企业微信 Webhook 地址',
    urlPlaceholder: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...',
  },
  serverchan: {
    urlLabel: 'Server酱 SendKey（或完整 URL）',
    urlPlaceholder: 'SCT...',
  },
  webhook: {
    urlLabel: '自定义 Webhook URL（JSON POST）',
    urlPlaceholder: 'https://example.com/webhook',
  },
};

/**
 * Bind remote monitoring & push notification settings card in the panel.
 * @param {HTMLElement} panel
 */
function bindRemoteMonitor(panel) {
  const box = panel.querySelector('#bfw-remote-box');
  const headerToggle = panel.querySelector('#bfw-remote-header-toggle');
  const expandBtn = panel.querySelector('#bfw-remote-expand-btn');
  const masterToggle = panel.querySelector('#bfw-toggle-remote-monitor');
  const badgeEl = panel.querySelector('#bfw-remote-badge');
  const endpointEl = panel.querySelector('#bfw-remote-endpoint');
  const tokenEl = panel.querySelector('#bfw-remote-token');
  const deviceNameEl = panel.querySelector('#bfw-remote-device-name');
  const channelEl = panel.querySelector('#bfw-remote-channel');
  const urlField = panel.querySelector('#bfw-remote-url-field');
  const urlLabel = panel.querySelector('#bfw-remote-url-label');
  const urlInput = panel.querySelector('#bfw-remote-notify-url');
  const extraField = panel.querySelector('#bfw-remote-extra-field');
  const extraLabel = panel.querySelector('#bfw-remote-extra-label');
  const extraInput = panel.querySelector('#bfw-remote-notify-extra');
  const alertLimitEl = panel.querySelector('#bfw-remote-alert-limit');
  const alertFaceEl = panel.querySelector('#bfw-remote-alert-face');
  const alertStuckEl = panel.querySelector('#bfw-remote-alert-stuck');
  const alertLessonEl = panel.querySelector('#bfw-remote-alert-lesson');
  const reportMinEl = panel.querySelector('#bfw-remote-report-min');
  const offlineMinEl = panel.querySelector('#bfw-remote-offline-min');
  const testBtn = panel.querySelector('#bfw-btn-remote-test');
  const dashboardBtn = panel.querySelector('#bfw-btn-remote-dashboard');
  const feedbackEl = panel.querySelector('#bfw-remote-feedback');

  if (!box || !masterToggle || !channelEl) return;

  function setFeedback(text, kind = '') {
    if (!feedbackEl) return;
    feedbackEl.textContent = text;
    feedbackEl.className = `bfw-remote-feedback${kind ? ` ${kind}` : ''}`;
  }

  function renderChannelFields() {
    const ch = getSetting('remoteNotifyChannel', 'none');
    channelEl.value = ch;
    const meta = REMOTE_CHANNEL_UI[ch];

    if (urlField && urlLabel && urlInput) {
      if (meta) {
        urlField.style.display = '';
        urlLabel.textContent = meta.urlLabel;
        urlInput.placeholder = meta.urlPlaceholder;
      } else {
        urlField.style.display = 'none';
      }
    }

    if (extraField && extraLabel && extraInput) {
      if (meta?.extraLabel) {
        extraField.style.display = '';
        extraLabel.textContent = meta.extraLabel;
        extraInput.placeholder = meta.extraPlaceholder || '';
      } else {
        extraField.style.display = 'none';
      }
    }
  }

  function refreshDashboardButton() {
    if (!dashboardBtn) return;
    const url = getRemoteDashboardUrl();
    dashboardBtn.disabled = !url;
    dashboardBtn.title = url ? `打开远程监控看板 (${url})` : '请先填写 Cloudflare Worker 地址';
  }

  function syncInputsFromSettings() {
    masterToggle.checked = Boolean(getSetting('remoteMonitorEnabled', false));
    if (endpointEl && document.activeElement !== endpointEl) endpointEl.value = getSetting('remoteEndpoint', '');
    if (tokenEl && document.activeElement !== tokenEl) tokenEl.value = getSetting('remoteToken', '');
    if (deviceNameEl && document.activeElement !== deviceNameEl) deviceNameEl.value = getSetting('remoteDeviceName', '');
    if (urlInput && document.activeElement !== urlInput) urlInput.value = getSetting('remoteNotifyUrl', '');
    if (extraInput && document.activeElement !== extraInput) extraInput.value = getSetting('remoteNotifyExtra', '');
    if (alertLimitEl) alertLimitEl.checked = Boolean(getSetting('remoteAlertLimitReached', true));
    if (alertFaceEl) alertFaceEl.checked = Boolean(getSetting('remoteAlertFaceFailure', true));
    if (alertStuckEl) alertStuckEl.checked = Boolean(getSetting('remoteAlertVideoStuck', true));
    if (alertLessonEl) alertLessonEl.checked = Boolean(getSetting('remoteAlertLessonDone', true));
    if (reportMinEl && document.activeElement !== reportMinEl) {
      reportMinEl.value = String(getSetting('remoteReportIntervalMin', REMOTE_MONITOR_CONFIG.DEFAULT_REPORT_INTERVAL_MIN));
    }
    if (offlineMinEl && document.activeElement !== offlineMinEl) {
      offlineMinEl.value = String(getSetting('remoteOfflineThresholdMin', REMOTE_MONITOR_CONFIG.DEFAULT_OFFLINE_THRESHOLD_MIN));
    }
    renderChannelFields();
    refreshDashboardButton();
  }

  function toggleExpanded() {
    box.classList.toggle('expanded');
  }

  if (headerToggle) headerToggle.addEventListener('click', toggleExpanded);
  if (expandBtn) expandBtn.addEventListener('click', toggleExpanded);

  masterToggle.addEventListener('change', () => {
    const enabled = masterToggle.checked;
    setSetting('remoteMonitorEnabled', enabled);
    if (enabled) {
      // Auto-expand when user turns it on without configuring endpoint/channel yet
      const hasConfig = Boolean(getSetting('remoteEndpoint', '') || getSetting('remoteNotifyUrl', ''));
      if (!hasConfig) box.classList.add('expanded');
      appendLog('远程监控与推送已开启');
    } else {
      appendLog('远程监控与推送已关闭');
    }
  });

  if (endpointEl) {
    endpointEl.addEventListener('change', () => {
      setSetting('remoteEndpoint', endpointEl.value.trim());
      refreshDashboardButton();
    });
  }
  if (tokenEl) {
    tokenEl.addEventListener('change', () => {
      setSetting('remoteToken', tokenEl.value.trim());
      refreshDashboardButton();
    });
  }
  if (deviceNameEl) {
    deviceNameEl.addEventListener('change', () => {
      setSetting('remoteDeviceName', deviceNameEl.value.trim().slice(0, 60));
    });
  }
  channelEl.addEventListener('change', () => {
    setSetting('remoteNotifyChannel', channelEl.value);
    renderChannelFields();
  });
  if (urlInput) {
    urlInput.addEventListener('change', () => {
      setSetting('remoteNotifyUrl', urlInput.value.trim());
    });
  }
  if (extraInput) {
    extraInput.addEventListener('change', () => {
      setSetting('remoteNotifyExtra', extraInput.value.trim());
    });
  }

  if (alertLimitEl) alertLimitEl.addEventListener('change', () => setSetting('remoteAlertLimitReached', alertLimitEl.checked));
  if (alertFaceEl) alertFaceEl.addEventListener('change', () => setSetting('remoteAlertFaceFailure', alertFaceEl.checked));
  if (alertStuckEl) alertStuckEl.addEventListener('change', () => setSetting('remoteAlertVideoStuck', alertStuckEl.checked));
  if (alertLessonEl) alertLessonEl.addEventListener('change', () => setSetting('remoteAlertLessonDone', alertLessonEl.checked));

  if (reportMinEl) {
    reportMinEl.addEventListener('change', () => {
      const raw = Number(reportMinEl.value);
      const clamped = Number.isFinite(raw)
        ? Math.min(REMOTE_MONITOR_CONFIG.MAX_REPORT_INTERVAL_MIN, Math.max(REMOTE_MONITOR_CONFIG.MIN_REPORT_INTERVAL_MIN, Math.round(raw)))
        : REMOTE_MONITOR_CONFIG.DEFAULT_REPORT_INTERVAL_MIN;
      reportMinEl.value = String(clamped);
      setSetting('remoteReportIntervalMin', clamped);
    });
  }

  if (offlineMinEl) {
    offlineMinEl.addEventListener('change', () => {
      const raw = Number(offlineMinEl.value);
      const clamped = Number.isFinite(raw)
        ? Math.min(REMOTE_MONITOR_CONFIG.MAX_OFFLINE_THRESHOLD_MIN, Math.max(REMOTE_MONITOR_CONFIG.MIN_OFFLINE_THRESHOLD_MIN, Math.round(raw)))
        : REMOTE_MONITOR_CONFIG.DEFAULT_OFFLINE_THRESHOLD_MIN;
      offlineMinEl.value = String(clamped);
      setSetting('remoteOfflineThresholdMin', clamped);
    });
  }

  if (testBtn) {
    testBtn.addEventListener('click', async () => {
      // Flush any unblurred input edits before testing
      if (endpointEl) setSetting('remoteEndpoint', endpointEl.value.trim());
      if (tokenEl) setSetting('remoteToken', tokenEl.value.trim());
      if (deviceNameEl) setSetting('remoteDeviceName', deviceNameEl.value.trim().slice(0, 60));
      if (urlInput) setSetting('remoteNotifyUrl', urlInput.value.trim());
      if (extraInput) setSetting('remoteNotifyExtra', extraInput.value.trim());
      refreshDashboardButton();

      testBtn.disabled = true;
      setFeedback('正在发送测试推送…');
      try {
        const res = await sendTestNotification();
        setFeedback(res.message, res.ok ? 'ok' : 'error');
        appendLog(res.ok ? `远程监控测试成功：${res.message}` : `远程监控测试失败：${res.message}`);
      } catch (e) {
        setFeedback(`测试异常：${e?.message || e}`, 'error');
      } finally {
        testBtn.disabled = false;
      }
    });
  }

  if (dashboardBtn) {
    dashboardBtn.addEventListener('click', () => {
      const url = getRemoteDashboardUrl();
      if (url) window.open(url, '_blank', 'noopener,noreferrer');
    });
  }

  onRemoteStatusChange((st) => {
    if (!badgeEl) return;
    badgeEl.textContent = st.text || '未开启';
    badgeEl.className = `bfw-remote-badge${st.state && st.state !== 'idle' ? ` is-${st.state}` : ''}`;
  });

  // Sync UI when settings change programmatically (e.g. ZIP import)
  for (const key of [
    'remoteMonitorEnabled',
    'remoteEndpoint',
    'remoteToken',
    'remoteDeviceName',
    'remoteNotifyChannel',
    'remoteNotifyUrl',
    'remoteNotifyExtra',
    'remoteAlertLimitReached',
    'remoteAlertFaceFailure',
    'remoteAlertVideoStuck',
    'remoteAlertLessonDone',
    'remoteReportIntervalMin',
    'remoteOfflineThresholdMin',
  ]) {
    onChange(key, syncInputsFromSettings);
  }

  syncInputsFromSettings();
}

/**
 * Update the visual state of a setting row when its value changes.
 * @param {HTMLElement} panel
 * @param {string} key
 * @param {boolean} value
 */
function updateSettingUI(panel, key, value) {
  const row = panel.querySelector(`.bfw-setting-row[data-setting="${key}"]`);
  if (!row) return;

  const toggleIcon = row.querySelector('.bfw-toggle-icon');
  if (toggleIcon) {
    toggleIcon.innerHTML = value ? icons.toggleOn : icons.toggleOff;
  }

  // Update status dot and text for settings
  if (key === 'faceAutoClick' || key === 'videoReplace' || key === 'autoCompare') {
    const fcOn = getSetting('faceAutoClick', true);
    const vrOn = getSetting('videoReplace', true);
    const acOn = getSetting('autoCompare', true);

    if (!fcOn && !vrOn) {
      setStatus(false, '已停止 — 所有功能已关闭');
    } else if (vrOn) {
      setStatus(true, '运行中 — 摄像头已替换');
    } else if (!fcOn) {
      setStatus(true, '运行中 — 仅替换画面 (自动点击已关闭)');
    } else if (!acOn) {
      setStatus(true, '运行中 — 拍照后暂停确认');
    } else {
      setStatus(true, '运行中 — 摄像头已替换');
    }
  }
}

// ---------------------------------------------------------------------------
// Image pool event bindings
// ---------------------------------------------------------------------------

/**
 * Set a transient status message in the pool section.
 * @param {HTMLElement} panel
 * @param {string} msg
 * @param {'ok'|'error'} [kind='ok']
 */
function poolStatus(panel, msg, kind = 'ok') {
  const el = panel.querySelector('#bfw-pool-status');
  if (!el) return;
  el.textContent = msg;
  el.className = `bfw-pool-status${kind === 'error' ? ' error' : ''}`;
  if (msg) {
    setTimeout(() => {
      if (el.textContent === msg) {
        el.textContent = '';
        el.className = 'bfw-pool-status';
      }
    }, 3000);
  }
}

/**
 * Bind all image-pool related events: upload, drag-drop, delete, clear.
 * @param {HTMLElement} panel
 */
export function bindPoolEvents(panel) {
  const dropZone = panel.querySelector('#bfw-pool-drop-zone');
  const fileInput = panel.querySelector('#bfw-pool-file-input');
  const uploadBtn = panel.querySelector('#bfw-btn-upload');
  const captureBtn = panel.querySelector('#bfw-btn-capture');
  const clearBtn = panel.querySelector('#bfw-btn-clear-pool');

  if (!dropZone || !fileInput) return;

  // ---- Blur toggle ----
  const eyeBtn = panel.querySelector('#bfw-btn-eye');
  const thumbsEl = panel.querySelector('#bfw-pool-thumbs');
  if (eyeBtn && thumbsEl) {
    eyeBtn.addEventListener('click', () => {
      const active = thumbsEl.classList.toggle('blur');
      eyeBtn.classList.toggle('active', active);
      eyeBtn.innerHTML = active ? icons.eyeOff : icons.eye;
      eyeBtn.title = active ? '显示原图' : '隐私模糊';
    });
  }

  // ---- Face preview button ----
  const previewBtn = panel.querySelector('#bfw-btn-preview');
  if (previewBtn) {
    previewBtn.addEventListener('click', () => {
      openFacePreview();
    });
  }

  // ---- Weight toggle ----
  const weightBtn = panel.querySelector('#bfw-btn-weight');
  if (weightBtn) {
    // Init from settings
    const weightOn = getSetting('dynamicWeight', true);
    weightBtn.classList.toggle('active', weightOn);
    weightBtn.title = weightOn
      ? '动态权重: 开 — 根据图片成功率自动调整选中概率'
      : '动态权重: 关 — 所有图片等概率随机选取';

    weightBtn.addEventListener('click', () => {
      const active = weightBtn.classList.toggle('active');
      weightBtn.title = active
        ? '动态权重: 开 — 根据图片成功率自动调整选中概率'
        : '动态权重: 关 — 所有图片等概率随机选取';
      setSetting('dynamicWeight', active);
    });
  }

  // ---- Upload trigger ----
  function openFilePicker() {
    fileInput.value = ''; // Allow re-uploading the same file
    fileInput.click();
  }

  dropZone.addEventListener('click', (e) => {
    // Don't trigger if user clicked the hidden input itself
    if (e.target === fileInput) return;
    openFilePicker();
  });

  if (uploadBtn) {
    uploadBtn.addEventListener('click', openFilePicker);
  }

  // ---- Capture button (video frame → pool) ----
  if (captureBtn) {
    captureBtn.addEventListener('click', async () => {
      // Defensive: don't allow double-clicks while capture is in progress
      if (captureBtn.disabled) return;
      captureBtn.disabled = true;
      captureBtn.innerHTML = `${icons.clock} 正在捕获…`;
      // Add spin animation to the clock icon
      const clockIcon = captureBtn.querySelector('.bfw-icon');
      if (clockIcon) clockIcon.classList.add('bfw-icon-spin');

      try {
        await handleCapture(panel);
      } finally {
        captureBtn.disabled = false;
        captureBtn.innerHTML = `${icons.film} 捕获`;
      }
    });
  }

  // ---- File selection ----
  fileInput.addEventListener('change', () => {
    const files = Array.from(fileInput.files || []);
    if (files.length > 0) {
      handleUpload(panel, files);
    }
  });

  // ---- Drag and drop ----
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropZone.classList.add('drag-over');
  });

  dropZone.addEventListener('dragleave', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropZone.classList.remove('drag-over');
  });

  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropZone.classList.remove('drag-over');

    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length > 0) {
      handleUpload(panel, files);
    }
  });

  // ---- Delete image (via custom event) ----
  panel.addEventListener('bfw:delete-image', async (e) => {
    const { id } = /** @type {CustomEvent} */ (e).detail;
    if (id == null) return;

    const ok = await removeImage(id);
    if (ok) {
      poolStatus(panel, '图片已移除');
      appendLog('图片已从图片池移除');
    }
    refreshPoolUI(panel);
  });

  // ---- Clear all ----
  if (clearBtn) {
    clearBtn.addEventListener('click', async () => {
      const count = poolSize();
      if (count === 0) return;

      // Safety check — don't confirm if only 1 image
      if (count > 1) {
        const confirmed = confirm(`确定要删除图片池中全部 ${count} 张图片吗？`);
        if (!confirmed) return;
      }

      await clearPool();
      refreshPoolUI(panel);
      poolStatus(panel, '全部图片已清空');
      appendLog(`图片池已清空 (原有 ${count} 张)`);
    });
  }

  // ---- Stats popup dismissal — click outside closes it ----
  document.addEventListener('click', (e) => {
    // If there's a stats popup open and the click is not on an info button
    // or inside the popup itself, close it.
    const popup = document.querySelector('.bfw-thumb-stats-popup');
    if (!popup) return;
    if (popup.contains(e.target)) return;
    if (e.target.closest('.bfw-thumb-info')) return;
    hideStatsPopup();
  });

  // ---- Escape key dismissal ----
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hideStatsPopup();
    }
  });
}

/**
 * Process and upload a batch of files to the image pool.
 * @param {HTMLElement} panel
 * @param {File[]} files
 */
async function handleUpload(panel, files) {
  const cap = poolCapacity();
  const current = poolSize();

  if (current >= cap) {
    poolStatus(panel, `图片池已满 (${current}/${cap})。请先移除一些图片。`, 'error');
    return;
  }

  // Filter to images only (defensive — the input accept attr should catch most)
  const imageFiles = files.filter((f) =>
    f.type.startsWith('image/') || f.type === '',
  );

  if (imageFiles.length === 0) {
    poolStatus(panel, '未选择有效的图片文件', 'error');
    return;
  }

  poolStatus(panel, `正在处理 ${imageFiles.length} 张图片…`);

  try {
    const result = await addImages(imageFiles);

    // Refresh UI + log
    refreshPoolUI(panel);

    // Build status message
    const parts = [];
    if (result.added.length > 0) parts.push(`${result.added.length} 张已添加`);
    if (result.skipped > 0) parts.push(`${result.skipped} 张已跳过`);

    if (parts.length > 0) {
      const isError = result.added.length === 0;
      poolStatus(panel, parts.join(', '), isError ? 'error' : 'ok');
    }

    if (result.added.length > 0) {
      appendLog(`图片池: 已添加 ${result.added.length} 张图片 (${poolSize()}/${cap})`);
    }
    if (result.skipped > 0) {
      appendLog(`图片池: ${result.skipped} 个文件已跳过 (无效/重复/已满)`);
    }
  } catch (e) {
    poolStatus(panel, '上传失败 — 请查看控制台', 'error');
    console.error('Image pool upload error:', e);
  }
}

/**
 * Capture a frame from the video element and feed it into the image pool.
 * @param {HTMLElement} panel
 */
async function handleCapture(panel) {
  const cap = poolCapacity();
  const current = poolSize();

  if (current >= cap) {
    poolStatus(panel, `图片池已满 (${current}/${cap})。请先移除一些图片。`, 'error');
    return;
  }

  // Reset interval gate so manual capture always works

  const video = findVideoElement(VIDEO_CAPTURE_SELECTORS);
  if (!video) {
    poolStatus(panel, '页面上未找到视频元素', 'error');
    return;
  }

  const dataUrl = captureFrame(video, IMAGE_POOL_CONFIG.JPEG_QUALITY);
  if (!dataUrl) {
    poolStatus(panel, '视频帧捕获失败', 'error');
    return;
  }

  poolStatus(panel, '已捕获帧 — 正在验证…');

  const useful = await isFrameUseful(dataUrl);
  if (!useful) {
    poolStatus(panel, '捕获的帧为空或无效 — 已跳过', 'error');
    return;
  }

  // Store in pool
  const ts = Date.now();
  const name = `captured_${ts}`;
  const entry = await addImageFromDataURI(dataUrl, name);

  if (!entry) {
    poolStatus(panel, '帧未保存 (重复/已满/存储错误)', 'error');
    return;
  }

  refreshPoolUI(panel);
  poolStatus(panel, `已捕获! ${entry.width}×${entry.height} → 图片池 (${poolSize()}/${cap})`);
  appendLog(`已捕获帧: ${entry.width}×${entry.height} → 图片池`);
}
