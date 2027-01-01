/**
 * 提炼规划：为一组矿物 / 冰矿产物 / 卫星原材料，决定各用哪种原料（矿石）提炼、各需多少批。
 *
 * 自动方案：全局最优（线性规划）
 *   设每种可购买矿石的批数为 x_o >= 0，在满足全部提炼产物需求的约束下，
 *   最小化矿石采购成本 Σ batchCost_o × x_o。一次求解就同时决定用哪些矿石、各用多少批，
 *   避免逐产物贪心时的重复计算和次优组合。按整批计算时在线性规划最优解上向上取整并逐批精简；
 *   多出来的副产品（余料）不计入选矿目标，只在结果里如实统计，因此不会为了卖余料而故意多买矿石。
 *
 * 手动指定（pinned）某种产物的原料时，强制该矿石提炼出足够覆盖该产物需求的批数。
 * 线性规划求解失败时才退回到旧的“边际成本 + 副产品扣减迭代”启发式方案。
 */
import { clamp, volumeLimits } from './rules.js';
import { solveLP } from './lp.js';

const eps = 1e-9;

/** 提炼只选用高密度矿（英文名以 Compressed 开头，中文名一般以「高密度」或「压缩」开头）。 */
export function isHighDensityOre(entry) {
  if (!entry) return false;
  return /^Compressed\b/i.test(entry.n ?? '') || /^(高密度|压缩)/.test(entry.z ?? '');
}

/** 某种原料一批能提炼出的目标产物数量（向下取整，与游戏一致）。 */
export function yieldPerBatch(entry, materialId, yieldFraction) {
  for (const [id, qty] of entry.m) {
    if (id === materialId) return Math.floor(qty * yieldFraction + eps);
  }
  return 0;
}

/**
 * 某种产物可以用来提炼它的全部原料（矿石），按边际成本从低到高排序。
 * 没有市价的原料不在结果中。
 * @returns {{srcId:number, per:number, cost:number, marginal:number}[]}
 */
export function sourceCandidates({ family, materialId, demand, sourcesOf, entries, yieldFraction, batchCost, sellValue }) {
  const candidates = [];
  for (const srcId of sourcesOf[materialId] ?? []) {
    const entry = entries[srcId];
    if (!entry || entry.k !== family) continue;
    if (!isHighDensityOre(entry)) continue;
    const per = yieldPerBatch(entry, materialId, yieldFraction);
    if (per <= 0) continue;
    const cost = batchCost(srcId);
    if (cost == null) continue;
    let credit = 0;
    for (const [otherId, qty] of entry.m) {
      if (otherId === materialId) continue;
      credit += Math.floor(qty * yieldFraction + eps) * (sellValue(otherId) ?? 0);
    }
    candidates.push({ srcId, per, cost, marginal: (cost - credit) / per });
  }
  return candidates.sort((a, b) => a.marginal - b.marginal || a.cost - b.cost || a.srcId - b.srcId);
}

/**
 * 为一组需求选出每种产物的候选原料。
 * @returns {Map<number, {srcId:number, per:number, cost:number, marginal:number}>} 没有可用原料的产物不在结果中
 */
export function chooseSources({ family, demands, sourcesOf, entries, yieldFraction, batchCost, sellValue, pinned = {} }) {
  const choice = new Map();
  for (const [materialId, demand] of demands) {
    const candidates = sourceCandidates({ family, materialId, demand, sourcesOf, entries, yieldFraction, batchCost, sellValue });
    if (!candidates.length) continue;
    const pinnedPick = candidates.find((c) => c.srcId === pinned[materialId]);
    choice.set(materialId, pinnedPick ?? candidates[0]);
  }
  return choice;
}

/** 边际单位成本（用于规划前的成本预估），没有可用原料时返回 null。 */
export function marginalUnitCost(args) {
  const choice = chooseSources(args);
  const first = choice.values().next();
  return first.done ? null : clamp(first.value.marginal, 0, Number.MAX_SAFE_INTEGER);
}

