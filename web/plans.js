/**
 * 方案（生产清单 + 枢纽 + 星系 + 设置 + 角色 + 逐行选择）的本地保存、校验与导入导出。
 * 不依赖 DOM，可在 Node 里直接测试；存储读写全部用 try/catch 包住，存储不可用时降级为仅本次会话有效。
 */
import { TASK_STAGE_KEYS, defaultCharacter, defaultSettings, mergeSettings, normalizeCharacter } from './rules.js';

export const PLANS_KEY = 'eve-indy.plans.v1';
export const PLAN_EXPORT_FORMAT = 'eve-indy-plan';
export const PLAN_VERSION = 1;

const MAX_PRODUCTS = 50;
const MAX_NAME_LENGTH = 60;
const UNNAMED = '未命名方案';

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => JSON.parse(JSON.stringify(v));
const positiveInt = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

export function emptyStore() {
  return { version: PLAN_VERSION, activeId: null, plans: [] };
}

/** 整理方案名称：合并空白、去首尾空格、截断长度；空名用「未命名方案」。 */
export function cleanPlanName(name) {
  const text = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH);
  return text || UNNAMED;
}

/** 成品清单：正整数 id、数量至少 1，按 id 去重（保留先出现的那个）。 */
export function normalizeProducts(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const id = positiveInt(item?.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, qty: Math.max(1, Math.round(Number(item?.qty) || 1)) });
    if (out.length >= MAX_PRODUCTS) break;
  }
  return out;
}

/** 蓝图 ME / TE 覆盖的取值范围（整数百分比）。 */
export const DECISION_LIMITS = { me: 10, te: 20 };

/**
 * 逐行的获取方式选择：只保留带 kind 的对象项，并只留 kind / recipe / src 三个已知字段；
 * 另外保留当前成品蓝图的 ME / TE 覆盖（me 0～10、te 0～20 的整数，越界的截到边界）。
 */
export function normalizeDecisions(value) {
  const out = {};
  if (!isObject(value)) return out;
  for (const [key, decision] of Object.entries(value)) {
    if (!positiveInt(key) || !isObject(decision)) continue;
    const clean = {};
    if (['buy', 'make', 'refine'].includes(decision.kind)) clean.kind = decision.kind;
    const recipe = positiveInt(decision.recipe);
    if (recipe) clean.recipe = recipe;
    const src = positiveInt(decision.src);
    if (src) clean.src = src;
    for (const field of Object.keys(DECISION_LIMITS)) {
      const n = Math.round(Number(decision[field]));
      if (decision[field] == null || decision[field] === '' || !Number.isFinite(n)) continue;
      clean[field] = Math.max(0, Math.min(DECISION_LIMITS[field], n));
    }
    if (Object.keys(clean).length) out[key] = clean;
  }
  return out;
}

/** 星系：至少要有正整数 id，名称字段保存下来供显示。 */
export function normalizeSystem(value) {
  if (!isObject(value)) return null;
  const id = positiveInt(value.id);
  if (!id) return null;
  return { id, en: String(value.en ?? ''), zh: String(value.zh ?? '') };
}

/**
 * 校验并补全一份方案数据（来自本地存储或导入的 JSON）。
 * 坏字段回退默认值，不抛错；未知字段忽略。
 * @returns {{products:object[], hubId:string, system:object|null, settings:object, characters:object[], decisions:object, currentProductId:number|null}}
 */
export function normalizePlanData(data, meta) {
  const source = isObject(data) ? data : {};
  const hubs = Array.isArray(meta?.hubs) ? meta.hubs : [];
  const products = normalizeProducts(source.products);
  const hubId = hubs.some((hub) => hub.id === source.hubId) ? source.hubId : (hubs[0]?.id ?? 'jita');
  // 旧版方案里内嵌了完整角色定义；读出来交给页面合并进全局角色名单，方案只保留选中的角色 id 和负责阶段
  const legacyCharacters = (Array.isArray(source.characters) ? source.characters.filter(isObject) : []).map((char) => {
    const normalized = normalizeCharacter(char);
    if (!normalized.id) normalized.id = defaultCharacter(normalized.name || '角色').id;
    if (!normalized.name) normalized.name = '角色';
    return normalized;
  });
  const planCharacters = normalizePlanCharacters(source.planCharacters, legacyCharacters);
  const settings = isObject(source.settings) ? source.settings : {};
  const current = positiveInt(source.currentProductId);
  return {
    products,
    hubId,
    system: normalizeSystem(source.system),
    settings: mergeSettings(defaultSettings(), settings),
    planCharacters,
    legacyCharacters,
    decisions: normalizeDecisions(source.decisions),
    currentProductId: products.some((p) => p.id === current) ? current : (products[0]?.id ?? null),
  };
}

