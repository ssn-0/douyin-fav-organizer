import { h, clearEl, confirmModal, promptModal, showModal, toast } from './lib/dom.js';
import { sleep, uid, truncate, fmtDateTime, fmtClock, fmtDuration, normKey, pct, clamp } from './lib/util.js';
import * as store from './lib/store.js';
import { callOp } from './lib/bridge.js';
import { scanAll, failReason, pickFolderList } from './lib/scanner.js';
import * as llm from './lib/llm.js';
import { buildExecutionPlan, executePlan, undoBatch, eligibleUndoItems, removeEmptyFolders, isDeletableEmptyFolder } from './lib/execute.js';

const STATUS_META = {
  pending: { label: '待分类', cls: 'b-gray' },
  auto: { label: '自动', cls: 'b-green' },
  review: { label: '待确认', cls: 'b-amber' },
  unclassified: { label: '未分类', cls: 'b-gray' },
  rule: { label: '规则', cls: 'b-purple' },
  manual: { label: '手动', cls: 'b-blue' },
  uncollect: { label: '取消收藏', cls: 'b-red' },
  skipped: { label: '已跳过', cls: 'b-slate' }
};

const STEPS = [
  { id: 'scan', label: '扫描', hint: '读取收藏与收藏夹' },
  { id: 'plan', label: '归类', hint: '生成方案并让 AI 分类' },
  { id: 'preview', label: '确认', hint: '批量检查并调整结果' },
  { id: 'execute', label: '执行', hint: '写入抖音收藏夹' }
];
const TABS = STEPS.map((s) => ({ id: s.id, label: s.label })).concat([{ id: 'settings', label: '设置' }]);

// 面板可以嵌在抖音页面里的抽屉 iframe 中（?embed=1）：此时顶部显示关闭按钮，Esc 也能关闭。
const UI_CH = 'dy-fo-ui';
const IS_EMBED = (() => {
  try { return new URLSearchParams(location.search).get('embed') === '1'; } catch (err) { return false; }
})();

function closeEmbedPanel() {
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ ch: UI_CH, type: 'close' }, '*');
    }
  } catch (err) { /* ignore */ }
}

function notifyEmbedReady() {
  if (!IS_EMBED) return;
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ ch: UI_CH, type: 'ready' }, '*');
    }
  } catch (err) { /* ignore */ }
}

const S = {
  tab: 'scan',
  settings: store.DEFAULT_SETTINGS,
  dataset: null,
  plan: null,
  assignments: {},
  ops: { batches: [] },
  models: [],
  llmTestText: '',
  planBusy: false,
  planStartedAt: 0,
  planAttempt: 0,
  planAbort: null,
  planError: '',
  scan: { running: false, stop: false, status: '', log: [] },
  classify: { running: false, stop: false, status: '', log: [] },
  execute: { running: false, stop: false, status: '', log: [], result: null },
  cleanup: { running: false, status: '', log: [], result: null },
  cleanupRefreshBusy: false,
  preview: { filter: 'all', folder: 'all', search: '', limit: 60, selected: new Set() },
  classifyResult: null,
  videoMap: new Map(),
  folderById: new Map(),
  membership: new Map(),
  candidateIds: new Set(),
  candidates: [],
  dupSet: new Set()
};

let settingsTimer = null;
let persistTimer = null;
let planTimer = null;

// ---------- 小工具 ----------

function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function anyRunning() {
  return S.scan.running || S.classify.running || S.execute.running || S.planBusy || S.cleanup.running;
}

function card(...children) {
  return h('div', { class: 'card' }, ...children);
}

function statBox(num, label) {
  return h('div', { class: 'stat' }, h('div', { class: 'stat-num', text: String(num) }), h('div', { class: 'stat-label', text: label }));
}

function kv(k, v) {
  return h('div', { class: 'kv' }, h('span', { class: 'kv-k', text: k }), h('span', { class: 'kv-v', text: String(v) }));
}

function emptyCard(title, desc, btnLabel, onClick) {
  return h('div', { class: 'card' }, h('div', { class: 'empty' },
    h('div', { class: 'big', text: title }),
    h('div', { text: desc }),
    btnLabel ? h('div', { style: 'margin-top:10px' }, h('button', { class: 'btn primary', type: 'button', on: { click: onClick } }, btnLabel)) : null
  ));
}

async function saveSettingsSoon() {
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(() => { store.saveKey(store.STORAGE_KEYS.settings, S.settings).catch(() => {}); }, 250);
}

async function saveSettingsNow() {
  clearTimeout(settingsTimer);
  await store.saveKey(store.STORAGE_KEYS.settings, S.settings);
}

async function saveAssignments() {
  await store.saveKey(store.STORAGE_KEYS.assignments, S.assignments);
}

async function saveOps() {
  await store.saveKey(store.STORAGE_KEYS.ops, S.ops);
}

function persistStateSoon() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => { persistStateNow().catch(() => {}); }, 350);
}

async function persistStateNow() {
  clearTimeout(persistTimer);
  const tasks = [store.saveKey(store.STORAGE_KEYS.ops, S.ops), store.saveKey(store.STORAGE_KEYS.assignments, S.assignments)];
  if (S.dataset) tasks.push(store.saveKey(store.STORAGE_KEYS.dataset, S.dataset));
  await Promise.all(tasks);
}

// ---------- 派生数据 ----------

function recompute() {
  S.videoMap = new Map();
  S.folderById = new Map();
  S.membership = new Map();
  S.candidateIds = new Set();
  S.candidates = [];
  S.dupSet = new Set();
  if (!S.dataset) return;
  for (const v of S.dataset.videos || []) S.videoMap.set(v.id, v);
  for (const f of S.dataset.folders || []) S.folderById.set(f.id, f);
  S.membership = store.membershipMap(S.dataset);
  S.candidateIds = store.computeCandidateIds(S.dataset, S.settings);
  S.candidates = (S.dataset.videos || []).filter((v) => S.candidateIds.has(v.id));
  for (const g of S.dataset.duplicateGroups || []) {
    if (g.length > 1) for (const id of g) S.dupSet.add(id);
  }
}

function poolStats() {
  if (!S.dataset) return { total: 0, unclassified: 0, fromChecked: 0 };
  const byVideo = store.membershipMap(S.dataset);
  let unc = 0;
  let fc = 0;
  for (const v of S.candidates) {
    if ((byVideo.get(v.id) || []).length) fc += 1;
    else unc += 1;
  }
  return { total: S.candidates.length, unclassified: unc, fromChecked: fc };
}

function candidateStats() {
  const out = { total: 0, fromChecked: 0, pending: 0, auto: 0, review: 0, unclassified: 0, rule: 0, manual: 0, uncollect: 0, skipped: 0, moved: 0, executable: 0, inPlace: 0, withSuggestion: 0, results: 0 };
  if (!S.dataset) return out;
  const byVideo = store.membershipMap(S.dataset);
  const checked = new Set(S.settings.sourceFolderIds || []);
  for (const v of S.candidates) {
    const a = S.assignments[v.id];
    if (a && a.moved) { out.moved += 1; continue; }
    out.total += 1;
    if ((byVideo.get(v.id) || []).some((f) => checked.has(f))) out.fromChecked += 1;
    if (!a || a.status === 'pending') { out.pending += 1; continue; }
    if (a.status === 'review') out.review += 1;
    else if (a.status === 'auto') out.auto += 1;
    else if (a.status === 'rule') out.rule += 1;
    else if (a.status === 'manual') out.manual += 1;
    else if (a.status === 'uncollect') out.uncollect += 1;
    else if (a.status === 'skipped') out.skipped += 1;
    else if (a.status === 'unclassified') out.unclassified += 1;
    else out.pending += 1;
    if (a.suggestedFolder) out.withSuggestion += 1;
    if (a.folder && ['auto', 'rule', 'manual'].includes(a.status)) {
      // 已经在目标收藏夹里的条目执行时会自动跳过，不计入“可执行（会移动）”
      const curNames = currentFolderNames(v.id);
      if (curNames.some((n) => normKey(n) === normKey(a.folder))) out.inPlace += 1;
      else out.executable += 1;
    }
  }
  out.results = out.auto + out.review + out.unclassified + out.rule + out.manual + out.uncollect + out.skipped;
  return out;
}

function knownFolderNames() {
  const names = [];
  const seen = new Set();
  const add = (n) => {
    const name = String(n == null ? '' : n).trim();
    if (!name) return;
    const key = normKey(name);
    if (seen.has(key)) return;
    seen.add(key);
    names.push(name);
  };
  if (S.dataset) for (const f of S.dataset.folders || []) add(f.name);
  if (S.plan) for (const f of S.plan.folders || []) add(f.name);
  for (const id of Object.keys(S.assignments)) {
    const a = S.assignments[id];
    if (a && a.folder) add(a.folder);
  }
  return names;
}

// 视频当前所在的收藏夹名称（只返回已扫描到的收藏夹）
function currentFolderNames(videoId) {
  const ids = (S.membership && S.membership.get(videoId)) || [];
  const names = [];
  for (const fid of ids) {
    const f = S.folderById.get(fid);
    const name = f && f.name ? String(f.name).trim() : '';
    if (name && !names.some((n) => normKey(n) === normKey(name))) names.push(name);
  }
  return names;
}

// ---------- 规则 ----------