/**
 * 规划一个提炼家族的用量。
 * @param {object} args
 * @param {'ore'|'ice'|'moon'} args.family
 * @param {Map<number, number>} args.demands 产物 id -> 需求量
 * @param {Record<number, number[]>} args.sourcesOf 产物 id -> 可提炼出它的原料 id 列表
 * @param {Record<number, object>} args.entries 原料 id -> { b: 每批单位数, k: 家族, m: [[产物 id, 每批产量]] }
 * @param {number} args.yieldFraction 提炼产出比例
 * @param {(srcId:number)=>number|null} args.batchCost 一批原料的成本
 * @param {(materialId:number)=>number|null} args.sellValue 产物的立即出售净价
 * @param {Record<number, number>} [args.pinned] 用户指定的“产物 -> 原料”
 * @param {boolean} [args.scaled] 为 true 时按比例折算：批数可以是小数，不产生盈余
 * @returns {{family:string, materials:Array, ores:Array, unrefinable:number[], oreCost:number, converged:boolean, scaled:boolean}}
 */
function planRefiningGreedy({ family, demands, sourcesOf, entries, yieldFraction, batchCost, sellValue, pinned = {}, scaled = false }) {
  const choice = chooseSources({ family, demands, sourcesOf, entries, yieldFraction, batchCost, sellValue, pinned });
  const covered = [...choice.keys()];
  const unrefinable = [...demands.keys()].filter((id) => !choice.has(id));

  const batchYields = new Map(); // materialId -> [[产物 id, 每批产量]]
  for (const materialId of covered) {
    const entry = entries[choice.get(materialId).srcId];
    batchYields.set(materialId, entry.m.map(([id, qty]) => [id, Math.floor(qty * yieldFraction + eps)]));
  }
  const costOf = (batches) => covered.reduce((sum, id) => sum + batches.get(id) * choice.get(id).cost, 0);
  // 按整批计算时批数向上取整；按比例折算时批数就是精确的商
  const round = scaled ? (x) => Math.max(0, x) : (x) => Math.ceil(x - eps);
  const satisfied = (produced, demand) => produced >= demand - eps;

  // 初始方案：各自独立提炼，一定能满足需求
  let batches = new Map(covered.map((id) => [id, round(demands.get(id) / choice.get(id).per)]));
  let best = { batches: new Map(batches), cost: costOf(batches) };
  const seen = new Set();
  let converged = false;

  for (let iter = 0; iter < 200; iter++) {
    const produced = new Map();
    for (const [id, n] of batches) {
      for (const [matId, qty] of batchYields.get(id)) produced.set(matId, (produced.get(matId) ?? 0) + n * qty);
    }
    let changed = false;
    for (const id of covered) {
      const per = choice.get(id).per;
      const fromOthers = (produced.get(id) ?? 0) - batches.get(id) * per;
      const need = Math.max(0, demands.get(id) - fromOthers);
      const next = round(need / per);
      if (Math.abs(next - batches.get(id)) <= eps) continue;
      const delta = next - batches.get(id);
      for (const [matId, qty] of batchYields.get(id)) produced.set(matId, (produced.get(matId) ?? 0) + delta * qty);
      batches.set(id, next);
      changed = true;
    }
    const feasible = covered.every((id) => satisfied(produced.get(id) ?? 0, demands.get(id)));
    if (feasible) {
      const cost = costOf(batches);
      if (cost < best.cost - eps) best = { batches: new Map(batches), cost };
    }
    if (!changed) {
      converged = true;
      break;
    }
    const key = covered.map((id) => batches.get(id)).join(',');
    if (seen.has(key)) break; // 进入循环：停止迭代，沿用已找到的最佳可行方案
    seen.add(key);
  }

  batches = best.batches;
  const totals = new Map(); // materialId -> 产量
  const oreTotals = new Map(); // srcId -> 批数
  for (const [id, n] of batches) {
    if (!n) continue;
    const { srcId } = choice.get(id);
    oreTotals.set(srcId, (oreTotals.get(srcId) ?? 0) + n);
    for (const [matId, qty] of batchYields.get(id)) totals.set(matId, (totals.get(matId) ?? 0) + n * qty);
  }
  // 按比例折算时批数是小数，产量里会带上浮点噪声，这里统一清理
  const clean = scaled ? (x) => Math.round(x * 1e6) / 1e6 + 0 : (x) => x;

  return {
    family,
    converged,
    scaled,
    oreCost: best.cost,
    materials: covered.map((id) => {
      const { srcId, per } = choice.get(id);
      const produced = clean(totals.get(id) ?? 0);
      const demand = demands.get(id);
      return { id, demand, produced, surplus: Math.max(0, clean(produced - demand)), srcId, per, batches: clean(batches.get(id)) };
    }),
    unrefinable,
    ores: [...oreTotals].map(([srcId, n]) => ({ srcId, batches: n, units: n * entries[srcId].b })),
  };
}

