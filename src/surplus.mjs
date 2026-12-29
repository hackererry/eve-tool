/**
 * 余料消化推荐：找出可以直接用盈余产物作为原料制造的成品，估算增量利润。
 *
 * 口径：
 *  - 只使用选中的盈余产物作为直接配方原料（其余原料按当前设置从市场购买）；
 *  - 盈余产物按买一价（扣除交易税、考虑挂单深度）作为机会成本，相当于“不卖掉余料而拿去加工”；
 *  - 其余成本与售价按当前设置计算（设施、改装件、技能、税率、发明摊销、星系成本指数等），复用前端引擎；
 *  - 只返回单次运行增量利润为正的方案，按消耗全部可用余料时的总增量利润排序。
 */
import { calculate } from '../web/engine.js';
import { brokerFeeRate, defaultSettings, estimateFill, mergeSettings, robustPrice, salesTaxRate } from '../web/rules.js';

const isPositiveNumber = (v) => Number.isFinite(v) && v > 0;

function materialNode(sde, id) {
  const t = sde.type(id);
  return {
    id,
    en: t?.[0] ?? `#${id}`,
    zh: t?.[1] ?? '',
    cls: t?.[9] ?? 'other',
    tradable: true,
    vol: t?.[5] ?? 0,
    tech: t?.[7] ?? 0,
    recipes: [],
  };
}

/**
 * 找到所有直接配方会消耗给定盈余产物的成品（去重到 成品+蓝图 级别）。
 * @param {import('./sde.mjs').Sde} sde
 * @param {Set<number>} surplusIds
 */
