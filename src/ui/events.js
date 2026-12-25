/**
 * @file UI event handlers — edge-drawer hover/pin, action buttons, image pool interactions.
 */

import { addImages, removeImage, clearPool, poolSize, poolCapacity, addImageFromDataURI } from '../pool/image-pool.js';
import { findVideoElement, captureFrame, isFrameUseful } from '../utils/video-capture.js';
import { IMAGE_POOL_CONFIG, VIDEO_CAPTURE_SELECTORS, STUDY_LIMIT_CONFIG, DAILY_QUOTA_CONFIG, REMOTE_MONITOR_CONFIG } from '../config.js';
import { getSetting, setSetting, onChange } from '../settings.js';
import { normalizeLimitValue, formatTargetNodeLabel } from '../utils/study-limit.js';
import {
  getDailyQuotaSnapshot,
  setDailyCompletedLessons,
  normalizeDailyLimit,
  normalizeDailyCompleted,
  onDailyQuotaChange,
} from '../utils/daily-quota.js';
import {
  getEffectiveRemoteMode,
  getEffectiveWorkerEndpoint,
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
import { openRemoteMonitorModal, REMOTE_CHANNEL_META } from './remote-monitor-modal.js';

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
    // Don't close on clicks inside the panel or any modal overlay
    if (panel.contains(e.target) || e.target.closest('.bfw-ce-overlay, .bfw-fp-overlay, .bfw-ie-overlay, .bfw-rm-overlay, .bfw-thumb-stats-popup')) return;
    panel.classList.remove('open');
  }, true);

  // ---- Escape key (non-pinned only) ----

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && panel.classList.contains('open') && !panel.classList.contains('pinned')) {
      // Don't close panel when a popup or modal is open —
      // let their own Escape handlers dismiss them first.
      if (document.querySelector('.bfw-thumb-stats-popup, .bfw-ce-overlay, .bfw-fp-overlay, .bfw-ie-overlay, .bfw-rm-overlay')) return;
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

  // ---- Daily lesson quota controls (default 8 lessons/day + calibration) ----
  bindDailyQuota(panel);

  // ---- Study limit controls (none / lessons / minutes / node) ----
  bindStudyLimit(panel);

  // ---- Remote monitoring & push notifications ----
  bindRemoteMonitor(panel);
}

/**
 * Bind daily lesson quota progress bar, manual calibration controls,
 * daily cap input, and auto-stop checkbox.
 * @param {HTMLElement} panel
 */
function bindDailyQuota(panel) {
  const box = panel.querySelector('#bfw-daily-quota-box');
  const badgeEl = panel.querySelector('#bfw-daily-badge');
  const barFill = panel.querySelector('#bfw-daily-bar-fill');
  const completedEl = panel.querySelector('#bfw-daily-completed');
  const limitEl = panel.querySelector('#bfw-daily-limit');
  const decBtn = panel.querySelector('#bfw-daily-dec');
  const incBtn = panel.querySelector('#bfw-daily-inc');
  const autoStopEl = panel.querySelector('#bfw-daily-autostop');
  const detailEl = panel.querySelector('#bfw-daily-detail');

  if (!box || !completedEl || !limitEl || !autoStopEl) return;

  function renderDailyQuota(snapshot = null) {
    const q = snapshot || getDailyQuotaSnapshot();
    box.classList.toggle('is-reached', q.reached);

    if (badgeEl) {
      badgeEl.textContent = q.reached
        ? `${q.completed}/${q.limit} · 已满`
        : `${q.completed}/${q.limit} · 剩 ${q.remaining}`;
      badgeEl.classList.toggle('is-reached', q.reached);
    }

    if (barFill) {
      barFill.style.width = `${Math.min(100, Math.max(0, q.pct))}%`;
    }

    if (document.activeElement !== completedEl) {
      completedEl.value = String(q.completed);
    }
    if (document.activeElement !== limitEl) {
      limitEl.value = String(q.limit);
    }
    autoStopEl.checked = q.autoStop;

    if (decBtn) decBtn.disabled = q.completed <= 0;

    if (detailEl) {
      detailEl.textContent = q.reached
        ? (q.autoStop
          ? `今日 ${q.limit} 课时额度已满（满额自停已开启）· 每日 00:00 清零`
          : `今日已完成 ${q.completed}/${q.limit} 课时（满额自停已关闭）`)
        : `今日还剩 ${q.remaining} 课时 · 手机推送与看板均自动附带此进度`;
    }
  }

  function commitCompleted() {
    const clamped = normalizeDailyCompleted(completedEl.value);
    completedEl.value = String(clamped);
    const prev = getDailyQuotaSnapshot().completed;
    const next = setDailyCompletedLessons(clamped);
    if (next.completed !== prev) {
      appendLog(`已手动校准今日课时：已完成 ${next.completed}/${next.limit} 课时，还剩 ${next.remaining} 课时`);
    }
    renderDailyQuota(next);
  }

  function commitLimit() {
    const clamped = normalizeDailyLimit(limitEl.value);
    limitEl.value = String(clamped);
    const prev = getSetting('dailyLessonLimit', DAILY_QUOTA_CONFIG.DEFAULT_MAX_LESSONS);
    if (clamped !== prev) {
      setSetting('dailyLessonLimit', clamped);
      const q = getDailyQuotaSnapshot();
      appendLog(`已更新每日课时上限为 ${q.limit} 课时（今日已完成 ${q.completed}，还剩 ${q.remaining}）`);
    }
    renderDailyQuota();
  }

  if (decBtn) {
    decBtn.addEventListener('click', () => {
      const cur = getDailyQuotaSnapshot().completed;
      const next = setDailyCompletedLessons(Math.max(0, cur - 1));
      appendLog(`已校准今日课时：已完成 ${next.completed}/${next.limit} 课时，还剩 ${next.remaining} 课时`);
      renderDailyQuota(next);
    });
  }

  if (incBtn) {
    incBtn.addEventListener('click', () => {
      const cur = getDailyQuotaSnapshot().completed;
      const next = setDailyCompletedLessons(cur + 1);
      appendLog(`已校准今日课时：已完成 ${next.completed}/${next.limit} 课时，还剩 ${next.remaining} 课时`);
      renderDailyQuota(next);
    });
  }

  completedEl.addEventListener('change', commitCompleted);
  completedEl.addEventListener('blur', commitCompleted);
  completedEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitCompleted();
      completedEl.blur();
    }
  });

  limitEl.addEventListener('change', commitLimit);
  limitEl.addEventListener('blur', commitLimit);
  limitEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitLimit();
      limitEl.blur();
    }
  });

  autoStopEl.addEventListener('change', () => {
    setSetting('dailyLessonAutoStop', autoStopEl.checked);
    appendLog(autoStopEl.checked ? '已开启「满今日上限自动停止」' : '已关闭「满今日上限自动停止」（仍会统计并推送进度）');
    renderDailyQuota();
  });

  onDailyQuotaChange((snap) => renderDailyQuota(snap));
  renderDailyQuota();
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

