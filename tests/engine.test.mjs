import assert from 'node:assert/strict';
import test from 'node:test';
import { calculate } from '../web/engine.js';
import { brokerFeeRate, defaultSettings, robustPrice, salesTaxRate } from '../web/rules.js';

// ---- 测试用的合成数据与辅助函数 -----------------------------------------------------

const TRIT = 2; // 最基础的矿物
const DATACORE_A = 5;
const DATACORE_B = 6;

const item = (id, extra = {}) => ({ id, en: `Item ${id}`, zh: `物品 ${id}`, cls: 'other', tradable: true, cat: 7, grp: 1, recipes: [], ...extra });
const manufacture = (mats, extra = {}) => ({ k: 'manufacture', bp: 9000, out: 1, time: 600, mats, skills: [], maxRuns: 100, tech: 1, bpo: true, ...extra });
const reaction = (mats, extra = {}) => ({ k: 'reaction', bp: 8000, out: 200, time: 10800, mats, skills: [], maxRuns: 1000, tech: 0, bpo: true, ...extra });

/** prices: id -> { sell, buy, sellP5?, buyP95? } */
function run({ nodes, prices, adjusted = {}, settings, decisions, reprocess, structures, rigs, decryptors, products, volumeOf }) {
  return calculate({
    productId: settings.productId,
    products,
    nodes,
    reprocess: reprocess ?? { sources: {}, entries: {} },
    structures: structures ?? [],
    rigs: rigs ?? [],
    filters: {},
    decryptors: decryptors ?? [],
    priceOf: (id, side) => prices[id]?.[side] ?? null,
    robustPriceOf: (id, side) => robustPrice(prices[id], side),
    adjustedOf: (id) => adjusted[id] ?? null,
    volumeOf: volumeOf ?? null,
    settings,
    decisions,
  });
}

const TAX = salesTaxRate({ accounting: 5 });
const NET = (price) => price * (1 - TAX); // 立即出售的净收入
const near = (actual, expected, tolerance = 1e-6) => assert.ok(Math.abs(actual - expected) <= tolerance * Math.max(1, Math.abs(expected)), `${actual} ≈ ${expected}`);

/** 一个最简单的成品：100 个物品 2 制造 1 个成品。 */
const SIMPLE = {
  nodes: { 1: item(1, { recipes: [manufacture([[TRIT, 100]])] }), 2: item(TRIT) },
  prices: { 1: { sell: 20, buy: 18 }, 2: { sell: 10, buy: 8 } },
  adjusted: { 2: 10 },
};

test('购买中间品：成本 = 材料（含 ME 取整）+ 安装费，利润 = 净售价 − 成本', () => {
  const result = run({ ...SIMPLE, settings: { productId: 1, qty: 1, mode: 'buy' } });
  const s = result.summary;
  // ME 10：1 个 run 需要 max(1, ceil(100 × 0.9)) = 90 个，每个 10
  assert.equal(result.root.children[0].qty, 90);
  assert.equal(result.root.children[0].kind, 'buy');
  near(result.root.detail.fee, 1000 * (0.0025 + 0.04)); // EIV 按 ME0 的 100 个算
  near(s.breakdown.purchases, 900);
  near(s.totalCost, 900 + 42.5);
  near(s.sale.net, 20 * (1 - 0.015 - TAX));
  near(s.profit, s.sale.net - s.totalCost);
});

test('星系成本指数、建筑加成、改装件、安等都会反映到材料用量与安装费上', () => {
  const structures = [{ id: 35825, en: 'Raitaru', zh: '', mods: [
    { a: 'manufacturing', x: 'material', v: 0.99, f: null },
    { a: 'manufacturing', x: 'time', v: 0.85, f: null },
    { a: 'manufacturing', x: 'cost', v: 0.97, f: null },
  ] }];
  const rigs = [{ id: 1, tier: 2, size: 'M', mods: [{ a: 'manufacturing', x: 'material', v: -2.4, f: null }, { a: 'manufacturing', x: 'time', v: -24, f: null }] }];
  const result = run({
    ...SIMPLE,
    structures,
    rigs,
    settings: { productId: 1, qty: 1, mode: 'buy', facility: { id: 35825, rig: 2, security: 'ls', tax: 0.0025, alpha: false }, costIndex: { manufacturing: 0.1, reaction: 0, invention: 0, copying: 0 } },
  });
  // 低安改装件 ×1.9：材料乘数 0.9 × 0.99 × (1 − 0.024 × 1.9)
  near(result.root.detail.materialMultiplier, 0.9 * 0.99 * (1 - 0.024 * 1.9));
  assert.equal(result.root.children[0].qty, Math.ceil(100 * 0.9 * 0.99 * (1 - 0.024 * 1.9) - 1e-9));
  near(result.root.detail.fee, 1000 * (0.1 * 0.97 + 0.0025 + 0.04));
  // 时间：TE 20% × 建筑 0.85 × 改装件 (1 − 0.24 × 1.9) × 工业理论 / 高级工业理论
  near(result.root.detail.timeSec, 600 * 0.8 * 0.85 * (1 - 0.24 * 1.9) * 0.8 * 0.85);
  // Alpha 克隆多交 0.25%
  const alpha = run({ ...SIMPLE, settings: { productId: 1, qty: 1, mode: 'buy', facility: { alpha: true } } });
  near(alpha.root.detail.fee, 1000 * (0.0025 + 0.04 + 0.0025));
});

test('按比例折算：中间产物需要多少算多少，不产生余量，单件成本与产量无关', () => {
  // 成品需要 1 个中间产物；中间产物 1 run 产出 200 个，每 run 用 100 个物品 2
  const nodes = {
    1: item(1, { recipes: [manufacture([[3, 1]])] }),
    3: item(3, { recipes: [manufacture([[TRIT, 100]], { out: 200 })] }),
    2: item(TRIT),
  };
  const prices = { 1: { sell: 5000, buy: 4500 }, 3: { sell: 10, buy: 8 }, 2: { sell: 10, buy: 8 } };
  const one = run({ nodes, prices, adjusted: { 2: 10 }, settings: { productId: 1, qty: 1, mode: 'make' } });
  const many = run({ nodes, prices, adjusted: { 2: 10 }, settings: { productId: 1, qty: 1000, mode: 'make' } });
  const intermediate = one.root.children[0];
  assert.equal(intermediate.kind, 'make');
  assert.equal(intermediate.detail.scaled, true);
  assert.equal(intermediate.detail.runs, 1 / 200); // 0.005 run
  assert.equal(intermediate.children[0].qty, 0.005 * 100 * 0.9); // 0.45 个物品 2
  near(intermediate.detail.fee, (0.005 * 1000) * 0.0425);
  near(one.summary.unitCost, many.summary.unitCost); // 与产量无关
  // 中间产物 0.45 × 10 + 安装费 0.2125 = 4.7125；成品安装费 = 10 × 4.25% = 0.425
  near(one.summary.unitCost, 4.7125 + 0.425);
  assert.equal(one.summary.breakdown.credits, 0);

  // 按整批计算：中间产物跑满 1 run，多出来的 199 个按买一价抵扣
  const exact = run({ nodes, prices, adjusted: { 2: 10 }, settings: { productId: 1, qty: 1, mode: 'make', batchMode: 'exact' } });
  const batch = exact.root.children[0];
  assert.equal(batch.detail.scaled, false);
  assert.equal(batch.detail.runs, 1);
  assert.equal(batch.children[0].qty, 90);
  near(batch.detail.surplusCredit, 199 * NET(8));
  // 关掉余量抵扣后，整批的成本全部由这 1 个成品承担
  const noCredit = run({ nodes, prices, adjusted: { 2: 10 }, settings: { productId: 1, qty: 1, mode: 'make', batchMode: 'exact', creditSurplus: false } });
  near(noCredit.root.children[0].cost, 90 * 10 + 1000 * 0.0425);
});

