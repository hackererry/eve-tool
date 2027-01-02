/** 页面逻辑：加载数据、保存状态、把设置和计算结果接到界面上。 */
import { debounce, fmtIsk, fmtQty, fmtTime, h } from './format.js';
import { calculate } from './engine.js';
import { TASK_STAGE_KEYS, defaultCharacter, defaultSettings, linkedCharacter, mergeSettings, mineralBuyRatio, normalizeCharacter, robustPrice, scaleQuantity, skillsFromEsi, volumeLimits } from './rules.js';
import { planSchedule } from './schedule.js';
import { createSettingsForm } from './settings-form.js';
import { initTooltip, renderCost, renderIntermediates, renderPlanetary, renderRaw, renderRefine, renderSummary, renderTree } from './view.js';
import { renderPlan, renderPlanBar, renderProductPicker } from './plan-view.js';
import { renderHotPanel, setHotNotice, syncHotAdded } from './hot-view.js';
import { renderEsi } from './esi-view.js';
import { renderMaterialNeeds } from './material-needs-view.js';
import {
  PLANS_KEY,
  activePlan,
  createPlan,
  deletePlan,
  emptyStore,
  loadPlanStore,
  mergeWorkspaces,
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
import { isInGameColonySlot, isCharacterCollapsed, normalizePlanetaryPlan, planForCharacter, productAllowedOnType, reconcileCharacter, setCharacterCollapsed, setCharacterPlan, slotsFromColonies } from './planetary-plan.js';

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
  /** 全局角色名单（所有方案共用，含 ESI 关联角色和手动维护的角色） */
  characters: [],
  /** 当前方案选中的全局角色 id 与负责阶段 */
  planCharacters: [],
  /** 任务安排页里正在编辑但尚未确认的角色草稿；null 表示没有未应用的修改 */
  draftCharacters: null,
  /** 按角色排程的结果 */
  schedule: null,
  prices: {},
  adjusted: {},
  /** 压缩矿石的成交历史统计：id -> { avg7, avg30, lastDate, days, windowEnd, stale }（days 是最近 30 天的每日成交量） */
  volumes: {},
  volumeInfo: { loaded: false, error: null, stale: false, missing: 0, at: null, asOf: null },
  indices: null,
  priceInfo: null,
  settings: defaultSettings(),
  decisions: {},
  expanded: new Set(['r']),
  /** 角色行星规划：按角色记录等级、星系和各星球要造的产物（随工作区保存，不属于方案） */
  planetaryPlan: normalizePlanetaryPlan(null),
  /** 行星产物目录（P1–P4，按类型筛选 P1 用）；进入行星页时读取一次 */
  planetaryCatalog: null,
  /** 已取到的星系行星：星系 id -> { status, planets, error } */
  planetsBySystem: new Map(),
  /** 已取到的相邻星系（星门直达）：星系 id -> { status, systems, error } */
  neighborsBySystem: new Map(),
  /** ESI 已关联角色的本地快照与授权状态（只读；手动同步才更新） */
  esi: { open: false, status: null, snapshots: new Map(), loaded: false, loading: false, error: null, syncingAll: false, syncingIds: new Set(), linkedOpen: true, manualOpen: true, groupOpen: {}, ownedDetailId: null, typeInfo: new Map(), typeLoading: false, typeFailed: new Set(), inventoryQuery: '', inventoryGroupOpen: {}, blueprintGroupOpen: {} },
  inventoryOnlyMissing: true,
  materialsOnlyMissing: false,
  materialsOwnedDetailId: null,
  /** 行星产物页「一级产物星球总数」；有值时按各一级产物占一级产物需求总量的比例分配星球数 */
  planetaryP1Planets: null,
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
  /** 工作区历史快照面板：{ open, loading, error, items } */
  planHistory: { open: false, loading: false, error: null, items: [] },
  /** 界面折叠状态（仅显示，不影响计算）：生产清单、汇总里的各成品明细 */
  collapsed: { plan: false, summaryProducts: false },
  /** 热门成品排行榜面板。added / notice：本次打开面板期间加入的成品数与列表上方的提示行 */
  hot: {
    open: false,
    loading: false,
    error: null,
    data: null,
    sync: null,
    view: 'category',
    sort: 'avg7',
    category: '',
    tech: '',
    added: 0,
    notice: null,
  },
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

/** 整体取价的请求序号：后发的请求先返回时，丢弃先发请求的结果 */
let priceRequestSeq = 0;
async function fetchPrices(ids, refresh, { merge = false } = {}) {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const seq = merge ? priceRequestSeq : ++priceRequestSeq;
  const hubId = state.hubId;
  const parts = await Promise.all(
    chunk(unique, PRICE_CHUNK).map((part) => api(`/api/prices?hub=${encodeURIComponent(hubId)}&ids=${part.join(',')}${refresh ? '&refresh=1' : ''}`)),
  );
  // 期间切换了贸易枢纽，或又发起了一次整体取价（刷新价格 / 重新加载）：丢弃这次的结果，
  // 避免旧枢纽、旧价格在后返回时盖回来
  if (hubId !== state.hubId || seq !== priceRequestSeq) return;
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

function volumeIds() {
  const ids = new Set(
    Object.entries(state.reprocess.entries ?? {})
      .filter(([, entry]) => entry.k !== 'unrefined')
      .map(([id]) => id),
  );
  // 生产清单里的成品也需要成交历史：用来取 30 日日均价格，比对各成品的单件净售价是否异常偏离
  for (const p of state.products) ids.add(String(p.id));
  return [...ids];
}

/**
 * 拉取当前压缩矿石的成交历史统计（7/30 日均量与最近 30 天的每日成交量；ESI 市场历史，服务端按天缓存）。
 * 平时直接用服务端的缓存，不请求 ESI；check 为 true 时让服务端立即探测 ESI 是否发布了新的一天（「刷新价格」时用）。
 */
async function fetchVolumes({ check = false } = {}) {
  const ids = volumeIds();
  if (!ids.length) {
    state.volumes = {};
    state.volumeInfo = { loaded: true, error: null, stale: false, missing: 0, at: new Date(), asOf: null };
    return;
  }
  try {
    const data = await api(`/api/volumes?hub=${encodeURIComponent(state.hubId)}&ids=${ids.join(',')}${check ? '&check=1' : ''}`);
    state.volumes = data.volumes ?? {};
    state.volumeInfo = { loaded: true, error: null, stale: !!data.stale, missing: (data.missing ?? []).length, at: new Date(), asOf: data.asOf ?? null };
  } catch (err) {
    state.volumeInfo = { loaded: false, error: err.message, stale: false, missing: 0, at: null, asOf: null };
  }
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
      // 原地替换内容，保住设置面板持有的 settings 引用（刷新服务器工作区后面板仍然有效）
      const merged = mergeSettings(defaultSettings(), saved.settings ?? {});
      for (const key of Object.keys(state.settings)) delete state.settings[key];
      Object.assign(state.settings, merged);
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
const PLANETARY_KEY = 'eve-indy.planetary-plan.v1';
function loadCharacters() {
  try {
    const saved = JSON.parse(localStorage.getItem(CHARACTERS_KEY) ?? 'null');
    if (Array.isArray(saved) && saved.length) {
      state.characters = saved.map(normalizeCharacter);
      return;
    }
  } catch {
    /* 读不到就用默认角色 */
  }
  state.characters = [normalizeCharacter(defaultCharacter('角色 1'))];
}

const normalizeRoster = (characters) => characters.map(normalizeCharacter);

/** 当前方案实际参与排程的角色：全局角色定义 + 本方案选择的阶段。 */
function selectedCharacters() {
  const byId = new Map(state.characters.map((char) => [char.id, char]));
  const out = [];
  for (const link of state.planCharacters ?? []) {
    const char = byId.get(link.characterId);
    if (!char) continue;
    out.push(normalizeCharacter({ ...char, stages: link.stages }));
  }
  return out;
}

/** 当前方案里还没加入的全局角色，供“添加已有角色”下拉框使用。 */
function availableGlobalCharacters() {
  const selected = new Set((state.planCharacters ?? []).map((link) => link.characterId));
  return state.characters.filter((char) => !selected.has(char.id));
}

/** 把当前方案的角色列表（含编辑后的技能和阶段）写回全局角色名单与方案选择。 */
function applyPlanCharacters(nextList) {
  const globalById = new Map(state.characters.map((char) => [char.id, char]));
  const global = [...state.characters];
  for (const edited of nextList) {
    const existing = edited.id ? globalById.get(edited.id) : null;
    if (existing) {
      const normalized = normalizeCharacter({ ...existing, name: edited.name, skills: edited.skills, stages: existing.stages });
      const index = global.findIndex((char) => char.id === existing.id);
      if (index >= 0) global[index] = normalized;
      globalById.set(normalized.id, normalized);
    } else {
      const created = normalizeCharacter({ ...edited, id: edited.id || defaultCharacter(edited.name).id });
      global.push(created);
      globalById.set(created.id, created);
    }
  }
  state.characters = global;
  state.planCharacters = nextList
    .filter((char) => char.id)
    .map((char) => ({ characterId: char.id, stages: TASK_STAGE_KEYS.filter((key) => (char.stages ?? []).includes(key)) }));
}

/** 当前标签页若在任务安排，只更新角色编辑区（卡片与确认栏），不重建整页。 */
function refreshScheduleDraft() {
  return renderScheduleDraft($('pane-schedule'), {
    characters: state.draftCharacters ?? selectedCharacters(),
    availableCharacters: availableGlobalCharacters(),
    draftDirty: !!state.draftCharacters,
    setCharacters: editCharacters,
    addExistingCharacter,
    applyCharacters: commitCharacters,
    discardCharacters: discardCharacterChanges,
  });
}

/** 从全局角色名单把已维护好的角色加入当前方案。 */
function addExistingCharacter(characterId) {
  const char = state.characters.find((c) => c.id === characterId);
  if (!char) return;
  const current = state.draftCharacters ?? selectedCharacters();
  if (current.some((c) => c.id === characterId)) return;
  editCharacters([...current, char]);
}

/** 任务安排页里编辑角色：只写入草稿并更新角色卡片区，不重算排程也不重绘时间轴；等用户点确认才生效。 */
function editCharacters(characters) {
  const next = normalizeRoster(characters);
  state.draftCharacters = JSON.stringify(next) === JSON.stringify(selectedCharacters()) ? null : next;
  if (!refreshScheduleDraft()) renderPane();
}

/** 把草稿角色提交：技能等写回全局角色名单，方案只保存选中的角色和负责阶段。 */
function commitCharacters() {
  if (!state.draftCharacters) return;
  applyPlanCharacters(state.draftCharacters);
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
    localStorage.setItem(PLANETARY_KEY, JSON.stringify(state.planetaryPlan));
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

let settingsSavePending = false;
const flushSettings = debounce(() => {
  settingsSavePending = false;
  persistNow();
}, 300);
function saveSettings() {
  settingsSavePending = true;
  flushSettings();
}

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
/** 上传失败后置位：本页还有没同步到服务器的修改，等定时任务重试 */
let workspaceUnsynced = false;

function workspaceStatePayload() {
  return {
    settings: state.settings,
    hubId: state.hubId,
    products: state.products,
    decisions: state.decisions,
    system: state.system,
    characters: state.characters,
    planetaryPlan: state.planetaryPlan,
  };
}

function queueWorkspaceSync() {
  if (!state.workspaceEnabled) return;
  workspaceDirty = true;
  saveWorkspace();
}

/** 把当前工作区推送到服务器；遇到其他页面 / 设备先保存过时不再覆盖，改为加载服务器最新数据。 */
async function pushWorkspace({ keepalive = false } = {}) {
  if (!state.workspaceEnabled) return;
  if (workspacePushing) {
    workspaceDirty = true;
    return;
  }
  workspacePushing = true;
  workspaceDirty = false;
  const payload = { baseRev: state.workspaceRev, state: workspaceStatePayload(), plans: state.plans };
  // 浏览器 keepalive 请求体上限约 64 KB，超过时浏览器会直接失败，只发普通请求
  const canKeepalive = keepalive && JSON.stringify(payload).length <= 60_000;
  try {
    let result;
    try {
      result = await api('/api/workspace', { method: 'PUT', body: payload, keepalive: canKeepalive });
    } catch (err) {
      if (err.status === 409 && err.body?.workspace) {
        // 其他页面 / 设备先保存过：按方案合并两边（谁更新用谁），再以服务器的最新版本号提交，
        // 既保留本页对其它方案的修改，也不丢掉服务器上更新的方案
        const remote = err.body.workspace;
        const merged = mergeWorkspaces({ state: workspaceStatePayload(), plans: state.plans }, remote);
        const mergedBody = { baseRev: remote.rev ?? 0, state: merged.state, plans: merged.plans };
        result = await api('/api/workspace', { method: 'PUT', body: mergedBody });
        workspaceDirty = false;
        applyWorkspace({ version: 1, rev: result.rev, updatedAt: result.updatedAt, state: mergedBody.state, plans: mergedBody.plans });
        await loadProducts();
        toast('其他页面或设备刚刚保存过，已合并双方修改');
        return;
      } else if (err.status === 503 || err.status === 404) {
        state.workspaceEnabled = false;
        setSyncStatus('local');
        return;
      } else throw err;
    }
    state.workspaceRev = result.rev;
    workspaceUnsynced = false;
    setSyncStatus('synced');
  } catch (err) {
    setSyncStatus('offline');
    workspaceUnsynced = true; // 还有没同步上去的修改：由定时任务重试，拉取服务器数据时也不覆盖本页
    console.warn('工作区同步失败:', err.message ?? err);
  } finally {
    workspacePushing = false;
    if (workspaceDirty && state.workspaceEnabled) saveWorkspace();
  }
}

const saveWorkspace = debounce(() => void pushWorkspace(), 400);

/** 把服务端工作区写入浏览器本地缓存（设置、角色、方案库）。 */
function cacheWorkspaceLocal(ws) {
  if (!ws) return;
  if (ws.state) {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ settings: ws.state.settings ?? {}, hubId: ws.state.hubId, products: ws.state.products ?? [], decisions: ws.state.decisions ?? {}, system: ws.state.system ?? null }),
      );
      if (Array.isArray(ws.state.characters)) localStorage.setItem(CHARACTERS_KEY, JSON.stringify(ws.state.characters));
      if (ws.state.planetaryPlan) localStorage.setItem(PLANETARY_KEY, JSON.stringify(ws.state.planetaryPlan));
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
}

/** 用服务端工作区替换当前页面状态：更新本地缓存、方案库，并恢复活动方案的数据。 */
function applyWorkspace(ws) {
  state.workspaceRev = ws?.rev ?? 0;
  cacheWorkspaceLocal(ws);
  if (ws?.state?.planetaryPlan) state.planetaryPlan = normalizePlanetaryPlan(ws.state.planetaryPlan);
  if (Array.isArray(ws?.state?.characters)) state.characters = ws.state.characters.map(normalizeCharacter);
  else loadCharacters();
  state.plans = loadPlanStore();
  state.draftCharacters = null;
  state.planEdit = null;
  const savedPlan = activePlan(state.plans);
  if (savedPlan) applyStateData(savedPlan.data);
  else {
    loadSettings();
    loadCharacters();
    // 没有活动方案：把恢复出来的设置同步到设置面板
    form?.refresh();
    form?.setIndices(state.settings.costIndex);
    form?.setSystem(systemLabel(state.system));
  }
  const hubSelect = $('hub');
  if (hubSelect) hubSelect.value = state.hubId;
}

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
  cacheWorkspaceLocal(ws);
  if (ws.state?.planetaryPlan) state.planetaryPlan = normalizePlanetaryPlan(ws.state.planetaryPlan);
  if (Array.isArray(ws.state?.characters)) state.characters = ws.state.characters.map(normalizeCharacter);
  return true;
}

let workspaceRefreshing = false;
/**
 * 定时 / 页面重新回到前台时拉取服务器工作区：其他页面或设备保存过（rev 变大）就加载最新数据，
 * 让多个 IP 打开同一方案时看到一致的生产清单。本地有未提交修改（保存中、角色草稿、输入框正在编辑）时跳过。
 */
async function refreshWorkspaceFromServer() {
  if (!state.workspaceEnabled || workspacePushing || workspaceDirty || workspaceUnsynced || workspaceRefreshing || settingsSavePending || state.draftCharacters || state.planEdit) return;
  const active = document.activeElement;
  if (active && ['INPUT', 'SELECT', 'TEXTAREA'].includes(active.tagName)) return;
  workspaceRefreshing = true;
  try {
    const ws = await api('/api/workspace');
    // 请求往返期间本页可能有新的修改、草稿或正在输入：这时不应用服务器数据，避免把它们覆盖掉
    if (workspacePushing || workspaceDirty || workspaceUnsynced || settingsSavePending || state.draftCharacters || state.planEdit) return;
    if (!ws?.rev || ws.rev <= state.workspaceRev) return;
    applyWorkspace(ws);
    toast('已同步其他页面或设备保存的最新方案');
    await loadProducts();
  } catch {
    /* 拉取失败保持当前页面不变，稍后重试 */
  } finally {
    workspaceRefreshing = false;
  }
}

// ---- 计算 -----------------------------------------------------------------------
function recalc() {
  syncHotAddedState();
  if (!state.products.length || !Object.keys(state.nodes).length) {
    if (state.esi.open) renderEsiPanelSection();
    return;
  }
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
    // 抵扣/卖出估值用 5% 分位买价，避免异常高价买单；不参考挂单量
    robustPriceOf: (id, side) => robustPrice(state.prices[id], side),
    adjustedOf: (id) => state.adjusted[id] ?? null,
    volumeOf: state.volumeInfo.loaded ? (id) => state.volumes[Number(id)] ?? null : null,
    settings: state.settings,
    decisions: state.decisions,
    characters: selectedCharacters(),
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
  state.schedule = planSchedule(result.tasks, selectedCharacters(), itemTimeSkills, {
    allowSplit: !!state.settings.splitJobs,
    cycleDays: Number(state.settings.planCycleDays) || 0,
  });
  renderStatus(result);
  const nameOfProduct = (id) => state.nodes[id]?.zh || state.nodes[id]?.en || `#${id}`;
  const drawSummary = () =>
    renderSummary($('summary'), result, nameOfProduct, {
      productsCollapsed: state.collapsed.summaryProducts,
      onToggleProducts: () => {
        state.collapsed.summaryProducts = !state.collapsed.summaryProducts;
        drawSummary();
      },
      avgPriceOf: (id) => state.volumes[Number(id)]?.avgPrice30 ?? null,
    });
  drawSummary();
  renderPlan(state, planActions());
  renderPlanBarSection();
  renderProductPicker($('product-picker'), state, planActions());
  renderPane();
  if (state.esi.open) renderEsiPanelSection();
}

function renderStatus(result) {
  const notes = [];
  const missing = result.missing.map((id) => state.nodes[id]?.zh || state.reprocess.entries[id]?.n || `#${id}`);
  if (missing.length) notes.push(`${missing.length} 种物品在当前贸易枢纽没有市场挂单（${missing.slice(0, 6).join('、')}${missing.length > 6 ? ' 等' : ''}），对应成本未计入。`);
  if (state.priceInfo?.stale) notes.push('价格接口暂时不可用，正在使用之前缓存的价格。');
  if (!state.volumeInfo?.loaded && state.volumeInfo?.error) notes.push(`成交量数据获取失败（${state.volumeInfo.error}），本次提炼未应用成交量约束。`);
  const volumePlans = Object.values(result.refinePlans).filter((plan) => !plan.informational && plan.volumeConstrained !== undefined);
  const limits = volumeLimits(state.settings);
  if (volumePlans.some((plan) => plan.volumeStatus === 'relaxed')) notes.push(`部分提炼方案无法在 ${limits.strictDays} 天内买齐矿石，已放宽到 ${limits.maxDays} 天以内并标记。`);
  if (volumePlans.some((plan) => (plan.purchaseCost ?? 0) > 0)) notes.push(`部分提炼方案在 ${limits.maxDays} 天成交量内买不够矿石，缺口已改为直接购买并计入外购物料，请查看提炼方案页。`);
  if (volumePlans.some((plan) => (plan.unmet ?? []).length)) notes.push(`部分产物买不到，${limits.maxDays} 天内可买的矿石也不够提炼，这部分缺口未计入成本，请查看提炼方案页。`);
  if (Object.values(result.refinePlans).some((plan) => !plan.converged)) notes.push('提炼方案迭代未完全收敛，显示的是已找到的最佳可行方案。');
  if (result.summary.excess > 0.005) notes.push(`余料盈余 ${fmtIsk(result.summary.excess)} ISK（多生产产物 / 副产品卖出后超出成本的部分）已单独计入利润，单件成本最低显示为 0。`);
  showStatus(notes.join(' ') || null);
}

// ---- 角色行星规划 -----------------------------------------------------------------
function loadPlanetaryPlanLocal() {
  try {
    state.planetaryPlan = normalizePlanetaryPlan(JSON.parse(localStorage.getItem(PLANETARY_KEY) ?? 'null'));
  } catch {
    state.planetaryPlan = normalizePlanetaryPlan(null);
  }
}

/** 保存行星规划：浏览器本地立即写入，服务器工作区稍后同步（不属于方案快照）。 */
function savePlanetaryPlan() {
  try {
    localStorage.setItem(PLANETARY_KEY, JSON.stringify(state.planetaryPlan));
  } catch {
    /* 存不下就算了 */
  }
  queueWorkspaceSync();
}

let planetaryCatalogPromise = null;
function ensurePlanetaryCatalog() {
  if (state.planetaryCatalog) return Promise.resolve(state.planetaryCatalog);
  if (planetaryCatalogPromise) return planetaryCatalogPromise;
  planetaryCatalogPromise = api('/api/planetary/catalog')
    .then((catalog) => {
      state.planetaryCatalog = catalog;
      reconcilePlanetaryPlan();
      if (state.tab === 'planetary') renderPane();
      return catalog;
    })
    .catch(() => null)
    .finally(() => {
      planetaryCatalogPromise = null;
    });
  return planetaryCatalogPromise;
}

/** 用已取到的各星系行星列表和产物目录校正所有角色的槽位；有变化才保存。 */
function reconcilePlanetaryPlan() {
  const ready = new Map();
  for (const [id, data] of state.planetsBySystem) if (data?.status === 'ready') ready.set(id, data.planets);
  let changed = false;
  const characters = {};
  for (const [charId, record] of Object.entries(state.planetaryPlan.characters ?? {})) {
    const next = reconcileCharacter(record, { planetsBySystem: ready, catalog: state.planetaryCatalog });
    if (JSON.stringify(next) !== JSON.stringify(record)) changed = true;
    characters[charId] = next;
  }
  if (changed) {
    state.planetaryPlan = { ...state.planetaryPlan, characters };
    savePlanetaryPlan();
  }
}

const planetRequests = new Map();
/** 取某星系的行星（服务端优先读缓存）；同一星系同时只发一个请求。 */
function loadSystemPlanets(system, { force = false } = {}) {
  const id = system?.id;
  if (!id) return Promise.resolve([]);
  const existing = state.planetsBySystem.get(id);
  if (!force && existing?.status === 'ready') return Promise.resolve(existing.planets);
  if (!force && planetRequests.has(id)) return planetRequests.get(id);
  state.planetsBySystem.set(id, { status: 'loading' });
  if (state.tab === 'planetary') renderPane();
  const request = api(`/api/system-planets?system=${encodeURIComponent(id)}`)
    .then((data) => {
      const planets = Array.isArray(data.planets) ? data.planets : [];
      state.planetsBySystem.set(id, { status: 'ready', planets });
      reconcilePlanetaryPlan();
      if (state.tab === 'planetary') renderPane();
      return planets;
    })
    .catch((err) => {
      state.planetsBySystem.set(id, { status: 'error', error: err.message });
      if (state.tab === 'planetary') renderPane();
      return [];
    })
    .finally(() => {
      planetRequests.delete(id);
    });
  planetRequests.set(id, request);
  return request;
}

const neighborRequests = new Map();
/** 取某星系的相邻星系（服务端优先读缓存），并把相邻星系的行星也取回来（用于新殖民地选址）。 */
function loadSystemNeighbors(systemId) {
  const id = Number(systemId);
  if (!Number.isSafeInteger(id) || id <= 0) return Promise.resolve([]);
  const existing = state.neighborsBySystem.get(id);
  if (existing?.status === 'ready') return Promise.resolve(existing.systems);
  if (neighborRequests.has(id)) return neighborRequests.get(id);
  state.neighborsBySystem.set(id, { status: 'loading' });
  const request = api(`/api/system-neighbors?system=${encodeURIComponent(id)}`)
    .then((data) => {
      const systems = Array.isArray(data.systems) ? data.systems : [];
      state.neighborsBySystem.set(id, { status: 'ready', systems });
      for (const system of systems) void loadSystemPlanets(system);
      if (state.tab === 'planetary') renderPane();
      return systems;
    })
    .catch((err) => {
      state.neighborsBySystem.set(id, { status: 'error', systems: [], error: err.message });
      if (state.tab === 'planetary') renderPane();
      return [];
    })
    .finally(() => {
      neighborRequests.delete(id);
    });
  neighborRequests.set(id, request);
  return request;
}

/** 修改某角色的规划记录并保存。mutate 收到一份可修改的副本，返回新记录。 */
function updatePlanetaryRecord(charId, mutate) {
  const current = planForCharacter(state.planetaryPlan, charId);
  const copy = { ...current, slots: current.slots.map((slot) => ({ ...slot })) };
  const next = mutate(copy) ?? copy;
  state.planetaryPlan = setCharacterPlan(state.planetaryPlan, charId, next);
  savePlanetaryPlan();
}

/** 第一次使用行星规划时，默认把当前全部全局角色加入；之后新角色需要在这里手动选择添加。 */
function ensurePlanetarySelection() {
  if (Array.isArray(state.planetaryPlan.selectedIds)) return;
  // 默认只带入手动角色；ESI 角色由用户从全局角色下拉框手动添加
  state.planetaryPlan = { ...state.planetaryPlan, selectedIds: state.characters.filter((char) => !char.esiId).map((char) => char.id) };
  savePlanetaryPlan();
}

function addPlanetaryGlobalCharacter(characterId) {
  const ids = Array.isArray(state.planetaryPlan.selectedIds) ? state.planetaryPlan.selectedIds : state.characters.map((char) => char.id);
  if (ids.includes(characterId) || !state.characters.some((char) => char.id === characterId)) return;
  state.planetaryPlan = { ...state.planetaryPlan, selectedIds: [...ids, characterId] };
  savePlanetaryPlan();
  renderPane();
}

/** 把多个全局角色加入行星规划（估算区的“全部加入行星规划”）：只加名单里有、还没加入的。 */
function addPlanetaryCharacters(characterIds) {
  const ids = Array.isArray(state.planetaryPlan.selectedIds) ? state.planetaryPlan.selectedIds : state.characters.map((char) => char.id);
  const adding = (Array.isArray(characterIds) ? characterIds : []).filter((id) => !ids.includes(id) && state.characters.some((char) => char.id === id));
  if (!adding.length) return;
  state.planetaryPlan = { ...state.planetaryPlan, selectedIds: [...ids, ...adding] };
  savePlanetaryPlan();
  renderPane();
}

function removePlanetaryCharacter(characterId) {
  const ids = Array.isArray(state.planetaryPlan.selectedIds) ? state.planetaryPlan.selectedIds : state.characters.map((char) => char.id);
  state.planetaryPlan = { ...state.planetaryPlan, selectedIds: ids.filter((id) => id !== characterId) };
  savePlanetaryPlan();
  renderPane();
}

function addPlanetaryCharacter(name) {
  const value = String(name ?? '').trim().slice(0, 60);
  if (!value) return;
  const char = normalizeCharacter(defaultCharacter(value));
  state.characters = [...state.characters, char];
  try {
    localStorage.setItem(CHARACTERS_KEY, JSON.stringify(state.characters));
  } catch {
    /* 存不下就算了 */
  }
  renderPane();
  saveSettings();
}

/** 这个槽位是不是 ESI 角色游戏内已安排的殖民地：这种槽位只读，下面的调整操作一律不动它。 */
function colonySlotLocked(charId, index) {
  const char = state.characters.find((c) => c.id === charId);
  return isInGameColonySlot(char, planForCharacter(state.planetaryPlan, charId).slots[index]);
}

/** 给某个槽位选择 / 更换星系：清空该槽位的星球和产物。 */
function setPlanetarySlotSystem(charId, index, system) {
  if (colonySlotLocked(charId, index)) return;
  updatePlanetaryRecord(charId, (record) => {
    const slot = record.slots[index];
    if (!slot) return;
    slot.system = system;
    slot.planetId = null;
    slot.productId = null;
    slot.colony = null;
  });
  renderPane();
  void loadSystemPlanets(system);
}

/** 给所有空槽位统一选星系（已有星球的槽位和游戏内殖民地不动）。 */
function applySystemToEmptySlots(charId, system) {
  const char = state.characters.find((c) => c.id === charId);
  updatePlanetaryRecord(charId, (record) => {
    for (const slot of record.slots) {
      if (slot.planetId || isInGameColonySlot(char, slot)) continue;
      slot.system = system;
    }
  });
  renderPane();
  void loadSystemPlanets(system);
}

function setPlanetarySlotPlanet(charId, index, planetId) {
  if (colonySlotLocked(charId, index)) return;
  const record = planForCharacter(state.planetaryPlan, charId);
  const systemId = record.slots[index]?.system?.id;
  const planets = state.planetsBySystem.get(systemId)?.planets ?? [];
  const planet = planets.find((p) => p.id === planetId) ?? null;
  updatePlanetaryRecord(charId, (record2) => {
    const slot = record2.slots[index];
    if (!slot) return;
    slot.planetId = planetId;
    slot.colony = null;
    if (!planetId) {
      slot.productId = null;
      return;
    }
    // 换星球后，原来选的 P1 在新行星类型上做不了就清掉；P2–P4 保留
    if (slot.productId && state.planetaryCatalog) {
      const product = state.planetaryCatalog.products.find((p) => p.id === slot.productId);
      if (!product || (product.tier === 'pi1' && !productAllowedOnType(product, planet?.typeName))) slot.productId = null;
    }
  });
  renderPane();
}

function setPlanetarySlotTier(charId, index, tier) {
  if (!['pi1', 'pi2', 'pi3', 'pi4'].includes(tier) || colonySlotLocked(charId, index)) return;
  updatePlanetaryRecord(charId, (record) => {
    const slot = record.slots[index];
    if (!slot) return;
    if (slot.tier !== tier) {
      slot.tier = tier;
      slot.productId = null;
    }
  });
  renderPane();
}

function setPlanetarySlotProduct(charId, index, productId) {
  if (colonySlotLocked(charId, index)) return;
  updatePlanetaryRecord(charId, (record) => {
    const slot = record.slots[index];
    if (slot) slot.productId = productId;
  });
  renderPane();
}

// ---- ESI 角色与库存 -----------------------------------------------------------------
let esiOverviewPromise = null;

/** 把服务端快照里的技能和真实殖民地写进共用角色与行星规划；只处理还没应用过的新快照。 */
function applyEsiSnapshotsToState(onlyIds = null) {
  const status = state.esi.status;
  if (!status?.characters?.length || !state.meta?.esiSkills) return;
  const only = Array.isArray(onlyIds) && onlyIds.length ? new Set(onlyIds.map(Number)) : null;
  let characters = state.characters.map((char) => ({ ...char, skills: { ...char.skills } }));
  let draft = state.draftCharacters ? state.draftCharacters.map((char) => ({ ...char, skills: { ...char.skills } })) : null;
  let rosterChanged = false;
  let planChanged = false;

  for (const linked of status.characters) {
    if (only && !only.has(Number(linked.characterId))) continue;
    let char = characters.find((c) => c.esiId === linked.characterId);
    if (!char) {
      char = linkedCharacter(linked.name, linked.characterId);
      characters.push(char);
      rosterChanged = true;
    } else if (linked.name && char.name !== linked.name) {
      char = normalizeCharacter({ ...char, name: linked.name, esiId: linked.characterId });
      characters = characters.map((c) => (c.id === char.id ? char : c));
      rosterChanged = true;
    }
    const snapshot = state.esi.snapshots.get(linked.characterId);
    const skillsSection = snapshot?.sections?.skills;
    const planetsSection = snapshot?.sections?.planets;
    let record = planForCharacter(state.planetaryPlan, char.id);
    let recordChanged = false;

    if (skillsSection?.data?.levels && char.esiSkillsAt !== skillsSection.at) {
      const mapped = skillsFromEsi(skillsSection.data, state.meta.esiSkills);
      char = normalizeCharacter({ ...char, skills: mapped.skills, esiSkillsAt: skillsSection.at, esiId: linked.characterId });
      characters = characters.map((c) => (c.id === char.id ? char : c));
      if (draft) draft = draft.map((c) => (c.esiId === linked.characterId ? normalizeCharacter({ ...c, name: char.name, skills: mapped.skills, esiSkillsAt: skillsSection.at }) : c));
      record = { ...record, level: mapped.planetaryLevel, slots: record.slots.map((slot) => ({ ...slot })) };
      recordChanged = true;
      rosterChanged = true;
    }
    if (planetsSection?.data?.colonies && record.coloniesAt !== planetsSection.at) {
      const colonies = planetsSection.data.colonies;
      // 游戏内殖民地占前几个槽位（只读），其余槽位放回原来的手动安排
      const slots = slotsFromColonies(colonies, record.slots);
      const level = record.level;
      record = {
        ...record,
        slots,
        coloniesAt: planetsSection.at,
        level: colonies.length ? Math.max(level, Math.min(5, colonies.length - 1)) : level,
      };
      recordChanged = true;
    }
    if (recordChanged) {
      state.planetaryPlan = setCharacterPlan(state.planetaryPlan, char.id, record);
      planChanged = true;
    }
  }

  if (rosterChanged) {
    state.characters = characters;
    if (draft) state.draftCharacters = draft;
    try {
      localStorage.setItem(CHARACTERS_KEY, JSON.stringify(state.characters));
    } catch {
      /* 存不下就算了 */
    }
  }
  if (planChanged) savePlanetaryPlan();
  if (rosterChanged) {
    saveSettings();
    renderPlanBarSection();
  }
}

let esiIdentityPromise = null;
/** 启动时只读服务端本地保存的已关联身份，把全部 ESI 角色补进全局角色名单（不访问 ESI）。 */
function mergeEsiLinkedIdentities() {
  if (esiIdentityPromise) return esiIdentityPromise;
  esiIdentityPromise = (async () => {
    try {
      const status = await api('/api/esi/status');
      state.esi.status = status;
      const characters = [...state.characters];
      let changed = false;
      for (const linked of status?.characters ?? []) {
        if (characters.some((char) => char.esiId === linked.characterId)) continue;
        const index = characters.findIndex((char) => char.id === `esi-${linked.characterId}`);
        if (index >= 0) {
          characters[index] = normalizeCharacter({ ...characters[index], name: characters[index].name || linked.name, esiId: linked.characterId });
        } else {
          characters.push(linkedCharacter(linked.name, linked.characterId));
        }
        changed = true;
      }
      if (!changed) return;
      state.characters = characters;
      try {
        localStorage.setItem(CHARACTERS_KEY, JSON.stringify(state.characters));
      } catch {
        /* 存不下就算了 */
      }
      queueWorkspaceSync();
    } catch {
      /* 服务端未启用 ESI 或不可用时忽略，任务安排 / 行星规划仍可用已有角色 */
    } finally {
      esiIdentityPromise = null;
    }
  })();
  return esiIdentityPromise;
}

async function loadEsiOverview({ applyIds = null } = {}) {
  if (esiOverviewPromise) {
    await esiOverviewPromise;
    // 几个角色同时同步时，先完成的快照刷新可能早于后完成角色的写入：等它结束后再取一次。
    if (applyIds) return loadEsiOverview({ applyIds });
    return;
  }
  state.esi.loading = true;
  esiOverviewPromise = (async () => {
    try {
      const [status, data] = await Promise.all([api('/api/esi/status'), api('/api/esi/snapshots')]);
      state.esi.status = status;
      state.esi.snapshots = new Map((data.snapshots ?? []).map((snapshot) => [snapshot.characterId, snapshot]));
      state.esi.error = null;
      state.esi.loaded = true;
      applyEsiSnapshotsToState(applyIds);
    } catch (err) {
      state.esi.error = err.message;
      state.esi.loaded = true; // 失败后不自动重试，等用户点重试
    } finally {
      state.esi.loading = false;
      esiOverviewPromise = null;
      renderEsiPanelSection();
      if (state.tab === 'materials') renderPane();
    }
  })();
  return esiOverviewPromise;
}

function ensureEsiOverview() {
  if (state.esi.loaded || state.esi.loading || esiOverviewPromise) return;
  queueMicrotask(() => void loadEsiOverview());
}

/** 删除一个非 ESI 关联的全局手动角色，并从所有方案和行星规划中移除。 */
function deleteGlobalCharacter(characterId) {
  const char = state.characters.find((c) => c.id === characterId);
  if (!char || char.esiId) return;
  if (!window.confirm(`确定删除全局角色“${char.name}”吗？它会从所有配置方案和行星规划中移除，且无法恢复。`)) return;
  state.characters = state.characters.filter((c) => c.id !== characterId);
  state.planCharacters = (state.planCharacters ?? []).filter((link) => link.characterId !== characterId);
  if (state.draftCharacters) {
    state.draftCharacters = state.draftCharacters.filter((c) => c.id !== characterId);
    if (!state.draftCharacters.length) state.draftCharacters = null;
  }
  state.plans = {
    ...state.plans,
    plans: state.plans.plans.map((plan) => ({
      ...plan,
      data: { ...plan.data, planCharacters: (plan.data?.planCharacters ?? []).filter((link) => link?.characterId !== characterId) },
    })),
  };
  const selectedIds = (state.planetaryPlan.selectedIds ?? []).filter((id) => id !== characterId);
  const collapsedIds = (state.planetaryPlan.collapsedIds ?? []).filter((id) => id !== characterId);
  const characters = { ...state.planetaryPlan.characters };
  delete characters[characterId];
  state.planetaryPlan = { ...state.planetaryPlan, selectedIds, collapsedIds, characters };
  try {
    localStorage.setItem(CHARACTERS_KEY, JSON.stringify(state.characters));
  } catch {
    /* 存不下就算了 */
  }
  storePlans();
  savePlanetaryPlan();
  saveSettings();
  toast(`已删除全局角色“${char.name}”`);
  renderEsiPanelSection();
  if (state.tab === 'schedule' || state.tab === 'planetary' || state.tab === 'materials') renderPane();
}

/** 读取全部角色库存里出现的物品名称与类别；类型资料来自本地 SDE，只在本页缓存。 */
function ensureInventoryTypeInfo() {
  if (state.esi.typeLoading) return;
  const ids = new Set();
  for (const snapshot of state.esi.snapshots.values()) {
    for (const id of Object.keys(snapshot?.sections?.assets?.data?.totals ?? {})) ids.add(Number(id));
  }
  const missing = [...ids].filter((id) => !state.esi.typeInfo.has(id) && !state.esi.typeFailed.has(id));
  if (!missing.length) return;
  state.esi.typeLoading = true;
  Promise.all(chunk(missing, 1000).map((part) => api(`/api/types?ids=${part.join(',')}`)))
    .then((parts) => {
      for (const part of parts) {
        for (const [id, info] of Object.entries(part ?? {})) state.esi.typeInfo.set(Number(id), info);
      }
      for (const id of missing) if (!state.esi.typeInfo.has(id)) state.esi.typeFailed.add(id);
    })
    .catch(() => {
      for (const id of missing) state.esi.typeFailed.add(id);
    })
    .finally(() => {
      state.esi.typeLoading = false;
      if (state.esi.open) renderEsiPanelSection();
    });
}

function renderEsiPanelSection() {
  const el = $('esi-panel');
  if (!el) return;
  el.hidden = !state.esi.open;
  if (!state.esi.open) {
    el.replaceChildren();
    return;
  }
  ensureInventoryTypeInfo();
  // 重绘面板时保留遮罩层和对话框自身的滚动位置，避免点击展开明细后跳回顶部
  const oldDialog = el.querySelector('.esi-dialog');
  const oldDialogScroll = oldDialog?.scrollTop ?? 0;
  const oldOverlayScroll = el.scrollTop;
  renderEsi(el, {
    result: state.result,
    state,
    actions: {
      close: closeEsiPanel,
      reloadEsi: () => void loadEsiOverview(),
      startEsiLogin: () => { window.location.href = '/api/esi/login'; },
      syncEsi: (ids) => void syncEsi(ids),
      setInventoryOnlyMissing: (value) => {
        state.inventoryOnlyMissing = !!value;
        renderEsiPanelSection();
      },
      setLinkedOpen: (open) => {
        state.esi.linkedOpen = !!open;
      },
      setManualOpen: (open) => {
        state.esi.manualOpen = !!open;
      },
      setInventoryGroupOpen: (key, open) => {
        state.esi.groupOpen = { ...state.esi.groupOpen, [key]: !!open };
      },
      setOverviewGroupOpen: (key, open) => {
        state.esi.inventoryGroupOpen = { ...state.esi.inventoryGroupOpen, [key]: !!open };
      },
      setInventoryQuery: (value) => {
        state.esi.inventoryQuery = String(value ?? '');
        renderEsiPanelSection();
        const input = $('esi-inventory-search');
        if (input) {
          input.focus();
          input.setSelectionRange(input.value.length, input.value.length);
        }
      },
      deleteGlobalCharacter,
      toggleOwnedDetail: (typeId) => {
        state.esi.ownedDetailId = state.esi.ownedDetailId === typeId ? null : typeId;
        renderEsiPanelSection();
      },
      setBlueprintGroupOpen: (key, open) => { state.esi.blueprintGroupOpen = { ...state.esi.blueprintGroupOpen, [key]: !!open }; },
    },
  });
  const newDialog = el.querySelector('.esi-dialog');
  if (newDialog) newDialog.scrollTop = oldDialogScroll;
  el.scrollTop = oldOverlayScroll;
}

function openEsiPanel() {
  state.esi.open = true;
  renderEsiPanelSection();
  ensureEsiOverview();
}

function closeEsiPanel() {
  if (!state.esi.open) return;
  state.esi.open = false;
  renderEsiPanelSection();
}

async function syncEsi(characterIds = null) {
  const all = !Array.isArray(characterIds);
  let ids = [];
  if (all) {
    // 全部同步只允许一个；单个角色同步进行中时也不重复发起全部同步。
    if (state.esi.syncingAll || state.esi.syncingIds.size) return;
    state.esi.syncingAll = true;
  } else {
    if (state.esi.syncingAll) return;
    ids = [...new Set(characterIds.map(Number))].filter((id) => !state.esi.syncingIds.has(id));
    if (!ids.length) return;
    for (const id of ids) state.esi.syncingIds.add(id);
    characterIds = ids;
  }
  renderEsiPanelSection();
  try {
    const data = await api('/api/esi/sync', { method: 'POST', body: { characterIds: characterIds ?? undefined } });
    const failed = (data.results ?? []).flatMap((r) => (r.ok ? [] : [r.error ?? `角色 ${r.characterId} 同步失败`]));
    const sectionErrors = (data.results ?? []).flatMap((r) => Object.values(r.sections ?? {}).filter((s) => !s.ok).map((s) => s.error));
    state.esi.status = data.status;
    await loadEsiOverview({ applyIds: Array.isArray(characterIds) ? characterIds : null });
    toast(failed.length || sectionErrors.length ? `同步完成，但有失败：${[...failed, ...sectionErrors][0]}` : '手动同步完成', { error: !!(failed.length || sectionErrors.length) });
  } catch (err) {
    toast(`手动同步失败：${err.message}`, { error: true });
  } finally {
    if (all) state.esi.syncingAll = false;
    else for (const id of ids) state.esi.syncingIds.delete(id);
    renderEsiPanelSection();
  }
}

const scheduledPlanetSystems = new Set();
const scheduledNeighborSystems = new Set();
/** 行星规划里有星系但还没取行星/相邻星系列表时，按星系补取（服务端先查缓存）。 */
function ensurePlanetSystemsForPlan() {
  const planSystems = new Map();
  for (const record of Object.values(state.planetaryPlan.characters ?? {})) {
    for (const slot of record.slots ?? []) {
      const system = slot.system;
      if (!system?.id) continue;
      planSystems.set(system.id, system);
      if (state.planetsBySystem.has(system.id) || scheduledPlanetSystems.has(system.id)) continue;
      scheduledPlanetSystems.add(system.id);
      queueMicrotask(() => {
        scheduledPlanetSystems.delete(system.id);
        void loadSystemPlanets(system);
      });
    }
  }
  for (const id of planSystems.keys()) {
    if (state.neighborsBySystem.has(id) || scheduledNeighborSystems.has(id)) continue;
    scheduledNeighborSystems.add(id);
    queueMicrotask(() => {
      scheduledNeighborSystems.delete(id);
      void loadSystemNeighbors(id);
    });
  }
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
      // 矿物类产物购买时的买单价格比例：只在按买一价采购时生效
      mineralRatio: state.settings.buySide === 'buy' ? mineralBuyRatio(state.settings) : 100,
      isPinned: (id) => state.decisions[id] != null,
      toggle: (key) => void (state.expanded.has(key) ? state.expanded.delete(key) : state.expanded.add(key), renderPane()),
      choose,
      reset: (node) => void (delete state.decisions[node.id], form.refresh(), saveSettings(), recalc()),
    });
  } else if (state.tab === 'raw') renderRaw($('pane-raw'), result);
  else if (state.tab === 'intermediates') renderIntermediates($('pane-intermediates'), result);
  else if (state.tab === 'materials') {
    const linkedIds = new Set(state.characters.filter((char) => char.esiId).map((char) => Number(char.esiId)));
    const snapshots = [...state.esi.snapshots.values()].filter((snapshot) => linkedIds.has(Number(snapshot.characterId)));
    renderMaterialNeeds($('pane-materials'), {
      result, snapshots, state,
      actions: {
        setOnlyMissing: (value) => { state.materialsOnlyMissing = !!value; renderPane(); },
        toggleOwned: (typeId) => { state.materialsOwnedDetailId = state.materialsOwnedDetailId === typeId ? null : typeId; renderPane(); },
      },
    });
  } else if (state.tab === 'planetary') {
    ensurePlanetarySelection();
    ensurePlanetaryCatalog();
    ensurePlanetSystemsForPlan();
    renderPlanetary($('pane-planetary'), result, state, {
      setPlanetaryP1Planets: (planets) => {
        const n = Math.floor(Number(planets));
        state.planetaryP1Planets = planets == null || !Number.isFinite(n) || n <= 0 ? null : Math.min(9999, n);
        renderPane(); // 只影响一级产物表的展示，不用重算
      },
      searchSystems: (query) => api(`/api/systems?q=${encodeURIComponent(query)}`),
      addGlobalCharacter: addPlanetaryGlobalCharacter,
      // 估算区提示“有已安排星球的角色不在规划里”时，一键把它们全部加入
      addCharacters: addPlanetaryCharacters,
      removeCharacter: removePlanetaryCharacter,
      setLevel: (charId, level) => {
        updatePlanetaryRecord(charId, (record) => {
          record.level = Math.max(0, Math.min(5, Math.round(Number(level) || 0)));
        });
        renderPane();
      },
      toggleCollapsed: (charId) => {
        state.planetaryPlan = setCharacterCollapsed(state.planetaryPlan, charId, !isCharacterCollapsed(state.planetaryPlan, charId));
        savePlanetaryPlan();
        renderPane();
        // 整页重绘后按钮换成了新元素：把焦点放回这个角色的折叠按钮，键盘可以直接再按一次
        const foldButton = [...document.querySelectorAll('#pane-planetary .planetary-fold')].find((button) => button.dataset.charId === charId);
        foldButton?.focus({ preventScroll: true });
      },
      setSlotSystem: setPlanetarySlotSystem,
      applySystemToEmptySlots,
      retryPlanets: (system) => void loadSystemPlanets(system, { force: true }),
      setSlotPlanet: setPlanetarySlotPlanet,
      setSlotTier: setPlanetarySlotTier,
      setSlotProduct: setPlanetarySlotProduct,
    });
  } else if (state.tab === 'refine') {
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
      characters: state.draftCharacters ?? selectedCharacters(),
      availableCharacters: availableGlobalCharacters(),
      draftDirty: !!state.draftCharacters,
      setCharacters: editCharacters,
      addExistingCharacter,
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
  return {
    add: (id) => void addProduct(id),
    setQty: setProductQty,
    scaleQty: scaleProductQty,
    remove: removeProduct,
    show: showProduct,
    clear: clearProducts,
    move: moveProduct,
    toggleCollapse: () => {
      state.collapsed.plan = !state.collapsed.plan;
      renderPlan(state, planActions());
    },
  };
}