function matchRule(rule, video) {
  if (!rule || !rule.enabled || !video) return false;
  const val = String(rule.value || '').replace(/^#+/, '').trim().toLowerCase();
  if (!val) return false;
  if (rule.type === 'tag') {
    return (video.tags || []).some((t) => String(t).toLowerCase() === val);
  }
  if (rule.type === 'author') {
    return String(video.author || '').toLowerCase().includes(val);
  }
  return (String(video.title || '') + ' ' + String(video.desc || '')).toLowerCase().includes(val);
}

function resetToLLMBase(a) {
  a.ruleId = null;
  if (a.llmTier) {
    if (a.llmTier === 'auto' && a.suggestedFolder) {
      a.folder = a.suggestedFolder;
      a.status = 'auto';
      a.via = 'llm';
    } else if (a.llmTier === 'review') {
      a.folder = null;
      a.status = 'review';
      a.via = 'llm';
    } else {
      a.folder = null;
      a.status = 'unclassified';
      a.via = 'llm';
    }
  } else if (a.via === 'rule' || a.status === 'rule' || a.status === 'skipped') {
    a.folder = null;
    a.status = 'pending';
    a.via = null;
  }
}

// 规则优先于模型结果，但低于手动调整；每次调用都会先从“模型结果/待分类”重置，再套规则。
function applyRulesInternal() {
  let matched = 0;
  const rules = (S.settings.rules || []).filter((r) => r.enabled);
  for (const v of S.candidates) {
    let a = S.assignments[v.id];
    if (a && a.moved) continue;
    if (a && a.via === 'manual') continue;
    if (a) resetToLLMBase(a);

    let hit = null;
    for (const rule of rules) {
      if (matchRule(rule, v)) { hit = rule; break; }
    }
    if (hit && hit.action === 'include' && !hit.target) hit = null;

    if (hit) {
      if (!a) a = store.defaultAssignment();
      a.ruleId = hit.id;
      if (hit.action === 'exclude') {
        a.folder = null;
        a.status = 'skipped';
        a.via = 'rule';
      } else {
        a.folder = hit.target;
        a.status = 'rule';
        a.via = 'rule';
      }
      a.updatedAt = new Date().toISOString();
      S.assignments[v.id] = a;
      matched += 1;
    } else if (a) {
      if (!a.llmTier && !a.via && !a.suggestedFolder && !a.moved) delete S.assignments[v.id];
      else S.assignments[v.id] = a;
    }
  }
  return matched;
}

async function applyRulesClick() {
  const n = applyRulesInternal();
  await saveAssignments();
  rerenderKeepScroll();
  toast('已重新应用规则：命中 ' + n + ' 条', 'success');
}

async function sinkRule(videoId, type) {
  const v = S.videoMap.get(videoId);
  const a = S.assignments[videoId];
  if (!v || !a || !a.folder) {
    toast('请先为这条视频指定目标收藏夹', 'warn');
    return;
  }
  let value = '';
  if (type === 'tag') {
    value = (v.tags || [])[0] || '';
    if (!value) { toast('这条视频没有话题标签', 'warn'); return; }
  } else {
    value = v.author;
    if (!value || value === '未知作者') { toast('这条视频没有作者信息', 'warn'); return; }
  }
  const label = type === 'tag' ? ('话题 #' + value) : ('作者「' + value + '」');
  const ok = await confirmModal({
    title: '沉淀为规则',
    message: '以后所有' + label + '的收藏都自动归入「' + a.folder + '」？（手动调整优先于规则）',
    confirmText: '创建规则'
  });
  if (!ok) return;
  if (S.settings.rules.some((r) => r.type === type && r.value.toLowerCase() === value.toLowerCase() && r.action === 'include' && normKey(r.target) === normKey(a.folder))) {
    toast('已有相同规则', 'info');
    return;
  }
  S.settings.rules.push({ id: 'r' + uid(), type: type, value: value, action: 'include', target: a.folder, enabled: true });
  await saveSettingsNow();
  const n = applyRulesInternal();
  await saveAssignments();
  rerenderKeepScroll();
  toast('已添加规则并应用（命中 ' + n + ' 条）', 'success');
}

// ---------- 渲染核心 ----------

function stepStatusOf(id, cs) {
  if (id === 'scan') return S.dataset ? 'done' : 'todo';
  if (id === 'plan') return (cs.results > 0 || cs.moved > 0) ? 'done' : 'todo';
  if (id === 'preview') {
    if (!S.dataset || cs.results === 0) return 'todo';
    if (cs.total === 0) return cs.moved > 0 ? 'done' : 'todo';
    return (cs.review === 0 && (cs.unclassified + cs.pending) === 0) ? 'done' : 'todo';
  }
  if (id === 'execute') {
    const hasOk = (S.ops.batches || []).some((b) => (b.items || []).some((i) => i.ok) || (b.uncollect || []).some((i) => i.ok));
    return hasOk && (cs.executable + cs.uncollect) === 0 ? 'done' : 'todo';
  }
  return 'todo';
}

function render() {
  const app = document.getElementById('app');
  if (!app) return;
  clearEl(app);
  const busy = anyRunning();
  const cs = candidateStats();
  const ds = S.dataset;

  const subParts = [];
  if (ds) {
    subParts.push(ds.stats.favorites + ' 条收藏');
    if (cs.total > 0) subParts.push('待处理 ' + cs.total);
    if (cs.executable + cs.uncollect > 0) subParts.push('可执行 ' + (cs.executable + cs.uncollect));
    if (cs.total === 0 && cs.moved > 0) subParts.push('已移入 ' + cs.moved);
  } else {
    subParts.push('先扫描抖音收藏，再让 AI 帮你分好类');
  }

  const head = h('div', { class: 'topbar' },
    h('div', { class: 'logo', text: '整' }),
    h('div', { class: 'grow' },
      h('div', { class: 'app-name', text: '抖音收藏整理' }),
      h('div', { class: 'app-sub', text: subParts.join(' · ') })
    ),
    h('span', { class: 'privacy-chip', text: '仅本机' }),
    IS_EMBED ? h('button', {
      class: 'panel-close', id: 'panel-close', type: 'button', title: '关闭面板（Esc）', 'aria-label': '关闭面板',
      on: { click: closeEmbedPanel }
    }, '\u00d7') : null
  );

  const steps = STEPS.map((st, i) => {
    let count = null;
    if (st.id === 'preview') count = cs.total;
    if (st.id === 'execute') count = cs.executable + cs.uncollect;
    const isCurrent = S.tab === st.id;
    const status = isCurrent ? 'current' : stepStatusOf(st.id, cs);
    return h('button', {
      class: 'nav-tab step ' + status + (isCurrent ? ' active' : ''),
      type: 'button',
      title: st.hint || st.label,
      disabled: busy && S.tab !== st.id,
      on: { click: () => { if (anyRunning()) return; S.tab = st.id; render(); } }
    },
      h('span', { class: 'step-dot', 'data-n': String(i + 1), 'aria-hidden': 'true' }),
      h('span', { class: 'step-label', text: st.label }),
      count != null && count > 0 ? h('span', { class: 'nav-count', text: String(count) }) : null
    );
  });
  const nav = h('nav', { class: 'stepper' },
    h('div', { class: 'steps' }, steps),
    h('span', { class: 'step-sep', 'aria-hidden': 'true' }),
    h('button', {
      class: 'nav-tab tab-settings' + (S.tab === 'settings' ? ' active' : ''),
      type: 'button', title: '设置', disabled: busy && S.tab !== 'settings',
      on: { click: () => { if (anyRunning()) return; S.tab = 'settings'; render(); } }
    }, '设置')
  );

  const topwrap = h('div', { class: 'topwrap' }, head, nav);
  const main = h('main', { class: 'main' }, renderTab());
  app.appendChild(topwrap);
  app.appendChild(main);
  if (S.tab === 'preview' && S.dataset) renderPreviewList();
}

function renderTab() {
  if (S.tab === 'scan') return renderScanView();
  if (S.tab === 'plan') return renderPlanView();
  if (S.tab === 'preview') return renderPreviewView();
  if (S.tab === 'execute') return renderExecuteView();
  return renderSettingsView();
}

function rerenderKeepScroll() {
  const main = document.querySelector('.main');
  const top = main ? main.scrollTop : 0;
  render();
  const main2 = document.querySelector('.main');
  if (main2) main2.scrollTop = top;
}

// ---------- 扫描 ----------

function svgIcon(svg, cls) {
  const el = h('span', { class: cls || 'icon-svg', 'aria-hidden': 'true' });
  el.innerHTML = svg;
  return el;
}

function renderScanView() {
  const nodes = [];
  const ds = S.dataset;
  const sc = S.scan;

  if (sc.running) {
    nodes.push(h('section', { class: 'card hero-card' },
      h('div', { class: 'hero-head' },
        h('div', { class: 'hero-icon scanning' }, h('span', { class: 'spinner big' })),
        h('div', { class: 'grow' },
          h('div', { class: 'hero-title', text: '正在扫描抖音收藏' }),
          h('div', { class: 'hero-sub', text: '只读读取，不会修改任何收藏；大约需要 2 分钟' })
        )
      ),
      h('div', { class: 'status-line', style: 'margin-top:12px' }, h('span', { class: 'spinner' }), h('span', { id: 'scan-status', text: sc.status || '准备读取…' })),
      h('div', { class: 'row', style: 'margin-top:10px' },
        h('button', { class: 'btn danger', type: 'button', on: { click: () => { S.scan.stop = true; setText('scan-status', '正在停止：等当前请求返回后结束…'); } } }, '停止扫描')
      ),
      h('details', { class: 'log-details', open: true },
        h('summary', { text: '运行日志' }),
        h('pre', { class: 'log-pre', id: 'scan-log', text: (sc.log || []).join('\n') || '日志会显示在这里' })
      )
    ));
    return nodes;
  }

  if (!ds) {
    nodes.push(h('section', { class: 'card hero-card' },
      h('div', { class: 'hero-icon' }, svgIcon('<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7.5A2.5 2.5 0 0 1 6 5h3.6l1.8 2H18a2.5 2.5 0 0 1 2.5 2.5v7A2.5 2.5 0 0 1 18 19H6a2.5 2.5 0 0 1-2.5-2.5z"/><path d="M12 10.5v5M9.5 13h5"/></svg>')),
      h('div', { class: 'hero-title', text: '把抖音收藏读进来' }),
      h('div', { class: 'hero-desc' }, '先在浏览器打开并登录 ', h('b', { text: 'www.douyin.com' }), '（推荐「我的收藏」页面），然后点下面的按钮。扫描只读，不会改动你的收藏和收藏夹。'),
      h('div', { class: 'hero-steps' },
        h('span', { text: '1. 打开并登录抖音网页版' }),
        h('span', { text: '2. 点「开始扫描」，约 2 分钟' }),
        h('span', { text: '3. AI 归类 → 确认 → 执行' })
      ),
      sc.status && sc.status.indexOf('扫描失败') === 0 ? h('div', { class: 'hintbox danger', style: 'margin-top:10px', text: sc.status }) : null,
      h('button', { class: 'btn primary btn-block', style: 'margin-top:12px', type: 'button', on: { click: startScan } }, '开始扫描'),
      h('div', { class: 'status-line' }, h('span', { id: 'scan-status', text: sc.status || '尚未扫描' }))
    ));
    return nodes;
  }

  const pool = poolStats();
  const scanStatus = sc.status || '已就绪';
  nodes.push(h('section', { class: 'card' },
    h('div', { class: 'card-title' },
      h('span', null, '收藏已扫描'),
      h('span', { class: 'row', style: 'gap:6px;flex-wrap:wrap;justify-content:flex-end' },
        h('span', { class: 'tiny muted', text: '上次：' + fmtDateTime(ds.scannedAt) }),
        h('span', { class: 'badge ' + (scanStatus.indexOf('扫描失败') === 0 ? 'b-red' : 'b-green'), id: 'scan-status', text: scanStatus })
      )
    ),
    h('div', { class: 'stat-grid' },
      statBox(ds.stats.favorites, '全部收藏'),
      statBox(ds.stats.folders, '收藏夹'),
      statBox(ds.stats.inFoldersDistinct, '夹内视频(去重)'),
      statBox(ds.stats.unclassified, '未分类')
    ),
    ds.stats.unreadableFolders ? h('div', { class: 'hintbox warn', style: 'margin-top:10px', text: '有 ' + ds.stats.unreadableFolders + ' 个收藏夹显示有内容但读不到（可能是失效内容），已按锁定处理，不影响其它整理。' }) : null,
    h('div', { class: 'hintbox info', style: 'margin-top:10px' }, '纳入整理的候选共 ', h('b', { text: String(pool.total) }), ' 条：未分类 ', h('b', { text: String(pool.unclassified) }), ' 条 + 已勾选收藏夹内 ', h('b', { text: String(pool.fromChecked) }), ' 条。', ds.stats.duplicates ? ' 另有 ' + ds.stats.duplicates + ' 条疑似重复（仅提示，不会自动删除）。' : ''),
    h('div', { class: 'row', style: 'margin-top:12px;gap:8px;flex-wrap:wrap' },
      h('button', { class: 'btn primary grow', type: 'button', on: { click: () => { S.tab = 'plan'; render(); } } }, '下一步：AI 归类 →'),
      h('button', { class: 'btn ghost', type: 'button', on: { click: startScan } }, '重新扫描')
    ),
    (sc.log && sc.log.length) ? h('details', { class: 'log-details' }, h('summary', { text: '查看上次扫描日志' }), h('pre', { class: 'log-pre', id: 'scan-log', text: sc.log.join('\n') })) : null
  ));

  const checked = new Set(S.settings.sourceFolderIds || []);
  const readableFolders = (ds.folders || []).filter((f) => !f.unreadable);
  const checkedCount = (ds.folders || []).filter((f) => checked.has(f.id)).length;
  const checkedReadable = readableFolders.filter((f) => checked.has(f.id)).length;
  const allChecked = readableFolders.length > 0 && checkedReadable === readableFolders.length;
  const list = h('div', { class: 'folder-list' });
  for (const f of ds.folders || []) {
    const isChecked = checked.has(f.id);
    list.appendChild(h('label', { class: 'folder-row' + (f.unreadable ? ' disabled' : '') },
      h('input', {
        type: 'checkbox', checked: isChecked, disabled: !!f.unreadable,
        on: { change: (e) => toggleSourceFolder(f.id, e.target.checked) }
      }),
      h('div', { class: 'grow' },
        h('div', { class: 'folder-name', text: f.name + (f.unreadable ? '（内容读不到）' : '') }),
        h('div', { class: 'folder-meta', text: (f.count || 0) + ' 条' + (f.unreadable ? ' · 内容读不到，已跳过' : (isChecked ? ' · 夹内视频参与整理（会重新归类）' : ' · 未勾选：夹内视频不动，仍可作为归类目标')) })
      )
    ));
  }
  nodes.push(h('section', { class: 'card' },
    h('div', { class: 'card-title' },
      h('span', null, '整理范围'),
      h('span', { class: 'row', style: 'gap:6px' },
        h('span', { class: 'badge b-blue', id: 'scope-count', text: '已勾选 ' + checkedCount + ' 个' }),
        h('button', { class: 'btn ghost btn-sm', type: 'button', disabled: allChecked, title: '把所有能读到的收藏夹都纳入整理', on: { click: () => setAllSourceFolders(true) } }, '全选'),
        h('button', { class: 'btn ghost btn-sm', type: 'button', disabled: checkedCount === 0, title: '只整理未分类收藏', on: { click: () => setAllSourceFolders(false) } }, '清空')
      )
    ),
    h('div', { class: 'field-hint', style: 'margin-bottom:8px', text: '默认只整理「未分类」收藏。如果有些收藏夹以前分得比较随意，可以点「全选」或勾选那几个收藏夹：夹内视频会一起参与 AI 重新归类，放错夹的会被移到更合适的收藏夹（从原夹移出，不是复制）；原本已经分对的会保留并跳过。未勾选的收藏夹保持锁定：夹内视频不动，但仍可作为归类目标。' }),
    (allChecked && checkedReadable > 0) ? h('div', { class: 'hintbox info', style: 'margin-bottom:8px' },
      '已勾选全部收藏夹：', h('b', { text: String(pool.total) }), ' 条视频都会参与重新归类（未分类 ', String(pool.unclassified), ' 条 + 收藏夹内 ', String(pool.fromChecked), ' 条）。重新分类后，仍在原夹的条目在执行时会自动跳过，不会重复移动。'
    ) : null,
    list
  ));
  return nodes;
}

async function toggleSourceFolder(folderId, checked) {
  const set = new Set(S.settings.sourceFolderIds || []);
  if (checked) set.add(folderId); else set.delete(folderId);
  S.settings.sourceFolderIds = Array.from(set);
  saveSettingsSoon();
  recompute();
  rerenderKeepScroll();
}

// 一键勾选/清空收藏夹：全选只包含能读到内容的收藏夹
async function setAllSourceFolders(selectAll) {
  if (!S.dataset) return;
  if (selectAll) {
    S.settings.sourceFolderIds = (S.dataset.folders || []).filter((f) => !f.unreadable).map((f) => f.id);
  } else {
    S.settings.sourceFolderIds = [];
  }
  saveSettingsSoon();
  recompute();
  rerenderKeepScroll();
}

async function startScan() {
  if (S.scan.running) return;
  S.scan = { running: true, stop: false, status: '准备读取…', log: [] };
  render();
  const logEl = document.getElementById('scan-log');
  const pushLog = (line) => {
    S.scan.log.push('[' + fmtClock() + '] ' + line);
    if (S.scan.log.length > 200) S.scan.log.shift();
    if (logEl) { logEl.textContent = S.scan.log.join('\n'); logEl.scrollTop = logEl.scrollHeight; }
  };
  try {
    const ds = await scanAll({
      stop: () => S.scan.stop,
      onEvent: (ev) => {
        if (ev.type === 'status') { S.scan.status = ev.text; setText('scan-status', ev.text); }
        else if (ev.type === 'log') pushLog(ev.text);
      }
    });
    S.dataset = ds;
    await store.saveKey(store.STORAGE_KEYS.dataset, ds);
    S.scan.running = false;
    S.scan.status = '扫描完成';
    recompute();
    render();
    toast('扫描完成：' + ds.stats.favorites + ' 条收藏，未分类 ' + ds.stats.unclassified + ' 条', 'success');
  } catch (err) {
    S.scan.running = false;
    if (err && err.stopped) {
      S.scan.status = '已停止（未保存本次扫描）';
      toast('已停止扫描', 'info');
    } else {
      S.scan.status = '扫描失败：' + (err && err.message ? err.message : String(err));
      pushLog('✗ ' + S.scan.status);
      toast(S.scan.status, 'error', 5600);
    }
    render();
  }
}

// ---------- 方案 / 分类 ----------

function resetNonManualAssignments() {
  for (const id of Object.keys(S.assignments)) {
    const a = S.assignments[id];
    if (a && (a.via === 'manual' || a.moved)) continue;
    delete S.assignments[id];
  }
}

function renderClassResultBadges(cs) {
  return h('div', { class: 'row tiny', style: 'gap:6px 8px' },
    h('span', { class: 'badge b-green', text: '自动 ' + cs.auto }),
    h('span', { class: 'badge b-amber', text: '待确认 ' + cs.review }),
    h('span', { class: 'badge b-gray', text: '未分类 ' + (cs.unclassified + cs.pending) }),
    h('span', { class: 'badge b-purple', text: '规则 ' + cs.rule }),
    h('span', { class: 'badge b-blue', text: '手动 ' + cs.manual }),
    cs.uncollect ? h('span', { class: 'badge b-red', text: '取消收藏 ' + cs.uncollect }) : null,
    h('span', { class: 'badge b-slate', text: '已跳过 ' + cs.skipped }),
    cs.moved ? h('span', { class: 'badge b-teal', text: '已移入 ' + cs.moved }) : null
  );
}

function renderPlanView() {
  const ds = S.dataset;
  if (!ds) return [emptyCard('还没有收藏数据', '先去「扫描」页读取一次抖音收藏。', '去扫描', () => { S.tab = 'scan'; render(); })];
  const cs = candidateStats();
  const modelMissing = !S.settings.apiKey || !S.settings.model;
  const presetCount = store.parsePresetCategories(S.settings.presetText).length;
  const nodes = [];

  nodes.push(h('section', { class: 'card' },
    h('div', { class: 'card-title' },
      h('span', null, '本次归类设置'),
      h('button', { class: 'linkbtn', type: 'button', on: { click: () => { S.tab = 'settings'; render(); } } }, '调整设置')
    ),
    h('div', { class: 'meta-grid' },
      h('div', { class: 'meta-item meta-wide' }, h('span', { class: 'meta-k', text: '模型' }), h('span', { class: 'meta-v', text: S.settings.model || '未设置' })),
      h('div', { class: 'meta-item' }, h('span', { class: 'meta-k', text: '待处理' }), h('span', { class: 'meta-v', text: cs.total + ' 条' })),
      h('div', { class: 'meta-item' }, h('span', { class: 'meta-k', text: '新建收藏夹' }), h('span', { class: 'meta-v', text: S.settings.allowNewFolders ? '最多 ' + S.settings.maxNewFolders + ' 个' : '不允许' })),
      h('div', { class: 'meta-item' }, h('span', { class: 'meta-k', text: '置信度' }), h('span', { class: 'meta-v', text: '自动 ≥ ' + S.settings.highThreshold + ' · 待确认 ≥ ' + S.settings.lowThreshold + (S.settings.autoAcceptReview !== false ? '（自动归入）' : '（需人工确认）') })),
      h('div', { class: 'meta-item' }, h('span', { class: 'meta-k', text: '预设 / 规则' }), h('span', { class: 'meta-v', text: presetCount + ' 个 / ' + S.settings.rules.length + ' 条' }))
    ),
    modelMissing ? h('div', { class: 'hintbox warn', style: 'margin-top:10px' }, '还没有配置 API Key 或模型名，请先到 ', h('button', { class: 'linkbtn', type: 'button', on: { click: () => { S.tab = 'settings'; render(); } } }, '设置'), ' 填写。') : null
  ));

  if (cs.total === 0) {
    nodes.push(h('section', { class: 'card' }, h('div', { class: 'empty' },
      h('div', { class: 'big', text: '没有待整理的候选' }),
      h('div', { text: '全部收藏可能都已整理完，或者都在未勾选的收藏夹里。' }),
      h('div', { class: 'row', style: 'justify-content:center;margin-top:10px' },
        h('button', { class: 'btn ghost btn-sm', type: 'button', on: { click: () => { S.tab = 'scan'; render(); } } }, '去扫描页调整范围')
      )
    )));
    return nodes;
  }

  // 第 1 步：收藏夹方案
  const planCard = h('section', { class: 'card step-card' },
    h('div', { class: 'step-head' },
      h('span', { class: 'step-num', text: '1' }),
      h('div', { class: 'grow' },
        h('div', { class: 'step-title', text: '收藏夹方案' }),
        h('div', { class: 'step-sub', text: 'AI 根据已有收藏夹和你的偏好，决定这次可以归到哪些收藏夹' })
      )
    )
  );
  if (S.planBusy) {
    planCard.appendChild(h('div', { class: 'status-line' }, h('span', { class: 'spinner' }), h('span', { id: 'plan-status', text: planStatusText() })));
    planCard.appendChild(h('div', { class: 'row', style: 'margin-top:8px' },
      h('button', { class: 'btn ghost btn-sm', type: 'button', on: { click: cancelPlan } }, '取消生成'),
      h('span', { class: 'field-hint', text: '模型较慢时会自动重试；若一直等不到，可取消后换一个更快的模型。' })
    ));
  } else if (!S.plan) {
    planCard.appendChild(h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
      h('button', { class: 'btn primary', type: 'button', disabled: modelMissing, on: { click: () => makePlan(true) } }, '生成分类方案'),
      h('button', { class: 'btn ghost', type: 'button', on: { click: () => makePlan(false) } }, '不用模型')
    ));
    planCard.appendChild(h('div', { class: 'field-hint', style: 'margin-top:7px', text: '「不用模型」= 直接用已有收藏夹 + 预设分类，不新建收藏夹。已有收藏夹始终保留在可选列表里（新建数量受设置限制）。' }));
    if (S.planError) planCard.appendChild(h('div', { class: 'hintbox warn', style: 'margin-top:8px', text: '上次生成方案失败：' + S.planError }));
  } else {
    const plan = S.plan;
    const counts = { existing: 0, preset: 0, 'new': 0 };
    for (const f of plan.folders || []) counts[f.source] = (counts[f.source] || 0) + 1;
    planCard.appendChild(h('div', { class: 'hintbox info' }, '方案：已有 ' + counts.existing + ' 个 · 预设 ' + counts.preset + ' 个 · 新建 ' + counts['new'] + ' 个' + (plan.notes ? '。' + plan.notes : '')));
    const pf = h('div', { class: 'folder-list' });
    for (const f of plan.folders || []) {
      const badge = f.source === 'existing' ? h('span', { class: 'badge b-gray', text: '已有' }) : (f.source === 'preset' ? h('span', { class: 'badge b-teal', text: '预设' }) : h('span', { class: 'badge b-purple', text: '新建' }));
      pf.appendChild(h('div', { class: 'folder-row' },
        h('div', { class: 'grow' },
          h('div', { class: 'folder-name' }, f.name, ' ', badge),
          f.desc ? h('div', { class: 'folder-meta', text: f.desc }) : null
        ),
        f.source !== 'existing' ? h('button', { class: 'linkbtn', type: 'button', title: '从方案中移除', on: { click: () => removePlanFolder(f.name) } }, '移除') : null
      ));
    }
    planCard.appendChild(pf);
    planCard.appendChild(h('div', { class: 'row', style: 'margin-top:10px;gap:6px;flex-wrap:wrap' },
      h('button', { class: 'btn ghost btn-sm', type: 'button', disabled: modelMissing, on: { click: () => makePlan(true) } }, '重新生成方案'),
      h('button', { class: 'btn ghost btn-sm', type: 'button', on: { click: () => makePlan(false) } }, '不用模型')
    ));
    if (S.planError) planCard.appendChild(h('div', { class: 'hintbox warn', style: 'margin-top:8px', text: '上次生成方案失败：' + S.planError }));
  }
  nodes.push(planCard);

  // 第 2 步：AI 分类
  const clsCard = h('section', { class: 'card step-card' },
    h('div', { class: 'step-head' },
      h('span', { class: 'step-num', text: '2' }),
      h('div', { class: 'grow' },
        h('div', { class: 'step-title', text: 'AI 分类' }),
        h('div', { class: 'step-sub', text: '按标题、描述、话题和作者，把每条视频归入合适的收藏夹' })
      )
    )
  );
  if (S.classify.running) {
    clsCard.appendChild(h('div', { class: 'status-line' }, h('span', { class: 'spinner' }), h('span', { id: 'cls-status', text: S.classify.status || '正在分类…' })));
    clsCard.appendChild(h('div', { class: 'progress' }, h('div', { class: 'progress-bar', id: 'cls-bar', style: 'width:0%' })));
    clsCard.appendChild(h('div', { class: 'row' }, h('button', { class: 'btn danger btn-sm', type: 'button', on: { click: () => { S.classify.stop = true; } } }, '停止分类')));
    clsCard.appendChild(h('details', { class: 'log-details', open: true }, h('summary', { text: '分类日志' }), h('pre', { class: 'log-pre', id: 'cls-log', text: (S.classify.log || []).join('\n') || '分类日志会显示在这里' })));
  } else if (!S.plan) {
    clsCard.appendChild(h('div', { class: 'field-hint', text: '先完成上面的收藏夹方案，才能开始分类。' }));
  } else {
    const already = Object.values(S.assignments).some((a) => a && a.via === 'llm' && !a.moved);
    clsCard.appendChild(h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
      h('button', { class: 'btn primary', type: 'button', disabled: modelMissing, on: { click: startClassify } }, already ? '重新分类' : '开始 AI 分类')
    ));
    clsCard.appendChild(h('div', { class: 'field-hint', style: 'margin-top:7px', text: '共 ' + cs.total + ' 条候选，每批 20 条依次发送；分类过程中请不要关闭侧边栏。' }));
  }
  nodes.push(clsCard);

  if (!S.classify.running && cs.results > 0) {
    const meta = S.classifyResult;
    nodes.push(h('section', { class: 'card result-card' },
      h('div', { class: 'card-title', text: '分类结果' }),
      renderClassResultBadges(cs),
      meta ? h('div', { class: 'field-hint', style: 'margin-top:6px', text: '模型：' + (meta.model || '—') + ' · tokens ' + (meta.tokens && meta.tokens.total ? meta.tokens.total : 0) + (meta.errors && meta.errors.length ? ' · ' + meta.errors.length + ' 条批次警告（相关条目已标未分类）' : '') + (meta.stopped ? ' · 已手动停止，未处理条目保持待分类' : '') }) : null,
      h('button', { class: 'btn primary btn-block', style: 'margin-top:10px', type: 'button', on: { click: () => { S.tab = 'preview'; render(); } } }, '去预览调整 →')
    ));
  }
  return nodes;
}