test('余量按 5% 分位买价估值，而不是被一两单位的高价买单抬高', () => {
  // 成品 1 run 产出 100 个，只做 1 个：99 个余量
  const nodes = { 1: item(1, { recipes: [manufacture([[TRIT, 100]], { out: 100 })] }), 2: item(TRIT) };
  const prices = { 1: { sell: 50, buy: 45, buyP95: 30 }, 2: { sell: 0.01, buy: 0.01 } };
  const result = run({ nodes, prices, adjusted: { 2: 0.01 }, settings: { productId: 1, qty: 1, mode: 'make', saleMode: 'instant' } });
  near(result.root.detail.surplusCredit, 99 * NET(30));
  near(result.summary.sale.unit, 45); // 只卖 1 个，按最高买价
});

test('成品立即出售：按买一价固定计价，不随数量或挂单量变化', () => {
  const nodes = { 1: item(1, { recipes: [manufacture([[TRIT, 1]], { out: 1 })] }), 2: item(TRIT) };
  const prices = { 1: { sell: 50, buy: 45, buyVol: 1000, buyWavg: 20 }, 2: { sell: 1, buy: 1 } };
  const result = run({ nodes, prices, adjusted: { 2: 1 }, settings: { productId: 1, qty: 1000, mode: 'make', saleMode: 'instant' } });
  near(result.summary.sale.unit, 45);
});

test('T2：发明成本摊到每个 run，单个任务不超过一张蓝图副本的 run 数', () => {
  const inv = { from: 10, runs: 10, prob: 0.34, t: 7800, m: [[DATACORE_A, 1], [DATACORE_B, 1]], s: [], t1: { p: 11, m: [[TRIT, 100]] } };
  const nodes = { 1: item(1, { recipes: [manufacture([[TRIT, 1000]], { tech: 2, bpo: false, inv })] }), 2: item(TRIT), 5: item(DATACORE_A), 6: item(DATACORE_B) };
  const prices = { 1: { sell: 5e6, buy: 4.8e6 }, 2: { sell: 10, buy: 8 }, 5: { sell: 100000, buy: 90000 }, 6: { sell: 50000, buy: 45000 } };
  const result = run({ nodes, prices, adjusted: { 2: 10 }, settings: { productId: 1, qty: 25, mode: 'buy' } });
  const root = result.root;
  assert.equal(root.detail.runs, 25);
  assert.equal(root.detail.jobs, 3); // 10 + 10 + 5
  assert.equal(root.detail.me, 2);
  assert.equal(root.children[0].qty, 25 * 980); // ME 2：每个 run ceil(1000 × 0.98) = 980
  const bpc = root.detail.bpc;
  const probability = 0.34 * (1 + 10 / 30 + 5 / 40);
  const attempts = 1 / probability;
  near(bpc.probability, probability);
  near(bpc.copyFee, 0.02 * 1000 * 0.0425);
  near(bpc.inventionFee, 0.02 * 10 * (1000 * 10) * 0.0425);
  near(bpc.perRun, (bpc.copyFee + bpc.inventionFee + attempts * 150000) / 10);
  near(bpc.total, bpc.perRun * 25);
  near(result.summary.breakdown.bpc, bpc.total);
  // 数据核心进入采购清单
  const datacores = result.purchases.filter((p) => p.cls === 'datacore');
  assert.equal(datacores.length, 2);
  near(datacores[0].qty + datacores[1].qty, 2 * attempts * 3); // 25 runs 需要 3 张蓝图副本（每张 10 runs）
  // 已有蓝图时不计发明成本
  const free = run({ nodes, prices, adjusted: { 2: 10 }, settings: { productId: 1, qty: 25, mode: 'buy', bpcSource: 'free' } });
  assert.equal(free.summary.breakdown.bpc, 0);
  assert.equal(free.root.detail.jobs, 3);
});

test('T2 发明使用解码器时，解码器与数据核心都列入采购清单和发明明细', () => {
  const inv = { from: 10, runs: 10, prob: 0.34, t: 7800, m: [[DATACORE_A, 1], [DATACORE_B, 1]], s: [], t1: { p: 11, m: [[TRIT, 100]] } };
  const nodes = { 1: item(1, { recipes: [manufacture([[TRIT, 1000]], { tech: 2, bpo: false, inv })] }), 2: item(TRIT), 5: item(DATACORE_A), 6: item(DATACORE_B) };
  const prices = { 1: { sell: 5e6, buy: 4.8e6 }, 2: { sell: 10, buy: 8 }, 5: { sell: 100000, buy: 90000 }, 6: { sell: 50000, buy: 45000 }, 7: { sell: 1000, buy: 900 } };
  const decryptors = [{ id: 7, en: 'Test Decryptor', zh: '测试解码器', probMult: 1.2, me: 2, te: 4, runs: 2 }];
  const result = run({ nodes, prices, adjusted: { 2: 10 }, decryptors, settings: { productId: 1, qty: 25, mode: 'buy', decryptor: 7 } });
  const bpc = result.root.detail.bpc;
  assert.equal(bpc.decryptor, 7);
  assert.equal(bpc.runs, 12); // 10 + 解码器 2
  assert.equal(bpc.bpcs, 3); // ceil(25 / 12)
  assert.ok(bpc.decryptorCost > 0);
  const dec = result.purchases.find((p) => p.cls === 'decryptor');
  assert.ok(dec, '解码器应列入外购物料');
  near(dec.qty, bpc.attempts * bpc.bpcs);
  near(dec.cost, bpc.attempts * bpc.bpcs * 1000);
  assert.equal(result.invention.length, 1);
  assert.equal(result.invention[0].decryptor.id, 7);
  assert.equal(result.invention[0].datacores.length, 2);
  assert.equal(result.invention[0].copies, 3);
});

/** 提炼成交量相关的测试共用：矿石 21 每批 100 单位、产 400 个矿物 20（默认技能下每批 278 个）。 */
const ORE_REPROCESS = { sources: { 20: [21] }, entries: { 21: { b: 100, k: 'ore', m: [[20, 400]], n: 'Compressed Ore', z: '高密度矿石' } } };
const ORE_NODES = (perRun) => ({ 1: item(1, { recipes: [manufacture([[20, perRun]])] }), 20: item(20, { cls: 'mineral' }), 21: item(21, { cls: 'ore' }) });

test('提炼成交量约束由引擎透传：矿石 14 天买不到一批时剔除，缺口全部直接购买', () => {
  const nodes = ORE_NODES(100);
  const prices = { 1: { sell: 100, buy: 90 }, 20: { sell: 1, buy: 0.9 }, 21: { sell: 5, buy: 4.5 } };
  const result = run({
    nodes,
    prices,
    adjusted: { 20: 1 },
    reprocess: ORE_REPROCESS,
    volumeOf: (id) => (id === 21 ? { avg7: 1, avg30: 1 } : null),
    settings: { productId: 1, qty: 1, mode: 'buy', refineSource: { ore: 'refine' }, batchMode: 'exact' },
  });
  const plan = result.refinePlans.ore;
  assert.equal(plan.volumeStatus, 'supplement');
  assert.deepEqual(plan.ores, []); // 不再回退到采购要 100 天的矿石
  assert.ok(plan.excludedOres.some((o) => o.srcId === 21 && o.reason === 'overMax' && o.days === 100));
  assert.equal(plan.materials[0].demand, 90); // ME 10%
  assert.equal(plan.materials[0].shortfall, 90);
  near(plan.purchaseCost, 90); // 按卖一价 1 直接购买
  // 工艺树：矿物节点提炼部分为 0，只挂一个“购买”子节点；外购物料里是矿物而不是矿石
  const mineral = result.root.children[0];
  assert.equal(mineral.kind, 'refine');
  assert.equal(mineral.viaFamily, true);
  assert.equal(mineral.own, 0);
  assert.equal(mineral.children.length, 1);
  assert.equal(mineral.children[0].kind, 'buy');
  assert.equal(mineral.children[0].qty, 90);
  near(mineral.children[0].cost, 90);
  assert.deepEqual(result.purchases.map((p) => [p.id, p.qty]), [[20, 90]]);
  near(result.summary.breakdown.refine, 0);
  near(result.summary.breakdown.purchases, 90);
});

