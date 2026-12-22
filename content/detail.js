/* global PDShared, chrome */
(function initDetailPage() {
  'use strict';

  if (window.top !== window) {
    return;
  }
  if (globalThis.__pdDetailHelperLoaded) {
    return;
  }
  globalThis.__pdDetailHelperLoaded = true;

  const PD = PDShared;
  const scriptLoadedAt = Date.now();

  const VERIFICATION_PHRASES = [
    '请完成安全验证',
    '拖动滑块完成拼图',
    '点击按钮开始验证'
  ];
  const LOGIN_PHRASES = [
    '登录后下载',
    '请先登录',
    '登录后可下载',
    '登录后即可下载'
  ];
  const PERMISSION_PHRASES = [
    '请求遭到拒绝',
    '未获授权',
    'HTTP ERROR 403',
    '没有权限下载',
    '无权限下载',
    '暂无下载权限',
    '不在您的订购范围',
    '不在订购范围',
    '无权限访问',
    '您没有权限'
  ];

  const PDF_SELECTORS = [
    'li.btn-dlpdf a#pdfDown[name="pdfDown"]',
    'li.btn-dlpdf a#pdfDown',
    'a#pdfDown[name="pdfDown"]',
    '#pdfDown',
    '.btn-dlpdf a.icon-dlpdf',
    '.btn-dlpdf a[href*="pdf"]'
  ];
  const CAJ_SELECTORS = [
    'li.btn-dlcaj a#cajDown[name="cajDown"]',
    'li.btn-dlcaj a#cajDown',
    'li.btn-dlpdf a#cajDown[name="cajDown"]',
    'li.btn-dlpdf a#cajDown',
    'a#cajDown[name="cajDown"]',
    '#cajDown',
    '.btn-dlcaj a.icon-dlcaj',
    '.btn-dlcaj a[href*="caj"]'
  ];

  let bodyTextCache = { text: '', at: 0 };
  let lastSignature = null;
  let wakeTimer = null;

  function normalizeButtonText(element) {
    return PD.normalizeTitle(element.textContent || '').toLowerCase().replace(/\s+/g, '');
  }

  function isVisible(element) {
    if (!element || !(element instanceof Element)) {
      return false;
    }
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return false;
    }
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
      return false;
    }
    if (parseFloat(style.opacity || '1') <= 0.01) {
      return false;
    }
    return true;
  }

  function isEnabled(element) {
    if (element.disabled === true) {
      return false;
    }
    if (String(element.getAttribute('aria-disabled') || '').toLowerCase() === 'true') {
      return false;
    }
    const classText = typeof element.className === 'string' ? element.className : '';
    if (/(^|[\s_-])(disabled|is-disabled|btn-disabled|unavailable)([\s_-]|$)/i.test(classText)) {
      return false;
    }
    const holder = element.closest('li, .btn, .downloadlink');
    if (holder && holder !== element) {
      const holderClass = typeof holder.className === 'string' ? holder.className : '';
      if (/(^|[\s_-])(disabled|is-disabled|btn-disabled|unavailable)([\s_-]|$)/i.test(holderClass)) {
        return false;
      }
    }
    return true;
  }

  function isUsable(element) {
    return isVisible(element) && isEnabled(element);
  }

  function bodyText() {
    const now = Date.now();
    if (now - bodyTextCache.at < 250) {
      return bodyTextCache.text;
    }
    let text = '';
    try {
      text = document.body ? (document.body.innerText || document.body.textContent || '') : '';
    } catch (error) {
      text = '';
    }
    bodyTextCache = { text, at: now };
    return text;
  }

  function includesAny(text, phrases) {
    return phrases.some((phrase) => text.includes(phrase));
  }

  function detectVisibleCaptcha() {
    const frames = document.querySelectorAll('#tcaptcha_transform_dy');
    for (const frame of frames) {
      const rect = frame.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && rect.top >= -4 && rect.bottom > 0) {
        return true;
      }
    }
    return false;
  }

  function detectHardObstacle() {
    const title = PD.normalizeTitle(document.title);
    const pathname = location.pathname.toLowerCase();
    const host = location.hostname.toLowerCase();

    if (
      /拼图验证|拼图校验|安全验证|captchaview/i.test(title) ||
      /\/verify(?:\/|$)/i.test(pathname) ||
      /captcha/i.test(pathname) ||
      detectVisibleCaptcha()
    ) {
      return {
        state: 'verification',
        detail: '知网需要完成安全验证。请在已切换到的详情标签页中手动完成，完成后会自动继续。'
      };
    }

    if (
      /^(用户|会员|机构|账号)?登录(?:\s*[-_|—·]|$)/.test(title) ||
      /登录页/.test(title) ||
      /(用户|会员|机构)登录/.test(title) ||
      /\/login(?:\/|$)/i.test(pathname) ||
      host.startsWith('passport.')
    ) {
      return {
        state: 'login',
        detail: '需要登录知网。请在已切换到的详情标签页中登录，完成后会自动继续。'
      };
    }

    const notLogged = document.querySelectorAll(
      '.downloadlink[class*="notlogged"], a[class*="notlogged"], button[class*="notlogged"]'
    );
    for (const element of notLogged) {
      if (isVisible(element)) {
        return {
          state: 'login',
          detail: '需要登录知网后才能下载。请在已切换到的详情标签页中登录，完成后会自动继续。'
        };
      }
    }
    return null;
  }

  function findUsableInSelectors(selectors) {
    for (const selector of selectors) {
      let elements;
      try {
        elements = document.querySelectorAll(selector);
      } catch (error) {
        continue;
      }
      for (const element of elements) {
        if (isUsable(element)) {
          return element;
        }
      }
    }
    return null;
  }

  function findUsableByText(phrases) {
    const candidates = document.querySelectorAll('a, button, [role="button"]');
    for (const element of candidates) {
      const text = normalizeButtonText(element);
      if (phrases.includes(text) && isUsable(element)) {
        return element;
      }
    }
    return null;
  }

  function findDownloadButton(preference) {
    const mode = preference === 'pdf' || preference === 'caj' ? preference : 'pdf-first';
    let pdf = null;
    let caj = null;
    if (mode !== 'caj') {
      pdf = findUsableInSelectors(PDF_SELECTORS) ||
        findUsableByText(['pdf下载', '下载pdf']);
      if (pdf && mode === 'pdf-first') {
        return { element: pdf, type: 'pdf' };
      }
    }
    if (mode !== 'pdf') {
      caj = findUsableInSelectors(CAJ_SELECTORS) ||
        findUsableByText(['caj下载', '下载caj']);
      if (caj) {
        return { element: caj, type: 'caj' };
      }
    }
    if (mode === 'pdf-first' && pdf) {
      return { element: pdf, type: 'pdf' };
    }
    return null;
  }

  function availableTypes() {
    const types = [];
    if (
      findUsableInSelectors(PDF_SELECTORS) ||
      findUsableByText(['pdf下载', '下载pdf'])
    ) {
      types.push('pdf');
    }
    if (
      findUsableInSelectors(CAJ_SELECTORS) ||
      findUsableByText(['caj下载', '下载caj'])
    ) {
      types.push('caj');
    }
    return types;
  }

  function computeState() {
    const hard = detectHardObstacle();
    if (hard) {
      return hard;
    }

    const text = bodyText();
    if (includesAny(text, VERIFICATION_PHRASES)) {
      return {
        state: 'verification',
        detail: '知网要求完成安全验证。请在已切换到的详情标签页中手动完成，完成后会自动继续。'
      };
    }

    const types = availableTypes();
    if (types.length > 0) {
      return { state: 'ready', available: types };
    }

    if (includesAny(text, PERMISSION_PHRASES)) {
      return {
        state: 'permission',
        detail: '当前账号没有这篇文献的下载权限，或机构订购范围不覆盖该文献。'
      };
    }
    if (includesAny(text, LOGIN_PHRASES)) {
      return {
        state: 'login',
        detail: '需要登录知网后才能下载。请在已切换到的详情标签页中登录，完成后会自动继续。'
      };
    }
    if (document.readyState !== 'complete' || Date.now() - scriptLoadedAt < 500) {
      return { state: 'loading' };
    }
    return {
      state: 'no-download',
      detail: '详情页中没有找到可用的 PDF 或 CAJ 下载按钮。'
    };
  }

  function signatureOf(state) {
    return state.state === 'ready'
      ? 'ready:' + (state.available || []).join(',')
      : state.state;
  }

  function scheduleWakeCheck() {
    if (wakeTimer) {
      return;
    }
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      const state = computeState();
      const signature = signatureOf(state);
      if (signature === lastSignature) {
        return;
      }
      lastSignature = signature;
      chrome.runtime.sendMessage({ type: 'pd/detail-page-changed' }).catch(() => {});
    }, 300);
  }

  function onMessage(message, _sender, sendResponse) {
    if (!message || typeof message.type !== 'string') {
      return false;
    }
    if (message.type === 'pd/get-detail-state') {
      sendResponse(computeState());
      return false;
    }
    if (message.type === 'pd/click-download') {
      const hard = detectHardObstacle();
      if (hard) {
        sendResponse({ clicked: false, reason: hard.detail });
        return false;
      }
      const button = findDownloadButton(message.preference);
      if (!button) {
        let reason = '详情页没有找到符合条件的下载按钮。';
        if (message.preference === 'pdf') {
          reason = '这篇文献没有可用的 PDF 下载按钮，可能只提供 CAJ。';
        } else if (message.preference === 'caj') {
          reason = '这篇文献没有可用的 CAJ 下载按钮，请尝试切换为 PDF 优先。';
        } else if (availableTypes().length === 0) {
          reason = '详情页没有找到可用的 PDF 或 CAJ 下载按钮。';
        }
        sendResponse({ clicked: false, reason });
        return false;
      }
      try {
        button.element.scrollIntoView({ block: 'center', inline: 'center' });
        // CNKI 的部分下载链接带 target="_blank"。这里已在专用详情标签页中，
        // 改为当前页打开，避免下载时又弹出额外标签页。
        const anchor = button.element.closest ? button.element.closest('a') : null;
        if (anchor) {
          anchor.setAttribute('target', '_self');
        }
        button.element.click();
        sendResponse({ clicked: true, type: button.type });
      } catch (error) {
        sendResponse({
          clicked: false,
          reason: '点击下载按钮失败：' + (error && error.message ? error.message : String(error))
        });
      }
      return false;
    }
    return false;
  }

  chrome.runtime.onMessage.addListener(onMessage);

  if (document.documentElement) {
    const observer = new MutationObserver(scheduleWakeCheck);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'aria-disabled', 'disabled']
    });
  }
  scheduleWakeCheck();
})();
