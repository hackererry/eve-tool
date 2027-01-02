/**
 * 工艺树计算引擎（纯函数，无 DOM、无 I/O，可在浏览器与 Node 中运行）。
 *
 * 计算分两个阶段，并反复迭代到稳定：
 *  1. 展开：从成品出发，为每个中间产物在「购买 / 制造 / 反应 / 行星开发」之间选出获取方式，得到整棵工艺树，
 *     并汇总各类矿物类产物（矿物 / 冰矿产物 / 卫星原材料）的需求。
 *  2. 规划：对每一类矿物类产物统一规划提炼原料的用量（见 refine.js），得到提炼的单位成本，
 *     再反馈给下一轮展开，并据此决定这类产物整类是购买还是提炼。
 *
 * 几个关键口径（都由 settings 控制，默认值见 rules.js 的 defaultSettings）：
 *  - 中间产物“按比例折算”：需要 0.2 个反应产物就只算 0.2 个的料，不产生余量，单件成本与产量无关；
 *    只有成品本身按真实的整数 run 计算。可以切换成“按整批计算”，此时多出来的产物按买一价抵扣。
 *  - 抵扣（多生产出的余量、未精炼路线的副产品、提炼盈余）最多把该工序的成本抵到 0，不会抵成负成本；
 *    超出成本的抵扣额记为“余料盈余”，单独计入利润。
 *  - 安装费、材料取整、发明、提炼、税费等公式见 rules.js，出处也在那里。
 */
import {
  CLASS_LABELS,
  PI_TAXABLE_VALUE,
  P0_PER_P1,
  REFINE_FAMILIES,
  brokerFeeRate,
  buildFacilities,
  characterLevel,
  characterMeets,
  defaultJobTimeMultiplier,
  inventorSkills,
  jobTimeMultiplier,
  normalizeCharacter,
  defaultSettings,
  inventionProbability,
  jobFee,
  materialQuantity,
  mergeSettings,
  mineralBuyRatio,
  neutralMultipliers,
  reprocessingYield,
  rigBonuses,
  rigMultiplier,
  scrapYield,
  salesTaxRate,
  splitRuns,
} from './rules.js';
import { marginalUnitCost, planRefining } from './refine.js';
import { collectTasks } from './tasks.js';

const FAMILY_KEYS = Object.keys(REFINE_FAMILIES);
const MAX_PASSES = 8;
const UNIT_TOLERANCE = 0.002;
const PI_TIERS = ['pi4', 'pi3', 'pi2', 'pi1'];

/**
 * 把当前方案选中的获取方式整理成“物料路线”，供按库存重算缺口（material-needs.js）。
 * 只有制造 / 反应可以继续展开；购买、行星开发和提炼都是终点。用料仍沿用引擎的倍率、按任务取整和发明耗材口径。
 */
function collectMaterialRoutes(roots, nodes, { batchMode = 'scaled', decryptors = [] } = {}) {
  const routes = new Map();
  const none = () => [];
  const infoOf = (id, forcedCls) => {
    const node = nodes[id];
    const dec = decryptors.find((d) => Number(d.id) === Number(id));
    return { zh: node?.zh ?? dec?.zh ?? '', en: node?.en ?? dec?.en ?? `#${id}`, cls: forcedCls ?? node?.cls ?? 'other' };
  };
  const terminal = (node, method) => {
    const recipe = nodes[node.id]?.recipes?.[node.recipe];
    return {
      id: node.id, zh: node.zh || `#${node.id}`, en: node.en || `#${node.id}`, cls: node.cls || 'other',
      method, expandable: false, out: null, k: method === 'planetary' ? 'pi' : null, tech: recipe?.tech ?? null,
      bp: recipe?.bp ?? null, bpo: false,
      inputIds: [], inputsFor: none, runsFor: () => 0, scaledIntermediate: false,
    };
  };
  const conflict = (a, b) => ({
    id: a.id, zh: a.zh, en: a.en, cls: a.cls, method: 'conflict', conflict: true,
    conflictMethods: [...new Set([a.method, b.method])], expandable: false, out: null,
    k: a.k ?? b.k ?? null, tech: a.tech ?? b.tech ?? null, bp: a.bp ?? b.bp ?? null, bpo: false,
    inputIds: [], inputsFor: none, runsFor: () => 0, scaledIntermediate: false,
  });
  const record = (route) => {
    const old = routes.get(route.id);
    if (!old) { routes.set(route.id, route); return; }
    if (old.conflict) return;
    if (old.expandable && route.expandable) {
      if (old.specKey === route.specKey) return;
      routes.set(route.id, conflict(old, route));
      return;
    }
    if (!old.expandable && !route.expandable && old.method === route.method) return;
    routes.set(route.id, conflict(old, route));
  };
  const routeOf = (node) => {
    if (node.kind === 'buy') return terminal(node, 'buy');
    if (node.kind === 'refine') return terminal(node, 'refine');
    if (node.kind === 'none') return terminal(node, 'unknown');
    if (node.kind !== 'make') return null;
    if (node.k === 'pi') return terminal(node, 'planetary');
    const recipe = nodes[node.id]?.recipes?.[node.recipe];
    if (!recipe || (node.k !== 'manufacture' && node.k !== 'reaction')) return terminal(node, 'unknown');
    const detail = node.detail ?? {};
    const materialMultiplier = detail.materialMultiplier ?? 1;
    const maxRuns = detail.maxRuns ?? recipe.maxRuns ?? Infinity;
    const rawBpc = detail.bpc;
    const bpc = rawBpc && rawBpc.runs > 0
      ? { runs: rawBpc.runs, attempts: Number(rawBpc.attempts) || 1, datacores: rawBpc.datacores ?? [], decryptor: rawBpc.decryptor ?? null }
      : null;
    const bpcKey = bpc ? [bpc.runs, bpc.attempts, bpc.decryptor, ...bpc.datacores.map((d) => [d.id, d.qty])] : null;
    const inputIds = new Set(recipe.mats.map(([id]) => Number(id)));
    if (bpc) {
      for (const d of bpc.datacores) inputIds.add(Number(d.id));
      if (bpc.decryptor != null) inputIds.add(Number(bpc.decryptor));
    }
    const inputsFor = (runs, scaled = false) => {
      if (!(runs > 0)) return [];
      const totals = new Map();
      const info = new Map();
      const add = (id, qty, forcedCls) => {
        id = Number(id);
        if (!(qty > 1e-12)) return;
        totals.set(id, (totals.get(id) ?? 0) + qty);
        if (!info.has(id)) info.set(id, infoOf(id, forcedCls));
      };
      if (scaled) {
        for (const [id, q] of recipe.mats) add(id, runs * q * materialMultiplier);
      } else {
        for (const jobRuns of splitRuns(runs, maxRuns)) {
          for (const [id, q] of recipe.mats) add(id, materialQuantity(jobRuns, q, materialMultiplier));
        }
      }
      if (bpc) {
        const copies = Math.max(1, Math.ceil(runs / bpc.runs - 1e-9));
        for (const d of bpc.datacores) add(d.id, Number(d.qty) * copies, 'datacore');
        if (bpc.decryptor != null) add(bpc.decryptor, bpc.attempts * copies, 'decryptor');
      }
      return [...totals].filter(([, qty]) => qty > 1e-12).map(([id, qty]) => ({ ...info.get(id), id, qty }));
    };
    return {
      id: node.id, zh: node.zh || `#${node.id}`, en: node.en || `#${node.id}`, cls: node.cls || 'other',
      method: recipe.k, expandable: true, k: recipe.k, tech: recipe.tech ?? null,
      bp: recipe.bp ?? null, bpo: !!recipe.bpo,
      out: recipe.out, materialMultiplier, maxRuns, bpc, inputIds: [...inputIds],
      specKey: JSON.stringify([node.recipe, recipe.k, recipe.out, materialMultiplier, maxRuns, bpcKey]),
      scaledIntermediate: batchMode === 'scaled',
      runsFor: (qty, scaled = false) => (qty > 0 ? (scaled ? qty / recipe.out : Math.ceil(qty / recipe.out - 1e-9)) : 0),
      inputsFor,
    };
  };
  const seen = new Set();
  const visit = (node) => {
    if (!node || seen.has(node)) return;
    seen.add(node);
    const route = routeOf(node);
    if (!route) return;
    record(route);
    // 终点路线下面的节点不属于本次要展开的物料（例如提炼用矿石、行星原料）。
    if (route.expandable && !routes.get(route.id)?.conflict) for (const child of node.children ?? []) visit(child);
  };
  for (const root of roots ?? []) visit(root);
  return routes;
}