test('提炼缺口：矿石用到 14 天上限，缺口直接购买，工艺树与成本构成都拆开列出', () => {
  // 矿石卖一价 0.2：一批 20 ISK 提炼出 278 个（直接买要 278 ISK），所以用到上限 1 批
  const result = run({
    nodes: ORE_NODES(1000),
    prices: { 1: { sell: 100, buy: 90 }, 20: { sell: 1, buy: 0.9 }, 21: { sell: 0.2, buy: 0.18 } },
    adjusted: { 20: 1, 21: 0.2 },
    reprocess: ORE_REPROCESS,
    volumeOf: () => ({ avg7: 8, avg30: 8 }), // 14 天最多买 112 单位 = 1 批
    settings: { productId: 1, qty: 1, mode: 'buy', refineSource: { ore: 'refine' }, batchMode: 'exact' },
  });
  const plan = result.refinePlans.ore;
  assert.equal(plan.volumeStatus, 'supplement');
  assert.deepEqual(plan.ores.map((o) => [o.srcId, o.batches, o.days]), [[21, 1, 12.5]]);
  // 成品需要 900 个矿物（ME 10%）：提炼出 278 个，缺口 622 个按卖一价 1 直接购买
  const m = plan.materials[0];
  assert.equal(m.demand, 900);
  assert.equal(m.produced, 278);
  assert.equal(m.refined, 278);
  assert.equal(m.shortfall, 622);
  near(plan.oreCost, 20);
  near(plan.purchaseCost, 622);
  // 工艺树：提炼部分留在矿物节点，直接购买的部分是它的购买子节点
  const mineral = result.root.children[0];
  assert.equal(mineral.kind, 'refine');
  assert.equal(mineral.qty, 900);
  assert.equal(mineral.children.length, 1);
  assert.equal(mineral.children[0].kind, 'buy');
  assert.equal(mineral.children[0].qty, 622);
  near(mineral.children[0].cost, 622);
  near(mineral.own, 20);
  near(mineral.cost, 20 + 622);
  near(mineral.unitCost, (20 + 622) / 900);
  // 外购物料同时有矿石（提炼用）和矿物（缺口）
  assert.ok(result.purchases.some((p) => p.id === 21 && p.qty === 100));
  assert.ok(result.purchases.some((p) => p.id === 20 && p.qty === 622));
  near(result.summary.breakdown.refine, 20);
  near(result.summary.breakdown.purchases, 622);
  const b = result.summary.breakdown;
  near(result.summary.totalCost, b.purchases + b.refine + b.fees + b.bpc + b.piTax - b.credits);
  const single = result.products[0];
  near(single.breakdown.refine, 20);
  near(single.breakdown.purchases, 622);
});

test('提炼缺口：矿石比直接购买贵时不买矿石，全部直接购买', () => {
  // 矿石 5 ISK/单位：一批 500 ISK 只提炼出 278 个（直接买 278 ISK）→ 不提炼
  const result = run({
    nodes: ORE_NODES(1000),
    prices: { 1: { sell: 100, buy: 90 }, 20: { sell: 1, buy: 0.9 }, 21: { sell: 5, buy: 4.5 } },
    adjusted: { 20: 1, 21: 5 },
    reprocess: ORE_REPROCESS,
    volumeOf: () => ({ avg7: 8, avg30: 8 }),
    settings: { productId: 1, qty: 1, mode: 'buy', refineSource: { ore: 'refine' }, batchMode: 'exact' },
  });
  const plan = result.refinePlans.ore;
  assert.equal(plan.volumeStatus, 'supplement');
  assert.deepEqual(plan.ores, []);
  assert.equal(plan.materials[0].shortfall, 900);
  near(plan.purchaseCost, 900);
  near(result.summary.breakdown.refine, 0);
  near(result.summary.breakdown.purchases, 900);
});

test('“自动”用新方案的合计（提炼 + 缺口直接购买）与全部购买比较', () => {
  const build = (orePrice) =>
    run({
      nodes: ORE_NODES(1000),
      prices: { 1: { sell: 100, buy: 90 }, 20: { sell: 1, buy: 0.9 }, 21: { sell: orePrice, buy: orePrice * 0.9 } },
      adjusted: { 20: 1, 21: orePrice },
      reprocess: ORE_REPROCESS,
      volumeOf: () => ({ avg7: 8, avg30: 8 }),
      settings: { productId: 1, qty: 1, mode: 'buy', refineSource: { ore: 'auto' }, batchMode: 'exact' },
    });
  // 矿石贵：提炼 278 个要 500，比直接买贵，混合方案就是全部购买（900），不比全部购买便宜 → 整类购买
  const expensive = build(5);
  assert.equal(expensive.refinePlans.ore.volumeStatus, 'supplement');
  assert.equal(expensive.refinePlans.ore.cheaper, false);
  assert.equal(expensive.root.children[0].kind, 'buy');
  assert.equal(expensive.refinePlans.ore.informational, true);
  // 矿石便宜：提炼 + 缺口购买 = 20 + 622 < 900 → 采用提炼方案，缺口仍是直接购买
  const cheap = build(0.2);
  assert.equal(cheap.refinePlans.ore.cheaper, true);
  const mineral = cheap.root.children[0];
  assert.equal(mineral.kind, 'refine');
  assert.equal(mineral.children[0].kind, 'buy');
  near(mineral.children[0].qty, 622);
  near(mineral.own, 20);
});

test('提炼缺口：同一个矿物节点被多个成品共用时，直接购买的部分按各处需求各算一次，不重复', () => {
  // 两个成品各需要 450 个矿物（数量相同，工艺树里共用同一个矿物节点对象）；合计 900 个，矿石只能提炼 278 个
  const nodes = { ...ORE_NODES(500), 2: item(2, { recipes: [manufacture([[20, 500]])] }) };
  const result = run({
    products: [{ id: 1, qty: 1 }, { id: 2, qty: 1 }],
    nodes,
    prices: { 1: { sell: 100, buy: 90 }, 2: { sell: 100, buy: 90 }, 20: { sell: 1, buy: 0.9 }, 21: { sell: 0.2, buy: 0.18 } },
    adjusted: { 20: 1, 21: 0.2 },
    reprocess: ORE_REPROCESS,
    volumeOf: () => ({ avg7: 8, avg30: 8 }),
    settings: { mode: 'buy', refineSource: { ore: 'refine' }, batchMode: 'exact' },
  });
  const plan = result.refinePlans.ore;
  assert.equal(plan.volumeStatus, 'supplement');
  assert.equal(plan.materials[0].demand, 900);
  assert.equal(plan.materials[0].shortfall, 622);
  // 两处的矿物节点是同一个对象，各挂一个购买子节点（311 个）
  const first = result.root.children[0];
  const second = result.products[1].root.children[0];
  assert.equal(first, second);
  assert.equal(first.children.length, 1);
  assert.equal(first.children[0].qty, 311);
  // 外购物料里的矿物 = 311 × 2，提炼部分 = 20；成本构成各项之和等于总成本
  const mineral = result.purchases.find((p) => p.id === 20);
  near(mineral.qty, 622);
  near(result.summary.breakdown.purchases, 622);
  near(result.summary.breakdown.refine, 20);
  const b = result.summary.breakdown;
  near(result.summary.totalCost, b.purchases + b.refine + b.fees + b.bpc + b.piTax - b.credits);
  near(result.summary.totalCost, result.products.reduce((sum, p) => sum + p.totalCost, 0));
});

test('提炼缺口买不到时按“没有市场挂单”提示，这部分不计成本', () => {
  // 默认按卖一价采购：矿物 20 没有卖单 → 买不到，只能把矿石用到 14 天上限
  const result = run({
    nodes: ORE_NODES(1000),
    prices: { 1: { sell: 100, buy: 90 }, 20: { buy: 0.9 }, 21: { sell: 5, buy: 4.5 } },
    adjusted: { 20: 1, 21: 5 },
    reprocess: ORE_REPROCESS,
    volumeOf: () => ({ avg7: 8, avg30: 8 }),
    settings: { productId: 1, qty: 1, mode: 'buy', refineSource: { ore: 'refine' }, batchMode: 'exact' },
  });
  const plan = result.refinePlans.ore;
  assert.equal(plan.volumeStatus, 'supplement');
  assert.deepEqual(plan.unmet, [{ id: 20, qty: 622 }]);
  assert.equal(plan.purchaseCost, 0);
  assert.equal(plan.totalCost, null); // 无法与直接购买比较
  assert.ok(result.missing.includes(20));
  const mineral = result.root.children[0];
  assert.equal(mineral.kind, 'refine');
  assert.equal(mineral.children.length, 0); // 没有购买子节点
  near(mineral.own, 500);
  near(result.summary.breakdown.refine, 500);
  assert.equal(result.purchases.some((p) => p.id === 20), false);
});

