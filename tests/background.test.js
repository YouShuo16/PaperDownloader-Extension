'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const listeners = [];
const localStore = {
  pdSettings: { folder: '我的文献', format: 'caj', skipCompleted: true, waitSeconds: 90 },
  pdHistory: { 'cnki::existing': { title: '已有文献', fileSize: 1000 } }
};
const localGetCalls = [];
const localSetCalls = [];

function pick(source, keys) {
  const wanted = Array.isArray(keys) ? keys : [keys];
  const result = {};
  for (const key of wanted) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      result[key] = source[key];
    }
  }
  return result;
}

global.importScripts = (...files) => {
  for (const file of files) {
    const fullPath = path.join(__dirname, '..', file);
    vm.runInThisContext(fs.readFileSync(fullPath, 'utf8'), { filename: fullPath });
  }
};

global.chrome = {
  storage: {
    session: {
      get: async () => ({}),
      set: async () => {},
      remove: async () => {}
    },
    local: {
      get: async (keys) => {
        localGetCalls.push(keys);
        return pick(localStore, keys);
      },
      set: async (items) => {
        localSetCalls.push(items);
        Object.assign(localStore, items);
      }
    }
  },
  runtime: {
    onMessage: { addListener: (listener) => listeners.push(listener) }
  },
  downloads: {
    onDeterminingFilename: { addListener: () => {} }
  },
  tabs: {
    onRemoved: { addListener: () => {} },
    onUpdated: { addListener: () => {} }
  }
};

require('../background.js');

function sendToBackground(message) {
  return new Promise((resolve) => {
    const keptOpen = listeners[0](message, { tab: { id: 1 } }, resolve);
    assert.equal(keptOpen, true);
  });
}

test('后台统一读取扩展设置和历史记录', async () => {
  const settings = await sendToBackground({ type: 'pd/storage-get', keys: 'pdSettings' });
  assert.deepEqual(settings, { ok: true, data: { pdSettings: localStore.pdSettings } });
  assert.deepEqual(localGetCalls.at(-1), ['pdSettings']);

  const history = await sendToBackground({ type: 'pd/storage-get', keys: ['pdHistory'] });
  assert.deepEqual(history, { ok: true, data: { pdHistory: localStore.pdHistory } });
  assert.deepEqual(localGetCalls.at(-1), ['pdHistory']);
});

test('后台拒绝读取白名单之外的存储键', async () => {
  const before = localGetCalls.length;
  for (const keys of ['cookies', ['pdSettings', 'tokens'], [], { pdSettings: true }]) {
    const result = await sendToBackground({ type: 'pd/storage-get', keys });
    assert.equal(result.ok, false);
  }
  assert.equal(localGetCalls.length, before);
});

test('后台统一保存设置和历史记录，并拒绝非法写入', async () => {
  const before = localSetCalls.length;
  const settings = { ...localStore.pdSettings, format: 'pdf-first' };
  const saved = await sendToBackground({
    type: 'pd/storage-set',
    items: { pdSettings: settings }
  });
  assert.deepEqual(saved, { ok: true });
  assert.equal(localStore.pdSettings.format, 'pdf-first');
  assert.equal(localSetCalls.length, before + 1);

  for (const items of [
    null,
    [],
    {},
    { cookies: 'x' },
    { pdSettings: settings, tokens: 'x' }
  ]) {
    const result = await sendToBackground({ type: 'pd/storage-set', items });
    assert.equal(result.ok, false);
  }
  assert.equal(localSetCalls.length, before + 1);
});

test('检索面板不再直接访问 chrome.storage', () => {
  const panelSource = fs.readFileSync(path.join(__dirname, '..', 'content', 'panel.js'), 'utf8');
  assert.equal(panelSource.includes('chrome.storage'), false);
  assert.match(panelSource, /pd\/storage-get/);
  assert.match(panelSource, /pd\/storage-set/);
});
