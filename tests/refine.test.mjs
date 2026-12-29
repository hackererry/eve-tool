import assert from 'node:assert/strict';
import test from 'node:test';
import { marginalUnitCost, planRefining, sourceCandidates, yieldPerBatch } from '../web/refine.js';

// 合成数据：三种矿石、三种矿物。数量参考凡晶石 / 灼烧岩 / 斜长岩。
const TRIT = 10;
const PYE = 11;
const MEX = 12;
const ENTRIES = {
  1: { b: 100, k: 'ore', n: 'Compressed Ore 1', z: '高密度矿 1', m: [[TRIT, 400]] },
  2: { b: 100, k: 'ore', n: 'Compressed Ore 2', z: '高密度矿 2', m: [[TRIT, 150], [PYE, 110]] },
  3: { b: 100, k: 'ore', n: 'Compressed Ore 3', z: '高密度矿 3', m: [[TRIT, 175], [MEX, 70]] },
};
const SOURCES = { [TRIT]: [1, 2, 3], [PYE]: [2], [MEX]: [3] };
const PRICES = { 1: 11, 2: 17, 3: 32 };
const BID = { [TRIT]: 3.5, [PYE]: 14, [MEX]: 57 };
const YIELD = 0.7;
const net = (price) => price * (1 - 0.03375); // 立即出售要交 3.375% 交易税
const args = (demands, extra = {}) => ({
  family: 'ore',
  demands,
  sourcesOf: SOURCES,
  entries: ENTRIES,
  yieldFraction: YIELD,
  batchCost: (srcId) => (PRICES[srcId] == null ? null : PRICES[srcId] * ENTRIES[srcId].b),
  sellValue: (id) => (BID[id] == null ? null : net(BID[id])),
  ...extra,
});
const RIFTER_MINERALS = new Map([
  [TRIT, 28800],
  [PYE, 5400],
  [MEX, 2250],
]);
const byId = (plan) => Object.fromEntries(plan.materials.map((m) => [m.id, m]));

test('每批产量向下取整，与游戏一致', () => {
  assert.equal(yieldPerBatch(ENTRIES[1], TRIT, YIELD), 280);
  assert.equal(yieldPerBatch(ENTRIES[1], TRIT, 0.69575), 278);
  assert.equal(yieldPerBatch(ENTRIES[1], PYE, YIELD), 0);
  assert.equal(yieldPerBatch(ENTRIES[2], PYE, 0.69), 75); // 110 × 0.69 = 75.9
});

test('候选原料按边际成本排序：一批的成本扣掉其它产物的卖出价值，再摊到目标产物上', () => {
  const candidates = sourceCandidates(args(new Map([[TRIT, 1]]), { materialId: TRIT }));
  assert.deepEqual(candidates.map((c) => c.srcId), [1, 3, 2]); // 3.93 < 4.1 < 6.27
  assert.ok(Math.abs(candidates[0].marginal - 1100 / 280) < 1e-9);
  const scordite = candidates.find((c) => c.srcId === 2);
  assert.ok(Math.abs(scordite.marginal - (1700 - 77 * net(14)) / 105) < 1e-9);
  assert.equal(marginalUnitCost(args(new Map([[TRIT, 1]]), { materialId: TRIT })), candidates[0].marginal);
});

test('副产品扣减：为其它矿物提炼时带出的三钛合金抵掉一部分需求，矿石用量下降', () => {
  const plan = planRefining(args(RIFTER_MINERALS));
  const m = byId(plan);
  // 各自独立提炼：三钛 103 批、类晶体 71 批、类银 46 批；后两者带出 13067 个三钛合金，三钛合金只需再提炼 57 批
  assert.equal(m[TRIT].batches, 57);
  assert.equal(m[PYE].batches, 71);
  assert.equal(m[MEX].batches, 46);
  assert.equal(plan.oreCost, 57 * 1100 + 71 * 1700 + 46 * 3200);
  assert.equal(plan.converged, true);
  assert.ok(plan.oreCost < 103 * 1100 + 71 * 1700 + 46 * 3200);
  // 需求全部满足
  for (const material of plan.materials) assert.ok(material.produced >= material.demand);
  assert.ok(byId(plan)[TRIT].surplus > 0);
  // 原料按种类合计
  assert.deepEqual(plan.ores.map((o) => [o.srcId, o.batches, o.units]), [[1, 57, 5700], [2, 71, 7100], [3, 46, 4600]]);
});