test('成交量约束的设置能传到规划器：剔除天数、低成交天数都生效，缺的项用默认值', () => {
  const base = {
    nodes: ORE_NODES(1000),
    prices: { 1: { sell: 100, buy: 90 }, 20: { sell: 1, buy: 0.9 }, 21: { sell: 0.2, buy: 0.18 } },
    adjusted: { 20: 1, 21: 0.2 },
    reprocess: ORE_REPROCESS,
    settings: { productId: 1, qty: 1, mode: 'buy', refineSource: { ore: 'refine' }, batchMode: 'exact' },
  };
  // 日均 8：默认 14 天能买 112 单位（1 批），提炼 278 个；剔除天数改成 8 后连一批都买不到 → 整种剔除
  const sparse = () => ({ avg7: 8, avg30: 8, days: Array(30).fill(8) });
  const ordinary = run({ ...base, volumeOf: sparse });
  assert.deepEqual(ordinary.refinePlans.ore.ores.map((o) => o.batches), [1]);
  const stricter = run({ ...base, volumeOf: sparse, settings: { ...base.settings, volumeConstraint: { maxDays: 8, lowDays: 10 } } });
  assert.deepEqual(stricter.settings.volumeConstraint, { strictDays: 7, maxDays: 8, lowPercent: 70, lowDays: 10 });
  assert.deepEqual(stricter.refinePlans.ore.ores, []);
  assert.equal(stricter.refinePlans.ore.excludedOres[0].reason, 'overMax');
  assert.equal(stricter.refinePlans.ore.materials[0].shortfall, 900);
  // 成交不稳定：近 30 天有 25 天低于均值的 70%（默认 20 天即剔除）
  const days = Array.from({ length: 30 }, (_, i) => (i < 25 ? 100 : 1000));
  const lumpy = () => ({ avg7: 1000, avg30: days.reduce((sum, v) => sum + v, 0) / 30, days });
  const unstable = run({ ...base, volumeOf: lumpy });
  assert.equal(unstable.refinePlans.ore.excludedOres[0].reason, 'unstable');
  assert.equal(unstable.refinePlans.ore.excludedOres[0].lowDays, 25);
  assert.deepEqual(unstable.refinePlans.ore.ores, []);
  // 阈值放宽到 26 天后，同一种矿石可以入选，并在方案里带着它的低成交天数
  const tolerant = run({ ...base, volumeOf: lumpy, settings: { ...base.settings, volumeConstraint: { lowDays: 26 } } });
  assert.deepEqual(tolerant.refinePlans.ore.ores.map((o) => [o.srcId, o.lowDays]), [[21, 25]]);
});

test('工艺树里有环时不会死循环：环里的物品改为购买', () => {
  const nodes = {
    1: item(1, { recipes: [manufacture([[2, 1]])] }),
    2: item(2, { recipes: [manufacture([[3, 1]])] }),
    3: item(3, { recipes: [manufacture([[2, 1], [TRIT, 5]])] }),
    4: item(TRIT),
  };
  const prices = { 1: { sell: 1000, buy: 900 }, 2: { sell: 100, buy: 90 }, 3: { sell: 50, buy: 40 }, 4: { sell: 10, buy: 8 } };
  const result = run({ nodes, prices, adjusted: { 2: 100, 3: 50, 4: 10 }, settings: { productId: 1, qty: 1, mode: 'make' } });
  // 成品 → 物品 2 → 物品 3 →（物品 2 在环里）购买
  assert.equal(result.root.children[0].id, 2);
  assert.equal(result.root.children[0].kind, 'make');
  const inner = result.root.children[0].children[0];
  assert.equal(inner.id, 3);
  assert.equal(inner.children[0].id, 2);
  assert.equal(inner.children[0].kind, 'buy');
});

test('矿物类产物：整类选择购买或提炼，自动择优时比较总成本', () => {
  // 矿物 20 可由矿石 21 提炼：100 单位一批，毛产出 400 个。默认技能全 V，提炼率 69.575%，每批出 278 个
  const PER_BATCH = 278;
  const reprocess = {
    sources: { 20: [21] },
    entries: { 21: { b: 100, k: 'ore', sk: 1, m: [[20, 400]], n: 'Compressed Ore', z: '高密度矿石' } },
  };
  const nodes = { 1: item(1, { recipes: [manufacture([[20, 100]])] }), 20: item(20, { cls: 'mineral' }), 21: item(21, { cls: 'ore' }) };
  const expensiveOre = { 1: { sell: 100, buy: 90 }, 20: { sell: 1, buy: 0.9 }, 21: { sell: 5, buy: 4.5 } }; // 一批 500 ISK，摊到每个矿物约 1.8
  const cheapOre = { 1: { sell: 100, buy: 90 }, 20: { sell: 1, buy: 0.9 }, 21: { sell: 0.2, buy: 0.18 } }; // 一批 20 ISK，摊到每个矿物约 0.07
  const exact = { batchMode: 'exact' };

  const buy = run({ nodes, prices: expensiveOre, adjusted: { 20: 1 }, reprocess, settings: { productId: 1, qty: 1, mode: 'buy', refineSource: { ore: 'buy' } } });
  assert.equal(buy.root.children[0].kind, 'buy');
  assert.equal(buy.refinePlans.ore.informational, true); // 仍然给出参考方案
  assert.equal(buy.refinePlans.ore.cheaper, false);
  assert.equal(buy.summary.breakdown.refine, 0);
  assert.deepEqual(buy.purchases.map((p) => p.id), [20]);

  const refine = run({ nodes, prices: expensiveOre, adjusted: { 20: 1 }, reprocess, settings: { productId: 1, qty: 1, mode: 'buy', refineSource: { ore: 'refine' }, ...exact } });
  assert.equal(refine.root.children[0].kind, 'refine');
  assert.equal(refine.root.children[0].viaFamily, true);
  assert.equal(refine.refinePlans.ore.informational, false);
  // 按整批计算：需要 90 个矿物，一批出 278 个；盈余 188 个按买一价抵扣
  assert.equal(refine.refinePlans.ore.materials[0].batches, 1);
  near(refine.refinePlans.ore.oreCost, 500);
  near(refine.refinePlans.ore.netCost, 500 - (PER_BATCH - 90) * NET(0.9));
  near(refine.summary.breakdown.refine, refine.refinePlans.ore.netCost);
  assert.deepEqual(refine.purchases.map((p) => [p.id, p.qty, p.cls]), [[21, 100, 'ore']]);

  const autoExpensive = run({ nodes, prices: expensiveOre, adjusted: { 20: 1 }, reprocess, settings: { productId: 1, qty: 1, mode: 'buy', refineSource: { ore: 'auto' } } });
  assert.equal(autoExpensive.root.children[0].kind, 'buy');
  const autoCheap = run({ nodes, prices: cheapOre, adjusted: { 20: 1 }, reprocess, settings: { productId: 1, qty: 1, mode: 'buy', refineSource: { ore: 'auto' } } });
  assert.equal(autoCheap.root.children[0].kind, 'refine');
  assert.equal(autoCheap.refinePlans.ore.cheaper, true);
});

