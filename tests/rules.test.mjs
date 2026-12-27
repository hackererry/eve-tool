import assert from 'node:assert/strict';
import test from 'node:test';
import {
  brokerFeeRate,
  buildFacilities,
  estimateFill,
  inventionProbability,
  jobFee,
  materialQuantity,
  mergeSettings,
  reprocessingYield,
  rigBonuses,
  salesTaxRate,
  scrapYield,
  securityMultiplier,
  splitRuns,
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

test('市场深度：数量不超过挂单量的 5% 时是最优价，达到挂单总量时是加权均价', () => {
  const entry = { sell: 100, sellVol: 1000, sellWavg: 200, buy: 90, buyVol: 500, buyWavg: 50 };
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≈ ${expected}`);
  assert.equal(estimateFill(entry, 'sell', 1), 100);
  assert.equal(estimateFill(entry, 'sell', 50), 100); // 正好 5%
  near(estimateFill(entry, 'sell', 525), 150); // 5% ~ 100% 之间线性：份额 (0.525 − 0.05) / 0.95 = 0.5
  near(estimateFill(entry, 'sell', 1000), 200);
  near(estimateFill(entry, 'sell', 5000), 200);
  near(estimateFill(entry, 'buy', 262.5), 70); // 份额 0.5：90 − 40 × 0.5
  assert.equal(estimateFill({ sell: 100 }, 'sell', 1e9), 100); // 没有深度信息时退回最优价
  assert.equal(estimateFill(null, 'sell', 1), null);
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