function planStatusText() {
  const sec = Math.max(0, Math.round((Date.now() - (S.planStartedAt || Date.now())) / 1000));
  let t = '正在调用模型归纳主题并生成收藏夹方案…已等待 ' + sec + ' 秒';
  if (S.planAttempt > 1) t += '（第 ' + S.planAttempt + '/3 次请求，前一次超时或失败后自动重试）';
  return t;
}

function updatePlanStatus() {
  const el = document.getElementById('plan-status');
  if (!el || !S.planBusy) return;
  el.textContent = planStatusText();
}

function cancelPlan() {
  if (S.planAbort) {
    try { S.planAbort.abort(); } catch (err) { /* ignore */ }
  }
}

async function makePlan(useLLM) {
  if (!S.dataset) return;
  if (!S.candidates.length) { toast('没有待整理候选', 'warn'); return; }
  if (S.planBusy || S.classify.running) return;
  if (useLLM) {
    if (!S.settings.apiKey || !S.settings.model) { toast('请先在「设置」里填写 API Key 和模型名', 'warn'); return; }
    if (!(await ensureApiAccess())) return;
  }
  const hadNonManual = Object.values(S.assignments).some((a) => a && !a.moved && a.via !== 'manual');
  if (S.plan && hadNonManual) {
    const ok = await confirmModal({ title: '重新生成方案？', message: '会清除之前的自动分类结果（手动调整保留），并需要重新分类。', confirmText: '重新生成' });
    if (!ok) return;
  }
  if (useLLM) {
    S.planBusy = true;
    S.planError = '';
    S.planStartedAt = Date.now();
    S.planAttempt = 1;
    S.planAbort = new AbortController();
    clearInterval(planTimer);
    planTimer = setInterval(updatePlanStatus, 1000);
    render();
    try {
      const plan = await llm.generatePlan(S.settings, S.dataset, S.candidates, {
        signal: S.planAbort.signal,
        onAttempt: (n) => { S.planAttempt = n; updatePlanStatus(); }
      });
      S.plan = plan;
      S.planError = '';
      await store.saveKey(store.STORAGE_KEYS.plan, plan);
      resetNonManualAssignments();
      await saveAssignments();
      S.classifyResult = null;
      toast('方案已生成：建议新建 ' + plan.newFolderCount + ' 个收藏夹', 'success');
    } catch (err) {
      const isCancelled = !!(err && err.code === 'CANCELLED');
      if (isCancelled) {
        S.planError = '已取消生成方案。';
        toast('已取消生成方案', 'info');
      } else {
        const msg = err && err.message ? err.message : String(err);
        S.planError = msg;
        toast('生成方案失败：' + msg, 'error', 8000);
      }
    } finally {
      clearInterval(planTimer);
      planTimer = null;
      S.planBusy = false;
      S.planAbort = null;
      S.planAttempt = 0;
      render();
    }
  } else {
    S.planError = '';
    S.plan = llm.buildLocalPlan(S.settings, S.dataset);
    await store.saveKey(store.STORAGE_KEYS.plan, S.plan);
    if (hadNonManual) { resetNonManualAssignments(); await saveAssignments(); }
    S.classifyResult = null;
    toast('已使用已有收藏夹 + 预设分类生成方案', 'success');
    render();
  }
}

async function removePlanFolder(name) {
  if (!S.plan) return;
  S.plan.folders = (S.plan.folders || []).filter((f) => !(f.name === name && f.source !== 'existing'));
  S.plan.newFolderCount = (S.plan.folders || []).filter((f) => f.source === 'new').length;
  await store.saveKey(store.STORAGE_KEYS.plan, S.plan);
  let changed = false;
  for (const id of Object.keys(S.assignments)) {
    const a = S.assignments[id];
    if (a && a.via !== 'manual' && !a.moved && a.suggestedFolder === name) { delete S.assignments[id]; changed = true; }
  }
  if (changed) await saveAssignments();
  toast('已从方案移除「' + name + '」' + (changed ? '，相关条目需重新分类' : ''), 'info');
  rerenderKeepScroll();
}

async function startClassify() {
  if (S.classify.running || !S.plan || !S.dataset) return;
  if (!S.settings.apiKey || !S.settings.model) { toast('请先填写 API Key 与模型名', 'warn'); return; }
  if (!(await ensureApiAccess())) return;
  const cs0 = candidateStats();
  if (!cs0.total) { toast('没有待整理候选', 'warn'); return; }
  if (Object.values(S.assignments).some((a) => a && a.via === 'llm' && !a.moved)) {
    const ok = await confirmModal({ title: '重新分类？', message: '会保留手动调整，按当前方案和规则重新计算其余条目（会再次调用模型）。', confirmText: '重新分类' });
    if (!ok) return;
  }

  resetNonManualAssignments();
  applyRulesInternal();

  const itemsToClassify = [];
  for (const v of S.candidates) {
    const a = S.assignments[v.id];
    if (a && a.moved) continue;
    if (a && (a.via === 'manual' || a.status === 'rule' || a.status === 'skipped')) continue;
    // 把“当前所在收藏夹”一并交给模型：本来就在合适夹里的视频尽量保持不动，避免无谓搬运
    itemsToClassify.push({
      id: v.id,
      title: v.title,
      desc: v.desc,
      tags: v.tags,
      author: v.author,
      currentFolders: currentFolderNames(v.id)
    });
  }
  await saveAssignments();

  S.classify = { running: true, stop: false, status: '正在调用模型分类…', log: [] };
  render();
  const logEl = document.getElementById('cls-log');
  const pushLog = (line) => {
    S.classify.log.push('[' + fmtClock() + '] ' + line);
    if (S.classify.log.length > 120) S.classify.log.shift();
    if (logEl) { logEl.textContent = S.classify.log.join('\n'); logEl.scrollTop = logEl.scrollHeight; }
  };
  pushLog('需要模型判断 ' + itemsToClassify.length + ' 条；其余已由手动调整或规则处理');
  if (!itemsToClassify.length) {
    S.classify.running = false;
    S.classifyResult = { at: new Date().toISOString(), tokens: { total: 0 }, errors: [], stopped: false, model: S.settings.model };
    render();
    toast('所有候选都已由手动调整或规则确定，无需调用模型', 'info');
    return;
  }

  try {
    const run = await llm.classifyAll(S.settings, S.plan.folders, S.settings.prefText, itemsToClassify, {
      shouldStop: () => S.classify.stop,
      onProgress: (p) => {
        const txt = '分类中：第 ' + p.batchIndex + '/' + p.batches + ' 批 · 已处理 ' + p.done + '/' + p.total + ' 条 · tokens ' + (p.tokens.total || 0);
        S.classify.status = txt;
        setText('cls-status', txt);
        const bar = document.getElementById('cls-bar');
        if (bar) bar.style.width = (p.total ? Math.round((p.done / p.total) * 100) : 0) + '%';
        pushLog('第 ' + p.batchIndex + '/' + p.batches + ' 批完成，累计 ' + p.done + '/' + p.total);
      }
    });
    mergeClassifyResults(itemsToClassify, run);
    S.classifyResult = { at: new Date().toISOString(), tokens: run.tokens, errors: run.errors, stopped: run.stopped, model: S.settings.model };
    await saveAssignments();
    S.classify.running = false;
    render();
    const st = candidateStats();
    toast(run.stopped ? '已停止分类，已保留完成部分' : ('分类完成：自动 ' + st.auto + '，待确认 ' + st.review + '，未分类 ' + (st.unclassified + st.pending)), run.errors.length ? 'warn' : 'success', 4800);
  } catch (err) {
    S.classify.running = false;
    await saveAssignments();
    render();
    toast('分类失败：' + (err && err.message ? err.message : String(err)), 'error', 7000);
  }
}

function mergeClassifyResults(items, run) {
  const allowed = new Map(((S.plan && S.plan.folders) || []).map((f) => [normKey(f.name), f.name]));
  const attempted = new Set(run.attemptedIds || []);
  const failed = new Set(run.failedIds || []);
  const now = new Date().toISOString();
  for (const v of items) {
    const r = run.results[v.id];
    if (!r) {
      if (!attempted.has(v.id)) continue; // 被手动停止、还没轮到：保持待分类
      const a = S.assignments[v.id] || store.defaultAssignment();
      a.suggestedFolder = null;
      a.suggestedConfidence = null;
      a.suggestedReason = failed.has(v.id) ? '本批模型调用失败，可重新分类' : '模型未返回该条结果';
      a.llmTier = 'unclassified';
      a.via = 'llm';
      a.folder = null;
      a.status = 'unclassified';
      a.ruleId = null;
      a.updatedAt = now;
      S.assignments[v.id] = a;
      continue;
    }
    const a = S.assignments[v.id] || store.defaultAssignment();
    const folderRaw = r.folder === null || r.folder === undefined ? '' : String(r.folder).trim();
    const valid = folderRaw ? (allowed.get(normKey(folderRaw)) || null) : null;
    let conf = Number(r.confidence);
    if (!isFinite(conf)) conf = 0;
    conf = clamp(conf, 0, 1);
    a.suggestedFolder = valid;
    a.suggestedConfidence = Math.round(conf * 100) / 100;
    let reason = truncate(String(r.reason || '').trim(), 60);
    if (folderRaw && !valid) reason = ('模型建议“' + truncate(folderRaw, 16) + '”不在方案中；' + reason).trim();
    a.suggestedReason = reason;
    a.topic = truncate(String(r.topic || '').trim(), 20);
    a.llmTags = Array.isArray(r.tags) ? r.tags.slice(0, 3).map((x) => truncate(String(x), 12)) : [];
    let tier;
    if (!valid) tier = 'unclassified';
    else if (conf >= S.settings.highThreshold) tier = 'auto';
    else if (conf >= S.settings.lowThreshold) tier = S.settings.autoAcceptReview ? 'auto' : 'review';
    else tier = 'unclassified';
    a.llmTier = tier;
    a.via = 'llm';
    a.ruleId = null;
    if (tier === 'auto') { a.folder = valid; a.status = 'auto'; }
    else { a.folder = null; a.status = tier; }
    a.updatedAt = now;
    S.assignments[v.id] = a;
  }
}

// ---------- 预览 / 手动调整 ----------

function filteredPreviewIds() {
  const pv = S.preview;
  const q = pv.search.trim().toLowerCase();
  const ids = [];
  for (const v of S.candidates) {
    const a = S.assignments[v.id];
    if (a && a.moved) continue;
    const st = a ? a.status : 'pending';
    if (pv.filter === 'review' && st !== 'review') continue;
    if (pv.filter === 'unclassified' && !(st === 'unclassified' || st === 'pending')) continue;
    if (pv.filter === 'auto' && st !== 'auto') continue;
    if (pv.filter === 'rule' && st !== 'rule') continue;
    if (pv.filter === 'manual' && st !== 'manual') continue;
    if (pv.filter === 'uncollect' && st !== 'uncollect') continue;
    if (pv.filter === 'skipped' && st !== 'skipped') continue;
    const curFolder = a && a.folder ? a.folder : '';
    if (pv.folder === 'none' && curFolder) continue;
    if (pv.folder !== 'all' && pv.folder !== 'none' && normKey(curFolder) !== normKey(pv.folder)) continue;
    if (q) {
      const hay = (v.title + ' ' + v.desc + ' ' + v.author + ' ' + (v.tags || []).join(' ') + ' ' + (a && a.suggestedFolder ? a.suggestedFolder : '')).toLowerCase();
      if (!hay.includes(q)) continue;
    }
    ids.push(v.id);
  }
  return ids;
}

