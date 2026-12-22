import { callOp } from './bridge.js';
import { sleep } from './util.js';
import { folderIdOf, folderNameOf, folderCountOf, normalizeVideo, findDuplicateGroups } from './store.js';

const PAGE_SIZE = 20;

function readDelay() {
  return sleep(850 + Math.random() * 550);
}

function fallbackDelay() {
  return sleep(450 + Math.random() * 350);
}

export function failReason(res) {
  if (!res) return '无响应';
  if (res.error === 'timeout') return '请求超时';
  if (res.error === 'network') return '网络错误或被拦截';
  if (res.error === 'bridge-timeout') return '页面桥接超时';
  if (res.error) return res.error;
  if (res.parseError) return '返回非 JSON（HTTP ' + res.httpStatus + '，可能未登录、触发验证或接口已变）';
  if (!res.json) return '空响应（HTTP ' + res.httpStatus + '）';
  const sc = res.json.status_code;
  if (sc !== undefined && sc !== null && sc !== 0) {
    return 'status_code=' + sc + (res.json.status_msg ? '（' + res.json.status_msg + '）' : '');
  }
  return '';
}

export function findFirstObjectArray(root, predicate, maxDepth) {
  const limit = maxDepth || 5;
  const queue = [{ v: root, d: 0 }];
  const seen = new Set();
  while (queue.length) {
    const cur = queue.shift();
    const v = cur.v;
    if (!v || typeof v !== 'object' || seen.has(v) || cur.d > limit) continue;
    seen.add(v);
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item && typeof item === 'object' && predicate(item)) return v;
      }
      continue;
    }
    for (const key of Object.keys(v)) queue.push({ v: v[key], d: cur.d + 1 });
  }
  return null;
}

export function pickFolderList(json) {
  if (!json || typeof json !== 'object') return null;
  const keys = ['collects_list', 'collect_list', 'folder_list'];
  for (const key of keys) {
    if (Array.isArray(json[key])) return json[key];
  }
  if (Array.isArray(json.data)) return json.data;
  if (json.data && typeof json.data === 'object') {
    for (const key of keys.concat(['list'])) {
      if (Array.isArray(json.data[key])) return json.data[key];
    }
  }
  return findFirstObjectArray(json, (x) => x.collects_id !== undefined || x.collects_name !== undefined);
}

export function extractAwemeList(json) {
  if (!json || typeof json !== 'object') return [];
  if (Array.isArray(json.aweme_list)) return json.aweme_list;
  for (const key of ['item_list', 'data', 'list']) {
    if (Array.isArray(json[key])) {
      if (!json[key].length || (json[key][0] && json[key][0].aweme_id !== undefined)) return json[key];
    }
  }
  const found = findFirstObjectArray(json, (x) => x.aweme_id !== undefined);
  return found || [];
}

function checkStop(stop) {
  if (stop && stop()) {
    const err = new Error('已停止扫描');
    err.stopped = true;
    throw err;
  }
}

async function fetchFolders({ stop, emit }) {
  const folders = [];
  const seen = new Set();
  let cursor = 0;
  let pages = 0;
  let bare = false;

  while (pages < 50) {
    checkStop(stop);
    let res;
    if (pages === 0) {
      res = await callOp('get_folders', { cursor: 0, count: 50 });
      const first = res.json ? pickFolderList(res.json) : null;
      if (!first) {
        emit('log', '收藏夹列表首次请求未取到数据（' + (failReason(res) || '无列表') + '），改用无分页参数重试');
        await fallbackDelay();
        res = await callOp('get_folders', { bare: true });
        bare = true;
      }
    } else {
      res = await callOp('get_folders', { cursor: cursor, count: 50 });
    }
    const json = res.json;
    const list = json ? pickFolderList(json) : null;
    if (!list) throw new Error('读取收藏夹列表失败：' + (failReason(res) || '返回中没有收藏夹数组'));

    pages += 1;
    for (const f of list) {
      if (!f || typeof f !== 'object') continue;
      const id = folderIdOf(f);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      folders.push({
        id: id,
        name: folderNameOf(f) || id,
        count: folderCountOf(f),
        itemType: f.item_type !== undefined ? f.item_type : null
      });
    }
    emit('status', '读取收藏夹列表：第 ' + pages + ' 页，共 ' + folders.length + ' 个');

    const hasMore = json.has_more === 1 || json.has_more === true;
    const next = json.cursor !== undefined ? json.cursor : (json.next_cursor !== undefined ? json.next_cursor : json.max_cursor);
    if (!hasMore || next === undefined || next === null || next === '' || String(next) === String(cursor) || bare) break;
    cursor = next;
    await readDelay();
  }
  return folders;
}