/** 方案里选中的全局角色：只存角色 id 和该方案负责的阶段。 */
export function normalizePlanCharacters(value, legacyCharacters = []) {
  const source = Array.isArray(value) ? value : legacyCharacters.map((char) => ({ characterId: char.id, stages: char.stages }));
  const seen = new Set();
  const out = [];
  for (const entry of source) {
    if (!isObject(entry)) continue;
    const characterId = typeof entry.characterId === 'string' ? entry.characterId : '';
    if (!characterId || seen.has(characterId)) continue;
    seen.add(characterId);
    const stages = Array.isArray(entry.stages) ? TASK_STAGE_KEYS.filter((key) => entry.stages.includes(key)) : [...TASK_STAGE_KEYS];
    out.push({ characterId, stages });
  }
  return out;
}

/** 从运行时页面状态取一份方案快照（深拷贝，不共享引用）。 */
export function snapshotState(state) {
  return clone({
    products: state.products ?? [],
    hubId: state.hubId,
    system: state.system ?? null,
    settings: state.settings,
    planCharacters: state.planCharacters ?? [],
    decisions: state.decisions ?? {},
    currentProductId: state.currentProductId ?? null,
  });
}

// ---- 方案列表操作（都返回新的 store，不修改传入的对象） ------------------------------