function renderPreviewView() {
  const ds = S.dataset;
  if (!ds) return [emptyCard('还没有收藏数据', '先去「扫描」页读取一次抖音收藏。', '去扫描', () => { S.tab = 'scan'; render(); })];
  const nodes = [];
  const cs = candidateStats();
  const pv = S.preview;

  const uncCount = unclassifiedIds().length;
  const uncWithSug = countUnclassifiedWithSuggestion();
  const allClear = cs.review === 0 && uncCount === 0;
  const uncSel = h('select', { class: 'input', id: 'pv-unc-target', style: 'height:30px;width:auto;max-width:170px;font-size:12px' },
    h('option', { value: '', text: '选择目标收藏夹…' }),
    knownFolderNames().map((n) => h('option', { value: n, text: n })),
    h('option', { value: '__new__', text: '＋ 新建收藏夹…' })
  );
  nodes.push(h('section', { class: 'card' },
    h('div', { class: 'card-title' },
      h('span', null, '确认归类结果'),
      (allClear && cs.executable > 0) ? h('span', { class: 'badge b-green', text: '可以执行' }) : null
    ),
    renderClassResultBadges(cs),
    (!cs.results && !cs.moved) ? h('div', { class: 'hintbox', style: 'margin-top:8px' }, '还没有分类结果。请先到「归类」页生成方案并运行 AI 分类；也可以现在手动指定。 ', h('button', { class: 'linkbtn', type: 'button', on: { click: () => { S.tab = 'plan'; render(); } } }, '去归类页')) : null,
    (cs.total === 0 && cs.moved > 0) ? h('div', { class: 'hintbox info', style: 'margin-top:8px', text: '当前候选已全部移入收藏夹。如需继续整理，可到「扫描」页重新扫描，或勾选其它收藏夹内的视频。' }) : null,
    (cs.review > 0) ? h('div', { class: 'row', style: 'margin-top:10px;flex-wrap:wrap;gap:6px' },
      h('button', { class: 'btn primary btn-sm', type: 'button', on: { click: acceptAllReview } }, '一键采纳待确认建议（' + cs.review + ' 条）')
    ) : null,
    (uncCount > 0) ? h('div', { class: 'unc-bar', style: 'margin-top:10px' },
      h('div', { class: 'unc-title', text: '未分类 ' + uncCount + ' 条，一键批量处理：' }),
      h('div', { class: 'row', style: 'flex-wrap:wrap;gap:6px' },
        uncSel,
        h('button', { class: 'btn ghost btn-sm', type: 'button', on: { click: () => assignAllUnclassified(document.getElementById('pv-unc-target').value) } }, '全部归入'),
        (uncWithSug > 0) ? h('button', { class: 'btn ghost btn-sm', type: 'button', on: { click: adoptAllUnclassifiedSuggestions } }, '按模型建议归入（' + uncWithSug + ' 条）') : null,
        h('button', { class: 'btn danger btn-sm', id: 'pv-unc-uncollect', type: 'button', title: '从这些未分类视频中勾选要取消收藏的条目', on: { click: pickUnclassifiedForUncollect } }, '选择取消收藏…')
      )
    ) : null,
    h('div', { class: 'field-hint', style: 'margin-top:8px', text: '「自动」「规则」「手动」会被移动整理；「取消收藏」会在执行时从收藏中移除（不可恢复）；「未分类」可用上面的一键按钮批量归入或取消收藏；「待确认」在设置里默认已自动按建议归入。' })
  ));

  const filterDefs = [['all', '全部'], ['review', '待确认'], ['unclassified', '未分类'], ['auto', '自动'], ['rule', '规则'], ['manual', '手动'], ['uncollect', '取消收藏'], ['skipped', '已跳过']];
  const filterCounts = { all: cs.total, review: cs.review, unclassified: cs.unclassified + cs.pending, auto: cs.auto, rule: cs.rule, manual: cs.manual, uncollect: cs.uncollect, skipped: cs.skipped };
  const chips = h('div', { class: 'chips' }, filterDefs.map(([id, label]) => h('button', {
    class: 'chip' + (pv.filter === id ? ' active' : ''), type: 'button',
    on: { click: () => { S.preview.filter = id; S.preview.limit = 60; render(); } }
  }, label + ' ' + (filterCounts[id] || 0))));

  const folderSel = h('select', {
    class: 'input', style: 'height:32px;width:auto;max-width:150px;font-size:12px', value: pv.folder,
    on: { change: (e) => { S.preview.folder = e.target.value; S.preview.limit = 60; render(); } }
  },
    h('option', { value: 'all', text: '全部收藏夹' }),
    h('option', { value: 'none', text: '未指定收藏夹' }),
    knownFolderNames().map((n) => h('option', { value: n, text: n }))
  );
  const searchInput = h('input', {
    class: 'input', type: 'search', placeholder: '搜索标题 / 作者 / 话题 / 建议夹', value: pv.search, style: 'height:32px',
    on: { input: (e) => { S.preview.search = e.target.value; S.preview.limit = 60; renderPreviewList(); } }
  });

  const bulkSelect = h('select', { class: 'input', id: 'pv-bulk-target', style: 'height:30px;width:auto;max-width:175px;font-size:12px' },
    h('option', { value: '', text: '选择目标收藏夹…' }),
    knownFolderNames().map((n) => h('option', { value: n, text: n })),
    h('option', { value: '__new__', text: '＋ 新建收藏夹…' })
  );

  nodes.push(h('section', { class: 'card toolbar-card' },
    chips,
    h('div', { class: 'row', style: 'gap:6px;flex-wrap:nowrap;margin-bottom:8px' }, h('div', { class: 'grow' }, searchInput), folderSel),
    h('details', { class: 'bulk-details' },
      h('summary', { text: '批量操作：全选 / 批量归入 / 新建收藏夹' }),
      h('div', { class: 'bulkbar' },
        h('div', { class: 'row', style: 'gap:6px;margin-top:8px' },
          h('button', { class: 'btn ghost btn-sm', type: 'button', on: { click: selectAllFiltered } }, '全选当前筛选'),
          h('span', { class: 'tiny muted', id: 'pv-bulk-count', text: '已选 ' + pv.selected.size + ' 条' }),
          h('span', { class: 'grow' }),
          h('button', { class: 'btn ghost btn-sm', type: 'button', on: { click: bulkAdoptSelected } }, '采纳所选建议'),
          h('button', { class: 'btn ghost btn-sm', type: 'button', on: { click: applyRulesClick } }, '重新应用规则')
        ),
        h('div', { class: 'row', style: 'gap:6px;margin-top:8px' },
          bulkSelect,
          h('button', { class: 'btn primary btn-sm', type: 'button', on: { click: () => bulkAssignSelected(document.getElementById('pv-bulk-target').value) } }, '批量归入'),
          h('button', { class: 'btn danger btn-sm', type: 'button', title: '把所选视频标记为取消收藏（执行时从收藏中移除，不可恢复）', on: { click: bulkUncollectSelected } }, '批量设为取消收藏')
        )
      )
    )
  ));

  nodes.push(h('section', { class: 'card list-card' }, h('div', { id: 'pv-list' }), h('div', { id: 'pv-more' })));

  const todoCount = cs.executable + cs.uncollect;
  if (todoCount > 0) {
    const todoParts = [];
    if (cs.executable > 0) todoParts.push('移动 ' + cs.executable + ' 条');
    if (cs.uncollect > 0) todoParts.push('取消收藏 ' + cs.uncollect + ' 条');
    nodes.push(h('div', { class: 'next-step' },
      h('div', { class: 'next-step-text', text: '已确认：' + todoParts.join('、') + (allClear ? '，全部处理完毕' : '；尚未处理的 ' + (cs.review + uncCount) + ' 条不会执行') }),
      h('button', { class: 'btn primary btn-block', type: 'button', on: { click: () => { S.tab = 'execute'; render(); } } }, '下一步：执行整理 →')
    ));
  } else if (cs.inPlace > 0 && cs.review === 0 && uncCount === 0) {
    nodes.push(h('div', { class: 'next-step' },
      h('div', { class: 'next-step-text', text: '已确认的 ' + cs.inPlace + ' 条本来就在目标收藏夹里，无需再移动。' })
    ));
  }
  return nodes;
}

function updateBulkCount() {
  const el = document.getElementById('pv-bulk-count');
  if (el) el.textContent = '已选 ' + S.preview.selected.size + ' 条';
}

function renderPreviewList() {
  const listEl = document.getElementById('pv-list');
  const moreEl = document.getElementById('pv-more');
  if (!listEl) return;
  const ids = filteredPreviewIds();
  const limit = S.preview.limit || 60;
  const show = ids.slice(0, limit);
  clearEl(listEl);
  if (!ids.length) {
    listEl.appendChild(h('div', { class: 'empty' }, h('div', { class: 'big', text: '没有符合条件的条目' }), h('div', { text: '换个筛选条件或搜索词试试。' })));
  }
  for (const id of show) listEl.appendChild(buildVideoRow(id));
  clearEl(moreEl);
  if (ids.length > limit) {
    moreEl.appendChild(h('button', { class: 'btn ghost', style: 'width:100%;margin-top:6px', type: 'button', on: { click: () => { S.preview.limit += 60; renderPreviewList(); } } }, '加载更多（还有 ' + (ids.length - limit) + ' 条）'));
  }
  updateBulkCount();
}

function buildTargetSelect(id, a) {
  const names = knownFolderNames();
  const isUncollect = !!(a && a.status === 'uncollect');
  const cur = a && a.folder ? a.folder : '';
  const canonical = isUncollect ? '__uncollect__' : (cur ? (names.find((n) => normKey(n) === normKey(cur)) || '') : '');
  const opts = [h('option', { value: '', text: '未指定（不执行）' })];
  for (const n of names) opts.push(h('option', { value: n, text: n }));
  opts.push(h('option', { value: '__uncollect__', text: '取消收藏（移出收藏）' }));
  opts.push(h('option', { value: '__new__', text: '＋ 新建收藏夹…' }));
  return h('select', { value: canonical, title: '选择要归入的收藏夹，或取消收藏', on: { change: (e) => applyManualTarget(id, e.target.value) } }, opts);
}

function buildVideoRow(id) {
  const v = S.videoMap.get(id);
  const a = S.assignments[id] || null;
  const st = a ? a.status : 'pending';
  const meta = STATUS_META[st] || STATUS_META.pending;
  const cb = h('input', {
    type: 'checkbox', checked: S.preview.selected.has(id),
    on: {
      change: (e) => {
        if (e.target.checked) S.preview.selected.add(id); else S.preview.selected.delete(id);
        updateBulkCount();
      }
    }
  });
  const headRow = h('div', { class: 'row', style: 'gap:5px;align-items:center' },
    h('span', { class: 'badge ' + meta.cls, text: meta.label }),
    a && a.topic ? h('span', { class: 'tiny muted', text: '主题：' + a.topic }) : null
  );
  const titleLink = h('a', {
    class: 'vtitle', href: 'https://www.douyin.com/video/' + encodeURIComponent(id),
    target: '_blank', rel: 'noopener noreferrer', text: v.title, title: v.title
  });
  const metaParts = [v.author];
  if (v.durationMs) metaParts.push(fmtDuration(v.durationMs));
  if (v.isImage) metaParts.push('图文');
  if (S.dupSet.has(id)) metaParts.push('疑似重复（仅提示）');
  if ((v.tags || []).length) metaParts.push(v.tags.slice(0, 3).map((t) => '#' + t).join(' '));
  const main = h('div', { class: 'vmain' },
    headRow,
    titleLink,
    h('div', { class: 'vmeta', text: metaParts.join(' · ') })
  );
  const curNames = currentFolderNames(id);
  if (curNames.length) {
    const sameAsSuggested = !!(a && a.suggestedFolder && curNames.some((n) => normKey(n) === normKey(a.suggestedFolder)));
    main.appendChild(h('div', { class: 'vcurrent' + (sameAsSuggested ? ' same' : ''), text: '当前在「' + curNames.join('」「') + '」' + (sameAsSuggested ? ' · 已在建议的收藏夹，不会重复移动' : '') }));
  }
  if (st === 'uncollect') {
    main.appendChild(h('div', { class: 'vuncollect', text: '将取消收藏：执行时从你的收藏中移除（同时移出所在收藏夹），不可恢复' }));
  }
  if (a && a.suggestedFolder) {
    main.appendChild(h('div', { class: 'vsuggest', text: '建议归入「' + a.suggestedFolder + '」' + (a.suggestedConfidence != null ? ' · 置信度 ' + pct(a.suggestedConfidence) : '') + (a.suggestedReason ? ' · ' + a.suggestedReason : '') }));
  }
  const ctrl = h('div', { class: 'vcontrols' }, buildTargetSelect(id, a));
  const isConfirmed = a && a.folder && ['auto', 'rule', 'manual'].includes(a.status);
  if (a && a.suggestedFolder && !(isConfirmed && normKey(a.folder) === normKey(a.suggestedFolder))) {
    ctrl.appendChild(h('button', { class: 'linkbtn', type: 'button', on: { click: () => adoptSuggestion(id) } }, '采纳建议'));
  }
  if (isConfirmed) {
    if ((v.tags || []).length) ctrl.appendChild(h('button', { class: 'linkbtn', type: 'button', title: '以后同话题都归入「' + a.folder + '」', on: { click: () => sinkRule(id, 'tag') } }, '＋话题规则'));
    if (v.author && v.author !== '未知作者') ctrl.appendChild(h('button', { class: 'linkbtn', type: 'button', title: '以后同作者都归入「' + a.folder + '」', on: { click: () => sinkRule(id, 'author') } }, '＋作者规则'));
  }
  main.appendChild(ctrl);
  return h('div', { class: 'vrow' }, cb, main);
}

