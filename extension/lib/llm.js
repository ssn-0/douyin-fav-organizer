import { sleep, clamp, truncate, normKey } from './util.js';
import { parsePresetCategories } from './store.js';

export const DEFAULT_BASE_URL = 'https://api.siliconflow.cn/v1';

/** 规范化 API 地址：去空白与末尾斜杠；只接受 http/https。无效时返回原字符串，交给调用处报错。 */
export function normalizeBaseUrl(raw) {
  const v = String(raw == null ? '' : raw).trim();
  if (!v) return DEFAULT_BASE_URL;
  try {
    const u = new URL(v);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return v;
    return (u.origin + u.pathname).replace(/\/+$/, '');
  } catch (err) {
    return v;
  }
}

export function baseUrlOf(settings) {
  return normalizeBaseUrl(settings && settings.apiBase);
}

export function isValidBaseUrl(base) {
  try {
    const u = new URL(base);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (err) {
    return false;
  }
}

function isSiliconFlow(settings) {
  try { return new URL(baseUrlOf(settings)).hostname === 'api.siliconflow.cn'; } catch (err) { return false; }
}

function hostOfBase(base) {
  try { return new URL(base).host; } catch (err) { return base; }
}

export class LLMError extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.name = 'LLMError';
    this.status = opts.status || 0;
    this.fatal = !!opts.fatal;
    this.code = opts.code || '';
  }
}

async function apiFetch(settings, path, { method = 'GET', body = null, timeoutMs = 90000, signal = null } = {}) {
  if (!settings || !settings.apiKey) {
    throw new LLMError('请先在「设置」里填写 API Key', { fatal: true, code: 'NO_KEY' });
  }
  const base = baseUrlOf(settings);
  if (!isValidBaseUrl(base)) {
    throw new LLMError('API 地址格式不正确：应为 http(s):// 开头的完整地址（例如 https://api.siliconflow.cn/v1 或 https://api.deepseek.com/v1）', { fatal: true, code: 'BAD_BASE_URL' });
  }
  if (signal && signal.aborted) {
    throw new LLMError('已取消', { code: 'CANCELLED' });
  }
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
  const onOuterAbort = () => { try { ctrl.abort(); } catch (err) { /* ignore */ } };
  if (signal) signal.addEventListener('abort', onOuterAbort, { once: true });
  const cleanup = () => {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onOuterAbort);
  };
  const cancelled = () => (signal && signal.aborted) || (!timedOut && ctrl.signal.aborted);
  let res;
  let text;
  try {
    res = await fetch(base + path, {
      method: method,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + settings.apiKey
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal
    });
    text = await res.text();
  } catch (err) {
    cleanup();
    if (err && err.name === 'AbortError') {
      if (cancelled()) throw new LLMError('已取消', { code: 'CANCELLED' });
      throw new LLMError('请求超时（' + Math.max(1, Math.round(timeoutMs / 1000)) + ' 秒）', { code: 'TIMEOUT' });
    }
    if (cancelled()) throw new LLMError('已取消', { code: 'CANCELLED' });
    throw new LLMError('网络请求失败：' + (err && err.message ? err.message : '未知错误') + '（请检查网络、代理，或确认 API 地址可访问：' + hostOfBase(base) + '；若是自定义地址，还需要在设置页允许扩展访问该域名）', { code: 'NETWORK' });
  }
  cleanup();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (err) { /* keep null */ }
  if (!res.ok) {
    const rawMsg = (json && ((json.error && json.error.message) || json.message || json.msg)) || text.slice(0, 200) || ('HTTP ' + res.status);
    let msg = rawMsg;
    if (res.status === 401) msg = 'API Key 无效或无权限（401）：请检查 Key 是否填写正确（' + rawMsg + '）';
    else if (res.status === 402) msg = '账户余额不足（402）：请检查所用 API 服务的余额/代金券/配额是否可用（API 返回：' + rawMsg + '）';
    else if (res.status === 403) msg = '没有权限或模型不可用（403）：' + rawMsg;
    else if (res.status === 404) msg = '接口或模型不存在（404）：请检查 API 地址（是否缺少 /v1 等版本路径）和模型名（' + rawMsg + '）';
    else if (res.status === 429) msg = '请求过于频繁或额度受限（429）：' + rawMsg;
    else if (res.status === 400) msg = '请求被拒绝（400）：' + rawMsg;
    else if (res.status >= 500) msg = 'API 服务异常（' + res.status + '）：' + rawMsg;
    throw new LLMError(msg, {
      status: res.status,
      fatal: res.status === 400 || res.status === 401 || res.status === 402 || res.status === 403,
      code: 'HTTP_' + res.status
    });
  }
  return json;
}

