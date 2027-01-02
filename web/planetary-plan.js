/** 角色行星规划：数据规范化、按行星类型筛选可造产物。纯函数，无 DOM / 网络。 */
import { MAX_PLANET_SLOTS, planetarySlots } from './rules.js';

export const PRODUCT_TIERS = ['pi1', 'pi2', 'pi3', 'pi4'];
export const TIER_LABELS = { pi1: 'P1', pi2: 'P2', pi3: 'P3', pi4: 'P4' };

const intOrNull = (value) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

export function normalizeSystem(system) {
  const id = intOrNull(system?.id);
  if (!id) return null;
  return {
    id,
    en: String(system.en ?? ''),
    zh: String(system.zh ?? ''),
    security: Number.isFinite(Number(system.security)) ? Number(system.security) : null,
  };
}

const isList = (value) => (Array.isArray(value) ? value : []);

function normalizeColony(colony) {
  if (!colony || typeof colony !== 'object') return null;
  const products = isList(colony.products)
    .filter((p) => p && intOrNull(p.id) && PRODUCT_TIERS.includes(p.tier)).map((p) => ({ id: Number(p.id), tier: p.tier }));
  const extractedProducts = isList(colony.extractedProducts)
    .filter((p) => p && intOrNull(p.id)).map((p) => ({ id: Number(p.id), zh: String(p.zh ?? ''), en: String(p.en ?? '') }));
  // 游戏里每种产物的工厂数量、采集器上的采集程序：旧快照没有这两项（null），估产量时退回按每种产物 1 座工厂算
  const factories = Array.isArray(colony.factories)
    ? colony.factories.filter((f) => f && intOrNull(f.id) && PRODUCT_TIERS.includes(f.tier) && intOrNull(f.count)).map((f) => ({ id: Number(f.id), tier: f.tier, count: intOrNull(f.count) }))
    : null;
  const extractors = Array.isArray(colony.extractors)
    ? colony.extractors.filter((e) => e && intOrNull(e.id)).map((e) => ({
        id: Number(e.id),
        zh: String(e.zh ?? ''),
        en: String(e.en ?? ''),
        heads: Math.max(0, Math.round(Number(e.heads) || 0)),
        qtyPerCycle: Math.max(0, Number(e.qtyPerCycle) || 0),
        cycleTimeSec: Math.max(0, Number(e.cycleTimeSec) || 0),
        installedTime: e.installedTime ? String(e.installedTime) : null,
        expiryTime: e.expiryTime ? String(e.expiryTime) : null,
      }))
    : null;
  return {
    upgradeLevel: Math.max(0, Math.round(Number(colony.upgradeLevel) || 0)),
    lastUpdate: colony.lastUpdate ? String(colony.lastUpdate) : null,
    products,
    extractedProducts,
    factories,
    extractors,
  };
}

function normalizeSlot(slot, fallbackSystem = null) {
  const system = normalizeSystem(slot?.system) ?? (slot?.planetId ? fallbackSystem : null);
  const planetId = intOrNull(slot?.planetId);
  const tier = PRODUCT_TIERS.includes(slot?.tier) ? slot.tier : 'pi1';
  return {
    system: planetId || normalizeSystem(slot?.system) ? system : null,
    planetId,
    tier,
    productId: planetId ? intOrNull(slot?.productId) : null,
    colony: normalizeColony(slot?.colony),
  };
}

const emptySlot = () => ({ system: null, planetId: null, tier: 'pi1', productId: null, colony: null });

const TIER_RANK = { pi4: 0, pi3: 1, pi2: 2, pi1: 3 };

/**
 * ESI 角色游戏内已安排的殖民地：星系 / 星球 / 产物都来自手动同步，
 * 规划里只能看，不能调整（要改就去游戏里改，再手动同步）。
 */
export function isInGameColonySlot(char, slot) {
  return !!char?.esiId && !!slot?.colony;
}

/** 殖民地里每种产物的工厂数量：有同步到的设施明细就用它；旧快照没有时按每种产物 1 座估（assumed）。 */
export function colonyFactories(colony) {
  const known = isList(colony?.factories)
    .filter((f) => intOrNull(f.id) && (Number(f.count) || 0) > 0)
    .map((f) => ({ id: Number(f.id), tier: PRODUCT_TIERS.includes(f.tier) ? f.tier : null, count: Number(f.count), assumed: false }));
  if (known.length) return known;
  return (colony?.products ?? [])
    .filter((p) => intOrNull(p.id))
    .map((p) => ({ id: Number(p.id), tier: p.tier, count: 1, assumed: true }));
}

