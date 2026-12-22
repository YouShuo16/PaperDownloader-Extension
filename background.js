/* global PDShared */
importScripts('shared.js');

const PD = PDShared;
const SESSION_OWNER = 'pdJobOwner';
const SESSION_TABS = 'pdTabOwners';
const SESSION_BINDINGS = 'pdDownloadBindings';
const LOCAL_STORAGE_KEYS = new Set(['pdSettings', 'pdHistory']);
const CAPTURE_TIMEOUT_MS = 5000;

let jobOwner = null;
let tabOwners = {};
let downloadBindings = {};
let clickGate = null;
let clickChain = Promise.resolve();
let stateChain = Promise.resolve();

const readyPromise = (async () => {
  const saved = await chrome.storage.session.get([
    SESSION_OWNER,
    SESSION_TABS,
    SESSION_BINDINGS
  ]);
  jobOwner = saved[SESSION_OWNER] || null;
  tabOwners = saved[SESSION_TABS] || {};
  downloadBindings = saved[SESSION_BINDINGS] || {};
})();

// Every mutation of the service worker's shared state runs through this queue.
// Concurrent workers can therefore create tabs, bind downloads and release jobs
// without overwriting each other's session-storage snapshots.
function withState(operation) {
  const result = stateChain.then(async () => {
    await readyPromise;
    return operation();
  });
  stateChain = result.catch(() => {});
  return result;
}

function uid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'job-' + Date.now() + '-' + Math.random().toString(36).slice(2);
}

async function saveOwner() {
  if (jobOwner) {
    await chrome.storage.session.set({ [SESSION_OWNER]: jobOwner });
  } else {
    await chrome.storage.session.remove(SESSION_OWNER).catch(() => {});
  }
}

async function saveTabs() {
  if (Object.keys(tabOwners).length) {
    await chrome.storage.session.set({ [SESSION_TABS]: tabOwners });
  } else {
    await chrome.storage.session.remove(SESSION_TABS).catch(() => {});
  }
}

async function saveBindings() {
  if (Object.keys(downloadBindings).length) {
    await chrome.storage.session.set({ [SESSION_BINDINGS]: downloadBindings });
  } else {
    await chrome.storage.session.remove(SESSION_BINDINGS).catch(() => {});
  }
}

function bindingKey(jobId, docId) {
  return jobId + '::' + docId;
}

function bindingsForJob(jobId) {
  return Object.values(downloadBindings).filter((binding) => binding && binding.jobId === jobId);
}

function ownerForDetailTab(tabId, sourceTabId, jobId) {
  const owner = tabOwners[String(tabId)];
  if (!owner || owner.sourceTabId !== sourceTabId) {
    return null;
  }
  if (jobId && owner.jobId !== jobId) {
    return null;
  }
  return owner;
}

function publicDownload(item) {
  return {
    id: item.id,
    filename: item.filename || '',
    state: item.state,
    mime: item.mime || '',
    totalBytes: Number.isFinite(item.totalBytes) ? item.totalBytes : 0,
    bytesReceived: Number.isFinite(item.bytesReceived) ? item.bytesReceived : 0,
    fileSize: Number.isFinite(item.fileSize) ? item.fileSize : 0,
    exists: item.exists,
    error: item.error || '',
    startTime: item.startTime || ''
  };
}

function publicBinding(binding) {
  if (!binding) {
    return null;
  }
  return {
    key: binding.key,
    jobId: binding.jobId,
    docId: binding.docId,
    downloadId: binding.downloadId,
    filename: binding.filename || '',
    extension: binding.extension || 'pdf',
    tabId: binding.tabId
  };
}

function isAllowedDetailUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch (error) {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol === 'https:' && (host === 'cnki.net' || host.endsWith('.cnki.net'))) {
    return true;
  }
  if (url.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1')) {
    return true;
  }
  return false;
}

