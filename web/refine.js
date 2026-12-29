/**
 * 提炼规划：为一组矿物 / 冰矿产物 / 卫星原材料，决定各用哪种原料（矿石）提炼、各需多少批。
 *
 * 自动方案：全局最优（线性规划）
 *   设每种可购买矿石的批数为 x_o >= 0，在满足全部提炼产物需求的约束下，
 *   最小化矿石采购成本 Σ batchCost_o × x_o。一次求解就同时决定用哪些矿石、各用多少批，
 *   避免逐产物贪心时的重复计算和次优组合。按整批计算时在线性规划最优解上向上取整并逐批精简；
 *   挂单量不够的矿石作为变量上界参与求解（不可行时放宽该限制）。
 *   多出来的副产品（余料）不计入选矿目标，只在结果里如实统计，因此不会为了卖余料而故意多买矿石。
 *
 * 手动指定（pinned）某种产物的原料时，强制该矿石提炼出足够覆盖该产物需求的批数。
 * 线性规划求解失败时才退回到旧的“边际成本 + 副产品扣减迭代”启发式方案。
 */
import { clamp } from './rules.js';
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
 * 没有市价、或挂单量不够本次需求的原料不在结果中（后者只在没有任何够量的选择时才作为后备）。
 * @returns {{srcId:number, per:number, cost:number, marginal:number, thin:boolean}[]}
 */
