import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { HUBS, MarketDataService, trustworthyPrice } from '../src/prices.mjs';
import { Sde, CLASS_LABELS } from '../src/sde.mjs';
import { calculate } from '../web/engine.js';
import { robustPrice } from '../web/rules.js';

const DATA_DIR = new URL('../data/sde/', import.meta.url);
const skipReason = existsSync(new URL('meta.json', DATA_DIR)) ? false : '尚未导入 SDE 数据，先运行 npm run import';
const sde = skipReason ? null : new Sde(fileURLToPath(DATA_DIR)).load();

/** 不联网：用确定性的假价格（只看物品 id），足以验证数据管线与引擎的衔接。 */
const fakePrices = {
  priceOf: (id, side) => (side === 'sell' ? 10 : 9) + (id % 50),
  adjustedOf: (id) => 5 + (id % 20),
};
function run(productId, settings) {
  const graph = sde.closure(productId);
  return calculate({
    productId,
    nodes: graph.nodes,
    reprocess: sde.reprocessTable(),
    structures: sde.industry.structures,
    rigs: sde.industry.rigs,
    filters: sde.industry.filters,
    decryptors: sde.industry.decryptors,
    ...fakePrices,
    settings,
  });
}
const near = (actual, expected, tolerance = 1e-6) => assert.ok(Math.abs(actual - expected) <= tolerance * Math.max(1, Math.abs(expected)), `${actual} ≈ ${expected}`);
const find = (result, id) => {
  let found = null;
  (function walk(node) {
    if (found) return;
    if (node.id === id) found = node;
    for (const child of node.children) walk(child);
  })(result.root);
  return found;
};

test('SDE 数据完整，且带有中文名称', { skip: skipReason }, () => {
  assert.ok(sde.meta.release.length > 0);
  assert.ok(sde.recipesOf(587).length >= 1); // Rifter
  assert.equal(sde.name(587), 'Rifter');
  assert.equal(sde.type(587)[1], '裂谷级');
  for (const cls of ['ore', 'ice_ore', 'moon_ore', 'mineral', 'ice_product', 'moon_raw', 'pi0', 'pi4', 'gas', 'fuel_block', 'datacore', 'salvage']) {
    assert.ok(CLASS_LABELS[cls], `缺少类别 ${cls} 的名称`);
  }
  // 不可交易的物品：行星原料、蓝图
  assert.equal(sde.tradable(2305), false); // Autotrophs
  assert.equal(sde.tradable(683), false); // Bantam Blueprint
  assert.equal(sde.tradable(34), true); // Tritanium
});

test('搜索：中文名、英文名、空格与大小写的差异都不影响，英文单词前缀也能找到', { skip: skipReason }, () => {
  // 中文名里夹着罗马数字和缩写，查询时大小写、空格写法各异
  assert.equal(sde.search('地精灵 II', 5)[0].id, 2456);
  assert.equal(sde.search('地精灵ii', 5)[0].id, 2456);
  assert.equal(sde.search('  HOBGOBLIN   ii ', 5)[0].id, 2456);
  assert.equal(sde.search('hobgoblin ii', 5)[0].id, 2456);
  assert.ok(sde.search('after', 50).some((item) => item.en.startsWith('10MN Afterburner')));
  assert.ok(sde.search('10mn after', 5).every((item) => item.enSquashed === undefined)); // 内部检索字段不外露
  assert.deepEqual(sde.search('   ', 5), []);
  assert.deepEqual(sde.search('zzzzqqqq不存在', 5), []);
  // 同样的匹配程度按名称排序；T1 与 T2 同时出现时不会互相挤掉
  assert.deepEqual(sde.search('hobgoblin', 50).slice(0, 2).map((item) => item.id), [2454, 2456]);
});