async function clearOwner(tabId, expectedJobId) {
  let detailTabIds = [];
  await withState(async () => {
    if (!jobOwner) {
      return;
    }
    if (tabId != null && jobOwner.tabId !== tabId) {
      return;
    }
    if (expectedJobId && jobOwner.jobId !== expectedJobId) {
      return;
    }
    const jobId = jobOwner.jobId;
    jobOwner = null;
    await saveOwner();
    let tabsChanged = false;
    let bindingsChanged = false;
    for (const key of Object.keys(tabOwners)) {
      const owner = tabOwners[key];
      if (owner && owner.jobId === jobId) {
        detailTabIds.push(owner.tabId);
        delete tabOwners[key];
        tabsChanged = true;
      }
    }
    for (const key of Object.keys(downloadBindings)) {
      if (downloadBindings[key] && downloadBindings[key].jobId === jobId) {
        delete downloadBindings[key];
        bindingsChanged = true;
      }
    }
    if (tabsChanged) {
      await saveTabs();
    }
    if (bindingsChanged) {
      await saveBindings();
    }
    if (clickGate && clickGate.jobId === jobId) {
      clickGate.cancelled = true;
    }
  });
  if (tabId != null && chrome.action && chrome.action.setBadgeText) {
    await chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
  }
  // Normally workers close their own detail tabs. This is the safety net for
  // a stopped job, a reloaded results tab or a reloaded extension.
  if (chrome.tabs && chrome.tabs.remove) {
    for (const detailTabId of detailTabIds) {
      await chrome.tabs.remove(detailTabId).catch(() => {});
    }
  }
}

async function createDetailTab(message, sender) {
  await readyPromise;
  if (!sender.tab || sender.tab.id == null) {
    return { ok: false, error: '只能在知网检索结果页中创建下载任务。' };
  }
  if (!isAllowedDetailUrl(message.url)) {
    return { ok: false, error: '该链接不是受信任的知网详情页地址。' };
  }
  if (!message.jobId || typeof message.jobId !== 'string') {
    return { ok: false, error: '下载任务缺少有效标识。' };
  }
  if (!message.docId || typeof message.docId !== 'string') {
    return { ok: false, error: '下载任务缺少文献标识。' };
  }
  const sourceTabId = sender.tab.id;
  const claimed = await withState(async () => {
    if (jobOwner && jobOwner.tabId !== sourceTabId) {
      return {
        ok: false,
        fatal: true,
        error: '另一个知网标签页中已有下载任务正在进行。请等待它完成，或先停止那个任务。'
      };
    }
    if (!jobOwner || jobOwner.tabId !== sourceTabId || jobOwner.jobId !== message.jobId) {
      jobOwner = { tabId: sourceTabId, jobId: message.jobId, startedAt: Date.now() };
      await saveOwner();
    }
    return { ok: true };
  });
  if (!claimed.ok) {
    return claimed;
  }

  let tab;
  try {
    tab = await chrome.tabs.create({
      url: message.url,
      active: false,
      windowId: sender.tab.windowId,
      openerTabId: sourceTabId
    });
  } catch (error) {
    return { ok: false, error: '无法打开详情标签页：' + (error.message || error) };
  }
  if (!tab || tab.id == null) {
    return { ok: false, error: '浏览器没有返回新标签页。' };
  }
  if (chrome.tabs.update) {
    await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
  }
  const attached = await withState(async () => {
    // The task may have been stopped while this background tab was loading.
    if (!jobOwner || jobOwner.tabId !== sourceTabId || jobOwner.jobId !== message.jobId) {
      return false;
    }
    tabOwners[String(tab.id)] = {
      tabId: tab.id,
      sourceTabId,
      jobId: message.jobId,
      docId: message.docId,
      createdAt: Date.now()
    };
    await saveTabs();
    return true;
  });
  if (!attached) {
    if (chrome.tabs.remove) {
      await chrome.tabs.remove(tab.id).catch(() => {});
    }
    return { ok: false, error: '下载任务已停止，已取消打开新的详情页。' };
  }
  return { ok: true, tabId: tab.id };
}