function findCandidateRecipes(sde, surplusIds) {
  const candidates = [];
  const seen = new Set();
  for (const [productId, recipes] of sde.recipesByProduct) {
    if (!sde.tradable(productId)) continue;
    for (const recipe of recipes) {
      if (recipe.k !== 'manufacture' && recipe.k !== 'reaction') continue;
      if (!recipe.mats?.some(([matId]) => surplusIds.has(matId))) continue;
      const key = `${productId}:${recipe.bp}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({ productId, recipe });
    }
  }
  return candidates;
}

/**
 * @param {object} args
 * @param {import('./sde.mjs').Sde} args.sde
 * @param {object} args.market MarketDataService
 * @param {object} args.hub 贸易枢纽（需含 stationId 等 MarketDataService 使用的字段）
 * @param {object} [args.settings] 当前用户设置
 * @param {{id:number, qty:number}[]} args.surplus 盈余产物及数量
 * @param {number} [args.limit] 返回条数上限
 */
export async function recommendSurplus({ sde, market, hub, settings = {}, surplus = [], limit = null }) {
  const surplusMap = new Map();
  for (const item of surplus) {
    const id = Number(item?.id);
    const qty = Number(item?.qty);
    if (!Number.isInteger(id) || id <= 0 || !isPositiveNumber(qty)) continue;
    surplusMap.set(id, (surplusMap.get(id) ?? 0) + qty);
  }
  if (!surplusMap.size) return { generatedAt: new Date().toISOString(), scanned: 0, skipped: 0, total: 0, items: [] };

  const candidates = findCandidateRecipes(sde, new Set(surplusMap.keys()));
  if (!candidates.length) return { generatedAt: new Date().toISOString(), scanned: 0, skipped: 0, total: 0, items: [] };

  const S = mergeSettings(defaultSettings(), settings ?? {});

  // 收集需要行情的物品：成品、直接原料、发明数据核心、解码器
  const priceIds = new Set();
  for (const { productId, recipe } of candidates) {
    priceIds.add(productId);
    for (const [matId] of recipe.mats ?? []) priceIds.add(matId);
    for (const [matId] of recipe.inv?.m ?? []) priceIds.add(matId);
    for (const [matId] of recipe.inv?.t1?.m ?? []) priceIds.add(matId);
  }
  if (S.decryptor != null) priceIds.add(Number(S.decryptor));
  for (const id of surplusMap.keys()) priceIds.add(id);

  const [priceResult, adjustedResult] = await Promise.all([
    market.prices(hub, [...priceIds], { refresh: false }),
    market.adjustedPrices({ refresh: false }),
  ]);
  const prices = priceResult?.prices ?? {};
  const adjusted = adjustedResult?.data ?? {};
  const salesTax = salesTaxRate(S.skills);
  const purchaseBroker = S.buySide === 'buy' ? brokerFeeRate(S.skills) : 0;

  // 盈余产物按买一价（扣交易税）作为机会成本：改写它们的价格条目，使引擎的采购价正好等于机会成本
  const entries = { ...prices };
  const opportunityUnit = new Map();
  for (const [id, qty] of surplusMap) {
    const entry = prices[id];
    if (!entry) continue;
    const filled = estimateFill(entry, 'buy', qty);
    const robust = robustPrice(entry, 'buy');
    const base = filled == null || filled <= 0 ? null : robust != null && robust > 0 ? Math.min(filled, robust) : filled;
    if (base == null || !(base > 0)) continue;
    const unit = base * (1 - salesTax);
    opportunityUnit.set(id, unit);
    if (S.buySide === 'buy') {
      const raw = unit / (1 + purchaseBroker);
      entries[id] = { ...entry, buy: raw, buyWavg: raw, buyP95: raw, buyVol: Math.max(entry.buyVol ?? 0, 1e15) };
    } else {
      entries[id] = { ...entry, sell: unit, sellWavg: unit, sellP5: unit, sellVol: Math.max(entry.sellVol ?? 0, 1e15) };
    }
  }

  const priceOf = (id, side) => entries[id]?.[side] ?? null;
  const fillPriceOf = (id, side, qty) => estimateFill(entries[id], side, qty);
  const robustPriceOf = (id, side) => robustPrice(entries[id], side);
  const volumeOf = (id, side) => entries[id]?.[side === 'sell' ? 'sellVol' : 'buyVol'] ?? null;
  const adjustedOf = (id) => adjusted[id] ?? null;

  const items = [];
  let skipped = 0;
  for (const { productId, recipe } of candidates) {
    const productNode = sde.node(productId);
    if (!productNode) {
      skipped++;
      continue;
    }
    const nodes = { [productId]: { ...productNode, recipes: [recipe] } };
    for (const [matId] of recipe.mats ?? []) if (!nodes[matId]) nodes[matId] = materialNode(sde, matId);
    let result;
    try {
      result = calculate({
        products: [{ id: productId, qty: recipe.out }],
        nodes,
        reprocess: { sources: {}, entries: {} },
        structures: sde.industry.structures,
        rigs: sde.industry.rigs,
        filters: sde.industry.filters,
        decryptors: sde.industry.decryptors,
        priceOf,
        fillPriceOf,
        robustPriceOf,
        volumeOf,
        adjustedOf,
        settings: S,
        decisions: {},
      });
    } catch {
      skipped++;
      continue;
    }
    if (result.missing?.length || !Number.isFinite(result.summary.profit) || !(result.summary.profit > 1e-6)) {
      skipped++;
      continue;
    }
    const consumed = new Map();
    let consumedValue = 0;
    for (const child of result.root?.children ?? []) {
      if (!surplusMap.has(child.id)) continue;
      const qty = Number(child.qty);
      if (!isPositiveNumber(qty)) continue;
      consumed.set(child.id, (consumed.get(child.id) ?? 0) + qty);
      consumedValue += qty * (opportunityUnit.get(child.id) ?? 0);
    }
    if (!consumed.size) {
      skipped++;
      continue;
    }
    let maxRuns = Infinity;
    for (const [id, qty] of consumed) maxRuns = Math.min(maxRuns, Math.floor(surplusMap.get(id) / qty + 1e-9));
    if (!Number.isFinite(maxRuns) || maxRuns <= 0) {
      skipped++;
      continue;
    }
    const profitPerRun = result.summary.profit;
    const categoryId = sde.categoryId(productId);
    const categoryRow = categoryId != null ? sde.categories?.[categoryId] : null;
    items.push({
      productId,
      zh: productNode.zh,
      en: productNode.en,
      category: categoryId != null ? { id: categoryId, en: categoryRow?.[0] ?? '', zh: categoryRow?.[1] ?? '' } : null,
      recipeBp: recipe.bp,
      k: recipe.k,
      tech: recipe.tech ?? 0,
      outPerRun: recipe.out,
      runs: maxRuns,
      profitPerRun,
      totalProfit: profitPerRun * maxRuns,
      consumed: [...consumed].map(([id, qty]) => ({
        id,
        zh: sde.type(id)?.[1] ?? '',
        en: sde.type(id)?.[0] ?? `#${id}`,
        qty,
        opportunityUnit: opportunityUnit.get(id) ?? null,
        opportunityCost: qty * (opportunityUnit.get(id) ?? 0),
      })),
      consumedValue,
    });
  }

  items.sort((a, b) => b.totalProfit - a.totalProfit || b.profitPerRun - a.profitPerRun || a.productId - b.productId);
  const returned = limit == null ? items : items.slice(0, Math.min(1000, Math.max(1, Number(limit) || 20)));
  return {
    generatedAt: new Date().toISOString(),
    scanned: candidates.length,
    skipped,
    total: items.length,
    items: returned,
  };
}