async function resolveTargetFolder(raw) {
  let name = String(raw || '').replace(/^#+/, '').replace(/[\r\n\t]+/g, ' ').trim();
  if (!name) return { error: '请输入收藏夹名称' };
  if (Array.from(name).length > 15) return { error: '名称请控制在 15 个字以内' };
  const canon = knownFolderNames().find((n) => normKey(n) === normKey(name));
  return { name: canon || name };
}

async function applyManualTarget(id, rawValue) {
  const v = S.videoMap.get(id);
  if (!v) return;
  let value = rawValue;
  if (value === '__uncollect__') {
    const a0 = S.assignments[id] || store.defaultAssignment();
    if (a0.moved) return;
    a0.folder = null;
    a0.status = 'uncollect';
    a0.via = 'manual';
    a0.ruleId = null;
    a0.uncollected = false;
    a0.updatedAt = new Date().toISOString();
    S.assignments[id] = a0;
    await saveAssignments();
    rerenderKeepScroll();
    return;
  }
  if (value === '__new__') {
    const input = await promptModal({
      title: '新建收藏夹', label: '收藏夹名称', placeholder: '例如：AI 工具',
      hint: '最多 15 个字；如果与已有收藏夹同名，会直接使用已有收藏夹。', maxLength: 15,
      validate: (x) => (x ? null : '请输入收藏夹名称')
    });
    if (input === null) { renderPreviewList(); return; }
    const resolved = await resolveTargetFolder(input);
    if (resolved.error) { toast(resolved.error, 'warn'); renderPreviewList(); return; }
    value = resolved.name;
  }
  const a = S.assignments[id] || store.defaultAssignment();
  if (a.moved) return;
  if (!value) {
    a.folder = null;
    a.status = 'skipped';
    a.via = 'manual';
    a.ruleId = null;
  } else {
    const resolved = await resolveTargetFolder(value);
    if (resolved.error) { toast(resolved.error, 'warn'); return; }
    a.folder = resolved.name;
    a.status = 'manual';
    a.via = 'manual';
    a.ruleId = null;
  }
  a.updatedAt = new Date().toISOString();
  S.assignments[id] = a;
  await saveAssignments();
  rerenderKeepScroll();
}

async function adoptSuggestion(id) {
  const a = S.assignments[id];
  if (!a || !a.suggestedFolder || a.moved) return;
  a.folder = a.suggestedFolder;
  a.status = 'auto';
  a.via = 'manual';
  a.accepted = true;
  a.ruleId = null;
  a.updatedAt = new Date().toISOString();
  await saveAssignments();
  rerenderKeepScroll();
}

// 把全部仍在「待确认」且模型有建议的条目一次性采纳，归入可执行队列（不必逐条点击）
async function acceptAllReview() {
  const now = new Date().toISOString();
  let n = 0;
  for (const v of S.candidates) {
    const a = S.assignments[v.id];
    if (!a || a.moved || a.status !== 'review') continue;
    if (!a.suggestedFolder) continue;
    a.folder = a.suggestedFolder;
    a.status = 'auto';
    a.via = 'manual';
    a.accepted = true;
    a.ruleId = null;
    a.updatedAt = now;
    n += 1;
  }
  if (!n) { toast('没有可采纳的待确认建议', 'info'); return; }
  await saveAssignments();
  rerenderKeepScroll();
  toast('已采纳 ' + n + ' 条待确认建议，可直接执行', 'success');
}

function unclassifiedIds() {
  const out = [];
  for (const v of S.candidates) {
    const a = S.assignments[v.id];
    if (a && a.moved) continue;
    const st = a ? a.status : 'pending';
    if (st === 'unclassified' || st === 'pending') out.push(v.id);
  }
  return out;
}

function countUnclassifiedWithSuggestion() {
  let n = 0;
  for (const v of S.candidates) {
    const a = S.assignments[v.id];
    if (a && a.moved) continue;
    const st = a ? a.status : 'pending';
    if (st !== 'unclassified' && st !== 'pending') continue;
    if (a && a.suggestedFolder) n += 1;
  }
  return n;
}

// 把「未分类」里有模型建议（通常是置信度偏低）的条目一次性按建议归入
async function adoptAllUnclassifiedSuggestions() {
  const now = new Date().toISOString();
  let n = 0;
  for (const v of S.candidates) {
    const a = S.assignments[v.id];
    if (!a || a.moved) continue;
    if (a.status !== 'unclassified' && a.status !== 'pending') continue;
    if (!a.suggestedFolder) continue;
    a.folder = a.suggestedFolder;
    a.status = 'auto';
    a.via = 'manual';
    a.accepted = true;
    a.ruleId = null;
    a.updatedAt = now;
    n += 1;
  }
  if (!n) { toast('未分类条目里没有模型建议', 'info'); return; }
  await saveAssignments();
  rerenderKeepScroll();
  toast('已按模型建议归入 ' + n + ' 条未分类条目，可直接执行', 'success');
}

// 把全部「未分类 / 待分类」条目一次性归入指定收藏夹
async function assignAllUnclassified(rawTarget) {
  if (!rawTarget) { toast('先选择要归入的收藏夹', 'warn'); return; }
  let value = rawTarget;
  if (value === '__new__') {
    const input = await promptModal({
      title: '新建收藏夹', label: '收藏夹名称', placeholder: '例如：待整理',
      hint: '最多 15 个字；会用于全部未分类条目。', maxLength: 15,
      validate: (x) => (x ? null : '请输入收藏夹名称')
    });
    if (input === null) return;
    const resolved = await resolveTargetFolder(input);
    if (resolved.error) { toast(resolved.error, 'warn'); return; }
    value = resolved.name;
  } else {
    const resolved = await resolveTargetFolder(value);
    if (resolved.error) { toast(resolved.error, 'warn'); return; }
    value = resolved.name;
  }
  const now = new Date().toISOString();
  let n = 0;
  for (const v of S.candidates) {
    let a = S.assignments[v.id];
    if (a && a.moved) continue;
    const st = a ? a.status : 'pending';
    if (st !== 'unclassified' && st !== 'pending') continue;
    if (!a) a = store.defaultAssignment();
    a.folder = value;
    a.status = 'auto';
    a.via = 'manual';
    a.accepted = true;
    a.ruleId = null;
    a.updatedAt = now;
    S.assignments[v.id] = a;
    n += 1;
  }
  if (!n) { toast('没有未分类条目', 'info'); return; }
  await saveAssignments();
  rerenderKeepScroll();
  toast('已把 ' + n + ' 条未分类条目归入「' + value + '」，可直接执行', 'success');
}

// 把选中的条目标记为「取消收藏」：只改本地分类结果，真正取消收藏在「执行」页确认后才发请求
async function markUncollect(ids) {
  const now = new Date().toISOString();
  let n = 0;
  for (const id of ids) {
    if (!S.candidateIds.has(id)) continue;
    const a = S.assignments[id] || store.defaultAssignment();
    if (a.moved) continue;
    a.folder = null;
    a.status = 'uncollect';
    a.via = 'manual';
    a.ruleId = null;
    a.uncollected = false;
    a.updatedAt = now;
    S.assignments[id] = a;
    n += 1;
  }
  if (n) await saveAssignments();
  return n;
}

// 打开「选择要取消收藏的视频」弹窗：列出未分类条目，默认全部不勾选，由用户自己勾选要取消收藏的
async function pickUnclassifiedForUncollect() {
  const ids = unclassifiedIds();
  if (!ids.length) { toast('没有未分类条目', 'info'); return; }
  const selected = new Set();
  const boxes = new Map();
  const countEl = h('span', { class: 'tiny muted', id: 'pick-count' });
  const updateCount = () => { countEl.textContent = '已选 ' + selected.size + ' / ' + ids.length + ' 条'; };
  const syncBoxes = () => {
    for (const [id, cb] of boxes.entries()) cb.checked = selected.has(id);
    updateCount();
  };
  const listEl = h('div', { class: 'pick-list', id: 'pick-list' });
  for (const id of ids) {
    const v = S.videoMap.get(id);
    if (!v) continue;
    const cb = h('input', {
      type: 'checkbox', dataset: { id: id },
      on: { change: (e) => { if (e.target.checked) selected.add(id); else selected.delete(id); updateCount(); } }
    });
    boxes.set(id, cb);
    const metaParts = [v.author];
    if (v.durationMs) metaParts.push(fmtDuration(v.durationMs));
    if (v.isImage) metaParts.push('图文');
    if ((v.tags || []).length) metaParts.push(v.tags.slice(0, 3).map((t) => '#' + t).join(' '));
    listEl.appendChild(h('label', { class: 'pick-row' },
      cb,
      h('div', { class: 'grow' },
        h('div', { class: 'pick-title', text: v.title }),
        h('div', { class: 'pick-meta', text: metaParts.join(' · ') })
      )
    ));
  }
  updateCount();
  const body = h('div', null,
    h('div', { class: 'hintbox danger', style: 'margin-bottom:8px', text: '勾选要取消收藏的视频：会从你的收藏中移除，同时从所在收藏夹移出，不可恢复。这里只是标记，真正取消收藏还需要在「执行」页再确认一次。' }),
    h('div', { class: 'row', style: 'gap:6px;margin-bottom:7px;align-items:center' },
      h('button', { class: 'btn ghost btn-sm', type: 'button', id: 'pick-all', on: { click: () => { for (const id of ids) if (boxes.has(id)) selected.add(id); syncBoxes(); } } }, '全选'),
      h('button', { class: 'btn ghost btn-sm', type: 'button', id: 'pick-none', on: { click: () => { selected.clear(); syncBoxes(); } } }, '清空'),
      h('span', { class: 'grow' }),
      countEl
    ),
    listEl
  );
  const res = await showModal({
    title: '选择要取消收藏的视频',
    wide: true,
    body: body,
    actions: [
      { label: '取消', value: null, kind: 'ghost' },
      {
        label: '设为取消收藏', kind: 'danger', value: 'ok',
        onClick: () => {
          if (!selected.size) {
            toast('请先勾选要取消收藏的视频', 'warn');
            return false;
          }
          return true;
        }
      }
    ]
  });
  if (res !== 'ok' || !selected.size) return;
  const n = await markUncollect(Array.from(selected));
  if (!n) { toast('没有可标记的条目', 'info'); return; }
  rerenderKeepScroll();
  toast('已把 ' + n + ' 条标记为「取消收藏」，请到「执行」页确认执行', 'success', 4800);
}

// 批量把当前勾选的条目设为取消收藏（批量操作折叠区用）
async function bulkUncollectSelected() {
  if (!S.preview.selected.size) { toast('先勾选要处理的条目', 'warn'); return; }
  const ids = Array.from(S.preview.selected).filter((id) => S.candidateIds.has(id));
  if (!ids.length) { toast('所选条目里没有可处理的条目', 'info'); return; }
  const ok = await confirmModal({
    title: '把所选视频取消收藏？',
    body: h('div', null,
      h('p', { class: 'modal-text', text: '将把所选 ' + ids.length + ' 条视频标记为「取消收藏」：会从你的收藏中移除，同时从所在收藏夹移出。' }),
      h('div', { class: 'hintbox danger', style: 'margin-top:6px', text: '取消收藏不可恢复；真正取消收藏还需要在「执行」页再确认一次。' })
    ),
    confirmText: '设为取消收藏',
    danger: true
  });
  if (!ok) return;
  const n = await markUncollect(ids);
  if (!n) { toast('所选条目里没有可处理的条目', 'info'); return; }
  S.preview.selected.clear();
  rerenderKeepScroll();
  toast('已把 ' + n + ' 条标记为「取消收藏」，请到「执行」页确认执行', 'success', 4800);
}

function selectAllFiltered() {
  const ids = filteredPreviewIds();
  const allSelected = ids.length > 0 && ids.every((id) => S.preview.selected.has(id));
  if (allSelected) ids.forEach((id) => S.preview.selected.delete(id));
  else ids.forEach((id) => S.preview.selected.add(id));
  renderPreviewList();
}

async function bulkAdoptSelected() {
  if (!S.preview.selected.size) { toast('先勾选要处理的条目', 'warn'); return; }
  let n = 0;
  for (const id of Array.from(S.preview.selected)) {
    if (!S.candidateIds.has(id)) continue;
    const a = S.assignments[id];
    if (!a || a.moved || !a.suggestedFolder) continue;
    a.folder = a.suggestedFolder;
    a.status = 'auto';
    a.via = 'manual';
    a.accepted = true;
    a.ruleId = null;
    a.updatedAt = new Date().toISOString();
    n += 1;
  }
  if (!n) { toast('所选条目里没有可采纳的建议', 'info'); return; }
  await saveAssignments();
  S.preview.selected.clear();
  rerenderKeepScroll();
  toast('已采纳 ' + n + ' 条建议，可直接执行', 'success');
}

async function bulkAssignSelected(rawValue) {
  if (!S.preview.selected.size) { toast('先勾选要批量调整的条目', 'warn'); return; }
  let value = rawValue;
  if (!value) { toast('请先选择目标收藏夹', 'warn'); return; }
  if (value === '__new__') {
    const input = await promptModal({
      title: '新建收藏夹', label: '收藏夹名称', placeholder: '例如：AI 工具',
      hint: '最多 15 个字；会用于所选 ' + S.preview.selected.size + ' 条视频；与已有收藏夹同名时直接复用。', maxLength: 15,
      validate: (x) => (x ? null : '请输入收藏夹名称')
    });
    if (input === null) { renderPreviewList(); return; }
    const resolved = await resolveTargetFolder(input);
    if (resolved.error) { toast(resolved.error, 'warn'); return; }
    value = resolved.name;
  } else {
    const resolved = await resolveTargetFolder(value);
    if (resolved.error) { toast(resolved.error, 'warn'); return; }
    value = resolved.name;
  }
  let n = 0;
  for (const id of Array.from(S.preview.selected)) {
    if (!S.candidateIds.has(id)) continue;
    let a = S.assignments[id];
    if (a && a.moved) continue;
    if (!a) a = store.defaultAssignment();
    a.folder = value;
    a.status = 'manual';
    a.via = 'manual';
    a.ruleId = null;
    a.updatedAt = new Date().toISOString();
    S.assignments[id] = a;
    n += 1;
  }
  await saveAssignments();
  S.preview.selected.clear();
  rerenderKeepScroll();
  toast('已把 ' + n + ' 条手动归入「' + value + '」', 'success');
}

// ---------- 执行 ----------

function estimateExecSeconds(plan, batchSize) {
  let reqs = plan.newFolderNames.length;
  let verifyReqs = 0;
  for (const g of plan.groups) {
    const vids = g.items.filter((i) => i.itemType === 2).length;
    const imgs = g.items.length - vids;
    reqs += Math.ceil(vids / batchSize) + Math.ceil(imgs / batchSize);
    verifyReqs += Math.max(1, Math.ceil((g.items.length + 20) / 20));
  }
  const uc = (plan.uncollectItems || []).length;
  if (uc) reqs += Math.ceil(uc / 20) * 3;
  return Math.round(reqs * 3.4 + plan.newFolderNames.length * 2.2 + verifyReqs * 1.2 + 3);
}

function renderExecResultCard(batch) {
  const okN = batch.items.filter((i) => i.ok).length;
  const badN = batch.items.filter((i) => !i.ok).length;
  const uc = batch.uncollect || [];
  const ucOk = uc.filter((i) => i.ok).length;
  const ucBad = uc.filter((i) => !i.ok).length;
  const undoneOk = new Set(((batch.undo && batch.undo.items) || []).filter((u) => u.ok).map((u) => u.videoId));
  return card(
    h('div', { class: 'card-title' }, h('span', { text: '本次执行结果' }), h('span', { class: 'badge ' + (batch.status === 'done' ? 'b-green' : 'b-amber'), text: batch.status === 'done' ? '完成' : (batch.status === 'partial' ? '部分完成' : '已停止') })),
    h('div', { class: 'stat-grid' },
      statBox(okN, '成功移入'),
      statBox(badN, '失败 / 未确认'),
      statBox(batch.createdFolders.length, '新建收藏夹'),
      statBox(undoneOk.size, '已撤销')
    ),
    uc.length ? h('div', { class: 'field-hint', id: 'exec-uncollect-result', style: 'margin-top:7px', text: '取消收藏：成功 ' + ucOk + ' 条' + (ucBad ? '，失败 / 未确认 ' + ucBad + ' 条' : '') + '（不可撤销）' }) : null,
    batch.createdFolders.length ? h('div', { class: 'field-hint', style: 'margin-top:7px', text: '新建的私密收藏夹：' + batch.createdFolders.map((f) => '「' + f.name + '」').join('、') }) : null,
    Object.keys(batch.verify || {}).length ? h('div', { class: 'field-hint', style: 'margin-top:4px', text: '回读校验：' + Object.keys(batch.verify).map((k) => (batch.verify[k].folderName || '收藏夹') + (batch.verify[k].ok ? ' ✓' : ' ✗')).join(' · ') }) : null,
    h('div', { class: 'hintbox', style: 'margin-top:8px', text: '已移入的视频会从「预览」的待整理列表中隐藏；取消收藏的视频会从收藏与收藏夹中移除（不可恢复）。如需看到最新归属，建议重新扫描。' })
  );
}

function renderOpsHistory() {
  const batches = (S.ops && S.ops.batches) || [];
  const wrap = card(
    h('div', { class: 'card-title' }, h('span', { text: '执行记录' }), h('span', { class: 'tiny muted', text: batches.length ? '最近 ' + Math.min(batches.length, 10) + ' 次' : '' }))
  );
  if (!batches.length) {
    wrap.appendChild(h('div', { class: 'hintbox', text: '还没有执行过整理。每次执行都会记录成功/失败条目、回读校验和新建的收藏夹。' }));
    return wrap;
  }
  const statusTxt = { running: '执行中', done: '完成', partial: '部分完成', stopped: '已停止' };
  for (const b of batches.slice(0, 10)) {
    const okN = (b.items || []).filter((i) => i.ok).length;
    const badN = (b.items || []).filter((i) => !i.ok).length;
    const ucList = b.uncollect || [];
    const ucOkN = ucList.filter((i) => i.ok).length;
    const ucBadN = ucList.filter((i) => !i.ok).length;
    const eligible = eligibleUndoItems(b);
    const undoneOk = new Set(((b.undo && b.undo.items) || []).filter((u) => u.ok).map((u) => u.videoId));
    const verifyBad = b.verify && Object.keys(b.verify).some((k) => !b.verify[k].ok);
    const stLabel = b.status === 'running' && !S.execute.running ? '未完成' : (statusTxt[b.status] || b.status);
    const el = h('div', { class: 'op-card' },
      h('div', { class: 'row', style: 'justify-content:space-between' },
        h('b', { class: 'small', text: fmtDateTime(b.createdAt) }),
        h('span', { class: 'badge ' + (b.status === 'done' ? 'b-green' : (b.status === 'running' && S.execute.running ? 'b-blue' : 'b-amber')), text: stLabel })
      ),
      h('div', { class: 'tiny muted', style: 'margin-top:4px' }, '成功 ' + okN + ' 条' + (badN ? ' · 失败/未确认 ' + badN + ' 条' : '') + (ucList.length ? ' · 取消收藏 ' + ucOkN + ' 条' + (ucBadN ? '（失败 ' + ucBadN + '）' : '') : '') + (b.createdFolders && b.createdFolders.length ? ' · 新建：' + b.createdFolders.map((f) => '「' + f.name + '」').join('、') : '') + (undoneOk.size ? ' · 已撤销 ' + undoneOk.size + ' 条' : '')),
      (b.verify && Object.keys(b.verify).length) ? h('div', { class: 'tiny muted', style: 'margin-top:2px', text: '回读校验：' + Object.keys(b.verify).map((k) => {
        const v = b.verify[k];
        return (v.folderName || '收藏夹') + (v.ok ? ' ✓' : ' ✗' + (v.missing && v.missing.length ? (' 缺 ' + v.missing.length + ' 条') : (v.error ? '（' + truncate(v.error, 22) + '）' : '')));
      }).join(' · ') }) : null
    );
    if (eligible.length) {
      el.appendChild(h('div', { class: 'row', style: 'margin-top:6px' },
        h('button', { class: 'btn ghost btn-sm', type: 'button', on: { click: () => runUndo(b.id) } }, '撤销可撤销的 ' + eligible.length + ' 条')
      ));
    }
    if (badN || ucBadN || verifyBad) {
      const fails = (b.items || []).filter((i) => !i.ok).slice(0, 50);
      const ucFails = ucList.filter((i) => !i.ok).slice(0, 50);
      el.appendChild(h('details', { style: 'margin-top:5px' },
        h('summary', { class: 'tiny muted', text: '查看失败明细（' + (badN + ucBadN) + ' 条）' }),
        h('div', { class: 'tiny muted', style: 'margin-top:4px;line-height:1.7' },
          fails.map((i) => h('div', { text: '· ' + truncate(i.title || i.videoId, 26) + ' → ' + (i.toFolderName || '—') + '：' + (i.error || '失败') })),
          ucFails.map((i) => h('div', { text: '· [取消收藏] ' + truncate(i.title || i.videoId, 26) + '：' + (i.error || '失败') })),
          (fails.length + ucFails.length) > 0 ? null : h('div', { text: '没有条目级失败；回读校验异常：' + Object.keys(b.verify).filter((k) => !b.verify[k].ok).map((k) => (b.verify[k].folderName || '收藏夹') + '：' + (b.verify[k].error || '回读失败')).join('；') })
        )
      ));
    }
    wrap.appendChild(el);
  }
  return wrap;
}

function renderExecuteView() {
  const ds = S.dataset;
  if (!ds) return [emptyCard('还没有收藏数据', '先去「扫描」页读取一次抖音收藏。', '去扫描', () => { S.tab = 'scan'; render(); })];
  const ex = S.execute;
  const nodes = [];
  if (ex.running) {
    nodes.push(h('section', { class: 'card' },
      h('div', { class: 'card-title', text: '正在修改抖音收藏夹' }),
      h('div', { class: 'hintbox danger', text: '正在写入抖音收藏夹，请保持抖音标签页打开、不要关闭本面板或切换页面。' }),
      h('div', { class: 'status-line' }, h('span', { class: 'spinner' }), h('span', { id: 'exec-status', text: ex.status || '准备执行…' })),
      h('div', { class: 'progress' }, h('div', { class: 'progress-bar', id: 'exec-bar', style: 'width:0%' })),
      h('div', { class: 'row' }, h('button', { class: 'btn danger', type: 'button', on: { click: () => { S.execute.stop = true; setText('exec-status', '正在停止：完成当前请求后结束…'); } } }, '停止')),
      h('details', { class: 'log-details', open: true }, h('summary', { text: '执行日志' }), h('pre', { class: 'log-pre', id: 'exec-log', text: (ex.log || []).join('\n') || '执行日志会显示在这里' }))
    ));
    return nodes;
  }
  if (S.cleanup.running) {
    nodes.push(renderCleanupRunningCard());
    nodes.push(renderOpsHistory());
    return nodes;
  }

  const plan = buildExecutionPlan({ dataset: ds, assignments: S.assignments, candidateIds: S.candidateIds, settings: S.settings });
  const cs = candidateStats();
  const ucItems = plan.uncollectItems || [];
  const hasWork = plan.totalItems > 0 || ucItems.length > 0;
  if (ex.result) nodes.push(renderExecResultCard(ex.result));
  if (!(ex.result && !hasWork)) {
    const c = h('section', { class: 'card step-card' },
      h('div', { class: 'card-title' },
        h('span', null, '执行计划'),
        hasWork ? h('span', { class: 'badge ' + (ucItems.length ? 'b-red' : 'b-amber'), text: '确认后才会改动抖音' }) : null
      )
    );
    if (!hasWork) {
      const allInPlace = plan.skippedSame > 0 ? plan.skippedSame : 0;
      c.appendChild(h('div', { class: 'empty' },
        h('div', { class: 'big', text: allInPlace ? '已确认的条目都在目标收藏夹里' : '还没有可执行的条目' }),
        h('div', { text: allInPlace ? ('有 ' + allInPlace + ' 条已确认条目当前就在目标收藏夹里，不需要再移动。') : '需要先在「归类」里分类，并在「确认」里确认归入某个收藏夹；待确认和未分类的条目不会执行。' })
      ));
      if (cs.review || cs.unclassified || cs.pending) {
        c.appendChild(h('div', { class: 'hintbox', style: 'margin-top:8px', text: '当前还有 待确认 ' + cs.review + ' 条、未分类 ' + (cs.unclassified + cs.pending) + ' 条 未确认，不会执行。' }));
      }
      c.appendChild(h('div', { class: 'row' }, h('button', { class: 'btn ghost', type: 'button', on: { click: () => { S.tab = 'preview'; render(); } } }, '去预览确认')));
    } else {
      c.appendChild(h('div', { class: 'stat-grid' },
        statBox(plan.totalItems, '将移动的视频'),
        statBox(plan.groups.length, '目标收藏夹'),
        statBox(plan.newFolderNames.length, '将新建收藏夹'),
        statBox(cs.review + cs.unclassified + cs.pending, '未确认·不执行')
      ));
      if (ucItems.length) {
        c.appendChild(h('div', { class: 'hintbox danger', id: 'exec-uncollect-hint', style: 'margin-top:8px' },
          '另有 ', h('b', { text: String(ucItems.length) }), ' 条视频将取消收藏（从你的收藏中移除；若在收藏夹中也会一并移出，不可恢复，且无法自动撤销）。'
        ));
      }
      c.appendChild(h('div', { class: 'row', style: 'margin-top:9px;gap:6px' },
        h('span', { class: 'small muted', text: '本次最多执行' }),
        h('input', {
          class: 'input', type: 'number', min: '0', max: '1000', step: '1', value: String(S.settings.runLimit || 0),
          style: 'width:64px;height:28px;padding:0 6px',
          on: {
            change: (e) => {
              const n = Math.floor(Number(e.target.value));
              S.settings.runLimit = isFinite(n) ? clamp(n, 0, 1000) : 0;
              e.target.value = String(S.settings.runLimit);
              saveSettingsSoon();
              rerenderKeepScroll();
            }
          }
        }),
        h('span', { class: 'small muted', text: '条（0 = 全部）' }),
        h('span', { class: 'field-hint', text: '首次建议先填 10~20 试跑' })
      ));
      if (plan.skippedSame > 0) {
        c.appendChild(h('div', { class: 'hintbox', style: 'margin-top:8px' }, '有 ', h('b', { text: String(plan.skippedSame) }), ' 条已确认条目本来就在目标收藏夹里，会自动跳过、不重复移动。'));
      }
      if (plan.skippedByLimit > 0) {
        c.appendChild(h('div', { class: 'hintbox', style: 'margin-top:8px' }, '受本次上限限制：这次只执行 ' + (plan.totalItems + ucItems.length) + ' 条，还有 ', h('b', { text: String(plan.skippedByLimit) }), ' 条已确认条目留到下次执行。'));
      }
      const gl = h('div', { class: 'folder-list', style: 'margin-top:8px' });
      for (const g of plan.groups) {
        gl.appendChild(h('div', { class: 'exec-group' },
          h('div', { class: 'grow' },
            h('span', { class: 'folder-name', text: g.folderName }),
            g.isNew ? h('span', { class: 'badge b-purple', style: 'margin-left:6px', text: '新建 · 私密' }) : h('span', { class: 'badge b-gray', style: 'margin-left:6px', text: '已有' })
          ),
          h('span', { class: 'tiny muted', text: g.items.length + ' 条' })
        ));
      }
      if (ucItems.length) {
        gl.appendChild(h('div', { class: 'exec-group' },
          h('div', { class: 'grow' },
            h('span', { class: 'folder-name', text: '取消收藏（从收藏中移除）' }),
            h('span', { class: 'badge b-red', style: 'margin-left:6px', text: '不可恢复' })
          ),
          h('span', { class: 'tiny muted', text: ucItems.length + ' 条' })
        ));
      }
      c.appendChild(gl);
      const estSec = estimateExecSeconds(plan, S.settings.batchSize);
      c.appendChild(h('details', { class: 'risk-details', open: true },
        h('summary', { text: '执行前必读：会真实修改收藏夹，请先确认' }),
        h('div', { class: 'hintbox danger', style: 'margin-top:8px' },
          h('div', { text: '执行会真实修改你的抖音收藏夹：新建收藏夹（默认私密）并把视频移入。' }),
          h('div', { text: '移入后抖音没有提供「移回默认收藏夹」的接口：只有来自已勾选收藏夹的视频可以自动撤销，默认收藏夹来源的视频无法自动撤销，请确认方案无误。' }),
          ucItems.length ? h('div', { text: '取消收藏会把视频从你的收藏（及所在收藏夹）中移除，无法撤销。' }) : null,
          h('div', { text: '限速执行：每批最多 ' + S.settings.batchSize + ' 条，随机间隔数秒，异常自动停止；预计约 ' + Math.max(1, Math.ceil(estSec / 60)) + ' 分钟。' })
        )
      ));
      c.appendChild(h('div', { class: 'row', style: 'margin-top:10px;gap:8px' },
        h('button', { class: 'btn primary grow', type: 'button', on: { click: () => confirmAndExecute(plan) } }, '执行整理'),
        h('button', { class: 'btn ghost', type: 'button', on: { click: () => { S.tab = 'preview'; render(); } } }, '回到预览检查')
      ));
    }
    nodes.push(c);
  }
  nodes.push(renderCleanupCard());
  nodes.push(renderOpsHistory());
  return nodes;
}

// ---------- 清理空收藏夹 ----------

function emptyFolders() {
  if (!S.dataset) return [];
  return (S.dataset.folders || []).filter((f) => isDeletableEmptyFolder(f));
}

function cleanupResultText(r) {
  const parts = ['删除成功 ' + ((r && r.deleted) || []).length + ' 个'];
  if (r && r.skipped && r.skipped.length) parts.push('跳过 ' + r.skipped.length + ' 个');
  if (r && r.failed && r.failed.length) parts.push('失败 ' + r.failed.length + ' 个');
  return parts.join('，');
}

function renderCleanupRunningCard() {
  const c = S.cleanup;
  return h('section', { class: 'card step-card' },
    h('div', { class: 'card-title', text: '正在清理空收藏夹' }),
    h('div', { class: 'status-line' }, h('span', { class: 'spinner' }), h('span', { id: 'cleanup-status', text: c.status || '准备删除…' })),
    h('details', { class: 'log-details', open: true },
      h('summary', { text: '清理日志' }),
      h('pre', { class: 'log-pre', id: 'cleanup-log', text: (c.log || []).join('\n') || '清理日志会显示在这里' })
    )
  );
}

function renderCleanupCard() {
  const empties = emptyFolders();
  const last = S.cleanup.result;
  const cardEl = h('section', { class: 'card step-card', id: 'cleanup-card' },
    h('div', { class: 'card-title' },
      h('span', null, '清理空收藏夹'),
      empties.length ? h('span', { class: 'badge b-gray', text: '空夹 ' + empties.length + ' 个' }) : null
    )
  );
  cardEl.appendChild(h('div', { class: 'field-hint', style: 'margin-bottom:8px', text: '只列出最近扫描/刷新时数量为 0 的收藏夹。删除前会再次向抖音回读确认它们确实为空；删除后不可恢复（夹是空的，不会影响任何视频）。' }));

  if (last && ((last.deleted && last.deleted.length) || (last.skipped && last.skipped.length) || (last.failed && last.failed.length))) {
    const detailLines = [];
    for (const x of last.deleted || []) detailLines.push('已删除：「' + x.name + '」');
    for (const x of last.skipped || []) detailLines.push('跳过：「' + x.name + '」' + (x.reason ? '（' + x.reason + '）' : ''));
    for (const x of last.failed || []) detailLines.push('失败：「' + x.name + '」' + (x.error ? '（' + x.error + '）' : ''));
    const bad = (last.failed && last.failed.length) || last.verifyOk === false;
    cardEl.appendChild(h('div', { class: 'hintbox ' + (bad ? 'warn' : 'info'), id: 'cleanup-result', style: 'margin-bottom:8px' },
      h('div', null, '上次清理（' + fmtDateTime(last.at) + '）：' + cleanupResultText(last) + (last.verifyOk === false ? '；回读校验未通过' + (last.verifyError ? '：' + last.verifyError : '') : '；回读校验通过')),
      detailLines.length ? h('div', { class: 'tiny', style: 'margin-top:4px;line-height:1.7' }, detailLines.map((t) => h('div', { text: '· ' + t }))) : null
    ));
  }

  if (!empties.length) {
    cardEl.appendChild(h('div', { class: 'hintbox' }, '当前没有空收藏夹。刚整理完旧收藏夹的话，可以点「刷新列表」同步最新数量；如果抖音上新建了收藏夹，建议重新扫描一次。'));
    cardEl.appendChild(h('div', { class: 'row', style: 'margin-top:8px' },
      h('button', { class: 'btn ghost btn-sm', id: 'cleanup-refresh', type: 'button', disabled: S.cleanupRefreshBusy || anyRunning(), on: { click: refreshCleanupList } }, S.cleanupRefreshBusy ? '刷新中…' : '刷新列表')
    ));
    return cardEl;
  }

  const list = h('div', { class: 'folder-list', id: 'cleanup-list' });
  for (const f of empties) {
    list.appendChild(h('label', { class: 'folder-row' },
      h('input', { type: 'checkbox', checked: true, dataset: { id: f.id, name: f.name } }),
      h('div', { class: 'grow' },
        h('div', { class: 'folder-name', text: f.name }),
        h('div', { class: 'folder-meta', text: '0 条 · 空收藏夹（可删除）' })
      )
    ));
  }
  cardEl.appendChild(list);
  cardEl.appendChild(h('div', { class: 'field-hint', style: 'margin-top:6px', text: '默认全部勾选；不想删的取消勾选即可。' }));
  cardEl.appendChild(h('div', { class: 'row', style: 'margin-top:10px;gap:8px;flex-wrap:wrap' },
    h('button', { class: 'btn danger', id: 'cleanup-delete', type: 'button', on: { click: confirmAndCleanup } }, '删除选中的空收藏夹'),
    h('button', { class: 'btn ghost btn-sm', id: 'cleanup-refresh', type: 'button', disabled: S.cleanupRefreshBusy || anyRunning(), on: { click: refreshCleanupList } }, S.cleanupRefreshBusy ? '刷新中…' : '刷新列表')
  ));
  return cardEl;
}

async function refreshCleanupList() {
  if (!S.dataset || S.cleanupRefreshBusy || anyRunning()) return;
  S.cleanupRefreshBusy = true;
  rerenderKeepScroll();
  try {
    const byId = new Map();
    let cursor = 0;
    for (let page = 0; page < 6; page++) {
      const res = await callOp('get_folders', { cursor: cursor, count: 50 });
      const list = res.json ? pickFolderList(res.json) : null;
      if (!list) throw new Error(failReason(res) || '返回中没有收藏夹列表');
      for (const f of list) {
        const id = store.folderIdOf(f);
        if (id && !byId.has(id)) byId.set(id, f);
      }
      const more = res.json.has_more === 1 || res.json.has_more === true;
      if (!more) break;
      const next = res.json.cursor !== undefined ? res.json.cursor : res.json.max_cursor;
      if (next === undefined || next === null || next === '' || String(next) === String(cursor)) break;
      cursor = next;
    }
    let updated = 0;
    let missing = 0;
    for (const f of S.dataset.folders || []) {
      const live = byId.get(f.id);
      if (!live) { missing += 1; continue; }
      // 回读到最新数量后，本次执行中新建的收藏夹也按真实数量参与空夹判定
      if (f.created) f.created = false;
      const cnt = store.folderCountOf(live);
      if (cnt !== f.count) { f.count = cnt; updated += 1; }
      if (cnt === 0 && f.unreadable) f.unreadable = false;
    }
    const known = new Set((S.dataset.folders || []).map((f) => f.id));
    let extra = 0;
    for (const id of byId.keys()) if (!known.has(id)) extra += 1;
    S.cleanupRefreshBusy = false;
    await persistStateNow();
    recompute();
    render();
    let msg = '空收藏夹列表已刷新：' + (updated ? '更新了 ' + updated + ' 个收藏夹的数量' : '收藏夹数量没有变化');
    if (missing > 0) msg += '；有 ' + missing + ' 个收藏夹在抖音上已不存在';
    if (extra > 0) msg += '；抖音上还有 ' + extra + ' 个未扫描的收藏夹，建议重新扫描';
    toast(msg, 'success', 5800);
  } catch (err) {
    S.cleanupRefreshBusy = false;
    render();
    toast('刷新收藏夹列表失败：' + (err && err.message ? err.message : String(err)), 'error', 6400);
  }
}

async function confirmAndCleanup() {
  if (S.cleanup.running || anyRunning()) return;
  const checks = Array.from(document.querySelectorAll('#cleanup-list input[type="checkbox"]:checked'));
  if (!checks.length) { toast('先勾选要删除的空收藏夹', 'warn'); return; }
  const targets = checks.map((el) => ({ id: String((el.dataset && el.dataset.id) || ''), name: String((el.dataset && el.dataset.name) || '') })).filter((t) => t.id);
  if (!targets.length) return;
  const names = targets.map((t) => '「' + t.name + '」').join('、');
  const ok = await confirmModal({
    title: '删除空收藏夹？',
    body: h('div', null,
      h('p', { class: 'modal-text', text: '将删除 ' + targets.length + ' 个空收藏夹：' + names + '。' }),
      h('div', { class: 'hintbox danger', style: 'margin-top:6px', text: '删除前会再次回读确认它们确实为空；删除收藏夹不可恢复（不会取消收藏任何视频）。' })
    ),
    confirmText: '确认删除',
    danger: true
  });
  if (!ok) return;
  await runCleanup(targets);
}

// 删除成功后同步本地数据：移除已删收藏夹、清理成员映射/范围勾选/方案引用
function applyCleanupResult(result) {
  const deleted = (result && result.deleted) || [];
  if (!result || !S.dataset) return;
  // 回读时发现已不为空而被跳过的收藏夹：把最新数量写回本地，避免界面还把它当空夹
  for (const x of (result.skipped || [])) {
    if (x && x.id && typeof x.count === 'number') {
      const f = (S.dataset.folders || []).find((ff) => String(ff.id) === String(x.id));
      if (f) { f.count = x.count; if (f.unreadable) f.unreadable = false; }
    }
  }
  if (!deleted.length) return;
  const deletedIds = new Set(deleted.map((d) => String(d.id)));
  const deletedNames = new Set(deleted.map((d) => normKey(d.name)));
  S.dataset.folders = (S.dataset.folders || []).filter((f) => !deletedIds.has(f.id));
  if (S.dataset.members && typeof S.dataset.members === 'object') {
    for (const id of deletedIds) {
      if (Object.prototype.hasOwnProperty.call(S.dataset.members, id)) delete S.dataset.members[id];
    }
  }
  if (S.dataset.stats) S.dataset.stats.folders = S.dataset.folders.length;
  if (Array.isArray(S.settings.sourceFolderIds)) {
    S.settings.sourceFolderIds = S.settings.sourceFolderIds.filter((id) => !deletedIds.has(id));
  }
  if (S.plan && Array.isArray(S.plan.folders)) {
    S.plan.folders = S.plan.folders.filter((f) => !(f && f.source !== 'new' && deletedNames.has(normKey(f.name))));
    S.plan.newFolderCount = S.plan.folders.filter((f) => f.source === 'new').length;
  }
  const now = new Date().toISOString();
  for (const id of Object.keys(S.assignments)) {
    const a = S.assignments[id];
    if (!a || a.moved) continue;
    if (a.folder && deletedNames.has(normKey(a.folder))) {
      a.folder = null;
      a.status = 'unclassified';
      a.via = null;
      a.ruleId = null;
      a.updatedAt = now;
    }
    if (a.suggestedFolder && deletedNames.has(normKey(a.suggestedFolder))) {
      a.suggestedFolder = null;
      a.suggestedReason = '原建议收藏夹已被删除，请重新分类';
      a.updatedAt = now;
    }
    if (a.status === 'auto' && !a.folder) {
      a.status = 'unclassified';
      a.llmTier = 'unclassified';
      a.updatedAt = now;
    }
  }
}

async function runCleanup(targets) {
  if (S.cleanup.running || anyRunning()) return;
  S.cleanup = { running: true, status: '准备删除空收藏夹…', log: [], result: S.cleanup.result };
  render();
  const pushLog = (line) => {
    S.cleanup.log.push('[' + fmtClock() + '] ' + line);
    if (S.cleanup.log.length > 200) S.cleanup.log.shift();
    const el = document.getElementById('cleanup-log');
    if (el) { el.textContent = S.cleanup.log.join('\n'); el.scrollTop = el.scrollHeight; }
  };
  try {
    const result = await removeEmptyFolders({
      targets: targets,
      onProgress: ({ status, log }) => {
        if (status) { S.cleanup.status = status; setText('cleanup-status', status); }
        if (log) pushLog(log);
      }
    });
    applyCleanupResult(result);
    S.cleanup.running = false;
    S.cleanup.status = '';
    S.cleanup.result = result;
    if (!Array.isArray(S.ops.cleanups)) S.ops.cleanups = [];
    S.ops.cleanups = S.ops.cleanups.concat([result]).slice(-20);
    await saveOps();
    await persistStateNow();
    await saveSettingsNow();
    if (S.plan) await store.saveKey(store.STORAGE_KEYS.plan, S.plan);
    await saveAssignments();
    recompute();
    render();
    const bad = (result.failed && result.failed.length) || result.verifyOk === false;
    toast('空收藏夹清理完成：' + cleanupResultText(result), bad ? 'warn' : 'success', 5400);
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    S.cleanup.running = false;
    S.cleanup.status = '';
    pushLog('✗ 清理失败：' + msg);
    render();
    toast('清理空收藏夹失败：' + msg, 'error', 6800);
  }
}

function upsertBatch(batch) {
  if (!S.ops || !Array.isArray(S.ops.batches)) S.ops = { batches: [] };
  const i = S.ops.batches.findIndex((b) => b.id === batch.id);
  if (i >= 0) S.ops.batches[i] = batch;
  else S.ops.batches.unshift(batch);
}

function syncMovedFromBatch(batch) {
  for (const it of batch.items || []) {
    const a = S.assignments[it.videoId];
    if (!a) continue;
    if (it.ok) {
      a.moved = true;
      a.batchId = batch.id;
      a.movedAt = batch.finishedAt || new Date().toISOString();
    } else if (a.batchId === batch.id) {
      a.moved = false;
      a.batchId = null;
      a.movedAt = null;
    }
  }
  for (const it of batch.uncollect || []) {
    const a = S.assignments[it.videoId];
    if (!a) continue;
    if (it.ok) {
      a.moved = true;
      a.uncollected = true;
      a.batchId = batch.id;
      a.movedAt = batch.finishedAt || new Date().toISOString();
    } else if (a.batchId === batch.id) {
      a.moved = false;
      a.uncollected = false;
      a.batchId = null;
      a.movedAt = null;
    }
  }
}

function syncBatchIntoState(batch) {
  if (batch && batch.createdFolders) {
    for (const cf of batch.createdFolders) {
      if (!S.dataset.folders.some((f) => f.id === cf.id)) {
        const rec = { id: cf.id, name: cf.name, count: 0, readCount: 0, unreadable: false, itemType: 2, created: true };
        S.dataset.folders.push(rec);
        S.folderById.set(cf.id, rec);
      }
    }
  }
  upsertBatch(batch);
  syncMovedFromBatch(batch);
}

async function confirmAndExecute(plan) {
  if (S.execute.running) return;
  const newNames = plan.newFolderNames || [];
  const ucItems = plan.uncollectItems || [];
  const body = h('div', null,
    plan.totalItems > 0 ? h('p', { class: 'modal-text', text: '将移动 ' + plan.totalItems + ' 条视频到 ' + plan.groups.length + ' 个收藏夹' + (newNames.length ? '，并新建：' + newNames.map((n) => '「' + n + '」').join('、') : '') + '。' }) : null,
    ucItems.length ? h('p', { class: 'modal-text', text: '另有 ' + ucItems.length + ' 条视频将被取消收藏（从你的收藏中移除，同时从所在收藏夹移出）。' }) : null,
    h('div', { class: 'hintbox danger', style: 'margin-top:6px', text: '新建收藏夹默认私密。默认收藏夹来源的视频移入后无法自动移回；取消收藏不可恢复。请确认方案无误再执行。' })
  );
  const ok = await confirmModal({ title: '确认执行整理？', body: body, confirmText: '确认执行', danger: true });
  if (!ok) return;
  await runExecute(plan);
}

async function runExecute(plan) {
  S.execute = { running: true, stop: false, status: '准备执行…', log: [], result: null };
  render();
  const logEl = document.getElementById('exec-log');
  const barEl = document.getElementById('exec-bar');
  const pushLog = (line) => {
    S.execute.log.push('[' + fmtClock() + '] ' + line);
    if (S.execute.log.length > 300) S.execute.log.shift();
    if (logEl) { logEl.textContent = S.execute.log.join('\n'); logEl.scrollTop = logEl.scrollHeight; }
  };
  let processed = 0;
  const total = plan.totalItems || 1;
  try {
    const batch = await executePlan({
      groups: plan.groups,
      existingFolders: S.dataset.folders,
      batchSize: S.settings.batchSize,
      uncollectItems: plan.uncollectItems || [],
      shouldStop: () => S.execute.stop,
      onProgress: ({ status, log }) => {
        if (status) { S.execute.status = status; setText('exec-status', status); }
        if (log) {
          pushLog(log);
          const m = log.match(/^(?:已提交移动|已移动)\s+(\d+)\s+条/);
          if (m) {
            processed += Number(m[1]);
            const b = document.getElementById('exec-bar');
            if (b) b.style.width = Math.min(100, Math.round((processed / total) * 100)) + '%';
          }
        }
      },
      onCheckpoint: (draft) => {
        syncBatchIntoState(draft);
        persistStateSoon();
      }
    });
    syncBatchIntoState(batch);
    await persistStateNow();
    S.execute.running = false;
    S.execute.status = '';
    S.execute.result = batch;
    recompute();
    render();
    const okN = batch.items.filter((i) => i.ok).length;
    const badN = batch.items.filter((i) => !i.ok).length;
    const ucOk = (batch.uncollect || []).filter((i) => i.ok).length;
    const ucBad = (batch.uncollect || []).filter((i) => !i.ok).length;
    toast('执行完成：移动成功 ' + okN + ' 条' + (badN ? '，失败/未确认 ' + badN + ' 条' : '') + ((ucOk || ucBad) ? '；取消收藏成功 ' + ucOk + ' 条' + (ucBad ? '，失败 ' + ucBad + ' 条' : '') : ''), (badN || ucBad) ? 'warn' : 'success', 5200);
  } catch (err) {
    S.execute.running = false;
    S.execute.status = '执行异常：' + (err && err.message ? err.message : String(err));
    pushLog('✗ ' + S.execute.status);
    await persistStateNow().catch(() => {});
    render();
    toast(S.execute.status, 'error', 6500);
  }
}

async function runUndo(batchId) {
  if (S.execute.running) return;
  const batch = (S.ops.batches || []).find((b) => b.id === batchId);
  if (!batch) return;
  const eligible = eligibleUndoItems(batch);
  if (!eligible.length) { toast('没有可自动撤销的条目', 'info'); return; }
  const ok = await confirmModal({
    title: '撤销这批整理？',
    message: '将把其中 ' + eligible.length + ' 条来自已勾选收藏夹的视频移回原收藏夹（默认收藏夹来源的条目无法自动撤销）。不会删除新建的收藏夹，也不会重新分类。',
    confirmText: '确认撤销', danger: true
  });
  if (!ok) return;
  S.execute = { running: true, stop: false, status: '准备撤销…', log: [], result: null };
  S.tab = 'execute';
  render();
  const logEl = document.getElementById('exec-log');
  const pushLog = (line) => {
    S.execute.log.push('[' + fmtClock() + '] ' + line);
    if (S.execute.log.length > 300) S.execute.log.shift();
    if (logEl) { logEl.textContent = S.execute.log.join('\n'); logEl.scrollTop = logEl.scrollHeight; }
  };
  try {
    const undo = await undoBatch({
      batch: batch,
      batchSize: S.settings.batchSize,
      shouldStop: () => S.execute.stop,
      onProgress: ({ status, log }) => {
        if (status) { S.execute.status = status; setText('exec-status', status); }
        if (log) pushLog(log);
      }
    });
    const undoneOk = new Set((undo.items || []).filter((u) => u.ok).map((u) => u.videoId));
    for (const id of undoneOk) {
      const a = S.assignments[id];
      if (!a) continue;
      a.moved = false;
      a.batchId = null;
      a.movedAt = null;
      a.folder = null;
      a.status = 'pending';
      a.via = null;
      a.ruleId = null;
      a.updatedAt = new Date().toISOString();
    }
    await persistStateNow();
    S.execute.running = false;
    S.execute.status = '';
    recompute();
    render();
    const okUndo = (undo.items || []).filter((u) => u.ok).length;
    toast('撤销结束：已提交移回 ' + okUndo + ' 条', 'success', 4500);
  } catch (err) {
    S.execute.running = false;
    S.execute.status = '撤销异常：' + (err && err.message ? err.message : String(err));
    pushLog('✗ ' + S.execute.status);
    await persistStateNow().catch(() => {});
    render();
    toast(S.execute.status, 'error', 6500);
  }
}

// ---------- 设置 ----------

const API_PRESETS = [
  { id: 'siliconflow', label: '硅基流动', base: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3.2', hint: '在硅基流动控制台 → API 密钥 创建 Key。' },
  { id: 'antdigital', label: '蚂蚁数科 MaaS（DTMaaS）', base: 'https://maas-api.antdigital.com/v1', model: 'lingdt-3.0-flash', hint: '在蚂蚁数科 MaaS 控制台（maas.antdigital.com）创建 API Key；模型名以控制台的 Model ID 为准（例如 lingdt-3.0-flash、ling-3.1-flash、qwen3.7-plus 等），可点「拉取模型列表」查看可用模型。' },
  { id: 'deepseek', label: 'DeepSeek 官方', base: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hint: '在 platform.deepseek.com → API keys 创建 Key。' },
  { id: 'dashscope', label: '阿里云百炼（通义千问）', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', hint: '在阿里云百炼控制台 → API-KEY 管理 创建 Key；也提供 antdigital/Ling 等第三方模型。' },
  { id: 'zhipu', label: '智谱开放平台', base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash', hint: '在智谱开放平台 bigmodel.cn 控制台 → API 密钥 创建 Key。' },
  { id: 'moonshot', label: 'Moonshot（Kimi）', base: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k', hint: '在 platform.moonshot.cn 控制台 → API Key 管理 创建 Key。' },
  { id: 'openrouter', label: 'OpenRouter', base: 'https://openrouter.ai/api/v1', model: '', hint: '在 openrouter.ai/keys 创建 Key，模型名如 openai/gpt-4o-mini、anthropic/claude-3.5-haiku。' },
  { id: 'ollama', label: '本地 Ollama', base: 'http://localhost:11434/v1', model: 'qwen2.5:7b', hint: '本地 Ollama 无需 Key（随便填 ollama 即可），模型名填已拉取的模型（ollama list 可见）。' },
  { id: 'custom', label: '自定义…', base: '', model: '', hint: '' }
];

function originOfBase(base) {
  try {
    const u = new URL(String(base || ''));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    return u.origin;
  } catch (err) {
    return '';
  }
}

// 请求访问某个 API 域名的权限。必须在用户点击的同步调用栈里调用（chrome.permissions.request 要求用户手势）。
// 硅基流动已在 host_permissions 里，无需额外授权；其它域名走 optional_host_permissions。
function requestApiPermission(base) {
  return new Promise((resolve) => {
    const origin = originOfBase(base);
    if (!origin) { resolve({ ok: false, invalid: true, origin: '' }); return; }
    if (!chrome.permissions || typeof chrome.permissions.request !== 'function') { resolve({ ok: true, origin: origin }); return; }
    if (origin === 'https://api.siliconflow.cn') { resolve({ ok: true, origin: origin }); return; }
    let settled = false;
    const finish = (granted, error) => {
      if (settled) return;
      settled = true;
      resolve({ ok: !!granted, origin: origin, error: error || '' });
    };
    try {
      const maybe = chrome.permissions.request({ origins: [origin + '/*'] }, (granted) => {
        const le = chrome.runtime && chrome.runtime.lastError ? chrome.runtime.lastError.message : '';
        finish(!!granted, le);
      });
      if (maybe && typeof maybe.then === 'function') {
        maybe.then((granted) => finish(!!granted, '')).catch((err) => finish(false, err && err.message ? err.message : String(err)));
      }
    } catch (err) {
      finish(false, err && err.message ? err.message : String(err));
    }
  });
}

async function ensureApiAccess() {
  const base = llm.normalizeBaseUrl(S.settings.apiBase);
  if (!llm.isValidBaseUrl(base)) {
    toast('API 地址格式不正确，请到「设置」检查（应类似 https://api.deepseek.com/v1）', 'warn', 4600);
    return false;
  }
  const perm = await requestApiPermission(base);
  if (perm.ok) return true;
  if (perm.invalid) toast('API 地址格式不正确，请到「设置」检查', 'warn');
  else toast('未授权访问 ' + perm.origin + '：需要允许扩展访问该 API 域名才能调用' + (perm.error ? '（' + perm.error + '）' : ''), 'warn', 5200);
  return false;
}

function applyApiPreset(id) {
  const p = API_PRESETS.find((x) => x.id === id);
  if (!p || p.id === 'custom') { rerenderKeepScroll(); return; }
  const prevBase = llm.normalizeBaseUrl(S.settings.apiBase);
  const prevPreset = API_PRESETS.find((x) => x.id !== 'custom' && x.base === prevBase);
  S.settings.apiBase = p.base;
  const curModel = String(S.settings.model || '').trim();
  if (!curModel || (prevPreset && curModel === prevPreset.model)) S.settings.model = p.model || '';
  S.models = [];
  S.llmTestText = '';
  saveSettingsSoon();
  rerenderKeepScroll();
}

function renderSettingsView() {
  const s = S.settings;
  const nodes = [];

  // API 设置：任意 OpenAI 兼容接口
  const baseNorm = llm.normalizeBaseUrl(s.apiBase);
  const matchedPreset = API_PRESETS.find((p) => p.id !== 'custom' && p.base === baseNorm);
  const presetSel = h('select', {
    class: 'input', id: 'set-base-preset',
    on: { change: (e) => applyApiPreset(e.target.value) }
  }, API_PRESETS.map((p) => h('option', { value: p.id, text: p.label })));
  presetSel.value = matchedPreset ? matchedPreset.id : 'custom';

  const baseInput = h('input', {
    class: 'input', id: 'set-base', placeholder: llm.DEFAULT_BASE_URL, value: s.apiBase, spellcheck: 'false', autocomplete: 'off',
    on: { input: (e) => { S.settings.apiBase = e.target.value.trim(); S.llmTestText = ''; saveSettingsSoon(); } }
  });
  const keyInput = h('input', {
    class: 'input', type: 'password', id: 'set-key', placeholder: 'sk-... / pk-...', value: s.apiKey, autocomplete: 'off', spellcheck: 'false',
    on: { input: (e) => { S.settings.apiKey = e.target.value.trim(); saveSettingsSoon(); } }
  });
  const modelInput = h('input', {
    class: 'input', id: 'set-model', list: 'model-list', placeholder: '例如 deepseek-ai/DeepSeek-V3.2 / deepseek-chat / qwen-plus', value: s.model, spellcheck: 'false',
    on: { input: (e) => { S.settings.model = e.target.value.trim(); saveSettingsSoon(); } }
  });
  const baseOrigin = originOfBase(baseNorm);
  const needGrant = !!baseOrigin && baseOrigin !== 'https://api.siliconflow.cn';
  nodes.push(card(
    h('div', { class: 'card-title', text: '模型 API（OpenAI 兼容）' }),
    h('div', { class: 'field' },
      h('label', { class: 'field-label', text: '服务预设' }),
      presetSel,
      h('div', { class: 'field-hint', text: (matchedPreset && matchedPreset.hint ? matchedPreset.hint + ' ' : '') + '选择预设会自动填入 API 地址和示例模型名；模型名以服务商文档为准，可点「拉取模型列表」后选择，也可以直接手输。' })
    ),
    h('div', { class: 'field' },
      h('label', { class: 'field-label', text: 'API 地址（Base URL）' }),
      baseInput,
      h('div', { class: 'field-hint', text: '需包含版本路径，例如 https://api.siliconflow.cn/v1、https://maas-api.antdigital.com/v1、https://api.deepseek.com/v1、https://dashscope.aliyuncs.com/compatible-mode/v1、http://localhost:11434/v1（Ollama）。' + (needGrant ? '非硅基流动地址：首次调用时会弹出浏览器授权提示，请点「允许」；也可点下面的「授权访问此地址」。' : '') })
    ),
    h('div', { class: 'field' },
      h('label', { class: 'field-label', text: 'API Key' }),
      keyInput,
      h('div', { class: 'field-hint', text: '只保存在本机 chrome.storage.local，只会通过请求头发送到上面填写的 API 地址。' })
    ),
    h('div', { class: 'field' },
      h('label', { class: 'field-label', text: '模型名' }),
      modelInput,
      h('datalist', { id: 'model-list' }, (S.models || []).map((m) => h('option', { value: m }))),
      h('div', { class: 'field-hint', text: '接口：' + (baseOrigin || '（地址未填写或格式不正确）') + ' + /chat/completions。可手动填写，也可以先拉取模型列表后选择。' })
    ),
    h('div', { class: 'row' },
      h('button', { class: 'btn ghost', type: 'button', on: { click: fetchModelsClick } }, '拉取模型列表'),
      h('button', { class: 'btn ghost', type: 'button', on: { click: testConnectionClick } }, '测试连接'),
      needGrant ? h('button', { class: 'btn ghost', type: 'button', on: { click: grantApiPermissionClick } }, '授权访问此地址') : null
    ),
    h('div', { class: 'row', style: 'gap:8px;margin-top:8px' },
      h('label', { class: 'row', style: 'gap:5px' },
        h('input', {
          type: 'checkbox', id: 'set-thinking-off', checked: s.thinkingMode !== 'auto',
          on: { change: (e) => { S.settings.thinkingMode = e.target.checked ? 'off' : 'auto'; saveSettingsSoon(); } }
        }),
        h('span', { class: 'small', text: '关闭深度思考（推荐）' })
      )
    ),
    h('div', { class: 'field-hint', style: 'margin-top:4px', text: '勾选时，请求会带 enable_thinking=false，避免 Qwen3、Ling 等混合思考模型长时间「思考」导致很慢或输出被截断；若当前服务或模型不支持该参数，会自动去掉重试一次。' }),
    h('div', { class: 'field-hint', id: 'llm-test-result', style: 'margin-top:6px', text: S.llmTestText || '' })
  ));

  // 分类偏好
  nodes.push(card(
    h('div', { class: 'card-title', text: '分类偏好' }),
    h('div', { class: 'field' },
      h('label', { class: 'field-label', text: '预设分类（每行一个：收藏夹名 | 说明或关键词）' }),
      h('textarea', {
        class: 'input', id: 'set-preset', rows: '4', placeholder: '例如：\nAI 与效率 | AI、效率工具、提示词\n健身跟练 | 健身、拉伸、居家训练',
        value: s.presetText,
        on: { input: (e) => { S.settings.presetText = e.target.value; saveSettingsSoon(); } }
      }),
      h('div', { class: 'field-hint', text: '这些分类一定会进入方案；如果已有同名收藏夹，直接复用已有收藏夹。' })
    ),
    h('div', { class: 'field' },
      h('label', { class: 'field-label', text: '自然语言偏好（可选）' }),
      h('textarea', {
        class: 'input', id: 'set-pref', rows: '3', placeholder: '例如：纯音乐统一放进歌单；生活类尽量归到已有收藏夹，不要为个别视频单独建夹。',
        value: s.prefText,
        on: { input: (e) => { S.settings.prefText = e.target.value; saveSettingsSoon(); } }
      })
    ),
    h('div', { class: 'row', style: 'align-items:flex-end' },
      h('div', { class: 'field grow', style: 'min-width:96px' },
        h('label', { class: 'field-label', text: '自动归类阈值（≥）' }),
        h('input', {
          class: 'input', type: 'number', min: '0.05', max: '1', step: '0.05', value: String(s.highThreshold),
          on: { change: (e) => setThreshold('high', e.target.value) }
        })
      ),
      h('div', { class: 'field grow', style: 'min-width:96px' },
        h('label', { class: 'field-label', text: '待确认阈值（≥）' }),
        h('input', {
          class: 'input', type: 'number', min: '0', max: '1', step: '0.05', value: String(s.lowThreshold),
          on: { change: (e) => setThreshold('low', e.target.value) }
        })
      )
    ),
    h('div', { class: 'field-hint', style: 'margin-bottom:9px', text: '置信度 ≥ 自动阈值：直接进入执行；介于两档之间：标记「待确认」；低于待确认阈值：标记「未分类」。只有「自动」「规则」「手动」会执行。' }),
    h('div', { class: 'row', style: 'gap:8px;margin-bottom:9px' },
      h('label', { class: 'row', style: 'gap:5px' },
        h('input', {
          type: 'checkbox', id: 'set-auto-accept-review', checked: s.autoAcceptReview !== false,
          on: { change: (e) => { S.settings.autoAcceptReview = e.target.checked; saveSettingsSoon(); } }
        }),
        h('span', { class: 'small', text: '待确认（0.5~0.8）自动按模型建议归入，不再逐条确认（推荐）' })
      )
    ),
    h('div', { class: 'row', style: 'gap:10px' },
      h('label', { class: 'row', style: 'gap:5px' },
        h('input', { type: 'checkbox', checked: s.allowNewFolders, on: { change: (e) => { S.settings.allowNewFolders = e.target.checked; saveSettingsSoon(); } } }),
        h('span', { class: 'small', text: '允许 AI 建议新建收藏夹' })
      ),
      h('div', { class: 'row', style: 'gap:5px' },
        h('span', { class: 'small muted', text: '最多' }),
        h('input', {
          class: 'input', type: 'number', min: '0', max: '20', step: '1', value: String(s.maxNewFolders), style: 'width:62px;height:28px;padding:0 6px',
          on: { change: (e) => { const n = Math.floor(Number(e.target.value)); S.settings.maxNewFolders = isFinite(n) ? clamp(n, 0, 20) : 5; e.target.value = String(S.settings.maxNewFolders); saveSettingsSoon(); } }
        }),
        h('span', { class: 'small muted', text: '个' })
      )
    ),
    h('div', { class: 'field-hint', style: 'margin-top:6px', text: '已有收藏夹默认锁定：夹内视频不动，但仍可作为新视频的归类目标。要整理某个夹内的视频，请到「扫描」页勾选它。' })
  ));

  // 规则
  const names = knownFolderNames();
  const rulesCard = card(h('div', { class: 'card-title' }, h('span', { text: '自动归类规则' }), h('span', { class: 'tiny muted', text: (s.rules || []).length + ' 条' })));
  if (!names.length) {
    rulesCard.appendChild(h('div', { class: 'hintbox', text: '先扫描收藏后，才能添加归类规则。' }));
  } else {
    const typeSel = h('select', { class: 'input', id: 'rule-type', style: 'height:28px;font-size:12px' },
      h('option', { value: 'tag', text: '话题标签' }), h('option', { value: 'keyword', text: '关键词' }), h('option', { value: 'author', text: '作者' })
    );
    const valueInput = h('input', { class: 'input', id: 'rule-value', placeholder: '例如：AI工具 / 某作者名', style: 'height:28px;font-size:12px' });
    const actionSel = h('select', {
      class: 'input', id: 'rule-action', style: 'height:28px;font-size:12px',
      on: {
        change: (e) => {
          const wrap = document.getElementById('rule-target-wrap');
          if (wrap) wrap.hidden = e.target.value !== 'include';
        }
      }
    }, h('option', { value: 'include', text: '归入指定收藏夹' }), h('option', { value: 'exclude', text: '排除（不整理）' }));
    const targetSel = h('select', { class: 'input', id: 'rule-target', style: 'height:28px;font-size:12px' }, names.map((n) => h('option', { value: n, text: n })));
    rulesCard.appendChild(h('div', { class: 'row', style: 'gap:6px' }, typeSel, valueInput));
    rulesCard.appendChild(h('div', { class: 'row', style: 'gap:6px;margin-top:6px' }, actionSel, h('div', { id: 'rule-target-wrap', class: 'grow', style: 'min-width:110px' }, targetSel)));
    rulesCard.appendChild(h('div', { class: 'row', style: 'margin-top:6px' },
      h('button', { class: 'btn ghost btn-sm', type: 'button', on: { click: addRuleFromForm } }, '添加规则'),
      h('button', { class: 'btn ghost btn-sm', type: 'button', on: { click: applyRulesClick } }, '立即应用规则'),
      h('span', { class: 'field-hint', text: '规则优先于模型结果，低于手动调整；按列表顺序命中第一条。' })
    ));
  }
  const rl = h('div', { class: 'folder-list', style: 'margin-top:6px' });
  for (const r of s.rules || []) {
    const typeTxt = r.type === 'tag' ? '话题 #' + r.value : (r.type === 'author' ? '作者「' + r.value + '」' : '关键词「' + r.value + '」');
    const actTxt = r.action === 'exclude' ? '→ 排除，不整理' : '→ 归入「' + r.target + '」';
    rl.appendChild(h('div', { class: 'rule-row' },
      h('input', { type: 'checkbox', checked: r.enabled !== false, title: '启用/停用', on: { change: (e) => toggleRule(r.id, e.target.checked) } }),
      h('div', { class: 'rule-desc', text: typeTxt + ' ' + actTxt }),
      h('button', { class: 'linkbtn', type: 'button', on: { click: () => deleteRule(r.id) } }, '删除')
    ));
  }
  if ((s.rules || []).length) rulesCard.appendChild(rl);
  else if (names.length) rulesCard.appendChild(h('div', { class: 'field-hint', style: 'margin-top:6px', text: '还没有规则。也可以先在「预览」里手动改夹，再点「＋话题规则 / ＋作者规则」一键沉淀。' }));
  nodes.push(rulesCard);

  // 数据
  nodes.push(card(
    h('div', { class: 'card-title', text: '数据与重置' }),
    S.dataset ? h('div', { class: 'field-hint', style: 'margin-bottom:8px', text: '上次扫描：' + fmtDateTime(S.dataset.scannedAt) + ' · ' + S.dataset.stats.favorites + ' 条收藏 / ' + S.dataset.stats.folders + ' 个收藏夹。所有数据只保存在本机扩展存储里。' }) : h('div', { class: 'field-hint', style: 'margin-bottom:8px', text: '还没有本地数据。' }),
    h('div', { class: 'row' },
      h('button', { class: 'btn ghost btn-sm', type: 'button', on: { click: clearClassificationData } }, '清空方案和分类结果'),
      h('button', { class: 'btn danger btn-sm', type: 'button', on: { click: clearAllData } }, '清空全部本地数据')
    )
  ));

  return nodes;
}

function setThreshold(which, raw) {
  const n = Number(raw);
  if (!isFinite(n)) { rerenderKeepScroll(); return; }
  let high = which === 'high' ? clamp(n, 0.05, 1) : S.settings.highThreshold;
  let low = which === 'low' ? clamp(n, 0, 1) : S.settings.lowThreshold;
  if (low >= high) {
    toast('「待确认阈值」必须小于「自动阈值」', 'warn');
    rerenderKeepScroll();
    return;
  }
  S.settings.highThreshold = Math.round(high * 100) / 100;
  S.settings.lowThreshold = Math.round(low * 100) / 100;
  saveSettingsSoon();
  rerenderKeepScroll();
}

async function grantApiPermissionClick() {
  const base = llm.normalizeBaseUrl(S.settings.apiBase);
  const perm = await requestApiPermission(base);
  if (perm.ok) toast('已授权访问 ' + perm.origin, 'success');
  else if (perm.invalid) toast('API 地址格式不正确，请先填写完整地址', 'warn');
  else toast('未授权访问 ' + perm.origin + (perm.error ? '：' + perm.error : ''), 'warn', 4600);
}

async function fetchModelsClick() {
  if (!S.settings.apiKey) { toast('请先填写 API Key', 'warn'); return; }
  if (!(await ensureApiAccess())) return;
  try {
    const models = await llm.fetchModels(S.settings);
    S.models = models;
    rerenderKeepScroll();
    toast(models.length ? ('已拉取 ' + models.length + ' 个模型，可在模型输入框中选择') : '模型列表为空（该服务可能未提供 /models 接口，可手动填写模型名）', models.length ? 'success' : 'warn');
  } catch (err) {
    toast('拉取模型列表失败：' + (err && err.message ? err.message : String(err)), 'error', 6000);
  }
}

async function testConnectionClick() {
  const el = document.getElementById('llm-test-result');
  if (el) el.textContent = '正在测试连接…' + (S.settings.model ? '（会先用当前模型发一条很短的消息，可能需要几秒）' : '');
  if (!(await ensureApiAccess())) { if (el) el.textContent = '未授权访问该 API 地址'; return; }
  try {
    const r = await llm.testConnection(S.settings);
    let msg;
    let okAll = true;
    const listPart = r.listError ? ('模型列表不可用（' + r.listError + '）；') : ('共 ' + r.modelCount + ' 个模型；');
    if (!S.settings.model) {
      if (r.listError) { okAll = false; msg = '连接失败：' + r.listError; }
      else msg = '连接成功：共 ' + r.modelCount + ' 个模型（未填写模型名，尚未测试模型调用）';
    } else if (r.chatOk) {
      msg = '连接成功：' + listPart + '当前模型可用，响应 ' + r.chatMs + ' 秒' + (r.hasModel || r.listError ? '' : '（注意：该模型名不在 /models 列表中）');
    } else {
      okAll = false;
      msg = '模型调用失败：' + (r.chatError || '未知错误') + (r.listError ? '；模型列表也不可用：' + r.listError : '');
    }
    S.llmTestText = msg;
    if (el) el.textContent = msg;
    toast(okAll ? 'API 连接正常' : '模型调用失败', okAll ? 'success' : 'warn', okAll ? 4000 : 8000);
  } catch (err) {
    const msg = '连接失败：' + (err && err.message ? err.message : String(err));
    S.llmTestText = msg;
    if (el) el.textContent = msg;
    toast(msg, 'error', 5600);
  }
}

async function addRuleFromForm() {
  const typeEl = document.getElementById('rule-type');
  const valueEl = document.getElementById('rule-value');
  const actionEl = document.getElementById('rule-action');
  const targetEl = document.getElementById('rule-target');
  if (!typeEl || !valueEl || !actionEl) return;
  const type = typeEl.value;
  const value = valueEl.value.trim().replace(/^#+/, '');
  const action = actionEl.value === 'exclude' ? 'exclude' : 'include';
  const target = action === 'include' && targetEl ? targetEl.value : '';
  if (!value) { toast('请填写规则值', 'warn'); return; }
  if (action === 'include' && !target) { toast('请选择要归入的收藏夹', 'warn'); return; }
  if (S.settings.rules.some((r) => r.type === type && r.value.toLowerCase() === value.toLowerCase() && r.action === action && normKey(r.target) === normKey(target))) {
    toast('已有相同规则', 'info');
    return;
  }
  S.settings.rules.push({ id: 'r' + uid(), type: type, value: value, action: action, target: target, enabled: true });
  await saveSettingsNow();
  const n = applyRulesInternal();
  await saveAssignments();
  render();
  toast('已添加规则并应用' + (S.dataset ? '（命中 ' + n + ' 条）' : ''), 'success');
}

async function toggleRule(ruleId, enabled) {
  const r = (S.settings.rules || []).find((x) => x.id === ruleId);
  if (!r) return;
  r.enabled = !!enabled;
  await saveSettingsNow();
  applyRulesInternal();
  await saveAssignments();
  rerenderKeepScroll();
}

async function deleteRule(ruleId) {
  const r = (S.settings.rules || []).find((x) => x.id === ruleId);
  if (!r) return;
  const ok = await confirmModal({ title: '删除规则？', message: '删除后，之前由这条规则归类的条目会回到模型结果或待分类（手动调整不受影响）。', confirmText: '删除', danger: true });
  if (!ok) return;
  S.settings.rules = S.settings.rules.filter((x) => x.id !== ruleId);
  await saveSettingsNow();
  applyRulesInternal();
  await saveAssignments();
  rerenderKeepScroll();
  toast('已删除规则', 'info');
}

async function clearClassificationData() {
  const ok = await confirmModal({ title: '清空方案和分类结果？', message: '会清空收藏夹方案、AI 分类结果、手动调整和规则命中状态；保留扫描数据、设置、规则定义和执行记录。', confirmText: '清空', danger: true });
  if (!ok) return;
  S.plan = null;
  S.assignments = {};
  S.classifyResult = null;
  S.preview.selected.clear();
  await chrome.storage.local.remove([store.STORAGE_KEYS.plan, store.STORAGE_KEYS.assignments]);
  recompute();
  render();
  toast('已清空方案和分类结果', 'info');
}

async function clearAllData() {
  const ok = await confirmModal({ title: '清空全部本地数据？', message: '会删除本机保存的扫描数据、方案、分类结果、API Key、规则模型设置和执行记录。抖音上的收藏和收藏夹不会被修改。', confirmText: '全部清空', danger: true });
  if (!ok) return;
  await chrome.storage.local.remove(Object.values(store.STORAGE_KEYS));
  S.settings = store.sanitizeSettings({});
  S.dataset = null;
  S.plan = null;
  S.assignments = {};
  S.ops = { batches: [] };
  S.models = [];
  S.llmTestText = '';
  S.classifyResult = null;
  S.scan = { running: false, stop: false, status: '', log: [] };
  S.classify = { running: false, stop: false, status: '', log: [] };
  S.execute = { running: false, stop: false, status: '', log: [], result: null };
  S.cleanup = { running: false, status: '', log: [], result: null };
  S.cleanupRefreshBusy = false;
  S.preview.selected.clear();
  recompute();
  render();
  toast('已清空全部本地数据', 'info');
}

// ---------- 启动 ----------

// 旧版本把「采纳模型建议」记成“手动”；加载时把目标与建议一致的这类条目归并到「自动」计数，
// 但仍保留 via='manual'，这样规则和重新分类不会覆盖用户已确认的结果。
function normalizeAcceptedAssignments() {
  let changed = false;
  for (const id of Object.keys(S.assignments)) {
    const a = S.assignments[id];
    if (!a || a.status !== 'manual' || a.via !== 'manual') continue;
    if (!a.folder || !a.suggestedFolder) continue;
    if (normKey(a.folder) !== normKey(a.suggestedFolder)) continue;
    a.status = 'auto';
    a.accepted = true;
    changed = true;
  }
  return changed;
}

async function init() {
  try {
    const loaded = await store.loadState();
    S.settings = loaded.settings;
    S.dataset = loaded.dataset;
    S.plan = loaded.plan;
    S.assignments = loaded.assignments || {};
    S.ops = loaded.ops && Array.isArray(loaded.ops.batches) ? loaded.ops : { batches: [] };
    S.cleanup.result = (Array.isArray(S.ops.cleanups) && S.ops.cleanups.length) ? S.ops.cleanups[S.ops.cleanups.length - 1] : null;
    recompute();
    if (normalizeAcceptedAssignments()) await saveAssignments();
    render();
  } catch (err) {
    const app = document.getElementById('app');
    if (app) {
      clearEl(app);
      app.appendChild(h('div', { class: 'boot', text: '初始化失败：' + (err && err.message ? err.message : String(err)) }));
    }
  }
  // 通知外层页面内抽屉：面板已加载完成（用于隐藏“加载被拦截”的兜底提示）
  notifyEmbedReady();
}

if (IS_EMBED) {
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    // 弹窗打开时先不关面板，让用户先处理弹窗
    if (document.querySelector('#modal-root .modal')) return;
    closeEmbedPanel();
  });
}

init();
