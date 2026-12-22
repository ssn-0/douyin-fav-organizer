import { normKey } from './util.js';

export const STORAGE_KEYS = {
  settings: 'fo_settings',
  dataset: 'fo_dataset',
  plan: 'fo_plan',
  assignments: 'fo_assignments',
  ops: 'fo_ops'
};

export const DEFAULT_SETTINGS = {
  apiKey: '',
  apiBase: 'https://api.siliconflow.cn/v1',
  model: '',
  highThreshold: 0.8,
  lowThreshold: 0.5,
  allowNewFolders: true,
  maxNewFolders: 5,
  presetText: '',
  prefText: '',
  sourceFolderIds: [],
  rules: [],
  batchSize: 8,
  runLimit: 0,
  thinkingMode: 'off',
  autoAcceptReview: true
};

export function normalizeApiBase(raw) {
  const v = String(raw == null ? '' : raw).trim();
  if (!v) return 'https://api.siliconflow.cn/v1';
  try {
    const u = new URL(v);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return v;
    return (u.origin + u.pathname).replace(/\/+$/, '');
  } catch (err) {
    return v;
  }
}

export function sanitizeSettings(raw) {
  const s = Object.assign({}, DEFAULT_SETTINGS, raw && typeof raw === 'object' ? raw : {});
  s.apiKey = String(s.apiKey || '').trim();
  s.apiBase = normalizeApiBase(s.apiBase);
  s.model = String(s.model || '').trim();
  let high = Number(s.highThreshold);
  let low = Number(s.lowThreshold);
  if (!isFinite(high)) high = 0.8;
  if (!isFinite(low)) low = 0.5;
  high = Math.min(1, Math.max(0.05, high));
  low = Math.min(1, Math.max(0, low));
  if (low >= high) low = Math.max(0, high - 0.1);
  s.highThreshold = Math.round(high * 100) / 100;
  s.lowThreshold = Math.round(low * 100) / 100;
  s.allowNewFolders = s.allowNewFolders !== false;
  let maxNew = Math.floor(Number(s.maxNewFolders));
  if (!isFinite(maxNew)) maxNew = 5;
  s.maxNewFolders = Math.min(20, Math.max(0, maxNew));
  s.presetText = String(s.presetText || '');
  s.prefText = String(s.prefText || '');
  s.sourceFolderIds = Array.isArray(s.sourceFolderIds) ? s.sourceFolderIds.map(String) : [];
  s.rules = Array.isArray(s.rules) ? s.rules.filter((r) => r && r.id && r.type && r.value).map((r) => ({
    id: String(r.id),
    type: ['tag', 'keyword', 'author'].includes(r.type) ? r.type : 'keyword',
    value: String(r.value || '').trim(),
    action: r.action === 'exclude' ? 'exclude' : 'include',
    target: String(r.target || '').trim(),
    enabled: r.enabled !== false
  })) : [];
  let bs = Math.floor(Number(s.batchSize));
  if (!isFinite(bs)) bs = 8;
  s.batchSize = Math.min(15, Math.max(2, bs));
  let rl = Math.floor(Number(s.runLimit));
  if (!isFinite(rl) || rl < 0) rl = 0;
  s.runLimit = Math.min(1000, rl);
  s.thinkingMode = s.thinkingMode === 'auto' ? 'auto' : 'off';
  s.autoAcceptReview = s.autoAcceptReview !== false;
  return s;
}

export async function loadState() {
  const keys = Object.values(STORAGE_KEYS);
  const raw = await chrome.storage.local.get(keys);
  return {
    settings: sanitizeSettings(raw[STORAGE_KEYS.settings]),
    dataset: raw[STORAGE_KEYS.dataset] || null,
    plan: raw[STORAGE_KEYS.plan] || null,
    assignments: raw[STORAGE_KEYS.assignments] && typeof raw[STORAGE_KEYS.assignments] === 'object' ? raw[STORAGE_KEYS.assignments] : {},
    ops: raw[STORAGE_KEYS.ops] && typeof raw[STORAGE_KEYS.ops] === 'object' ? raw[STORAGE_KEYS.ops] : { batches: [] }
  };
}

export async function saveKey(key, value) {
  await chrome.storage.local.set({ [key]: value });
}

// ---------- 抖音返回对象字段适配 ----------

export function folderIdOf(f) {
  if (!f) return '';
  const useStr = f.collects_id_str !== undefined && f.collects_id_str !== null && f.collects_id_str !== '';
  const value = useStr ? f.collects_id_str : (f.collects_id !== undefined && f.collects_id !== null ? f.collects_id : f.id);
  return value === undefined || value === null ? '' : String(value);
}

export function folderNameOf(f) {
  if (!f) return '';
  return String(f.collects_name || f.name || f.title || '').trim();
}

export function folderCountOf(f) {
  if (!f) return 0;
  for (const key of ['total_number', 'count', 'total', 'video_count', 'item_count']) {
    if (typeof f[key] === 'number' && isFinite(f[key])) return f[key];
  }
  return 0;
}