test('裂谷级蓝图：ME 10% 下的矿物用量与安装费', { skip: skipReason }, () => {
  const [recipe] = sde.recipesOf(587);
  assert.equal(recipe.bpo, true);
  assert.equal(recipe.tech, 1);
  assert.deepEqual(Object.fromEntries(recipe.mats), { 34: 32000, 35: 6000, 36: 2500, 37: 500 });
  const result = run(587, { qty: 1, mode: 'buy', refineSource: { ore: 'buy', ice: 'buy', moon: 'buy' } });
  const root = result.root;
  assert.equal(root.kind, 'make');
  assert.equal(root.detail.me, 10);
  assert.deepEqual(Object.fromEntries(root.children.map((c) => [c.id, c.qty])), { 34: 28800, 35: 5400, 36: 2250, 37: 450 });
  assert.ok(root.children.every((c) => c.kind === 'buy'));
  const eiv = 32000 * fakePrices.adjustedOf(34) + 6000 * fakePrices.adjustedOf(35) + 2500 * fakePrices.adjustedOf(36) + 500 * fakePrices.adjustedOf(37);
  near(root.detail.fee, eiv * 0.0425);
  near(result.summary.totalCost, 28800 * fakePrices.priceOf(34, 'sell') + 5400 * fakePrices.priceOf(35, 'sell') + 2250 * fakePrices.priceOf(36, 'sell') + 450 * fakePrices.priceOf(37, 'sell') + eiv * 0.0425);
  // 默认仍给出矿物提炼的参考方案
  assert.ok(result.refinePlans.ore);
  assert.equal(result.refinePlans.ore.informational, true);
});

test('地精灵 II（T2）：发明成本、反应链、卫星材料与数据核心都连得起来', { skip: skipReason }, () => {
  const result = run(2456, { qty: 10, mode: 'make', refineSource: { ore: 'buy', ice: 'buy', moon: 'buy' } });
  const root = result.root;
  assert.equal(root.detail.me, 2); // 发明蓝图默认 ME 2%
  assert.ok(root.detail.bpc.total > 0);
  near(result.summary.breakdown.bpc, root.detail.bpc.total);
  assert.ok(result.purchases.some((p) => p.cls === 'datacore'));
  // 工艺树里有反应工序，也有行星开发和制造
  const activities = new Set();
  const classes = new Set();
  (function walk(node) {
    if (node.detail?.activity) activities.add(node.detail.activity);
    classes.add(node.cls);
    for (const child of node.children) walk(child);
  })(root);
  for (const activity of ['manufacturing', 'reaction', 'pi']) assert.ok(activities.has(activity), `缺少 ${activity} 工序`);
  for (const cls of ['moon_raw', 'moon_processed', 'moon_advanced', 'ice_product', 'pi0', 'mineral']) {
    assert.ok(classes.has(cls), `工艺树里没有 ${cls}（${CLASS_LABELS[cls]}）`);
  }
  // 成本构成自洽
  const b = result.summary.breakdown;
  near(result.summary.totalCost, b.purchases + b.refine + b.fees + b.bpc + b.piTax - b.credits);
  assert.deepEqual(result.missing, []);
  // 把卫星原材料改为提炼后，参考方案变成实际方案，并出现卫星矿石采购
  const refined = run(2456, { qty: 10, mode: 'make', refineSource: { ore: 'buy', ice: 'buy', moon: 'refine' } });
  assert.equal(refined.refinePlans.moon.informational, false);
  assert.ok(refined.purchases.some((p) => p.cls === 'moon_ore'));
  assert.ok(refined.refinePlans.moon.oreCost > 0);
  assert.ok(refined.summary.breakdown.refine >= 0);
});

test('氦燃料块：全流程自制会用到冰矿产物与行星原料', { skip: skipReason }, () => {
  const result = run(4247, { qty: 40, mode: 'make', refineSource: { ore: 'buy', ice: 'buy', moon: 'buy' } });
  const classes = new Set(result.purchases.map((p) => p.cls));
  assert.ok(classes.has('ice_product'), '应购买冰矿产物（同位素、重水等）');
  assert.ok(classes.has('pi0'), '应采购行星原料');
  assert.deepEqual(result.missing, []);
});

test('高级卫星材料（费米冷凝物）：反应链一直连到卫星原材料', { skip: skipReason }, () => {
  const fermionic = sde.search('Fermionic Condensates', 1)[0].id;
  const result = run(fermionic, { qty: 400, mode: 'make', refineSource: { ore: 'buy', ice: 'buy', moon: 'buy' } });
  assert.equal(result.root.k, 'reaction');
  assert.equal(result.root.detail.runs, 2);
  const classes = new Set();
  (function walk(node) {
    classes.add(node.cls);
    for (const child of node.children) walk(child);
  })(result.root);
  assert.ok(classes.has('moon_raw'));
  assert.ok(classes.has('fuel_block'));
  assert.ok(classes.has('ice_product'));
  assert.deepEqual(result.missing, []);
});