async function callChat(settings, messages, { maxTokens = 4096, temperature = 0.2, timeoutMs = 90000, signal = null } = {}) {
  if (!settings || !settings.model) {
    throw new LLMError('请先在「设置」里填写模型名', { fatal: true, code: 'NO_MODEL' });
  }
  const body = {
    model: settings.model.trim(),
    messages: messages,
    temperature: temperature,
    max_tokens: maxTokens,
    stream: false
  };
  // 默认关闭深度思考：Qwen3、蚂蚁数科 Ling 等混合思考模型默认开启思考，会非常慢且可能把 max_tokens 全耗在思考里。
  // enable_thinking 是 SiliconFlow / 蚂蚁数科 MaaS / 阿里云百炼等兼容 OpenAI 协议服务通用的思考开关参数；
  // 若当前服务或模型不支持该参数（返回 400/422），自动去掉该参数重试一次。
  const disableThinking = settings.thinkingMode !== 'auto';
  if (disableThinking) body.enable_thinking = false;
  let json;
  try {
    json = await apiFetch(settings, '/chat/completions', { method: 'POST', timeoutMs: timeoutMs, signal: signal, body: body });
  } catch (err) {
    if (disableThinking && err instanceof LLMError && (err.status === 400 || err.status === 422)) {
      delete body.enable_thinking;
      json = await apiFetch(settings, '/chat/completions', { method: 'POST', timeoutMs: timeoutMs, signal: signal, body: body });
    } else {
      throw err;
    }
  }
  const msg = json && json.choices && json.choices[0] && json.choices[0].message;
  const content = msg && typeof msg.content === 'string' ? msg.content : '';
  const reasoning = msg && typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '';
  const finishReason = json && json.choices && json.choices[0] ? json.choices[0].finish_reason : '';
  if (!content.trim()) {
    if (finishReason === 'length') {
      throw new LLMError('模型输出被 max_tokens 截断（finish_reason=length）：' + (reasoning ? '模型很可能开启了深度思考并耗尽了输出额度，' : '') + '请换一个非推理模型或减少条目后重试', { code: 'TRUNCATED' });
    }
    throw new LLMError('模型返回为空' + (finishReason ? '（finish_reason=' + finishReason + '）' : ''), { code: 'EMPTY' });
  }
  const usage = (json && json.usage) || {};
  return {
    content: content,
    finishReason: finishReason || '',
    usage: {
      prompt: Number(usage.prompt_tokens) || 0,
      completion: Number(usage.completion_tokens) || 0,
      total: Number(usage.total_tokens) || 0
    }
  };
}

async function callChatRetry(settings, messages, opts = {}) {
  const MAX_ATTEMPTS = 3;
  let lastErr;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (opts.signal && opts.signal.aborted) {
      throw new LLMError('已取消', { code: 'CANCELLED' });
    }
    if (opts.onAttempt) {
      try { opts.onAttempt(attempt + 1, MAX_ATTEMPTS); } catch (err) { /* ignore */ }
    }
    try {
      return await callChat(settings, messages, opts);
    } catch (err) {
      lastErr = err;
      if (err instanceof LLMError && err.code === 'CANCELLED') throw err;
      const retriable = err instanceof LLMError && !err.fatal && (err.code === 'TIMEOUT' || err.code === 'NETWORK' || err.status === 429 || err.status >= 500);
      if (!retriable || attempt === MAX_ATTEMPTS - 1) throw err;
      await sleep(1800 * (attempt + 1));
    }
  }
  throw lastErr;
}

