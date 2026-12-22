'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const PD = require('../shared.js');

test('标题归一化与去重键', () => {
  assert.equal(PD.normalizeTitle('\u200b  人工智能\u00a0 与  图书馆 \n '), '人工智能 与 图书馆');
  assert.equal(PD.normalizeTitle(null), '');
  assert.equal(PD.recordKey(' ＡＩ 时代 '), PD.recordKey('ａｉ 时代'));
  assert.equal(PD.recordKey('  人工智能   研究 '), 'cnki::人工智能 研究');
});

test('Windows 文件名清理与保留名', () => {
  assert.equal(PD.sanitizePathSegment('  A<B:C>D/E\\F|G?H*I.  '), 'A_B_C_D_E_F_G_H_I');
  assert.equal(PD.sanitizePathSegment('a\u0000b\u001fc\u007fd'), 'a_b_c_d');
  assert.equal(PD.sanitizePathSegment('  ...  '), '未命名');
  assert.equal(PD.sanitizePathSegment('', { fallback: '未命名文献' }), '未命名文献');
  assert.equal(PD.sanitizePathSegment('CON'), '_CON');
  assert.equal(PD.sanitizePathSegment('lpt1.txt'), '_lpt1.txt');
  assert.equal(PD.sanitizePathSegment('conference'), 'conference');
  const long = PD.sanitizePathSegment('文'.repeat(100), { maxLength: 90 });
  assert.equal(Array.from(long).length, 90);
});

test('多级保存目录：分隔符、层级、空白与相对路径片段', () => {
  assert.equal(PD.sanitizeFolder(' 我的文献 / 测试 '), '我的文献/测试');
  assert.equal(PD.sanitizeFolder('a\\b/c'), 'a/b/c');
  assert.equal(PD.sanitizeFolder('a/b/c/d/e'), 'a/b/c');
  assert.equal(PD.sanitizeFolder('/./a/../b//'), 'a/b');
  assert.equal(PD.sanitizeFolder(' / '), '');
  assert.equal(PD.sanitizeFolder('.. / ..'), '');
  assert.equal(PD.sanitizeFolder('CON/aux'), '_CON/_aux');
});

test('文件名生成：安全扩展名、清洗后的标题和目录', () => {
  assert.equal(PD.safeExtension('.PDF'), 'pdf');
  assert.equal(PD.safeExtension('caj'), 'caj');
  assert.equal(PD.safeExtension(''), 'pdf');
  assert.equal(PD.safeExtension('pdf/../../exe'), 'pdf');
  assert.equal(PD.buildRelativeFilename('知网文献', 'Title: A/B', '.PDF'), '知网文献/Title_ A_B.pdf');
  assert.equal(PD.buildRelativeFilename('', '', 'caj'), '未命名文献.caj');
  assert.equal(PD.buildRelativeFilename('a/b/c/d', '研究', 'caj'), 'a/b/c/研究.caj');
});

