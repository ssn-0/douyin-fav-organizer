// 点击工具栏图标：在抖音页面内切换整理面板；非抖音页面则打开抖音收藏页并自动展开面板。
// 面板由 content/panel-ui.js 在页面里以抽屉形式承载（不再使用浏览器侧边栏）。
const UI_CH = 'dy-fo-ui';
const FAVORITE_URL = 'https://www.douyin.com/user/self?showTab=favorite_collection';
const pendingOpen = new Map(); // tabId -> { at }

function isDouyinUrl(url) {
  return /^https:\/\/www\.douyin\.com\//.test(String(url || ''));
}

async function sendToTab(tabId, type) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { ch: UI_CH, type: type });
    return !!(res && res.ok);
  } catch (err) {
    return false;
  }
}

async function ensureUiScript(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId: tabId }, files: ['content/panel-ui.js'] });
    return true;
  } catch (err) {
    return false;
  }
}

function markPendingOpen(tabId) {
  pendingOpen.set(tabId, { at: Date.now() });
  setTimeout(() => {
    const p = pendingOpen.get(tabId);
    if (p && Date.now() - p.at >= 25000) pendingOpen.delete(tabId);
  }, 26000);
}

async function handleActionClick(tab) {
  if (tab && tab.id && isDouyinUrl(tab.url)) {
    if (await sendToTab(tab.id, 'toggle')) return;
    // 页面是在安装/更新扩展之前打开的：补注入页面入口脚本后再打开
    if (await ensureUiScript(tab.id)) {
      await new Promise((r) => setTimeout(r, 150));
      if (await sendToTab(tab.id, 'open')) return;
    }
    markPendingOpen(tab.id);
    return;
  }
  // 非抖音页面：打开「我的收藏」页，加载完成后展开面板
  try {
    const created = await chrome.tabs.create({ url: FAVORITE_URL });
    if (created && created.id) markPendingOpen(created.id);
  } catch (err) {
    // 忽略
  }
}

chrome.action.onClicked.addListener((tab) => {
  handleActionClick(tab).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  if (!pendingOpen.has(tabId)) return;
  if (!isDouyinUrl(tab && tab.url)) return;
  pendingOpen.delete(tabId);
  // 页面刚加载完时 content script 可能还没就绪，重试几次
  (async () => {
    for (let i = 0; i < 8; i++) {
      if (await sendToTab(tabId, 'open')) return;
      await new Promise((r) => setTimeout(r, 450));
    }
  })();
});

// 面板 iframe 被抖音页面安全策略拦截时的兜底：在独立小窗口中打开面板
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.ch !== UI_CH) return undefined;
  if (msg.type === 'open-window') {
    const url = chrome.runtime.getURL('sidepanel.html');
    try {
      chrome.windows.create({ url: url, type: 'popup', width: 470, height: 860 }, () => {
        const le = chrome.runtime.lastError ? chrome.runtime.lastError.message : '';
        sendResponse({ ok: !le, error: le || '' });
      });
      return true;
    } catch (err) {
      sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
      return undefined;
    }
  }
  return undefined;
});