/** 行星产物（一级～四级）与行星原料（P0）都属于行星材料，成品配方直接使用时按这些类别识别。 */
const DIRECT_PI_CLASSES = [...PI_TIERS, 'pi0'];

/**
 * 汇总选中的工艺树里的行星开发内容，供「行星产物」页展示：
 *  - tiers：自产的一级～四级行星产物（四级→一级），含数量、周期、成本；
 *  - direct：成品配方直接消耗的行星材料（按物品合并，标出用在哪些成品上）；
 *  - p0：自产一级行星产物所需的行星原料（P0）。
 */
function summarizePlanetary(roots, nodes) {
  const byId = new Map();
  for (const root of roots) {
    walkPost(root, (n) => {
      if (n.kind !== 'make' || n.detail?.activity !== 'pi' || !PI_TIERS.includes(n.cls)) return;
      const entry = byId.get(n.id) ?? { id: n.id, zh: n.zh, en: n.en, cls: n.cls, qty: 0, cycles: 0, cost: 0, own: 0 };
      entry.qty += n.qty;
      entry.cycles += n.detail.cycles ?? 0;
      entry.cost += n.cost;
      entry.own += n.own; // PI 节点的 own 是行星税等本级新增成本
      byId.set(n.id, entry);
    });
  }

  const piRecipeOf = (id) => nodes[id]?.recipes?.find((r) => r.k === 'pi') ?? null;

  const tiers = [];
  for (const cls of PI_TIERS) {
    const items = [...byId.values()]
      .filter((x) => x.cls === cls)
      .map((x) => {
        return {
          ...x,
          unitCost: x.qty > 0 ? x.cost / x.qty : 0,
        };
      });
    if (!items.length) continue;
    items.sort((a, b) => b.cost - a.cost || a.id - b.id);
    tiers.push({
      cls,
      label: CLASS_LABELS[cls] ?? cls,
      ownCost: items.reduce((sum, x) => sum + x.own, 0),
      cost: items.reduce((sum, x) => sum + x.cost, 0),
      items,
    });
  }

  // 成品配方直接消耗的行星材料：只看每个成品根节点的直接子节点，按物品合并
  const directMap = new Map();
  for (const root of roots) {
    for (const child of root.children ?? []) {
      if (!DIRECT_PI_CLASSES.includes(child.cls)) continue;
      const entry = directMap.get(child.id) ?? {
        tier: child.cls,
        id: child.id,
        zh: child.zh,
        en: child.en,
        qty: 0,
        madeQty: 0,
        boughtQty: 0,
        consumers: new Map(),
      };
      entry.qty += child.qty;
      if (child.kind === 'make' && child.detail?.activity === 'pi') entry.madeQty += child.qty;
      else entry.boughtQty += child.qty;
      const consumer = entry.consumers.get(root.id) ?? { id: root.id, zh: root.zh, en: root.en, qty: 0 };
      consumer.qty += child.qty;
      entry.consumers.set(root.id, consumer);
      directMap.set(child.id, entry);
    }
  }
  const directOrder = ['pi4', 'pi3', 'pi2', 'pi1', 'pi0'];
  const direct = [...directMap.values()]
    .map((entry) => ({ ...entry, consumers: [...entry.consumers.values()].sort((a, b) => b.qty - a.qty || a.id - b.id) }))
    .sort((a, b) => directOrder.indexOf(a.tier) - directOrder.indexOf(b.tier) || b.qty - a.qty || a.id - b.id);

  // 行星原料（P0）：自产的一级行星产物每周期消耗的 P0 × 周期数
  const p0Map = new Map();
  for (const item of [...byId.values()].filter((x) => x.cls === 'pi1')) {
    const recipe = piRecipeOf(item.id);
    if (!recipe) continue;
    for (const [matId, qtyPerCycle] of recipe.mats ?? []) {
      if (nodes[matId]?.cls !== 'pi0') continue;
      const entry = p0Map.get(matId) ?? { id: matId, zh: nodes[matId]?.zh ?? '', en: nodes[matId]?.en ?? `#${matId}`, qty: 0, consumers: new Map() };
      entry.qty += item.cycles * qtyPerCycle;
      const consumer = entry.consumers.get(item.id) ?? { id: item.id, zh: item.zh, en: item.en, qty: 0 };
      consumer.qty += item.qty;
      entry.consumers.set(item.id, consumer);
      p0Map.set(matId, entry);
    }
  }
  const p0 = [...p0Map.values()]
    .map((entry) => ({ id: entry.id, zh: entry.zh, en: entry.en, qty: entry.qty, consumers: [...entry.consumers.values()].sort((a, b) => b.qty - a.qty || a.id - b.id) }))
    .sort((a, b) => b.qty - a.qty || a.id - b.id);

  return { tiers, direct, p0 };
}

/**
 * 汇总工艺树里自制的中间产物（反应产物、制造的组件等），供「中间产物」页列出。
 * 不含成品本身和行星开发（行星产物见 summarizePlanetary），也不含直接购买的中间物品（在外购物料里）。
 * 同一种物品在各个成品的工艺树里分别出现，这里按“物品 + 配方”合并；被多处引用的节点，每处各算一次需求。
 * @param {object[]} roots 各成品的工艺树根节点
 * @param {object} nodes 工艺子图（取配方的单 run 产量、科技等级、是否蓝图原图，以及下游物品的名称）
 * @param {(id:number)=>number|null} marketUnit 物品按当前采购方式直接购买的单价
 */
function summarizeIntermediates(roots, nodes, marketUnit) {
  const rootIds = new Set(roots.map((root) => root.id));
  const byKey = new Map(); // `${物品 id}:${配方下标}` -> 汇总项
  const visit = (node, parent) => {
    if (parent && node.kind === 'make' && node.k !== 'pi') {
      const recipe = nodes[node.id]?.recipes?.[node.recipe];
      const key = `${node.id}:${node.recipe}`;
      const entry = byKey.get(key) ?? {
        id: node.id,
        en: node.en,
        zh: node.zh,
        cls: node.cls,
        k: node.k,
        recipe: node.recipe,
        tech: recipe?.tech ?? null,
        bpo: !!recipe?.bpo,
        out: recipe?.out ?? null, // 单 run 产量
        qty: 0, // 下游实际消耗的数量
        produced: 0, // 实际产量（整批计算时可能多于需求）
        runs: 0,
        cost: 0, // 含下级产物的成本
        fee: 0, // 安装费
        bpc: 0, // 发明（蓝图副本）费用
        perRunSec: null, // 单 run 工时（秒，按当前角色里做得最快的技能与设施加成）
        timeSec: 0, // 总工时（秒，全部 run 连续在一个任务槽上）
        me: node.detail.me,
        te: node.detail.te,
        marketUnit: marketUnit(node.id),
        consumers: new Map(), // 直接消耗它的物品 id -> 数量
      };
      const d = node.detail;
      entry.qty += node.qty;
      entry.runs += d.runs ?? 0;
      entry.produced += (d.runs ?? 0) * (entry.out ?? 0);
      entry.cost += node.cost;
      entry.fee += d.fee ?? 0;
      entry.bpc += d.bpc?.total ?? 0;
      if (entry.perRunSec == null && d.runs > 0) entry.perRunSec = (d.timeSec ?? 0) / d.runs;
      entry.timeSec += d.timeSec ?? 0;
      entry.consumers.set(parent.id, (entry.consumers.get(parent.id) ?? 0) + node.qty);
      byKey.set(key, entry);
    }
    for (const child of node.children) visit(child, node);
  };
  for (const root of roots) visit(root, null);
  return [...byKey.values()]
    .map((entry) => ({
      ...entry,
      consumers: [...entry.consumers]
        .map(([id, qty]) => ({ id, zh: nodes[id]?.zh ?? '', en: nodes[id]?.en ?? `#${id}`, qty, final: rootIds.has(id) }))
        .sort((a, b) => b.qty - a.qty || a.id - b.id),
    }))
    .sort((a, b) => b.cost - a.cost || a.id - b.id);
}