test('矿物按比例折算的提炼成本与整批提炼的成本口径一致', () => {
  const reprocess = { sources: { 20: [21] }, entries: { 21: { b: 100, k: 'ore', n: 'Compressed Ore', z: '高密度矿石', m: [[20, 400]] } } };
  const nodes = { 1: item(1, { recipes: [manufacture([[20, 100]])] }), 20: item(20, { cls: 'mineral' }), 21: item(21, { cls: 'ore' }) };
  const prices = { 1: { sell: 100, buy: 90 }, 20: { sell: 1, buy: 0.9 }, 21: { sell: 1, buy: 0.9 } };
  const scaled = run({ nodes, prices, adjusted: { 20: 1 }, reprocess, settings: { productId: 1, qty: 1, mode: 'buy', refineSource: { ore: 'refine' } } });
  // 90 个矿物 = 90 / 278 批 ≈ 32.37 单位矿石，每个 1 ISK；按比例折算时没有盈余可抵扣
  near(scaled.summary.breakdown.refine, (90 / 278) * 100);
  assert.deepEqual(scaled.purchases.map((p) => p.id), [21]);
  near(scaled.purchases[0].qty, 90 / 278 * 100);
  const exact = run({ nodes, prices, adjusted: { 20: 1 }, reprocess, settings: { productId: 1, qty: 1, mode: 'buy', refineSource: { ore: 'refine' }, batchMode: 'exact' } });
  // 盈余抵扣（188 × 净买价）超过矿石成本 100：提炼成本封顶为 0，超出部分记为余料盈余
  near(exact.refinePlans.ore.surplusExcess, 188 * NET(0.9) - 100);
  near(exact.refinePlans.ore.netCost, 0);
  near(exact.summary.breakdown.refine, 0);
  near(exact.summary.excess, 188 * NET(0.9) - 100);
  assert.ok(exact.summary.totalCost >= 0 && exact.summary.unitCost >= 0);
});

test('余量抵扣超过工序成本时单件成本封顶为 0，超出部分记为余料盈余并仍计入利润', () => {
  // 反应 1 run 产出 200 个（这里用制造配方 out=200 模拟），只做 1 个：199 个余量的抵扣远高于成本
  const nodes = { 1: item(1, { recipes: [manufacture([[TRIT, 1]], { out: 200 })] }), 2: item(TRIT) };
  const prices = { 1: { sell: 100, buy: 90 }, 2: { sell: 10, buy: 8 } };
  const result = run({ nodes, prices, adjusted: { 2: 10 }, settings: { productId: 1, qty: 1, mode: 'make' } });
  const root = result.root;
  const rawCredit = 199 * NET(90);
  near(root.detail.surplusCredit, rawCredit); // 原始抵扣能力不变
  near(root.detail.surplusCreditApplied + root.excess, rawCredit); // 抵扣 = 实际用掉的部分 + 余料盈余
  assert.ok(root.detail.surplusCreditApplied > 0 && root.detail.surplusCreditApplied < rawCredit);
  assert.equal(root.cost, 0);
  assert.ok(root.excess > 0);
  near(root.excess, rawCredit - root.detail.surplusCreditApplied);
  assert.equal(result.summary.totalCost, 0);
  assert.equal(result.summary.unitCost, 0);
  near(result.summary.excess, root.excess);
  near(result.summary.profit, result.summary.sale.net + root.excess); // 利润保持旧口径：净售价 − (封顶成本 − 盈余)
  near(result.summary.breakdown.credits, root.detail.surplusCreditApplied);
  near(result.summary.breakdown.excess, root.excess);
  // 关掉余量抵扣后成本为正常的正数，没有余料盈余
  const off = run({ nodes, prices, adjusted: { 2: 10 }, settings: { productId: 1, qty: 1, mode: 'make', creditSurplus: false } });
  assert.equal(off.summary.excess, 0);
  assert.ok(off.summary.unitCost > 0);
});

test('中间产物按整批计算时，余量抵扣最多把该中间产物成本抵到 0', () => {
  // 成品需要 1 个中间产物 3；3 的 1 run 产出 200 个，只做 1 个时 199 个余量按买一价抵扣
  const nodes = {
    1: item(1, { recipes: [manufacture([[3, 1]])] }),
    3: item(3, { recipes: [manufacture([[TRIT, 100]], { out: 200 })] }),
    2: item(TRIT),
  };
  const prices = { 1: { sell: 5000, buy: 4500 }, 3: { sell: 100, buy: 90 }, 2: { sell: 10, buy: 8 } };
  const result = run({ nodes, prices, adjusted: { 2: 10 }, settings: { productId: 1, qty: 1, mode: 'make', batchMode: 'exact' } });
  const intermediate = result.root.children[0];
  assert.equal(intermediate.kind, 'make');
  near(intermediate.detail.surplusCredit, 199 * NET(90));
  near(intermediate.detail.surplusCreditApplied + intermediate.detail.surplusExcess, 199 * NET(90));
  assert.equal(intermediate.cost, 0);
  assert.ok(intermediate.detail.surplusCreditApplied > 0 && intermediate.detail.surplusExcess > 0);
  assert.ok(result.summary.unitCost > 0 && result.summary.unitCost < 5000); // 只剩成品自身的安装费
  near(result.summary.excess, intermediate.detail.surplusExcess);
  near(result.summary.profit, result.summary.sale.net - result.summary.totalCost + result.summary.excess);
});

test('未精炼路线的副产品 / 余量抵扣也不把成本抵成负数', () => {
  const reprocess = { sources: { 30: [31] }, entries: { 31: { b: 1, k: 'unrefined', m: [[30, 73], [32, 173]], n: 'Unrefined', z: '' } } };
  const nodes = {
    1: item(1, { recipes: [manufacture([[30, 1]])] }),
    30: item(30, { recipes: [reaction([[4, 100], [5, 100]])] }),
    31: item(31, { tradable: false, recipes: [manufacture([[4, 1]])] }),
    4: item(4),
    5: item(5),
    32: item(32),
  };
  // 副产品 32 和余量 30 的买价很高，抵扣远超所用的 1 个中间物 31 的成本
  const prices = { 1: { sell: 1e6, buy: 9e5 }, 30: { sell: 1000, buy: 900 }, 4: { sell: 1, buy: 0.9 }, 5: { sell: 100, buy: 90 }, 32: { sell: 1000, buy: 900 } };
  const settings = { productId: 1, qty: 1, mode: 'auto' };
  const pinned = run({ nodes, prices, adjusted: { 4: 10, 5: 100 }, reprocess, settings, decisions: { 30: { kind: 'refine', src: 31 } } });
  const viaUnrefined = pinned.root.children[0];
  assert.equal(viaUnrefined.kind, 'refine');
  assert.ok(viaUnrefined.detail.credit > 0);
  assert.ok(viaUnrefined.detail.surplusCredit > 0);
  assert.equal(viaUnrefined.cost, 0);
  assert.ok(viaUnrefined.detail.surplusExcess > 0);
  near(viaUnrefined.detail.surplusExcess, viaUnrefined.detail.credit + viaUnrefined.detail.surplusCredit - viaUnrefined.children[0].cost);
  assert.ok(viaUnrefined.detail.creditApplied <= viaUnrefined.detail.credit);
  assert.ok(pinned.summary.unitCost >= 0);
  near(pinned.summary.excess, viaUnrefined.detail.surplusExcess);
  near(pinned.summary.profit, pinned.summary.sale.net - pinned.summary.totalCost + pinned.summary.excess);
});

