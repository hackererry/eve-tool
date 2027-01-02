/**
 * 按已有资产计算当前方案的物料缺口。纯函数，无 DOM。
 *
 * 最终成品不扣库存；制造 / 反应中间产物先扣库存，只补造缺口并据此重算下级需求；
 * 购买、提炼、行星开发是终点，只扣整项库存，不再展开。需求先按物品汇总，再统一抵扣。
 */

const EPS = 1e-9;

const toMap = (value) => {
  if (value instanceof Map) return value;
  return new Map(Object.entries(value ?? {}).map(([id, qty]) => [Number(id), Number(qty)]));
};

/**
 * @param {Map<number, object>} routes 引擎返回的 materialRoutes
 * @param {Array<{id:number, qty:number}>} products 当前方案的成品与数量
 * @param {Map<number, number>|Record<number, number>} owned 全部角色按物品合计的资产
 * @returns {{rows: Array, warnings: string[]}}
 */
export function netMaterialNeeds(routes, products, owned) {
  const routeOf = (id) => routes?.get?.(Number(id)) ?? null;
  const stock = toMap(owned);
  const warnings = new Set();
  const nameOf = (id, route) => route?.zh || route?.en || `#${id}`;

  // 环上的物品不再展开，作为终点按库存比较，避免无限递归。
  const color = new Map();
  const stack = [];
  const cyclic = new Set();
  const findCycles = (id) => {
    const c = color.get(id) ?? 0;
    if (c === 1) {
      const at = stack.lastIndexOf(id);
      if (at >= 0) for (let i = at; i < stack.length; i++) cyclic.add(stack[i]);
      return;
    }
    if (c === 2) return;
    const route = routeOf(id);
    if (!route?.expandable) return;
    color.set(id, 1);
    stack.push(id);
    for (const child of route.inputIds ?? []) if (routeOf(child)?.expandable) findCycles(Number(child));
    stack.pop();
    color.set(id, 2);
  };
  for (const product of products ?? []) {
    const route = routeOf(product.id);
    if (route?.expandable) findCycles(Number(product.id));
  }
  const canExpand = (id) => {
    const route = routeOf(id);
    return !!route?.expandable && !cyclic.has(Number(id));
  };

  /** 下级传来的需求；元数据来自路线的物料项（数据核心、解码器没有路线）。 */
  const demand = new Map();
  const meta = new Map();
  const addInput = (input) => {
    const id = Number(input.id);
    const qty = Number(input.qty);
    if (!(qty > 0) || !Number.isSafeInteger(id)) return;
    demand.set(id, (demand.get(id) ?? 0) + qty);
    if (!meta.has(id)) meta.set(id, { zh: input.zh ?? '', en: input.en ?? '', cls: input.cls ?? 'other' });
  };

  // 成品始终按清单数量生产，不抵扣成品库存。
  for (const product of products ?? []) {
    const route = routeOf(product.id);
    if (!route) continue;
    if (route.conflict) {
      warnings.add(`${nameOf(product.id, route)}在当前方案里有多种获取方式，无法按库存逐级抵扣`);
      continue;
    }
    if (!route.expandable) continue;
    if (cyclic.has(Number(product.id))) {
      warnings.add(`${nameOf(product.id, route)}的配方互相引用，已停止展开`);
      continue;
    }
    const qty = Math.max(0, Number(product.qty) || 0);
    if (!(qty > 0)) continue;
    const runs = route.runsFor(qty, false);
    for (const input of route.inputsFor(runs, false)) addInput(input);
  }

  // 低级码：一个物品被多个不同深度的上级使用时，等所有上级都算完再处理它。
  const depth = new Map();
  const queue = [];
  for (const id of demand.keys()) {
    depth.set(id, 1);
    queue.push(id);
  }
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i];
    if (!canExpand(id)) continue;
    const d = depth.get(id);
    for (const rawChild of routeOf(id).inputIds ?? []) {
      const child = Number(rawChild);
      const next = d + 1;
      if (next > (depth.get(child) ?? 0)) {
        depth.set(child, next);
        queue.push(child);
      }
    }
  }
  const byDepth = new Map();
  let maxDepth = 0;
  for (const [id, d] of depth) {
    maxDepth = Math.max(maxDepth, d);
    const list = byDepth.get(d) ?? [];
    list.push(id);
    byDepth.set(d, list);
  }

  const rows = [];
  for (let d = 1; d <= maxDepth; d++) {
    for (const id of byDepth.get(d) ?? []) {
      const gross = demand.get(id) ?? 0;
      if (!(gross > EPS)) continue;
      const route = routeOf(id);
      const info = meta.get(id) ?? route ?? { zh: '', en: `#${id}`, cls: 'other' };
      const have = Math.max(0, Number(stock.get(id)) || 0);
      let fromStock = Math.min(gross, have);
      let needed = gross - fromStock;
      if (needed <= EPS) {
        needed = 0;
        fromStock = gross;
      }
      const stockSurplus = Math.max(0, have - fromStock);
      let row;

      if (route?.expandable && !cyclic.has(id)) {
        const scaled = !!route.scaledIntermediate;
        const runs = needed > EPS ? route.runsFor(needed, scaled) : 0;
        let produced = 0;
        let surplus = 0;
        if (runs > 0) {
          produced = runs * route.out;
          surplus = Math.max(0, produced - needed);
          if (surplus <= EPS) surplus = 0;
          for (const input of route.inputsFor(runs, scaled)) addInput(input);
        }
        row = {
          id, zh: info.zh || route.zh || `#${id}`, en: info.en || route.en || `#${id}`, cls: info.cls || route.cls || 'other',
          kind: 'intermediate', method: route.method, k: route.method === 'reaction' ? 'reaction' : 'manufacture',
          tech: route.tech ?? null,
          demand: gross, owned: have, fromStock, needed, runs, produced, surplus, stockSurplus,
        };
      } else {
        let method = route?.method ?? 'buy';
        if (cyclic.has(id)) method = 'cycle';
        if (method === 'conflict') warnings.add(`${nameOf(id, route)}在当前方案里有多种获取方式，已按整项比较，不逐级抵扣`);
        if (method === 'cycle') warnings.add(`${nameOf(id, route)}的配方互相引用，已停止展开`);
        row = {
          id, zh: info.zh || route?.zh || `#${id}`, en: info.en || route?.en || `#${id}`, cls: info.cls || route?.cls || 'other',
          kind: 'raw', method, k: null, tech: route?.tech ?? null,
          demand: gross, owned: have, fromStock, needed, runs: 0, produced: 0, surplus: 0, stockSurplus,
        };
      }
      rows.push(row);
    }
  }

  rows.sort((a, b) => b.needed - a.needed || b.demand - a.demand || a.id - b.id);
  return { rows, warnings: [...warnings] };
}