/**
 * 游戏内殖民地实际在生产的产物里层级最高的那个（同级取编号小的）；游戏内没有生产设施时为 null。
 * 与服务端同步时的取法一致。只读显示用它而不是槽位上记的产物：后者可能留着加锁以前手动改过的值。
 */
export function colonyMainProduct(colony) {
  const products = (colony?.products ?? []).filter((p) => TIER_RANK[p?.tier] != null);
  return products.reduce((best, p) => (!best || TIER_RANK[p.tier] < TIER_RANK[best.tier] || (TIER_RANK[p.tier] === TIER_RANK[best.tier] && p.id < best.id) ? p : best), null);
}

/**
 * 用同步到的真实殖民地生成某个角色的槽位：前几个是殖民地（按同步顺序，只读），
 * 后面的位置依次放回这个角色原有的手动槽位（含空槽位），所以同步不会冲掉还没在游戏里安排的规划；
 * 手动安排的星球已经在游戏里建了殖民地时，那份手动安排被殖民地取代。
 * @param {Array} colonies ESI 快照里的殖民地列表
 * @param {Array} previous 这个角色现有的槽位
 */
export function slotsFromColonies(colonies, previous = []) {
  const colonyPlanets = new Set((colonies ?? []).map((colony) => colony?.planetId));
  // 原来的手动槽位按顺序接在殖民地后面；已经在游戏里建好殖民地的那颗星球不用再留一份手动安排
  const manual = (previous ?? []).filter((slot) => !slot?.colony && !colonyPlanets.has(slot?.planetId));
  return Array.from({ length: MAX_PLANET_SLOTS }, (_, i) => {
    const colony = colonies?.[i];
    if (!colony) return manual.shift() ?? emptySlot();
    return {
      system: colony.system,
      planetId: colony.planetId,
      tier: colony.selectedTier || 'pi1',
      productId: colony.selectedProductId || null,
      // 与保存时同一形状：产物、采集物、工厂数量、采集程序
      colony: normalizeColony(colony),
    };
  });
}

/** 规划数据的默认结构：按角色 id 存放，每个角色 6 个固定槽位，每个槽位自带星系。 */
export function emptyPlanetaryPlan() {
  return { characters: {}, selectedIds: null, collapsedIds: [] };
}

const idList = (value) => (Array.isArray(value) ? [...new Set(value.filter((id) => typeof id === 'string' && id))] : null);

/** 规范化从工作区或本地恢复的数据；兼容旧版“角色级星系”的记录。 */
export function normalizePlanetaryPlan(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyPlanetaryPlan();
  const source = raw.characters && typeof raw.characters === 'object' && !Array.isArray(raw.characters) ? raw.characters : {};
  const selectedIds = idList(raw.selectedIds);
  // 折叠起来的角色卡片：只影响显示，随规划一起保存
  const collapsedIds = idList(raw.collapsedIds) ?? [];
  const characters = {};
  for (const [charId, record] of Object.entries(source)) {
    if (!charId || !record || typeof record !== 'object') continue;
    const level = Math.max(0, Math.min(5, Math.round(Number(record.level) || 0)));
    const legacySystem = normalizeSystem(record.system);
    const slots = Array.from({ length: MAX_PLANET_SLOTS }, (_, i) => normalizeSlot(record.slots?.[i], legacySystem));
    characters[charId] = { level, slots, coloniesAt: record.coloniesAt ? String(record.coloniesAt) : null };
  }
  return { characters, selectedIds, collapsedIds };
}

/** 某个角色的卡片是不是折叠着（只影响显示）。 */
export function isCharacterCollapsed(plan, charId) {
  return !!plan?.collapsedIds?.includes(charId);
}

/** 折叠 / 展开某个角色的卡片，返回新的规划对象；状态没变时原样返回。 */
export function setCharacterCollapsed(plan, charId, collapsed) {
  const ids = Array.isArray(plan?.collapsedIds) ? plan.collapsedIds : [];
  if (ids.includes(charId) === !!collapsed) return plan;
  return { ...plan, collapsedIds: collapsed ? [...ids, charId] : ids.filter((id) => id !== charId) };
}

