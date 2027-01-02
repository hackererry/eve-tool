import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_PROGRAM_SEC,
  buildPlanetLines,
  collectPiDemand,
  extractionProgramRate,
  extractorRate,
  forecastPlanetary,
} from '../web/planetary-forecast.js';
import { slotsFromColonies } from '../web/planetary-plan.js';

// 配方：一级 20 / 30 分钟（3000 原料）；二级 5 / 小时；三级 3 / 小时
const recipe = (out, time, mats) => ({ k: 'pi', out, time, mats });
const NODES = {
  1: { id: 1, zh: '甲', en: 'A', cls: 'pi1', recipes: [recipe(20, 1800, [[101, 3000]])] },
  2: { id: 2, zh: '乙', en: 'B', cls: 'pi1', recipes: [recipe(20, 1800, [[102, 3000]])] },
  3: { id: 3, zh: '丙', en: 'C', cls: 'pi1', recipes: [recipe(20, 1800, [[103, 3000]])] },
  10: { id: 10, zh: '二级甲', en: 'P2-A', cls: 'pi2', recipes: [recipe(5, 3600, [[1, 40]])] },
  11: { id: 11, zh: '二级甲乙', en: 'P2-AB', cls: 'pi2', recipes: [recipe(5, 3600, [[1, 40], [2, 40]])] },
  20: { id: 20, zh: '三级', en: 'P3', cls: 'pi3', recipes: [recipe(3, 3600, [[11, 10]])] },
};
/** 工艺树里自产的行星产物节点 */
const made = (id, qty, children = []) => ({
  id, zh: NODES[id].zh, en: NODES[id].en, cls: NODES[id].cls, qty, kind: 'make', k: 'pi', recipe: 0,
  detail: { activity: 'pi', cycles: qty / NODES[id].recipes[0].out }, children,
});
const buy = (id, qty, cls = 'pi0') => ({ id, zh: `物品${id}`, en: '', cls, qty, kind: 'buy', children: [] });
const root = (children) => ({ id: 999, zh: '成品', en: '', cls: 'other', qty: 1, kind: 'make', detail: { activity: 'manufacturing' }, children });

const SYSTEM = { id: 1, en: 'Jita', zh: '吉他', security: 0.95 };
const PLANETS = new Map([[1, { status: 'ready', planets: [{ id: 4001, name: 'Jita I', typeId: 11, typeName: '温和行星' }] }]]);

/**
 * 按角色搭一份规划。每个角色：{ colonies: [{ planetId, products: [产物 id], factories, extractors }], manual: [{ planetId, productId }] }
 * 殖民地的 products 默认取 factories 里的产物；不给 factories 就是旧快照。
 */
function setup(chars) {
  const characters = [];
  const plan = { characters: {}, selectedIds: [], collapsedIds: [] };
  chars.forEach((spec, i) => {
    const char = { id: `esi-${i + 1}`, name: spec.name ?? `角色${i + 1}`, esiId: spec.esiId ?? i + 1 };
    characters.push(char);
    plan.selectedIds.push(char.id);
    const colonies = (spec.colonies ?? []).map((c, j) => ({
      planetId: c.planetId ?? 4000 + i * 10 + j,
      solarSystemId: 1,
      system: SYSTEM,
      upgradeLevel: 4,
      lastUpdate: null,
      products: (c.products ?? (c.factories ?? []).map((f) => f.id)).map((id) => ({ id, tier: NODES[id].cls })),
      selectedProductId: null,
      selectedTier: null,
      extractedProducts: [],
      ...(c.factories ? { factories: c.factories } : {}),
      ...(c.extractors ? { extractors: c.extractors } : {}),
    }));
    const manual = (spec.manual ?? []).map((m) => ({ system: SYSTEM, planetId: m.planetId, tier: NODES[m.productId].cls, productId: m.productId, colony: null }));
    plan.characters[char.id] = { level: 5, slots: slotsFromColonies(colonies, manual), coloniesAt: null };
  });
  return { characters, plan };
}
const factoriesOf = (id, count) => ({ id, tier: NODES[id].cls, count });
const program = (overrides = {}) => ({ id: 101, zh: '基础金属', en: 'Base Metals', heads: 4, qtyPerCycle: 1000, cycleTimeSec: 900, installedTime: '2027-01-01T00:00:00Z', expiryTime: '2027-01-02T00:00:00Z', ...overrides });
const forecast = (tree, chars, options = {}) => {
  const { characters, plan } = setup(chars);
  return forecastPlanetary({ roots: [root(tree)], nodes: NODES, plan, characters, planetsBySystem: PLANETS, ...options });
};
const product = (result, id) => result.products.find((p) => p.id === id);