async function getDetailState(message, sender) {
  await readyPromise;
  if (!sender.tab || !ownerForDetailTab(message.tabId, sender.tab.id)) {
    return { ok: false, error: '这个详情标签页不属于当前下载任务。' };
  }
  let tab;
  try {
    tab = await chrome.tabs.get(message.tabId);
  } catch (error) {
    await forgetDetailTab(message.tabId);
    return { ok: true, state: { state: 'closed' } };
  }
  try {
    const state = await chrome.tabs.sendMessage(message.tabId, { type: 'pd/get-detail-state' });
    return { ok: true, state: state || { state: tab.status === 'loading' ? 'loading' : 'loading' } };
  } catch (error) {
    // A freshly created background tab may not have its content script yet.
    return { ok: true, state: { state: 'loading' } };
  }
}

async function forgetDetailTab(tabId) {
  await withState(async () => {
    const key = String(tabId);
    if (!tabOwners[key]) {
      return;
    }
    delete tabOwners[key];
    await saveTabs();
  });
}

async function activateDetailTab(message, sender) {
  await readyPromise;
  if (!sender.tab || !ownerForDetailTab(message.tabId, sender.tab.id)) {
    return { ok: false, error: '这个详情标签页不属于当前下载任务。' };
  }
  try {
    const tab = await chrome.tabs.update(message.tabId, { active: true });
    if (tab && tab.windowId != null) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: '无法切换到详情标签页：' + (error.message || error) };
  }
}

function resolveGate(gate, binding) {
  if (!gate || gate.settled) {
    return;
  }
  gate.settled = true;
  gate.binding = binding ? publicBinding(binding) : null;
  if (gate.resolve) {
    gate.resolve(gate.binding);
  }
}

// A filename suggestion is attached to one browser download. To avoid A/B
// mix-ups we only let one worker click at a time, bind the DownloadItem id that
// Chrome gives us, and release the click gate immediately after that binding.
function performClick(message, sender) {
  return (async () => {
    await readyPromise;
    if (!sender.tab) {
      return { ok: false, error: '页面来源无效。' };
    }
    const owner = ownerForDetailTab(message.tabId, sender.tab.id, message.jobId);
    if (!owner || owner.jobId !== message.jobId) {
      return { ok: false, error: '这个详情标签页不属于当前下载任务。' };
    }
    if (owner.docId !== message.docId) {
      return { ok: false, error: '文献与详情标签页的对应关系不一致，已拒绝点击。' };
    }
    const extension = PD.safeExtension(message.extension || 'pdf');
    const filename = PD.buildRelativeFilename(message.folder, message.title, extension);
    const gate = {
      key: bindingKey(message.jobId, message.docId),
      jobId: message.jobId,
      docId: message.docId,
      sourceTabId: sender.tab.id,
      tabId: message.tabId,
      filename,
      extension,
      createdAt: Date.now(),
      expiresAt: Date.now() + CAPTURE_TIMEOUT_MS,
      settled: false,
      determined: false,
      cancelled: false,
      binding: null,
      resolve: null
    };
    gate.promise = new Promise((resolve) => {
      gate.resolve = resolve;
    });
    if (clickGate) {
      return { ok: false, error: '下载点击窗口正忙，请稍后重试。' };
    }
    clickGate = gate;
    try {
      let response;
      try {
        response = await chrome.tabs.sendMessage(message.tabId, {
          type: 'pd/click-download',
          preference: message.preference
        });
      } catch (error) {
        return { ok: false, error: '详情标签页已关闭或还没有准备好，无法点击下载。' };
      }
      if (!response || !response.clicked) {
        return {
          ok: true,
          clicked: false,
          reason: (response && response.reason) || '详情页没有可用的下载按钮。'
        };
      }
      const remaining = Math.max(0, gate.expiresAt - Date.now());
      await Promise.race([
        gate.promise,
        new Promise((resolve) => setTimeout(() => resolve(null), remaining))
      ]);
      let binding = gate.binding;
      if (!binding) {
        binding = await withState(async () => publicBinding(downloadBindings[gate.key]));
      }
      return {
        ok: true,
        clicked: true,
        type: response.type || extension,
        binding: binding || null,
        captureTimeoutMs: CAPTURE_TIMEOUT_MS
      };
    } finally {
      if (clickGate === gate) {
        clickGate = null;
      }
      resolveGate(gate, null);
    }
  })();
}