/**
 * 全局最优提炼方案：先尝试用线性规划求最低矿石采购成本，失败时退回启发式。
 * 返回值字段与旧实现一致，另加 solver: 'global' | 'greedy'。
 *
 * 传入 volumeOf（矿石的 7/30 日日均成交量与最近 30 天的每日成交量）时，每种矿石的用量受成交量约束（volumeConstraint，见 rules.js 的 volumeLimits）：
 *   - 无成交、按 maxDays（默认 14 天）也买不到一批、近 30 天里低成交天数太多的矿石不参与；
 *   - 其余矿石先按 strictDays（默认 7 天）求解，不行再放宽到 maxDays；maxDays 内买不够矿石的产物，缺口按 purchaseCost 给的单价直接购买。
 * 无论哪一步，方案里都不会出现采购天数超过 maxDays 的矿石（求解顺序见 planRefiningGlobal 末尾）。
 *
 * @param {(materialId:number)=>number|null} [args.purchaseCost] 产物直接购买的单价；null、0 或缺失表示买不到
 * @param {object} [args.volumeConstraint] 成交量约束的四个阈值（settings.volumeConstraint）；不传用默认值
 */
export function planRefining(args) {
  const plan = planRefiningGlobal(args);
  if (plan) return plan;
  return { ...planRefiningGreedy(args), solver: 'greedy' };
}