test('行星开发：一路做到行星原料，原料按一级行星产物的市价折算', () => {
  // P2 ← 40 P1-a + 40 P1-b；P1 ← 3000 P0
  const nodes = {
    1: item(1, { recipes: [manufacture([[40, 1]])] }),
    40: item(40, { cls: 'pi2', recipes: [{ k: 'pi', sid: 1, out: 5, time: 3600, mats: [[41, 40], [42, 40]], skills: [], maxRuns: Infinity, tech: 0, bpo: false }] }),
    41: item(41, { cls: 'pi1', recipes: [{ k: 'pi', sid: 2, out: 20, time: 1800, mats: [[51, 3000]], skills: [], maxRuns: Infinity, tech: 0, bpo: false }] }),
    42: item(42, { cls: 'pi1', recipes: [{ k: 'pi', sid: 3, out: 20, time: 1800, mats: [[52, 3000]], skills: [], maxRuns: Infinity, tech: 0, bpo: false }] }),
    51: item(51, { cls: 'pi0', tradable: false }),
    52: item(52, { cls: 'pi0', tradable: false }),
  };
  const prices = { 1: { sell: 1000, buy: 900 }, 40: { sell: 400, buy: 380 }, 41: { sell: 300, buy: 280 }, 42: { sell: 600, buy: 560 } };
  const result = run({ nodes, prices, adjusted: { 40: 400 }, settings: { productId: 1, qty: 1, mode: 'make' } });
  assert.deepEqual(result.intermediates, []); // 行星开发产物不进中间产物清单（列在自产行星产物里）
  // P2 0.2 个周期 → 每种 P1 需要 8 个；P1 每个 0.05 个周期 → 每个 P1 用 150 个行星原料
  const p2 = result.root.children[0];
  const [a, b] = p2.children;
  assert.equal(a.qty, 8);
  assert.equal(a.children[0].qty, 8 * 150);
  near(a.unitCost, 300); // 每个 P1 = 150 个行星原料 × (P1 市价 / 150)，正好等于它的市价
  near(b.unitCost, 600);
  near(result.summary.breakdown.purchases, 8 * 300 + 8 * 600);
  // 关税：P2 每周期 7200 × 5 + 400 × 80 = 68000；每个 P1 每周期 400 × 20（行星原料不缴税）
  const taxed = run({ nodes, prices, adjusted: { 40: 400 }, settings: { productId: 1, qty: 1, mode: 'make', pi: { p0Mode: 'market', p0Price: 0, taxRate: 0.1 } } });
  near(taxed.summary.breakdown.piTax, 0.1 * (0.2 * 68000 + 2 * 0.4 * 8000));

  // 自产行星产物汇总：四级→一级顺序（这里只有二级、一级），数量 / 周期 / 成本与工艺树一致
  assert.deepEqual(result.planetary.tiers.map((t) => t.cls), ['pi2', 'pi1']);
  const [pi2Tier, pi1Tier] = result.planetary.tiers;
  assert.equal(pi2Tier.label, '二级行星产物');
  assert.equal(pi2Tier.items.length, 1);
  assert.equal(pi2Tier.items[0].id, 40);
  near(pi2Tier.items[0].qty, p2.qty);
  near(pi2Tier.items[0].cycles, p2.detail.cycles);
  near(pi2Tier.items[0].unitCost, p2.unitCost); // 含下级成本：8 × 300 + 8 × 600 = 7200
  near(pi2Tier.items[0].cost, p2.cost);
  near(pi2Tier.cost, p2.cost);
  near(pi2Tier.ownCost, 0); // 没开行星税，本级没有新增成本
  assert.equal(pi1Tier.label, '一级行星产物');
  assert.equal(pi1Tier.items.length, 2);
  const pi1ById = Object.fromEntries(pi1Tier.items.map((x) => [x.id, x]));
  assert.equal(pi1ById[41].qty, 8);
  near(pi1ById[41].cycles, 0.4); // 8 个 ÷ 每周期 20 个
  near(pi1ById[41].cost, a.cost);
  near(pi1ById[42].cost, b.cost);
  near(pi1Tier.cost, a.cost + b.cost);
  // 行星税计入各级的「本级新增」，各层合计等于成本构成里的行星关税
  near(
    taxed.planetary.tiers.reduce((sum, t) => sum + t.ownCost, 0),
    taxed.summary.breakdown.piTax,
  );
  assert.ok(taxed.planetary.tiers.every((t) => t.ownCost > 0));

  // 产线排布用到的配方与设施数据
  const pi2Item = pi2Tier.items[0];
  assert.equal(pi2Item.time, 3600);
  assert.equal(pi2Item.out, 5);
  assert.equal(pi2Item.facility, 'advanced');
  near(pi2Item.facilityHours, pi2Item.cycles); // 1 小时一个周期
  assert.deepEqual(pi2Item.ratio, { pi1: 2, pi2: 1, pi3: 0, pi4: 0, p0PerHour: 12000, capacityPerHour: 5 });
  assert.equal(pi1ById[41].time, 1800);
  assert.equal(pi1ById[41].out, 20);
  assert.equal(pi1ById[41].facility, 'basic');
  near(pi1ById[41].facilityHours, pi1ById[41].cycles * 0.5); // 30 分钟一个周期
  assert.deepEqual(pi1ById[41].ratio, { pi1: 1, pi2: 0, pi3: 0, pi4: 0, p0PerHour: 6000, capacityPerHour: 40 });

  // 成品直接使用的行星材料：成品 1 的配方直接需要 40（二级）
  assert.equal(result.planetary.direct.length, 1);
  const directP2 = result.planetary.direct[0];
  assert.equal(directP2.tier, 'pi2');
  assert.equal(directP2.id, 40);
  near(directP2.qty, p2.qty);
  near(directP2.madeQty, p2.qty);
  assert.equal(directP2.boughtQty, 0);
  assert.equal(directP2.consumers.length, 1);
  assert.equal(directP2.consumers[0].id, 1);
  near(directP2.consumers[0].qty, p2.qty);

  // 所需行星原料（P0）：两种，各由对应的一级产物消耗
  const p0ById = Object.fromEntries(result.planetary.p0.map((x) => [x.id, x]));
  assert.deepEqual(Object.keys(p0ById).map(Number).sort((x, y) => x - y), [51, 52]);
  near(p0ById[51].qty, a.children[0].qty);
  near(p0ById[52].qty, b.children[0].qty);
  assert.equal(p0ById[51].consumers[0].id, 41);
  assert.equal(p0ById[51].consumers[0].qty, 8);
  assert.equal(p0ById[52].consumers[0].id, 42);

  // 购买中间品模式：行星产物直接外购，不属于自产行星产物；但成品直接使用的行星材料仍列出（记为购买）
  const bought = run({ nodes, prices, adjusted: { 40: 400 }, settings: { productId: 1, qty: 1, mode: 'buy' } });
  assert.deepEqual(bought.planetary.tiers, []);
  assert.deepEqual(bought.planetary.p0, []);
  assert.equal(bought.planetary.direct.length, 1);
  assert.equal(bought.planetary.direct[0].id, 40);
  assert.equal(bought.planetary.direct[0].madeQty, 0);
  assert.ok(bought.planetary.direct[0].boughtQty > 0);

  // 多个成品一起算时，同一行星产物合并累计
  const twice = run({
    nodes,
    prices,
    adjusted: { 40: 400 },
    settings: { productId: 1, qty: 1, mode: 'make' },
    products: [{ id: 1, qty: 1 }, { id: 1, qty: 1 }],
  });
  const mergedPi1 = Object.fromEntries(twice.planetary.tiers.find((t) => t.cls === 'pi1').items.map((x) => [x.id, x]));
  assert.equal(mergedPi1[41].qty, 16);
  near(mergedPi1[41].cycles, 0.8);
});

test('只对最终选定的工艺树提示“没有市场价格”，备选方案里的缺价不算', () => {
  // 成品可以从物品 3 制造，也可以直接买；物品 3 没有市价，但既然选了购买就不该提示
  const nodes = { 1: item(1, { recipes: [manufacture([[3, 1]])] }), 3: item(3) };
  const prices = { 1: { sell: 100, buy: 90 } };
  const buy = run({ nodes, prices, adjusted: { 3: 0 }, settings: { productId: 1, qty: 1, mode: 'buy' }, decisions: { 1: { kind: 'buy' } } });
  assert.deepEqual(buy.missing, []);
  assert.equal(buy.root.kind, 'buy'); // 成品被指定为“购买”时，根节点也照此显示
  near(buy.summary.totalCost, 100);
  const make = run({ nodes, prices, adjusted: { 3: 0 }, settings: { productId: 1, qty: 1, mode: 'buy' } });
  assert.deepEqual(make.missing, [3]);
  assert.equal(make.root.children[0].kind, 'none');
});