/** 一个成品自己的成本构成：采购、提炼、安装费、发明、关税、抵扣、余料盈余。 */
function costBreakdown(root) {
  const b = { purchases: 0, refine: 0, fees: 0, bpc: 0, piTax: 0, credits: 0, excess: 0 };
  walkPost(root, (n) => {
    if (n.excess > 0) b.excess += n.excess;
    if (n.kind === 'buy') b.purchases += n.cost;
    else if (n.kind === 'refine') {
      // 只算提炼部分（own）：缺口直接购买的部分是购买子节点，已计入外购物料
      if (n.viaFamily) b.refine += n.own;
      else b.credits -= n.own;
    } else if (n.kind === 'make') {
      b.fees += n.detail.fee ?? 0;
      b.piTax += n.detail.piTax ?? 0;
      b.bpc += n.detail.bpc?.total ?? 0;
      b.credits += n.detail.surplusCreditApplied ?? n.detail.surplusCredit ?? 0;
    }
  });
  return b;
}

/** 先序遍历（同一子树被多处引用时会访问多次，这与“各处各自采购”一致）。 */
function walk(node, visit) {
  const stack = [node];
  while (stack.length) {
    const current = stack.pop();
    visit(current);
    for (let i = current.children.length - 1; i >= 0; i--) stack.push(current.children[i]);
  }
}

/** 后序遍历：先子节点后父节点。 */
function walkPost(node, visit) {
  const stack = [[node, false]];
  while (stack.length) {
    const [current, done] = stack.pop();
    if (done) {
      visit(current);
      continue;
    }
    stack.push([current, true]);
    for (let i = current.children.length - 1; i >= 0; i--) stack.push([current.children[i], false]);
  }
}

/**
 * @param {object} input
 * @param {number} input.productId 成品 typeId
 * @param {object} input.nodes 工艺子图的节点（服务端 /api/product 返回）
 * @param {object} input.reprocess { sources, entries } 提炼来源表
 * @param {Array} [input.structures] SDE 建筑
 * @param {Array} [input.rigs] SDE 改装件
 * @param {object} [input.filters] 改装件目标过滤器
 * @param {Array} [input.decryptors] 解码器
 * @param {(id:number, side:'sell'|'buy')=>number|null} input.priceOf 市场价格
 * @param {(id:number)=>number|null} [input.adjustedOf] ESI 调整后价格
 * @param {(id:number)=>{avg7:number,avg30:number}|null} [input.volumeOf] 各矿石的 7/30 日日均成交量（用于提炼采购天数约束）
 * @param {object} [input.settings] 用户设置（在默认值基础上合并）
 * @param {Record<number, object>} [input.decisions] 每个节点的获取方式覆盖
 */