test('采集程序的平均速度：按官方衰减公式，程序越长平均越低，采集头翻倍速度翻倍', () => {
  // 官方文档的例子：1 天 23 小时 30 分、30 分钟一个周期、每头每周期 6965；按同样的公式逐周期累加
  const official = (() => {
    const duration = 171000;
    const cycleTime = 1800;
    const qty = 6965;
    const barWidth = cycleTime / 900;
    let total = 0;
    for (let i = 0; i < duration / cycleTime; i++) {
      const t = (i + 0.5) * barWidth;
      const decayValue = qty / (1 + t * 0.012);
      const phaseShift = qty ** 0.7;
      const sinStuff = Math.max((Math.cos(phaseShift + t / 12) + Math.cos(phaseShift / 2 + t * 0.2) + Math.cos(t * 0.5)) / 3, 0);
      total += barWidth * decayValue * (1 + 0.8 * sinStuff);
    }
    return total / (duration / cycleTime) / cycleTime;
  })();
  const rate = extractionProgramRate({ heads: 1, qtyPerCycle: 6965, cycleTimeSec: 1800, durationSec: 171000 });
  assert.ok(Math.abs(rate / official - 1) < 1e-12, `${rate} / ${official}`);
  // 只有一个周期时，这一周期的产量在“每头数量 × 周期宽度”的 1 到 1.8 倍之间（衰减很小，波动只往上加）
  const first = extractionProgramRate({ heads: 1, qtyPerCycle: 1000, cycleTimeSec: 900, durationSec: 900 }) * 900;
  assert.ok(first > 980 && first < 1800, String(first));
  // 程序越长，后面的周期衰减得越多，平均速度越低
  const one = extractionProgramRate({ heads: 1, qtyPerCycle: 1000, cycleTimeSec: 900, durationSec: 86_400 });
  const day = extractionProgramRate({ heads: 2, qtyPerCycle: 1000, cycleTimeSec: 900, durationSec: 86_400 });
  const week = extractionProgramRate({ heads: 2, qtyPerCycle: 1000, cycleTimeSec: 900, durationSec: 7 * 86_400 });
  assert.ok(week < day, `${week} / ${day}`);
  assert.ok(Math.abs(one * 2 - day) < 1e-9 * day, `${one} / ${day}`);
  // 没给时长按 1 天算
  assert.equal(extractionProgramRate({ heads: 2, qtyPerCycle: 1000, cycleTimeSec: 900 }), day);
  assert.equal(DEFAULT_PROGRAM_SEC, 86_400);
  // 数据不全时算不出速度
  assert.equal(extractionProgramRate({ heads: 0, qtyPerCycle: 1000, cycleTimeSec: 900 }), 0);
  assert.equal(extractionProgramRate({ heads: 2, qtyPerCycle: 0, cycleTimeSec: 900 }), 0);
  assert.equal(extractionProgramRate({ heads: 2, qtyPerCycle: 1000, cycleTimeSec: 0 }), 0);
  assert.equal(extractionProgramRate(null), 0);
});