test('中间产物汇总：自制的反应产物和组件按“物品 + 配方”合并，并列出下游用途', () => {
  // 成品 1 做 2 个、成品 7 做 1 个，都要用组件 3（T2，需要发明）；组件 3 用反应产物 4；成品 7 另外直接购买中间物品 8。
  // 编号避开测试文件里已占用的 2（三钛合金）和 5（数据核心）
  const inv = { from: 10, runs: 10, prob: 0.34, t: 7800, m: [[DATACORE_A, 1]], s: [], t1: null };
  const nodes = {
    1: item(1, { recipes: [manufacture([[3, 10]])] }),
    7: item(7, { recipes: [manufacture([[3, 10], [8, 1]])] }),
    3: item(3, { cls: 'component', recipes: [manufacture([[4, 20]], { out: 10, tech: 2, bpo: false, inv })] }),
    4: item(4, { cls: 'moon_processed', recipes: [reaction([[TRIT, 100]])] }),
    8: item(8),
    [TRIT]: item(TRIT),
    [DATACORE_A]: item(DATACORE_A),
  };
  const prices = { 1: { sell: 5000, buy: 4500 }, 7: { sell: 5000, buy: 4500 }, 3: { sell: 100, buy: 90 }, 4: { sell: 50, buy: 45 }, 8: { sell: 30, buy: 28 }, [TRIT]: { sell: 10, buy: 8 }, [DATACORE_A]: { sell: 100000, buy: 90000 } };
  const result = run({
    nodes,
    prices,
    adjusted: { [TRIT]: 10, 3: 100, 4: 50, 8: 30, [DATACORE_A]: 100000 },
    settings: { mode: 'make' },
    decisions: { 8: { kind: 'buy' } },
    products: [{ id: 1, qty: 2 }, { id: 7, qty: 1 }],
  });
  const list = result.intermediates;
  assert.deepEqual(list.map((x) => x.id), [3, 4]); // 按成本小计从高到低；成品本身和直接购买的 8 不在其中
  const [component, reacted] = list;
  // 组件 3：成品 1 用 2 × ceil(10 × 0.9) = 18 个，成品 7 用 9 个 → 共 27 个 = 2.7 run（每 run 出 10 个）
  near(component.qty, 27);
  near(component.runs, 2.7);
  near(component.produced, 27);
  assert.deepEqual(component.consumers.map((c) => [c.id, c.qty, c.final]), [[1, 18, true], [7, 9, true]]);
  assert.equal(component.consumers[0].zh, '物品 1');
  assert.equal(component.k, 'manufacture');
  assert.equal(component.out, 10);
  assert.equal(component.tech, 2);
  assert.equal(component.bpo, false);
  assert.equal(component.me, 2);
  near(component.marketUnit, 100); // 按卖一价直接购买的单价
  // 反应产物 4：组件每个 run 用 20 × (1 − ME 2%) = 19.6 个 → 2.7 run 共 52.92 个 = 0.2646 run
  const reactedQty = 2.7 * 20 * (1 - defaultSettings().blueprint.t2.me / 100);
  assert.equal(reacted.k, 'reaction');
  near(reacted.qty, reactedQty);
  near(reacted.runs, reactedQty / 200);
  near(reacted.produced, reactedQty);
  assert.deepEqual(reacted.consumers.map((c) => [c.id, c.qty, c.final]), [[3, reactedQty, false]]);
  assert.equal(reacted.me, 0);
  assert.equal(reacted.out, 200);
  near(reacted.marketUnit, 50);
  // 成本、发明费用与工艺树里的节点一致；安装费、发明合计与成本构成一致
  const componentNodes = [result.products[0].root.children[0], result.products[1].root.children[0]];
  near(component.cost, componentNodes.reduce((sum, n) => sum + n.cost, 0));
  near(component.bpc, componentNodes.reduce((sum, n) => sum + n.detail.bpc.total, 0));
  assert.ok(component.bpc > 0);
  // 反应 / 制造时长：单 run 工时与总工时（总工时 = 合并后的 run 数 × 单 run 工时）
  assert.ok(component.perRunSec > 0);
  near(component.timeSec, component.runs * component.perRunSec);
  assert.ok(reacted.perRunSec > 0);
  near(reacted.timeSec, reacted.runs * reacted.perRunSec);
  assert.ok(reacted.timeSec > 0);
  near(list.reduce((sum, x) => sum + x.fee, 0) + result.products.reduce((sum, p) => sum + p.root.detail.fee, 0), result.summary.breakdown.fees);
  near(list.reduce((sum, x) => sum + x.bpc, 0), result.summary.breakdown.bpc);
  // 直接购买的 8 在外购物料里
  assert.ok(result.purchases.some((p) => p.id === 8));
});

test('成本构成各项之和等于总成本', () => {
  const inv = { from: 10, runs: 10, prob: 0.34, t: 7800, m: [[DATACORE_A, 1]], s: [], t1: null };
  const reprocess = { sources: { 20: [21] }, entries: { 21: { b: 100, k: 'ore', n: 'Compressed Ore', z: '高密度矿石', m: [[20, 400]] } } };
  const nodes = {
    1: item(1, { recipes: [manufacture([[3, 2], [20, 50]], { tech: 2, bpo: false, inv })] }),
    3: item(3, { recipes: [reaction([[20, 100], [4, 5]])] }),
    4: item(4),
    20: item(20, { cls: 'mineral' }),
    21: item(21, { cls: 'ore' }),
    5: item(DATACORE_A),
  };
  const prices = { 1: { sell: 50000, buy: 47000 }, 3: { sell: 900, buy: 850 }, 4: { sell: 30, buy: 28 }, 20: { sell: 1, buy: 0.9 }, 21: { sell: 0.15, buy: 0.14 }, 5: { sell: 90000, buy: 85000 } };
  const settings = { productId: 1, qty: 7, mode: 'auto', refineSource: { ore: 'auto' }, costIndex: { manufacturing: 0.02, reaction: 0.01, invention: 0.03, copying: 0.01 } };
  const result = run({ nodes, prices, adjusted: { 3: 900, 4: 30, 20: 1, 5: 90000 }, reprocess, settings });
  const b = result.summary.breakdown;
  near(result.summary.totalCost, b.purchases + b.refine + b.fees + b.bpc + b.piTax - b.credits);
  // 反应的安装费用反应的成本指数；反应配方 ME 0
  const reactor = result.root.children.find((c) => c.id === 3);
  assert.equal(reactor.k, 'reaction');
  near(reactor.detail.fee, reactor.detail.runs * (100 * 1 + 5 * 30) * (0.01 * 1 + 0.0025 + 0.04));
  assert.equal(reactor.detail.me, 0);
});

test('“未精炼中间物”路线默认不自动选用，手动指定后才使用', () => {
  // 目标产物 30：直接反应（贵），或先做出未精炼的 31 再提炼（便宜）。31 提炼出 30 × 73 和副产品 32 × 173
  const reprocess = { sources: { 30: [31] }, entries: { 31: { b: 1, k: 'unrefined', m: [[30, 73], [32, 173]], n: 'Unrefined', z: '' } } };
  const nodes = {
    1: item(1, { recipes: [manufacture([[30, 1]])] }),
    30: item(30, { recipes: [reaction([[4, 100], [5, 100]])] }),
    31: item(31, { tradable: false, recipes: [reaction([[4, 10]])] }),
    4: item(4),
    5: item(5),
    32: item(32),
  };
  const prices = { 1: { sell: 1e6, buy: 9e5 }, 30: { sell: 1000, buy: 900 }, 4: { sell: 10, buy: 9 }, 5: { sell: 100, buy: 90 }, 32: { sell: 1, buy: 0.9 } };
  const settings = { productId: 1, qty: 10, mode: 'auto' };
  const auto = run({ nodes, prices, adjusted: { 4: 10, 5: 100 }, reprocess, settings });
  const target = auto.root.children[0];
  assert.equal(target.kind, 'make'); // 选了直接反应
  assert.equal(target.options.length, 3); // 购买、直接反应、未精炼路线
  const unrefinedOption = target.options.find((o) => o.kind === 'refine');
  assert.equal(unrefinedOption.manual, true);
  assert.ok(unrefinedOption.cost < target.cost); // 这条路线其实更便宜，但不自动选
  // 手动指定后：碎铁处理 V 级 → 提炼率 55% → 每批出 floor(73 × 0.55) = 40 个
  const pinned = run({ nodes, prices, adjusted: { 4: 10, 5: 100 }, reprocess, settings, decisions: { 30: { kind: 'refine', src: 31 } } });
  const viaUnrefined = pinned.root.children[0];
  assert.equal(viaUnrefined.kind, 'refine');
  assert.equal(viaUnrefined.detail.batches, Math.ceil(10 / 40));
  near(viaUnrefined.detail.credit, Math.floor(173 * 0.55) * NET(0.9));
});

