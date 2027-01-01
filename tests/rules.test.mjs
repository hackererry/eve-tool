import assert from 'node:assert/strict';
import test from 'node:test';
import {
  allocateByShare,
  brokerFeeRate,
  buildFacilities,
  defaultSettings,
  inventionProbability,
  jobFee,
  materialQuantity,
  mergeSettings,
  mineralBuyRatio,
  planetaryScheduleForPlanets,
  planetsForPi,
  reprocessingYield,
  rigBonuses,
  salesTaxRate,
  scrapYield,
  securityMultiplier,
  splitRuns,
  volumeLimits,
} from '../web/rules.js';

const SKILLS_MAX = { reprocessing: 5, reprocessingEfficiency: 5, oreProcessing: 5, scrapmetal: 5, industry: 5, advancedIndustry: 5, specific: 5, science: 5, encryption: 5, accounting: 5, brokerRelations: 5, factionStanding: 0, corpStanding: 0, implant: 0 };
const SKILLS_NONE = { ...SKILLS_MAX, reprocessing: 0, reprocessingEfficiency: 0, oreProcessing: 0, scrapmetal: 0, science: 0, encryption: 0, accounting: 0, brokerRelations: 0 };

test('材料用量：按整个任务向上取整，每个 run 至少 1 单位，且不受浮点误差影响', () => {
  assert.equal(materialQuantity(1, 32000, 0.9), 28800); // 32000 × 0.9 在浮点里是 28800.000000000004
  assert.equal(materialQuantity(1, 2083, 0.9), 1875); // 1874.7 向上取整
  assert.equal(materialQuantity(100, 1, 0.9), 100); // 每 run 至少 1 单位
  assert.equal(materialQuantity(3, 1, 0.9), 3);
  assert.equal(materialQuantity(10, 7, 0.9), 63); // 63 整除时不应该多算 1
  assert.equal(materialQuantity(1e6, 48000, 0.9), 43_200_000_000); // 大数也要抗浮点误差
});