test('按比例折算：批数可以是小数，不产生盈余', () => {
  const plan = planRefining(args(RIFTER_MINERALS, { scaled: true }));
  const m = byId(plan);
  assert.equal(plan.scaled, true);
  const scordite = 5400 / 77; // 类晶体胶矿只能由灼烧岩提供，批数是精确的商
  const plagioclase = 2250 / 49;
  assert.ok(Math.abs(m[TRIT].batches - (28800 - scordite * 105 - plagioclase * 122) / 280) < 1e-5); // 批数保留 6 位小数
  for (const material of plan.materials) {
    assert.ok(Math.abs(material.produced - material.demand) < 1e-6);
    assert.equal(material.surplus, 0);
  }
  assert.ok(plan.oreCost < planRefining(args(RIFTER_MINERALS)).oreCost);
});

test('挂单量不足的矿石最多按挂单量使用，不够的部分改用其它矿石；全都挂单不足时放宽上限', () => {
  const supply = (srcId) => (srcId === 1 ? 5000 : null); // 凡晶石只挂了 5000 单位（50 批）
  const candidates = sourceCandidates(args(new Map([[TRIT, 28000]]), { materialId: TRIT, demand: 28000, supply }));
  assert.deepEqual(candidates.map((c) => [c.srcId, c.thin]), [[3, false], [2, false], [1, true]]);
  // 全局最优：便宜的凡晶石用满 50 批后，剩下的用更便宜的灼烧岩补足
  const single = planRefining(args(new Map([[TRIT, 28000]]), { supply }));
  assert.deepEqual(single.ores.map((o) => [o.srcId, o.batches]), [[1, 50], [2, 134]]);
  assert.equal(single.materials[0].srcId, 2);
  // 多产物需求同样遵守挂单上限
  const plan = byId(planRefining(args(RIFTER_MINERALS, { supply })));
  assert.equal(plan[TRIT].srcId, 1);
  assert.equal(plan[TRIT].batches, 50);
  // 需求不大时挂单量够用，仍然选最便宜的
  const small = byId(planRefining(args(new Map([[TRIT, 2800]]), { supply })));
  assert.equal(small[TRIT].srcId, 1);
  // 全都挂单不足（上限为 0）时放宽限制，仍能给出方案
  const none = sourceCandidates(args(new Map([[TRIT, 28000]]), { materialId: TRIT, demand: 28000, supply: () => 1 }));
  assert.equal(none[0].thin, true);
  assert.equal(none[0].srcId, 1);
  const relaxed = planRefining(args(new Map([[TRIT, 28000]]), { supply: () => 1 }));
  assert.equal(relaxed.oreCost, 110000);
  assert.deepEqual(relaxed.ores.map((o) => [o.srcId, o.batches]), [[1, 100]]);
});

test('手动指定的原料优先，其它产物仍自动选择', () => {
  const plan = byId(planRefining(args(RIFTER_MINERALS, { pinned: { [TRIT]: 2 } })));
  assert.equal(plan[TRIT].srcId, 2);
  assert.equal(plan[MEX].srcId, 3);
});

test('没有市价的原料不参与；全部原料都买不到的产物列为无法提炼', () => {
  const plan = planRefining(
    args(new Map([[TRIT, 100], [PYE, 100], [MEX, 100]]), {
      batchCost: (srcId) => (srcId === 1 ? 1100 : null),
    }),
  );
  assert.deepEqual(plan.materials.map((m) => m.id), [TRIT]);
  assert.deepEqual(plan.unrefinable, [PYE, MEX]);
});

test('一种矿石同时带出多种产物时，只需要提炼一次', () => {
  // 矿石 1 和 2 都各出 100 个 21 和 100 个 22
  const entries = { 1: { b: 1, k: 'ore', n: 'Compressed Ore 1', z: '高密度矿 1', m: [[21, 100], [22, 100]] }, 2: { b: 1, k: 'ore', n: 'Compressed Ore 2', z: '高密度矿 2', m: [[22, 100], [21, 100]] } };
  const plan = planRefining({
    family: 'ore',
    demands: new Map([[21, 100], [22, 100]]),
    sourcesOf: { 21: [1, 2], 22: [1, 2] },
    entries,
    yieldFraction: 1,
    batchCost: () => 1000,
    sellValue: () => 0,
  });
  const total = (id) => plan.materials.find((m) => m.id === id);
  assert.ok(total(21).produced >= 100 && total(22).produced >= 100);
  assert.equal(plan.oreCost, 1000);
  assert.equal(plan.converged, true);
});