/**
 * Build a concise human-readable summary for the compact remote monitor card.
 * @returns {string}
 */
function buildRemoteSummaryText() {
  const mode = getEffectiveRemoteMode();
  const endpoint = getEffectiveWorkerEndpoint();
  const ch = getSetting('remoteNotifyChannel', 'none');
  const notifyUrl = String(getSetting('remoteNotifyUrl', '') || '').trim();
  const meta = REMOTE_CHANNEL_META[ch] || REMOTE_CHANNEL_META.none;
  const reportMin = Number(getSetting('remoteReportIntervalMin', REMOTE_MONITOR_CONFIG.DEFAULT_REPORT_INTERVAL_MIN)) || 0;

  const hasWorker = Boolean(endpoint);
  const hasChannel = ch !== 'none' && Boolean(notifyUrl);

  if (!hasWorker && !hasChannel) {
    return '挂机刷课时可将异常/完成提醒推送到手机，或配合 Worker 查看实时看板';
  }

  const parts = [];
  parts.push(mode === 'worker' ? (hasWorker ? 'Worker 中继' : 'Worker 模式(未填地址)') : '直连推送');
  parts.push(ch === 'none' ? '仅网页看板' : (hasChannel ? meta.shortName : `${meta.shortName}(未填参数)`));
  if (reportMin > 0) parts.push(`每 ${reportMin} 分汇报`);
  return parts.join(' · ');
}

/**
 * Bind the compact remote monitoring summary card inside the drawer panel.
 * Full multi-step configuration lives in remote-monitor-modal.js.
 * @param {HTMLElement} panel
 */
function bindRemoteMonitor(panel) {
  const box = panel.querySelector('#bfw-remote-box');
  const masterToggle = panel.querySelector('#bfw-toggle-remote-monitor');
  const badgeEl = panel.querySelector('#bfw-remote-badge');
  const summaryEl = panel.querySelector('#bfw-remote-summary');
  const configBtn = panel.querySelector('#bfw-btn-remote-config');
  const dashboardBtn = panel.querySelector('#bfw-btn-remote-dashboard');

  if (!box || !masterToggle) return;

  function openModal() {
    openRemoteMonitorModal({ onLog: appendLog });
  }

  function syncCard() {
    const enabled = Boolean(getSetting('remoteMonitorEnabled', false));
    masterToggle.checked = enabled;
    box.classList.toggle('is-enabled', enabled);

    if (summaryEl) {
      summaryEl.textContent = buildRemoteSummaryText();
    }

    if (dashboardBtn) {
      const url = getRemoteDashboardUrl();
      dashboardBtn.disabled = !url;
      dashboardBtn.title = url
        ? `打开远程监控看板 (${url})`
        : '需在「配置监控」中选择 Worker 模式并填写地址';
    }
  }

  masterToggle.addEventListener('change', () => {
    const enabled = masterToggle.checked;
    setSetting('remoteMonitorEnabled', enabled);
    if (enabled) {
      appendLog('远程监控与推送已开启');
      // If nothing is configured yet, guide the user straight into the config modal
      const hasWorker = Boolean(getEffectiveWorkerEndpoint());
      const hasChannel = getSetting('remoteNotifyChannel', 'none') !== 'none'
        && Boolean(String(getSetting('remoteNotifyUrl', '') || '').trim());
      if (!hasWorker && !hasChannel) {
        openModal();
      }
    } else {
      appendLog('远程监控与推送已关闭');
    }
    syncCard();
  });

  if (configBtn) configBtn.addEventListener('click', openModal);
  if (summaryEl) summaryEl.addEventListener('click', openModal);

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

  for (const key of [
    'remoteMonitorEnabled',
    'remoteMode',
    'remoteEndpoint',
    'remoteToken',
    'remoteNotifyChannel',
    'remoteNotifyUrl',
    'remoteReportIntervalMin',
  ]) {
    onChange(key, syncCard);
  }

  syncCard();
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
