/** 页面逻辑：加载数据、保存状态、把设置和计算结果接到界面上。 */
import { debounce, fmtIsk, fmtTime, h } from './format.js';
import { calculate } from './engine.js';
import { defaultCharacter, defaultSettings, estimateFill, mergeSettings, normalizeCharacter, robustPrice } from './rules.js';
import { planSchedule } from './schedule.js';
import { createSettingsForm } from './settings-form.js';
import { initTooltip, renderCost, renderRaw, renderRefine, renderSummary, renderTree } from './view.js';
import { renderPlan, renderPlanBar, renderProductPicker } from './plan-view.js';
import { renderHotPanel } from './hot-view.js';
import {
  PLANS_KEY,
  activePlan,
  createPlan,
  deletePlan,
  emptyStore,
  loadPlanStore,
  normalizeDecisions,
  normalizePlanData,
  normalizeSystem,
  parsePlanJson,
  renamePlan,
  selectPlan,
  serializePlan,
  snapshotState,
  updatePlan,
  writePlanStore,
} from './plans.js';
import { renderSchedule, renderScheduleDraft } from './schedule-view.js';

const $ = (id) => document.getElementById(id);
const STORAGE_KEY = 'eve-indy.settings.v1';
const DEFAULT_PRODUCT = 2456; // Hobgoblin II
const PRICE_CHUNK = 400;

const state = {
  meta: null,
  hubId: 'jita',
  system: null, // 显式选择的星系；为空时跟随贸易枢纽
  /** 生产清单：要计算的成品及数量 */
  products: [],
  /** 工艺树标签页里正在显示的成品 */
  currentProductId: null,
  /** 各成品的工艺子图 */
  graphs: new Map(),
  /** 合并后的全部节点，供计算引擎使用 */
  nodes: {},
  reprocess: { sources: {}, entries: {} },
  /** 角色（已确认）：各自的技能等级，任务槽与时间加成由此推出 */
  characters: [],
  /** 任务安排页里正在编辑但尚未确认的角色草稿；null 表示没有未应用的修改 */
  draftCharacters: null,
  /** 按角色排程的结果 */
  schedule: null,
  prices: {},
  adjusted: {},
  indices: null,
  priceInfo: null,
  settings: defaultSettings(),
  decisions: {},
  expanded: new Set(['r']),
  tab: 'tree',
  result: null,
  searchActive: 0,
  searchItems: [],
  /** 本地保存的方案库（见 plans.js） */
  plans: emptyStore(),
  /** 服务端工作区的版本号（每次保存递增）；0 表示服务器上还没有数据 */
  workspaceRev: 0,
  /** 服务器是否启用工作区存储（旧版服务或接口不可用时为 false，只存浏览器本地） */
  workspaceEnabled: true,
  /** 同步状态：synced / offline / local */
  syncStatus: 'synced',
  /** 方案栏里的名称输入状态：{ mode: 'saveAs' | 'rename', value } */
  planEdit: null,
  /** 热门成品排行榜面板 */
  hot: { open: false, loading: false, error: null, data: null, sync: null, view: 'category', sort: 'avg7', category: '', tech: '' },
  /** 余料消化推荐（提炼方案页） */
  surplusRecommend: { loading: false, error: null, data: null, requestId: 0, page: 0, category: '', tech: '', sort: 'totalProfit' },
};
let form = null;

// ---- 接口 -----------------------------------------------------------------------
async function api(path, { method = 'GET', body, keepalive = false } = {}) {
  const res = await fetch(path, {
    method,
    headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    keepalive,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = new Error(data?.error ?? `HTTP ${res.status}`);
    err.status = res.status;
    err.body = data;
    throw err;
  }
  return data;
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function fetchPrices(ids, refresh, { merge = false } = {}) {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const parts = await Promise.all(
    chunk(unique, PRICE_CHUNK).map((part) => api(`/api/prices?hub=${encodeURIComponent(state.hubId)}&ids=${part.join(',')}${refresh ? '&refresh=1' : ''}`)),
  );
  const prices = {};
  const adjusted = {};
  const missing = [];
  for (const part of parts) {
    Object.assign(prices, part.prices);
    Object.assign(adjusted, part.adjusted);
    missing.push(...part.missing);
  }
  if (merge) {
    Object.assign(state.prices, prices);
    Object.assign(state.adjusted, adjusted);
  } else {
    state.prices = prices;
    state.adjusted = adjusted;
  }
  state.priceInfo = { provider: parts[0]?.provider ?? 'cache', stale: parts.some((p) => p.stale), missing, at: new Date() };
}

async function fetchIndices(refresh) {
  const hub = state.meta.hubs.find((x) => x.id === state.hubId) ?? state.meta.hubs[0];
  const systemId = state.system?.id ?? hub.systemId;
  if (!systemId) return;
  const data = await api(`/api/cost-index?system=${systemId}${refresh ? '&refresh=1' : ''}`);
  state.indices = data.indices;
  // 计算引擎从 settings.costIndex 读取成本指数
  state.settings.costIndex = { ...data.indices };
  form?.setIndices(data.indices);
}

/** 高安里制造成本指数较低的星系，填入设置面板的下拉框；拿不到也不影响使用。 */
async function loadLowIndex() {
  try {
    form?.setLowIndex((await api('/api/low-index?activity=manufacturing')).systems);
  } catch {
    /* 留空 */
  }
}

// ---- 加载状态与提示 ----------------------------------------------------------------
async function withLoading(task) {
  const content = document.querySelector('.content');
  content.classList.add('is-loading');
  try {
    return await task();
  } finally {
    content.classList.remove('is-loading');
  }
}

let toastTimer = null;
function toast(message, { error = false } = {}) {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('is-error', error);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => void (el.hidden = true), error ? 8000 : 4000);
}

function showStatus(message, isError = false) {
  const el = $('status');
  el.textContent = message ?? '';
  el.classList.toggle('is-error', isError);
  el.hidden = !message;
}

// ---- 设置的保存与恢复 ---------------------------------------------------------------
function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
    if (saved && typeof saved === 'object') {
      state.settings = mergeSettings(state.settings, saved.settings ?? {});
      if (saved.hubId && state.meta.hubs.some((x) => x.id === saved.hubId)) state.hubId = saved.hubId;
      if (Array.isArray(saved.products)) {
        state.products = saved.products.map((p) => ({ id: Number(p.id), qty: Math.max(1, Number(p.qty) || 1) })).filter((p) => Number.isInteger(p.id) && p.id > 0);
      }
      state.decisions = normalizeDecisions(saved.decisions);
      if (saved.system) state.system = normalizeSystem(saved.system);
    }
  } catch {
    /* 隐私模式或禁用存储时使用默认设置 */
  }
}

