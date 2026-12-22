import { callOp } from './bridge.js';
import { sleep, uid, normKey } from './util.js';
import { folderCountOf, folderIdOf, folderNameOf, membershipMap, originFolderOf } from './store.js';
import { failReason, pickFolderList, extractAwemeList } from './scanner.js';

function writeOk(res) {
  if (!res || res.error || res.parseError || !res.json || typeof res.json !== 'object') return false;
  const sc = res.json.status_code;
  return sc === undefined || sc === null || sc === 0;
}

function shortRaw(res) {
  if (!res) return '';
  return String(res.rawPrefix || '').replace(/\s+/g, ' ').slice(0, 90);
}

// 抖音收藏夹名称上限为 15 个字符（按字符数，不是字节）；新建前统一规整，避免因名称过长被平台拒绝。
function limitFolderName(name) {
  const clean = String(name == null ? '' : name).replace(/[\r\n\t]+/g, ' ').trim();
  return Array.from(clean).slice(0, 15).join('');
}

export function buildExecutionPlan({ dataset, assignments, candidateIds, settings }) {
  const videos = new Map(((dataset && dataset.videos) || []).map((v) => [v.id, v]));
  const byVideo = membershipMap(dataset);
  const existingByKey = new Map(((dataset && dataset.folders) || []).map((f) => [normKey(f.name), f]));
  const folderNameById = new Map(((dataset && dataset.folders) || []).map((f) => [String(f.id), f.name]));
  const groupsMap = new Map();
  const uncollectItems = [];
  let skippedReview = 0;
  let skippedOther = 0;
  let skippedByLimit = 0;
  let skippedSame = 0;
  const limit = settings && Number(settings.runLimit) > 0 ? Math.floor(Number(settings.runLimit)) : 0;
  let taken = 0;

  for (const vid of Object.keys(assignments || {})) {
    const a = assignments[vid];
    if (!a || a.moved) continue;
    if (candidateIds && !candidateIds.has(vid)) continue;
    const v = videos.get(vid);
    if (!v) continue;
    // 明确标记为「取消收藏」的条目：不移动，单独进入取消收藏队列（同样受试跑上限约束）
    if (a.status === 'uncollect') {
      if (limit > 0 && taken >= limit) {
        skippedByLimit += 1;
        continue;
      }
      taken += 1;
      uncollectItems.push({
        videoId: vid,
        title: v.title,
        isImage: !!v.isImage,
        itemType: v.isImage ? 1 : 2
      });
      continue;
    }
    const executable = !!a.folder && ['auto', 'rule', 'manual'].includes(a.status);
    if (!executable) {
      if (a.folder && a.status === 'review') skippedReview += 1;
      else if (a.status === 'skipped') skippedOther += 1;
      continue;
    }
    const rawName = limitFolderName(a.folder);
    if (!rawName) continue;
    const key = normKey(rawName);
    // 视频当前已在目标收藏夹里（勾选旧收藏夹重新归类后，模型认为原夹就合适）：跳过，不重复移动
    const currentNames = (byVideo.get(vid) || [])
      .map((fid) => folderNameById.get(String(fid)) || '')
      .filter(Boolean);
    if (currentNames.some((n) => normKey(n) === key)) {
      skippedSame += 1;
      continue;
    }
    if (limit > 0 && taken >= limit) {
      skippedByLimit += 1;
      continue;
    }
    taken += 1;
    if (!groupsMap.has(key)) {
      const ex = existingByKey.get(key) || null;
      groupsMap.set(key, {
        folderName: ex ? ex.name : rawName,
        existingId: ex ? ex.id : null,
        isNew: !ex,
        items: []
      });
    }
    const g = groupsMap.get(key);
    g.items.push({
      videoId: vid,
      title: v.title,
      isImage: !!v.isImage,
      itemType: v.isImage ? 1 : 2,
      fromFolderId: originFolderOf(vid, byVideo, settings || { sourceFolderIds: [] })
    });
  }

  const groups = Array.from(groupsMap.values()).filter((g) => g.items.length > 0);
  return {
    groups: groups,
    totalItems: groups.reduce((n, g) => n + g.items.length, 0),
    uncollectItems: uncollectItems,
    uncollectCount: uncollectItems.length,
    newFolderNames: groups.filter((g) => g.isNew).map((g) => g.folderName),
    skippedReview: skippedReview,
    skippedOther: skippedOther,
    skippedByLimit: skippedByLimit,
    skippedSame: skippedSame,
    limit: limit
  };
}

