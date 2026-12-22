let seq = 0;

async function findDouyinTab() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: 'https://www.douyin.com/*' });
  } catch (err) {
    tabs = [];
  }
  if (!tabs || !tabs.length) {
    throw new Error('没有找到已打开的抖音网页版标签页。请先在浏览器打开 https://www.douyin.com 并登录，再重试。');
  }
  const sorted = tabs.slice().sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0));
  return sorted[0];
}

export async function callOp(op, params) {
  const tab = await findDouyinTab();
  const id = 'r' + (++seq) + '_' + Date.now().toString(36);
  let res;
  try {
    res = await chrome.tabs.sendMessage(tab.id, { ch: 'dy-fo', dir: 'req', id: id, op: op, params: params || {} });
  } catch (err) {
    throw new Error('无法连接抖音页面：请刷新已打开的抖音标签页（安装/更新扩展后需要刷新一次），再重试。');
  }
  if (!res) throw new Error('抖音页面没有响应：请刷新标签页后重试。');
  if (res.error === 'bridge-timeout') throw new Error('抖音页面响应超时：请刷新标签页后重试。');
  return res;
}
