/**
 * 提炼规划：为一组矿物 / 冰矿产物 / 卫星原材料，决定各用哪种原料（矿石）提炼、各需多少批。
 *
 * 做法：
 *  1. 每种产物先按“边际成本”选出候选原料：
 *     (一批原料的成本 − 该批其它产物的立即出售价值) ÷ 该批目标产物数量
 *  2. 再做“副产品扣减”迭代：某种原料在提炼目标产物的同时会带出其它产物，
 *     这些产物可以抵掉它们各自的需求，于是相应原料的批数可以减少。
 *     迭代到稳定为止；若进入循环则取经过的方案里成本最低且满足需求的一个。
 *
 * 这是比线性规划简单的近似，但避免了“每种矿物各自独立计算”时
 * 互相重复计算副产品、导致矿石用量明显偏高的问题。
 */
import { clamp } from './rules.js';

const eps = 1e-9;

/** 某种原料一批能提炼出的目标产物数量（向下取整，与游戏一致）。 */
export function yieldPerBatch(entry, materialId, yieldFraction) {
  for (const [id, qty] of entry.m) {
    if (id === materialId) return Math.floor(qty * yieldFraction + eps);
  }
  return 0;
}

/**
 * 某种产物可以用来提炼它的全部原料（矿石），按边际成本从低到高排序。
 * 没有市价、或挂单量不够本次需求的原料不在结果中（后者只在没有任何够量的选择时才作为后备）。
 * @returns {{srcId:number, per:number, cost:number, marginal:number, thin:boolean}[]}
 */
export function sourceCandidates({ family, materialId, demand, sourcesOf, entries, yieldFraction, batchCost, sellValue, supply }) {
  const candidates = [];
  for (const srcId of sourcesOf[materialId] ?? []) {
    const entry = entries[srcId];
    if (!entry || entry.k !== family) continue;
    const per = yieldPerBatch(entry, materialId, yieldFraction);
    if (per <= 0) continue;
    const cost = batchCost(srcId);
    if (cost == null) continue;
    let credit = 0;
    for (const [otherId, qty] of entry.m) {
      if (otherId === materialId) continue;
      credit += Math.floor(qty * yieldFraction + eps) * (sellValue(otherId) ?? 0);
    }
    // 挂单量不足以买到需要的数量时，这个价格实际拿不到
    const available = supply ? supply(srcId) : null;
    const unitsNeeded = Math.ceil(demand / per - eps) * entry.b;
    candidates.push({ srcId, per, cost, marginal: (cost - credit) / per, thin: available != null && unitsNeeded > available });
  }
  return candidates.sort((a, b) => Number(a.thin) - Number(b.thin) || a.marginal - b.marginal || a.cost - b.cost || a.srcId - b.srcId);
}

/**
 * 为一组需求选出每种产物的候选原料。
 * @returns {Map<number, {srcId:number, per:number, cost:number, marginal:number}>} 没有可用原料的产物不在结果中
 */
export function chooseSources({ family, demands, sourcesOf, entries, yieldFraction, batchCost, sellValue, supply, pinned = {} }) {
  const choice = new Map();
  for (const [materialId, demand] of demands) {
    const candidates = sourceCandidates({ family, materialId, demand, sourcesOf, entries, yieldFraction, batchCost, sellValue, supply });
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
 * @param {(srcId:number)=>number|null} [args.supply] 原料在市场上的挂单量（未知时返回 null）
 * @param {Record<number, number>} [args.pinned] 用户指定的“产物 -> 原料”
 * @param {boolean} [args.scaled] 为 true 时按比例折算：批数可以是小数，不产生盈余
 * @returns {{family:string, materials:Array, ores:Array, unrefinable:number[], oreCost:number, converged:boolean, scaled:boolean}}
 */
export function planRefining({ family, demands, sourcesOf, entries, yieldFraction, batchCost, sellValue, supply, pinned = {}, scaled = false }) {
  const choice = chooseSources({ family, demands, sourcesOf, entries, yieldFraction, batchCost, sellValue, supply, pinned });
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