// ---- 方案管理（本地存储，见 plans.js） ------------------------------------------------
function defaultExpanded() {
  return new Set(['r', ...'0123456789'.split('')]);
}

const systemLabel = (system) => (system ? (system.zh && system.zh !== system.en ? `${system.zh} ${system.en}` : system.en) : '');

function renderPlanBarSection() {
  // 正在“另存为 / 重命名”输入框里打字时，重算重绘不要把焦点和光标位置丢掉
  const active = document.activeElement;
  const editingName = active?.id === 'plan-name-input';
  const caret = editingName ? active.selectionStart : null;
  renderPlanBar($('plan-bar'), state, planBarActions());
  if (editingName) {
    const input = $('plan-name-input');
    if (input) {
      input.focus();
      if (caret != null) input.setSelectionRange(caret, caret);
    }
  }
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
    openHistory: () => void togglePlanHistory(),
    closeHistory: () => {
      state.planHistory.open = false;
      renderPlanBarSection();
    },
    restoreHistoryPlan: (historyId, planId) => void restoreHistoryPlan(historyId, planId),
    restoreHistoryWorkspace: (historyId) => void restoreHistoryWorkspace(historyId),
  };
}

/** 打开 / 关闭历史快照面板；打开时读取服务端历史列表。 */
async function togglePlanHistory() {
  const hist = state.planHistory;
  if (hist.open) {
    hist.open = false;
    renderPlanBarSection();
    return;
  }
  hist.open = true;
  hist.loading = true;
  hist.error = null;
  renderPlanBarSection();
  try {
    const res = await api('/api/workspace/history');
    hist.items = res.items ?? [];
  } catch (err) {
    hist.error = err.message;
  } finally {
    hist.loading = false;
    renderPlanBarSection();
  }
}