/** 某角色的规划记录（不修改传入对象）；还没有记录时给默认值。 */
export function planForCharacter(plan, charId) {
  const normalized = plan?.characters?.[charId];
  if (normalized) return normalized;
  return { level: 0, slots: Array.from({ length: MAX_PLANET_SLOTS }, emptySlot), coloniesAt: null };
}

/** 替换某角色的规划记录，返回新的规划对象。 */
export function setCharacterPlan(plan, charId, record) {
  const base = normalizePlanetaryPlan(plan);
  const slots = Array.from({ length: MAX_PLANET_SLOTS }, (_, i) => normalizeSlot(record.slots?.[i]));
  return {
    ...base,
    characters: {
      ...base.characters,
      [charId]: {
        level: Math.max(0, Math.min(5, Math.round(Number(record.level) || 0))),
        slots,
        coloniesAt: record.coloniesAt ? String(record.coloniesAt) : null,
      },
    },
  };
}

/** 该角色按等级显示的槽位数（等级 + 1）。 */
export function visibleSlotCount(record) {
  return planetarySlots(record?.level ?? 0);
}

/** 实际要显示的槽位数：至少显示已有殖民地的槽位，不把真实殖民地藏起来。 */
export function displaySlotCount(record) {
  const occupied = (record?.slots ?? []).filter((slot) => slot.planetId).length;
  return Math.min(MAX_PLANET_SLOTS, Math.max(visibleSlotCount(record), occupied));
}

/** 某种行星类型上升级到该产物层级时列出的产物（P1 按类型筛选；P2–P4 全部列出）。 */
export function productsForTier(catalog, tier, planetType) {
  const products = catalog?.products ?? [];
  return products.filter((p) => {
    if (p.tier !== tier) return false;
    if (tier === 'pi1') return !!planetType && (p.planetTypes ?? []).includes(planetType);
    return true;
  });
}

/** 该产物是否适合该行星类型：P1 必须类型匹配；P4 只给出建议提示，不阻止选择。 */
export function productAllowedOnType(product, planetType) {
  if (!product) return false;
  if (product.tier === 'pi1') return !!planetType && (product.planetTypes ?? []).includes(planetType);
  return true;
}

/** P4 产物在非贫瘠 / 温和行星上的提示文字；无需提示时返回 null。 */
export function productWarning(product, planetType) {
  if (!product) return null;
  if (product.tier === 'pi4' && planetType && !(product.recommendedPlanetTypes ?? []).includes(planetType)) {
    return `四级产物通常只能建在${(product.recommendedPlanetTypes ?? ['贫瘠行星', '温和行星']).join(' / ')}上，这颗是${planetType}。`;
  }
  return null;
}

/** 行星列表中某个 id 对应的行星。 */
export function planetById(planets, planetId) {
  if (!planetId) return null;
  return (planets ?? []).find((p) => p.id === planetId) ?? null;
}

/**
 * 用已取到的各星系行星列表和产物目录校正槽位：
 * 星球不在对应星系时清掉星球和产物；产物不存在、或 P1 与当前行星类型不符时清掉产物。
 * 某个星系的行星列表还没取到时先不判断该槽位的星球。
 * ESI 同步的游戏内殖民地槽位不校正，始终保留同步结果。
 */
export function reconcileCharacter(record, { planetsBySystem = null, catalog = null } = {}) {
  const products = new Map((catalog?.products ?? []).map((p) => [p.id, p]));
  const slots = record.slots.map((slot) => {
    // 游戏内已安排的殖民地以同步结果为准，不用行星列表和产物目录校正
    if (slot.colony) return slot;
    if (!slot.system) {
      return slot.planetId || slot.productId ? { ...slot, planetId: null, productId: null, colony: null } : slot;
    }
    if (planetsBySystem == null) return slot;
    const planets = planetsBySystem.get(slot.system.id);
    if (!planets) return slot;
    if (!slot.planetId) return { ...slot, productId: null };
    const planet = planetById(planets, slot.planetId);
    if (!planet) return { ...slot, planetId: null, productId: null, colony: null };
    if (!slot.productId) return slot;
    if (!catalog) return slot;
    const product = products.get(slot.productId);
    if (!product || !productAllowedOnType(product, planet.typeName)) return { ...slot, productId: null };
    return slot;
  });
  return { ...record, slots };
}
