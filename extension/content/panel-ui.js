// 抖音页面内的整理入口：只在「我的收藏 / 收藏夹」相关页面右下角显示「整理收藏」按钮，
// 点击后在页面内展开右侧抽屉（iframe 加载扩展面板 sidepanel.html?embed=1）。
// 不读写抖音数据，只负责界面外壳与开关。
(() => {
  'use strict';

  if (window.top !== window) return; // 只在最顶层页面运行（面板 iframe 内不重复注入）
  if (window.__dyFoPanelUiInstalled) return;
  window.__dyFoPanelUiInstalled = true;

  const UI_CH = 'dy-fo-ui';
  const HOST_ID = 'dy-fo-panel-root';
  const READY_TIMEOUT_MS = 5000;

  const state = {
    open: false,
    ready: false,
    everOpened: false,
    readyTimer: 0,
    lastHref: ''
  };

  let host = null;
  let shadow = null;
  let fabWrap = null;
  let fab = null;
  let drawer = null;
  let frame = null;
  let fallback = null;

  function isFavoritePage() {
    try {
      // 本地调试页（127.0.0.1 / localhost）一并放行
      const host = location.hostname;
      if (host !== 'www.douyin.com' && host !== '127.0.0.1' && host !== 'localhost') return false;
      const path = String(location.pathname || '');
      const tab = String(new URLSearchParams(location.search).get('showTab') || '');
      if (/favorite|collection|collect/i.test(tab)) return true;
      if (/favorite|collection|collects/i.test(path)) return true;
      return false;
    } catch (err) {
      return false;
    }
  }

  const CSS = [
    ':host { all: initial; }',
    '*, *::before, *::after { box-sizing: border-box; }',
    '.fo-fab-wrap { position: fixed; right: 22px; bottom: 104px; z-index: 1; pointer-events: auto; transition: opacity .18s ease, transform .18s ease; }',
    '.fo-fab-wrap.hidden { opacity: 0; pointer-events: none; transform: translateY(10px); }',
    '.fo-fab { display: inline-flex; align-items: center; gap: 8px; height: 44px; padding: 0 17px 0 13px; border: 0; border-radius: 999px; cursor: pointer;',
    '  background: linear-gradient(135deg, #6366f1 0%, #4338ca 100%); color: #fff;',
    '  font: 600 13.5px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif; letter-spacing: .01em;',
    '  box-shadow: 0 8px 24px rgba(67, 56, 202, .38), 0 2px 6px rgba(15, 23, 42, .18); transition: transform .14s ease, box-shadow .14s ease; }',
    '.fo-fab:hover { transform: translateY(-1px); box-shadow: 0 10px 28px rgba(67, 56, 202, .46), 0 3px 8px rgba(15, 23, 42, .2); }',
    '.fo-fab:active { transform: translateY(0); }',
    '.fo-fab-ic { display: inline-flex; width: 19px; height: 19px; }',
    '.fo-fab-ic svg { width: 19px; height: 19px; display: block; }',
    '.fo-drawer { position: fixed; top: 0; right: 0; width: min(440px, 100vw); height: 100vh; height: 100dvh; background: #f4f5fb;',
    '  border-left: 1px solid rgba(15, 23, 42, .08); box-shadow: -14px 0 44px rgba(15, 23, 42, .2); pointer-events: auto; overflow: hidden;',
    '  transform: translateX(106%); visibility: hidden;',
    '  transition: transform .26s cubic-bezier(.22, .8, .3, 1), visibility 0s linear .26s; }',
    '.fo-drawer.open { transform: translateX(0); visibility: visible; transition: transform .26s cubic-bezier(.22, .8, .3, 1), visibility 0s linear 0s; }',
    '.fo-frame { width: 100%; height: 100%; border: 0; display: block; background: #f4f5fb; }',
    '.fo-fallback { position: absolute; inset: 0; display: none; flex-direction: column; align-items: center; justify-content: center; gap: 10px;',
    '  padding: 28px 26px; background: #f4f5fb; text-align: center; color: #334155;',
    '  font: 13px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif; }',
    '.fo-fallback.show { display: flex; }',
    '.fo-fb-title { font-size: 15px; font-weight: 700; color: #111827; }',
    '.fo-fb-desc { font-size: 12.5px; color: #64748b; max-width: 300px; }',
    '.fo-fb-actions { display: flex; align-items: center; gap: 8px; margin-top: 8px; }',
    '.fo-btn { height: 34px; padding: 0 14px; border-radius: 10px; border: 1px solid #d5dbe8; background: #fff; color: #111827; cursor: pointer;',
    '  font: 600 12.5px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif; }',
    '.fo-btn:hover { background: #f7f8fc; }',
    '.fo-btn-primary { border-color: #4f46e5; background: linear-gradient(180deg, #5b52ea, #4f46e5); color: #fff; box-shadow: 0 5px 14px rgba(79, 70, 229, .28); }',
    '.fo-btn-primary:hover { background: linear-gradient(180deg, #5148e0, #4338ca); }'
  ].join('\n');

  const HTML = [
    '<style>' + CSS + '</style>',
    '<div class="fo-fab-wrap hidden" id="fo-fab-wrap">',
    '  <button class="fo-fab" id="fo-fab" type="button" title="打开 AI 收藏整理面板">',
    '    <span class="fo-fab-ic" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h3.4l1.7 2h7.9a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M12 11.2v4.6M9.7 13.5h4.6"/></svg></span>',
    '    <span>整理收藏</span>',
    '  </button>',
    '</div>',
    '<aside class="fo-drawer" id="fo-drawer" aria-label="抖音收藏整理" aria-hidden="true">',
    '  <iframe class="fo-frame" id="fo-frame" title="抖音收藏整理" src="about:blank"></iframe>',
    '  <div class="fo-fallback" id="fo-fallback">',
    '    <div class="fo-fb-title">面板没能嵌入当前页面</div>',
    '    <div class="fo-fb-desc">可能是抖音页面的安全策略拦截了内嵌页面。可以改为在独立小窗口中打开，功能完全一样。</div>',
    '    <div class="fo-fb-actions">',
    '      <button type="button" class="fo-btn fo-btn-primary" id="fo-fb-open">在独立窗口打开</button>',
    '      <button type="button" class="fo-btn" id="fo-fb-close">关闭</button>',
    '    </div>',
    '  </div>',
    '</aside>'
  ].join('\n');

  function mount() {
    if (host) return;
    if (document.getElementById(HOST_ID)) return;
    host = document.createElement('div');
    host.id = HOST_ID;
    // 宿主本身不占位、不拦截页面点击；按钮与抽屉各自开启 pointer-events
    host.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483600;pointer-events:none;';
    try {
      shadow = host.attachShadow({ mode: 'open' });
    } catch (err) {
      return;
    }
    shadow.innerHTML = HTML;
    (document.documentElement || document.body).appendChild(host);
    fabWrap = shadow.getElementById('fo-fab-wrap');
    fab = shadow.getElementById('fo-fab');
    drawer = shadow.getElementById('fo-drawer');
    frame = shadow.getElementById('fo-frame');
    fallback = shadow.getElementById('fo-fallback');

    fab.addEventListener('click', () => {
      if (state.open) closePanel(); else openPanel();
    });
    shadow.getElementById('fo-fb-close').addEventListener('click', closePanel);
    shadow.getElementById('fo-fb-open').addEventListener('click', () => {
      try {
        chrome.runtime.sendMessage({ ch: UI_CH, type: 'open-window' }, () => {
          // 读取 lastError 防止控制台报未处理错误
          if (chrome.runtime && chrome.runtime.lastError) { /* ignore */ }
        });
      } catch (err) { /* ignore */ }
    });
  }

  function panelUrl() {
    return chrome.runtime.getURL('sidepanel.html') + '?embed=1';
  }

  function armReadyWatch() {
    if (state.ready) return;
    fallback.classList.remove('show');
    clearTimeout(state.readyTimer);
    state.readyTimer = setTimeout(() => {
      if (!state.ready && state.open) fallback.classList.add('show');
    }, READY_TIMEOUT_MS);
  }

  function markReady() {
    state.ready = true;
    clearTimeout(state.readyTimer);
    if (fallback) fallback.classList.remove('show');
  }

  function openPanel() {
    try {
      mount();
      if (!shadow) return;
      if (state.open) return;
      state.open = true;
      if (!state.everOpened) {
        state.everOpened = true;
        frame.src = panelUrl();
      }
      drawer.classList.add('open');
      drawer.setAttribute('aria-hidden', 'false');
      fabWrap.classList.add('hidden');
      armReadyWatch();
    } catch (err) {
      // 扩展更新后旧页面里的脚本可能失效，提示刷新即可
      state.open = false;
      if (fabWrap) {
        fabWrap.classList.remove('hidden');
      }
    }
  }

  function closePanel() {
    if (!state.open) return;
    state.open = false;
    clearTimeout(state.readyTimer);
    if (drawer) {
      drawer.classList.remove('open');
      drawer.setAttribute('aria-hidden', 'true');
    }
    if (fallback) fallback.classList.remove('show');
    if (fabWrap) fabWrap.classList.toggle('hidden', !isFavoritePage());
  }

  function refreshEntry() {
    try {
      mount();
      if (!fabWrap) return;
      if (!state.open) fabWrap.classList.toggle('hidden', !isFavoritePage());
    } catch (err) { /* ignore */ }
  }

  // 面板 iframe → 外层：关闭 / 就绪握手
  window.addEventListener('message', (event) => {
    const d = event.data;
    if (!d || d.ch !== UI_CH) return;
    if (!frame || event.source !== frame.contentWindow) return;
    if (d.type === 'ready') markReady();
    else if (d.type === 'close') closePanel();
  });

  // 页面内 Esc 关闭（焦点在 iframe 内时由面板自己处理并发送 close）
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.open) closePanel();
  }, true);

  // 扩展图标 / 背景脚本控制
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.ch !== UI_CH) return undefined;
    if (msg.type === 'ping') {
      sendResponse({ ok: true, fav: isFavoritePage(), open: state.open });
      return undefined;
    }
    if (msg.type === 'toggle') {
      if (state.open) closePanel(); else openPanel();
      sendResponse({ ok: true, open: state.open });
      return undefined;
    }
    if (msg.type === 'open') {
      openPanel();
      sendResponse({ ok: true, open: state.open });
      return undefined;
    }
    if (msg.type === 'close') {
      closePanel();
      sendResponse({ ok: true, open: state.open });
      return undefined;
    }
    return undefined;
  });

  // 抖音是单页应用：定时检查地址变化，在进入/离开收藏夹页面时显示或隐藏入口按钮
  function checkUrl() {
    const href = location.href;
    if (href === state.lastHref) return;
    state.lastHref = href;
    refreshEntry();
  }
  setInterval(checkUrl, 700);
  window.addEventListener('popstate', checkUrl);
  window.addEventListener('hashchange', checkUrl);

  mount();
  checkUrl();
  // 初始地址可能为空字符串以外的相同值：强制刷新一次按钮可见性
  refreshEntry();
})();