async function fetchFavorites({ stop, emit }) {
  const videos = [];
  const seen = new Set();
  let method = 'POST';
  let cursor = null;
  let pages = 0;
  let reachedEnd = false;

  while (pages < 1000) {
    checkStop(stop);
    let res = await callOp('get_favorites', { method: method, cursor: cursor, count: PAGE_SIZE });
    const hasKey = res.json && typeof res.json === 'object' && Object.prototype.hasOwnProperty.call(res.json, 'aweme_list');
    if (pages === 0 && method === 'POST' && (failReason(res) || !hasKey)) {
      emit('log', 'POST 读取全部收藏未成功（' + (failReason(res) || '返回中没有 aweme_list') + '），改用 GET 重试');
      await fallbackDelay();
      method = 'GET';
      res = await callOp('get_favorites', { method: 'GET', cursor: null, count: PAGE_SIZE });
    }
    const reason = failReason(res);
    if (reason || !res.json || typeof res.json !== 'object') {
      throw new Error('读取全部收藏失败（第 ' + (pages + 1) + ' 页）：' + (reason || '返回不是有效 JSON'));
    }
    const json = res.json;
    const list = extractAwemeList(json);
    for (const raw of list) {
      if (!raw || !raw.aweme_id) continue;
      const id = String(raw.aweme_id);
      if (seen.has(id)) continue;
      seen.add(id);
      videos.push(normalizeVideo(raw));
    }
    pages += 1;
    emit('status', '读取全部收藏：第 ' + pages + ' 页，累计 ' + videos.length + ' 条');

    const hasMore = json.has_more === 1 || json.has_more === true;
    if (!hasMore) {
      reachedEnd = true;
      break;
    }
    const next = json.cursor;
    if (next === undefined || next === null || next === '' || String(next) === String(cursor)) {
      throw new Error('全部收藏分页异常（第 ' + pages + ' 页）：has_more 为真但没有返回新的 cursor');
    }
    cursor = next;
    await readDelay();
  }
  return { videos: videos, pages: pages, reachedEnd: reachedEnd };
}

function buildFolderVariants(folder) {
  const list = [];
  const seen = new Set();
  const add = (name, paramsFn) => {
    const key = JSON.stringify(paramsFn(0));
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ name: name, params: paramsFn });
  };
  add('默认 cursor/count', (c) => ({ cursor: c, count: PAGE_SIZE }));
  if (folder.itemType !== null && folder.itemType !== undefined) {
    add('item_type=' + folder.itemType, (c) => ({ item_type: folder.itemType, cursor: c, count: PAGE_SIZE }));
  }
  add('item_type=1', (c) => ({ item_type: 1, cursor: c, count: PAGE_SIZE }));
  add('item_type=2', (c) => ({ item_type: 2, cursor: c, count: PAGE_SIZE }));
  add('max_cursor/counts', (c) => ({ max_cursor: c, counts: PAGE_SIZE }));
  add('仅 collects_id', () => ({}));
  return list;
}

