/* global PDShared, chrome */
(function initOptions() {
  'use strict';

  const PD = PDShared;
  const SETTINGS_KEY = 'pdSettings';
  const SAVE_DEBOUNCE_MS = 500;
  const RESET_ARM_MS = 4000;
  const DEFAULT_SETTINGS = PD.normalizedSettings(null);
  const LIMITS = {
    waitSeconds: { min: 10, max: 300 },
    downloadTimeoutSeconds: { min: 30, max: 900 },
    concurrency: PD.CONCURRENCY_LIMITS,
    downloadIntervalSeconds: PD.DOWNLOAD_INTERVAL_LIMITS
  };

  const els = {};
  const ids = [
    'close-options', 'save-state', 'settings-fieldset', 'format-hint', 'concurrency-hint', 'download-interval-hint',
    'concurrency', 'concurrency-wrap', 'concurrency-error', 'download-interval', 'download-interval-wrap',
    'download-interval-error', 'folder', 'skip-completed', 'wait-seconds', 'download-timeout-seconds', 'wait-wrap',
    'download-timeout-wrap', 'wait-error', 'download-timeout-error', 'summary-concurrency',
    'summary-interval', 'summary-format', 'summary-folder', 'summary-skip', 'summary-timeouts', 'reset-settings'
  ];
  for (const id of ids) {
    els[id.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase())] = document.getElementById(id);
  }

  let settings = PD.normalizedSettings(null);
  let saveTimer = null;
  let saveStateTimer = null;
  let resetTimer = null;
  let resetArmed = false;
  let saveQueue = Promise.resolve();

  function errorText(error) {
    return String(error && error.message ? error.message : (error || '操作失败')).trim() || '操作失败';
  }

  function setSaveState(text, tone) {
    els.saveState.textContent = text;
    els.saveState.classList.toggle('is-saved', tone === 'saved');
    els.saveState.classList.toggle('is-error', tone === 'error');
  }

  function announceSaved(text) {
    clearTimeout(saveStateTimer);
    setSaveState(text || '已保存', 'saved');
    saveStateTimer = setTimeout(() => setSaveState('自动保存', ''), 2200);
  }

  function setSaveError(text) {
    clearTimeout(saveStateTimer);
    setSaveState(text || '保存失败', 'error');
  }

  function selectedFormat() {
    const checked = document.querySelector('input[name="format"]:checked');
    return checked && PD.FORMATS.includes(checked.value) ? checked.value : DEFAULT_SETTINGS.format;
  }

  function readBoundedInteger(input, wrap, errorElement, limits) {
    const raw = String(input.value == null ? '' : input.value).trim();
    const value = Number(raw);
    const valid = raw !== '' && Number.isInteger(value) && value >= limits.min && value <= limits.max;
    wrap.classList.toggle('is-invalid', !valid);
    input.setAttribute('aria-invalid', valid ? 'false' : 'true');
    errorElement.hidden = valid;
    return valid ? value : null;
  }

  function readConcurrency() {
    return readBoundedInteger(els.concurrency, els.concurrencyWrap, els.concurrencyError, LIMITS.concurrency);
  }

  function readInterval() {
    return readBoundedInteger(
      els.downloadInterval, els.downloadIntervalWrap, els.downloadIntervalError,
      LIMITS.downloadIntervalSeconds
    );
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

  function concurrencyHint(concurrency) {
    if (concurrency > 1) {
      return `每轮最多 ${concurrency} 篇并行；本轮全部处理完后，按“每轮下载间隔”进入下一轮。遇到登录或安全验证会暂停并降为单篇。`;
    }
    return '每轮处理 1 篇，最稳妥；把“同时处理”调到 2–8 路可提高单轮并行度。';
  }

  function intervalHint(seconds) {
    return seconds === 0
      ? '0 秒表示一轮全部处理完后立即开始下一轮。'
      : `一轮中的文献全部处理完后，等待 ${seconds} 秒再开始下一轮。`;
  }

  function updateHints() {
    els.formatHint.textContent = formatHint(selectedFormat());
    const concurrency = readConcurrency();
    const interval = readInterval();
    els.concurrencyHint.textContent = concurrencyHint(concurrency == null ? settings.concurrency : concurrency);
    els.downloadIntervalHint.textContent = intervalHint(interval == null ? settings.downloadIntervalSeconds : interval);
  }

  function formatSummary(snapshot) {
    const formatLabel = snapshot.format === 'pdf' ? '仅 PDF' : (snapshot.format === 'caj' ? '仅 CAJ' : 'PDF 优先');
    els.summaryConcurrency.textContent = snapshot.concurrency > 1
      ? `${snapshot.concurrency} 路并行`
      : '单篇（最稳妥）';
    els.summaryInterval.textContent = `${snapshot.downloadIntervalSeconds} 秒`;
    els.summaryFormat.textContent = formatLabel;
    els.summaryFolder.textContent = snapshot.folder || '浏览器默认下载目录';
    els.summarySkip.textContent = snapshot.skipCompleted ? '自动跳过' : '不跳过';
    els.summaryTimeouts.textContent = `页面 ${snapshot.waitSeconds} 秒 · 下载 ${snapshot.downloadTimeoutSeconds} 秒`;
  }

  function validateSeconds(input, wrap, errorElement, limits) {
    const raw = String(input.value == null ? '' : input.value).trim();
    const value = Number(raw);
    const valid = raw !== '' && Number.isFinite(value) && value >= limits.min && value <= limits.max;
    wrap.classList.toggle('is-invalid', !valid);
    input.setAttribute('aria-invalid', valid ? 'false' : 'true');
    errorElement.hidden = valid;
    return valid ? Math.round(value) : null;
  }

  function readTimeouts() {
    const waitSeconds = validateSeconds(
      els.waitSeconds, els.waitWrap, els.waitError, LIMITS.waitSeconds
    );
    const downloadTimeoutSeconds = validateSeconds(
      els.downloadTimeoutSeconds, els.downloadTimeoutWrap, els.downloadTimeoutError,
      LIMITS.downloadTimeoutSeconds
    );
    return waitSeconds == null || downloadTimeoutSeconds == null
      ? null
      : { waitSeconds, downloadTimeoutSeconds };
  }

  function candidateSettings(normalizeFolder) {
    if (normalizeFolder) {
      els.folder.value = PD.sanitizeFolder(els.folder.value);
    }
    const timeouts = readTimeouts();
    const concurrency = readConcurrency();
    const downloadIntervalSeconds = readInterval();
    if (!timeouts || concurrency == null || downloadIntervalSeconds == null) {
      return null;
    }
    return PD.normalizedSettings({
      folder: els.folder.value,
      format: selectedFormat(),
      skipCompleted: els.skipCompleted.checked,
      concurrency,
      downloadIntervalSeconds,
      waitSeconds: timeouts.waitSeconds,
      downloadTimeoutSeconds: timeouts.downloadTimeoutSeconds
    });
  }

  function applySettingsToForm(next) {
    const formatRadio = document.querySelector(`input[name="format"][value="${next.format}"]`);
    if (formatRadio) {
      formatRadio.checked = true;
    }
    els.concurrency.value = String(next.concurrency);
    els.downloadInterval.value = String(next.downloadIntervalSeconds);
    els.folder.value = next.folder;
    els.skipCompleted.checked = next.skipCompleted;
    els.waitSeconds.value = String(next.waitSeconds);
    els.downloadTimeoutSeconds.value = String(next.downloadTimeoutSeconds);
    updateHints();
    // Clearing the validation message also resets its visual state.
    validateSeconds(els.waitSeconds, els.waitWrap, els.waitError, LIMITS.waitSeconds);
    validateSeconds(
      els.downloadTimeoutSeconds, els.downloadTimeoutWrap, els.downloadTimeoutError,
      LIMITS.downloadTimeoutSeconds
    );
    readConcurrency();
    readInterval();
    formatSummary(next);
  }

  function persist(next, successText) {
    saveQueue = saveQueue.then(async () => {
      try {
        await chrome.storage.local.set({ [SETTINGS_KEY]: next });
        settings = next;
        announceSaved(successText);
        return true;
      } catch (error) {
        setSaveError('保存失败：' + errorText(error));
        return false;
      }
    });
    return saveQueue;
  }

  function saveSettingsNow(normalizeFolder) {
    clearTimeout(saveTimer);
    saveTimer = null;
    const next = candidateSettings(Boolean(normalizeFolder));
    if (!next) {
      setSaveError('请检查标红的设置');
      return Promise.resolve(false);
    }
    if (normalizeFolder) {
      applySettingsToForm(next);
    } else {
      updateHints();
      formatSummary(next);
    }
    return persist(next);
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = null;
    const preview = candidateSettings(false);
    if (!preview) {
      setSaveError('请检查标红的设置');
      return;
    }
    updateHints();
    formatSummary(preview);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveSettingsNow(false);
    }, SAVE_DEBOUNCE_MS);
  }

  function revertInvalidFields() {
    const waitRaw = String(els.waitSeconds.value || '').trim();
    const waitValue = Number(waitRaw);
    if (waitRaw === '' || !Number.isFinite(waitValue)
      || waitValue < LIMITS.waitSeconds.min || waitValue > LIMITS.waitSeconds.max) {
      els.waitSeconds.value = String(settings.waitSeconds);
    }
    const downloadRaw = String(els.downloadTimeoutSeconds.value || '').trim();
    const downloadValue = Number(downloadRaw);
    if (downloadRaw === '' || !Number.isFinite(downloadValue)
      || downloadValue < LIMITS.downloadTimeoutSeconds.min
      || downloadValue > LIMITS.downloadTimeoutSeconds.max) {
      els.downloadTimeoutSeconds.value = String(settings.downloadTimeoutSeconds);
    }
    if (readConcurrency() == null) {
      els.concurrency.value = String(settings.concurrency);
    }
    if (readInterval() == null) {
      els.downloadInterval.value = String(settings.downloadIntervalSeconds);
    }
  }

  function commitEntry() {
    clearTimeout(saveTimer);
    saveTimer = null;
    revertInvalidFields();
    return saveSettingsNow(true);
  }

  function resetResetButton() {
    resetArmed = false;
    clearTimeout(resetTimer);
    resetTimer = null;
    els.resetSettings.textContent = '恢复默认设置';
    els.resetSettings.classList.remove('is-armed');
    els.resetSettings.title = '只重置下载设置，不清空历史记录或文件';
  }

  async function handleReset() {
    if (!resetArmed) {
      resetArmed = true;
      els.resetSettings.textContent = '再点一次确认恢复默认';
      els.resetSettings.classList.add('is-armed');
      els.resetSettings.title = '再次点击会把下载设置恢复为默认值';
      clearTimeout(resetTimer);
      resetTimer = setTimeout(resetResetButton, RESET_ARM_MS);
      return;
    }
    clearTimeout(saveTimer);
    saveTimer = null;
    resetResetButton();
    const defaults = PD.normalizedSettings(null);
    const saved = await persist(defaults, '已恢复默认设置');
    if (saved) {
      applySettingsToForm(defaults);
    }
  }

  async function handleClose() {
    await commitEntry();
    try {
      const tab = await chrome.tabs.getCurrent();
      if (tab && tab.id != null) {
        await chrome.tabs.remove(tab.id);
        return;
      }
    } catch (error) {
      // Fall through to window.close() when the tab API is unavailable.
    }
    window.close();
  }

  function bindEvents() {
    els.closeOptions.addEventListener('click', handleClose);
    els.resetSettings.addEventListener('click', handleReset);

    document.querySelectorAll('input[name="format"]').forEach((radio) => {
      radio.addEventListener('change', () => {
        updateHints();
        saveSettingsNow(false);
      });
    });
    els.skipCompleted.addEventListener('change', () => saveSettingsNow(false));

    els.folder.addEventListener('input', scheduleSave);
    els.folder.addEventListener('change', commitEntry);
    els.folder.addEventListener('blur', commitEntry);
    els.folder.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        els.folder.blur();
      }
    });

    for (const input of [els.waitSeconds, els.downloadTimeoutSeconds, els.concurrency, els.downloadInterval]) {
      input.addEventListener('input', scheduleSave);
      input.addEventListener('blur', commitEntry);
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          input.blur();
        }
      });
    }
  }

  async function loadSettings() {
    try {
      const saved = await chrome.storage.local.get(SETTINGS_KEY);
      settings = PD.normalizedSettings(saved[SETTINGS_KEY]);
    } catch (error) {
      settings = PD.normalizedSettings(null);
      setSaveError('读取设置失败');
    }
    applySettingsToForm(settings);
  }

  async function boot() {
    resetResetButton();
    bindEvents();
    await loadSettings();
    window.addEventListener('pagehide', () => {
      clearTimeout(saveTimer);
      clearTimeout(saveStateTimer);
      clearTimeout(resetTimer);
    });
  }

  boot().catch((error) => {
    setSaveError('初始化失败：' + errorText(error));
  });
})();