export function parseJsonLoose(text) {
  if (text === null || text === undefined) throw new Error('模型返回为空');
  let s = String(text).trim().replace(/^\uFEFF/, '');
  if (!s) throw new Error('模型返回为空');
  if (s.startsWith('```')) {
    s = s.replace(/^```[a-zA-Z0-9_-]*\s*/, '').replace(/```\s*$/, '').trim();
  }
  try { return JSON.parse(s); } catch (err) { /* 继续尝试截取 */ }
  const startMatch = s.match(/[\[{]/);
  if (!startMatch) throw new Error('模型返回中找不到 JSON');
  const start = startMatch.index;
  const open = s[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let esc = false;
  let end = -1;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end < 0) throw new Error('模型返回的 JSON 不完整');
  const candidate = s.slice(start, end + 1);
  try { return JSON.parse(candidate); } catch (err) { /* 尝试清理尾逗号 */ }
  try { return JSON.parse(candidate.replace(/,\s*([}\]])/g, '$1')); } catch (err) { /* 放弃 */ }
  throw new Error('模型返回的 JSON 无法解析');
}

export async function fetchModels(settings) {
  const json = await apiFetch(settings, '/models', { method: 'GET', timeoutMs: 30000 });
  const arr = json && Array.isArray(json.data) ? json.data : [];
  return arr.map((x) => x && (x.id || x.name)).filter(Boolean).sort();
}

export async function testConnection(settings) {
  if (!settings || !settings.apiKey) {
    throw new LLMError('请先填写 API Key', { fatal: true, code: 'NO_KEY' });
  }
  const base = baseUrlOf(settings);
  if (!isValidBaseUrl(base)) {
    throw new LLMError('API 地址格式不正确：应为 http(s):// 开头的完整地址', { fatal: true, code: 'BAD_BASE_URL' });
  }
  let models = [];
  let listError = '';
  try {
    models = await fetchModels(settings);
  } catch (err) {
    // Key 无效 / 余额不足这类错误直接抛出；其它情况（如该服务没有 /models 接口）继续尝试聊天接口
    if (err instanceof LLMError && (err.status === 401 || err.status === 402)) throw err;
    listError = err && err.message ? err.message : String(err);
  }
  const wanted = String(settings.model || '').trim();
  const out = {
    modelCount: models.length,
    hasModel: wanted ? models.includes(wanted) : false,
    sample: models.slice(0, 12),
    listError: listError,
    baseUrl: base,
    chatOk: false,
    chatMs: 0,
    chatError: ''
  };
  if (wanted) {
    try {
      const t0 = Date.now();
      await callChat(settings, [{ role: 'user', content: '只回复 OK' }], { maxTokens: 64, temperature: 0, timeoutMs: 45000 });
      out.chatOk = true;
      out.chatMs = Math.round((Date.now() - t0) / 100) / 10;
    } catch (err) {
      out.chatError = err && err.message ? err.message : String(err);
    }
  }
  return out;
}

// ---------- 方案生成 ----------

const SYSTEM_PLAN = (maxNew) => [
  '你是「抖音收藏整理助手」。你要根据用户已有的收藏夹、用户预设的分类偏好、以及一部分待整理收藏标题，设计本次整理使用的收藏夹清单。',
  '',
  '要求：',
  '1. 优先复用已有收藏夹，名称必须与已有收藏夹完全一致，不要为同类内容另起新夹。',
  '2. 只有当某一类内容明显成规模（预计至少 3 条）且已有收藏夹、预设分类都不合适时，才建议新建；本次最多新建 ' + maxNew + ' 个收藏夹（0 表示不允许）。新建名称 2~8 个字，具体、无歧义；不要使用「其他」「待分类」「未分类」「杂项」这类兜底名称。',
  '3. 预设分类代表用户明确想用的分类，应纳入清单；若与已有收藏夹同名或明显同义，复用已有名称。',
  '4. 尽量让收藏夹数量保持精简，不要为个别视频单独建夹。',
  '5. 只输出严格 JSON，不要 Markdown 代码块，不要任何额外文字。',
  '',
  '输出格式：',
  '{"folders":[{"name":"收藏夹名","description":"一句话说明收什么内容","source":"existing|preset|new"}],"notes":"给用户的一句说明（不超过 50 字）"}'
].join('\n');

