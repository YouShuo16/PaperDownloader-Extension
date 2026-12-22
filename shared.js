(function initShared(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  root.PDShared = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createShared() {
  'use strict';

  const DEFAULT_SETTINGS = Object.freeze({
    // An empty folder means the browser's own Downloads directory.
    folder: '',
    format: 'pdf-first',
    skipCompleted: true,
    waitSeconds: 90,
    downloadTimeoutSeconds: 180,
    concurrency: 2,
    downloadIntervalSeconds: 0
  });
  const FORMATS = Object.freeze(['pdf-first', 'pdf', 'caj']);
  const CONCURRENCY_LIMITS = Object.freeze({ min: 1, max: 8 });
  const DOWNLOAD_INTERVAL_LIMITS = Object.freeze({ min: 0, max: 60 });

  function normalizeTitle(value) {
    return String(value == null ? '' : value)
      .replace(/\u200b/g, '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function recordKey(title) {
    return 'cnki::' + normalizeTitle(title).toLowerCase();
  }

  function trimCodePoints(text, maxLength) {
    return Array.from(text).slice(0, maxLength).join('');
  }

  function sanitizePathSegment(value, options) {
    const opts = options || {};
    const fallback = opts.fallback === undefined ? '未命名' : opts.fallback;
    const maxLength = opts.maxLength || 90;
    let text = normalizeTitle(value)
      .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_')
      .replace(/[\s.]+$/g, '')
      .trim();
    if (!text) {
      return fallback;
    }
    text = trimCodePoints(text, maxLength).replace(/[\s.]+$/g, '');
    if (!text) {
      return fallback;
    }
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(text)) {
      text = '_' + text;
    }
    return text;
  }

  function sanitizeFolder(folder) {
    const parts = normalizeTitle(folder)
      .replace(/\\/g, '/')
      .split('/')
      .map((part) => part.trim())
      .filter((part) => part && part !== '.' && part !== '..')
      .slice(0, 3)
      .map((part) => sanitizePathSegment(part, { fallback: '', maxLength: 40 }))
      .filter(Boolean);
    if (parts.length === 0) {
      return '';
    }
    return parts.join('/');
  }

  function safeExtension(extension) {
    const ext = String(extension || 'pdf').replace(/^\./, '').toLowerCase();
    return /^[a-z0-9]{1,8}$/.test(ext) ? ext : 'pdf';
  }

  function buildRelativeFilename(folder, title, extension) {
    const ext = safeExtension(extension);
    const base = sanitizePathSegment(title, { fallback: '未命名文献', maxLength: 90 });
    const cleanFolder = sanitizeFolder(folder);
    return (cleanFolder ? cleanFolder + '/' : '') + base + '.' + ext;
  }

  function normalizedSettings(value) {
    const source = value && typeof value === 'object' ? value : {};
    const wait = Number(source.waitSeconds);
    const downloadWait = Number(source.downloadTimeoutSeconds);
    const concurrency = Number(source.concurrency);
    const rawInterval = source.downloadIntervalSeconds;
    const interval = rawInterval == null || String(rawInterval).trim() === ''
      ? NaN
      : Number(rawInterval);
    return {
      folder: sanitizeFolder(source.folder),
      format: FORMATS.includes(source.format) ? source.format : DEFAULT_SETTINGS.format,
      skipCompleted: source.skipCompleted !== false,
      waitSeconds: Number.isFinite(wait) && wait >= 10 && wait <= 300
        ? Math.round(wait)
        : DEFAULT_SETTINGS.waitSeconds,
      downloadTimeoutSeconds: Number.isFinite(downloadWait) && downloadWait >= 30 && downloadWait <= 900
        ? Math.round(downloadWait)
        : DEFAULT_SETTINGS.downloadTimeoutSeconds,
      concurrency: Number.isInteger(concurrency)
        && concurrency >= CONCURRENCY_LIMITS.min
        && concurrency <= CONCURRENCY_LIMITS.max
        ? concurrency
        : DEFAULT_SETTINGS.concurrency,
      downloadIntervalSeconds: Number.isFinite(interval)
        && interval >= DOWNLOAD_INTERVAL_LIMITS.min
        && interval <= DOWNLOAD_INTERVAL_LIMITS.max
        ? Math.round(interval)
        : DEFAULT_SETTINGS.downloadIntervalSeconds
    };
  }

  function formatBytes(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value < 0) {
      return '';
    }
    if (value < 1024) {
      return value + ' B';
    }
    if (value < 1024 * 1024) {
      return (value / 1024).toFixed(value < 10240 ? 1 : 0) + ' KB';
    }
    return (value / 1024 / 1024).toFixed(1) + ' MB';
  }

  function downloadErrorMessage(error) {
    const messages = {
      USER_CANCELED: '下载已取消',
      FILE_ACCESS_DENIED: '没有权限写入下载文件夹',
      FILE_NO_SPACE: '磁盘空间不足',
      FILE_NAME_TOO_LONG: '文件名或路径过长',
      FILE_TOO_LARGE: '文件过大',
      FILE_BLOCKED: '浏览器已阻止该下载，请检查浏览器提示',
      FILE_VIRUS_INFECTED: '浏览器安全检测未通过',
      FILE_SECURITY_CHECK_FAILED: '浏览器安全检测失败',
      FILE_TRANSIENT_ERROR: '写入文件时出现临时错误',
      FILE_FAILED: '浏览器保存文件失败',
      NETWORK_FAILED: '网络错误',
      NETWORK_TIMEOUT: '网络超时',
      NETWORK_DISCONNECTED: '网络连接中断',
      NETWORK_SERVER_DOWN: '下载服务器不可用',
      SERVER_FAILED: '下载服务器出错',
      SERVER_BAD_CONTENT: '下载服务器返回的内容无效',
      SERVER_FORBIDDEN: '下载服务器拒绝访问（可能需要登录或没有权限）',
      SERVER_UNAUTHORIZED: '下载服务器要求登录',
      SERVER_CERT_PROBLEM: '下载服务器的证书有问题',
      CRASH: '浏览器下载过程意外中断',
      USER_SHUTDOWN: '浏览器已关闭，下载中断'
    };
    return messages[error] || ('下载中断（' + (error || '未知错误') + '）');
  }

  function classifyDownload(item, expectedExtension) {
    if (!item) {
      return { state: 'failed', reason: '浏览器没有返回下载记录' };
    }
    if (item.state === 'in_progress') {
      return { state: 'in_progress' };
    }
    if (item.state === 'interrupted') {
      return { state: 'failed', reason: downloadErrorMessage(item.error) };
    }
    if (item.state !== 'complete') {
      return { state: 'in_progress' };
    }
    const mime = String(item.mime || '').toLowerCase();
    const filename = String(item.filename || '').toLowerCase();
    if (mime.startsWith('text/html') || mime.includes('json') || /\.(html?|json)$/.test(filename)) {
      return {
        state: 'failed',
        reason: '下载到的是网页而不是文献文件，可能需要登录或没有下载权限'
      };
    }
    if (item.exists === false) {
      return { state: 'failed', reason: '浏览器显示下载完成，但文件不存在' };
    }
    if (!Number.isFinite(item.fileSize) || item.fileSize === 0) {
      return { state: 'failed', reason: '下载的文件为空（0 字节）' };
    }
    if (item.fileSize > 0 && item.fileSize < 256) {
      return { state: 'failed', reason: '下载的文件异常过小，可能没有获取到文献正文' };
    }
    return { state: 'complete' };
  }

  return {
    DEFAULT_SETTINGS,
    FORMATS,
    CONCURRENCY_LIMITS,
    DOWNLOAD_INTERVAL_LIMITS,
    normalizeTitle,
    recordKey,
    sanitizePathSegment,
    sanitizeFolder,
    safeExtension,
    buildRelativeFilename,
    normalizedSettings,
    formatBytes,
    downloadErrorMessage,
    classifyDownload
  };
});