function clickDetailDownload(message, sender) {
  const result = clickChain.then(() => performClick(message, sender));
  clickChain = result.catch(() => {});
  return result;
}

async function bindCapturedDownload(gate, downloadId, filename) {
  return withState(async () => {
    if (!gate || clickGate !== gate || gate.cancelled) {
      return null;
    }
    let binding = Object.values(downloadBindings).find((item) => item.downloadId === downloadId);
    if (!binding) {
      binding = {
        key: gate.key,
        jobId: gate.jobId,
        docId: gate.docId,
        sourceTabId: gate.sourceTabId,
        tabId: gate.tabId,
        downloadId,
        filename,
        extension: gate.extension,
        createdAt: Date.now()
      };
      downloadBindings[gate.key] = binding;
    } else {
      binding.key = gate.key;
      binding.jobId = gate.jobId;
      binding.docId = gate.docId;
      binding.sourceTabId = gate.sourceTabId;
      binding.tabId = gate.tabId;
      binding.extension = gate.extension;
      binding.filename = filename || binding.filename;
    }
    await saveBindings();
    return binding;
  });
}

async function handleDeterminingFilename(item, suggest) {
  await readyPromise;
  const gate = clickGate;
  let suggestion = null;
  try {
    if (
      gate
      && !gate.cancelled
      && !gate.determined
      && Date.now() <= gate.expiresAt + 1000
      && item
      && Number.isInteger(item.id)
    ) {
      const binding = await bindCapturedDownload(gate, item.id, gate.filename);
      if (binding) {
        gate.determined = true;
        suggestion = { filename: gate.filename, conflictAction: 'uniquify' };
        suggest(suggestion);
        resolveGate(gate, binding);
        return;
      }
    }
    suggest();
  } catch (error) {
    if (!suggestion) {
      try {
        suggest();
      } catch (ignored) {
        // suggest() can only be called once.
      }
    }
  }
}

function handleCreatedDownload(item) {
  return (async () => {
    await readyPromise;
    const gate = clickGate;
    if (!gate || gate.cancelled || gate.determined || !item || !Number.isInteger(item.id)) {
      return;
    }
    if (Date.now() > gate.expiresAt + 1000) {
      return;
    }
    // Some browser paths can fire onCreated before onDeterminingFilename. In
    // that case remember the id but keep the gate open for the filename event.
    const binding = await bindCapturedDownload(gate, item.id, gate.filename);
    if (binding) {
      gate.fallbackBinding = binding;
    }
  })().catch(() => {});
}

async function getDownloadStatus(message, sender) {
  await readyPromise;
  if (!sender.tab) {
    return { ok: false, error: '页面来源无效。' };
  }
  let binding = await withState(() => {
    const candidate = downloadBindings[bindingKey(message.jobId, message.docId)];
    if (
      !candidate
      || candidate.sourceTabId !== sender.tab.id
      || candidate.downloadId !== Number(message.downloadId)
    ) {
      return null;
    }
    return Object.assign({}, candidate);
  });
  if (!binding) {
    return { ok: false, error: '找不到这次下载与文献的绑定记录，已停止核对，避免给文件错命名。' };
  }
  let item = null;
  try {
    const found = await chrome.downloads.search({ id: binding.downloadId });
    item = Array.isArray(found) && found.length ? found[0] : null;
  } catch (error) {
    return { ok: false, error: '无法读取这次下载的状态：' + (error.message || error) };
  }
  if (!item) {
    return { ok: true, pending: true, binding: publicBinding(binding) };
  }
  return {
    ok: true,
    pending: false,
    status: PD.classifyDownload(item, binding.extension),
    item: publicDownload(item),
    binding: publicBinding(binding)
  };
}

