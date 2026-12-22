// 隔离世界的转发脚本：只负责把侧边栏的请求转给页面主世界桥接，并把结果送回去。
(() => {
  'use strict';

  const CHANNEL = 'dy-fo';
  const pending = new Map();
  let seq = 0;

  if (window.top !== window) return;

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.ch !== CHANNEL || msg.dir !== 'req') return undefined;
    const id = msg.id || ('r' + (++seq) + '_' + Date.now());
    pending.set(id, sendResponse);
    try {
      window.postMessage({ ch: CHANNEL, dir: 'req', id: id, op: msg.op, params: msg.params || {} }, '*');
    } catch (err) {
      pending.delete(id);
      sendResponse({ httpStatus: 0, error: 'relay-post-failed' });
      return undefined;
    }
    setTimeout(() => {
      const cb = pending.get(id);
      if (cb) {
        pending.delete(id);
        cb({ httpStatus: 0, error: 'bridge-timeout' });
      }
    }, 45000);
    return true;
  });

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const d = event.data;
    if (!d || d.ch !== CHANNEL || d.dir !== 'res') return;
    const cb = pending.get(d.id);
    if (cb) {
      pending.delete(d.id);
      cb(d.res);
    }
  });
})();