const CHARACTERS_KEY = 'eve-indy.characters.v1';
function loadCharacters() {
  try {
    const saved = JSON.parse(localStorage.getItem(CHARACTERS_KEY) ?? 'null');
    if (Array.isArray(saved) && saved.length) {
      state.characters = saved.slice(0, 12).map(normalizeCharacter);
      return;
    }
  } catch {
    /* 读不到就用默认角色 */
  }
  state.characters = [normalizeCharacter(defaultCharacter('角色 1'))];
}

const normalizeRoster = (characters) => characters.slice(0, 12).map(normalizeCharacter);

/** 当前标签页若在任务安排，只更新角色编辑区（卡片与确认栏），不重建整页。 */
function refreshScheduleDraft() {
  return renderScheduleDraft($('pane-schedule'), {
    characters: state.draftCharacters ?? state.characters,
    draftDirty: !!state.draftCharacters,
    setCharacters: editCharacters,
    applyCharacters: commitCharacters,
    discardCharacters: discardCharacterChanges,
  });
}

/** 任务安排页里编辑角色：只写入草稿并更新角色卡片区，不重算排程也不重绘时间轴；等用户点确认才生效。 */
function editCharacters(characters) {
  const next = normalizeRoster(characters);
  state.draftCharacters = JSON.stringify(next) === JSON.stringify(state.characters) ? null : next;
  if (!refreshScheduleDraft()) renderPane();
}

/** 把草稿角色提交为正式角色，保存并重新生成任务安排。 */
function commitCharacters() {
  if (!state.draftCharacters) return;
  state.characters = state.draftCharacters;
  state.draftCharacters = null;
  try {
    localStorage.setItem(CHARACTERS_KEY, JSON.stringify(state.characters));
  } catch {
    /* 存不下就算了 */
  }
  saveSettings();
  recalc();
}

/** 放弃角色草稿，恢复为已确认的角色。 */
function discardCharacterChanges() {
  if (!state.draftCharacters) return;
  state.draftCharacters = null;
  if (!refreshScheduleDraft()) renderPane();
}

/** 立即把当前状态写入浏览器本地存储：单个自动保存状态，以及有活动方案时自动更新该方案。 */
function persistNow() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ settings: state.settings, hubId: state.hubId, products: state.products, decisions: state.decisions, system: state.system }));
    localStorage.setItem(CHARACTERS_KEY, JSON.stringify(state.characters));
  } catch {
    /* 存不下就算了，不影响使用 */
  }
  if (state.plans.activeId) {
    state.plans = updatePlan(state.plans, state.plans.activeId, snapshotState(state));
    storePlans();
  } else {
    queueWorkspaceSync();
  }
}

const saveSettings = debounce(persistNow, 300);

// ---- 服务端工作区同步 ----------------------------------------------------------------
/** 把方案库写入浏览器本地存储，并排队同步到服务器。 */
function storePlans() {
  writePlanStore(state.plans);
  queueWorkspaceSync();
}

function updateSyncBadge() {
  const el = $('plan-sync');
  if (!el) return;
  const labels = { synced: '已同步到服务器', offline: '同步失败，暂存本地', local: '仅保存在浏览器本地' };
  el.textContent = labels[state.syncStatus] ?? '';
  el.title =
    state.syncStatus === 'synced'
      ? '设置、角色与方案会自动保存到服务器（data/workspace.json）'
      : state.syncStatus === 'local'
        ? '服务器未启用工作区存储，只保存在当前浏览器'
        : '服务器暂时不可用，改动已保存在浏览器本地，稍后自动重试';
  el.classList.toggle('is-offline', state.syncStatus !== 'synced');
}

function setSyncStatus(status) {
  if (state.syncStatus === status) return;
  state.syncStatus = status;
  updateSyncBadge();
}

let workspacePushing = false;
let workspaceDirty = false;

function workspaceStatePayload() {
  return {
    settings: state.settings,
    hubId: state.hubId,
    products: state.products,
    decisions: state.decisions,
    system: state.system,
    characters: state.characters,
  };
}

function queueWorkspaceSync() {
  if (!state.workspaceEnabled) return;
  workspaceDirty = true;
  saveWorkspace();
}

