/* global PDShared, chrome */
(function initPopup() {
  'use strict';

  const PD = PDShared;
  const SETTINGS_KEY = 'pdSettings';
  const HISTORY_KEY = 'pdHistory';
  const POLL_MS = 700;
  const SAVE_DEBOUNCE_MS = 400;
  const HISTORY_VISIBLE_LIMIT = 6;

  const ids = [
    'open-cnki', 'state-dot', 'state-kicker', 'state-pill', 'state-title', 'state-desc',
    'job-progress', 'progress-step', 'progress-stats', 'progress-track', 'progress-fill',
    'progress-current', 'progress-message', 'stop-button', 'failure-preview', 'state-notice',
    'start-button', 'start-label', 'save-state', 'settings-fieldset', 'format-hint', 'concurrency-hint', 'folder', 'open-settings',
    'concurrency', 'concurrency-wrap', 'concurrency-error', 'download-interval', 'download-interval-wrap',
    'download-interval-error', 'download-interval-hint',
    'skip-completed', 'history-count', 'clear-history', 'history-empty', 'history-list',
    'open-folder'
  ];
  const els = {};
  for (const id of ids) {
    els[id.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase())] = document.getElementById(id);
  }

  let activeTab = null;
  let status = null;
  let notice = '';
  let settings = PD.normalizedSettings(null);
  let history = {};
  let historySignature = null;
  let saveTimer = null;
  let saveStateTimer = null;
  let clearTimer = null;
  let clearArmed = false;
  let pollTimer = null;
  let refreshing = false;

  function errorText(error) {
    let message = String(error && error.message ? error.message : (error || '操作失败')).trim();
    message = message.replace(/^Error:\s*/i, '');
    if (/Could not establish connection|Receiving end does not exist|Cannot access contents/i.test(message)) {
      return '无法连接知网检索结果页，请刷新知网页面后重试。';
    }
    if (/No tab with id|tab was closed|Invalid tab ID/i.test(message)) {
      return '知网标签页已关闭，请重新打开检索结果页。';
    }
    return message || '操作失败';
  }

  function isCnkiUrl(rawUrl) {
    try {
      const url = new URL(rawUrl);
      const host = url.hostname.toLowerCase();
      return url.protocol === 'https:' && (host === 'cnki.net' || host.endsWith('.cnki.net'));
    } catch (error) {
      return false;
    }
  }

  function setNotice(text) {
    notice = text || '';
    els.stateNotice.hidden = !notice;
    els.stateNotice.textContent = notice;
  }

  function setSaveState(text, tone) {
    els.saveState.textContent = text;
    els.saveState.classList.toggle('is-saved', tone === 'saved');
    els.saveState.classList.toggle('is-error', tone === 'error');
  }

  function announceSaved() {
    clearTimeout(saveStateTimer);
    setSaveState('已保存', 'saved');
    saveStateTimer = setTimeout(() => setSaveState('自动保存', ''), 1800);
  }

  function selectedFormat() {
    const checked = document.querySelector('input[name="format"]:checked');
    return checked ? checked.value : PD.DEFAULT_SETTINGS.format;
  }

  function readIntegerSetting(input, wrap, errorElement, limits) {
    const raw = String(input.value == null ? '' : input.value).trim();
    const value = Number(raw);
    const valid = raw !== '' && Number.isInteger(value) && value >= limits.min && value <= limits.max;
    wrap.classList.toggle('is-invalid', !valid);
    input.setAttribute('aria-invalid', valid ? 'false' : 'true');
    errorElement.hidden = valid;
    return valid ? value : null;
  }

  function readConcurrency() {
    return readIntegerSetting(els.concurrency, els.concurrencyWrap, els.concurrencyError, PD.CONCURRENCY_LIMITS);
  }

  function readInterval() {
    return readIntegerSetting(els.downloadInterval, els.downloadIntervalWrap, els.downloadIntervalError, PD.DOWNLOAD_INTERVAL_LIMITS);
  }

  function selectedConcurrency() {
    const value = readConcurrency();
    return value == null ? settings.concurrency : value;
  }

  function selectedInterval() {
    const value = readInterval();
    return value == null ? settings.downloadIntervalSeconds : value;
  }

  function concurrencyHint(concurrency) {
    return concurrency > 1
      ? `每轮最多 ${concurrency} 篇并行；本轮全部处理完后，按“每轮下载间隔”进入下一轮。遇到登录或安全验证会暂停并降为单篇。`
      : '每轮处理 1 篇，最稳妥；把“同时处理”调到 2–8 路可提高单轮并行度。';
  }

  function updateConcurrencyHint() {
    els.concurrencyHint.textContent = concurrencyHint(selectedConcurrency());
  }

  function intervalHint(seconds) {
    return seconds === 0
      ? '0 秒表示一轮全部处理完后立即开始下一轮。'
      : `一轮中的文献全部处理完后，等待 ${seconds} 秒再开始下一轮。`;
  }

  function updateIntervalHint() {
    els.downloadIntervalHint.textContent = intervalHint(selectedInterval());
  }

  function formatHint(format) {
    if (format === 'pdf') {
      return '只下载 PDF；如果某篇没有 PDF，会记为失败并继续下一篇。';
    }
    if (format === 'caj') {
      return '只下载 CAJ；如果某篇没有 CAJ，会记为失败并继续下一篇。';
    }
    return '优先下载 PDF，没有 PDF 时自动改用 CAJ。';
  }

  function updateFormatHint() {
    els.formatHint.textContent = formatHint(selectedFormat());
  }

  function applySettingsToForm() {
    const radio = document.querySelector(`input[name="format"][value="${settings.format}"]`);
    if (radio) {
      radio.checked = true;
    }
    els.concurrency.value = String(settings.concurrency);
    els.downloadInterval.value = String(settings.downloadIntervalSeconds);
    els.folder.value = settings.folder;
    els.skipCompleted.checked = settings.skipCompleted;
    readConcurrency();
    readInterval();
    updateFormatHint();
    updateConcurrencyHint();
    updateIntervalHint();
  }

  function candidateSettings(normalizeFolder) {
    let folder = els.folder.value;
    if (normalizeFolder) {
      folder = PD.sanitizeFolder(folder);
    }
    const concurrency = readConcurrency();
    const downloadIntervalSeconds = readInterval();
    if (concurrency == null || downloadIntervalSeconds == null) {
      return null;
    }
    return PD.normalizedSettings({
      folder,
      format: selectedFormat(),
      skipCompleted: els.skipCompleted.checked,
      waitSeconds: settings.waitSeconds,
      downloadTimeoutSeconds: settings.downloadTimeoutSeconds,
      concurrency,
      downloadIntervalSeconds
    });
  }

  async function saveSettingsNow(normalizeFolder) {
    clearTimeout(saveTimer);
    saveTimer = null;
    const next = candidateSettings(Boolean(normalizeFolder));
    if (!next) {
      setSaveState('请检查数值', 'error');
      return false;
    }
    if (normalizeFolder) {
      els.folder.value = next.folder;
    }
    try {
      await chrome.storage.local.set({ [SETTINGS_KEY]: next });
      settings = next;
      announceSaved();
      return true;
    } catch (error) {
      setSaveState('保存失败', 'error');
      setNotice('设置保存失败：' + errorText(error));
      return false;
    }
  }

  async function commitSettings(normalizeFolder) {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (readConcurrency() == null) {
      els.concurrency.value = String(settings.concurrency);
    }
    if (readInterval() == null) {
      els.downloadInterval.value = String(settings.downloadIntervalSeconds);
    }
    updateConcurrencyHint();
    updateIntervalHint();
    return saveSettingsNow(normalizeFolder);
  }

  function scheduleSettingsSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveSettingsNow(false);
    }, SAVE_DEBOUNCE_MS);
  }

  async function loadSettings() {
    try {
      const saved = await chrome.storage.local.get(SETTINGS_KEY);
      settings = PD.normalizedSettings(saved[SETTINGS_KEY]);
    } catch (error) {
      settings = PD.normalizedSettings(null);
      setNotice('读取设置失败：' + errorText(error));
    }
    applySettingsToForm();
  }

  function formatTime(timestamp) {
    const date = new Date(Number(timestamp));
    if (!Number.isFinite(date.getTime())) {
      return '';
    }
    const now = new Date();
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    if (date.toDateString() === now.toDateString()) {
      return `今天 ${hh}:${mm}`;
    }
    if (date.getFullYear() === now.getFullYear()) {
      return `${date.getMonth() + 1}月${date.getDate()}日 ${hh}:${mm}`;
    }
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${hh}:${mm}`;
  }

  function fileTypeFromName(filename) {
    const match = /\.([a-z0-9]{1,6})$/i.exec(String(filename || ''));
    return match ? match[1].toUpperCase() : '文献';
  }

  function createHistoryItem(record) {
    const item = document.createElement('div');
    item.className = 'history-item';
    if (record.filename) {
      item.title = '保存为：' + record.filename;
    }

    const icon = document.createElement('span');
    icon.className = 'history-item-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = '<svg viewBox="0 0 20 20" width="15" height="15"><path d="M6 2.6h5l3 3v10.8a.7.7 0 0 1-.7.7H6a.7.7 0 0 1-.7-.7V3.3a.7.7 0 0 1 .7-.7Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M11 2.8v3.1h3.1M7.6 9.4h4.2M7.6 12h3.1" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    const copy = document.createElement('div');
    copy.className = 'history-item-copy';
    const title = document.createElement('div');
    title.className = 'history-item-title';
    title.textContent = record.title || '未命名文献';
    const meta = document.createElement('div');
    meta.className = 'history-item-meta';
    meta.textContent = [
      fileTypeFromName(record.filename),
      PD.formatBytes(record.fileSize),
      formatTime(record.completedAt)
    ].filter(Boolean).join(' · ');
    copy.append(title, meta);
    item.append(icon, copy);
    return item;
  }

  function renderHistory() {
    const entries = Object.entries(history)
      .filter(([, record]) => record && typeof record === 'object' && record.title)
      .map(([key, record]) => Object.assign({ key }, record))
      .sort((left, right) => Number(right.completedAt || 0) - Number(left.completedAt || 0));
    els.historyCount.textContent = entries.length ? entries.length + ' 条' : '';
    els.historyCount.hidden = entries.length === 0;
    els.historyEmpty.hidden = entries.length > 0;
    els.clearHistory.hidden = entries.length === 0;
    els.historyList.replaceChildren();
    for (const record of entries.slice(0, HISTORY_VISIBLE_LIMIT)) {
      els.historyList.appendChild(createHistoryItem(record));
    }
  }

  async function refreshHistory() {
    try {
      const saved = await chrome.storage.local.get(HISTORY_KEY);
      const raw = saved[HISTORY_KEY];
      const next = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      const signature = JSON.stringify(next);
      if (signature !== historySignature) {
        historySignature = signature;
        history = next;
        renderHistory();
      }
    } catch (error) {
      // The popup can outlive a service worker restart; keep the last rendered list.
    }
  }

  function resetClearButton() {
    clearArmed = false;
    clearTimeout(clearTimer);
    els.clearHistory.textContent = '清空记录';
    els.clearHistory.title = '清空已下载记录（再次点击确认）';
  }

  function humanizeReason(reason) {
    return String(reason || '下载失败').replace(/[。.]\s*$/, '');
  }

  function renderFailurePreview(job) {
    const failures = Array.isArray(job.failures) ? job.failures : [];
    if (job.active || failures.length === 0) {
      els.failurePreview.hidden = true;
      return;
    }
    const first = failures[0] || {};
    let text = '最近失败：' + (first.title || '未命名文献') + ' — ' + humanizeReason(first.reason);
    if (failures.length > 1) {
      text += `（另有 ${failures.length - 1} 篇失败）`;
    }
    els.failurePreview.textContent = text;
    els.failurePreview.hidden = false;
  }

  function setState(options) {
    els.stateKicker.textContent = options.kicker;
    els.stateDot.dataset.tone = options.tone || 'muted';
    els.stateTitle.textContent = options.title;
    els.stateDesc.textContent = options.description;
    if (options.pill) {
      els.statePill.textContent = options.pill;
      els.statePill.hidden = false;
    } else {
      els.statePill.hidden = true;
    }
  }

  function renderActiveJob(job, selected) {
    const total = Math.max(1, Number(job.total) || 1);
    const processed = Number(job.processed) || 0;
    const index = Math.max(1, Math.min(Number(job.index) || 1, total));
    const percent = Math.max(0, Math.min(100, Math.round(processed / total * 100)));
    const concurrency = Number(job.concurrency) || 1;
    const activeCount = Number(job.activeCount) || 0;
    let title = concurrency > 1 ? `正在分轮并行下载文献（每轮最多 ${concurrency} 篇）` : '正在逐篇下载文献';
    let tone = 'active';
    if (job.cancelRequested) {
      title = '正在停止任务…';
      tone = 'muted';
    } else if (job.phase === 'manual') {
      title = job.currentStage === 'login' ? '请在详情页登录知网' : '请在详情页完成验证';
      tone = 'warn';
    } else if (job.downgraded) {
      title = '已降为单篇继续下载';
      tone = 'warn';
    }
    setState({
      kicker: job.phase === 'manual' ? '等待你手动完成' : '任务进行中',
      title,
      description: job.message || '正在处理文献，请保持浏览器窗口开启。',
      tone,
      pill: job.phase === 'manual' ? '待处理' : `${processed}/${job.total}`
    });
    els.jobProgress.hidden = false;
    els.progressStep.textContent = concurrency > 1
      ? `已处理 ${processed} / ${job.total} 篇 · ${activeCount} 篇进行中`
      : `第 ${index} / ${job.total} 篇`;
    els.progressStats.textContent = `成功 ${job.completed} · 跳过 ${job.skipped} · 失败 ${job.failed}`;
    els.progressFill.style.width = percent + '%';
    els.progressTrack.setAttribute('aria-valuenow', String(percent));
    els.progressCurrent.hidden = !job.currentTitle;
    els.progressCurrent.textContent = job.currentTitle || '';
    els.progressCurrent.title = job.currentTitle || '';
    els.progressMessage.textContent = job.message || '';
    els.stopButton.disabled = Boolean(job.cancelRequested);
    els.stopButton.textContent = job.cancelRequested ? '正在停止…' : '停止任务';
    els.startButton.disabled = true;
    els.startLabel.textContent = job.cancelRequested
      ? '正在停止…'
      : (job.phase === 'manual' ? '等待手动完成…' : '任务进行中…');
    els.settingsFieldset.disabled = true;
    if (concurrency > 1) {
      els.concurrencyHint.textContent = job.downgraded
        ? '本次任务已自动降为单篇继续；下次开始时会恢复你保存的设置。'
        : concurrencyHint(concurrency);
    }
  }

  function renderFinishedJob(job, selected) {
    const processed = Number(job.processed) || 0;
    const unprocessed = Math.max(0, Number(job.total) - processed);
    let title = '下载完成';
    let tone = 'ready';
    if (job.phase === 'aborted') {
      title = '任务已中止';
      tone = 'error';
    } else if (job.phase === 'cancelled') {
      title = '任务已停止';
      tone = 'warn';
    } else if (job.failed > 0) {
      title = '下载完成，但有失败';
      tone = 'warn';
    }
    let description = `成功 ${job.completed} 篇 · 跳过 ${job.skipped} 篇 · 失败 ${job.failed} 篇`;
    if (unprocessed > 0) {
      description += ` · 未处理 ${unprocessed} 篇`;
    }
    setState({
      kicker: '上次任务结果',
      title,
      description,
      tone,
      pill: job.completed > 0 ? `成功 ${job.completed} 篇` : ''
    });
    renderFailurePreview(job);
    const canStart = selected > 0;
    els.startButton.disabled = !canStart;
    els.startLabel.textContent = canStart ? `再次下载（${selected} 篇）` : '请先勾选文献';
    els.settingsFieldset.disabled = false;
    updateConcurrencyHint();
    updateIntervalHint();
  }

  function renderSelection(selected, invalidSelected) {
    if (selected > 0) {
      const concurrency = selectedConcurrency();
      setState({
        kicker: '已连接当前检索页',
        title: `已勾选 ${selected} 篇文献`,
        description: concurrency > 1
          ? `点击下方按钮，将每轮并行打开 ${concurrency} 篇文献的详情页并下载。过程中请保持浏览器窗口开启。`
          : '点击下方按钮，将逐篇打开详情页并下载。过程中请保持浏览器窗口开启。',
        tone: 'ready',
        pill: `已选 ${selected} 篇`
      });
      els.startButton.disabled = false;
      els.startLabel.textContent = `开始下载（${selected} 篇）`;
    } else {
      setState({
        kicker: '已连接当前检索页',
        title: invalidSelected > 0 ? '勾选的行未能识别到文献' : '还没有勾选文献',
        description: invalidSelected > 0
          ? '请刷新知网结果页后重新勾选；也可以查看结果页右下角浮层的提示。'
          : '请在检索结果页勾选要下载的文献（可全选本页），再回来开始。',
        tone: invalidSelected > 0 ? 'warn' : 'muted',
        pill: '0 篇'
      });
      els.startButton.disabled = true;
      els.startLabel.textContent = '请先勾选文献';
    }
    els.settingsFieldset.disabled = false;
    updateConcurrencyHint();
    updateIntervalHint();
  }

  function renderStatus() {
    els.jobProgress.hidden = true;
    els.failurePreview.hidden = true;
    els.startButton.disabled = true;
    els.stateNotice.hidden = !notice;
    els.stateNotice.textContent = notice;

    if (!status) {
      setState({
        kicker: '正在连接当前页面',
        title: '正在读取页面状态…',
        description: '请稍候。',
        tone: 'muted'
      });
      els.startLabel.textContent = '下载已勾选文献';
      els.settingsFieldset.disabled = false;
      return;
    }
    if (!status.onCnki) {
      setState({
        kicker: '未在知网页',
        title: '在知网检索结果页开始',
        description: '打开中国知网，进入检索结果页并勾选要下载的文献，然后回到这里。',
        tone: 'muted'
      });
      els.startLabel.textContent = '请先打开知网检索页';
      els.settingsFieldset.disabled = false;
      return;
    }
    if (!status.connected) {
      setState({
        kicker: '尚未连接当前页面',
        title: '请刷新知网页面后重试',
        description: '如果刚刚安装或更新了扩展，请刷新当前知网标签页；也可以查看结果页右下角的浮动面板。',
        tone: 'error'
      });
      els.startLabel.textContent = '等待连接知网页面';
      els.settingsFieldset.disabled = false;
      return;
    }
    if (!status.isResults) {
      setState({
        kicker: '尚未进入检索结果',
        title: '请打开知网检索结果页',
        description: '进入检索结果页并勾选要下载的文献，再点击这里的开始按钮。',
        tone: 'muted'
      });
      els.startLabel.textContent = '等待勾选文献';
      els.settingsFieldset.disabled = false;
      return;
    }

    const selected = Number(status.selected) || 0;
    const job = status.job;
    if (job && job.active) {
      renderActiveJob(job, selected);
    } else if (job) {
      renderFinishedJob(job, selected);
    } else {
      renderSelection(selected, Number(status.invalidSelected) || 0);
    }
  }

  async function refreshStatus() {
    if (refreshing) {
      return;
    }
    refreshing = true;
    try {
      let tab = null;
      try {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        tab = tabs && tabs[0] ? tabs[0] : null;
      } catch (error) {
        tab = null;
      }
      activeTab = tab;
      if (!tab || !isCnkiUrl(tab.url)) {
        status = { connected: false, onCnki: false };
      } else {
        try {
          const response = await chrome.tabs.sendMessage(tab.id, { type: 'PD_GET_STATUS' });
          if (!response || !response.ok) {
            throw new Error((response && response.error) || '知网页面没有响应。');
          }
          status = {
            connected: true,
            onCnki: true,
            isResults: Boolean(response.isResults),
            selected: Number(response.selected) || 0,
            invalidSelected: Number(response.invalidSelected) || 0,
            job: response.job || null
          };
        } catch (error) {
          status = { connected: false, onCnki: true };
        }
      }
      renderStatus();
      await refreshHistory();
    } finally {
      refreshing = false;
    }
  }

  async function sendToPage(message) {
    if (!activeTab) {
      throw new Error('没有找到当前标签页。');
    }
    return chrome.tabs.sendMessage(activeTab.id, message);
  }

  async function handleStart() {
    if (els.startButton.disabled) {
      return;
    }
    setNotice('');
    els.startButton.disabled = true;
    els.startLabel.textContent = '正在启动…';
    try {
      const response = await sendToPage({ type: 'PD_START' });
      if (!response || !response.ok) {
        setNotice((response && response.error) || '无法开始下载任务。');
      }
    } catch (error) {
      setNotice('无法开始下载任务：' + errorText(error));
    }
    await refreshStatus();
  }

  async function handleStop() {
    if (els.stopButton.disabled) {
      return;
    }
    els.stopButton.disabled = true;
    els.stopButton.textContent = '正在停止…';
    try {
      const response = await sendToPage({ type: 'PD_STOP' });
      if (!response || !response.ok) {
        setNotice((response && response.error) || '无法停止任务。');
      }
    } catch (error) {
      setNotice('无法停止任务：' + errorText(error));
    }
    await refreshStatus();
  }

  async function handleClearHistory() {
    if (!clearArmed) {
      clearArmed = true;
      els.clearHistory.textContent = '再点一次确认清空';
      els.clearHistory.title = '再次点击将清空全部下载记录';
      clearTimeout(clearTimer);
      clearTimer = setTimeout(resetClearButton, 3500);
      return;
    }
    resetClearButton();
    try {
      await chrome.storage.local.set({ [HISTORY_KEY]: {} });
      history = {};
      historySignature = '{}';
      renderHistory();
    } catch (error) {
      setNotice('清空下载记录失败：' + errorText(error));
      renderStatus();
    }
  }

  function bindEvents() {
    els.startButton.addEventListener('click', handleStart);
    els.stopButton.addEventListener('click', handleStop);
    els.openCnki.addEventListener('click', () => {
      chrome.tabs.create({ url: 'https://www.cnki.net/' }).catch((error) => {
        setNotice('无法打开中国知网：' + errorText(error));
      });
    });
    els.openFolder.addEventListener('click', () => {
      try {
        chrome.downloads.showDefaultFolder();
      } catch (error) {
        setNotice('无法打开下载文件夹：' + errorText(error));
      }
    });
    els.clearHistory.addEventListener('click', handleClearHistory);
    els.openSettings.addEventListener('click', async () => {
      try {
        // Open our tab explicitly: it works from the action popup and from the
        // popup page when it is opened in a normal tab for testing.
        await chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html') });
      } catch (error) {
        setNotice('无法打开设置页：' + errorText(error));
      }
    });

    document.querySelectorAll('input[name="format"]').forEach((radio) => {
      radio.addEventListener('change', () => {
        updateFormatHint();
        saveSettingsNow(false);
      });
    });
    for (const input of [els.concurrency, els.downloadInterval]) {
      input.addEventListener('input', () => {
        updateConcurrencyHint();
        updateIntervalHint();
        scheduleSettingsSave();
      });
      input.addEventListener('blur', () => commitSettings(false));
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          input.blur();
        }
      });
    }
    els.skipCompleted.addEventListener('change', () => saveSettingsNow(false));
    els.folder.addEventListener('input', scheduleSettingsSave);
    els.folder.addEventListener('change', () => commitSettings(true));
    els.folder.addEventListener('blur', () => commitSettings(true));
    els.folder.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        els.folder.blur();
      }
    });
  }

  async function boot() {
    bindEvents();
    await loadSettings();
    await refreshStatus();
    pollTimer = setInterval(() => {
      refreshStatus().catch(() => {});
    }, POLL_MS);
    window.addEventListener('pagehide', () => {
      clearInterval(pollTimer);
      clearTimeout(saveTimer);
      clearTimeout(saveStateTimer);
      clearTimeout(clearTimer);
    });
  }

  boot().catch((error) => {
    setNotice('初始化失败：' + errorText(error));
  });
})();
