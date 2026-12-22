// 运行在抖音网页主世界（manifest: world=MAIN）。
// 只用同源 XHR 调用固定的几个抖音网页接口；同源请求会经过页面自身的签名层（a_bogus 等）。
// 不接收任意 URL，只接受白名单操作，避免被页面脚本当成通用请求代理。
(() => {
  'use strict';

  if (window.top !== window) return;
  if (window.__dyFavOrganizerBridge) return;
  window.__dyFavOrganizerBridge = true;

  const CHANNEL = 'dy-fo';
  const TIMEOUT_MS = 25000;

  function buildUrl(path, params) {
    const q = new URLSearchParams({ device_platform: 'webapp', aid: '6383', channel: 'channel_pc_web' });
    const src = params && typeof params === 'object' ? params : {};
    for (const key of Object.keys(src)) {
      const val = src[key];
      if (val === undefined || val === null) continue;
      if (Array.isArray(val)) {
        // 数组参数输出为重复键：item_ids=1&item_ids=2
        for (const item of val) {
          if (item !== undefined && item !== null && item !== '') q.append(key, String(item));
        }
      } else {
        q.set(key, String(val));
      }
    }
    return path + '?' + q.toString();
  }

  function xhr(method, path, body, contentType) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (out) => {
        if (done) return;
        done = true;
        out.path = String(path).split('?')[0];
        resolve(out);
      };
      try {
        const x = new XMLHttpRequest();
        x.open(method, path, true);
        x.withCredentials = true;
        x.timeout = TIMEOUT_MS;
        if (body !== undefined) x.setRequestHeader('Content-Type', contentType || 'application/json');
        x.onload = () => {
          let json = null;
          let parseError = null;
          try { json = JSON.parse(x.responseText); } catch (err) { parseError = err.message; }
          finish({ httpStatus: x.status, json: json, parseError: parseError, rawPrefix: String(x.responseText || '').slice(0, 160) });
        };
        x.onerror = () => finish({ httpStatus: 0, error: 'network' });
        x.ontimeout = () => finish({ httpStatus: 0, error: 'timeout' });
        x.onabort = () => finish({ httpStatus: 0, error: 'aborted' });
        x.send(body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : null);
      } catch (err) {
        finish({ httpStatus: 0, error: 'exception: ' + (err && err.message ? err.message : String(err)) });
      }
    });
  }

  function toInt(value, fallback, min, max) {
    const n = Number(value);
    if (!isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(n)));
  }

  function toIdString(value) {
    if (value === undefined || value === null) return '';
    const s = String(value).trim();
    return /^[0-9A-Za-z_-]{1,40}$/.test(s) ? s : '';
  }

  function filterParams(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    const allow = ['cursor', 'count', 'max_cursor', 'counts', 'item_type'];
    for (const key of allow) {
      const v = raw[key];
      if (v === undefined || v === null || v === '') continue;
      if (key === 'cursor' || key === 'max_cursor') {
        const s = String(v);
        if (/^-?[0-9]{0,20}$/.test(s)) out[key] = s;
      } else {
        const n = Number(v);
        if (isFinite(n)) out[key] = Math.floor(n);
      }
    }
    return out;
  }

  const ops = {
    ping() {
      return Promise.resolve({ ok: true, href: location.href, title: document.title, version: 1 });
    },

    get_folders(p) {
      const params = p && p.bare ? {} : { cursor: toInt(p && p.cursor, 0, 0, 1e12), count: toInt(p && p.count, 50, 1, 50) };
      return xhr('GET', buildUrl('/aweme/v1/web/collects/list/', params));
    },

    get_favorites(p) {
      const count = toInt(p && p.count, 20, 1, 30);
      const method = p && p.method === 'GET' ? 'GET' : 'POST';
      const hasCursor = p && p.cursor !== undefined && p.cursor !== null && p.cursor !== '';
      // 注意：listcollection 的分页游标必须同时放进 URL 查询参数（与探针一致）。
      // 若只放在 POST body 里，第二页会重复返回第一页的 cursor，导致分页失败。
      const params = { publish_video_strategy_type: 2, count: count };
      if (hasCursor) params.cursor = p.cursor;
      const url = buildUrl('/aweme/v1/web/aweme/listcollection/', params);
      if (method === 'POST') {
        const body = { count: count };
        if (hasCursor) body.cursor = p.cursor;
        return xhr('POST', url, body);
      }
      return xhr('GET', url);
    },

    get_folder_items(p) {
      const collectsId = toIdString(p && p.collectsId);
      if (!collectsId) return Promise.resolve({ httpStatus: 0, error: 'invalid collectsId' });
      const params = Object.assign({ collects_id: collectsId }, filterParams(p && p.params));
      return xhr('GET', buildUrl('/aweme/v1/web/collects/video/list/', params));
    },

    create_folder(p) {
      const rawName = String((p && p.name) || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
      const name = Array.from(rawName).slice(0, 15).join('');
      if (!name) return Promise.resolve({ httpStatus: 0, error: 'invalid folder name' });
      const secret = p && Number(p.secret) === 0 ? 0 : 1;
      // 与抖音网页一致：参数放在 URL 查询串里（不是 JSON body），POST 空请求体；
      // 该接口网页端会单独携带 version_code=230000 / version_name=23.0.0，缺少或参数放错位置会返回 status_code=5（参数不合法）。
      const params = {
        version_code: '230000',
        version_name: '23.0.0',
        action: 1,
        collects_name: name,
        secret: secret
      };
      return xhr('POST', buildUrl('/aweme/v1/web/collects/maintain/', params));
    },

    delete_folder(p) {
      const id = toIdString(p && p.collectsId);
      if (!id) return Promise.resolve({ httpStatus: 0, error: 'invalid collectsId' });
      // 与抖音网页一致：collects/maintain 参数放在 URL 查询串、POST 空请求体；
      // action=2 表示删除收藏夹，只需 collects_id（不带 secret / collects_name）；保留网页同款版本号。
      const params = {
        version_code: '230000',
        version_name: '23.0.0',
        action: 2,
        collects_id: id
      };
      return xhr('POST', buildUrl('/aweme/v1/web/collects/maintain/', params));
    },

    uncollect_items(p) {
      const rawIds = Array.isArray(p && p.ids) ? p.ids.map(toIdString).filter(Boolean) : [];
      const uniq = [];
      for (const id of rawIds) if (!uniq.includes(id)) uniq.push(id);
      if (!uniq.length) return Promise.resolve({ httpStatus: 0, error: 'invalid uncollect params' });
      // 与抖音网页「批量取消收藏」一致：POST 表单（x-www-form-urlencoded），每次最多 20 条；
      // aweme_type_map：正常条目填 0（失效条目才填 1）。字段名是 aweme_type_map（不是 item_type_map）。
      const ids = uniq.slice(0, 20);
      const typeMap = {};
      for (const id of ids) typeMap[id] = 0;
      const form = new URLSearchParams();
      form.set('aweme_ids', ids.join(','));
      form.set('aweme_type_map', JSON.stringify(typeMap));
      return xhr('POST', buildUrl('/aweme/v1/web/aweme/cancel/collect/multi/', {}), form.toString(), 'application/x-www-form-urlencoded; charset=UTF-8');
    },

    move_items(p) {
      const toId = toIdString(p && p.toCollectsId);
      const ids = Array.isArray(p && p.ids) ? p.ids.map(toIdString).filter(Boolean) : [];
      const itemType = Number(p && p.itemType) === 1 ? 1 : 2;
      if (!toId || !ids.length) return Promise.resolve({ httpStatus: 0, error: 'invalid move params' });
      // 与抖音网页一致：参数放在 URL 查询串里、POST 空请求体；item_ids 是重复键（item_ids=1&item_ids=2）
      const params = {
        item_ids: ids.slice(0, 20),
        item_type: itemType,
        to_collects_id: toId,
        update_collects_sort: 'true'
      };
      return xhr('POST', buildUrl('/aweme/v1/web/collects/video/move/', params));
    }
  };

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.ch !== CHANNEL || data.dir !== 'req' || typeof data.op !== 'string') return;
    const id = data.id;
    const handler = Object.prototype.hasOwnProperty.call(ops, data.op) ? ops[data.op] : null;
    const respond = (res) => {
      try { window.postMessage({ ch: CHANNEL, dir: 'res', id: id, res: res }, '*'); } catch (err) { /* ignore */ }
    };
    if (!handler) {
      respond({ httpStatus: 0, error: 'unknown op' });
      return;
    }
    Promise.resolve()
      .then(() => handler(data.params || {}))
      .then(respond)
      .catch((err) => respond({ httpStatus: 0, error: 'bridge-failed: ' + (err && err.message ? err.message : String(err)) }));
  });
})();