/** 把当前工作区推送到服务器；并发修改时以当前页面为准覆盖并提示。 */
async function pushWorkspace({ keepalive = false } = {}) {
  if (!state.workspaceEnabled) return;
  if (workspacePushing) {
    workspaceDirty = true;
    return;
  }
  workspacePushing = true;
  workspaceDirty = false;
  const payload = { baseRev: state.workspaceRev, state: workspaceStatePayload(), plans: state.plans };
  try {
    let result;
    try {
      result = await api('/api/workspace', { method: 'PUT', body: payload, keepalive });
    } catch (err) {
      if (err.status === 409 && err.body?.workspace) {
        // 其他页面 / 设备先保存过：用最新的 rev 再提交一次，当前页面的内容优先
        state.workspaceRev = err.body.workspace.rev ?? 0;
        toast('服务器上的数据已被其他页面或设备修改，已用当前页面内容覆盖', { error: true });
        result = await api('/api/workspace', { method: 'PUT', body: { ...payload, baseRev: state.workspaceRev }, keepalive });
      } else if (err.status === 503 || err.status === 404) {
        state.workspaceEnabled = false;
        setSyncStatus('local');
        return;
      } else throw err;
    }
    state.workspaceRev = result.rev;
    setSyncStatus('synced');
  } catch (err) {
    setSyncStatus('offline');
    console.warn('工作区同步失败:', err.message ?? err);
  } finally {
    workspacePushing = false;
    if (workspaceDirty && state.workspaceEnabled) saveWorkspace();
  }
}

const saveWorkspace = debounce(() => void pushWorkspace(), 400);

/** 启动时从服务器读取工作区；有数据时覆盖浏览器缓存，沿用原来的加载逻辑。 */
async function loadServerWorkspace() {
  let ws;
  try {
    ws = await api('/api/workspace');
  } catch (err) {
    if (err.status === 503 || err.status === 404) {
      state.workspaceEnabled = false;
      setSyncStatus('local');
    } else {
      // 读取失败时不要盲目推送本地数据，避免覆盖服务器上更新的内容
      state.workspaceEnabled = false;
      setSyncStatus('offline');
    }
    return false;
  }
  if (!ws?.rev) return false;
  state.workspaceRev = ws.rev;
  if (ws.state) {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ settings: ws.state.settings ?? {}, hubId: ws.state.hubId, products: ws.state.products ?? [], decisions: ws.state.decisions ?? {}, system: ws.state.system ?? null }),
      );
      if (Array.isArray(ws.state.characters)) localStorage.setItem(CHARACTERS_KEY, JSON.stringify(ws.state.characters));
    } catch {
      /* 本地存储不可用不影响使用服务器数据 */
    }
  }
  if (ws.plans) {
    try {
      localStorage.setItem(PLANS_KEY, JSON.stringify(ws.plans));
    } catch {
      /* 同上 */
    }
  }
  return true;
}

// ---- 计算 -----------------------------------------------------------------------
function recalc() {
  if (!state.products.length || !Object.keys(state.nodes).length) return;
  const itemTimeSkills = state.meta.skills?.itemTimeSkills ?? null;
  const result = calculate({
    products: state.products,
    nodes: state.nodes,
    reprocess: state.reprocess,
    structures: state.meta.industry.structures,
    rigs: state.meta.industry.rigs,
    filters: state.meta.industry.filters,
    decryptors: state.meta.industry.decryptors,
    priceOf: (id, side) => state.prices[id]?.[side] ?? null,
    // 数量大时按挂单深度估计成交价；按买一价抵扣时用 5% 分位价
    fillPriceOf: (id, side, qty) => estimateFill(state.prices[id], side, qty),
    robustPriceOf: (id, side) => robustPrice(state.prices[id], side),
    volumeOf: (id, side) => state.prices[id]?.[side === 'sell' ? 'sellVol' : 'buyVol'] ?? null,
    adjustedOf: (id) => state.adjusted[id] ?? null,
    settings: state.settings,
    decisions: state.decisions,
    characters: state.characters,
    itemTimeSkills,
  });
  state.result = result;
  // 方案变化后，旧的余料消化推荐不再适用，丢弃（包括仍在进行中的请求）
  const rec = state.surplusRecommend;
  rec.requestId++;
  rec.loading = false;
  rec.error = null;
  rec.data = null;
  rec.page = 0;
  state.schedule = planSchedule(result.tasks, state.characters, itemTimeSkills, {
    allowSplit: !!state.settings.splitJobs,
    cycleDays: Number(state.settings.planCycleDays) || 0,
  });
  renderStatus(result);
  renderSummary($('summary'), result, (id) => state.nodes[id]?.zh || state.nodes[id]?.en || `#${id}`);
  renderPlan(state, planActions());
  renderPlanBarSection();
  renderProductPicker($('product-picker'), state, planActions());
  renderPane();
}

function renderStatus(result) {
  const notes = [];
  const missing = result.missing.map((id) => state.nodes[id]?.zh || state.reprocess.entries[id]?.n || `#${id}`);
  if (missing.length) notes.push(`${missing.length} 种物品在当前贸易枢纽没有市场挂单（${missing.slice(0, 6).join('、')}${missing.length > 6 ? ' 等' : ''}），对应成本未计入。`);
  if (state.priceInfo?.stale) notes.push('价格接口暂时不可用，正在使用之前缓存的价格。');
  const nameOf = (t) => state.nodes[t.id]?.zh || state.reprocess.entries[t.id]?.n || `#${t.id}`;
  if (result.summary.thinPurchases.length) notes.push(`${result.summary.thinPurchases.length} 种物品的采购量超过了卖单价位的挂单量（${result.summary.thinPurchases.slice(0, 4).map(nameOf).join('、')}${result.summary.thinPurchases.length > 4 ? ' 等' : ''}），实际采购价会更高。`);
  if (result.summary.thinMarket.length) notes.push(`${result.summary.thinMarket.length} 种物品的抵扣数量超过了买单价位的挂单量（${result.summary.thinMarket.slice(0, 4).map(nameOf).join('、')}${result.summary.thinMarket.length > 4 ? ' 等' : ''}），这部分实际抵扣会低于买一价。`);
  if (Object.values(result.refinePlans).some((plan) => !plan.converged)) notes.push('提炼方案迭代未完全收敛，显示的是已找到的最佳可行方案。');
  if (result.summary.excess > 0.005) notes.push(`余料盈余 ${fmtIsk(result.summary.excess)} ISK（多生产产物 / 副产品卖出后超出成本的部分）已单独计入利润，单件成本最低显示为 0。`);
  showStatus(notes.join(' ') || null);
}