function cleanFolderName(raw) {
  return String(raw == null ? '' : raw)
    .replace(/^[#\s"'“”‘’「」《》]+/, '')
    .replace(/["'“”‘’「」《》\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const BANNED_NAMES = new Set(['其他', '其它', '待分类', '未分类', '未归类', '杂项', '待定', 'misc', 'other', 'others']);

export async function generatePlan(settings, dataset, candidates, hooks = {}) {
  const videoMap = new Map(dataset.videos.map((v) => [v.id, v]));
  const existingKeys = new Set(dataset.folders.map((f) => normKey(f.name)));
  const existingFolders = dataset.folders.map((f) => {
    const ids = (dataset.members && dataset.members[f.id]) || [];
    const samples = [];
    for (const id of ids) {
      const v = videoMap.get(id);
      if (!v) continue;
      if (v.title && v.title !== '（无标题）') samples.push(truncate(v.title, 20));
      if (samples.length >= 3) break;
    }
    return { name: f.name, count: f.count || 0, samples: samples };
  });
  const presets = parsePresetCategories(settings.presetText).filter((p) => !existingKeys.has(normKey(p.name)));
  const presetByName = new Map(presets.map((p) => [normKey(p.name), p]));

  const maxNew = settings.allowNewFolders ? Math.max(0, Math.min(20, Math.floor(Number(settings.maxNewFolders) || 0))) : 0;
  const list = candidates || [];
  const sampleItems = [];
  const SAMPLE_MAX = 60;
  if (list.length <= SAMPLE_MAX) {
    for (const v of list) sampleItems.push(v);
  } else {
    for (let i = 0; i < SAMPLE_MAX; i++) sampleItems.push(list[Math.floor((i * list.length) / SAMPLE_MAX)]);
  }
  const sampleTitles = sampleItems.map((v) => {
    const tagTxt = v.tags && v.tags.length ? ' [' + v.tags.slice(0, 3).map((t) => '#' + t).join(' ') + ']' : '';
    return truncate(v.title + tagTxt + '（' + v.author + '）', 64);
  });

  const userPayload = {
    existingFolders: existingFolders,
    presetCategories: presets.map((p) => ({ name: p.name, description: p.desc })),
    preference: String(settings.prefText || '').slice(0, 800),
    allowNewFolders: maxNew > 0,
    maxNewFolders: maxNew,
    sampleTitles: sampleTitles
  };
  const resp = await callChatRetry(settings, [
    { role: 'system', content: SYSTEM_PLAN(maxNew) },
    { role: 'user', content: JSON.stringify(userPayload) }
  ], { maxTokens: 3000, temperature: 0.2, timeoutMs: Number(hooks.timeoutMs) > 0 ? Number(hooks.timeoutMs) : 120000, signal: hooks.signal || null, onAttempt: hooks.onAttempt || null });

  let parsed;
  try {
    parsed = parseJsonLoose(resp.content);
  } catch (err) {
    throw new LLMError('方案生成失败：' + err.message, { code: 'BAD_JSON' });
  }
  const rawFolders = parsed && Array.isArray(parsed.folders) ? parsed.folders : null;
  if (!rawFolders) throw new LLMError('方案生成失败：模型返回缺少 folders 数组', { code: 'BAD_FORMAT' });

  const descByKey = new Map();
  const newNames = [];
  const existingByName = new Map(dataset.folders.map((f) => [normKey(f.name), f.name]));
  for (const item of rawFolders) {
    if (!item || typeof item !== 'object') continue;
    const name = cleanFolderName(item.name);
    if (!name) continue;
    const key = normKey(name);
    const desc = truncate(String(item.description || '').trim(), 70);
    if (desc && !descByKey.get(key)) descByKey.set(key, desc);
    if (existingByName.has(key) || presetByName.has(key)) continue;
    if (maxNew <= 0 || newNames.length >= maxNew) continue;
    const finalName = name.slice(0, 12);
    if (finalName.length < 2) continue;
    if (BANNED_NAMES.has(normKey(finalName))) continue;
    const fk = normKey(finalName);
    if (existingByName.has(fk) || presetByName.has(fk)) continue;
    if (newNames.some((x) => normKey(x) === fk)) continue;
    newNames.push(finalName);
  }

  const folders = [];
  for (const f of dataset.folders) {
    folders.push({ name: f.name, desc: descByKey.get(normKey(f.name)) || '', source: 'existing', existingId: f.id });
  }
  for (const p of presets) {
    folders.push({ name: p.name, desc: p.desc || descByKey.get(normKey(p.name)) || '', source: 'preset' });
  }
  for (const n of newNames) {
    folders.push({ name: n, desc: descByKey.get(normKey(n)) || '', source: 'new' });
  }
  return {
    createdAt: new Date().toISOString(),
    model: settings.model,
    folders: folders,
    newFolderCount: newNames.length,
    notes: truncate(String((parsed && parsed.notes) || '').trim(), 120),
    usage: resp.usage
  };
}

export function buildLocalPlan(settings, dataset) {
  const existingKeys = new Set(dataset.folders.map((f) => normKey(f.name)));
  const presets = parsePresetCategories(settings.presetText).filter((p) => !existingKeys.has(normKey(p.name)));
  const folders = [];
  for (const f of dataset.folders) folders.push({ name: f.name, desc: '', source: 'existing', existingId: f.id });
  for (const p of presets) folders.push({ name: p.name, desc: p.desc || '', source: 'preset' });
  return {
    createdAt: new Date().toISOString(),
    model: '',
    folders: folders,
    newFolderCount: 0,
    notes: '未使用模型：只使用已有收藏夹和预设分类。',
    usage: { prompt: 0, completion: 0, total: 0 }
  };
}

// ---------- 批量分类 ----------

const SYSTEM_CLASSIFY = [
  '你是「抖音收藏整理助手」。请把每条抖音收藏归入最合适的一个收藏夹。',
  '',
  '规则：',
  '1. folder 只能从给定收藏夹列表中选择，必须与列表中的名称完全一致；都不合适时填 null，不要硬归类。',
  '2. 根据标题、描述、话题标签和作者判断主题；拿不准时降低 confidence，不要编造。',
  '3. confidence 是 0 到 1 之间的小数：0.8 及以上表示很有把握，0.5~0.8 表示需要用户确认，低于 0.5 表示不确定。',
  '4. reason 不超过 20 个字，说明主要依据；topic 用 2~6 个字概括主题；tags 给 1~3 个主题词（可为空数组）。',
  '5. 输入的每个 id 必须且只能返回一次，id 原样返回，不要遗漏、不要新增。',
  '6. 只输出严格 JSON，不要 Markdown 代码块，不要任何额外文字。',
  '7. 若某条输入带 currentFolders（它当前所在的收藏夹）：如果现有收藏夹仍然合适，可以继续归入原夹；只有当它明显放错、或原夹不在可选列表里时，才改到更合适的收藏夹。不要为了变化而改动。',
  '',
  '输出格式：',
  '{"results":[{"id":"输入里的 id","folder":"收藏夹名或null","confidence":0.86,"reason":"归类依据","topic":"主题","tags":["主题词"]}]}'
].join('\n');

async function classifyOneBatch(settings, folderBrief, prefText, batch) {
  const userContent = JSON.stringify({
    preference: String(prefText || '').slice(0, 600),
    folders: folderBrief,
    items: batch.map((v) => {
      const item = {
        id: v.id,
        title: truncate(v.title, 60),
        desc: truncate(v.desc, 150),
        tags: (v.tags || []).slice(0, 5),
        author: v.author
      };
      if (Array.isArray(v.currentFolders) && v.currentFolders.length) {
        item.currentFolders = v.currentFolders.slice(0, 4).map((x) => truncate(String(x), 20));
      }
      return item;
    })
  });
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const messages = [
      { role: 'system', content: SYSTEM_CLASSIFY },
      { role: 'user', content: userContent }
    ];
    if (attempt > 0) {
      messages.push({ role: 'user', content: '上次输出无法解析为约定格式。请重新输出，只输出符合约定格式的严格 JSON，不要代码块或解释文字。' });
    }
    const resp = await callChatRetry(settings, messages, { maxTokens: 4096, temperature: 0.15 });
    try {
      const parsed = parseJsonLoose(resp.content);
      const arr = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.results) ? parsed.results : null);
      if (!arr) throw new Error('模型返回缺少 results 数组');
      return { results: arr, usage: resp.usage };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('分类结果解析失败');
}

function addUsage(total, u) {
  if (!u) return;
  total.prompt += u.prompt || 0;
  total.completion += u.completion || 0;
  total.total += u.total || 0;
}

export async function classifyAll(settings, planFolders, prefText, items, { onProgress, shouldStop } = {}) {
  const BATCH = 20;
  const folderBrief = planFolders.map((f) => ({
    name: f.name,
    description: truncate(f.desc || f.description || '', 70)
  }));
  const chunks = [];
  for (let i = 0; i < items.length; i += BATCH) chunks.push(items.slice(i, i + BATCH));
  const results = {};
  const errors = [];
  const missingIds = [];
  const failedIds = [];
  const attemptedIds = [];
  const tokens = { prompt: 0, completion: 0, total: 0 };
  let done = 0;
  let stopped = false;

  for (let bi = 0; bi < chunks.length; bi++) {
    if (shouldStop && shouldStop()) { stopped = true; break; }
    const batch = chunks[bi];
    for (const it of batch) attemptedIds.push(it.id);
    try {
      const got = await classifyOneBatch(settings, folderBrief, prefText, batch);
      addUsage(tokens, got.usage);
      const gotIds = new Set();
      for (const r of got.results) {
        if (r && r.id !== undefined) {
          const id = String(r.id);
          results[id] = r;
          if (batch.some((it) => it.id === id)) gotIds.add(id);
        }
      }
      const missing = batch.filter((it) => !gotIds.has(it.id));
      if (missing.length) {
        if (shouldStop && shouldStop()) {
          stopped = true;
        } else {
          try {
            const again = await classifyOneBatch(settings, folderBrief, prefText, missing);
            addUsage(tokens, again.usage);
            const againIds = new Set();
            for (const r of again.results) {
              if (r && r.id !== undefined) {
                const id = String(r.id);
                results[id] = r;
                if (missing.some((it) => it.id === id)) againIds.add(id);
              }
            }
            for (const it of missing) if (!againIds.has(it.id)) missingIds.push(it.id);
            const still = missing.length - againIds.size;
            if (still > 0) errors.push('第 ' + (bi + 1) + ' 批有 ' + still + ' 条未返回结果');
          } catch (err2) {
            if (err2 && err2.fatal) throw err2;
            for (const it of missing) failedIds.push(it.id);
            errors.push('第 ' + (bi + 1) + ' 批补查失败：' + (err2 && err2.message ? err2.message : String(err2)));
          }
        }
      }
    } catch (err) {
      if (err && err.fatal) throw err;
      errors.push('第 ' + (bi + 1) + ' 批失败：' + (err && err.message ? err.message : String(err)));
      for (const it of batch) failedIds.push(it.id);
    }
    done = Math.min(items.length, done + batch.length);
    if (onProgress) onProgress({ done: done, total: items.length, batchIndex: bi + 1, batches: chunks.length, tokens: tokens });
  }
  return {
    results: results,
    errors: errors,
    missingIds: missingIds,
    failedIds: failedIds,
    attemptedIds: attemptedIds,
    tokens: tokens,
    stopped: stopped,
    done: done,
    total: items.length,
    batches: chunks.length
  };
}

export { clamp };