async function cancelDownload(message, sender) {
  await readyPromise;
  if (!sender.tab) {
    return { ok: false, error: '页面来源无效。' };
  }
  const id = Number(message.id);
  if (!Number.isInteger(id) || id <= 0) {
    return { ok: false, error: '无效的下载任务编号。' };
  }
  const allowed = await withState(() => Object.values(downloadBindings).some((binding) => {
    return binding.downloadId === id
      && binding.sourceTabId === sender.tab.id
      && (!message.jobId || binding.jobId === message.jobId)
      && (!message.docId || binding.docId === message.docId);
  }));
  if (!allowed) {
    return { ok: false, error: '这个下载不属于当前任务，已拒绝取消。' };
  }
  try {
    await chrome.downloads.cancel(id);
  } catch (error) {
    // It may already have finished, failed, or been cancelled by the timeout.
  }
  return { ok: true };
}

async function closeDetailTab(message, sender) {
  await readyPromise;
  if (!sender.tab || !ownerForDetailTab(message.tabId, sender.tab.id)) {
    return { ok: false, error: '这个详情标签页不属于当前下载任务。' };
  }
  try {
    await chrome.tabs.remove(message.tabId);
  } catch (error) {
    // The tab may already have been closed by the user.
  }
  await forgetDetailTab(message.tabId);
  return { ok: true };
}

async function releaseJob(message, sender) {
  await readyPromise;
  if (!sender.tab || !jobOwner || jobOwner.tabId !== sender.tab.id) {
    return { ok: true };
  }
  if (message.jobId && jobOwner.jobId !== message.jobId) {
    return { ok: true };
  }
  await clearOwner(sender.tab.id, message.jobId || null);
  return { ok: true };
}

async function updateBadge(message, sender) {
  await readyPromise;
  if (!sender.tab || sender.tab.id == null) {
    return { ok: false };
  }
  const text = String(message.text || '').replace(/\s+/g, '').slice(0, 4);
  const color = /^#[0-9a-f]{6}$/i.test(message.color || '') ? message.color : '#2563eb';
  await chrome.action.setBadgeBackgroundColor({ tabId: sender.tab.id, color }).catch(() => {});
  await chrome.action.setBadgeText({ tabId: sender.tab.id, text }).catch(() => {});
  if (typeof chrome.action.setBadgeTextColor === 'function') {
    await chrome.action.setBadgeTextColor({ tabId: sender.tab.id, color: '#ffffff' }).catch(() => {});
  }
  return { ok: true };
}

async function detailPageChanged(_message, sender) {
  await readyPromise;
  if (!sender.tab || sender.tab.id == null) {
    return { ok: true };
  }
  const owner = tabOwners[String(sender.tab.id)];
  if (!owner) {
    return { ok: true };
  }
  await chrome.tabs.sendMessage(owner.sourceTabId, {
    type: 'PD_DETAIL_CHANGED',
    tabId: sender.tab.id,
    docId: owner.docId
  }).catch(() => {});
  return { ok: true };
}

// Content scripts can end up in an orphaned extension context after the
// extension is reloaded. Keep local settings/history behind the service worker
// so a freshly loaded panel only depends on runtime messaging.
async function readLocalStorage(message) {
  const requested = message.keys == null
    ? Array.from(LOCAL_STORAGE_KEYS)
    : (Array.isArray(message.keys) ? message.keys : [message.keys]);
  if (requested.length === 0 || requested.some((key) => !LOCAL_STORAGE_KEYS.has(key))) {
    return { ok: false, error: '不支持读取这项扩展设置。' };
  }
  try {
    return { ok: true, data: await chrome.storage.local.get(requested) };
  } catch (error) {
    return { ok: false, error: '读取扩展设置失败：' + (error.message || error) };
  }
}

async function writeLocalStorage(message) {
  const items = message.items;
  if (!items || typeof items !== 'object' || Array.isArray(items)) {
    return { ok: false, error: '要保存的扩展设置无效。' };
  }
  const keys = Object.keys(items);
  if (keys.length === 0 || keys.some((key) => !LOCAL_STORAGE_KEYS.has(key))) {
    return { ok: false, error: '不支持修改这项扩展设置。' };
  }
  try {
    await chrome.storage.local.set(items);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: '保存扩展设置失败：' + (error.message || error) };
  }
}