const newPlanId = () => `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function uniqueName(plans, name, exceptId = null) {
  const taken = new Set(plans.filter((p) => p.id !== exceptId).map((p) => p.name));
  if (!taken.has(name)) return name;
  for (let i = 2; ; i++) {
    const candidate = `${name} (${i})`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function activePlan(store) {
  return store?.plans?.find((p) => p.id === store.activeId) ?? null;
}

export function createPlan(store, name, data) {
  const plans = store?.plans ?? [];
  const plan = {
    id: newPlanId(),
    name: uniqueName(plans, cleanPlanName(name)),
    updatedAt: Date.now(),
    data: clone(data),
  };
  return { version: PLAN_VERSION, activeId: plan.id, plans: [...plans, plan] };
}

export function updatePlan(store, id, data) {
  const plans = store?.plans ?? [];
  if (!plans.some((p) => p.id === id)) return store;
  return { ...store, plans: plans.map((p) => (p.id === id ? { ...p, updatedAt: Date.now(), data: clone(data) } : p)) };
}

export function renamePlan(store, id, name) {
  const plans = store?.plans ?? [];
  if (!plans.some((p) => p.id === id)) return store;
  const unique = uniqueName(plans, cleanPlanName(name), id);
  return { ...store, plans: plans.map((p) => (p.id === id ? { ...p, name: unique, updatedAt: Date.now() } : p)) };
}

export function deletePlan(store, id) {
  const plans = (store?.plans ?? []).filter((p) => p.id !== id);
  return { version: PLAN_VERSION, activeId: store?.activeId === id ? null : (store?.activeId ?? null), plans };
}

export function selectPlan(store, id) {
  const activeId = (store?.plans ?? []).some((p) => p.id === id) ? id : null;
  return { ...store, activeId };
}

/**
 * 合并两份工作区（本地待保存的 local 与服务器最新的 remote）：方案按 id 逐个比较 updatedAt，谁新用谁；
 * 只在一边存在的方案保留；活动方案优先保留本地选中的，state 跟随所选活动方案的来源。
 * 用于保存冲突（409）时保留本页对其他方案的修改，同时不丢掉服务器上更新的方案。
 * @param {{state:object|null, plans:object}} local
 * @param {{state:object|null, plans:object}} remote
 */
export function mergeWorkspaces(local, remote) {
  const localStore = local?.plans ?? emptyStore();
  const remoteStore = remote?.plans ?? emptyStore();
  const localPlans = new Map((localStore.plans ?? []).map((p) => [p.id, p]));
  const remotePlans = new Map((remoteStore.plans ?? []).map((p) => [p.id, p]));
  const plans = [];
  const source = new Map();
  for (const id of new Set([...localPlans.keys(), ...remotePlans.keys()])) {
    const lp = localPlans.get(id);
    const rp = remotePlans.get(id);
    if (lp && rp) {
      if ((Number(lp.updatedAt) || 0) >= (Number(rp.updatedAt) || 0)) {
        plans.push(lp);
        source.set(id, 'local');
      } else {
        plans.push(rp);
        source.set(id, 'remote');
      }
    } else if (lp) {
      plans.push(lp);
      source.set(id, 'local');
    } else {
      plans.push(rp);
      source.set(id, 'remote');
    }
  }
  let activeId = null;
  if (localStore.activeId && source.has(localStore.activeId)) activeId = localStore.activeId;
  else if (remoteStore.activeId && source.has(remoteStore.activeId)) activeId = remoteStore.activeId;
  const stateFromLocal = !activeId || source.get(activeId) === 'local';
  const state = stateFromLocal ? (local?.state ?? remote?.state ?? null) : (remote?.state ?? local?.state ?? null);
  return {
    state,
    plans: {
      version: localStore.version ?? remoteStore.version ?? 1,
      activeId,
      plans,
    },
  };
}

// ---- 导入导出 ------------------------------------------------------------------------

/** 导出为带格式标记的 JSON 文本。 */
export function serializePlan(plan) {
  return JSON.stringify({ format: PLAN_EXPORT_FORMAT, version: PLAN_VERSION, name: plan.name, data: plan.data }, null, 2);
}

/** 解析导入的方案 JSON；格式不对或内容无效时抛出可读错误。 */
export function parsePlanJson(text, meta) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('不是有效的 JSON 文件');
  }
  if (!isObject(raw) || raw.format !== PLAN_EXPORT_FORMAT) throw new Error('不是本工具导出的方案文件');
  if (raw.version !== PLAN_VERSION) throw new Error(`不支持的方案版本：${raw.version ?? '未知'}`);
  if (!isObject(raw.data)) throw new Error('方案文件缺少数据');
  const data = normalizePlanData(raw.data, meta);
  if (!data.products.length) throw new Error('方案文件里没有成品');
  return { name: cleanPlanName(raw.name), data };
}

// ---- 本地存储 ------------------------------------------------------------------------

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** 读取方案库；内容损坏时当成空库。 */
export function loadPlanStore(storage = defaultStorage()) {
  if (!storage) return emptyStore();
  let raw;
  try {
    raw = JSON.parse(storage.getItem(PLANS_KEY) ?? 'null');
  } catch {
    return emptyStore();
  }
  if (!isObject(raw) || !Array.isArray(raw.plans)) return emptyStore();
  const seen = new Set();
  const plans = [];
  for (const plan of raw.plans) {
    if (!isObject(plan) || typeof plan.id !== 'string' || !plan.id || seen.has(plan.id) || !isObject(plan.data)) continue;
    seen.add(plan.id);
    plans.push({ id: plan.id, name: cleanPlanName(plan.name), updatedAt: Number(plan.updatedAt) || 0, data: plan.data });
  }
  const activeId = plans.some((p) => p.id === raw.activeId) ? raw.activeId : null;
  return { version: PLAN_VERSION, activeId, plans };
}

/** 写入方案库；存储不可用或写满时返回 false（不抛错）。 */
export function writePlanStore(store, storage = defaultStorage()) {
  if (!storage) return false;
  try {
    storage.setItem(PLANS_KEY, JSON.stringify(store));
    return true;
  } catch {
    return false;
  }
}