test('互相带出的矿石组合：全局最优直接选出最便宜的两种，不再来回迭代', () => {
  // 三种产物互相带出下一个：X 出 21 + 22，Y 出 22 + 23，Z 出 23 + 21。
  const entries = {
    10: { b: 1, k: 'ore', n: 'Compressed Ore 10', z: '高密度矿 10', m: [[21, 100], [22, 100]] },
    11: { b: 1, k: 'ore', n: 'Compressed Ore 1', z: '高密度矿 1', m: [[22, 100], [23, 100]] },
    12: { b: 1, k: 'ore', n: 'Compressed Ore 2', z: '高密度矿 2', m: [[23, 100], [21, 100]] },
  };
  const plan = planRefining({
    family: 'ore',
    demands: new Map([[21, 100], [22, 100], [23, 100]]),
    sourcesOf: { 21: [10], 22: [11], 23: [12] },
    entries,
    yieldFraction: 1,
    batchCost: (srcId) => ({ 10: 1000, 11: 1100, 12: 900 })[srcId],
    sellValue: () => 0,
  });
  const total = (id) => plan.materials.find((m) => m.id === id);
  for (const id of [21, 22, 23]) assert.ok(total(id).produced >= 100, `${id} 产量 ${total(id).produced}`);
  assert.equal(plan.converged, true);
  assert.equal(plan.solver, 'global');
  assert.equal(plan.oreCost, 1900); // X + Z 即可覆盖三种产物，比 X + Y + Z 便宜
  assert.deepEqual(plan.ores.map((o) => o.srcId), [10, 12]);
});

test('全局最优会选组合矿石，而不是每种产物各自选最便宜的单独矿石', () => {
  // A 只出 21、B 只出 22，各 100 成本；C 同时出 21 和 22，成本 150。
  const entries = {
    1: { b: 1, k: 'ore', n: 'Compressed Ore 1', z: '高密度矿 1', m: [[21, 100]] },
    2: { b: 1, k: 'ore', n: 'Compressed Ore 2', z: '高密度矿 2', m: [[22, 100]] },
    3: { b: 1, k: 'ore', n: 'Compressed Ore 3', z: '高密度矿 3', m: [[21, 100], [22, 100]] },
  };
  const plan = planRefining({
    family: 'ore',
    demands: new Map([[21, 100], [22, 100]]),
    sourcesOf: { 21: [1, 3], 22: [2, 3] },
    entries,
    yieldFraction: 1,
    batchCost: (srcId) => (srcId === 3 ? 150 : 100),
    sellValue: () => 0,
  });
  assert.equal(plan.solver, 'global');
  assert.equal(plan.oreCost, 150);
  assert.deepEqual(plan.ores.map((o) => [o.srcId, o.batches]), [[3, 1]]);
});

test('提炼用原料只选择高密度矿，普通矿石不在候选里也不参与规划', () => {
  // 矿石 1 是高密度矿（较贵），矿石 2 是普通矿石（更便宜）
  const entries = {
    1: { b: 100, k: 'ore', n: 'Compressed Veldspar', z: '高密度凡晶石', m: [[TRIT, 400]] },
    2: { b: 100, k: 'ore', n: 'Veldspar', z: '凡晶石', m: [[TRIT, 400]] },
  };
  const custom = {
    family: 'ore',
    demands: new Map([[TRIT, 2800]]),
    sourcesOf: { [TRIT]: [1, 2] },
    entries,
    yieldFraction: YIELD,
    batchCost: (srcId) => (srcId === 1 ? 2000 : 100),
    sellValue: () => 0,
  };
  const candidates = sourceCandidates({ ...custom, materialId: TRIT, demand: 2800 });
  assert.deepEqual(candidates.map((c) => c.srcId), [1]);
  const plan = planRefining(custom);
  assert.deepEqual(plan.ores.map((o) => o.srcId), [1]);
  assert.deepEqual(plan.materials.map((m) => m.srcId), [1]);
});

test('手动指定某种产物的矿石时，会强制该矿石提炼出足够覆盖该产物需求的批数', () => {
  const plan = planRefining(
    args(RIFTER_MINERALS, {
      pinned: { [TRIT]: 2 },
      scaled: true,
    }),
  );
  const m = byId(plan);
  assert.equal(m[TRIT].srcId, 2);
  assert.ok(m[TRIT].produced >= m[TRIT].demand - 1e-6);
  assert.ok(m[TRIT].batches * m[TRIT].per >= m[TRIT].demand - 1e-3);
});