function renderPane() {
  if (!state.result) {
    const empty = () => h('div', { class: 'empty' }, '生产清单为空，用顶部搜索框添加成品。');
    if (state.tab === 'tree') {
      $('product-picker').hidden = true;
      $('product-picker').replaceChildren();
      $('tree-body').replaceChildren(empty());
    } else $(`pane-${state.tab}`).replaceChildren(empty());
    return;
  }
  const result = state.result;
  if (state.tab === 'tree') {
    renderTree($('tree-body'), currentProduct() ?? result, {
      expanded: state.expanded,
      buySide: state.settings.buySide,
      isPinned: (id) => state.decisions[id] != null,
      toggle: (key) => void (state.expanded.has(key) ? state.expanded.delete(key) : state.expanded.add(key), renderPane()),
      choose,
      reset: (node) => void (delete state.decisions[node.id], form.refresh(), saveSettings(), recalc()),
    });
  } else if (state.tab === 'raw') renderRaw($('pane-raw'), result);
  else if (state.tab === 'refine') {
    renderRefine($('pane-refine'), result, state, {
      setRefineSource,
      pinOre: (materialId, srcId) => void (srcId == null ? delete state.settings.oreChoice[materialId] : (state.settings.oreChoice[materialId] = srcId), saveSettings(), recalc()),
      recommendSurplus: () => void recommendSurplus(),
      addSurplusProduct: (item) => void addSurplusProduct(item),
      surplusPage: (page) => {
        state.surplusRecommend.page = Math.max(0, Math.floor(Number(page) || 0));
        renderPane();
      },
      surplusCategory: (value) => {
        state.surplusRecommend.category = value || '';
        state.surplusRecommend.page = 0;
        renderPane();
      },
      surplusTech: (value) => {
        state.surplusRecommend.tech = value || '';
        state.surplusRecommend.page = 0;
        renderPane();
      },
      surplusSort: (value) => {
        state.surplusRecommend.sort = ['totalProfit', 'profitPerRun', 'runs'].includes(value) ? value : 'totalProfit';
        state.surplusRecommend.page = 0;
        renderPane();
      },
    });
  } else if (state.tab === 'cost') renderCost($('pane-cost'), result);
  else if (state.tab === 'schedule') {
    renderSchedule($('pane-schedule'), {
      result,
      schedule: state.schedule,
      characters: state.draftCharacters ?? state.characters,
      draftDirty: !!state.draftCharacters,
      setCharacters: editCharacters,
      applyCharacters: commitCharacters,
      discardCharacters: discardCharacterChanges,
      setSplitJobs: (value) => {
        state.settings.splitJobs = !!value;
        saveSettings();
        recalc();
      },
      setPlanCycleDays: (days) => {
        const value = Math.max(0.5, Math.min(60, Number(days) || 1));
        state.settings.planCycleDays = value;
        saveSettings();
        recalc();
      },
      showProduct: (id) => void showProduct(id, true),
    });
  }
}

/** 工艺树标签页正在显示的成品。 */
function currentProduct() {
  return state.result?.products.find((p) => p.id === state.currentProductId) ?? state.result?.products[0] ?? null;
}

/** 切换工艺树里显示的成品；jump 为真时同时切到工艺树标签页。 */
function showProduct(id, jump = false) {
  if (!state.products.some((p) => p.id === id)) return;
  state.currentProductId = id;
  state.expanded = new Set(['r', ...'0123456789'.split('').map((i) => `r.${i}`)]);
  form?.refresh();
  renderPlan(state, planActions());
  renderProductPicker($('product-picker'), state, planActions());
  renderProductPicker($('product-picker'), state, planActions());
  if (jump) showTab('tree');
  else renderPane();
  writeHash();
}

function planActions() {
  return { add: (id) => void addProduct(id), setQty: setProductQty, remove: removeProduct, show: showProduct, clear: clearProducts };
}

// ---- 方案管理（本地存储，见 plans.js） ------------------------------------------------
function defaultExpanded() {
  return new Set(['r', ...'0123456789'.split('')]);
}

const systemLabel = (system) => (system ? (system.zh && system.zh !== system.en ? `${system.zh} ${system.en}` : system.en) : '');

function renderPlanBarSection() {
  renderPlanBar($('plan-bar'), state, planBarActions());
  updateSyncBadge();
}

function planBarActions() {
  return {
    select: (id) => switchPlan(id),
    saveAs: (name) => savePlanAs(name),
    rename: (name) => renameActivePlan(name),
    remove: () => deleteActivePlan(),
    export: () => exportActivePlan(),
    import: (file) => void importPlanFile(file),
    edit: (mode) => openPlanEdit(mode),
    cancelEdit: () => {
      state.planEdit = null;
      renderPlanBarSection();
    },
  };
}

/** 把一份方案数据写入页面状态（不取价、不计算；调用方随后调用 loadProducts）。 */
function applyStateData(data) {
  const normalized = normalizePlanData(data, state.meta);
  // 原地替换设置内容，保住设置面板持有的 settings 引用
  for (const key of Object.keys(state.settings)) delete state.settings[key];
  Object.assign(state.settings, normalized.settings);
  state.products = normalized.products.length ? normalized.products : [{ id: DEFAULT_PRODUCT, qty: 1 }];
  state.hubId = normalized.hubId;
  state.system = normalized.system;
  state.decisions = normalized.decisions;
  state.characters = normalized.characters;
  state.draftCharacters = null;
  state.currentProductId = state.products.some((p) => p.id === normalized.currentProductId) ? normalized.currentProductId : state.products[0].id;
  state.expanded = defaultExpanded();
  state.graphs.clear();
  $('hub').value = state.hubId;
  form?.refresh();
  form?.setIndices(state.settings.costIndex);
  form?.setSystem(systemLabel(state.system));
  renderPlanBarSection();
}