test('安装费 = EIV ×（成本指数 × 加成 + 设施税 + SCC + Alpha 税）', () => {
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≈ ${expected}`);
  near(jobFee(1000, 0, 1, 0.0025, 0.04, 0), 42.5);
  near(jobFee(1000, 0.1747, 1, 0.0025, 0.04, 0), 217.2);
  near(jobFee(1000, 0.1, 0.97, 0.0025, 0.04, 0.0025), 1000 * (0.097 + 0.0025 + 0.04 + 0.0025));
});

test('任务拆分：按单个任务的上限切分', () => {
  assert.deepEqual(splitRuns(10, 3), [3, 3, 3, 1]);
  assert.deepEqual(splitRuns(2, Infinity), [2]);
  assert.deepEqual(splitRuns(0, 5), []);
});

test('提炼率：NPC 空间站只受技能影响；昇威建筑还受改装件、安等与建筑加成影响', () => {
  const npc = { id: 'npc', rigSize: null, refineBonus: 0 };
  const tatara = { id: 35836, rigSize: 'L', refineBonus: 0.055 };
  assert.equal(reprocessingYield({ facility: npc, rig: 0, security: 'hs' }, SKILLS_NONE), 0.5);
  assert.ok(Math.abs(reprocessingYield({ facility: npc, rig: 0, security: 'hs' }, SKILLS_MAX) - 0.69575) < 1e-12);
  // Wiki 上的例子：00 安 T2 改装件塔塔拉 + 满技能 + RX-804 = 90.6%
  const perfect = reprocessingYield({ facility: tatara, rig: 2, security: 'ns' }, { ...SKILLS_MAX, implant: 0.04 });
  assert.ok(Math.abs(perfect - 0.90628) < 0.0005, `得到 ${perfect}`);
  // 安等只在装了改装件时才起作用
  assert.equal(reprocessingYield({ facility: tatara, rig: 0, security: 'ns' }, SKILLS_MAX), reprocessingYield({ facility: tatara, rig: 0, security: 'hs' }, SKILLS_MAX));
  assert.ok(reprocessingYield({ facility: tatara, rig: 1, security: 'ns' }, SKILLS_MAX) > reprocessingYield({ facility: tatara, rig: 1, security: 'ls' }, SKILLS_MAX));
  // NPC 空间站装不了改装件
  assert.equal(reprocessingYield({ facility: npc, rig: 2, security: 'ns' }, SKILLS_MAX), reprocessingYield({ facility: npc, rig: 0, security: 'ns' }, SKILLS_MAX));
  assert.equal(scrapYield({ scrapmetal: 5 }), 0.55);
});

test('市场税费：交易税 V 级 3.375%，经纪人费用最低 1%', () => {
  assert.equal(salesTaxRate({ accounting: 0 }), 0.075);
  assert.ok(Math.abs(salesTaxRate({ accounting: 5 }) - 0.03375) < 1e-12);
  assert.equal(brokerFeeRate({ brokerRelations: 0, factionStanding: 0, corpStanding: 0 }), 0.03);
  assert.ok(Math.abs(brokerFeeRate({ brokerRelations: 5, factionStanding: 0, corpStanding: 0 }) - 0.015) < 1e-12);
  assert.ok(Math.abs(brokerFeeRate({ brokerRelations: 5, factionStanding: 10, corpStanding: 10 }) - 0.01) < 1e-12);
  assert.equal(brokerFeeRate({ brokerRelations: 5, factionStanding: 10, corpStanding: 10 }), 0.01);
});

test('发明成功率：基础概率 × 技能 × 解码器，且不超过 100%', () => {
  assert.equal(inventionProbability(0.34, SKILLS_NONE), 0.34);
  assert.ok(Math.abs(inventionProbability(0.34, SKILLS_MAX) - 0.495833) < 1e-5);
  assert.equal(inventionProbability(0.34, SKILLS_MAX, { probMult: 1.8 }), inventionProbability(0.34, SKILLS_MAX) * 1.8);
  assert.equal(inventionProbability(0.9, SKILLS_MAX, { probMult: 3 }), 1);
  assert.equal(inventionProbability(0, SKILLS_MAX), 0);
});

test('改装件安等倍率', () => {
  assert.equal(securityMultiplier('hs'), 1);
  assert.equal(securityMultiplier('ls'), 1.9);
  assert.equal(securityMultiplier('ns'), 2.1);
});

test('改装件加成：按成品的类别 / 分组匹配，并受建筑尺寸限制', () => {
  const rigs = [
    { id: 1, tier: 1, size: 'M', mods: [{ a: 'manufacturing', x: 'material', v: -2, f: 5 }] },
    { id: 2, tier: 2, size: 'M', mods: [{ a: 'manufacturing', x: 'material', v: -2.4, f: 5 }] },
    { id: 3, tier: 1, size: 'L', mods: [{ a: 'manufacturing', x: 'material', v: -2, f: 5 }, { a: 'manufacturing', x: 'time', v: -20, f: 5 }] },
    { id: 4, tier: 1, size: 'M', mods: [{ a: 'invention', x: 'cost', v: -10, f: null }] },
  ];
  const filters = { 5: { categories: [], groups: [25] } };
  const frigate = { cat: 6, grp: 25 };
  const cruiser = { cat: 6, grp: 26 };
  assert.deepEqual(rigBonuses(rigs, filters, frigate, 'manufacturing', 1, 'M'), { material: -2, time: 0, cost: 0 });
  assert.deepEqual(rigBonuses(rigs, filters, frigate, 'manufacturing', 2, 'M'), { material: -2.4, time: 0, cost: 0 });
  assert.deepEqual(rigBonuses(rigs, filters, cruiser, 'manufacturing', 1, 'M'), { material: 0, time: 0, cost: 0 });
  // 中型建筑用不了大型改装件；T1 档位不会把 T2 的算进来
  assert.deepEqual(rigBonuses(rigs, filters, frigate, 'manufacturing', 1, 'L'), { material: -2, time: -20, cost: 0 });
  assert.deepEqual(rigBonuses(rigs, filters, frigate, 'manufacturing', 0, 'M'), { material: 0, time: 0, cost: 0 });
  // 没有目标过滤器的改装件对所有发明生效
  assert.deepEqual(rigBonuses(rigs, filters, null, 'invention', 1, 'M'), { material: 0, time: 0, cost: -10 });
});

test('设施表：SDE 建筑与虚拟设施统一成乘数', () => {
  const facilities = buildFacilities([
    { id: 35825, en: 'Raitaru', zh: '莱塔卢', mods: [{ a: 'manufacturing', x: 'material', v: 0.99, f: null }, { a: 'manufacturing', x: 'time', v: 0.85, f: null }] },
    { id: 35836, en: 'Tatara', zh: '塔塔拉', mods: [], reactionTime: 0.75, refineBonus: 0.055 },
  ]);
  assert.deepEqual(facilities.get('npc').activities, {});
  assert.equal(facilities.get('npc').rigSize, null);
  assert.deepEqual(facilities.get(35825).activities.manufacturing, { material: 0.99, time: 0.85, cost: 1 });
  assert.equal(facilities.get(35825).rigSize, 'M');
  assert.equal(facilities.get(35836).activities.reaction.time, 0.75);
  assert.equal(facilities.get(35836).refineBonus, 0.055);
  assert.equal(facilities.get('plain-l').rigSize, 'L');
});

test('设置合并：嵌套对象逐项合并，未给出的项保留默认值', () => {
  const merged = mergeSettings({ a: 1, nested: { x: 1, y: 2 }, list: [1] }, { nested: { y: 3 }, list: [9], skipped: undefined });
  assert.deepEqual(merged, { a: 1, nested: { x: 1, y: 3 }, list: [9] });
  // 不传补丁时返回副本，改动副本不会影响原对象
  const base = { nested: { x: 1 } };
  mergeSettings(base, null).nested.x = 2;
  assert.equal(base.nested.x, 1);
});

test('成交量约束的阈值：默认 7 / 14 / 70 / 20，取整并限制范围，采购天数上限不超过剔除天数', () => {
  const defaults = { strictDays: 7, maxDays: 14, lowPercent: 70, lowDays: 20 };
  assert.deepEqual(defaultSettings().volumeConstraint, defaults);
  assert.deepEqual(volumeLimits({}), defaults);
  assert.deepEqual(volumeLimits(undefined), defaults);
  assert.deepEqual(volumeLimits({ volumeConstraint: { strictDays: 3, maxDays: 10, lowPercent: 60.4, lowDays: 12.6 } }), { strictDays: 3, maxDays: 10, lowPercent: 60, lowDays: 13 });
  // 超出范围的截到边界；0、负数、非数字用默认值
  assert.deepEqual(volumeLimits({ volumeConstraint: { strictDays: 100, maxDays: 500, lowPercent: 0, lowDays: -5 } }), { strictDays: 60, maxDays: 60, lowPercent: 70, lowDays: 20 });
  assert.deepEqual(volumeLimits({ volumeConstraint: { strictDays: 'abc', maxDays: null, lowPercent: 'x' } }), { strictDays: 7, maxDays: 14, lowPercent: 70, lowDays: 20 });
  // 采购天数必须小于几天：大于剔除天数时按剔除天数算
  assert.equal(volumeLimits({ volumeConstraint: { strictDays: 20, maxDays: 10 } }).strictDays, 10);
  assert.deepEqual(volumeLimits({ volumeConstraint: { maxDays: 5, lowPercent: 200, lowDays: 99 } }), { strictDays: 5, maxDays: 5, lowPercent: 100, lowDays: 30 });
});

test('矿物类产物买单价格比例：默认 100，取整并限制在 10～200，缺失或不合法用默认值', () => {
  assert.deepEqual(defaultSettings().mineralPurchase, { ratio: 100 });
  assert.equal(mineralBuyRatio({}), 100);
  assert.equal(mineralBuyRatio(undefined), 100);
  assert.equal(mineralBuyRatio({ mineralPurchase: { ratio: 85.6 } }), 86);
  assert.equal(mineralBuyRatio({ mineralPurchase: { ratio: 5 } }), 10);
  assert.equal(mineralBuyRatio({ mineralPurchase: { ratio: 500 } }), 200);
  for (const bad of [0, -20, null, 'x', Number.NaN]) assert.equal(mineralBuyRatio({ mineralPurchase: { ratio: bad } }), 100);
});

test('行星产线星球数估算：指挥中心升级 V 的 CPU / 电网与发射台', () => {
  assert.deepEqual(planetsForPi({}), { planets: 0, cpu: 0, power: 0, launchpads: 0 });
  const small = planetsForPi({ basic: 11 });
  assert.equal(small.planets, 1);
  assert.equal(small.launchpads, 1);
  assert.equal(small.cpu, 11 * 200 + 3600);
  assert.equal(small.power, 11 * 800 + 700);
  // 以前实算过的两档：1 天档 11001 基础 + 6382 高级 ≈ 726 颗；7 天档 ≈ 104 颗
  assert.equal(planetsForPi({ basic: 11001, advanced: 6382 }).planets, 726);
  assert.equal(planetsForPi({ basic: 1575, advanced: 916 }).planets, 104);
  // 只有高科技设施（四级）时同样计入设施与发射台
  assert.deepEqual(planetsForPi({ highTech: 1 }), { planets: 1, cpu: 1100 + 3600, power: 400 + 700, launchpads: 1 });
});

test('按占比分配星球数：取整后合计等于总数，每项与精确值相差不到 1', () => {
  assert.deepEqual(allocateByShare([], 5), []);
  // 5 : 3 : 2 分 10 颗 → 5 / 3 / 2
  assert.deepEqual(allocateByShare([5, 3, 2], 10), [5, 3, 2]);
  // 同样的占比分 7 颗 → 3.5 / 2.1 / 1.4 → 3 / 2 / 1，余下的 1 颗给小数部分最大的 → 4 / 2 / 1
  assert.deepEqual(allocateByShare([5, 3, 2], 7), [4, 2, 1]);
  // 小数部分并列时权重大的优先：3 : 1 分 2 颗 → 1.5 / 0.5 → 2 / 0
  assert.deepEqual(allocateByShare([3, 1], 2), [2, 0]);
  // 小数部分与权重都并列时按传入顺序
  assert.deepEqual(allocateByShare([1, 1], 1), [1, 0]);
  // 总数小于项数时同样按比例分，有的项是 0
  assert.deepEqual(allocateByShare([1, 1, 1], 2), [1, 1, 0]);
  // 零权重的项不分
  assert.deepEqual(allocateByShare([4, 0, 1], 5), [4, 0, 1]);
  // 权重全为 0 时平均分
  assert.deepEqual(allocateByShare([0, 0, 0], 6), [2, 2, 2]);
  // 总数不是正整数时不分配
  for (const bad of [0, -3, Number.NaN, null, undefined, 'x']) assert.deepEqual(allocateByShare([1, 1], bad), [0, 0]);
  // 随机数据：合计恒等于总数，每项与精确值相差不到 1
  let seed = 7;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let round = 0; round < 500; round++) {
    const n = 1 + Math.floor(rand() * 15);
    const weights = Array.from({ length: n }, () => Math.floor(rand() * 1000));
    const total = 1 + Math.floor(rand() * 200);
    const result = allocateByShare(weights, total);
    assert.equal(result.reduce((a, b) => a + b, 0), total);
    const sum = weights.reduce((a, b) => a + b, 0);
    result.forEach((value, i) => {
      const exact = sum > 0 ? (total * weights[i]) / sum : total / n;
      assert.ok(Math.abs(value - exact) < 1, `[${weights.join(',')}] 分 ${total}：第 ${i} 项 ${value} 与精确值 ${exact} 相差达到 1`);
    });
  }
});

test('按星球数反推制造时间：设施装不下时给出最少星球数，能装下时时间随星球数缩短', () => {
  const items = Array.from({ length: 30 }, () => ({ facility: 'basic', facilityHours: 1000 }));
  const none = planetaryScheduleForPlanets(items, 1);
  assert.equal(none.feasible, false);
  assert.equal(none.minPlanets, 2); // 30 种产物每种至少 1 座设施
  const ten = planetaryScheduleForPlanets(items, 10);
  const twenty = planetaryScheduleForPlanets(items, 20);
  assert.equal(ten.feasible, true);
  assert.ok(twenty.days < ten.days);
  assert.equal(ten.facilities.reduce((a, b) => a + b, 0) > 0, true);
  assert.ok(ten.colony.planets <= 10);
  assert.ok(Math.abs(ten.days - Math.max(...ten.times)) < 1e-9);
});