async function readAllFolderIds(folderId) {
  const variants = [
    (c) => ({ cursor: c, count: 20 }),
    (c) => ({ item_type: 1, cursor: c, count: 20 }),
    (c) => ({ item_type: 2, cursor: c, count: 20 }),
    (c) => ({ max_cursor: c, counts: 20 }),
    () => ({})
  ];
  let variant = variants[0];
  let cursor = 0;
  let pages = 0;
  let error = '';
  const ids = new Set();

  let res = await callOp('get_folder_items', { collectsId: folderId, params: variant(0) });
  if (failReason(res) || extractAwemeList(res.json).length === 0) {
    for (let i = 1; i < variants.length; i++) {
      await sleep(350 + Math.random() * 300);
      const altRes = await callOp('get_folder_items', { collectsId: folderId, params: variants[i](0) });
      if (failReason(altRes)) continue;
      if (extractAwemeList(altRes.json).length > 0) {
        variant = variants[i];
        res = altRes;
        break;
      }
    }
  }

  while (pages < 300) {
    const reason = failReason(res);
    if (reason || !res.json || typeof res.json !== 'object') {
      error = reason || '返回不是有效 JSON';
      break;
    }
    const json = res.json;
    for (const raw of extractAwemeList(json)) {
      if (raw && raw.aweme_id !== undefined && raw.aweme_id !== null) ids.add(String(raw.aweme_id));
    }
    pages += 1;
    const hasMore = json.has_more === 1 || json.has_more === true;
    if (!hasMore) break;
    const next = json.cursor !== undefined ? json.cursor : json.max_cursor;
    if (next === undefined || next === null || next === '' || String(next) === String(cursor)) {
      error = 'has_more 为真但没有返回新的 cursor';
      break;
    }
    cursor = next;
    await sleep(650 + Math.random() * 450);
    res = await callOp('get_folder_items', { collectsId: folderId, params: variant(cursor) });
  }
  return { ids: ids, error: error, pages: pages };
}