function planRefiningGlobal(args) {
  const { family, demands, sourcesOf = {}, entries = {}, yieldFraction, batchCost, pinned = {}, scaled = false, volumeOf = null, purchaseCost = null, volumeConstraint = null } = args;
  const eps = 1e-9;
  const limits = volumeLimits({ volumeConstraint });
  const demandList = [...demands.entries()].filter(([, qty]) => Number.isFinite(qty) && qty > 0);
  const emptyResult = (extra = {}) => ({
    family,
    converged: true,
    scaled,
    oreCost: 0,
    materials: [],
    unrefinable: [],
    ores: [],
    solver: 'global',
    // 没有缺口：直接购买金额、无法获得的缺口、受成交量限制的手动指定都为空
    purchaseCost: 0,
    unmet: [],
    pinLimited: [],
    ...(volumeOf ? { volumeConstrained: true, volumeStatus: 'strict', excludedOres: [], ...extra } : {}),
  });
  if (!demandList.length) return emptyResult();

  // ---- 每种需求产物的候选矿石（同家族、高密度、有市价、每批至少产出 1 个） -------------------
  const candidatesByMaterial = new Map();
  const allOreIds = new Set();
  for (const [materialId] of demandList) {
    const list = [];
    for (const srcId of sourcesOf[materialId] ?? []) {
      const entry = entries[srcId];
      if (!entry || entry.k !== family) continue;
      if (!isHighDensityOre(entry)) continue;
      const per = yieldPerBatch(entry, materialId, yieldFraction);
      if (per <= 0) continue;
      if (batchCost(srcId) == null) continue;
      list.push({ srcId, per });
      allOreIds.add(srcId);
    }
    if (list.length) candidatesByMaterial.set(materialId, list);
  }
  const unrefinable = demandList.filter(([id]) => !candidatesByMaterial.has(id)).map(([id]) => id);
  const covered = demandList.filter(([id]) => candidatesByMaterial.has(id));
  if (!covered.length) return emptyResult({ unrefinable });

  // ---- 成交量数据：dailyVolume = min(7日均, 30日均) --------------------------------------
  const volumeStats = new Map(); // srcId -> { avg7, avg30, dailyVolume, lowDays, zh, en }
  const pinnedOres = new Set(Object.values(pinned ?? {}).map(Number));
  const preExcluded = [];
  if (volumeOf) {
    for (const srcId of allOreIds) {
      const entry = entries[srcId];
      const info = volumeOf(srcId);
      const avg7 = Number(info?.avg7);
      const avg30 = Number(info?.avg30);
      const dailyVolume = Number.isFinite(avg7) && Number.isFinite(avg30) ? Math.max(0, Math.min(avg7, avg30)) : 0;
      // 近 30 天里日成交量低于 30 日均值一定比例的天数；没有每日明细时为 null（不做这项过滤）
      const series = Array.isArray(info?.days) ? info.days.slice(-30) : null;
      const lowDays = series && Number.isFinite(avg30) && avg30 > 0 ? series.reduce((count, value) => count + (Number(value) < (limits.lowPercent / 100) * avg30 ? 1 : 0), 0) : null;
      const names = { srcId, zh: entry?.z ?? '', en: entry?.n ?? `#${srcId}` };
      const stats = { avg7: Number.isFinite(avg7) ? avg7 : null, avg30: Number.isFinite(avg30) ? avg30 : null, dailyVolume, lowDays };
      volumeStats.set(srcId, { ...stats, zh: entry?.z ?? '', en: entry?.n ?? `#${srcId}` });
      // pinned：这种矿石是用户手动指定的原料，剔除后不再使用，界面要单独说明
      if (dailyVolume <= 0) {
        preExcluded.push({ ...names, ...stats, reason: 'noVolume', days: null, pinned: pinnedOres.has(srcId) });
      } else if (dailyVolume * limits.maxDays < (entry?.b ?? 1)) {
        // 连一批都要买超过 maxDays
        preExcluded.push({ ...names, ...stats, reason: 'overMax', days: (entry?.b ?? 1) / dailyVolume, pinned: pinnedOres.has(srcId) });
      } else if (lowDays != null && lowDays >= limits.lowDays) {
        // 成交断断续续：均值被个别几天拉高，日均可采购量看着够，实际买不到
        preExcluded.push({ ...names, ...stats, reason: 'unstable', days: null, pinned: pinnedOres.has(srcId) });
      }
    }
  }
  const preExcludedIds = new Set(preExcluded.map((x) => x.srcId));
  const baseActive = new Set([...allOreIds].sort((a, b) => a - b).filter((id) => !preExcludedIds.has(id)));

  /**
   * 在给定可用矿石集合下求解 LP 并得到整数/分数批数。
   * @param {Set<number>} activeIds
   * @param {{capDays?:number|null, buyShortfall?:boolean}} options
   *   capDays：每种矿石的用量不超过“日均可采购量 × capDays”；
   *   buyShortfall：maxDays 内买不够矿石的产物，缺口按直接购买的单价参与求解
   * @returns {{oreList:Array, oreIndex:Map, batches:number[], pinnedValid:Map, pinLimited:Array}|null}
   */
  function solveWithActive(activeIds, { capDays = null, buyShortfall = false } = {}) {
    const oreList = [...activeIds].sort((a, b) => a - b).map((srcId) => ({ srcId, cost: batchCost(srcId), entry: entries[srcId] }));
    const n = oreList.length;
    const oreIndex = new Map(oreList.map((ore, i) => [ore.srcId, i]));
    const yieldsByMaterial = new Map();
    for (const [materialId] of covered) {
      const row = [];
      for (let j = 0; j < n; j++) row.push(yieldPerBatch(oreList[j].entry, materialId, yieldFraction));
      yieldsByMaterial.set(materialId, row);
    }

    // 成交量上限（批）。整批模式取整数批，向上取整后仍不会超过上限；按比例折算用精确值
    const capBatchesByOre = new Array(n).fill(Infinity);
    if (capDays != null && volumeOf) {
      for (let j = 0; j < n; j++) {
        const stats = volumeStats.get(oreList[j].srcId);
        if (!stats || !(stats.dailyVolume > 0)) return null; // 不会发生：无成交的矿石已在预剔除里
        // 采购天数严格小于 capDays
        let cap = ((stats.dailyVolume * capDays) / oreList[j].entry.b) * (1 - 1e-9);
        if (!scaled) cap = Math.floor(cap + 1e-9);
        capBatchesByOre[j] = cap;
      }
    }

    // 每种产物必须由提炼满足的数量。启用 buyShortfall 时，把所有候选矿石都买到上限也提炼不够的产物，
    // 缺口按直接购买的单价参与求解；买不到的产物只能提炼，按上限尽力提炼，剩下的缺口由调用方提示
    const buyable = new Map(); // materialId -> { col, price }
    const targetOf = new Map(); // materialId -> 必须提炼出的数量
    for (const [materialId, demand] of covered) {
      let target = demand;
      if (buyShortfall) {
        const row = yieldsByMaterial.get(materialId);
        let capacity = 0;
        for (let j = 0; j < n; j++) {
          if (row[j] > 0 && Number.isFinite(capBatchesByOre[j])) capacity += row[j] * capBatchesByOre[j];
        }
        if (capacity < demand * (1 - 1e-9)) {
          const price = Number(purchaseCost?.(materialId));
          if (price > 0 && Number.isFinite(price)) buyable.set(materialId, { col: n + buyable.size, price });
          else target = capacity * (1 - 1e-9);
        }
      }
      targetOf.set(materialId, target);
    }
    if (!n && !buyable.size) return null;

    // 变量：前 n 个是各矿石的批数，其后每个可直接购买的缺口一个购买量
    const total = n + buyable.size;
    const constraints = [];
    for (const [materialId] of covered) {
      const coefs = [...yieldsByMaterial.get(materialId), ...new Array(buyable.size).fill(0)];
      const buy = buyable.get(materialId);
      if (buy) coefs[buy.col] = 1;
      constraints.push({ coefs, sense: '>=', rhs: targetOf.get(materialId) });
    }
    for (let j = 0; j < n; j++) {
      if (!Number.isFinite(capBatchesByOre[j])) continue;
      const coefs = new Array(total).fill(0);
      coefs[j] = 1;
      constraints.push({ coefs, sense: '<=', rhs: capBatchesByOre[j] });
    }

    // 手动固定：该矿石至少用到“足够覆盖需求”与“成交量上限”中较小的批数。
    // 被成交量规则剔除的指定矿石不使用（已在 excludedOres 里标注），不再让整步求解失败
    const pinnedValid = new Map();
    const pinLimited = [];
    for (const [key, value] of Object.entries(pinned ?? {})) {
      const materialId = Number(key);
      const srcId = Number(value);
      const candidates = candidatesByMaterial.get(materialId);
      if (!candidates || !candidates.some((c) => c.srcId === srcId)) continue;
      const demand = demands.get(materialId);
      if (!(demand > 0)) continue;
      const per = yieldPerBatch(entries[srcId], materialId, yieldFraction);
      if (per <= 0) continue;
      const j = oreIndex.get(srcId);
      const needed = demand / per;
      if (j == null) {
        pinLimited.push({ materialId, srcId, batches: 0, neededBatches: needed, capDays, excluded: true });
        continue;
      }
      const lower = Math.min(needed, capBatchesByOre[j]);
      if (lower < needed * (1 - 1e-9)) pinLimited.push({ materialId, srcId, batches: lower, neededBatches: needed, capDays, excluded: false });
      if (!(lower > 0)) continue; // 成交量上限不到一批，这种矿石用不了
      pinnedValid.set(materialId, srcId);
      const coefs = new Array(total).fill(0);
      coefs[j] = 1;
      constraints.push({ coefs, sense: '>=', rhs: lower });
    }

    // 目标：矿石成本 + 缺口直接购买金额（没有缺口变量时就是原来的最低矿石采购成本）
    const c = new Array(total).fill(0);
    for (let j = 0; j < n; j++) c[j] = oreList[j].cost;
    for (const { col, price } of buyable.values()) c[col] = price;
    const sol = solveLP({ n: total, c, constraints });
    if (sol.status !== 'optimal') return null;

    let batches = sol.x.slice(0, n).map((value) => (value > 1e-7 ? value : 0));
    const producedOf = (x, materialId) => {
      const row = yieldsByMaterial.get(materialId);
      let produced = 0;
      for (let j = 0; j < n; j++) if (x[j]) produced += x[j] * row[j];
      return produced;
    };
    /** 需要直接购买的金额。必须提炼够的产物（买不到，或本步不允许购买）不够时为 Infinity，即不可行。 */
    const purchaseOf = (x) => {
      let cost = 0;
      for (const [materialId] of covered) {
        const gap = targetOf.get(materialId) - producedOf(x, materialId);
        if (gap <= 1e-7) continue;
        const buy = buyable.get(materialId);
        if (!buy) return Infinity;
        cost += gap * buy.price;
      }
      return cost;
    };
    const withinLimits = (x) => {
      for (const [materialId, srcId] of pinnedValid) {
        const j = oreIndex.get(srcId);
        const per = yieldPerBatch(entries[srcId], materialId, yieldFraction);
        if (x[j] * per < Math.min(demands.get(materialId), capBatchesByOre[j] * per) - 1e-7) return false;
      }
      for (let j = 0; j < n; j++) {
        const cap = capBatchesByOre[j];
        if (x[j] > cap * (1 + 1e-9) + 1e-9) return false;
      }
      return true;
    };

    if (scaled) {
      return withinLimits(batches) && Number.isFinite(purchaseOf(batches)) ? { oreList, oreIndex, batches, pinnedValid, pinLimited } : null;
    }
    // 整批：向上取整（上限已是整数批，不会超过），再从最贵的矿石开始逐批去掉多余的批次。
    // 缺口可以购买时，去掉一批若增加的购买金额不超过这批矿石的成本，同样划算
    batches = batches.map((value) => (value > 1e-7 ? Math.ceil(value - 1e-7) : 0));
    let purchase = purchaseOf(batches);
    const order = [...oreList.keys()].sort((a, b) => oreList[b].cost - oreList[a].cost || a - b);
    let changed = true;
    let guard = 0;
    while (Number.isFinite(purchase) && changed && guard++ < 10000) {
      changed = false;
      for (const j of order) {
        if (!(batches[j] > 0)) continue;
        batches[j] -= 1;
        const next = purchaseOf(batches);
        if (next <= purchase + oreList[j].cost * (1 - 1e-9) + 1e-6 && withinLimits(batches)) {
          changed = true;
          purchase = next;
        } else {
          batches[j] += 1;
        }
      }
    }
    if (!Number.isFinite(purchase) || !withinLimits(batches)) return null;
    return { oreList, oreIndex, batches, pinnedValid, pinLimited };
  }

  function buildResult(solution, volumeStatus, excludedOres) {
    const clean = scaled ? (value) => Math.round(value * 1e6) / 1e6 + 0 : (value) => value;
    const { oreList, batches, pinnedValid, pinLimited = [] } = solution;
    const n = oreList.length;
    const produced = new Map();
    const ores = [];
    let oreCost = 0;
    for (let j = 0; j < n; j++) {
      const count = batches[j];
      if (!(count > 0)) continue;
      const ore = oreList[j];
      const units = clean(count * ore.entry.b);
      const stats = volumeStats.get(ore.srcId);
      const volumeFields = volumeOf
        ? (() => {
            const dailyVolume = stats?.dailyVolume ?? 0;
            const days = dailyVolume > 0 ? units / dailyVolume : Infinity;
            return { avg7: stats?.avg7 ?? null, avg30: stats?.avg30 ?? null, dailyVolume, days, lowDays: stats?.lowDays ?? null };
          })()
        : {};
      ores.push({ srcId: ore.srcId, batches: clean(count), units, ...volumeFields });
      oreCost += count * ore.cost;
      for (const [materialId, qty] of ore.entry.m) {
        const per = Math.floor(qty * yieldFraction + eps);
        if (per > 0) produced.set(materialId, (produced.get(materialId) ?? 0) + count * per);
      }
    }

    const materials = covered.map(([materialId, demand]) => {
      const producedQty = clean(produced.get(materialId) ?? 0);
      const surplus = Math.max(0, clean(producedQty - demand));
      // 缺口：成交量上限内买不够矿石、改为直接购买的部分（忽略浮点误差）
      const gap = clean(Math.max(0, demand - producedQty));
      const shortfall = gap > 1e-6 ? gap : 0;
      let srcId = pinnedValid.get(materialId);
      if (srcId == null) {
        // 展示用的主要来源：对该产物贡献最大的矿石（并列时取更便宜的）
        let best = null;
        for (let j = 0; j < n; j++) {
          if (!(batches[j] > 0)) continue;
          const contribution = batches[j] * yieldPerBatch(oreList[j].entry, materialId, yieldFraction);
          if (!(contribution > 1e-9)) continue;
          if (!best || contribution > best.contribution + 1e-9 || (Math.abs(contribution - best.contribution) <= 1e-9 && oreList[j].cost < best.cost)) {
            best = { srcId: oreList[j].srcId, contribution, cost: oreList[j].cost };
          }
        }
        srcId = best ? best.srcId : candidatesByMaterial.get(materialId)[0].srcId;
      }
      const j = solution.oreIndex.get(srcId);
      const per = yieldPerBatch(entries[srcId], materialId, yieldFraction);
      return { id: materialId, demand, produced: producedQty, refined: demand - shortfall, shortfall, surplus, srcId, per, batches: clean(batches[j] ?? 0) };
    });

    /** 产物直接购买的单价；买不到（没有挂单、单价为 0 或缺失）时为 null。 */
    const buyPriceOf = (materialId) => {
      const price = Number(purchaseCost?.(materialId));
      return price > 0 && Number.isFinite(price) ? price : null;
    };

    return {
      family,
      converged: true,
      scaled,
      oreCost,
      materials,
      unrefinable,
      ores,
      solver: 'global',
      // 缺口直接购买的金额；买不到的缺口（unmet）没有成本可计，由界面提示
      purchaseCost: materials.reduce((sum, m) => sum + m.shortfall * (buyPriceOf(m.id) ?? 0), 0),
      unmet: materials.filter((m) => m.shortfall > 0 && buyPriceOf(m.id) == null).map((m) => ({ id: m.id, qty: m.shortfall })),
      // 受成交量上限限制、没能用到“覆盖需求”批数的手动指定矿石
      pinLimited,
      ...(volumeOf ? { volumeConstrained: true, volumeStatus, excludedOres } : {}),
    };
  }

  if (!volumeOf) {
    const sol = solveWithActive(baseActive, { capDays: null });
    if (!sol) return null;
    return buildResult(sol, undefined, []);
  }

  // ---- 第 1 步：采购天数小于 strictDays（默认 7 天） --------------------------------------
  const strictSol = solveWithActive(baseActive, { capDays: limits.strictDays });
  if (strictSol) return buildResult(strictSol, 'strict', preExcluded);

  // ---- 第 2 步：放宽到 maxDays（默认 14 天），仍然全部提炼 ---------------------------------
  const relaxedSol = solveWithActive(baseActive, { capDays: limits.maxDays });
  if (relaxedSol) return buildResult(relaxedSol, 'relaxed', preExcluded);

  // ---- 第 3 步：maxDays 内买不够矿石的产物，缺口直接购买（不回退到不看成交量的方案） ---------
  const buySol = solveWithActive(baseActive, { capDays: limits.maxDays, buyShortfall: true });
  if (buySol) return buildResult(buySol, 'supplement', preExcluded);

  // 线性规划数值失败才会走到这里：改用启发式的选矿结果，同样截到 maxDays 上限，不漏出超限矿石
  const greedy = planRefiningGreedy(args);
  const oreIndex = new Map();
  const oreList = [];
  const batches = [];
  for (const ore of greedy.ores) {
    // 被成交量规则剔除的矿石（无成交、买不到一批、成交不稳定）在任何情况下都不参与
    if (preExcludedIds.has(ore.srcId)) continue;
    const entry = entries[ore.srcId];
    const daily = volumeStats.get(ore.srcId)?.dailyVolume ?? 0;
    const cap = daily > 0 ? ((daily * limits.maxDays) / (entry?.b ?? 1)) * (1 - 1e-9) : 0;
    const count = scaled ? Math.min(ore.batches, cap) : Math.min(Math.ceil(ore.batches - 1e-9), Math.floor(cap + 1e-9));
    if (!(count > 0)) continue;
    oreIndex.set(ore.srcId, oreList.length);
    oreList.push({ srcId: ore.srcId, cost: batchCost(ore.srcId), entry });
    batches.push(count);
  }
  return {
    ...buildResult({ oreList, oreIndex, batches, pinnedValid: new Map(), pinLimited: [] }, 'supplement', preExcluded),
    solver: 'greedy',
    converged: greedy.converged,
  };
}
