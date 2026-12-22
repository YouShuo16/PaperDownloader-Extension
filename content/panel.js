/* global PDShared, chrome */
(function initResultsPanel() {
  'use strict';

  if (window.top !== window) {
    return;
  }
  if (globalThis.__pdPanelHelperLoaded) {
    return;
  }
  globalThis.__pdPanelHelperLoaded = true;

  const PD = PDShared;
  const SETTINGS_KEY = 'pdSettings';
  const HISTORY_KEY = 'pdHistory';
  // Page mutations and browser download events wake workers immediately. This
  // interval is only a fallback for missed events and byte-progress refreshes.
  const PROGRESS_POLL_MS = 1500;
  const HISTORY_LIMIT = 1000;
  const TITLE_SELECTORS = [
    'td.name a.fz14',
    'a.fz14',
    '.fz14',
    'td.name a[href*="article/abstract"]',
    'td.name a[href*="/kcms/detail"]',
    'td.name a',
    'a[href*="article/abstract"]',
    'a[href*="/kcms/detail"]',
    'a[href*="detail"]'
  ];

  let mounted = false;
  let host = null;
  let shadow = null;
  let els = {};
  let collapsed = false;
  let selectedDocs = [];
  let invalidSelected = 0;
  let selectionSignature = '';
  let job = null;
  let notice = '';
  let scanTimer = null;
  let lastBadgeKey = '';
  let wakeResolvers = new Set();
  let roundDelayCancel = null;

  function uid() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return 'pd-' + Date.now() + '-' + Math.random().toString(36).slice(2);
  }

  function shortHash(text) {
    let hash = 2166136261;
    const value = String(text);
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
  }

  function cleanError(error) {
    let message = String(error && error.message ? error.message : (error || '未知错误')).trim();
    message = message.replace(/^Error:\s*/i, '');
    if (/Could not establish connection|Receiving end does not exist/i.test(message)) {
      return '无法连接扩展后台，请刷新知网页面或重新加载扩展。';
    }
    if (
      /Extension context invalidated/i.test(message)
      || /chrome\.storage/i.test(message) && /undefined|reading ['"]local['"]/i.test(message)
      || /reading ['"]local['"]/i.test(message)
    ) {
      return '扩展已重新加载或更新，请刷新这个知网页面（按 F5）后重试。';
    }
    return message || '未知错误';
  }

  function hasExtensionContext() {
    try {
      return Boolean(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
    } catch (error) {
      return false;
    }
  }

  async function bgSend(type, payload) {
    if (!hasExtensionContext()) {
      throw new Error('扩展已重新加载或更新，请刷新这个知网页面（按 F5）后重试。');
    }
    let response;
    try {
      response = await chrome.runtime.sendMessage(Object.assign({ type }, payload || {}));
    } catch (error) {
      throw new Error(cleanError(error));
    }
    if (!response || typeof response !== 'object') {
      throw new Error('扩展后台没有返回结果，请刷新页面或重新加载扩展后重试。');
    }
    if (!response.ok) {
      const error = new Error(response.error || '扩展后台操作失败。');
      if (response.fatal) {
        error.fatal = true;
      }
      throw error;
    }
    return response;
  }

  function waitForWake(milliseconds) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        wakeResolvers.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, milliseconds);
      wakeResolvers.add(finish);
    });
  }

  function wakeWaiters() {
    for (const resolve of Array.from(wakeResolvers)) {
      resolve();
    }
  }

  async function storageGet(keys) {
    const response = await bgSend('pd/storage-get', { keys });
    return response.data || {};
  }

  async function storageSet(items) {
    await bgSend('pd/storage-set', { items });
  }

  async function loadSettings() {
    const saved = await storageGet(SETTINGS_KEY);
    return PD.normalizedSettings(saved[SETTINGS_KEY]);
  }

  async function loadHistory() {
    const saved = await storageGet(HISTORY_KEY);
    const history = saved[HISTORY_KEY];
    if (!history || typeof history !== 'object' || Array.isArray(history)) {
      return {};
    }
    return history;
  }

  function pruneHistory(history) {
    const entries = Object.entries(history);
    if (entries.length <= HISTORY_LIMIT) {
      return;
    }
    entries.sort((left, right) => {
      return Number(right[1] && right[1].completedAt || 0) - Number(left[1] && left[1].completedAt || 0);
    });
    for (const [key] of entries.slice(HISTORY_LIMIT)) {
      delete history[key];
    }
  }

  function titleFromRow(row) {
    for (const selector of TITLE_SELECTORS) {
      for (const element of row.querySelectorAll(selector)) {
        const title = PD.normalizeTitle(element.textContent);
        if (title) {
          return title;
        }
      }
    }
    return '';
  }

  function detailUrlFromRow(row) {
    const candidates = [];
    for (const selector of TITLE_SELECTORS) {
      candidates.push(...row.querySelectorAll(selector + '[href]'));
    }
    candidates.push(...row.querySelectorAll('a[href]'));
    let fallback = '';
    for (const anchor of candidates) {
      const raw = anchor.getAttribute('href');
      if (!raw || /^(javascript:|#)/i.test(raw.trim())) {
        continue;
      }
      let url;
      try {
        url = new URL(anchor.href || raw, location.href);
      } catch (error) {
        continue;
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        continue;
      }
      if (/\.(pdf|caj)(\?|#|$)/i.test(url.pathname)) {
        continue;
      }
      if (/(article\/abstract|\/kcms\/detail|detail)/i.test(url.pathname + url.search)) {
        return url.href;
      }
      if (!fallback) {
        fallback = url.href;
      }
    }
    return fallback;
  }

  function scanSelectedDocs() {
    const rows = Array.from(document.querySelectorAll('.result-table-list tbody tr'));
    const docs = [];
    let invalid = 0;
    rows.forEach((row, rowIndex) => {
      const checkbox = row.querySelector(
        "input.cbItem[type='checkbox'], input.cbItem"
      ) || row.querySelector("input[type='checkbox']");
      if (!checkbox || !checkbox.checked) {
        return;
      }
      const title = titleFromRow(row);
      const url = detailUrlFromRow(row);
      if (!title || !url) {
        invalid += 1;
        return;
      }
      docs.push({
        id: 'doc-' + rowIndex + '-' + shortHash(title + '|' + url),
        rowIndex,
        title,
        url,
        key: PD.recordKey(title)
      });
    });
    selectedDocs = docs;
    invalidSelected = invalid;
    return docs;
  }

  function refreshSelection() {
    scanSelectedDocs();
    const signature = selectedDocs
      .map((doc) => doc.key + '|' + doc.url)
      .join('\n') + '#' + invalidSelected;
    if (signature !== selectionSignature) {
      selectionSignature = signature;
      render();
      updateBadge();
    }
  }

  function scheduleScan() {
    if (scanTimer) {
      clearTimeout(scanTimer);
    }
    scanTimer = setTimeout(() => {
      scanTimer = null;
      refreshSelection();
    }, 130);
  }

  function processedOf(currentJob) {
    return (currentJob.completed || 0) + (currentJob.skipped || 0) + (currentJob.failed || 0);
  }

  function serializedJob() {
    if (!job) {
      return null;
    }
    return {
      id: job.id,
      active: Boolean(job.active),
      phase: job.phase,
      total: job.total,
      index: job.index,
      processed: processedOf(job),
      completed: job.completed,
      skipped: job.skipped,
      failed: job.failed,
      currentTitle: job.current && job.current.title ? job.current.title : '',
      currentStage: job.current && job.current.stage ? job.current.stage : '',
      progress: job.current && Number.isFinite(job.current.progress) ? job.current.progress : null,
      activeCount: job.activeCount || 0,
      concurrency: job.concurrency || 1,
      effectiveConcurrency: job.effectiveConcurrency || job.concurrency || 1,
      downloadIntervalSeconds: Number(job.downloadIntervalSeconds) || 0,
      downgraded: Boolean(job.downgraded),
      message: job.message || '',
      cancelRequested: Boolean(job.cancelRequested),
      failures: (job.failures || []).slice(-8),
      startedAt: job.startedAt || null,
      finishedAt: job.finishedAt || null
    };
  }

  function badgeState() {
    if (job && job.active) {
      if (job.cancelRequested) {
        return { text: '…', color: '#64748b' };
      }
      if (job.phase === 'manual') {
        return { text: '!', color: '#d97706' };
      }
      return { text: '↓', color: '#2563eb' };
    }
    const count = selectedDocs.length;
    if (count > 0) {
      return { text: count > 999 ? '999+' : String(count), color: '#2563eb' };
    }
    return { text: '', color: '#2563eb' };
  }

  function updateBadge() {
    const badge = badgeState();
    const key = badge.text + '|' + badge.color;
    if (key === lastBadgeKey) {
      return;
    }
    lastBadgeKey = key;
    chrome.runtime.sendMessage({
      type: 'pd/update-badge',
      text: badge.text,
      color: badge.color
    }).catch(() => {});
  }

  function createFailureRow(failure) {
    const row = document.createElement('div');
    row.className = 'pd-failure';
    const title = document.createElement('div');
    title.className = 'pd-failure-title';
    title.textContent = failure && failure.title ? failure.title : '未命名文献';
    title.title = title.textContent;
    const reason = document.createElement('div');
    reason.className = 'pd-failure-reason';
    reason.textContent = failure && failure.reason ? failure.reason : '下载失败';
    row.append(title, reason);
    return row;
  }

  function renderFailureList(container, failures) {
    container.replaceChildren();
    const list = failures || [];
    container.hidden = list.length === 0;
    for (const failure of list) {
      container.appendChild(createFailureRow(failure));
    }
  }

  function render() {
    if (!mounted || !els.panel) {
      return;
    }
    const active = Boolean(job && job.active);
    const hasJob = Boolean(job);
    const count = selectedDocs.length;
    const processed = hasJob ? processedOf(job) : 0;

    els.selected.textContent = count > 0 ? `已勾选 ${count} 篇` : '还没有勾选文献';
    els.selected.classList.toggle('pd-muted', count === 0);

    let meta = `${count} 篇`;
    if (active) {
      if (job.cancelRequested) {
        meta = '停止中';
      } else if (job.phase === 'manual') {
        meta = '待验证';
      } else {
        meta = `${processed}/${job.total}`;
      }
    } else if (hasJob) {
      if (job.phase === 'cancelled') {
        meta = '已停止';
      } else if (job.phase === 'aborted') {
        meta = '已中止';
      } else {
        meta = job.failed > 0 ? '有失败' : '已完成';
      }
    }
    els.headMeta.textContent = meta;

    els.start.disabled = active || count === 0;
    if (active) {
      els.startLabel.textContent = job.cancelRequested
        ? '正在停止…'
        : (job.phase === 'manual' ? '等待手动完成…' : '任务进行中…');
    } else {
      els.startLabel.textContent = count > 0 ? `下载已勾选（${count}）` : '下载已勾选';
    }

    els.progress.hidden = !active;
    if (active) {
      if ((job.concurrency || 1) > 1) {
        els.step.textContent = `已处理 ${processed} / ${job.total} 篇 · ${job.activeCount || 0} 篇进行中`;
      } else {
        els.step.textContent = `第 ${Math.max(1, Math.min(job.index || 1, job.total))} / ${job.total} 篇`;
      }
      els.stats.textContent = `成功 ${job.completed} · 跳过 ${job.skipped} · 失败 ${job.failed}`;
      const percent = job.total ? Math.round(processed / job.total * 100) : 0;
      els.barFill.style.width = percent + '%';
      els.bar.setAttribute('aria-valuenow', String(percent));
      const currentTitle = job.current && job.current.title ? job.current.title : '';
      els.current.textContent = currentTitle;
      els.current.title = currentTitle;
      els.current.hidden = !currentTitle;
      els.message.textContent = job.message || '';
      els.stop.disabled = Boolean(job.cancelRequested);
      els.stop.textContent = job.cancelRequested ? '正在停止…' : '停止任务';
    }

    els.summary.hidden = !(hasJob && !active);
    if (hasJob && !active) {
      let summaryTitle = '任务完成';
      if (job.phase === 'cancelled') {
        summaryTitle = '任务已停止';
      } else if (job.phase === 'aborted') {
        summaryTitle = '任务意外中止';
      }
      els.summaryTitle.textContent = summaryTitle;
      const unprocessed = Math.max(0, job.total - processed);
      let line = `成功 ${job.completed} · 跳过 ${job.skipped} · 失败 ${job.failed}`;
      if (unprocessed > 0) {
        line += ` · 未处理 ${unprocessed}`;
      }
      els.summaryLine.textContent = line;
      renderFailureList(els.failures, job.failures);
      els.openFolder.hidden = !(job.completed > 0);
    }

    els.notice.hidden = !notice;
    els.notice.textContent = notice;
    if (active && job.concurrency > 1 && job.downgraded) {
      els.hint.textContent = '检测到登录或安全验证：本次任务已暂停派发新文献，并自动降为单篇继续。';
    } else if (active && job.concurrency > 1) {
      const interval = Number(job.downloadIntervalSeconds) || 0;
      els.hint.textContent = `每轮最多 ${job.concurrency} 篇并行${interval > 0 ? `，本轮全部结束后等待 ${interval} 秒再开始下一轮` : '，本轮全部结束后立即开始下一轮'}；遇到登录或安全验证会暂停派发并自动降为单篇。`;
    } else if (active && (Number(job.downloadIntervalSeconds) || 0) > 0) {
      els.hint.textContent = `每轮处理 1 篇，完成后等待 ${Number(job.downloadIntervalSeconds)} 秒再开始下一篇；遇到登录或安全验证会暂停派发。`;
    } else if (invalidSelected > 0) {
      els.hint.textContent = `有 ${invalidSelected} 行虽然已勾选，但没有识别到标题或详情链接，已忽略。`;
    } else {
      els.hint.textContent = '只处理当前页已勾选的文献；不绕过登录、验证码或付费。';
    }
  }

  function finishJob(currentJob) {
    currentJob.active = false;
    currentJob.current = null;
    currentJob.finishedAt = Date.now();
    const processed = processedOf(currentJob);
    if (currentJob.aborted) {
      currentJob.phase = 'aborted';
    } else if (currentJob.cancelRequested && processed < currentJob.total) {
      currentJob.phase = 'cancelled';
    } else {
      currentJob.phase = 'done';
    }
  }

  async function startJob() {
    if (job && job.active) {
      return { ok: false, error: '已有下载任务正在进行，请先等待完成或停止任务。' };
    }
    refreshSelection();
    if (selectedDocs.length === 0) {
      notice = invalidSelected > 0
        ? '勾选的行里没有识别到可下载的文献标题或详情链接，请刷新页面后重试。'
        : '请先在知网检索结果页勾选要下载的文献。';
      render();
      return { ok: false, error: notice };
    }
    notice = '';
    const settings = await loadSettings();
    const docs = selectedDocs.map((doc) => Object.assign({}, doc));
    const newJob = {
      id: uid(),
      active: true,
      phase: 'running',
      total: docs.length,
      index: 0,
      activeCount: 0,
      concurrency: settings.concurrency,
      effectiveConcurrency: settings.concurrency,
      downloadIntervalSeconds: settings.downloadIntervalSeconds,
      downgraded: false,
      completed: 0,
      skipped: 0,
      failed: 0,
      current: null,
      message: '正在准备下载任务…',
      cancelRequested: false,
      failures: [],
      startedAt: Date.now(),
      finishedAt: null
    };
    job = newJob;
    render();
    updateBadge();

    runJob(newJob, docs, settings)
      .catch((error) => {
        const reason = cleanError(error);
        newJob.aborted = true;
        newJob.abortReason = reason;
        newJob.failed = Math.min(newJob.total, newJob.failed + 1);
        newJob.failures.push({
          title: newJob.current && newJob.current.title ? newJob.current.title : '下载任务',
          reason
        });
      })
      .finally(async () => {
        finishJob(newJob);
        await bgSend('pd/release-job', { jobId: newJob.id }).catch(() => {});
        if (job === newJob) {
          render();
          updateBadge();
        }
      });
    return { ok: true };
  }

  function requestStop() {
    if (!job || !job.active || job.cancelRequested) {
      return;
    }
    job.cancelRequested = true;
    job.message = '正在停止任务，请稍候…';
    render();
    updateBadge();
    wakeWaiters();
    if (roundDelayCancel) {
      roundDelayCancel();
    }
  }

  async function runJob(currentJob, docs, settings) {
    const history = await loadHistory();
    const historyKeys = new Set(Object.keys(history));
    const scheduledKeys = new Set();
    const active = new Map();
    const manual = new Map();
    let nextIndex = 0;
    let persistQueue = Promise.resolve();
    let ended = false;
    let resolveRun = null;
    const intervalMs = Math.max(0, Number(settings.downloadIntervalSeconds) || 0) * 1000;
    let roundInFlight = false;
    let nextRoundAt = 0;
    let roundWaitPending = false;
    let pendingBatch = null;
    const completion = new Promise((resolve) => { resolveRun = resolve; });

    function syncCurrent() {
      currentJob.activeCount = active.size;
      let latest = null;
      for (const state of active.values()) {
        if (!latest || state.updatedAt >= latest.updatedAt) {
          latest = state;
        }
      }
      currentJob.current = latest;
    }

    function manualMessage() {
      if (manual.size === 0) {
        return '';
      }
      if (manual.size === 1) {
        return manual.values().next().value.detail;
      }
      return `有 ${manual.size} 篇文献需要手动处理，请查看已切换的详情标签页。`;
    }

    const control = {
      setStage(state, stage, message, progress) {
        state.stage = stage;
        state.updatedAt = Date.now();
        if (progress !== undefined) {
          state.progress = progress;
        }
        syncCurrent();
        if (!currentJob.cancelRequested && !currentJob.aborted && manual.size === 0) {
          currentJob.phase = stage === 'downloading' ? 'downloading' : 'running';
          if (message) {
            currentJob.message = message;
          }
        }
        render();
        updateBadge();
      },

      enterManual(state, kind, detail) {
        state.stage = kind;
        state.updatedAt = Date.now();
        manual.set(state.docId, { kind, detail });
        // A verification/login interruption applies to this job only. Keep the
        // user's saved preference, but do not open more pages while one manual
        // step is pending or afterward (one-at-a-time recovery is safer).
        currentJob.effectiveConcurrency = 1;
        if (currentJob.concurrency > 1) {
          currentJob.downgraded = true;
        }
        currentJob.phase = 'manual';
        currentJob.message = detail;
        syncCurrent();
        render();
        updateBadge();
      },

      leaveManual(docId) {
        if (!manual.has(docId)) {
          return;
        }
        manual.delete(docId);
        if (manual.size > 0) {
          currentJob.message = manualMessage();
          syncCurrent();
          render();
          return;
        }
        if (!currentJob.cancelRequested && !currentJob.aborted) {
          const downloading = Array.from(active.values()).some((state) => state.stage === 'downloading');
          currentJob.phase = downloading ? 'downloading' : 'running';
          currentJob.message = currentJob.downgraded
            ? '已完成手动处理，本次任务降为单篇继续。'
            : '已继续处理下载队列…';
          syncCurrent();
          render();
          updateBadge();
        }
        pump();
      }
    };

    function enqueuePersist(doc, record) {
      persistQueue = persistQueue.then(async () => {
        history[doc.key] = {
          title: doc.title,
          filename: record.filename || '',
          fileSize: record.fileSize || 0,
          mime: record.mime || '',
          completedAt: Date.now()
        };
        historyKeys.add(doc.key);
        pruneHistory(history);
        try {
          await storageSet({ [HISTORY_KEY]: history });
        } catch (error) {
          currentJob.storageWarning = '文献已下载，但下载记录保存失败：' + cleanError(error);
        }
      }).catch(() => {});
      return persistQueue;
    }

    function takeNext() {
      while (nextIndex < docs.length) {
        const doc = docs[nextIndex];
        nextIndex += 1;
        currentJob.index = nextIndex;
        if (settings.skipCompleted && (historyKeys.has(doc.key) || scheduledKeys.has(doc.key))) {
          currentJob.skipped += 1;
          continue;
        }
        if (settings.skipCompleted) {
          scheduledKeys.add(doc.key);
        }
        return doc;
      }
      return null;
    }

    function takeRound(limit) {
      const batch = [];
      while (batch.length < limit) {
        const doc = takeNext();
        if (!doc) {
          break;
        }
        batch.push(doc);
      }
      return batch;
    }

    // Unlike waitForWake(), this delay is not shortened by detail/download
    // events from the round that just finished. Only an explicit stop wakes it.
    function waitForRoundDelay(milliseconds) {
      return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          if (roundDelayCancel === finish) {
            roundDelayCancel = null;
          }
          resolve();
        };
        const timer = setTimeout(finish, milliseconds);
        roundDelayCancel = finish;
      });
    }

    async function launch(doc) {
      const state = { docId: doc.id, title: doc.title, stage: 'opening', progress: null, updatedAt: Date.now() };
      active.set(doc.id, state);
      currentJob.activeCount = active.size;
      syncCurrent();
      currentJob.phase = 'running';
      currentJob.message = '正在打开详情页…';
      render();
      updateBadge();
      let tabId = null;
      try {
        if (currentJob.cancelRequested) {
          return;
        }
        const created = await bgSend('pd/create-detail-tab', {
          url: doc.url,
          jobId: currentJob.id,
          docId: doc.id
        });
        tabId = created.tabId;
        if (currentJob.cancelRequested) {
          return;
        }
        const result = await downloadOne(currentJob, doc, tabId, settings, state, control);
        if (result.status === 'success') {
          currentJob.completed += 1;
          await enqueuePersist(doc, result.record || {});
        } else if (result.status === 'failed') {
          currentJob.failed += 1;
          currentJob.failures.push({ title: doc.title, reason: result.reason || '下载失败' });
        }
      } catch (error) {
        if (!currentJob.cancelRequested && !currentJob.aborted) {
          const reason = cleanError(error);
          if (error && error.fatal) {
            currentJob.aborted = true;
            currentJob.abortReason = reason;
            currentJob.cancelRequested = true;
            currentJob.message = '任务已中止：' + reason;
            wakeWaiters();
          }
          currentJob.failed += 1;
          currentJob.failures.push({ title: doc.title, reason });
        }
      } finally {
        manual.delete(doc.id);
        active.delete(doc.id);
        syncCurrent();
        if (tabId != null) {
          await bgSend('pd/close-detail-tab', { tabId }).catch(() => {});
        }
        render();
        updateBadge();
        pump();
      }
    }

    function pump() {
      if (ended) {
        return;
      }
      const limit = Math.max(1, Math.min(settings.concurrency, currentJob.effectiveConcurrency || 1));
      if (!currentJob.cancelRequested && !currentJob.aborted && manual.size === 0 && active.size === 0) {
        let batch = pendingBatch;
        pendingBatch = null;
        if (roundInFlight) {
          // The whole round has settled. The configured delay starts now,
          // never between items belonging to the same round.
          roundInFlight = false;
          nextRoundAt = Date.now() + intervalMs;
          batch = takeRound(limit);
        } else if (batch === null) {
          // The first round has no preceding wait.
          batch = takeRound(limit);
        }
        if (batch.length > 0) {
          const waitMs = nextRoundAt - Date.now();
          if (waitMs > 0) {
            pendingBatch = batch;
            if (!roundWaitPending) {
              roundWaitPending = true;
              currentJob.message = `本轮已完成，等待 ${Math.ceil(waitMs / 1000)} 秒后开始下一轮…`;
              waitForRoundDelay(waitMs).then(() => {
                roundWaitPending = false;
                pump();
              });
            }
          } else {
            // launch() registers each worker in `active` synchronously before
            // its first await, so a full batch starts without intra-round delay.
            roundInFlight = true;
            nextRoundAt = 0;
            for (const doc of batch) {
              launch(doc);
            }
          }
        }
      }
      syncCurrent();
      render();
      if (active.size === 0 && (
        currentJob.cancelRequested
        || currentJob.aborted
        || manual.size > 0
        || (!(pendingBatch && pendingBatch.length))
        && nextIndex >= docs.length
      )) {
        if (manual.size > 0) {
          return;
        }
        ended = true;
        resolveRun();
      }
    }

    pump();
    await completion;
    await persistQueue;
  }

  function failResult(reason) {
    return { status: 'failed', reason };
  }

  async function downloadOne(currentJob, doc, tabId, settings, state, control) {
    const baseWait = settings.waitSeconds * 1000;
    const downloadWait = settings.downloadTimeoutSeconds * 1000;
    let deadline = Date.now() + baseWait;
    let manualShown = null;
    let manualDetail = '';
    let readyResponse = null;

    function setStage(stage, message, progress) {
      control.setStage(state, stage, message, progress);
    }

    function releaseManual() {
      if (manualShown) {
        manualShown = null;
        manualDetail = '';
        control.leaveManual(doc.id);
      }
    }

    try {
      while (true) {
        if (currentJob.cancelRequested) {
          return { status: 'cancelled' };
        }
        const response = await bgSend('pd/get-detail-state', { tabId });
        if (currentJob.cancelRequested) {
          return { status: 'cancelled' };
        }
        const detailState = response.state || { state: 'loading' };

        if (detailState.state === 'permission') {
          return failResult(detailState.detail || '当前账号没有这篇文献的下载权限。');
        }

        if (detailState.state === 'verification' || detailState.state === 'login') {
          let detail = detailState.detail || (detailState.state === 'login'
            ? '需要登录知网，请在已切换到的详情标签页中手动登录。'
            : '需要完成安全验证，请在已切换到的详情标签页中手动完成。');
          if (manualShown !== detailState.state) {
            const activated = await bgSend('pd/activate-tab', { tabId })
              .catch((error) => ({ ok: false, error: cleanError(error) }));
            manualShown = detailState.state;
            manualDetail = detail;
            if (activated && activated.ok === false) {
              manualDetail += ' 浏览器未能自动切换标签页，请手动打开后台的详情标签页。';
            }
          }
          control.enterManual(state, detailState.state, manualDetail);
          deadline = Date.now() + baseWait;
          await waitForWake(PROGRESS_POLL_MS);
          continue;
        }
        releaseManual();

        if (detailState.state === 'ready') {
          readyResponse = response;
          break;
        }
        if (detailState.state === 'closed') {
          return failResult('详情标签页被关闭，未能下载这篇文献。');
        }
        if (detailState.state === 'loading' || detailState.state === 'no-download') {
          if (Date.now() >= deadline) {
            return failResult(detailState.state === 'no-download'
              ? (detailState.detail || '详情页中没有找到可用的 PDF 或 CAJ 下载按钮。')
              : `等待详情页加载超时（${settings.waitSeconds} 秒）。`);
          }
          setStage('checking', '正在读取详情页，查找可用下载按钮…');
          await waitForWake(PROGRESS_POLL_MS);
          continue;
        }

        if (Date.now() >= deadline) {
          return failResult(detailState.detail || '未能识别详情页状态。');
        }
        await waitForWake(PROGRESS_POLL_MS);
      }

      const available = Array.isArray(readyResponse.state.available)
        ? readyResponse.state.available
        : [];
      let extension = '';
      if (settings.format === 'pdf') {
        if (!available.includes('pdf')) {
          return failResult('这篇文献没有可用的 PDF 下载按钮，可能只提供 CAJ。可在扩展中选择“PDF 优先”。');
        }
        extension = 'pdf';
      } else if (settings.format === 'caj') {
        if (!available.includes('caj')) {
          return failResult('这篇文献没有可用的 CAJ 下载按钮，请切换为“PDF 优先”或“仅 PDF”。');
        }
        extension = 'caj';
      } else if (available.includes('pdf')) {
        extension = 'pdf';
      } else if (available.includes('caj')) {
        extension = 'caj';
      } else {
        return failResult('详情页没有找到可用的 PDF 或 CAJ 下载按钮。');
      }

      if (currentJob.cancelRequested) {
        return { status: 'cancelled' };
      }
      setStage('clicking', '正在点击下载按钮…', null);
      let clicked;
      try {
        clicked = await bgSend('pd/click-download', {
          tabId,
          jobId: currentJob.id,
          docId: doc.id,
          folder: settings.folder,
          title: doc.title,
          extension,
          preference: settings.format
        });
      } catch (error) {
        if (currentJob.cancelRequested) {
          return { status: 'cancelled' };
        }
        return failResult(cleanError(error));
      }
      if (currentJob.cancelRequested) {
        return { status: 'cancelled' };
      }
      if (!clicked.clicked) {
        return failResult(clicked.reason || '详情页没有可点击的下载按钮。');
      }
      if (!clicked.binding || !Number.isInteger(clicked.binding.downloadId)) {
        return failResult('未能确认浏览器下载与这篇文献的对应关系，为避免命名错误已停止这一篇。如果浏览器仍在下载，请在下载列表中核对。');
      }

      const downloadId = clicked.binding.downloadId;
      let finishDeadline = Date.now() + downloadWait;
      let lastBytes = -1;
      manualShown = null;
      manualDetail = '';

      async function cancelBoundDownload() {
        await bgSend('pd/cancel-download', {
          id: downloadId,
          jobId: currentJob.id,
          docId: doc.id
        }).catch(() => {});
      }

      while (true) {
        if (currentJob.cancelRequested) {
          await cancelBoundDownload();
          return { status: 'cancelled' };
        }
        if (Date.now() > finishDeadline) {
          await cancelBoundDownload();
          return failResult(`下载长时间没有进展（${Math.round(downloadWait / 1000)} 秒），已停止等待这一篇。`);
        }

        let after = null;
        try {
          after = await bgSend('pd/get-detail-state', { tabId });
        } catch (error) {
          after = null;
        }
        if (currentJob.cancelRequested) {
          await cancelBoundDownload();
          return { status: 'cancelled' };
        }
        const afterState = after && after.state ? after.state : { state: 'loading' };
        if (afterState.state === 'permission') {
          await cancelBoundDownload();
          return failResult(afterState.detail || '当前账号没有这篇文献的下载权限。');
        }
        if (afterState.state === 'verification' || afterState.state === 'login') {
          let detail = afterState.detail || '请在详情页完成验证或登录，完成后会自动继续。';
          if (manualShown !== afterState.state) {
            const activated = await bgSend('pd/activate-tab', { tabId })
              .catch((error) => ({ ok: false, error: cleanError(error) }));
            manualShown = afterState.state;
            manualDetail = detail;
            if (activated && activated.ok === false) {
              manualDetail += ' 浏览器未能自动切换标签页，请手动打开后台的详情标签页。';
            }
          }
          control.enterManual(state, afterState.state, manualDetail);
          finishDeadline = Date.now() + downloadWait;
          await waitForWake(PROGRESS_POLL_MS);
          continue;
        }
        releaseManual();

        const info = await bgSend('pd/get-download-status', {
          jobId: currentJob.id,
          docId: doc.id,
          downloadId
        });
        if (info.pending) {
          setStage('downloading', '已捕获下载点击，等待浏览器创建下载记录…', null);
          await waitForWake(PROGRESS_POLL_MS);
          continue;
        }

        const verdict = info.status || { state: 'in_progress' };
        if (verdict.state === 'failed') {
          return failResult(verdict.reason || '浏览器下载失败。');
        }
        if (verdict.state === 'complete') {
          const item = info.item || {};
          return {
            status: 'success',
            record: {
              filename: item.filename || '',
              fileSize: item.fileSize || item.totalBytes || 0,
              mime: item.mime || ''
            }
          };
        }

        const item = info.item || {};
        const bytesReceived = Number(item.bytesReceived) || 0;
        if (bytesReceived > lastBytes) {
          lastBytes = bytesReceived;
          finishDeadline = Date.now() + downloadWait;
        }
        let percent = null;
        if (item.totalBytes > 0) {
          percent = Math.max(0, Math.min(99, Math.round(bytesReceived / item.totalBytes * 100)));
        }
        setStage(
          'downloading',
          percent == null ? '浏览器正在下载文献文件…' : `浏览器正在下载文献文件（${percent}%）…`,
          percent
        );
        await waitForWake(PROGRESS_POLL_MS);
      }
    } finally {
      releaseManual();
    }
  }

  function buildUi() {
    host = document.createElement('div');
    host.id = 'paper-downloader-root';
    host.style.all = 'initial';
    host.style.position = 'fixed';
    host.style.right = '22px';
    host.style.bottom = '22px';
    host.style.zIndex = '2147483647';
    host.style.display = 'block';
    host.style.maxWidth = 'calc(100vw - 24px)';

    shadow = host.attachShadow({ mode: 'open' });
    const styleLink = document.createElement('link');
    styleLink.rel = 'stylesheet';
    styleLink.href = chrome.runtime.getURL('content/panel.css');
    shadow.appendChild(styleLink);

    const wrapper = document.createElement('div');
    wrapper.innerHTML = [
      '<div class="pd-panel" id="pd-panel">',
      '  <div class="pd-head">',
      '    <div class="pd-brand">',
      '      <span class="pd-logo"><img id="pd-logo" alt=""></span>',
      '      <span class="pd-titles">',
      '        <strong class="pd-title">知网批量下载</strong>',
      '        <span class="pd-sub">自动逐篇保存到本地</span>',
      '      </span>',
      '    </div>',
      '    <span class="pd-head-meta" id="pd-head-meta">0 篇</span>',
      '    <button class="pd-icon-btn" id="pd-toggle" type="button" aria-label="收起面板" title="收起面板">',
      '      <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M5 7.5 10 12.5l5-5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      '    </button>',
      '  </div>',
      '  <div class="pd-body">',
      '    <div class="pd-select-row">',
      '      <span class="pd-selected pd-muted" id="pd-selected">还没有勾选文献</span>',
      '      <span class="pd-scope">当前检索页</span>',
      '    </div>',
      '    <button class="pd-primary" id="pd-start" type="button" disabled>',
      '      <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M10 2.8v8.4m0 0 3.3-3.3M10 11.2 6.7 7.9M4.2 13.2v2.2c0 .8.6 1.4 1.4 1.4h8.8c.8 0 1.4-.6 1.4-1.4v-2.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      '      <span id="pd-start-label">下载已勾选</span>',
      '    </button>',
      '    <div class="pd-progress" id="pd-progress" hidden>',
      '      <div class="pd-progress-top"><span id="pd-step"></span><span id="pd-stats"></span></div>',
      '      <div class="pd-bar" id="pd-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div class="pd-bar-fill" id="pd-bar-fill"></div></div>',
      '      <div class="pd-current" id="pd-current"></div>',
      '      <div class="pd-message" id="pd-message" role="status" aria-live="polite"></div>',
      '      <button class="pd-stop" id="pd-stop" type="button">停止任务</button>',
      '    </div>',
      '    <div class="pd-summary" id="pd-summary" hidden>',
      '      <div class="pd-summary-title" id="pd-summary-title"></div>',
      '      <div class="pd-summary-line" id="pd-summary-line"></div>',
      '      <div class="pd-failures" id="pd-failures" hidden></div>',
      '      <button class="pd-secondary" id="pd-open-folder" type="button">打开下载文件夹</button>',
      '    </div>',
      '    <div class="pd-notice" id="pd-notice" hidden></div>',
      '    <div class="pd-hint" id="pd-hint"></div>',
      '  </div>',
      '</div>'
    ].join('\n');
    shadow.appendChild(wrapper.firstElementChild);
    els = { panel: shadow.getElementById('pd-panel') };
    const ids = [
      'logo', 'head-meta', 'toggle', 'selected', 'start', 'start-label', 'progress',
      'step', 'stats', 'bar', 'bar-fill', 'current', 'message', 'stop', 'summary',
      'summary-title', 'summary-line', 'failures', 'open-folder', 'notice', 'hint'
    ];
    for (const id of ids) {
      els[id === 'logo' ? 'logo' : id.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase())] =
        shadow.getElementById('pd-' + id);
    }
    els.logo.src = chrome.runtime.getURL('icons/icon48.png');

    els.toggle.addEventListener('click', () => {
      collapsed = !collapsed;
      els.panel.classList.toggle('collapsed', collapsed);
      els.toggle.setAttribute('aria-label', collapsed ? '展开面板' : '收起面板');
      els.toggle.title = collapsed ? '展开面板' : '收起面板';
    });
    els.start.addEventListener('click', () => {
      startJob().then((result) => {
        if (!result.ok) {
          notice = result.error || '无法开始下载任务。';
          render();
        }
      }).catch((error) => {
        notice = '无法开始下载任务：' + cleanError(error);
        render();
      });
    });
    els.stop.addEventListener('click', requestStop);
    els.openFolder.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'pd/show-folder' }).catch(() => {});
    });
  }

  function mount() {
    if (mounted) {
      return true;
    }
    try {
      buildUi();
      document.documentElement.appendChild(host);
    } catch (error) {
      globalThis.__pdPanelHelperLoaded = false;
      return false;
    }
    mounted = true;
    scanSelectedDocs();
    selectionSignature = selectedDocs
      .map((doc) => doc.key + '|' + doc.url)
      .join('\n') + '#' + invalidSelected;
    render();
    updateBadge();

    const onPossibleSelectionChange = (event) => {
      if (event && event.target === host) {
        return;
      }
      scheduleScan();
    };
    document.addEventListener('change', onPossibleSelectionChange, true);
    document.addEventListener('click', onPossibleSelectionChange, true);
    const observer = new MutationObserver(scheduleScan);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    setInterval(refreshSelection, 2000);
    return true;
  }

  function tryMount() {
    if (mounted) {
      return true;
    }
    if (!document.querySelector('.result-table-list')) {
      return false;
    }
    return mount();
  }

  function messageListener(message, _sender, sendResponse) {
    if (!message || typeof message.type !== 'string') {
      return false;
    }
    if (message.type === 'PD_GET_STATUS') {
      tryMount();
      if (mounted) {
        refreshSelection();
      }
      sendResponse({
        ok: true,
        isResults: mounted,
        selected: mounted ? selectedDocs.length : 0,
        invalidSelected: mounted ? invalidSelected : 0,
        job: mounted ? serializedJob() : null
      });
      return false;
    }
    if (message.type === 'PD_START') {
      if (!tryMount()) {
        sendResponse({ ok: false, error: '请在知网检索结果页中开始下载。' });
        return false;
      }
      startJob()
        .then((result) => sendResponse(result))
        .catch((error) => sendResponse({ ok: false, error: cleanError(error) }));
      return true;
    }
    if (message.type === 'PD_STOP') {
      requestStop();
      sendResponse({ ok: true });
      return false;
    }
    if (message.type === 'PD_DETAIL_CHANGED' || message.type === 'PD_DOWNLOAD_CHANGED') {
      wakeWaiters();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  }

  chrome.runtime.onMessage.addListener(messageListener);

  function looksLikeDetailUrl() {
    return /\/(?:kcms2?\/detail|kcms2?\/article\/abstract|detail)(?:\/|$)/i.test(location.pathname);
  }

  if (!tryMount() && !looksLikeDetailUrl()) {
    const waitObserver = new MutationObserver(() => {
      if (tryMount()) {
        waitObserver.disconnect();
        clearTimeout(waitTimer);
      }
    });
    waitObserver.observe(document.documentElement, { childList: true, subtree: true });
    const waitTimer = setTimeout(() => waitObserver.disconnect(), 20000);
  }
})();