export async function executePlan({ groups, existingFolders, batchSize = 8, onProgress, shouldStop, onCheckpoint, uncollectItems = [] }) {
  const emit = (status, log) => { if (onProgress) onProgress({ status: status || '', log: log || '' }); };
  const checkpoint = () => { if (onCheckpoint) { try { onCheckpoint(batch); } catch (err) { /* ignore */ } } };

  const batch = {
    id: 'b' + uid(),
    createdAt: new Date().toISOString(),
    finishedAt: null,
    status: 'running',
    createdFolders: [],
    groups: groups.map((g) => ({ folderName: g.folderName, folderId: g.existingId || null, created: false, itemCount: g.items.length })),
    items: [],
    uncollect: [],
    verify: {}
  };
  const knownFolders = (existingFolders || []).map((f) => ({ id: f.id, name: f.name }));

  async function ensureFolderId(group, groupIndex) {
    if (group.existingId) {
      const known = knownFolders.find((f) => f.id === group.existingId);
      const name = known ? known.name : group.folderName;
      batch.groups[groupIndex].folderId = group.existingId;
      batch.groups[groupIndex].folderName = name;
      return { id: group.existingId, name: name, created: false };
    }
    const existing = knownFolders.find((f) => normKey(f.name) === normKey(group.folderName));
    if (existing) {
      batch.groups[groupIndex].folderId = existing.id;
      batch.groups[groupIndex].folderName = existing.name;
      return { id: existing.id, name: existing.name, created: false };
    }
    emit('创建收藏夹「' + group.folderName + '」…', '');
    const res = await callOp('create_folder', { name: group.folderName, secret: 1 });
    if (!writeOk(res)) {
      throw new Error('创建收藏夹「' + group.folderName + '」失败：' + (failReason(res) || ('返回异常：' + shortRaw(res))));
    }
    // 新建成功时接口会返回 collects_info（含新收藏夹 ID），作为回读列表的兜底
    let createdInfo = null;
    const info = res.json && res.json.collects_info;
    if (info && typeof info === 'object') {
      const rawId = info.collects_id_str !== undefined && info.collects_id_str !== null && info.collects_id_str !== '' ? info.collects_id_str : info.collects_id;
      const cid = rawId !== undefined && rawId !== null && rawId !== '' ? String(rawId) : '';
      const cname = String(info.collects_name || group.folderName).trim() || group.folderName;
      if (cid) createdInfo = { id: cid, name: cname };
    }
    await sleep(1100 + Math.random() * 700);
    let listRes = null;
    let list = null;
    try {
      listRes = await callOp('get_folders', { cursor: 0, count: 50 });
      list = listRes.json ? pickFolderList(listRes.json) : null;
    } catch (err) {
      listRes = null;
      list = null;
    }
    if (!list && !createdInfo) {
      throw new Error('创建后回读收藏夹列表失败：' + (listRes ? (failReason(listRes) || '返回中没有列表') : '页面无响应'));
    }
    let found = null;
    if (list) {
      for (const f of list) {
        const fid = folderIdOf(f);
        if (!fid) continue;
        const fname = folderNameOf(f);
        if (normKey(fname) === normKey(group.folderName) || (createdInfo && normKey(fname) === normKey(createdInfo.name))) {
          found = { id: fid, name: fname };
          break;
        }
      }
    }
    if (!found && createdInfo) found = createdInfo;
    if (!found || !found.id) throw new Error('收藏夹「' + group.folderName + '」创建后未在列表中找到（名称可能被平台调整）');
    knownFolders.push(found);
    batch.createdFolders.push(found);
    batch.groups[groupIndex].folderId = found.id;
    batch.groups[groupIndex].folderName = found.name;
    batch.groups[groupIndex].created = true;
    emit('', '已创建私密收藏夹「' + found.name + '」');
    checkpoint();
    return { id: found.id, name: found.name, created: true };
  }

  let aborted = false;
  for (let gi = 0; gi < groups.length && !aborted; gi++) {
    const group = groups[gi];
    if (shouldStop && shouldStop()) { aborted = true; break; }
    let target;
    try {
      target = await ensureFolderId(group, gi);
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      emit('', '✗ ' + msg);
      for (const it of group.items) {
        batch.items.push({
          videoId: it.videoId, title: it.title, itemType: it.itemType, fromFolderId: it.fromFolderId || null,
          toFolderId: null, toFolderName: group.folderName, ok: false, error: msg
        });
      }
      aborted = true;
      checkpoint();
      break;
    }

    for (const itemType of [2, 1]) {
      const list = group.items.filter((it) => it.itemType === itemType);
      for (let i = 0; i < list.length && !aborted; i += batchSize) {
        if (shouldStop && shouldStop()) { aborted = true; break; }
        const chunk = list.slice(i, i + batchSize);
        emit('移动「' + target.name + '」：' + Math.min(i + chunk.length, list.length) + '/' + list.length, '');
        let okFlag = false;
        let errMsg = '';
        try {
          const res = await callOp('move_items', {
            ids: chunk.map((c) => c.videoId),
            itemType: itemType,
            toCollectsId: target.id
          });
          okFlag = writeOk(res);
          if (!okFlag) errMsg = failReason(res) || ('返回异常：' + shortRaw(res));
        } catch (err) {
          errMsg = err && err.message ? err.message : String(err);
        }
        for (const c of chunk) {
          batch.items.push({
            videoId: c.videoId, title: c.title, itemType: c.itemType, fromFolderId: c.fromFolderId || null,
            toFolderId: target.id, toFolderName: target.name, ok: okFlag, error: okFlag ? '' : errMsg
          });
        }
        checkpoint();
        if (!okFlag) {
          emit('', '✗ 移动 ' + chunk.length + ' 条到「' + target.name + '」失败：' + errMsg + '；已停止后续移动');
          aborted = true;
          break;
        }
        emit('', '已提交移动 ' + chunk.length + ' 条到「' + target.name + '」');
        if (i + batchSize < list.length) await sleep(2200 + Math.random() * 1800);
      }
      if (aborted) break;
    }
    if (!aborted) await sleep(900 + Math.random() * 600);
  }

  // 取消收藏（移出收藏）：移动全部正常完成后才执行；每批最多 20 条，失败即停止。
  // 注意：取消收藏不可撤销（不同于收藏夹移动），且会同时从所在收藏夹移出。
  const uncollectList = Array.isArray(uncollectItems) ? uncollectItems : [];
  if (!aborted && uncollectList.length && !(shouldStop && shouldStop())) {
    const U_BATCH = 20;
    for (let i = 0; i < uncollectList.length && !aborted; i += U_BATCH) {
      if (shouldStop && shouldStop()) { aborted = true; break; }
      const chunk = uncollectList.slice(i, i + U_BATCH);
      emit('取消收藏（移出收藏）：' + Math.min(i + chunk.length, uncollectList.length) + '/' + uncollectList.length, '');
      let okFlag = false;
      let errMsg = '';
      const failSet = new Set();
      try {
        const res = await callOp('uncollect_items', { ids: chunk.map((c) => c.videoId) });
        okFlag = writeOk(res);
        if (!okFlag) {
          errMsg = failReason(res) || ('返回异常：' + shortRaw(res));
        } else {
          const j = res.json || {};
          const failArr = Array.isArray(j.fail_items) ? j.fail_items : (Array.isArray(j.delete_fail_items) ? j.delete_fail_items : []);
          for (const x of failArr) {
            const fid = x && typeof x === 'object' ? String(x.item_id || x.aweme_id || '') : String(x || '');
            if (fid) failSet.add(fid);
          }
        }
      } catch (err) {
        errMsg = err && err.message ? err.message : String(err);
      }
      for (const c of chunk) {
        const itemOk = okFlag && !failSet.has(String(c.videoId));
        batch.uncollect.push({
          videoId: c.videoId, title: c.title, itemType: c.itemType, ok: itemOk,
          error: itemOk ? '' : (okFlag ? '平台未确认取消（可能已失效）' : errMsg)
        });
      }
      checkpoint();
      if (!okFlag) {
        emit('', '✗ 取消收藏 ' + chunk.length + ' 条失败：' + errMsg + '；已停止后续取消收藏');
        aborted = true;
        break;
      }
      emit('', '已取消收藏 ' + chunk.length + ' 条' + (failSet.size ? '（其中 ' + failSet.size + ' 条平台未确认）' : ''));
      if (i + U_BATCH < uncollectList.length) await sleep(1400 + Math.random() * 900);
    }
  }

  // 回读目标收藏夹，校验移动是否真的生效
  const touched = new Map();
  for (const it of batch.items) {
    if (!it.ok || !it.toFolderId) continue;
    if (!touched.has(it.toFolderId)) touched.set(it.toFolderId, { name: it.toFolderName, ids: [] });
    touched.get(it.toFolderId).ids.push(it.videoId);
  }
  if (touched.size && !(shouldStop && shouldStop())) {
    emit('回读目标收藏夹校验移动结果…', '');
    for (const entry of touched.entries()) {
      const fid = entry[0];
      const info = entry[1];
      if (shouldStop && shouldStop()) break;
      const r = await readAllFolderIds(fid);
      const missing = info.ids.filter((id) => !r.ids.has(id));
      batch.verify[fid] = {
        folderName: info.name,
        ok: missing.length === 0 && !r.error,
        missing: missing,
        scanned: r.ids.size,
        error: r.error || ''
      };
      if (missing.length) {
        for (const it of batch.items) {
          if (it.ok && it.toFolderId === fid && missing.indexOf(it.videoId) >= 0) {
            it.ok = false;
            it.error = '回读校验：目标收藏夹中未找到';
          }
        }
      }
      if (r.error) emit('', '回读「' + info.name + '」时出错：' + r.error);
      checkpoint();
      await sleep(650 + Math.random() * 450);
    }
  }

  const okCount = batch.items.filter((i) => i.ok).length;
  const failCount = batch.items.filter((i) => !i.ok).length;
  const ucOkCount = batch.uncollect.filter((i) => i.ok).length;
  const ucFailCount = batch.uncollect.filter((i) => !i.ok).length;
  const verifyBad = Object.keys(batch.verify).some((k) => !batch.verify[k].ok);
  batch.finishedAt = new Date().toISOString();
  batch.status = aborted ? ((okCount + failCount + ucOkCount + ucFailCount) > 0 ? 'partial' : 'stopped') : ((failCount > 0 || ucFailCount > 0 || verifyBad) ? 'partial' : 'done');
  emit('', '执行结束：成功 ' + okCount + ' 条，失败/未确认 ' + failCount + ' 条'
    + (uncollectList.length ? '；取消收藏成功 ' + ucOkCount + ' 条，失败/未确认 ' + ucFailCount + ' 条（计划 ' + uncollectList.length + ' 条）' : '')
    + (aborted ? '（已中止）' : '') + (verifyBad ? '（部分回读校验未通过）' : ''));
  emit('done', '');
  checkpoint();
  return batch;
}