function openPlanEdit(mode) {
  const active = activePlan(state.plans);
  if (mode === 'rename' && !active) return;
  const value = mode === 'rename' ? active.name : active ? `${active.name} 副本` : `方案 ${state.plans.plans.length + 1}`;
  state.planEdit = { mode, value };
  renderPlanBarSection();
  const input = $('plan-name-input');
  input?.focus();
  input?.select();
}

function switchPlan(id) {
  if ((state.plans.activeId ?? null) === (id ?? null)) return;
  persistNow();
  state.plans = selectPlan(state.plans, id);
  storePlans();
  state.planEdit = null;
  const plan = activePlan(state.plans);
  if (!plan) {
    renderPlanBarSection();
    toast('已切换到未保存的方案：改动不会写入方案库');
    return;
  }
  applyStateData(plan.data);
  void loadProducts();
  toast(`已切换到方案「${plan.name}」`);
}

function savePlanAs(name) {
  state.planEdit = null;
  state.plans = createPlan(state.plans, name, snapshotState(state));
  storePlans();
  renderPlanBarSection();
  toast(`已保存方案「${activePlan(state.plans)?.name ?? name}」`);
}

function renameActivePlan(name) {
  const id = state.plans.activeId;
  if (!id) return;
  state.planEdit = null;
  state.plans = renamePlan(state.plans, id, name);
  storePlans();
  renderPlanBarSection();
  toast(`已重命名为「${activePlan(state.plans)?.name ?? name}」`);
}

function deleteActivePlan() {
  const plan = activePlan(state.plans);
  if (!plan) return;
  state.planEdit = null;
  state.plans = deletePlan(state.plans, plan.id);
  storePlans();
  renderPlanBarSection();
  toast(`已删除方案「${plan.name}」，当前内容保留为未保存状态`);
}

function exportActivePlan() {
  const plan = activePlan(state.plans);
  if (!plan) return;
  const json = serializePlan({ ...plan, data: snapshotState(state) });
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  const link = h('a', { href: url, download: `${plan.name.replace(/[\\/:*?"<>|]/g, '_')}.json` });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`已导出方案「${plan.name}」`);
}

async function importPlanFile(file) {
  try {
    const { name, data } = parsePlanJson(await file.text(), state.meta);
    persistNow();
    state.plans = createPlan(state.plans, name, data);
    storePlans();
    const plan = activePlan(state.plans);
    state.planEdit = null;
    applyStateData(plan.data);
    await loadProducts();
    toast(`已导入方案「${plan.name}」`);
  } catch (err) {
    toast(`导入失败：${err.message}`, { error: true });
  }
}

function choose(node, option) {
  // 矿物类产物是提炼还是购买，按整类统一决定
  if (node.family) {
    if (option.kind === 'refine' || option.kind === 'buy') setRefineSource(node.family, option.kind === 'refine' ? 'refine' : 'buy');
    return;
  }
  const decision = { ...(state.decisions[node.id] ?? {}) };
  delete decision.kind;
  delete decision.recipe;
  delete decision.src;
  if (option.kind === 'buy') decision.kind = 'buy';
  else if (option.kind === 'make') {
    decision.kind = 'make';
    decision.recipe = option.recipe;
  } else {
    decision.kind = 'refine';
    decision.src = option.src;
  }
  state.decisions[node.id] = decision;
  saveSettings();
  recalc();
}

function setRefineSource(family, value) {
  Object.assign(state.settings.refineSource, { [family]: value });
  form?.refresh();
  saveSettings();
  recalc();
}

/** 计算会用到的全部物品：各成品工艺树里的物品、所有可提炼的原料与提炼产物。 */
function priceIds() {
  return [...new Set([...Object.keys(state.reprocess.entries ?? {}), ...Object.keys(state.reprocess.names ?? {}), ...[...state.graphs.values()].flatMap((graph) => Object.keys(graph.nodes))])];
}

// ---- 余料消化推荐 ----------------------------------------------------------------
/** 当前实际采用的提炼方案里多出来的产物（按物品合计）。 */
function refineSurplusItems(result) {
  const map = new Map();
  for (const plan of Object.values(result?.refinePlans ?? {})) {
    if (!plan || plan.informational) continue;
    for (const m of plan.materials ?? []) {
      if (m.surplus > 0.005) map.set(m.id, (map.get(m.id) ?? 0) + m.surplus);
    }
  }
  return [...map].map(([id, qty]) => ({ id, qty }));
}

async function recommendSurplus() {
  const surplus = refineSurplusItems(state.result);
  if (!surplus.length) {
    toast('当前实际提炼方案没有盈余产物');
    return;
  }
  const rec = state.surplusRecommend;
  rec.loading = true;
  rec.error = null;
  rec.data = null;
  rec.page = 0;
  const requestId = ++rec.requestId;
  if (state.tab === 'refine') renderPane();
  try {
    const data = await api('/api/surplus-recommendations', {
      method: 'POST',
      body: { hubId: state.hubId, settings: state.settings, surplus },
    });
    if (requestId !== rec.requestId) return;
    rec.data = data;
  } catch (err) {
    if (requestId !== rec.requestId) return;
    rec.error = err.message;
  } finally {
    if (requestId === rec.requestId) {
      rec.loading = false;
      if (state.tab === 'refine') renderPane();
    }
  }
}