/** 把某份历史快照里的一个方案恢复成新方案（不改动现有方案）。 */
async function restoreHistoryPlan(historyId, planId) {
  try {
    const snapshot = await api(`/api/workspace/history?id=${encodeURIComponent(historyId)}`);
    const source = (snapshot?.plans?.plans ?? []).find((p) => p.id === planId);
    if (!source) throw new Error('该历史版本里没有这个方案');
    persistNow();
    state.plans = createPlan(state.plans, `${source.name}（历史）`, source.data);
    storePlans();
    state.planHistory.open = false;
    const plan = activePlan(state.plans);
    applyStateData(plan.data);
    await loadProducts();
    toast(`已从历史版本恢复为新方案「${plan.name}」`);
  } catch (err) {
    toast(`恢复失败：${err.message}`, { error: true });
  }
}

/** 用某份历史快照整体覆盖当前工作区（服务端会先把当前版本另存一份快照）。 */
async function restoreHistoryWorkspace(historyId) {
  if (!window.confirm('确定用这份历史版本整体覆盖当前工作区吗？当前版本会先自动保存一份历史快照。')) return;
  try {
    const saved = await api('/api/workspace/restore', { method: 'POST', body: { id: historyId } });
    state.planHistory.open = false;
    applyWorkspace(saved);
    await loadProducts();
    toast('已恢复历史版本');
  } catch (err) {
    toast(`恢复失败：${err.message}`, { error: true });
  }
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
  // 旧方案内嵌的角色定义合并进全局名单；方案只保留选中的全局角色和负责阶段
  if (normalized.legacyCharacters?.length) {
    const global = [...state.characters];
    for (const legacy of normalized.legacyCharacters) {
      if (!global.some((char) => char.id === legacy.id)) global.push(normalizeCharacter(legacy));
    }
    state.characters = global;
    try {
      localStorage.setItem(CHARACTERS_KEY, JSON.stringify(state.characters));
    } catch {
      /* 存不下就算了 */
    }
  }
  const globalIds = new Set(state.characters.map((char) => char.id));
  state.planCharacters = normalized.planCharacters.filter((link) => globalIds.has(link.characterId));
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
const TAB_NAMES = ['tree', 'raw', 'intermediates', 'materials', 'planetary', 'refine', 'cost', 'schedule'];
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

/** 加载请求的序号：前一次加载还没完成又发起了新的（切换方案 / 枢纽、增删成品）时，旧请求的结果不再使用 */
let loadSeq = 0;
/** 把清单里还没有子图的成品补齐，然后取价、计算。返回 true 表示加载完成；false 表示失败（已显示「加载失败」）；被后一次加载取代时返回 undefined。 */
async function loadProducts(refresh = false) {
  const seq = ++loadSeq;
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
      // 成交历史按天缓存：服务端只在 ESI 发布了新的一天时才重拉，这里不需要跟着刷新行情
      await fetchVolumes();
      await fetchIndices(false);
      if (seq !== loadSeq) return;
      recalc();
    });
    if (seq !== loadSeq) return;
    // 正在输入下一个成品时不要冲掉搜索框里的文字
    if (document.activeElement !== $('search')) $('search').value = nameOf(state.currentProductId);
    renderDataNote();
    writeHash();
    return true;
  } catch (err) {
    showStatus(`加载失败：${err.message}`, true);
    return seq === loadSeq ? false : undefined;
  }
}