export function eligibleUndoItems(batch) {
  const undone = new Set();
  if (batch && batch.undo && Array.isArray(batch.undo.items)) {
    for (const u of batch.undo.items) if (u.ok) undone.add(u.videoId);
  }
  return (batch && Array.isArray(batch.items) ? batch.items : []).filter((it) => it.ok && it.fromFolderId && !undone.has(it.videoId));
}

export async function undoBatch({ batch, batchSize = 8, onProgress, shouldStop }) {
  const emit = (status, log) => { if (onProgress) onProgress({ status: status || '', log: log || '' }); };
  const items = eligibleUndoItems(batch);
  const undoItems = batch.undo && Array.isArray(batch.undo.items) ? batch.undo.items : [];
  const groups = new Map();
  for (const it of items) {
    const itemType = it.itemType === 1 ? 1 : 2;
    const key = it.fromFolderId + '|' + itemType;
    if (!groups.has(key)) groups.set(key, { fromFolderId: it.fromFolderId, itemType: itemType, items: [] });
    groups.get(key).items.push(it);
  }
  let aborted = false;
  for (const g of groups.values()) {
    for (let i = 0; i < g.items.length && !aborted; i += batchSize) {
      if (shouldStop && shouldStop()) { aborted = true; break; }
      const chunk = g.items.slice(i, i + batchSize);
      emit('撤销：移回原收藏夹 ' + Math.min(i + chunk.length, g.items.length) + '/' + g.items.length, '');
      let okFlag = false;
      let errMsg = '';
      try {
        const res = await callOp('move_items', {
          ids: chunk.map((c) => c.videoId),
          itemType: g.itemType,
          toCollectsId: g.fromFolderId
        });
        okFlag = writeOk(res);
        if (!okFlag) errMsg = failReason(res) || ('返回异常：' + shortRaw(res));
      } catch (err) {
        errMsg = err && err.message ? err.message : String(err);
      }
      for (const c of chunk) {
        undoItems.push({ videoId: c.videoId, ok: okFlag, error: okFlag ? '' : errMsg, at: new Date().toISOString() });
      }
      if (!okFlag) {
        emit('', '✗ 撤销失败：' + errMsg + '；已停止后续撤销');
        aborted = true;
        break;
      }
      emit('', '已提交撤销 ' + chunk.length + ' 条，移回原收藏夹');
      if (i + batchSize < g.items.length) await sleep(2200 + Math.random() * 1800);
    }
    if (aborted) break;
  }
  batch.undo = { at: new Date().toISOString(), aborted: aborted, items: undoItems };
  emit('', '撤销结束：成功 ' + undoItems.filter((u) => u.ok).length + ' 条' + (aborted ? '（已中止）' : ''));
  emit('done', '');
  return batch.undo;
}