test('设置规范化：默认保存到浏览器下载目录，支持自定义并发与下载间隔', () => {
  assert.deepEqual(PD.normalizedSettings(null), {
    folder: '',
    format: 'pdf-first',
    skipCompleted: true,
    waitSeconds: 90,
    downloadTimeoutSeconds: 180,
    concurrency: 2,
    downloadIntervalSeconds: 0
  });
  assert.deepEqual(PD.normalizedSettings({
    folder: ' 我的文献 ',
    format: 'caj',
    skipCompleted: false,
    waitSeconds: 120,
    downloadTimeoutSeconds: 240,
    concurrency: 6,
    downloadIntervalSeconds: 12
  }), {
    folder: '我的文献',
    format: 'caj',
    skipCompleted: false,
    waitSeconds: 120,
    downloadTimeoutSeconds: 240,
    concurrency: 6,
    downloadIntervalSeconds: 12
  });
  assert.equal(PD.normalizedSettings({ format: 'exe' }).format, 'pdf-first');
  assert.equal(PD.normalizedSettings({ skipCompleted: 'false' }).skipCompleted, true);
  assert.equal(PD.normalizedSettings({ waitSeconds: 9 }).waitSeconds, 90);
  assert.equal(PD.normalizedSettings({ waitSeconds: 301 }).waitSeconds, 90);
  assert.equal(PD.normalizedSettings({ waitSeconds: '45' }).waitSeconds, 45);
  assert.equal(PD.normalizedSettings({ waitSeconds: 45.6 }).waitSeconds, 46);
  assert.equal(PD.normalizedSettings({ downloadTimeoutSeconds: 29 }).downloadTimeoutSeconds, 180);
  assert.equal(PD.normalizedSettings({ downloadTimeoutSeconds: 901 }).downloadTimeoutSeconds, 180);
  assert.equal(PD.normalizedSettings({ downloadTimeoutSeconds: '600' }).downloadTimeoutSeconds, 600);
  assert.deepEqual(PD.CONCURRENCY_LIMITS, { min: 1, max: 8 });
  assert.deepEqual(PD.DOWNLOAD_INTERVAL_LIMITS, { min: 0, max: 60 });
  assert.equal(PD.normalizedSettings({ concurrency: 1 }).concurrency, 1);
  assert.equal(PD.normalizedSettings({ concurrency: 3 }).concurrency, 3);
  assert.equal(PD.normalizedSettings({ concurrency: 8 }).concurrency, 8);
  assert.equal(PD.normalizedSettings({ concurrency: 9 }).concurrency, 2);
  assert.equal(PD.normalizedSettings({ concurrency: 0 }).concurrency, 2);
  assert.equal(PD.normalizedSettings({ concurrency: '4' }).concurrency, 4);
  assert.equal(PD.normalizedSettings({ concurrency: 2.5 }).concurrency, 2);
  assert.equal(PD.normalizedSettings({ downloadIntervalSeconds: 0 }).downloadIntervalSeconds, 0);
  assert.equal(PD.normalizedSettings({ downloadIntervalSeconds: 60 }).downloadIntervalSeconds, 60);
  assert.equal(PD.normalizedSettings({ downloadIntervalSeconds: '15' }).downloadIntervalSeconds, 15);
  assert.equal(PD.normalizedSettings({ downloadIntervalSeconds: -1 }).downloadIntervalSeconds, 0);
  assert.equal(PD.normalizedSettings({ downloadIntervalSeconds: 61 }).downloadIntervalSeconds, 0);
  assert.equal(PD.normalizedSettings({ downloadIntervalSeconds: '' }).downloadIntervalSeconds, 0);
});

test('文件大小与下载错误文案', () => {
  assert.equal(PD.formatBytes(0), '0 B');
  assert.equal(PD.formatBytes(512), '512 B');
  assert.equal(PD.formatBytes(1024), '1.0 KB');
  assert.equal(PD.formatBytes(10240), '10 KB');
  assert.equal(PD.formatBytes(1024 * 1024), '1.0 MB');
  assert.equal(PD.formatBytes(-1), '');
  assert.equal(PD.formatBytes('abc'), '');
  assert.equal(PD.downloadErrorMessage('USER_CANCELED'), '下载已取消');
  assert.equal(PD.downloadErrorMessage('FILE_NO_SPACE'), '磁盘空间不足');
  assert.equal(PD.downloadErrorMessage('NEW_ERROR_CODE'), '下载中断（NEW_ERROR_CODE）');
  assert.equal(PD.downloadErrorMessage(''), '下载中断（未知错误）');
});

test('下载结果分类：成功、进行中、中断与伪装成文献的网页', () => {
  assert.equal(PD.classifyDownload(null).state, 'failed');
  assert.deepEqual(PD.classifyDownload({ state: 'in_progress' }), { state: 'in_progress' });
  assert.deepEqual(PD.classifyDownload({ state: 'complete', fileSize: 256 }), { state: 'complete' });
  assert.deepEqual(PD.classifyDownload({ state: 'complete', fileSize: 100000, exists: true }), { state: 'complete' });
  assert.equal(PD.classifyDownload({ state: 'interrupted', error: 'NETWORK_TIMEOUT' }).reason, '网络超时');
  assert.equal(PD.classifyDownload({ state: 'unknown' }).state, 'in_progress');

  const htmlMime = PD.classifyDownload({ state: 'complete', fileSize: 1000, mime: 'text/html; charset=utf-8' });
  assert.equal(htmlMime.state, 'failed');
  assert.match(htmlMime.reason, /网页而不是文献文件/);
  assert.equal(PD.classifyDownload({ state: 'complete', fileSize: 1000, filename: 'C:\\x\\page.HTML' }).state, 'failed');
  assert.equal(PD.classifyDownload({ state: 'complete', fileSize: 1000, mime: 'application/json' }).state, 'failed');

  const missing = PD.classifyDownload({ state: 'complete', fileSize: 1000, exists: false });
  assert.equal(missing.state, 'failed');
  assert.match(missing.reason, /文件不存在/);
  const empty = PD.classifyDownload({ state: 'complete', fileSize: 0 });
  assert.equal(empty.state, 'failed');
  assert.match(empty.reason, /0 字节/);
  const tiny = PD.classifyDownload({ state: 'complete', fileSize: 255 });
  assert.equal(tiny.state, 'failed');
  assert.match(tiny.reason, /异常过小/);
  assert.equal(PD.classifyDownload({ state: 'complete' }).state, 'failed');
});