async function addSurplusProduct(item) {
  const qty = Math.max(1, Math.round((Number(item.outPerRun) || 1) * (Number(item.runs) || 1)));
  const existed = state.products.some((p) => p.id === item.productId);
  await addProduct(item.productId, qty);
  toast(existed ? `生产清单里已有「${item.zh || item.en}」，未修改数量` : `已加入生产清单：${item.zh || item.en} × ${qty}`);
}

// ---- 标签页与地址栏 -----------------------------------------------------------------
const TAB_NAMES = ['tree', 'raw', 'refine', 'cost', 'schedule'];
const MODES = ['buy', 'make', 'auto'];

function showTab(name) {
  state.tab = name;
  document.querySelectorAll('.tab').forEach((tab) => tab.setAttribute('aria-selected', tab.dataset.tab === name ? 'true' : 'false'));
  for (const tabName of TAB_NAMES) $(`pane-${tabName}`).hidden = tabName !== name;
  renderPane();
}

function readHash() {
  const params = new URLSearchParams(location.hash.slice(1));
  // p 的写法：2456 或 2456x10（成品 x 数量），多个成品用逗号分开；view 是工艺树里显示的那个成品
  const products = (params.get('p') ?? '')
    .split(',')
    .map((part) => {
      const [id, qty] = part.split('x');
      return { id: Number(id), qty: Math.max(1, Number(qty) || 1) };
    })
    .filter((p) => Number.isInteger(p.id) && p.id > 0);
  return { products, tab: params.get('tab'), mode: params.get('mode'), view: Number(params.get('view')) || null };
}

function writeHash() {
  if (!state.products.length) {
    history.replaceState(null, '', `${location.pathname}${location.search}`);
    return;
  }
  const params = new URLSearchParams({ p: state.products.map((p) => `${p.id}x${p.qty}`).join(','), tab: state.tab, mode: state.settings.mode });
  if (state.products.length > 1) params.set('view', state.currentProductId);
  history.replaceState(null, '', `#${params}`);
}

// ---- 生产清单 -----------------------------------------------------------------------
const nameOf = (id) => state.nodes[id]?.zh || state.nodes[id]?.en || state.reprocess.entries[id]?.n || `#${id}`;

/** 取得某个成品的工艺子图。提炼来源表只需要随第一个成品的子图下发一次。 */
async function ensureGraph(id) {
  let graph = state.graphs.get(id);
  if (!graph) {
    graph = await api(`/api/product?id=${id}${state.graphs.size ? '&slim=1' : ''}`);
    state.graphs.set(id, graph);
  }
  return graph;
}

/** 把各成品的子图合并成一份节点表。 */
function mergeNodes() {
  state.nodes = {};
  for (const graph of state.graphs.values()) {
    Object.assign(state.nodes, graph.nodes);
    if (graph.reprocess) state.reprocess = graph.reprocess;
  }
}

/** 把清单里还没有子图的成品补齐，然后取价、计算。 */
async function loadProducts(refresh = false) {
  try {
    await withLoading(async () => {
      for (const p of state.products) await ensureGraph(p.id);
      mergeNodes();
      const allIds = priceIds();
      if (refresh) {
        await fetchPrices(allIds, true);
      } else {
        // 只补拉当前没有价格的物品；已有价格（即使缓存时间较长）不因加入/删除成品而整批重新请求，需要更新时用「刷新价格」
        const missingIds = allIds.filter((id) => state.prices[id] == null);
        if (missingIds.length) await fetchPrices(missingIds, false, { merge: true });
      }
      await fetchIndices(false);
      recalc();
    });
    $('search').value = nameOf(state.currentProductId);
    renderDataNote();
    writeHash();
  } catch (err) {
    showStatus(`加载失败：${err.message}`, true);
  }
}

/** 从搜索结果里选中一个成品：已在清单里就切过去看它，否则加进清单。 */
async function addProduct(id, qty = 1) {
  if (state.products.some((p) => p.id === id)) {
    showProduct(id);
    return;
  }
  state.products.push({ id, qty });
  state.currentProductId = id;
  state.expanded = new Set(['r', ...'0123456789'.split('').map((i) => `r.${i}`)]); // 默认展开到第二层
  saveSettings();
  await loadProducts();
}

function setProductQty(id, qty) {
  const product = state.products.find((p) => p.id === id);
  if (!product || !(qty >= 1)) return;
  product.qty = qty;
  saveSettings();
  writeHash();
  recalc();
}

/** 清空生产清单。 */
function clearProducts() {
  if (!state.products.length) return;
  state.products = [];
  state.currentProductId = null;
  state.graphs.clear();
  state.nodes = {};
  state.result = null;
  state.schedule = null;
  state.decisions = {};
  state.expanded = new Set(['r']);
  saveSettings();
  writeHash();
  $('search').value = '';
  showStatus(null);
  renderPlan(state, planActions());
  renderPlanBarSection();
  renderPane();
  $('summary').replaceChildren();
  toast('已清空生产清单');
}

function removeProduct(id) {
  state.products = state.products.filter((p) => p.id !== id);
  if (!state.products.length) state.products = [{ id: DEFAULT_PRODUCT, qty: 1 }];
  state.graphs.delete(id);
  if (!state.products.some((p) => p.id === state.currentProductId)) state.currentProductId = state.products[0].id;
  saveSettings();
  void loadProducts();
}

async function refreshPrices() {
  if (!state.products.length) return;
  const button = $('refresh');
  button.disabled = true;
  try {
    await withLoading(async () => {
      await fetchPrices(priceIds(), true);
      await fetchIndices(true);
    });
    recalc();
    toast(`已刷新 ${state.meta.hubs.find((x) => x.id === state.hubId)?.name ?? ''} 的价格与成本指数`);
  } catch (err) {
    toast(`刷新失败：${err.message}`, { error: true });
  } finally {
    button.disabled = false;
  }
}