// ---------- 清理空收藏夹 ----------

// 可删除的空收藏夹：扫描/刷新到的数量为 0，且不是“显示有内容却读不到”的异常夹。
// 数量未知（缺字段）不算空，避免误删；扩展本次执行中新建的收藏夹（created）本地数量还没回填，也不算空。
export function isDeletableEmptyFolder(folder) {
  if (!folder || !folder.id || folder.unreadable || folder.created) return false;
  const n = Number(folder.count);
  return isFinite(n) && n === 0;
}

// 回读全部收藏夹（最多 maxPages 页），返回 id -> 收藏夹 对象 的 Map
async function readAllFolders(maxPages) {
  const map = new Map();
  let cursor = 0;
  let pages = 0;
  let error = '';
  while (pages < (maxPages || 8)) {
    const res = await callOp('get_folders', { cursor: cursor, count: 50 });
    if (failReason(res) || !res.json || typeof res.json !== 'object') {
      error = failReason(res) || '返回不是有效 JSON';
      break;
    }
    const list = pickFolderList(res.json) || [];
    for (const f of list) {
      const id = folderIdOf(f);
      if (id && !map.has(id)) map.set(id, f);
    }
    pages += 1;
    const hasMore = res.json.has_more === 1 || res.json.has_more === true;
    if (!hasMore) break;
    const next = res.json.cursor !== undefined ? res.json.cursor : res.json.max_cursor;
    if (next === undefined || next === null || next === '' || String(next) === String(cursor)) {
      error = 'has_more 为真但没有返回新的 cursor';
      break;
    }
    cursor = next;
    await sleep(550 + Math.random() * 300);
  }
  return { map: map, error: error, pages: pages };
}