export function parsePresetCategories(text) {
  const out = [];
  const seen = new Set();
  const lines = String(text || '').split(/\r?\n/);
  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line || line.startsWith('//')) continue;
    let name = line;
    let desc = '';
    const sepMatch = line.match(/^(.+?)\s*[|｜]\s*(.+)$/);
    if (sepMatch) {
      name = sepMatch[1].trim();
      desc = sepMatch[2].trim();
    } else {
      const colon = line.match(/^([^：:]{1,16})[：:]\s*(.+)$/);
      if (colon) {
        name = colon[1].trim();
        desc = colon[2].trim();
      }
    }
    name = name.replace(/^[#\s]+/, '').replace(/\s+/g, ' ').trim().slice(0, 16);
    if (!name) continue;
    const key = normKey(name);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: name, desc: desc.slice(0, 80) });
  }
  return out;
}

export function normalizeVideo(raw) {
  const tags = [];
  const addTag = (t) => {
    const s = String(t == null ? '' : t).replace(/^#+/, '').trim();
    if (!s) return;
    const v = s.slice(0, 24);
    if (!tags.some((x) => x.toLowerCase() === v.toLowerCase())) tags.push(v);
  };
  if (Array.isArray(raw.text_extra)) {
    for (const t of raw.text_extra) {
      if (t && t.hashtag_name) addTag(t.hashtag_name);
    }
  }
  if (Array.isArray(raw.cha_list)) {
    for (const c of raw.cha_list) {
      if (c && (c.cha_name || c.hashtag_name)) addTag(c.cha_name || c.hashtag_name);
    }
  }
  const desc = String(raw.desc || raw.description || raw.caption || '').trim().slice(0, 600);
  if (!tags.length && desc) {
    const found = desc.match(/#([^\s#@]{1,24})/g) || [];
    for (const m of found) addTag(m);
  }
  const firstLine = desc.split(/\r?\n/).map((x) => x.trim()).find(Boolean) || '';
  const cleanedTitle = firstLine.replace(/#[^\s#@]+/g, ' ').replace(/\s+/g, ' ').trim();
  const title = (cleanedTitle || firstLine || '（无标题）').slice(0, 90);
  const authorRaw = raw.author || {};
  const author = String(authorRaw.nickname || authorRaw.unique_id || '未知作者').trim();
  const authorId = String(authorRaw.sec_uid || authorRaw.uid || '');
  const durationMs = Number(raw.duration || (raw.video && raw.video.duration) || 0) || 0;
  const publishTime = Number(raw.create_time) || 0;
  const isImage = Array.isArray(raw.images) && raw.images.length > 0;
  return {
    id: String(raw.aweme_id),
    title: title,
    desc: desc,
    tags: tags.slice(0, 10),
    author: author,
    authorId: authorId,
    durationMs: durationMs,
    publishTime: publishTime,
    isImage: isImage
  };
}

export function defaultAssignment() {
  return {
    folder: null,
    status: 'pending',
    via: null,
    suggestedFolder: null,
    suggestedConfidence: null,
    suggestedReason: '',
    topic: '',
    llmTags: [],
    llmTier: null,
    ruleId: null,
    moved: false,
    batchId: null,
    movedAt: null,
    updatedAt: null
  };
}

export function membershipMap(dataset) {
  const map = new Map();
  if (!dataset || !dataset.members) return map;
  for (const fid of Object.keys(dataset.members)) {
    const ids = dataset.members[fid] || [];
    for (const id of ids) {
      if (!map.has(id)) map.set(id, []);
      map.get(id).push(fid);
    }
  }
  return map;
}

// 候选 = 未分类（不在任何收藏夹里）∪ 已勾选收藏夹内、且不在其它未勾选收藏夹里的视频
export function computeCandidateIds(dataset, settings) {
  const out = new Set();
  if (!dataset || !Array.isArray(dataset.videos)) return out;
  const byVideo = membershipMap(dataset);
  const checked = new Set((settings.sourceFolderIds || []).filter((id) => dataset.members && Object.prototype.hasOwnProperty.call(dataset.members, id)));
  for (const v of dataset.videos) {
    const folders = byVideo.get(v.id) || [];
    if (!folders.length) {
      out.add(v.id);
      continue;
    }
    const inChecked = folders.some((f) => checked.has(f));
    const inUnchecked = folders.some((f) => !checked.has(f));
    if (inChecked && !inUnchecked) out.add(v.id);
  }
  return out;
}

export function originFolderOf(videoId, byVideo, settings) {
  const checked = new Set(settings.sourceFolderIds || []);
  const folders = byVideo.get(videoId) || [];
  for (const f of folders) if (checked.has(f)) return f;
  return null;
}

// 轻量“疑似重复”检测：同作者 + 去掉话题/标点后标题前缀相同。只做提示，不自动处理。
export function findDuplicateGroups(videos) {
  const groups = new Map();
  for (const v of videos) {
    const cleaned = String(v.desc || '')
      .replace(/#[^\s#@]+/g, ' ')
      .replace(/[\s\p{P}\p{S}]+/gu, '')
      .toLowerCase()
      .slice(0, 24);
    if (cleaned.length < 6) continue;
    const key = normKey(v.author) + '|' + cleaned;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(v.id);
  }
  const out = [];
  for (const ids of groups.values()) {
    if (ids.length > 1) out.push(ids);
  }
  return out;
}