/** 从搜索结果里选中一个成品：已在清单里就切过去看它，否则加进清单。返回值同 loadProducts。 */
async function addProduct(id, qty = 1) {
  if (state.products.some((p) => p.id === id)) {
    showProduct(id);
    return;
  }
  state.products.push({ id, qty });
  state.currentProductId = id;
  state.expanded = new Set(['r', ...'0123456789'.split('').map((i) => `r.${i}`)]); // 默认展开到第二层
  saveSettings();
  return loadProducts();
}

function setProductQty(id, qty) {
  const product = state.products.find((p) => p.id === id);
  if (!product || !(qty >= 1)) return;
  product.qty = qty;
  saveSettings();
  writeHash();
  recalc();
}

/** 批量按比例调整生产清单里的数量：每种成品的数量都乘以同一个倍数（四舍五入，最少 1）。 */
function scaleProductQty(factor) {
  const ratio = Number(factor);
  if (!Number.isFinite(ratio) || ratio <= 0) {
    toast('批量调整的倍数需要大于 0', { error: true });
    return;
  }
  if (!state.products.length) return;
  const before = state.products.map((p) => p.qty);
  for (const product of state.products) product.qty = scaleQuantity(product.qty, ratio);
  if (state.products.every((p, index) => p.qty === before[index])) {
    toast('数量没有变化');
    return;
  }
  saveSettings();
  writeHash();
  recalc();
  toast(`生产清单 ${state.products.length} 个成品的数量已调整为原来的 ${fmtQty(ratio)} 倍`);
}