// 删除空收藏夹：删除前先回读确认确实为空；逐个限速删除；成功后回读校验。
// 非空 / 已不存在 / 删除失败的夹会被跳过并记录原因，不会调用删除接口。
// 注意：删除收藏夹不可恢复，本函数不做重试（同 executePlan：失败即停止，避免重复请求）。
export async function removeEmptyFolders({ targets, onProgress } = {}) {
  const emit = (status, log) => { if (onProgress) onProgress({ status: status || '', log: log || '' }); };
  const result = { at: '', deleted: [], skipped: [], failed: [], verifyOk: true, verifyError: '' };
  const list = (Array.isArray(targets) ? targets : [])
    .filter((t) => t && t.id)
    .map((t) => ({ id: String(t.id), name: String(t.name || '').trim() || ('收藏夹 ' + t.id) }));
  if (!list.length) {
    result.at = new Date().toISOString();
    return result;
  }

  emit('正在回读最新收藏夹列表，确认这些收藏夹确实为空…', '');
  let live = null;
  let liveError = '';
  try {
    live = await readAllFolders(8);
    liveError = live.error;
  } catch (err) {
    live = null;
    liveError = err && err.message ? err.message : String(err);
  }
  if (!live || liveError) {
    const reason = '回读收藏夹列表失败：' + (liveError || '页面无响应');
    for (const t of list) result.failed.push({ id: t.id, name: t.name, error: reason });
    result.verifyOk = false;
    result.verifyError = reason;
    result.at = new Date().toISOString();
    emit('', '✗ ' + reason + '；已停止，未删除任何收藏夹');
    emit('done', '');
    return result;
  }

  const toDelete = [];
  for (const t of list) {
    const lf = live.map.get(t.id);
    if (!lf) {
      result.skipped.push({ id: t.id, name: t.name, reason: '收藏夹已不存在（可能已被删除）' });
      continue;
    }
    const count = folderCountOf(lf);
    if (count > 0) {
      result.skipped.push({ id: t.id, name: t.name, reason: '已不为空（现有 ' + count + ' 条），已跳过', count: count });
      continue;
    }
    toDelete.push({ id: t.id, name: folderNameOf(lf) || t.name });
  }

  for (let i = 0; i < toDelete.length; i++) {
    const t = toDelete[i];
    emit('删除空收藏夹 ' + (i + 1) + '/' + toDelete.length + '：' + t.name, '');
    let ok = false;
    let errMsg = '';
    try {
      const res = await callOp('delete_folder', { collectsId: t.id });
      ok = writeOk(res);
      if (!ok) errMsg = failReason(res) || ('返回异常：' + shortRaw(res));
    } catch (err) {
      errMsg = err && err.message ? err.message : String(err);
    }
    if (ok) {
      result.deleted.push({ id: t.id, name: t.name });
      emit('', '已删除空收藏夹「' + t.name + '」');
    } else {
      result.failed.push({ id: t.id, name: t.name, error: errMsg });
      emit('', '✗ 删除「' + t.name + '」失败：' + errMsg + '；已停止后续删除');
      for (let j = i + 1; j < toDelete.length; j++) {
        result.skipped.push({ id: toDelete[j].id, name: toDelete[j].name, reason: '前面的删除失败，已停止，未尝试' });
      }
      break;
    }
    if (i + 1 < toDelete.length) await sleep(1300 + Math.random() * 700);
  }

  if (result.deleted.length) {
    emit('回读收藏夹列表，校验删除结果…', '');
    await sleep(650 + Math.random() * 350);
    try {
      const after = await readAllFolders(8);
      if (!after.map.size) {
        result.verifyOk = false;
        result.verifyError = after.error || '回读返回中没有收藏夹列表';
      } else {
        // 回读时如果发现跳过项数量与之前不同（例如刚才非空的夹已被清空），顺带更新数量
        for (const sk of result.skipped) {
          if (!sk || !sk.id) continue;
          const cur = after.map.get(String(sk.id));
          if (cur) { const c = folderCountOf(cur); if (Number.isFinite(c)) sk.count = c; }
        }
        const remaining = result.deleted.filter((d) => after.map.has(String(d.id)));
        if (remaining.length) {
          result.verifyOk = false;
          result.verifyError = '回读时仍能看到：' + remaining.map((d) => d.name).join('、');
          emit('', '✗ 回读校验：以下收藏夹删除后仍存在：' + remaining.map((d) => d.name).join('、'));
        } else {
          emit('', '回读校验通过：' + result.deleted.length + ' 个空收藏夹已删除');
        }
      }
    } catch (err) {
      result.verifyOk = false;
      result.verifyError = err && err.message ? err.message : String(err);
    }
  }

  result.at = new Date().toISOString();
  emit('', '清理结束：删除成功 ' + result.deleted.length + ' 个，跳过 ' + result.skipped.length + ' 个，失败 ' + result.failed.length + ' 个' + (result.verifyOk ? '' : '（回读校验未通过）'));
  emit('done', '');
  return result;
}