export function sourceCandidates({ family, materialId, demand, sourcesOf, entries, yieldFraction, batchCost, sellValue, supply }) {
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
function planRefiningGreedy({ family, demands, sourcesOf, entries, yieldFraction, batchCost, sellValue, supply, pinned = {}, scaled = false }) {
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

/**
 * 全局最优提炼方案：先尝试用线性规划求最低矿石采购成本，失败时退回启发式。
 * 返回值字段与旧实现一致，另加 solver: 'global' | 'greedy'。
 */
export function planRefining(args) {
  const plan = planRefiningGlobal(args);
  if (plan) return plan;
  return { ...planRefiningGreedy(args), solver: 'greedy' };
}

function planRefiningGlobal({ family, demands, sourcesOf = {}, entries = {}, yieldFraction, batchCost, supply, pinned = {}, scaled = false }) {
  const eps = 1e-9;
  const demandList = [...demands.entries()].filter(([, qty]) => Number.isFinite(qty) && qty > 0);
  if (!demandList.length) return { family, converged: true, scaled, oreCost: 0, materials: [], unrefinable: [], ores: [], solver: 'global' };

  // ---- 每种需求产物的候选矿石（同家族、有市价、每批至少产出 1 个） -------------------------
  const candidatesByMaterial = new Map();
  const oreIdSet = new Set();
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
      oreIdSet.add(srcId);
    }
    if (list.length) candidatesByMaterial.set(materialId, list);
  }
  const unrefinable = demandList.filter(([id]) => !candidatesByMaterial.has(id)).map(([id]) => id);
  const covered = demandList.filter(([id]) => candidatesByMaterial.has(id));
  if (!covered.length) return { family, converged: true, scaled, oreCost: 0, materials: [], unrefinable, ores: [], solver: 'global' };

  // ---- 决策变量：每种候选矿石的批数 -------------------------------------------------------
  const oreList = [...oreIdSet].sort((a, b) => a - b).map((srcId) => ({ srcId, cost: batchCost(srcId), entry: entries[srcId] }));
  const oreIndex = new Map(oreList.map((ore, i) => [ore.srcId, i]));
  const n = oreList.length;
  const yieldsByMaterial = new Map();
  for (const [materialId] of covered) {
    const row = new Float64Array(n);
    for (let j = 0; j < n; j++) row[j] = yieldPerBatch(oreList[j].entry, materialId, yieldFraction);
    yieldsByMaterial.set(materialId, row);
  }

  const baseConstraints = [];
  for (const [materialId, demand] of covered) {
    baseConstraints.push({ coefs: [...yieldsByMaterial.get(materialId)], sense: '>=', rhs: demand });
  }

  // 手动固定：强制该矿石的批数足够覆盖对应产物需求
  const pinConstraints = [];
  const pinnedValid = new Map();
  for (const [key, value] of Object.entries(pinned ?? {})) {
    const materialId = Number(key);
    const srcId = Number(value);
    const j = oreIndex.get(srcId);
    if (j == null) continue;
    const candidates = candidatesByMaterial.get(materialId);
    if (!candidates || !candidates.some((c) => c.srcId === srcId)) continue;
    const demand = demands.get(materialId);
    if (!(demand > 0)) continue;
    const per = yieldPerBatch(entries[srcId], materialId, yieldFraction);
    if (per <= 0) continue;
    pinnedValid.set(materialId, srcId);
    const coefs = new Array(n).fill(0);
    coefs[j] = 1;
    pinConstraints.push({ coefs, sense: '>=', rhs: demand / per });
  }

  // 矿石挂单量上限（按批数折算）
  const supplyConstraints = [];
  const capByOre = new Array(n).fill(Infinity);
  for (let j = 0; j < n; j++) {
    const available = supply ? supply(oreList[j].srcId) : null;
    if (available == null || !Number.isFinite(available)) continue;
    const b = oreList[j].entry.b;
    const cap = scaled ? Math.max(0, available / b) : Math.max(0, Math.floor(available / b + eps));
    capByOre[j] = cap;
    const coefs = new Array(n).fill(0);
    coefs[j] = 1;
    supplyConstraints.push({ coefs, sense: '<=', rhs: cap });
  }

  const objective = oreList.map((ore) => ore.cost);
  let useSupply = supplyConstraints.length > 0;
  let sol = solveLP({ n, c: objective, constraints: [...baseConstraints, ...pinConstraints, ...(useSupply ? supplyConstraints : [])] });
  if (sol.status !== 'optimal' && useSupply) {
    // 挂单量限制导致无解时放宽，退回不考虑挂单上限的最优解
    useSupply = false;
    sol = solveLP({ n, c: objective, constraints: [...baseConstraints, ...pinConstraints] });
  }
  if (sol.status !== 'optimal') return null;

  let batches = sol.x.map((value) => (value > 1e-7 ? value : 0));
  const feasible = (x) => {
    for (const [materialId, demand] of covered) {
      const row = yieldsByMaterial.get(materialId);
      let produced = 0;
      for (let j = 0; j < n; j++) if (x[j]) produced += x[j] * row[j];
      if (produced < demand - 1e-7) return false;
    }
    for (const [materialId, srcId] of pinnedValid) {
      const j = oreIndex.get(srcId);
      const per = yieldPerBatch(entries[srcId], materialId, yieldFraction);
      if (x[j] * per < demands.get(materialId) - 1e-7) return false;
    }
    return true;
  };

  if (!scaled) {
    // 整批：线性规划连续解向上取整，再逐批去掉多余的批次（只降不增，保持可行）
    batches = batches.map((value, j) => (value > 1e-7 ? Math.min(Math.ceil(value - 1e-7), useSupply ? capByOre[j] : Infinity) : 0));
    const order = [...oreList.keys()].sort((a, b) => oreList[b].cost - oreList[a].cost || a - b);
    let changed = true;
    let guard = 0;
    while (changed && guard++ < 10000) {
      changed = false;
      for (const j of order) {
        if (!(batches[j] > 0)) continue;
        batches[j] -= 1;
        if (feasible(batches)) changed = true;
        else batches[j] += 1;
      }
    }
    if (!feasible(batches)) return null;
  } else {
    // 按比例折算：清除线性规划容差带来的微小负值 / 噪声即可，求解器结果本身满足所有需求
    // （若因为数值误差导致某产物略低于需求，极小的补偿由下面的可行性检查兜底）
    if (!feasible(batches)) return null;
  }

  const clean = scaled ? (value) => Math.round(value * 1e6) / 1e6 + 0 : (value) => value;
  const produced = new Map();
  const ores = [];
  let oreCost = 0;
  for (let j = 0; j < n; j++) {
    const count = batches[j];
    if (!(count > 0)) continue;
    const ore = oreList[j];
    ores.push({ srcId: ore.srcId, batches: clean(count), units: clean(count * ore.entry.b) });
    oreCost += count * ore.cost;
    for (const [materialId, qty] of ore.entry.m) {
      const per = Math.floor(qty * yieldFraction + eps);
      if (per > 0) produced.set(materialId, (produced.get(materialId) ?? 0) + count * per);
    }
  }

  const materials = covered.map(([materialId, demand]) => {
    const producedQty = clean(produced.get(materialId) ?? 0);
    const surplus = Math.max(0, clean(producedQty - demand));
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
    const j = oreIndex.get(srcId);
    const per = yieldPerBatch(entries[srcId], materialId, yieldFraction);
    return { id: materialId, demand, produced: producedQty, surplus, srcId, per, batches: clean(batches[j] ?? 0) };
  });

  return { family, converged: true, scaled, oreCost, materials, unrefinable, ores, solver: 'global' };
}