/** 拖拽调整生产清单顺序：把 id 移到 targetId 前面（before）或后面（after）。 */
function moveProduct(id, targetId, position) {
  if (id === targetId) return;
  const from = state.products.findIndex((p) => p.id === id);
  if (from < 0) return;
  const next = state.products.slice();
  const [item] = next.splice(from, 1);
  const targetIndex = next.findIndex((p) => p.id === targetId);
  if (targetIndex < 0) return;
  next.splice(position === 'after' ? targetIndex + 1 : targetIndex, 0, item);
  state.products = next;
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
      await fetchVolumes({ check: true });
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
function renderHotPanelSection({ keepScroll = true } = {}) {
  renderHotPanel($('hot-panel'), state, hotActions(), { keepScroll });
}

/** 生产清单变了（本页加入，或别的页面 / 设备同步过来）时，刷新面板里各行的「加入清单 / 已加入」。 */
function syncHotAddedState() {
  if (state.hot.open) syncHotAdded($('hot-panel'), state.products.map((p) => p.id));
}

function hotActions() {
  // 切换视图 / 排序 / 筛选后列表内容变了，回到顶部
  const relist = () => renderHotPanelSection({ keepScroll: false });
  return {
    close: () => closeHotPanel(),
    reload: () => void fetchHot(),
    sync: () => void startHotSync(),
    view: (mode) => {
      state.hot.view = mode === 'all' ? 'all' : 'category';
      relist();
    },
    sort: (field) => {
      state.hot.sort = field;
      relist();
    },
    category: (value) => {
      state.hot.category = value;
      relist();
    },
    tech: (value) => {
      state.hot.tech = value;
      relist();
    },
    add: (id, label) => void addFromHot(id, label),
  };
}

function openHotPanel() {
  state.hot.open = true;
  state.hot.added = 0;
  state.hot.notice = null;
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

/** 面板列表上方的提示行：加入结果写在这里（toast 在面板底下看不到，放在面板上又会挡住列表最后几行）。 */
function hotNotice(kind, message) {
  state.hot.notice = { kind, message };
  setHotNotice($('hot-panel'), state.hot.notice);
}

/**
 * 热门成品面板里点「加入清单」：面板保持打开，可以连续添加多个成品。
 * 成品一写进清单就把这一行改成「已加入」，不用等数据加载完。
 */
async function addFromHot(id, label = nameOf(id)) {
  if (state.products.some((p) => p.id === id)) {
    syncHotAddedState();
    hotNotice('info', `${label} 已在生产清单中`);
    return;
  }
  const loading = addProduct(id); // 同步部分已经把成品写进清单
  syncHotAddedState();
  const ok = await loading;
  if (ok === false) hotNotice('error', `${label} 已加入生产清单，但数据加载失败，请关闭面板后点「刷新价格」重试`);
  else hotNotice('ok', `已加入 ${label}（本次共 ${++state.hot.added} 个）`);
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
  loadPlanetaryPlanLocal();
  // 优先从服务器恢复工作区；服务器为空的第一次启动则沿用浏览器本地数据，并在稍后迁移上去
  const hadServerData = await loadServerWorkspace();
  // 全局角色名单不跟随方案切换
  loadCharacters();
  // 先把服务端已关联的全部 ESI 角色补进全局名单，再恢复方案，避免方案里选中的 ESI 角色被过滤
  await mergeEsiLinkedIdentities();
  // 优先恢复方案库里的活动方案；没有方案时沿用旧的单一自动保存状态
  state.plans = loadPlanStore();
  const savedPlan = activePlan(state.plans);
  if (savedPlan) applyStateData(savedPlan.data);
  else {
    loadSettings();
    state.planCharacters = state.characters.filter((char) => !char.esiId).map((char) => ({ characterId: char.id, stages: [...char.stages] }));
  }
  // 地址栏里的 #p=成品x数量&tab=标签页&mode=模式：没有活动方案时（未保存的方案 / 首次打开）沿用地址栏的清单与模式；
  // 有已保存的活动方案时以方案为准，不用旧链接里的 #p / mode 覆盖，避免把旧清单随任何一次保存写进方案并覆盖其他设备
  const initial = readHash();
  if (!savedPlan) {
    if (initial.products.length) state.products = initial.products;
    if (MODES.includes(initial.mode)) state.settings.mode = initial.mode;
  }
  if (!state.products.length) state.products = [{ id: DEFAULT_PRODUCT, qty: 1 }];
  const viewId = initial.view && state.products.some((p) => p.id === initial.view) ? initial.view : null;
  state.currentProductId = viewId ?? (state.products.some((p) => p.id === state.currentProductId) ? state.currentProductId : state.products[0].id);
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
        await fetchVolumes();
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
      // ME 0～10、TE 0～20：留空或不是数字就清除覆盖
      const bounded = (value, max) => {
        const n = Math.round(Number(value));
        return value == null || value === '' || !Number.isFinite(n) ? null : Math.max(0, Math.min(max, n));
      };
      for (const [key, value] of Object.entries(patch)) {
        const clean = key === 'me' ? bounded(value, 10) : key === 'te' ? bounded(value, 20) : value;
        if (clean == null) delete decision[key];
        else decision[key] = clean;
      }
      if (Object.keys(decision).length) state.decisions[id] = decision;
      else delete state.decisions[id];
      saveSettings(); // 蓝图 ME / TE 覆盖要保存进当前方案，刷新或切换方案后不丢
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
  $('esi-btn').addEventListener('click', () => (state.esi.open ? closeEsiPanel() : openEsiPanel()));
  $('esi-panel').addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeEsiPanel();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.hot.open) closeHotPanel();
    if (event.key === 'Escape' && state.esi.open) closeEsiPanel();
  });
  $('check-sde').addEventListener('click', () => void updateSde());
  void loadLowIndex();
  // 窄屏上设置面板默认收起
  $('settings-toggle').addEventListener('click', () => {
    const open = $('settings').classList.toggle('is-open');
    $('settings-toggle').setAttribute('aria-expanded', open ? 'true' : 'false');
    // 手机端设置面板在页面较下方，展开后滚动到面板位置，避免看起来没反应
    if (open && window.matchMedia?.('(max-width: 640px)').matches) $('settings')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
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
  const hashParams = new URLSearchParams(location.hash.slice(1));
  const esiCallback = hashParams.get('esi');
  if (esiCallback) {
    const message = hashParams.get('message');
    await loadEsiOverview();
    if (esiCallback === 'linked') toast('角色已关联，点“手动同步”后才会拉取技能、资产和行星数据');
    else toast(`授权失败：${message || '请重试'}`, { error: true });
    for (const key of ['esi', 'character', 'message']) hashParams.delete(key);
    history.replaceState(null, '', `${location.pathname}${location.search}${hashParams.toString() ? `#${hashParams}` : ''}`);
    openEsiPanel();
  }
  state.expanded = new Set(['r', ...'0123456789'.split('')]); // 默认展开到第二层
  // 关闭 / 刷新页面时把还没发出去的改动尽快送出去
  window.addEventListener('pagehide', () => {
    if (!state.workspaceEnabled) return;
    // 防抖还没到点的修改先落盘（它会同时排队上传），再尽量把排队的上传发出去
    if (settingsSavePending) persistNow();
    if (workspaceDirty) void pushWorkspace({ keepalive: true });
  });
  // 定时 / 回到前台时检查服务器工作区版本，跟随其他页面或设备的修改；
  // 上次上传失败（离线）时在这里重试
  const syncTick = () => {
    void refreshWorkspaceFromServer();
    if (state.workspaceEnabled && workspaceUnsynced && !workspacePushing) void pushWorkspace();
  };
  setInterval(syncTick, 10_000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refreshWorkspaceFromServer();
  });
  window.addEventListener('focus', () => void refreshWorkspaceFromServer());
  await loadProducts();
}

boot();