// ---- 热门成品排行榜 ----------------------------------------------------------------
function renderHotPanelSection() {
  renderHotPanel($('hot-panel'), state, hotActions());
}

function hotActions() {
  return {
    close: () => closeHotPanel(),
    reload: () => void fetchHot(),
    sync: () => void startHotSync(),
    view: (mode) => {
      state.hot.view = mode === 'all' ? 'all' : 'category';
      renderHotPanelSection();
    },
    sort: (field) => {
      state.hot.sort = field;
      renderHotPanelSection();
    },
    category: (value) => {
      state.hot.category = value;
      renderHotPanelSection();
    },
    tech: (value) => {
      state.hot.tech = value;
      renderHotPanelSection();
    },
    add: (id) => void addFromHot(id),
  };
}

function openHotPanel() {
  state.hot.open = true;
  renderHotPanelSection();
  void fetchHot();
}

function closeHotPanel() {
  if (!state.hot.open) return;
  state.hot.open = false;
  stopHotPoll();
  renderHotPanelSection();
}

let hotPollTimer = null;
function stopHotPoll() {
  if (hotPollTimer) {
    clearInterval(hotPollTimer);
    hotPollTimer = null;
  }
}

function startHotPoll() {
  if (hotPollTimer) return;
  hotPollTimer = setInterval(() => void pollHotSync(), 2000);
}

/** 只读取服务端已经拉取好的缓存数据，不会触发后台拉取。 */
async function fetchHot() {
  state.hot.loading = true;
  state.hot.error = null;
  if (state.hot.open) renderHotPanelSection();
  try {
    const res = await api('/api/hot-products');
    state.hot.data = res.data ?? null;
    state.hot.sync = res.sync ?? null;
    if (res.sync?.state === 'running') startHotPoll();
  } catch (err) {
    state.hot.error = err.message;
  } finally {
    state.hot.loading = false;
    if (state.hot.open) renderHotPanelSection();
  }
}

/** 人工触发后台同步；服务端保证同一时间只跑一个任务。 */
async function startHotSync() {
  if (state.hot.sync?.state === 'running') return;
  state.hot.error = null;
  try {
    const res = await api('/api/hot-products/sync', { method: 'POST' });
    state.hot.sync = res.sync ?? state.hot.sync;
    startHotPoll();
  } catch (err) {
    if (err.status === 409 && err.body?.sync) {
      state.hot.sync = err.body.sync;
      startHotPoll();
    } else {
      state.hot.error = err.message;
      toast(`触发同步失败：${err.message}`, { error: true });
    }
  }
  if (state.hot.open) renderHotPanelSection();
}

async function pollHotSync() {
  try {
    const { sync } = await api('/api/hot-products/status');
    state.hot.sync = sync ?? state.hot.sync;
    if (sync && sync.state !== 'running') {
      stopHotPoll();
      if (state.hot.open) {
        await fetchHot();
        if (sync.state === 'error') toast(sync.message || '热门成品同步失败', { error: true });
        else toast(sync.message || '热门成品数据已同步');
      }
      return;
    }
    if (state.hot.open) renderHotPanelSection();
  } catch {
    stopHotPoll();
  }
}

async function addFromHot(id) {
  closeHotPanel();
  await addProduct(id);
  toast(`${nameOf(id)} 已加入生产清单`);
}

// ---- 搜索 -------------------------------------------------------------------------
function renderSearch() {
  const box = $('search-results');
  if (!state.searchItems.length) {
    box.hidden = true;
    return;
  }
  box.replaceChildren(
    ...state.searchItems.map((item, index) =>
      h(
        'button',
        {
          type: 'button',
          role: 'option',
          'aria-selected': index === state.searchActive ? 'true' : null,
          class: index === state.searchActive ? 'is-active' : null,
          onpointerdown: (event) => event.preventDefault(),
          onclick: () => void pickSearch(item),
        },
        h('span', null, item.zh || item.en, h('span', { class: 'en' }, item.zh && item.zh !== item.en ? item.en : '')),
        h('small', null, item.tech === 2 ? 'T2' : item.tech === 3 ? 'T3' : ''),
      ),
    ),
  );
  box.hidden = false;
}

async function pickSearch(item) {
  $('search').value = `${item.zh || ''} ${item.en}`.trim();
  $('search-results').hidden = true;
  await addProduct(item.id);
}

const runSearch = debounce(async () => {
  const query = $('search').value.trim();
  if (!query) {
    $('search-results').hidden = true;
    return;
  }
  try {
    const items = await api(`/api/search?q=${encodeURIComponent(query)}&limit=12`);
    if ($('search').value.trim() !== query) return;
    state.searchItems = items;
    state.searchActive = 0;
    renderSearch();
  } catch (err) {
    toast(`搜索失败：${err.message}`, { error: true });
  }
}, 120);

// ---- SDE 更新 -----------------------------------------------------------------------
async function updateSde() {
  const button = $('check-sde');
  button.disabled = true;
  try {
    await api('/api/sde/update', { method: 'POST' });
    toast('正在检查并更新 SDE，可能需要几分钟…');
    const status = await new Promise((resolve, reject) => {
      const timer = setInterval(async () => {
        try {
          const s = await api('/api/sde/status');
          if (s.state === 'running') return;
          clearInterval(timer);
          resolve(s);
        } catch (err) {
          clearInterval(timer);
          reject(err);
        }
      }, 2000);
    });
    if (status.state === 'error') toast(status.message, { error: true });
    else {
      toast(status.message);
      if (!status.message.includes('已是最新')) {
        state.meta = await api('/api/meta');
        state.graphs.clear();
        await loadProducts(true);
        renderDataNote();
      }
    }
  } catch (err) {
    toast(`更新失败：${err.message}`, { error: true });
  } finally {
    button.disabled = false;
  }
}