async function routeMessage(message, sender) {
  switch (message.type) {
    case 'pd/create-detail-tab':
      return createDetailTab(message, sender);
    case 'pd/get-detail-state':
      return getDetailState(message, sender);
    case 'pd/activate-tab':
      return activateDetailTab(message, sender);
    case 'pd/click-download':
      return clickDetailDownload(message, sender);
    case 'pd/get-download-status':
      return getDownloadStatus(message, sender);
    case 'pd/cancel-download':
      return cancelDownload(message, sender);
    case 'pd/close-detail-tab':
      return closeDetailTab(message, sender);
    case 'pd/release-job':
      return releaseJob(message, sender);
    case 'pd/update-badge':
      return updateBadge(message, sender);
    case 'pd/show-folder':
      try {
        chrome.downloads.showDefaultFolder();
        return { ok: true };
      } catch (error) {
        return { ok: false, error: '无法打开下载文件夹：' + (error.message || error) };
      }
    case 'pd/detail-page-changed':
      return detailPageChanged(message, sender);
    case 'pd/storage-get':
      return readLocalStorage(message);
    case 'pd/storage-set':
      return writeLocalStorage(message);
    default:
      return { ok: false, error: '未知操作。' };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string' || !message.type.startsWith('pd/')) {
    return false;
  }
  routeMessage(message, sender)
    .then((result) => sendResponse(result))
    .catch((error) => sendResponse({
      ok: false,
      error: '扩展后台处理失败：' + (error && error.message ? error.message : String(error))
    }));
  return true;
});

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  handleDeterminingFilename(item, suggest).catch(() => {
    try {
      suggest();
    } catch (ignored) {
      // Nothing else can be done if Chrome has closed this download request.
    }
  });
  return true;
});

if (chrome.downloads.onCreated && chrome.downloads.onCreated.addListener) {
  chrome.downloads.onCreated.addListener(handleCreatedDownload);
}

if (chrome.downloads.onChanged && chrome.downloads.onChanged.addListener) {
  chrome.downloads.onChanged.addListener((delta) => {
    (async () => {
      await readyPromise;
      if (!delta || !Number.isInteger(delta.id)) {
        return;
      }
      const binding = Object.values(downloadBindings).find((candidate) => candidate.downloadId === delta.id);
      if (!binding) {
        return;
      }
      const interesting = ['state', 'error', 'filename', 'exists', 'paused', 'interrupted'];
      if (!interesting.some((field) => Object.prototype.hasOwnProperty.call(delta, field))) {
        return;
      }
      await chrome.tabs.sendMessage(binding.sourceTabId, {
        type: 'PD_DOWNLOAD_CHANGED',
        jobId: binding.jobId,
        docId: binding.docId,
        downloadId: binding.downloadId,
        state: delta.state ? delta.state.current : undefined
      }).catch(() => {});
    })().catch(() => {});
  });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  (async () => {
    await readyPromise;
    const removedOwner = tabOwners[String(tabId)];
    if (jobOwner && jobOwner.tabId === tabId) {
      await clearOwner(tabId);
    } else if (removedOwner && jobOwner && jobOwner.jobId === removedOwner.jobId) {
      await chrome.tabs.sendMessage(jobOwner.tabId, {
        type: 'PD_DETAIL_CHANGED',
        tabId,
        docId: removedOwner.docId
      }).catch(() => {});
    }
  })().catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== 'loading') {
    return;
  }
  (async () => {
    await readyPromise;
    if (jobOwner && jobOwner.tabId === tabId) {
      // Reloading the results page destroys its in-memory job. Release the
      // lock and clean up all details so a fresh page can start a new task.
      await clearOwner(tabId);
    }
  })().catch(() => {});
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    __test: {
      createDetailTab,
      clickDetailDownload,
      getDownloadStatus,
      handleDeterminingFilename,
      handleCreatedDownload,
      releaseJob,
      routeMessage,
      state: () => ({ jobOwner, tabOwners, downloadBindings, clickGate: Boolean(clickGate) }),
      whenIdle: () => stateChain
    }
  };
}