test('采集器速度：程序时长取到期时间减安装时间，缺省 1 天', () => {
  const extractor = program();
  assert.equal(extractorRate(extractor), extractionProgramRate({ heads: 4, qtyPerCycle: 1000, cycleTimeSec: 900, durationSec: 86_400 }));
  assert.equal(extractorRate({ ...extractor, expiryTime: '2027-01-01T02:00:00Z' }), extractionProgramRate({ heads: 4, qtyPerCycle: 1000, cycleTimeSec: 900, durationSec: 7200 }));
  assert.equal(extractorRate({ ...extractor, installedTime: null, expiryTime: null }), extractionProgramRate({ heads: 4, qtyPerCycle: 1000, cycleTimeSec: 900, durationSec: 86_400 }));
  // 到期时间早于安装时间（数据不对）也按 1 天算
  assert.equal(extractorRate({ ...extractor, expiryTime: '2026-12-31T00:00:00Z' }), extractionProgramRate({ heads: 4, qtyPerCycle: 1000, cycleTimeSec: 900, durationSec: 86_400 }));
  assert.equal(extractorRate(null), 0);
});

test('需求：自产行星产物的数量与各层表格一致，并记下消耗了哪些自制的下级产物；直接购买的只记为外购', () => {
  const tree = [
    made(11, 5, [made(1, 40, [buy(101, 6000)]), made(2, 40, [buy(102, 6000)])]),
    made(1, 20, [buy(101, 3000)]),
    buy(3, 7, 'pi1'),
  ];
  const { demand, purchased } = collectPiDemand([root(tree)], NODES);
  assert.deepEqual([...demand.keys()].sort((a, b) => a - b), [1, 2, 11]);
  const a = demand.get(1);
  assert.deepEqual([a.zh, a.tier, a.qty, a.out, a.timeSec, a.mats], ['甲', 'pi1', 60, 20, 1800, [[101, 3000]]]);
  assert.deepEqual([...a.inputs], []);
  const p2 = demand.get(11);
  assert.deepEqual([p2.qty, p2.out, p2.timeSec], [5, 5, 3600]);
  assert.deepEqual([...p2.inputs], [[1, 40], [2, 40]]);
  assert.deepEqual([...purchased], [[3, 7]]);
  // 清单里没有自产行星产物时为空
  assert.equal(collectPiDemand([root([buy(1, 10, 'pi1')])], NODES).demand.size, 0);
  assert.equal(collectPiDemand([], NODES).demand.size, 0);
  assert.equal(collectPiDemand(null, NODES).demand.size, 0);
});