async function fetchFolderMembers(folder, { stop, emit }) {
  const variants = buildFolderVariants(folder);
  let variant = variants[0];
  let cursor = 0;
  let pages = 0;
  let reachedEnd = false;
  const ids = [];
  const seen = new Set();
  let error = '';

  async function getPage(v, c) {
    return callOp('get_folder_items', { collectsId: folder.id, params: v.params(c) });
  }

  let res = await getPage(variant, 0);
  let json = res.json;
  let list = failReason(res) ? [] : extractAwemeList(json);

  // 有数量但首页为空或失败：只读尝试其它参数组合
  if (!stateStopped(stop) && folder.count > 0 && (failReason(res) || list.length === 0)) {
    for (let i = 1; i < variants.length; i++) {
      checkStop(stop);
      await fallbackDelay();
      const alt = variants[i];
      const altRes = await getPage(alt, 0);
      const altReason = failReason(altRes);
      const altList = altReason ? [] : extractAwemeList(altRes.json);
      if (!altReason && altList.length > 0) {
        variant = alt;
        res = altRes;
        json = altRes.json;
        list = altList;
        emit('log', '「' + folder.name + '」默认参数 0 条，改用「' + alt.name + '」读到 ' + altList.length + ' 条');
        break;
      }
    }
  }

  while (pages < 300) {
    checkStop(stop);
    const reason = failReason(res);
    if (reason || !json || typeof json !== 'object') {
      error = reason || '返回不是有效 JSON';
      break;
    }
    for (const raw of list) {
      if (!raw || !raw.aweme_id) continue;
      const id = String(raw.aweme_id);
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
    pages += 1;
    const hasMore = json.has_more === 1 || json.has_more === true;
    if (!hasMore) {
      reachedEnd = true;
      break;
    }
    const next = json.cursor !== undefined ? json.cursor : json.max_cursor;
    if (next === undefined || next === null || next === '' || String(next) === String(cursor)) {
      error = 'has_more 为真但没有返回新的 cursor';
      break;
    }
    cursor = next;
    await readDelay();
    checkStop(stop);
    res = await getPage(variant, cursor);
    json = res.json;
    list = failReason(res) ? [] : extractAwemeList(json);
  }

  const unreadable = folder.count > 0 && ids.length === 0;
  return { ids: ids, pages: pages, reachedEnd: reachedEnd, unreadable: unreadable, error: error };
}

function stateStopped(stop) {
  try { return !!(stop && stop()); } catch (err) { return false; }
}

export async function scanAll({ onEvent, stop }) {
  const emit = (type, text) => { if (onEvent) onEvent({ type: type, text: text }); };

  emit('status', '正在读取收藏夹列表…');
  const folders = await fetchFolders({ stop: stop, emit: emit });
  emit('log', '收藏夹列表：' + folders.length + ' 个');

  emit('status', '正在读取全部收藏（第 1 页）…');
  const fav = await fetchFavorites({ stop: stop, emit: emit });
  emit('log', '全部收藏：' + fav.videos.length + ' 条 / ' + fav.pages + ' 页');

  const members = {};
  let unreadableCount = 0;
  let consecutiveFailures = 0;
  for (let i = 0; i < folders.length; i++) {
    checkStop(stop);
    const folder = folders[i];
    emit('status', '读取收藏夹 ' + (i + 1) + '/' + folders.length + '：' + folder.name);
    const r = await fetchFolderMembers(folder, { stop: stop, emit: emit });
    members[folder.id] = r.ids;
    folder.readCount = r.ids.length;
    folder.unreadable = !!r.unreadable;
    if (r.unreadable) {
      unreadableCount += 1;
      folder.readError = r.error || '';
      emit('log', '「' + folder.name + '」显示有 ' + folder.count + ' 条但读不到内容' + (r.error ? '（' + r.error + '）' : '') + '，按锁定处理');
      if (r.error) consecutiveFailures += 1; else consecutiveFailures = 0;
      if (consecutiveFailures >= 4) {
        throw new Error('连续多个收藏夹读取失败，可能触发风控或登录失效，已停止扫描');
      }
    } else {
      consecutiveFailures = 0;
    }
    emit('log', '收藏夹 ' + (i + 1) + '/' + folders.length + '「' + folder.name + '」：' + r.ids.length + ' 条' + (r.reachedEnd ? '' : '（未到末尾）'));
    await sleep(300 + Math.random() * 350);
  }

  const allMember = new Set();
  for (const fid of Object.keys(members)) for (const id of members[fid]) allMember.add(id);
  const favoriteIds = new Set(fav.videos.map((v) => v.id));
  let inFolders = 0;
  for (const id of allMember) if (favoriteIds.has(id)) inFolders += 1;
  const unclassified = fav.videos.length - inFolders;
  const dupGroups = findDuplicateGroups(fav.videos);

  const dataset = {
    version: 1,
    scannedAt: new Date().toISOString(),
    folders: folders.map((f) => ({
      id: f.id,
      name: f.name,
      count: f.count,
      readCount: f.readCount || 0,
      unreadable: !!f.unreadable,
      itemType: f.itemType !== undefined ? f.itemType : null
    })),
    videos: fav.videos,
    members: members,
    duplicateGroups: dupGroups,
    stats: {
      favorites: fav.videos.length,
      folders: folders.length,
      inFoldersDistinct: inFolders,
      unclassified: unclassified,
      unreadableFolders: unreadableCount,
      duplicates: dupGroups.reduce((n, g) => n + g.length, 0)
    }
  };
  emit('status', '扫描完成：' + dataset.stats.favorites + ' 条收藏，' + dataset.stats.folders + ' 个收藏夹，未分类 ' + unclassified + ' 条');
  return dataset;
}