export function calculate(input) {
  const S = mergeSettings(defaultSettings(), { ...input.settings, productId: input.productId });
  const { nodes = {}, decisions = {}, decryptors = [] } = input;
  // 要生产的成品：新的写法是 products: [{ id, qty }]，旧的 productId + qty 仍然可用
  const products = input.products?.length ? input.products : [{ id: input.productId, qty: input.qty ?? input.settings?.qty ?? 1 }];
  const reprocess = input.reprocess ?? {};
  const sourcesOf = reprocess.sources ?? {};
  const entries = reprocess.entries ?? {};
  const rigs = input.rigs ?? [];
  const filters = input.filters ?? {};
  const facilities = buildFacilities(input.structures ?? []);
  const skills = S.skills;
  const salesTax = salesTaxRate(skills);
  // 采购按买一价（挂单收购）计价时，下购买订单同样要付经纪人费用（与挂单出售同一费率）；
  // 按卖一价是直接吃卖单，不计经纪费。
  const purchaseBrokerRate = S.buySide === 'buy' ? brokerFeeRate(skills) : 0;
  // 矿物类产物购买时的买单价格比例（%）。它乘的是买单价格，所以只在采购按买一价计价时生效
  const mineralRatio = S.buySide === 'buy' ? mineralBuyRatio(S) : 100;

  // ---- 角色 ---------------------------------------------------------------------
  const itemTimeSkills = Array.isArray(input.itemTimeSkills) || input.itemTimeSkills instanceof Set ? [...input.itemTimeSkills] : null;
  const roster = (input.characters ?? []).map(normalizeCharacter);
  /** 一道工序的时间乘数：有能做的角色时取其中最快的；没人能做时按设置里的技能估算，并标记出来。 */
  const paceOf = (activity, requiredSkills = []) => {
    let best = null;
    for (const char of roster) {
      if (!characterMeets(char, requiredSkills)) continue;
      best = Math.min(best ?? Infinity, jobTimeMultiplier(char.skills, activity, requiredSkills.map(([id]) => [id, characterLevel(char, id)]), itemTimeSkills));
    }
    return best == null ? { mult: defaultJobTimeMultiplier(skills, activity, requiredSkills, itemTimeSkills), orphan: roster.length > 0 } : { mult: best, orphan: false };
  };
  /** 发明由符合技能要求的角色里成功率最高的那个进行；没有角色信息时按设置里的技能算。 */
  const inventorOf = (requiredSkills = []) => {
    let best = null;
    for (const char of roster) {
      if (!characterMeets(char, requiredSkills)) continue;
      const s = inventorSkills(char);
      if (!best || s.science + s.encryption / 2 > best.science + best.encryption / 2) best = s;
    }
    return best ?? skills;
  };
  /** 未能获得、或只能按其它口径估计价格的物品，供界面提示。只统计最终选定的工艺树。 */
  const missing = new Set();

  // ---- 价格 ---------------------------------------------------------------------
  const price = (id, side) => (input.priceOf ? input.priceOf(id, side) : null);
  /**
   * 采购单价的乘数。挂单收购要付经纪人费用，按卖一价直接吃单不付。
   * 矿物类产物（矿物 / 冰矿产物 / 卫星原材料）另有“买单价格比例”设置（见 rules.js 的 mineralBuyRatio）：
   * 不到 100% 视为场外直接收购，不经过市场，不付挂单费用；100% 及以上仍是在市场挂买单收购。
   */
  const purchaseFactor = (id) => {
    if (mineralRatio === 100 || familyOf(id) == null) return 1 + purchaseBrokerRate;
    return (mineralRatio / 100) * (mineralRatio < 100 ? 1 : 1 + purchaseBrokerRate);
  };
  /**
   * 采购单价：按设置选择卖一价（立即买）或买一价（挂单收购，含经纪人费用）。
   * 只看所选一侧的挂单：没有卖单就是买不到，不能拿买价来代替。不参考挂单量/深度。
   */
  const purchaseUnitPrice = (id) => {
    const unit = price(id, S.buySide);
    return unit == null ? null : unit * purchaseFactor(id);
  };
  /** 卖出/抵扣估值：按买一价（或 5% 分位买价，防止异常高价买单），不参考挂单量。 */
  const sellValue = (id) => {
    const p = price(id, 'buy');
    if (p == null) return null;
    const robust = input.robustPriceOf?.(id, 'buy');
    return (robust != null && robust > 0 ? Math.min(p, robust) : p) * (1 - salesTax);
  };
  /** 采购单价（与 purchaseUnitPrice 同一个函数）：数据核心、解码器、提炼缺口直接购买、与“全部直接购买”的比较都用它。 */
  const buyUnit = purchaseUnitPrice;
  /** 单件体积（m³），来自 SDE 的打包体积（packagedVolume）；数据里没有时按 0 计。 */
  const volumeOf = (id) => {
    const v = Number(nodes[id]?.vol);
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  const adjusted = (id) => input.adjustedOf?.(id) ?? price(id, 'sell') ?? price(id, 'buy') ?? 0;
  const baseValue = (mats) => mats.reduce((sum, [id, qty]) => sum + qty * adjusted(id), 0);

  // 行星原料不可交易，按它所能制成的一级行星产物市价折算（或使用用户设定的固定单价）
  const p1OfP0 = new Map();
  for (const node of Object.values(nodes)) {
    for (const recipe of node.recipes ?? []) {
      if (recipe.k !== 'pi') continue;
      for (const [id] of recipe.mats) if (nodes[id]?.cls === 'pi0') p1OfP0.set(id, node.id);
    }
  }
  const p0Unit = (id) => {
    if (S.pi.p0Mode === 'fixed') return S.pi.p0Price;
    const p1 = p1OfP0.get(id);
    const unit = p1 == null ? null : price(p1, 'sell');
    return unit == null ? null : unit / P0_PER_P1;
  };

  // ---- 设施与加成 -----------------------------------------------------------------
  const facilityOf = (settings) => facilities.get(settings.id) ?? facilities.get('npc');
  const refineFacility = facilityOf(S.refine);
  const familyYield = reprocessingYield({ facility: refineFacility, rig: S.refine.rig, security: S.refine.security }, skills);
  const unrefinedYield = scrapYield(skills);
  const reprocessTax = (entry, yieldFraction) =>
    S.refine.tax > 0 ? S.refine.tax * entry.m.reduce((sum, [id, qty]) => sum + Math.floor(qty * yieldFraction) * adjusted(id), 0) : 0;
  const batchCost = (srcId) => {
    const entry = entries[srcId];
    const unit = buyUnit(srcId);
    if (!entry || unit == null) return null;
    return unit * entry.b + reprocessTax(entry, familyYield);
  };

  const familyOf = (id) => {
    for (const srcId of sourcesOf[id] ?? []) {
      if (FAMILY_KEYS.includes(entries[srcId]?.k)) return entries[srcId].k;
    }
    return null;
  };

  // ---- 跨轮次状态 -----------------------------------------------------------------
  /** unit：提炼获得某种产物的单位成本（规划前用边际成本估计）；familyRefine：自动择优时各类产物是否选用提炼 */
  const state = { unit: new Map(), familyRefine: {} };
  /** 提炼获得某种产物的单位成本；规划前用边际成本估计，没有可购买的原料时为 null。 */
  const unitFor = (id) => {
    if (state.unit.has(id)) return state.unit.get(id);
    const family = familyOf(id);
    const estimate = marginalUnitCost({
      family,
      demands: new Map([[id, 1]]),
      sourcesOf,
      entries,
      yieldFraction: familyYield,
      batchCost,
      sellValue,
      pinned: S.oreChoice,
    });
    state.unit.set(id, estimate);
    return estimate;
  };
  /** 某类矿物类产物是提炼还是购买：整类统一决定（auto 由上一轮规划的成本比较决定）。 */
  const refineDecision = (family) => {
    const mode = S.refineSource[family] ?? 'buy';
    return mode === 'auto' ? (state.familyRefine[family] ? 'refine' : 'buy') : mode;
  };

  // ---- 阶段一：展开工艺树 -----------------------------------------------------------
  function expand() {
    const memo = new Map();

    const evalBuy = (node, qty) => {
      if (node?.cls === 'pi0') {
        const marketUnit = p0Unit(node.id);
        const unit = marketUnit ?? 0;
        return { kind: 'buy', source: 'pi0', unit, cost: qty * unit, available: true, p1: p1OfP0.get(node.id) ?? null, noPrice: marketUnit == null };
      }
      const unit = node?.tradable ? purchaseUnitPrice(node.id, qty) : null;
      return { kind: 'buy', unit, cost: unit == null ? Number.NaN : qty * unit, available: unit != null };
    };

    /** 发明出的一张 T2 蓝图，平均到每个 run 的成本 */
    const bpcCostPerRun = (recipe, runsNeeded) => {
      const inv = recipe.inv;
      if (S.bpcSource === 'free' || !inv) return null;
      const decryptor = S.decryptor == null ? null : decryptors.find((d) => d.id === S.decryptor) ?? null;
      const runs = Math.max(1, inv.runs + (decryptor?.runs ?? 0));
      const probability = inventionProbability(inv.prob ?? 0, inventorOf(inv.s), decryptor);
      if (!(probability > 0)) return null;
      const facility = facilityOf(S.facility);
      const rigFor = (activity) => rigBonuses(rigs, filters, null, activity, S.facility.rig, facility.rigSize);
      const copyRig = rigFor('copying');
      const inventionRig = rigFor('invention');
      const taxes = S.facility.tax + S.scc + (S.facility.alpha ? S.alphaTax : 0);
      // EIV 基数：拷贝为 T1 蓝图制造材料的 2%；发明为产出蓝图可制造数量的 T2 材料价值的 2%
      const copyFee = inv.t1
        ? 0.02 * baseValue(inv.t1.m) * (S.costIndex.copying * (facility.activities.copying ?? neutralMultipliers()).cost * rigMultiplier(copyRig.cost, S.facility.security) + taxes)
        : 0;
      const inventionFee =
        0.02 * runs * baseValue(recipe.mats) * (S.costIndex.invention * (facility.activities.invention ?? neutralMultipliers()).cost * rigMultiplier(inventionRig.cost, S.facility.security) + taxes);
      const attempts = 1 / probability; // 每张成功蓝图的期望尝试次数
      const datacores = inv.m.map(([id, qty]) => {
        const unit = buyUnit(id) ?? 0;
        return { id, qty: attempts * qty, unit, cost: attempts * qty * unit };
      });
      const decryptorCost = decryptor ? attempts * (buyUnit(decryptor.id) ?? 0) : 0;
      const perRun = (copyFee + inventionFee + datacores.reduce((sum, d) => sum + d.cost, 0) + decryptorCost) / runs;
      return {
        perRun, runs, probability, attempts, copyFee, inventionFee, datacores, decryptor: decryptor?.id ?? null, decryptorCost,
        // 供排程使用：需要几张蓝图副本，以及每次发明、每 run 拷贝在不计角色技能时各要多久
        bpcs: Math.max(1, Math.ceil(runsNeeded / runs - 1e-9)),
        inventionTimeBase: inv.t * (facility.activities.invention ?? neutralMultipliers()).time * rigMultiplier(inventionRig.time, S.facility.security),
        copyTimeBase: inv.t1?.c == null ? null : inv.t1.c * (facility.activities.copying ?? neutralMultipliers()).time * rigMultiplier(copyRig.time, S.facility.security),
        from: inv.from, invSkills: inv.s ?? [], t1MaxRuns: inv.t1?.n ?? 1, t1Product: inv.t1?.p[0] ?? null,
      };
    };

    const evalRecipe = (node, recipe, index, qty, ancestors) => {
      // “按比例折算”：中间产物的任务允许不足一个 run，用料与费用按比例分摊，因而不产生余量。
      // 这样得到的单件成本与产量无关，也不会把“多做一批、把剩下的卖掉”的利润混进成品成本。
      // 成品本身（根节点）始终按真实的整数 run 计算。
      const scaled = S.batchMode === 'scaled' && ancestors.size > 0;
      const runs = scaled ? qty / recipe.out : Math.ceil(qty / recipe.out - 1e-9);
      const unavailable = { kind: 'make', recipe: index, k: recipe.k, cost: Number.NaN, available: false, children: [] };
      if (!(runs > 0)) return unavailable;
      let mats;
      let fee = 0;
      let eiv = 0;
      let timeSec = 0;
      let bpc = null;
      let piTax = 0;
      let detail;

      if (recipe.k === 'pi') {
        mats = recipe.mats.map(([id, q]) => ({ id, qty: runs * q }));
        timeSec = runs * recipe.time;
        if (S.pi.taxRate > 0) {
          // 进口（一级行星产物及以上的投入）与出口（产出）都要缴税；本星球开采的行星原料不缴
          const taxable = (PI_TAXABLE_VALUE[node.cls] ?? 0) * recipe.out + recipe.mats.reduce((sum, [id, q]) => sum + (PI_TAXABLE_VALUE[nodes[id]?.cls] ?? 0) * q, 0);
          piTax = runs * taxable * S.pi.taxRate;
        }
        detail = { activity: 'pi', cycles: runs, timeSec, piTax };
      } else {
        const activity = recipe.k === 'reaction' ? 'reaction' : 'manufacturing';
        const settings = activity === 'reaction' ? S.reaction : S.facility;
        const facility = facilityOf(settings);
        const structure = facility.activities[activity] ?? neutralMultipliers();
        const rig = rigBonuses(rigs, filters, node, activity, settings.rig, facility.rigSize);
        const bpcInfo = recipe.k === 'manufacture' ? bpcCostPerRun(recipe, runs) : null;
        // 一张蓝图副本的 run 数（发明产出 + 解码器加成），决定单个任务最多能排多少 run
        const decryptor = bpcInfo?.decryptor ? decryptors.find((d) => d.id === bpcInfo.decryptor) ?? null : null;
        const bpcRuns = recipe.inv ? Math.max(1, recipe.inv.runs + (decryptor?.runs ?? 0)) : Infinity;
        // 蓝图的 ME / TE：可研究的 T1 原图、发明得到的 T2 蓝图、其它（势力 / 故事线 / T3 蓝图副本）各有默认值
        const preset = recipe.k === 'reaction' ? { me: 0, te: 0 } : recipe.tech === 2 ? S.blueprint.t2 : recipe.bpo ? S.blueprint.t1 : S.blueprint.other;
        const me = Math.max(0, (decisions[node.id]?.me ?? preset.me) + (decryptor?.me ?? 0));
        const te = Math.max(0, (decisions[node.id]?.te ?? preset.te) + (decryptor?.te ?? 0));
        const materialMultiplier = (1 - me / 100) * structure.material * rigMultiplier(rig.material, settings.security);
        // baseTime：每个 run 的秒数，只含 TE、建筑和改装件加成，不含角色技能；排程时再按实际执行的角色算
        const baseTime = recipe.time * (1 - te / 100) * structure.time * rigMultiplier(rig.time, settings.security);
        const pace = paceOf(activity, recipe.skills);
        const timeMultiplier = (baseTime / recipe.time) * pace.mult;
        const costMultiplier = structure.cost * rigMultiplier(rig.cost, settings.security);
        const jobLimit = Math.min(recipe.maxRuns, bpcRuns);
        const jobs = splitRuns(runs, jobLimit);
        const totals = new Map();
        if (scaled) {
          // 按比例：直接用“run 数 × 单 run 用量”，不做每个 run 至少 1 单位与向上取整的处理
          for (const [id, q] of recipe.mats) totals.set(id, runs * q * materialMultiplier);
        } else {
          for (const jobRuns of jobs) {
            for (const [id, q] of recipe.mats) totals.set(id, (totals.get(id) ?? 0) + materialQuantity(jobRuns, q, materialMultiplier));
          }
        }
        mats = [...totals].map(([id, qty]) => ({ id, qty }));
        eiv = runs * baseValue(recipe.mats);
        fee = jobFee(eiv, S.costIndex[activity], costMultiplier, settings.tax, S.scc, settings.alpha ? S.alphaTax : 0);
        timeSec = runs * baseTime * pace.mult;
        if (bpcInfo) bpc = { ...bpcInfo, count: runs, total: bpcInfo.perRun * runs };
        detail = { activity, bp: recipe.bp, runs, me, te, materialMultiplier, timeMultiplier, baseTime, eiv, fee, timeSec, jobs: jobs.length, scaled, maxRuns: jobLimit, skills: recipe.skills, noCharacter: pace.orphan };
      }

      const nextAncestors = new Set(ancestors).add(node.id);
      const children = mats.map((m) => obtain(m.id, m.qty, nextAncestors));
      const produced = runs * recipe.out;
      let surplusCredit = 0;
      if (S.creditSurplus && produced > qty) {
        const value = sellValue(node.id, produced - qty);
        if (value != null) surplusCredit = (produced - qty) * value;
      }
      // 余量抵扣最多抵到本工序成本为 0，超出部分记为余料盈余（仍计入利润，但不把成本抵成负数）
      const fees = fee + (bpc?.total ?? 0) + piTax;
      const base = children.reduce((sum, c) => sum + c.cost, 0) + fees;
      const appliedCredit = Math.min(surplusCredit, Math.max(0, base));
      const excess = surplusCredit - appliedCredit;
      const own = fees - appliedCredit;
      return {
        kind: 'make',
        recipe: index,
        k: recipe.k,
        available: true,
        children,
        own,
        excess,
        cost: base - appliedCredit,
        detail: { ...detail, bpc, surplusCredit, surplusCreditApplied: appliedCredit, surplusExcess: excess, surplusQty: S.creditSurplus ? Math.max(0, produced - qty) : 0 },
      };
    };

    /** 未精炼的反应中间物：先反应出中间物，再提炼成目标产物，同时带出副产品 */
    const evalUnrefined = (node, srcId, qty, ancestors) => {
      const entry = entries[srcId];
      const per = entry.m.find(([id]) => id === node.id)?.[1] ?? 0;
      const target = Math.floor(per * unrefinedYield + 1e-9);
      if (!(target > 0)) return { kind: 'refine', family: null, src: srcId, cost: Number.NaN, available: false, children: [] };
      const batches = Math.ceil(qty / target - 1e-9);
      const child = obtain(srcId, batches * entry.b, new Set(ancestors).add(node.id));
      // 中间物既买不到也做不出来（例如配方未公开）时，这条路线不可用，不能按 0 成本计算
      if (child.kind === 'none') return { kind: 'refine', family: null, src: srcId, cost: Number.NaN, available: false, children: [] };
      const byproducts = [];
      let credit = 0;
      for (const [id, q] of entry.m) {
        if (id === node.id) continue;
        const amount = batches * Math.floor(q * unrefinedYield + 1e-9);
        const value = S.creditByproducts ? sellValue(id, amount) : null;
        byproducts.push({ id, qty: amount, value });
        if (value != null) credit += amount * value;
      }
      let surplusCredit = 0;
      const produced = batches * target;
      if (S.creditSurplus && produced > qty) {
        const value = sellValue(node.id, produced - qty);
        if (value != null) surplusCredit = (produced - qty) * value;
      }
      // 副产品与余量抵扣最多抵到所用中间物的成本为 0，超出部分记为余料盈余
      const rawCredit = credit + surplusCredit;
      const applied = Math.min(rawCredit, Math.max(0, child.cost));
      const excess = rawCredit - applied;
      const creditApplied = Math.min(credit, applied);
      const own = -applied;
      return {
        kind: 'refine',
        family: null,
        src: srcId,
        available: true,
        manual: true, // 只在用户指定时选用
        children: [child],
        own,
        excess,
        cost: child.cost - applied,
        detail: { activity: 'unrefined', srcId, batches, units: batches * entry.b, yield: unrefinedYield, byproducts, credit, surplusCredit, creditApplied, surplusCreditApplied: applied - creditApplied, surplusExcess: excess },
      };
    };

    function obtain(id, qty, ancestors, forced) {
      const node = nodes[id] ?? { id, en: `#${id}`, zh: '', cls: 'other', recipes: [], tradable: false };
      const inCycle = ancestors.has(id);
      const override = decisions[id];
      const memoKey = inCycle ? null : `${id}|${qty}|${override ? JSON.stringify(override) : ''}|${forced ? `${forced.kind}:${forced.recipe ?? ''}` : ''}`;
      if (memoKey && memo.has(memoKey)) return memo.get(memoKey);

      const options = [evalBuy(node, qty)];
      if (!inCycle) {
        node.recipes?.forEach((recipe, index) => {
          if (override?.kind === 'make' && override.recipe != null && override.recipe !== index) return;
          options.push(evalRecipe(node, recipe, index, qty, ancestors));
        });
        // 矿物类产物：除了购买，还可以由原料提炼（用量在整棵树的层面统一规划）
        const family = familyOf(id);
        if (family) {
          const unit = unitFor(id);
          if (unit != null) options.push({ kind: 'refine', family, unit, cost: qty * unit, available: true, children: [], own: 0 });
        }
        for (const srcId of sourcesOf[id] ?? []) {
          if (entries[srcId]?.k !== 'unrefined') continue;
          if (override?.kind === 'refine' && override.src != null && override.src !== srcId) continue;
          options.push(evalUnrefined(node, srcId, qty, ancestors));
        }
      }

      const usable = options.filter((o) => o.available && Number.isFinite(o.cost));
      // “未精炼中间物”路线很少使用，且是否划算取决于其提炼率，默认不参与自动选择
      const autoUsable = S.allowUnrefined ? usable : usable.filter((o) => !o.manual);
      const cheapest = (list) => list.reduce((best, o) => (o.cost < best.cost ? o : best), list[0]);
      const matches = (o, d) => o.kind === d.kind && (d.recipe == null || o.recipe === d.recipe) && (d.src == null || o.src === d.src);
      const refineOption = autoUsable.find((o) => o.kind === 'refine' && o.family);
      const buyOption = autoUsable.find((o) => o.kind === 'buy');
      const family = familyOf(id);
      let chosen = null;
      let fallback = false;
      // 根节点就是要生产的成品：有配方就生产；矿物类产物没有配方，按其来源设置展示。
      // 成品本身也可以被指定为“购买”（直接看市场价），这是唯一能覆盖根节点的选择。
      if (forced && override?.kind !== 'buy') {
        if (family) chosen = refineDecision(family) === 'refine' ? (refineOption ?? buyOption ?? null) : (buyOption ?? refineOption ?? null);
        else chosen = autoUsable.find((o) => matches(o, forced)) ?? cheapest(autoUsable.filter((o) => o.kind !== 'buy')) ?? buyOption ?? null;
      } else if (override && override.kind !== 'auto') {
        chosen = usable.find((o) => matches(o, override)) ?? null;
        if (!chosen) fallback = true;
      }
      if (!chosen && !forced) {
        if (family && refineDecision(family) === 'refine') chosen = refineOption ?? buyOption ?? null;
        else if (family && refineDecision(family) === 'buy') chosen = buyOption ?? null;
        else {
          const make = autoUsable.filter((o) => o.kind !== 'buy');
          if (override?.kind !== 'auto' && S.mode === 'buy') chosen = buyOption ?? (make.length ? cheapest(make) : null);
          else if (override?.kind !== 'auto' && S.mode === 'make') chosen = make.length ? cheapest(make) : buyOption ?? null;
          else chosen = autoUsable.length ? cheapest(autoUsable) : null;
        }
      }
      if (!chosen) {
        chosen = { kind: 'none', available: false, cost: 0, children: [], own: 0 };
      }
      const result = {
        id,
        en: node.en,
        zh: node.zh,
        cls: node.cls,
        qty,
        kind: chosen.kind,
        /** 所属的提炼类别（普通矿石 / 冰矿 / 卫星矿石），与当前是购买还是提炼无关 */
        family,
        /** 当前是否由该类别的原料提炼获得 */
        viaFamily: chosen.kind === 'refine' && !!chosen.family,
        k: chosen.k ?? null,
        recipe: chosen.recipe ?? null,
        src: chosen.src ?? null,
        /** 行星原料折算所用的一级行星产物，及其市价是否缺失 */
        p1: chosen.p1 ?? null,
        noPrice: !!chosen.noPrice,
        options,
        detail: chosen.detail ?? (chosen.kind === 'refine' && chosen.family ? { activity: 'family' } : null),
        children: chosen.children ?? [],
        /** 余料盈余：抵扣超过本工序成本的部分（单独计入利润，不抵成负成本） */
        excess: chosen.excess ?? 0,
        // own = 该节点自身产生的费用（不含子节点）；购买节点的自身费用就是它的采购成本
        own: chosen.kind === 'buy' ? chosen.cost : (chosen.own ?? 0),
        unitCost: chosen.available ? chosen.cost / qty : 0,
        cost: chosen.cost,
        fallback,
      };
      if (memoKey) memo.set(memoKey, result);
      return result;
    }

    const roots = products.map((p) => obtain(Number(p.id), Math.max(1e-9, Number(p.qty) || 1), new Set(), { kind: 'make' }));
    // 虚拟的根节点把各成品连成一片森林，汇总时只需遍历这一棵树
    const root = { id: null, kind: 'plan', children: roots, own: 0, cost: 0 };
    // 矿物类产物的总需求：used 是工艺树里实际由提炼获得的，all 是全部（含按市价购买的）。
    // 两者都统计，这样即使当前选择购买，也能给出“若自行提炼需要多少原料、成本如何”的参考方案。
    const demands = {};
    for (const family of FAMILY_KEYS) demands[family] = { used: new Map(), all: new Map() };
    for (const product of roots) {
      walk(product, (n) => {
      if (!n.family) return;
      const d = demands[n.family];
      d.all.set(n.id, (d.all.get(n.id) ?? 0) + n.qty);
      if (n.viaFamily) d.used.set(n.id, (d.used.get(n.id) ?? 0) + n.qty);
      });
    }
    return { root, roots, demands };
  }

  // ---- 阶段二：规划提炼 ---------------------------------------------------------------
  function planAll(demands) {
    const plans = {};
    for (const family of FAMILY_KEYS) {
      // 实际用到提炼时按实际用量规划；否则按全部需求规划，仅作参考
      const demand = demands[family].used.size ? demands[family].used : demands[family].all;
      if (!demand.size) continue;
      const plan = planRefining({
        family,
        demands: demand,
        sourcesOf,
        entries,
        yieldFraction: familyYield,
        batchCost,
        sellValue,
        pinned: S.oreChoice,
        // 与成本计算同一口径：按比例折算时批数可以是小数，这样比较“提炼还是购买”才公平
        scaled: S.batchMode === 'scaled',
        volumeOf: input.volumeOf ?? null,
        // 成交量上限内买不够矿石时，缺口按“购买”方式的单价直接补足
        purchaseCost: buyUnit,
        // 成交量约束的阈值（采购天数上限、低成交天数等），见 rules.js 的 volumeLimits
        volumeConstraint: S.volumeConstraint,
      });
      plan.informational = !demands[family].used.size; // 仅作参考：工艺树里这类产物当前都是购买的
      // 旧启发式方案的产物没有这两个字段（它的需求总是全部满足）
      for (const m of plan.materials) {
        m.shortfall ??= 0;
        m.refined ??= m.demand;
      }
      for (const id of plan.unrefinable) state.unit.delete(id); // 没有可购买的原料：这种产物只能购买
      let rawSurplus = 0;
      if (S.creditByproducts) for (const m of plan.materials) rawSurplus += m.surplus * (sellValue(m.id, m.surplus) ?? 0);
      // 提炼盈余最多把原料成本抵到 0，超出部分记为余料盈余
      const appliedSurplus = Math.min(rawSurplus, Math.max(0, plan.oreCost));
      plan.surplusCredit = appliedSurplus;
      plan.surplusExcess = rawSurplus - appliedSurplus;
      plan.netCost = plan.oreCost - appliedSurplus;
      // 缺口：成交量上限内买不够矿石、改为直接购买的部分，按采购单价计入；
      // 买不到的缺口（unmet）没有成本可计，只在汇总时提示
      const boughtUnit = (m) => (m.shortfall > 0 && buyUnit(m.id) > 0 ? buyUnit(m.id) : null);
      plan.purchaseCost = plan.materials.reduce((sum, m) => sum + m.shortfall * (boughtUnit(m) ?? 0), 0);
      plan.unmet = plan.materials.filter((m) => m.shortfall > 0 && boughtUnit(m) == null).map((m) => ({ id: m.id, qty: m.shortfall }));
      // 把提炼净成本按市价占比分摊到各种产物的提炼部分，得到提炼部分的单位成本（refineUnit）；
      // 再按数量占比混入缺口的直接购买，得到综合单位成本
      // 权重是“提炼部分 × 市价”。采购那一侧没有挂单的产物改用另一侧的价格，否则权重为 0、提炼成本被算成 0
      const weights = new Map(plan.materials.map((m) => [m.id, m.refined * (buyUnit(m.id) ?? price(m.id, 'buy') ?? price(m.id, 'sell') ?? 0)]));
      const weightSum = [...weights.values()].reduce((a, b) => a + b, 0);
      const refinedSum = plan.materials.reduce((sum, m) => sum + m.refined, 0);
      for (const m of plan.materials) {
        const share = weightSum > 0 ? weights.get(m.id) / weightSum : refinedSum > 0 ? m.refined / refinedSum : 1 / plan.materials.length;
        const refineCost = plan.netCost * share;
        m.refineUnit = m.refined > 0 ? refineCost / m.refined : 0;
        m.unit = (refineCost + m.shortfall * (boughtUnit(m) ?? 0)) / m.demand;
        state.unit.set(m.id, m.unit);
      }
      // 与“全部直接购买”比较；提炼不了的产物在两种方案里都按购买计，缺口按采购单价计入提炼一方
      const buyTotals = { cost: 0, known: true };
      const refineTotals = { cost: plan.netCost + plan.purchaseCost, known: plan.unmet.length === 0 };
      const add = (totals, id, qty) => {
        const unit = buyUnit(id);
        if (unit == null) totals.known = false;
        else totals.cost += unit * qty;
      };
      for (const [id, qty] of demand) add(buyTotals, id, qty);
      for (const id of plan.unrefinable) add(refineTotals, id, demand.get(id));
      plan.buyCost = buyTotals.known ? buyTotals.cost : null;
      plan.totalCost = refineTotals.known ? refineTotals.cost : null;
      plan.cheaper = plan.buyCost != null && plan.totalCost != null ? plan.totalCost < plan.buyCost : null;
      // 自动择优按整类比较：提炼的总成本不高于直接购买才选用提炼
      if ((S.refineSource[family] ?? 'buy') === 'auto') {
        state.familyRefine[family] = plan.materials.length > 0 && (plan.cheaper ?? plan.buyCost == null);
      }
      plans[family] = plan;
    }
    return plans;
  }

  let tree = null;
  let plans = {};
  let stable = false;
  for (let pass = 0; pass < MAX_PASSES && !stable; pass++) {
    const previousUnits = new Map(state.unit);
    const previousChoice = { ...state.familyRefine };
    tree = expand();
    plans = planAll(tree.demands);
    let unchanged = Object.keys(previousChoice).length === Object.keys(state.familyRefine).length && Object.entries(previousChoice).every(([key, value]) => state.familyRefine[key] === value);
    for (const [id, unit] of state.unit) {
      const before = previousUnits.get(id);
      if (before === unit) continue;
      if (before == null || unit == null || Math.abs(before - unit) > UNIT_TOLERANCE * Math.max(1, Math.abs(unit))) unchanged = false;
    }
    for (const id of previousUnits.keys()) if (!state.unit.has(id)) unchanged = false;
    stable = unchanged && pass > 0;
  }

  // ---- 汇总 -----------------------------------------------------------------------
  const root = tree.root;
  const taskList = collectTasks(tree.roots, nodes);
  const materialRoutes = collectMaterialRoutes(tree.roots, nodes, { batchMode: S.batchMode, decryptors });
  const totals = { purchases: 0, refine: 0, fees: 0, bpc: 0, piTax: 0, credits: 0, excess: 0, jobSeconds: 0, jobs: 0 };
  /** 发明（T2 蓝图）的明细：每个需要发明的节点一条，供成本构成页列出数据核心/解码器等材料 */
  const invention = [];
  const purchases = new Map();
  const finalUnit = new Map();
  for (const plan of Object.values(plans)) for (const m of plan.materials) finalUnit.set(m.id, m.unit);
  const addPurchase = (id, qty, unit, cls) => {
    const unitVolume = volumeOf(id);
    const entry = purchases.get(id) ?? {
      id,
      en: nodes[id]?.en ?? entries[id]?.n ?? `#${id}`,
      zh: nodes[id]?.zh ?? entries[id]?.z ?? '',
      cls: cls ?? nodes[id]?.cls ?? 'other',
      qty: 0,
      cost: 0,
      unitVolume,
      volume: 0,
    };
    entry.qty += qty;
    entry.cost += qty * unit;
    entry.volume += qty * unitVolume;
    purchases.set(id, entry);
  };
  /** 提炼缺口里直接购买的部分：挂在提炼节点下的购买子节点。数量、单价、成本在创建时写好，汇总时按普通购买节点处理。 */
  const shortfallBuyNode = (n, qty, unit) => ({
    id: n.id,
    en: n.en,
    zh: n.zh,
    cls: n.cls,
    qty,
    kind: 'buy',
    k: null,
    recipe: null,
    src: null,
    family: null,
    viaFamily: false,
    p1: null,
    noPrice: false,
    options: [],
    detail: { shortfall: true },
    children: [],
    excess: 0,
    own: qty * unit,
    unitCost: unit,
    cost: qty * unit,
    fallback: false,
  });
  // 提炼缺口里直接购买的部分：按占比拆到工艺树中各处对这种产物的需求上
  const boughtParts = new Map(); // 产物 id -> { share, unit }
  for (const plan of Object.values(plans)) {
    for (const m of plan.materials) {
      const unit = m.shortfall > 0 && buyUnit(m.id) > 0 ? buyUnit(m.id) : null;
      if (unit != null) boughtParts.set(m.id, { share: m.shortfall / m.demand, unit });
    }
  }
  // 汇总之前，先按先序遍历把提炼节点结算好（用最终规划的综合单价），并把直接购买的部分挂成购买子节点；
  // 之后的汇总遍历里，子节点和普通购买节点走同一套统计。
  // 同一个矿物节点对象可能被多处共用：每次访问都整体替换一次子节点，先序遍历随后也会访问到新挂的子节点，
  // 所以每处需求恰好各算一次
  for (const productRoot of tree.roots) {
    walk(productRoot, (n) => {
      if (!(n.viaFamily && finalUnit.has(n.id))) return;
      const part = boughtParts.get(n.id);
      const boughtQty = part ? n.qty * part.share : 0;
      n.own = n.qty * finalUnit.get(n.id) - boughtQty * (part?.unit ?? 0);
      n.children = part ? [shortfallBuyNode(n, boughtQty, part.unit)] : [];
    });
  }
  // 工艺树里实际用到提炼的类别；其余类别的提炼方案仅供参考，不计入采购清单
  const usedFamilies = new Set();
  walkPost(root, (n) => {
    n.cost = n.children.reduce((sum, c) => sum + c.cost, 0) + n.own;
    if (n.cost < 0) {
      // 兜底：子节点成本在收敛后变小时，抵扣也不能让成本变成负数，超出部分并入余料盈余
      n.excess = (n.excess ?? 0) - n.cost;
      n.cost = 0;
    }
    n.unitCost = n.qty > 0 ? n.cost / n.qty : 0;
    if (n.excess > 0) totals.excess += n.excess;
    if (n.kind === 'buy') {
      totals.purchases += n.cost;
      addPurchase(n.id, n.qty, n.unitCost);
      // 行星原料按一级行星产物的市价折算，缺的是后者
      if (n.cls === 'pi0' && n.noPrice && n.p1) missing.add(n.p1);
    } else if (n.kind === 'refine') {
      if (n.viaFamily) {
        totals.refine += n.own; // 只算提炼部分；缺口直接购买的部分已作为购买子节点计入外购物料
        usedFamilies.add(n.family);
      } else {
        totals.credits += n.own;
      }
    } else if (n.kind === 'none') {
      missing.add(n.id);
    } else if (n.kind === 'make') {
      totals.fees += n.detail.fee ?? 0;
      totals.piTax += n.detail.piTax ?? 0;
      totals.credits -= n.detail.surplusCreditApplied ?? n.detail.surplusCredit ?? 0;
      totals.jobSeconds += n.detail.timeSec ?? 0;
      totals.jobs += 1;
      const bpc = n.detail.bpc;
      if (bpc?.total) {
        totals.bpc += bpc.total;
        // 一张蓝图副本（bpc.runs 个 run）需要 bpc.bpcs 张副本向上取整；每张副本的期望尝试次数为 bpc.attempts
        const bpcs = Math.max(1, bpc.bpcs ?? Math.ceil(bpc.count / bpc.runs - 1e-9));
        const datacores = bpc.datacores.map((d) => {
          const qty = d.qty * bpcs;
          if (d.unit) addPurchase(d.id, qty, d.unit, 'datacore');
          else missing.add(d.id);
          return { id: d.id, zh: nodes[d.id]?.zh ?? '', en: nodes[d.id]?.en ?? `#${d.id}`, qtyPerCopy: d.qty, totalQty: qty, unit: d.unit, costPerCopy: d.cost, totalCost: d.cost * bpcs };
        });
        let decryptor = null;
        if (bpc.decryptor != null) {
          const dec = decryptors.find((d) => d.id === bpc.decryptor) ?? null;
          const unit = buyUnit(bpc.decryptor);
          const qtyPerCopy = bpc.attempts;
          const totalQty = qtyPerCopy * bpcs;
          if (unit) addPurchase(bpc.decryptor, totalQty, unit, 'decryptor');
          else missing.add(bpc.decryptor);
          decryptor = {
            id: bpc.decryptor,
            zh: dec?.zh ?? dec?.name ?? '',
            en: dec?.en ?? dec?.name ?? `#${bpc.decryptor}`,
            qtyPerCopy,
            totalQty,
            unit: unit ?? 0,
            costPerCopy: bpc.decryptorCost,
            totalCost: bpc.decryptorCost * bpcs,
          };
        }
        const perCopyCost = bpc.copyFee + bpc.inventionFee + bpc.datacores.reduce((sum, d) => sum + d.cost, 0) + bpc.decryptorCost;
        invention.push({
          productId: n.id,
          zh: n.zh,
          en: n.en,
          recipeBp: n.detail.bp,
          copies: bpcs,
          runsPerCopy: bpc.runs,
          totalRuns: bpc.count,
          probability: bpc.probability,
          attempts: bpc.attempts,
          copyFeePerCopy: bpc.copyFee,
          inventionFeePerCopy: bpc.inventionFee,
          perCopyCost,
          totalCost: bpc.total,
          datacores,
          decryptor,
        });
      }
    }
  });
  // 提炼用的原料也计入采购清单；提炼盈余同样按买一价抵扣
  for (const plan of Object.values(plans)) {
    if (!usedFamilies.has(plan.family)) continue;
    for (const ore of plan.ores) {
      const unit = purchaseUnitPrice(ore.srcId, ore.units);
      if (unit == null) missing.add(ore.srcId);
      addPurchase(ore.srcId, ore.units, unit ?? 0, entries[ore.srcId]?.k === 'ice' ? 'ice_ore' : entries[ore.srcId]?.k === 'moon' ? 'moon_ore' : 'ore');
    }
    // 买不到、成交量上限内买不够矿石提炼的缺口：没有成本可计，按“没有市场挂单”提示
    for (const item of plan.unmet ?? []) missing.add(item.id);
    totals.excess += plan.surplusExcess ?? 0;
  }
  const brokerRate = S.saleMode === 'order' ? brokerFeeRate(skills) : 0;
  // 余料盈余：各成品子树的节点封顶超出部分 + 实际用到的提炼方案里分摊到各成品的部分（按提炼成本占比）
  const productNodeExcess = tree.roots.map((productRoot) => {
    let sum = 0;
    walkPost(productRoot, (n) => {
      if (n.excess > 0) sum += n.excess;
    });
    return sum;
  });
  const refinedCosts = tree.roots.map((productRoot) => {
    let sum = 0;
    walkPost(productRoot, (n) => {
      if (n.kind === 'refine' && n.viaFamily) sum += n.own; // 只按提炼部分分摊，不含缺口直接购买的部分
    });
    return sum;
  });
  const refinedTotal = refinedCosts.reduce((sum, value) => sum + value, 0);
  const familyExcess = [...usedFamilies].reduce((sum, family) => sum + (plans[family]?.surplusExcess ?? 0), 0);
  const productSummaries = tree.roots.map((productRoot, index) => {
    const { id, qty } = products[index];
    const unit = price(Number(id), S.saleMode === 'instant' ? 'buy' : 'sell');
    if (unit == null) missing.add(Number(id));
    const gross = (unit ?? 0) * Number(qty);
    const sale = { unit, gross, broker: gross * brokerRate, tax: gross * salesTax, net: gross * (1 - brokerRate - salesTax) };
    const familyShare = refinedTotal > 0 ? (familyExcess * refinedCosts[index]) / refinedTotal : index === 0 ? familyExcess : 0;
    const excess = productNodeExcess[index] + familyShare;
    const totalCost = productRoot.cost;
    const profit = sale.net - totalCost + excess;
    const breakdown = costBreakdown(productRoot);
    breakdown.excess = excess;
    const unitVolume = volumeOf(Number(id));
    const totalVolume = unitVolume * Number(qty);
    return {
      id: Number(id), qty: Number(qty), root: productRoot, totalCost, unitCost: totalCost / Number(qty), excess,
      unitVolume, totalVolume, profitPerVolume: totalVolume > 0 ? profit / totalVolume : null, sale, profit,
      margin: sale.net > 0 ? profit / sale.net : 0, roi: totalCost > 0 ? profit / totalCost : 0, marketUnit: price(Number(id), 'sell'),
      breakdown,
    };
  });
  const sale = productSummaries.reduce((acc, p) => ({ unit: null, gross: acc.gross + p.sale.gross, broker: acc.broker + p.sale.broker, tax: acc.tax + p.sale.tax, net: acc.net + p.sale.net }), { unit: null, gross: 0, broker: 0, tax: 0, net: 0 });
  const single = productSummaries.length === 1 ? productSummaries[0] : null;
  if (single) sale.unit = single.sale.unit; // 只有一个成品时，合计就是它自己
  const totalCost = productSummaries.reduce((sum, p) => sum + p.totalCost, 0);
  const totalVolume = productSummaries.reduce((sum, p) => sum + p.totalVolume, 0);
  const excess = totals.excess;
  const profit = sale.net - totalCost + excess;
  const rawGroups = new Map();
  for (const p of purchases.values()) {
    const group = rawGroups.get(p.cls) ?? { cls: p.cls, label: CLASS_LABELS[p.cls] ?? p.cls, items: [], cost: 0, volume: 0 };
    group.items.push(p);
    group.cost += p.cost;
    group.volume += p.volume;
    rawGroups.set(p.cls, group);
  }
  for (const group of rawGroups.values()) group.items.sort((a, b) => b.cost - a.cost);

  return {
    root: tree.roots[0],
    /** 各成品各自的成本与收益；多个成品时 summary 里是合计 */
    products: productSummaries,
    /** 需要排程的任务（已按物品合并，含拷贝与发明） */
    tasks: taskList.tasks,
    droppedEdges: taskList.droppedEdges,
    summary: {
      productId: single?.id ?? null,
      qty: single?.qty ?? null,
      totalCost,
      unitCost: single ? single.unitCost : null,
      /** 成品体积（m³）：全部成品的合计与单件（只有一个成品时） */
      totalVolume,
      unitVolume: single ? single.unitVolume : null,
      /** 单位体积利润（ISK/m³）：利润 ÷ 成品总体积 */
      profitPerVolume: totalVolume > 0 ? profit / totalVolume : null,
      /** 采购走挂单收购（买一价）时的经纪人费率；按卖一价立即买入时为 0 */
      purchaseBrokerRate,
      /** 余料盈余：抵扣超过成本的部分（不计入成本，但计入利润） */
      excess,
      sale,
      profit,
      margin: sale.net > 0 ? profit / sale.net : 0,
      roi: totalCost > 0 ? profit / totalCost : 0,
      // 成品全部是购买来的（没有任何工序）时没有工时可言，这个指标不适用
      profitPerJobHour: totals.jobSeconds > 0 ? profit / (totals.jobSeconds / 3600) : null,
      jobHours: totals.jobSeconds / 3600,
      jobSeconds: totals.jobSeconds,
      breakdown: { ...totals, credits: -totals.credits + 0 }, // “+ 0” 去掉 -0
      marketUnit: single ? single.marketUnit : null,
    },
    purchases: [...purchases.values()].sort((a, b) => b.cost - a.cost),
    rawGroups: [...rawGroups.values()].sort((a, b) => b.cost - a.cost),
    refinePlans: plans,
    refineYield: familyYield,
    invention,
    /** 自产的行星开发产物（四级→一级），每级含需求数量、周期、含下级成本与小计；另含成品直接使用的行星材料与 P0 需求 */
    planetary: summarizePlanetary(tree.roots, nodes),
    /** 自制的中间产物（反应产物、制造的组件等），按“物品 + 配方”合并，含下游用途 */
    intermediates: summarizeIntermediates(tree.roots, nodes, buyUnit),
    /** 当前方案选中的获取路线（物品 id → 路线），供按库存逐级抵扣物料缺口 */
    materialRoutes,
    missing: [...missing].filter((id) => id != null && buyUnit(id) == null),
    settings: S,
    /** 供界面复用的估值函数，保证与计算口径一致 */
    helpers: { buyUnit, sellValue, batchCost, volumeOf: input.volumeOf ?? null },
  };
}