test('产线：殖民地按同步到的工厂数，一级产物再受采集程序限制；旧快照、没有采集程序、手动槽位的口径', () => {
  // 采集充足：10 个头、每头每周期 3000；采集偏紧：4 个头、每头每周期 1000（一天的程序平均下来只够两座工厂）
  const ample = program({ heads: 10, qtyPerCycle: 3000 });
  const tight = program();
  const { characters, plan } = setup([
    {
      colonies: [
        { planetId: 4001, factories: [factoriesOf(1, 3)], extractors: [ample] }, // 采集充足：按 3 座工厂
        { planetId: 4002, factories: [factoriesOf(1, 3)], extractors: [tight] }, // 采集只够一部分工厂
        { planetId: 4003, factories: [factoriesOf(2, 2)], extractors: [ample] }, // 有采集程序数据，但没有乙对应的原料
        { planetId: 4004, factories: [factoriesOf(1, 5)], extractors: [] }, // 新快照里没有采集程序
        { planetId: 4005, products: [11] }, // 旧快照：没有设施明细
        { planetId: 4006, factories: [factoriesOf(11, 2), factoriesOf(10, 1)] }, // 二级产物不受采集限制
      ],
    },
    { esiId: null, colonies: [], manual: [{ planetId: 4007, productId: 1 }, { planetId: 4008, productId: 10 }] },
    { esiId: null, colonies: [], manual: [] }, // 没安排星球
  ]);
  const { planets } = buildPlanetLines({ plan, characters, nodes: NODES, planetsBySystem: PLANETS });
  assert.equal(planets.length, 8);
  assert.deepEqual(planets.map((p) => p.key), ['esi-1:0', 'esi-1:1', 'esi-1:2', 'esi-1:3', 'esi-1:4', 'esi-1:5', 'esi-2:0', 'esi-2:1']);
  assert.deepEqual([planets[0].planetName, planets[0].planetTypeName, planets[0].charName, planets[0].inGame], ['Jita I', '温和行星', '角色1', true]);
  assert.equal(planets[1].planetName, '星球 #4002'); // 行星列表里没有的星球
  assert.equal(planets[6].inGame, false);

  const line = (index, n = 0) => planets[index].lines[n];
  // 采集充足：3 座工厂，每小时 120
  assert.deepEqual([line(0).count, line(0).factories, line(0).ratePerHour, line(0).limitedBy, line(0).usable], [3, 3, 120, null, true]);
  // 采集偏紧：一个 P1 周期（30 分钟）里采到的原料只够跑两座左右的工厂，第三座的产能用不上
  const affordable = (extractorRate(tight) * 1800) / 3000;
  assert.ok(affordable > 1.5 && affordable < 2.5, String(affordable));
  assert.deepEqual([line(1).count, line(1).factories, line(1).limitedBy], [affordable, 3, 'extractor']);
  assert.equal(line(1).ratePerHour, (affordable * 20 * 3600) / 1800);
  // 有采集程序数据但没有这种原料的：按工厂数，标出来
  assert.deepEqual([line(2).count, line(2).limitedBy], [2, 'no-program']);
  // 没有任何采集程序数据：按工厂数，标出来
  assert.deepEqual([line(3).count, line(3).limitedBy], [5, 'no-extractor-data']);
  // 旧快照：每种产物按 1 座估
  assert.deepEqual([line(4).productId, line(4).count, line(4).assumed, line(4).limitedBy, line(4).ratePerHour], [11, 1, true, 'assumed', 5]);
  // 二级产物：有几座工厂算几座，不看采集
  assert.deepEqual(planets[5].lines.map((l) => [l.productId, l.count, l.ratePerHour, l.limitedBy]), [[11, 2, 10, null], [10, 1, 5, null]]);
  // 手动安排：每种产物 1 座
  assert.deepEqual(planets[6].lines.map((l) => [l.productId, l.count, l.manual, l.limitedBy, l.ratePerHour]), [[1, 1, true, 'manual', 40]]);
  assert.deepEqual(planets[7].lines.map((l) => [l.productId, l.count, l.ratePerHour]), [[10, 1, 5]]);
  // 产线顺序在所有星球之间连续：前面 7 颗星球共 7 条产线
  assert.equal(planets[7].lines[0].order, 8);
});

test('模拟：多颗星球分摊同一种产物；最后不足一个周期按比例折算', () => {
  const tree = [made(1, 100, [buy(101, 15_000)])];
  const result = forecast(tree, [{ colonies: [{ planetId: 4001, factories: [factoriesOf(1, 2)], extractors: [program()] }, { planetId: 4002, factories: [factoriesOf(1, 1)], extractors: [program()] }] }]);
  const a = product(result, 1);
  // 一颗 2 座工厂（每 30 分钟 40）、一颗 1 座（每 30 分钟 20）：第一个周期后 60，第二颗星球不再需要开工，3600 秒做完
  assert.deepEqual([a.qty, a.ratePerHour, a.selfHours, a.startAt, a.doneAt, a.feasible], [100, 120, 100 / 120, 0, 3600, true]);
  assert.deepEqual(a.planets.map((p) => [p.charName, p.planetName, p.count, p.ratePerHour]), [['角色1', 'Jita I', 2, 80], ['角色1', '星球 #4002', 1, 40]]);
  assert.deepEqual([result.total.doneAt, result.total.bottleneckId, result.total.blockedCount, result.total.missingCount, result.total.doneIfBoughtAt, result.scale], [3600, 1, 0, 0, null, 1]);
  // 30 个：一个整周期 20，再加半个周期 10
  const partial = forecast([made(1, 30, [buy(101, 4500)])], [{ colonies: [{ factories: [factoriesOf(1, 1)] }] }]);
  assert.deepEqual([product(partial, 1).startAt, product(partial, 1).doneAt, partial.total.doneAt], [0, 2700, 2700]);
});