test('提炼来源表：矿石 / 冰矿 / 卫星矿石 / 未精炼中间物', { skip: skipReason }, () => {
  const table = sde.reprocessTable();
  assert.equal(table.entries[62516].m[0][0], 34); // 高密度凡晶石 → 三钛合金
  assert.equal(table.entries[62516].b, 100);
  assert.equal(table.entries[28433].k, 'ice'); // 高密度蓝冰矿
  assert.equal(table.entries[28433].b, 1);
  // 非压缩矿石不再保留
  assert.equal(table.entries[1230], undefined);
  assert.equal(table.entries[16264], undefined);
  assert.equal(Object.values(table.entries).some((e) => e.k !== 'unrefined' && !/^Compressed\b/i.test(e.n)), false);
  const kinds = new Set(Object.values(table.entries).map((e) => e.k));
  for (const kind of ['ore', 'ice', 'moon', 'unrefined']) assert.ok(kinds.has(kind), `缺少 ${kind}`);
  // 已停产的聚合压缩矿石不作为原料
  assert.ok(!Object.values(table.entries).some((e) => e.n.startsWith('Batch Compressed ')));
  assert.deepEqual(table.sources[34].includes(62516), true);
  // 提炼产物名称（包括不在工艺树里的副产品）随表一起下发，供前端显示
  assert.deepEqual(table.names[34], ['Tritanium', '三钛合金']);
  assert.ok(table.names[16637], 'Tungsten 等副产品也应有名称');
});

test('星系与星域：能按名称找到吉他', { skip: skipReason }, () => {
  const jita = sde.searchSystems('Jita', 3)[0];
  assert.equal(jita.id, 30000142);
  assert.equal(jita.en, 'Jita');
  assert.equal(jita.security, 0.945913); // 真实安等，而不是四舍五入后的显示值
  assert.equal(sde.searchSystems('Amamake', 1)[0].security, 0.438761);
  assert.equal(sde.systems.find((s) => s[1] === '1DQ1-A')[3], -0.385782);
  assert.deepEqual(jita.region, ['The Forge', '伏尔戈']);
  assert.ok(sde.searchSystems('吉他', 3).some((s) => s.id === 30000142));
  for (const hub of HUBS) assert.ok(sde.systems.some((s) => s[1] === hub.systemName), `找不到贸易枢纽所在星系 ${hub.systemName}`);
});

test('价格可信度：最低卖价明显偏低时改用 5% 分位价', () => {
  assert.deepEqual(trustworthyPrice(100, 101, 0.8), { price: 100, adjusted: false });
  assert.deepEqual(trustworthyPrice(0.01, 100, 0.8), { price: 100, adjusted: true });
  assert.deepEqual(trustworthyPrice(null, 100, 0.8), { price: 100, adjusted: true });
  assert.deepEqual(trustworthyPrice(100, null, 0.8), { price: 100, adjusted: false });
  assert.deepEqual(trustworthyPrice(100, 105, 1.25), { price: 100, adjusted: false }); // 最高买价与 P95 接近
  assert.deepEqual(trustworthyPrice(10000, 100, 1.25), { price: 100, adjusted: true }); // 一单位的天价买单
  assert.equal(MarketDataService.makeEntry({ sell: 0, sellP5: 0, buy: 0, buyP95: 0 }, 0), null);
  const entry = MarketDataService.makeEntry({ sell: '100', sellP5: '101', sellWavg: '150', buy: '90', buyP95: '89', buyWavg: '60', sellVol: '1000', buyVol: '500' }, 123);
  assert.deepEqual(entry, { sell: 100, buy: 90, sellP5: 101, buyP95: 89, sellAdjusted: false, buyAdjusted: false, expiresAt: 123 });
  assert.equal(robustPrice(entry, 'buy'), 89);
  assert.equal(robustPrice({ buy: 90 }, 'buy'), 90);
});