function renderDataNote() {
  const hub = state.meta.hubs.find((x) => x.id === state.hubId);
  const price = state.priceInfo ? `价格 ${state.priceInfo.provider} @ ${fmtTime(state.priceInfo.at)}` : '';
  $('data-note').textContent = [`SDE ${state.meta.sde.release}`, hub?.name, price].filter(Boolean).join(' · ');
}

// ---- 启动 ---------------------------------------------------------------------------
async function boot() {
  initTooltip($('tooltip'));
  try {
    state.meta = await api('/api/meta');
  } catch (err) {
    showStatus(`无法连接本地服务：${err.message}`, true);
    return;
  }
  // 优先从服务器恢复工作区；服务器为空的第一次启动则沿用浏览器本地数据，并在稍后迁移上去
  const hadServerData = await loadServerWorkspace();
  // 优先恢复方案库里的活动方案；没有方案时沿用旧的单一自动保存状态
  state.plans = loadPlanStore();
  const savedPlan = activePlan(state.plans);
  if (savedPlan) applyStateData(savedPlan.data);
  else {
    loadSettings();
    loadCharacters();
  }
  // 地址栏里的 #p=成品x数量&tab=标签页&mode=模式：刷新后保持原来的视图，也方便把某个计算发给别人
  const initial = readHash();
  if (initial.products.length) state.products = initial.products;
  if (!state.products.length) state.products = [{ id: DEFAULT_PRODUCT, qty: 1 }];
  state.currentProductId = initial.view ?? (state.products.some((p) => p.id === state.currentProductId) ? state.currentProductId : state.products[0].id);
  if (MODES.includes(initial.mode)) state.settings.mode = initial.mode;
  if (!hadServerData && state.workspaceEnabled) void pushWorkspace();

  const hubSelect = $('hub');
  hubSelect.replaceChildren(...state.meta.hubs.map((hub) => h('option', { value: hub.id }, `${hub.zh} · ${hub.name}`)));
  hubSelect.value = state.hubId;
  hubSelect.addEventListener('change', async () => {
    state.hubId = hubSelect.value;
    state.system = null; // 跟随新贸易枢纽
    form.setSystem('');
    saveSettings();
    try {
      await withLoading(async () => {
        await fetchPrices(priceIds(), false);
        await fetchIndices(false);
      });
      recalc();
      renderDataNote();
    } catch (err) {
      toast(`切换贸易枢纽失败：${err.message}`, { error: true });
    }
  });

  form = createSettingsForm($('settings'), {
    settings: state.settings,
    meta: state.meta,
    onChange: () => {
      saveSettings();
      recalc();
      writeHash();
    },
    onDecision: (patch) => {
      const id = state.currentProductId;
      if (!id) return;
      const decision = { ...(state.decisions[id] ?? {}) };
      for (const [key, value] of Object.entries(patch)) {
        if (value == null) delete decision[key];
        else decision[key] = value;
      }
      if (Object.keys(decision).length) state.decisions[id] = decision;
      else delete state.decisions[id];
      recalc();
    },
    currentDecision: () => (state.currentProductId ? state.decisions[state.currentProductId] : null),
    onSystemInput: debounce(async (query, show) => {
      try {
        show(await api(`/api/systems?q=${encodeURIComponent(query)}`));
      } catch {
        show([]);
      }
    }, 120),
    onSystemPick: async (system) => {
      state.system = system;
      form.setSystem(systemLabel(system));
      saveSettings();
      try {
        await fetchIndices(false);
        recalc();
      } catch (err) {
        toast(`读取星系成本指数失败：${err.message}`, { error: true });
      }
    },
  });

  form.setIndices(state.settings.costIndex);
  form.setSystem(systemLabel(state.system));

  const tabs = document.querySelectorAll('.tab');
  tabs.forEach((tab) => tab.addEventListener('click', () => void (showTab(tab.dataset.tab), writeHash())));

  $('refresh').addEventListener('click', () => void refreshPrices());
  $('hot-btn').addEventListener('click', () => (state.hot.open ? closeHotPanel() : openHotPanel()));
  $('hot-panel').addEventListener('click', () => closeHotPanel());
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.hot.open) closeHotPanel();
  });
  $('check-sde').addEventListener('click', () => void updateSde());
  void loadLowIndex();
  // 窄屏上设置面板默认收起
  $('settings-toggle').addEventListener('click', () => {
    const open = $('settings').classList.toggle('is-open');
    $('settings-toggle').setAttribute('aria-expanded', open ? 'true' : 'false');
  });

  const search = $('search');
  search.addEventListener('input', runSearch);
  search.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!state.searchItems.length) return;
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      state.searchActive = (state.searchActive + delta + state.searchItems.length) % state.searchItems.length;
      renderSearch();
    } else if (event.key === 'Enter') {
      const item = state.searchItems[state.searchActive];
      if (item && !$('search-results').hidden) void pickSearch(item);
    } else if (event.key === 'Escape') $('search-results').hidden = true;
  });
  search.addEventListener('blur', () => setTimeout(() => void ($('search-results').hidden = true), 150));

  if (TAB_NAMES.includes(initial.tab)) showTab(initial.tab);
  state.expanded = new Set(['r', ...'0123456789'.split('')]); // 默认展开到第二层
  // 关闭 / 刷新页面时把还没发出去的改动尽快送出去
  window.addEventListener('pagehide', () => {
    if (state.workspaceEnabled && workspaceDirty) void pushWorkspace({ keepalive: true });
  });
  await loadProducts();
}

boot();