test('模拟：二级产物要等自制的下级产物凑够一个周期的用量才开工，整体完成时间取最晚的产物', () => {
  const tree = [made(11, 5, [made(1, 40, [buy(101, 6000)]), made(2, 40, [buy(102, 6000)])])];
  const result = forecast(tree, [{ colonies: [{ factories: [factoriesOf(1, 1)] }, { factories: [factoriesOf(2, 1)] }, { factories: [factoriesOf(11, 1)] }] }]);
  const [a, b, p2] = [product(result, 1), product(result, 2), product(result, 11)];
  // 两种一级产物各 40：0.5 小时一个周期，1 小时做完
  assert.deepEqual([a.startAt, a.doneAt, b.doneAt], [0, 3600, 3600]);
  // 二级产线 1 小时后才凑够 40 + 40，再跑 1 小时
  assert.deepEqual([p2.startAt, p2.doneAt, p2.selfHours], [3600, 7200, 1]);
  assert.deepEqual([result.total.doneAt, result.total.bottleneckId], [7200, 11]);
  // 明细按层级从高到低排
  assert.deepEqual(result.products.map((p) => p.id), [11, 1, 2]);
});

test('模拟：下级产物只有一部分自产时，只等自产的那部分', () => {
  // 二级产物 5 个要 40 甲 + 40 乙，其中甲只自产 20（其余外购），乙全部外购
  const tree = [made(11, 5, [made(1, 20, [buy(101, 3000)]), buy(2, 40, 'pi1')])];
  const result = forecast(tree, [{ colonies: [{ factories: [factoriesOf(1, 1)] }, { factories: [factoriesOf(11, 1)] }] }]);
  // 二级产线只需要 20 甲：半小时后开工
  assert.deepEqual([product(result, 1).doneAt, product(result, 11).startAt, product(result, 11).doneAt], [1800, 1800, 5400]);
});

test('缺少生产安排：没有星球的产物产不出来，它的上级也受阻；给出外购后的时间', () => {
  const tree = [made(11, 5, [made(1, 40, [buy(101, 6000)]), made(2, 40, [buy(102, 6000)])])];
  // 有甲和二级产物的星球，没有乙
  const result = forecast(tree, [{ colonies: [{ factories: [factoriesOf(1, 1)] }, { factories: [factoriesOf(11, 1)] }] }]);
  const [a, b, p2] = [product(result, 1), product(result, 2), product(result, 11)];
  assert.deepEqual([a.feasible, a.startAt, a.doneAt, a.blocked], [true, 0, 3600, []]);
  assert.deepEqual([b.feasible, b.doneAt, b.startAt, b.ratePerHour, b.blocked], [false, null, null, 0, []]);
  assert.deepEqual([p2.feasible, p2.doneAt, p2.startAt, p2.blocked], [false, null, null, [{ id: 2, zh: '乙', missing: true }]]);
  assert.deepEqual([p2.ifBoughtStartAt, p2.ifBoughtDoneAt, a.ifBoughtDoneAt], [3600, 7200, 3600]);
  assert.deepEqual([result.total.doneAt, result.total.bottleneckId, result.total.blockedCount, result.total.missingCount, result.total.doneIfBoughtAt], [null, 1, 2, 1, 7200]); // 能自产的只有甲，最晚完成的也是它

  // 连二级产物都没有星球生产：它自己算“没有星球生产”，上级等不到它
  const none = forecast(tree, [{ colonies: [{ factories: [factoriesOf(1, 1)] }] }]);
  assert.deepEqual(product(none, 11).blocked, [{ id: 2, zh: '乙', missing: true }]);
  assert.deepEqual(product(none, 2).blocked, []); // 乙自己没有下级，只是没人生产
  assert.deepEqual([none.total.blockedCount, none.total.missingCount, none.total.doneIfBoughtAt], [2, 2, 3600]);

  // 受阻产物自己有星球、只缺下级：不算“没有星球生产”
  const transitive = forecast([made(20, 3, [made(11, 10, [made(1, 80, [buy(101, 12_000)]), made(2, 80, [buy(102, 12_000)])])])], [{ colonies: [{ factories: [factoriesOf(1, 1)] }, { factories: [factoriesOf(11, 2)] }, { factories: [factoriesOf(20, 1)] }] }]);
  const [t11, t20] = [product(transitive, 11), product(transitive, 20)];
  assert.deepEqual([t11.feasible, t11.blocked], [false, [{ id: 2, zh: '乙', missing: true }]]);
  // 三级产物的直接下级（二级甲乙）有星球，只是它自己受阻
  assert.deepEqual([t20.feasible, t20.blocked], [false, [{ id: 11, zh: '二级甲乙', missing: false }]]);
  // 外购乙之后：甲 2 小时产完 80 个 → 二级产线（2 座）1 小时出 10 个 → 三级产线再 1 小时
  assert.equal(t20.ifBoughtDoneAt, 4 * 3600);
  assert.deepEqual([transitive.total.blockedCount, transitive.total.missingCount, transitive.total.doneIfBoughtAt], [3, 1, 4 * 3600]);
});