test('计算不参考挂单量与深度：采购、销售和余量抵扣都只用单价固定计算', () => {
  const nodes = { 1: item(1, { recipes: [manufacture([[TRIT, 100]], { out: 100 })] }), 2: item(TRIT) };
  const prices = { 1: { sell: 5, buy: 4, buyP95: 4, buyVol: 10 }, 2: { sell: 10, buy: 8, sellVol: 50, sellWavg: 30 } };
  const result = run({ nodes, prices, adjusted: { 2: 10 }, settings: { productId: 1, qty: 1, mode: 'buy' } });
  near(result.root.children[0].unitCost, 10); // 需要 90 个，但仍按卖一价 10 计，不向加权均价靠拢
  assert.equal(result.summary.thinPurchases, undefined);
  assert.equal(result.summary.thinMarket, undefined);
  // 余量 99 个按买一价（5% 分位买价 4）抵扣，不挂单量影响
  near(result.root.detail.surplusCredit, 99 * NET(4));
});

test('体积：成品单件 / 总体积与外购物料的体积小计', () => {
  const nodes = { 1: item(1, { vol: 5, recipes: [manufacture([[2, 100]])] }), 2: item(2, { vol: 0.01 }) };
  const prices = { 1: { sell: 20, buy: 18 }, 2: { sell: 10, buy: 8 } };
  const result = run({ nodes, prices, adjusted: { 2: 10 }, settings: { productId: 1, qty: 3, mode: 'buy' } });
  near(result.summary.unitVolume, 5);
  near(result.summary.totalVolume, 15);
  near(result.products[0].unitVolume, 5);
  near(result.products[0].totalVolume, 15);
  // 3 件成品 × 每件 90 个材料 = 270 个，每个 0.01 m³
  near(result.purchases[0].unitVolume, 0.01);
  near(result.purchases[0].volume, 2.7);
  near(result.rawGroups[0].volume, 2.7);
  // 没有体积字段的合成数据按 0 处理，不出现 NaN
  const noVol = run({ ...SIMPLE, settings: { productId: 1, qty: 1, mode: 'buy' } });
  assert.equal(noVol.summary.totalVolume, 0);
  assert.equal(noVol.purchases[0].volume, 0);
});

test('单位体积利润：利润 ÷ 成品总体积', () => {
  const nodes = { 1: item(1, { vol: 5, recipes: [manufacture([[2, 100]])] }), 2: item(2, { vol: 0.01 }) };
  const prices = { 1: { sell: 20, buy: 18 }, 2: { sell: 10, buy: 8 } };
  const result = run({ nodes, prices, adjusted: { 2: 10 }, settings: { productId: 1, qty: 3, mode: 'buy' } });
  const totalVolume = result.summary.totalVolume; // 15 m³
  near(result.summary.profitPerVolume, result.summary.profit / totalVolume);
  near(result.products[0].profitPerVolume, result.products[0].profit / 15);
  // 没有体积时无法计算
  const noVol = run({ ...SIMPLE, settings: { productId: 1, qty: 1, mode: 'buy' } });
  assert.equal(noVol.summary.profitPerVolume, null);
  assert.equal(noVol.products[0].profitPerVolume, null);
});

test('挂单收购（买一价）时采购成本包含下购买订单的经纪人费用', () => {
  const sellSide = run({ ...SIMPLE, settings: { productId: 1, qty: 1, mode: 'buy', buySide: 'sell' } });
  const buySide = run({ ...SIMPLE, settings: { productId: 1, qty: 1, mode: 'buy', buySide: 'buy' } });
  const rate = brokerFeeRate(defaultSettings().skills); // 经纪人关系学 5 级、无声望：1.5%
  near(rate, 0.015);
  near(sellSide.summary.purchaseBrokerRate, 0);
  near(buySide.summary.purchaseBrokerRate, rate);
  near(sellSide.summary.breakdown.purchases, 90 * 10); // 卖一价直接买入，不计经纪费
  near(buySide.summary.breakdown.purchases, 90 * 8 * (1 + rate)); // 买一价 8 ×（1 + 1.5%）
  near(buySide.summary.totalCost - sellSide.summary.totalCost, 90 * 8 * (1 + rate) - 90 * 10);
  // 关掉挂单收购后不再有采购经纪费
  const noBroker = run({ ...SIMPLE, settings: { productId: 1, qty: 1, mode: 'buy', buySide: 'buy', skills: { brokerRelations: 0, factionStanding: 0, corpStanding: 0 } } });
  near(noBroker.summary.purchaseBrokerRate, 0.03);
  near(noBroker.summary.breakdown.purchases, 90 * 8 * 1.03);
});

test('矿物类产物的买单价格比例：100% 含挂单费，低于 100% 不收挂单费，其它物料不受影响', () => {
  const rate = brokerFeeRate(defaultSettings().skills); // 1.5%
  // 矿物 20 属于矿物类产物（可由矿石 21 提炼）；成品 1 每个 run 需要 1000 个矿物 20，ME 10% 后 900 个
  const base = { nodes: ORE_NODES(1000), reprocess: ORE_REPROCESS, adjusted: { 20: 1 } };
  const prices = { 1: { sell: 100, buy: 90 }, 20: { sell: 1, buy: 0.9 }, 21: { sell: 0.2, buy: 0.18 } };
  const buyWith = (ratio, buySide = 'buy') =>
    run({ ...base, prices, settings: { productId: 1, qty: 1, mode: 'buy', buySide, refineSource: { ore: 'buy' }, mineralPurchase: { ratio } } });
  // 100%：买一价 0.9 ×（1 + 1.5%），与改动前一致
  near(buyWith(100).summary.breakdown.purchases, 900 * 0.9 * (1 + rate));
  // 80%：买一价 × 80%，不收挂单费
  near(buyWith(80).summary.breakdown.purchases, 900 * 0.9 * 0.8);
  near(buyWith(80).root.children[0].unitCost, 0.9 * 0.8);
  // 120%：仍是在市场挂买单收购，含挂单费
  near(buyWith(120).summary.breakdown.purchases, 900 * 0.9 * 1.2 * (1 + rate));
  // 按卖一价（立即买到）计价时，比例不生效
  near(buyWith(80, 'sell').summary.breakdown.purchases, 900 * 1);
  // 不是矿物类产物的物料（SIMPLE 中的物品 2，类别 other）：买一价 8 ×（1 + 1.5%），比例不生效
  const component = run({ ...SIMPLE, settings: { productId: 1, qty: 1, mode: 'buy', buySide: 'buy', mineralPurchase: { ratio: 80 } } });
  near(component.summary.breakdown.purchases, 90 * 8 * (1 + rate));
  // 矿石原料（提炼用）也不是矿物类产物，不计比例
  const ore = run({
    ...base,
    prices,
    volumeOf: () => ({ avg7: 8, avg30: 8 }),
    settings: { productId: 1, qty: 1, mode: 'buy', buySide: 'buy', refineSource: { ore: 'refine' }, batchMode: 'exact', mineralPurchase: { ratio: 80 } },
  });
  assert.equal(ore.refinePlans.ore.volumeStatus, 'supplement');
  // 提炼用 1 批矿石：100 单位 × 0.18 ×（1 + 1.5%）；矿物缺口 622 个按买一价 0.9 × 80% 直接购买
  near(ore.summary.breakdown.refine, 100 * 0.18 * (1 + rate));
  near(ore.refinePlans.ore.purchaseCost, 622 * 0.9 * 0.8);
  near(ore.summary.breakdown.purchases, 622 * 0.9 * 0.8);
});