test('抢同一种下级产物时，下游还有更多自产阶段的产线优先', () => {
  // 二级甲乙（编号 11）还要做成三级，二级甲（编号 10）是最终需求；两种都要 40 甲
  const withP3 = () => [made(20, 3, [made(11, 5, [made(1, 40, [buy(101, 6000)]), made(2, 40, [buy(102, 6000)])])]), made(10, 5, [made(1, 40, [buy(101, 6000)])])];
  const chars = [{ colonies: [{ factories: [factoriesOf(1, 1)] }, { factories: [factoriesOf(2, 1)] }, { factories: [factoriesOf(10, 1)] }, { factories: [factoriesOf(11, 1)] }, { factories: [factoriesOf(20, 1)] }] }];
  const result = forecast(withP3(), chars);
  // 第一个小时的 40 甲先给二级甲乙（它在三级的关键路径上），二级甲要等第二个小时
  assert.deepEqual([product(result, 11).startAt, product(result, 10).startAt, product(result, 20).startAt], [3600, 7200, 7200]);
  assert.deepEqual([product(result, 11).doneAt, product(result, 10).doneAt, product(result, 20).doneAt, result.total.doneAt, result.total.bottleneckId], [7200, 10800, 10800, 10800, 20]);
  // 三级不在需求里时两者同样要紧：编号小的先拿
  const flat = forecast(withP3().map((n) => (n.id === 20 ? made(11, 5, n.children[0].children) : n)), chars);
  assert.deepEqual([product(flat, 10).startAt, product(flat, 11).startAt], [3600, 7200]);
});

test('需求很大时放大每个模拟周期，完成时间只差不到一个放大后的周期；不等料的一级产物不计入周期数', () => {
  // 二级产物 5 万个 = 1 万个周期；两种一级产物各 40 万个（每半小时各交 20），二级产线每小时的料正好跑一个周期
  const tree = [made(11, 50_000, [made(1, 400_000, [buy(101, 6e7)]), made(2, 400_000, [buy(102, 6e7)])])];
  const chars = [{ colonies: [{ factories: [factoriesOf(1, 1)] }, { factories: [factoriesOf(2, 1)] }, { factories: [factoriesOf(11, 1)] }] }];
  const exact = forecast(tree, chars, { maxCycles: 1e9 });
  assert.equal(exact.scale, 1);
  // 一级产物 2 万个周期 × 30 分钟；二级产线 1 小时后开工，之后每小时出一个周期
  assert.equal(product(exact, 1).doneAt, 20_000 * 1800);
  assert.equal(product(exact, 11).doneAt, 3600 * 10_001);
  // 周期数上限 1000：放大 10 倍，二级产线一个模拟周期 10 小时，完成时间只差不到一个这样的周期
  const coarse = forecast(tree, chars, { maxCycles: 1000 });
  assert.equal(coarse.scale, 10);
  assert.ok(Math.abs(product(coarse, 11).doneAt - product(exact, 11).doneAt) < 3600 * 10, `${product(coarse, 11).doneAt} / ${product(exact, 11).doneAt}`);
  assert.ok(Math.abs(product(coarse, 1).doneAt - product(exact, 1).doneAt) < 1800 * 10, `${product(coarse, 1).doneAt}`);
  // 只有一级产物时不放大：它们不等料，按公式算
  const onlyP1 = forecast([made(1, 2_000_000, [buy(101, 3e8)])], [{ colonies: [{ factories: [factoriesOf(1, 1)] }] }], { maxCycles: 1000 });
  assert.deepEqual([onlyP1.scale, product(onlyP1, 1).doneAt], [1, 100_000 * 1800]);
});

test('不在需求里的星球、旧快照殖民地、没受采集限制的一级产线分别列出来；不在规划里的角色不参与', () => {
  const tree = [made(11, 5, [made(1, 40, [buy(101, 6000)]), buy(2, 40, 'pi1')])];
  const { characters, plan } = setup([
    { name: '在规划里', colonies: [
      { planetId: 4001, factories: [factoriesOf(1, 2), factoriesOf(3, 1)], extractors: [program()] }, // 丙不在需求里；甲受采集程序校验
      { planetId: 4002, factories: [factoriesOf(2, 1)] }, // 乙在清单里是购买的
      { planetId: 4003, products: [10] }, // 旧快照
      { planetId: 4004, factories: [factoriesOf(11, 1)] },
    ] },
    { name: '没加进规划', colonies: [{ planetId: 4005, factories: [factoriesOf(1, 5)] }] },
  ]);
  // 只传规划里有的角色
  const result = forecastPlanetary({ roots: [root(tree)], nodes: NODES, plan, characters: characters.slice(0, 1), planetsBySystem: PLANETS });
  assert.deepEqual(result.idle.map((i) => [i.charName, i.productId, i.zh, i.purchased]), [['在规划里', 3, '丙', false], ['在规划里', 2, '乙', true], ['在规划里', 10, '二级甲', false]]);
  assert.deepEqual(result.legacy.map((p) => p.planetId), [4003]);
  // 丙的原料在这颗星球上没有采集程序；乙那颗星球没有采集程序数据。两者的一级产量都只按工厂数估
  assert.deepEqual(result.unverifiedP1.map((p) => [p.planetId, p.productId, p.limitedBy]), [[4001, 3, 'no-program'], [4002, 2, 'no-extractor-data']]);
  // 甲那颗星球的产量用采集程序核过（采集充足，工厂数就是产能），不在“没核过”的名单里
  assert.equal(result.unverifiedP1.some((p) => p.productId === 1), false);
  // 没加进规划的角色有 5 座甲工厂，但不参与：甲的每小时产量只有规划里那颗星球的
  assert.deepEqual([product(result, 1).ratePerHour, product(result, 1).planets.length], [80, 1]);
  // 把它加进来后产量变了
  const added = forecastPlanetary({ roots: [root(tree)], nodes: NODES, plan, characters, planetsBySystem: PLANETS });
  assert.deepEqual([product(added, 1).ratePerHour, product(added, 1).planets.length], [280, 2]);
  assert.equal(product(added, 1).feasible, true); // 甲自己有产线、不依赖下级
  // 这个清单里乙是购买的：那颗生产乙的星球不在需求里，二级甲乙只等自产的甲，不受影响
  assert.equal(product(added, 11).feasible, true);
  assert.deepEqual([product(added, 11).blocked, product(added, 1).blocked], [[], []]);
});

test('清单里没有自产行星产物时什么都不估', () => {
  const result = forecast([buy(1, 10, 'pi1')], [{ colonies: [{ factories: [factoriesOf(1, 1)] }] }]);
  assert.deepEqual(result.products, []);
  assert.deepEqual(result.total, { doneAt: 0, bottleneckId: null, blockedCount: 0, missingCount: 0, doneIfBoughtAt: null });
  assert.deepEqual(result.idle.map((i) => i.productId), [1]);
  assert.equal(forecastPlanetary({ roots: [], nodes: NODES, plan: {}, characters: [] }).products.length, 0);
});
