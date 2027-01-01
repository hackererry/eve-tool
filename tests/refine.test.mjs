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

test('选矿不参考挂单量：传入 supply 也不影响候选排序与方案', () => {
  const supply = (srcId) => (srcId === 1 ? 5000 : null);
  const baseArgs = args(new Map([[TRIT, 28000]]));
  const candidates = sourceCandidates({ ...baseArgs, materialId: TRIT, demand: 28000, supply });
  assert.deepEqual(candidates.map((c) => c.srcId), [1, 3, 2]);
  assert.ok(candidates.every((c) => !('thin' in c)));
  const withSupply = planRefining(args(new Map([[TRIT, 28000]]), { supply }));
  const withoutSupply = planRefining(baseArgs);
  assert.equal(withSupply.oreCost, withoutSupply.oreCost);
  assert.deepEqual(withSupply.ores, withoutSupply.ores);
  assert.deepEqual(byId(planRefining(args(RIFTER_MINERALS, { supply }))), byId(planRefining(args(RIFTER_MINERALS))));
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

// ---- 成交量约束（7/30 日日均成交量，采购天数 <7 天，>14 天剔除） -----------------------
const MAT = 21;
const volEntries = {
  1: { b: 100, k: 'ore', n: 'Compressed Ore 1', z: '高密度矿 1', m: [[MAT, 100]] },
  2: { b: 100, k: 'ore', n: 'Compressed Ore 2', z: '高密度矿 2', m: [[MAT, 100]] },
};
const volArgs = (demand, extra = {}) => ({
  family: 'ore',
  demands: new Map([[MAT, demand]]),
  sourcesOf: { [MAT]: [1, 2] },
  entries: volEntries,
  yieldFraction: 1,
  batchCost: (srcId) => (srcId === 1 ? 100 : 200),
  sellValue: () => 0,
  scaled: false,
  ...extra,
});

test('成交量约束：dailyVolume = min(7日均, 30日均)，采购天数 <7 天并优先便宜矿', () => {
  // 每批耗 100 单位矿、产 100 个产物；需求 700 个 → 7 批
  // 矿 1 便宜但日均可买量 min(50,100)=50 → 7 天最多 350 单位（3 批），其余用矿 2
  const plan = planRefining(
    volArgs(700, {
      volumeOf: (srcId) => (srcId === 1 ? { avg7: 50, avg30: 100 } : { avg7: 1000, avg30: 1000 }),
    }),
  );
  assert.equal(plan.volumeStatus, 'strict');
  assert.equal(plan.solver, 'global');
  const ores = Object.fromEntries(plan.ores.map((o) => [o.srcId, o]));
  assert.equal(ores[1].batches, 3);
  assert.equal(ores[1].units, 300);
  assert.equal(ores[1].avg7, 50);
  assert.equal(ores[1].avg30, 100);
  assert.equal(ores[1].dailyVolume, 50);
  assert.equal(ores[1].days, 6);
  assert.equal(ores[2].batches, 4);
  assert.equal(plan.oreCost, 3 * 100 + 4 * 200);
});

test('成交量约束：无成交矿石被剔除，仍用其它矿石完成方案', () => {
  const plan = planRefining(
    volArgs(200, {
      volumeOf: (srcId) => (srcId === 1 ? { avg7: 0, avg30: 0 } : { avg7: 1000, avg30: 1000 }),
    }),
  );
  assert.equal(plan.volumeStatus, 'strict');
  assert.deepEqual(plan.ores.map((o) => o.srcId), [2]);
  assert.equal(plan.oreCost, 400);
  assert.equal(plan.excludedOres.length, 1);
  assert.equal(plan.excludedOres[0].srcId, 1);
  assert.equal(plan.excludedOres[0].reason, 'noVolume');
});

test('成交量约束：7 天无解时放宽到 14 天并标记 relaxed', () => {
  // 只有矿 1：日均量 20 → 7 天最多买 140 单位（1.4 批），需求 2 批；14 天可买 280 单位（10 天完成）
  const plan = planRefining(
    volArgs(200, {
      sourcesOf: { [MAT]: [1] },
      volumeOf: () => ({ avg7: 20, avg30: 20 }),
    }),
  );
  assert.equal(plan.volumeStatus, 'relaxed');
  assert.deepEqual(plan.ores.map((o) => [o.srcId, o.batches, o.units, o.days]), [[1, 2, 200, 10]]);
  assert.equal(plan.oreCost, 200);
});

test('成交量约束：放宽到 14 天时，每种矿石的用量不超过 14 天可买量', () => {
  // 矿 1 便宜但日均量 8：14 天最多买 112 单位（整批 1 批，12.5 天）；其余 1 批用矿 2（日均量 20，5 天）
  const plan = planRefining(
    volArgs(200, {
      volumeOf: (srcId) => (srcId === 1 ? { avg7: 8, avg30: 8 } : { avg7: 20, avg30: 20 }),
    }),
  );
  assert.equal(plan.volumeStatus, 'relaxed');
  assert.deepEqual(plan.ores.map((o) => [o.srcId, o.batches, o.units, o.days]), [[1, 1, 100, 12.5], [2, 1, 100, 5]]);
  assert.equal(plan.oreCost, 300); // 比整块剔除矿 1、改用 2 批矿 2（400）便宜
  assert.deepEqual(plan.excludedOres, []);
  assert.equal(plan.materials[0].shortfall, 0);
});

test('成交量约束：14 天也买不够时不再回退原方案，缺口按直接购买补足并标记 supplement', () => {
  // 只有矿 1，日均量 8：14 天最多买 112 单位（1 批，产 100 个），需求 200 → 缺口 100 个按单价 150 直接购买
  const plan = planRefining(
    volArgs(200, {
      sourcesOf: { [MAT]: [1] },
      volumeOf: () => ({ avg7: 8, avg30: 8 }),
      purchaseCost: () => 150,
    }),
  );
  assert.equal(plan.volumeStatus, 'supplement');
  assert.equal(plan.volumeConstrained, true);
  assert.deepEqual(plan.ores.map((o) => [o.srcId, o.batches, o.units, o.days]), [[1, 1, 100, 12.5]]);
  assert.ok(plan.ores.every((o) => o.days <= 14));
  assert.equal(plan.oreCost, 100);
  assert.equal(plan.materials[0].produced, 100);
  assert.equal(plan.materials[0].refined, 100);
  assert.equal(plan.materials[0].shortfall, 100);
  assert.equal(plan.purchaseCost, 15000);
  assert.deepEqual(plan.unmet, []);
  assert.equal(plan.fallbackReason, undefined);
});

test('成交量约束：按比例折算时缺口是精确的差', () => {
  // 14 天最多买 112 单位 = 1.12 批，提炼出 112 个，缺口 88 个
  const plan = planRefining(
    volArgs(200, {
      sourcesOf: { [MAT]: [1] },
      scaled: true,
      volumeOf: () => ({ avg7: 8, avg30: 8 }),
      purchaseCost: () => 150,
    }),
  );
  assert.equal(plan.volumeStatus, 'supplement');
  assert.deepEqual(plan.ores.map((o) => [o.srcId, o.batches, o.units]), [[1, 1.12, 112]]);
  const m = plan.materials[0];
  assert.ok(Math.abs(m.produced - 112) < 1e-6 && Math.abs(m.shortfall - 88) < 1e-6, `产量 ${m.produced} 缺口 ${m.shortfall}`);
  assert.equal(plan.purchaseCost, 13200);
});

test('成交量约束：容量足够的产物仍然全部提炼，缺少的产物只在划算时用矿石', () => {
  // 产物 21 只能由矿 1（14 天上限 1 批 → 容量 100）和矿 3（每批只出 1 个，1000/个，14 天上限 14 批）提炼，
  // 合计容量 114 < 需求 1000；产物 22 由矿 2 提炼（2/个），虽然直接购买只要 1/个，但容量足够，仍然全部提炼
  const plan = planRefining({
    family: 'ore',
    demands: new Map([[21, 1000], [22, 1000]]),
    sourcesOf: { 21: [1, 3], 22: [2] },
    entries: {
      1: { b: 100, k: 'ore', n: 'Compressed Ore 1', z: '高密度矿 1', m: [[21, 100]] },
      2: { b: 100, k: 'ore', n: 'Compressed Ore 2', z: '高密度矿 2', m: [[22, 100]] },
      3: { b: 100, k: 'ore', n: 'Compressed Ore 3', z: '高密度矿 3', m: [[21, 1]] },
    },
    yieldFraction: 1,
    batchCost: (srcId) => ({ 1: 100, 2: 200, 3: 1000 })[srcId],
    sellValue: () => 0,
    scaled: false,
    volumeOf: (srcId) => ({ 1: { avg7: 8, avg30: 8 }, 2: { avg7: 1000, avg30: 1000 }, 3: { avg7: 100, avg30: 100 } })[srcId],
    purchaseCost: (materialId) => ({ 21: 150, 22: 1 })[materialId],
  });
  assert.equal(plan.volumeStatus, 'supplement');
  assert.deepEqual(plan.ores.map((o) => [o.srcId, o.batches]), [[1, 1], [2, 10]]);
  assert.deepEqual(
    plan.materials.map((m) => [m.id, m.refined, m.shortfall]),
    [
      [21, 100, 900],
      [22, 1000, 0],
    ],
  );
  assert.equal(plan.oreCost, 100 + 2000);
  assert.equal(plan.purchaseCost, 900 * 150); // 产物 22 没有直接购买；产物 21 不用矿 3（1000/个 贵于 150/个）
});

test('成交量约束：缺口产物买不到时尽力提炼，剩余缺口记为 unmet', () => {
  // 没有给单价（或单价为 0 / null）的产物买不到：只能把矿 1 用到上限，剩下 100 个无法获得
  for (const purchaseCost of [undefined, () => null, () => 0]) {
    const plan = planRefining(volArgs(200, { sourcesOf: { [MAT]: [1] }, volumeOf: () => ({ avg7: 8, avg30: 8 }), ...(purchaseCost ? { purchaseCost } : {}) }));
    assert.equal(plan.volumeStatus, 'supplement');
    assert.deepEqual(plan.ores.map((o) => [o.srcId, o.batches]), [[1, 1]]);
    assert.equal(plan.materials[0].shortfall, 100);
    assert.equal(plan.purchaseCost, 0);
    assert.deepEqual(plan.unmet, [{ id: MAT, qty: 100 }]);
  }
});

test('成交量约束：手动指定的矿石用到成交量上限，缺口直接购买并记录', () => {
  const plan = planRefining(
    volArgs(200, {
      sourcesOf: { [MAT]: [1] },
      pinned: { [MAT]: 1 },
      volumeOf: () => ({ avg7: 8, avg30: 8 }),
      purchaseCost: () => 150,
    }),
  );
  assert.equal(plan.volumeStatus, 'supplement');
  assert.deepEqual(plan.ores.map((o) => [o.srcId, o.batches]), [[1, 1]]);
  assert.equal(plan.materials[0].srcId, 1);
  assert.equal(plan.materials[0].shortfall, 100);
  assert.deepEqual(plan.pinLimited, [{ materialId: MAT, srcId: 1, batches: 1, neededBatches: 2, capDays: 14, excluded: false }]);
});

test('成交量约束：手动指定的矿石在 7 天内买不到一批时改用其它矿石，并记录原因', () => {
  // 矿 1 日均量 8：7 天最多 56 单位，不到一批；矿 2 日均量 40，5 天买齐
  const plan = planRefining(
    volArgs(200, {
      pinned: { [MAT]: 1 },
      volumeOf: (srcId) => (srcId === 1 ? { avg7: 8, avg30: 8 } : { avg7: 40, avg30: 40 }),
    }),
  );
  assert.equal(plan.volumeStatus, 'strict');
  assert.deepEqual(plan.ores.map((o) => [o.srcId, o.batches]), [[2, 2]]);
  assert.equal(plan.materials[0].srcId, 2);
  assert.deepEqual(plan.pinLimited, [{ materialId: MAT, srcId: 1, batches: 0, neededBatches: 2, capDays: 7, excluded: false }]);
});

test('成交量约束：被成交量规则剔除的手动指定矿石不使用，并在剔除清单里标注', () => {
  const plan = planRefining(
    volArgs(200, {
      pinned: { [MAT]: 1 },
      volumeOf: (srcId) => (srcId === 1 ? { avg7: 0, avg30: 0 } : { avg7: 1000, avg30: 1000 }),
    }),
  );
  assert.equal(plan.volumeStatus, 'strict');
  assert.deepEqual(plan.ores.map((o) => o.srcId), [2]);
  assert.equal(plan.materials[0].srcId, 2);
  assert.deepEqual(plan.pinLimited, [{ materialId: MAT, srcId: 1, batches: 0, neededBatches: 2, capDays: 7, excluded: true }]);
  assert.equal(plan.excludedOres[0].pinned, true);
});

test('未传 volumeOf 时保持原行为（不做成交量约束，也没有缺口）', () => {
  const plan = planRefining(volArgs(200, { sourcesOf: { [MAT]: [1] } }));
  assert.equal(plan.volumeConstrained, undefined);
  assert.equal(plan.volumeStatus, undefined);
  assert.deepEqual(plan.ores.map((o) => o.srcId), [1]);
  assert.equal(plan.ores[0].days, undefined);
  assert.equal(plan.materials[0].shortfall, 0);
  assert.equal(plan.purchaseCost, 0);
  assert.deepEqual(plan.unmet, []);
  assert.deepEqual(plan.pinLimited, []);
});

// ---- 成交稳定性：近 30 天里日成交量低于 30 日均值一定比例的天数太多的矿石剔除 ----------------
/** 最近 30 天的成交历史：前 low 天每天成交 100，其余每天 1000；7 日、30 日均量按它算。 */
const history = (low) => {
  const days = Array.from({ length: 30 }, (_, i) => (i < low ? 100 : 1000));
  return { avg7: 1000, avg30: days.reduce((sum, v) => sum + v, 0) / 30, days };
};

test('成交量约束：近 30 天里低成交天数达到阈值的矿石剔除（unstable），两个阈值可调', () => {
  // 矿 1 有 20 天低于均值的 70%，矿 2 有 19 天
  const volumeOf = (srcId) => (srcId === 1 ? history(20) : history(19));
  const plan = planRefining(volArgs(200, { volumeOf }));
  assert.equal(plan.volumeStatus, 'strict');
  assert.deepEqual(plan.ores.map((o) => [o.srcId, o.lowDays]), [[2, 19]]);
  assert.equal(plan.excludedOres.length, 1);
  assert.equal(plan.excludedOres[0].srcId, 1);
  assert.equal(plan.excludedOres[0].reason, 'unstable');
  assert.equal(plan.excludedOres[0].lowDays, 20);
  assert.equal(plan.excludedOres[0].dailyVolume, 400); // 30 日均量 (20 × 100 + 10 × 1000) / 30
  // 天数阈值放宽到 25 天：两种都保留，选便宜的那种 → 用矿 1
  const loose = planRefining(volArgs(200, { volumeOf, volumeConstraint: { lowDays: 25 } }));
  assert.deepEqual(loose.ores.map((o) => [o.srcId, o.lowDays]), [[1, 20]]);
  // 天数阈值收紧到 19 天：两种都剔除，缺口全部直接购买，不会退回到使用它们
  const tight = planRefining(volArgs(200, { volumeOf, volumeConstraint: { lowDays: 19 }, purchaseCost: () => 150 }));
  assert.deepEqual(tight.ores, []);
  assert.equal(tight.volumeStatus, 'supplement');
  assert.equal(tight.materials[0].shortfall, 200);
  assert.equal(tight.purchaseCost, 30000);
  assert.deepEqual(
    tight.excludedOres.map((o) => [o.srcId, o.reason]),
    [
      [1, 'unstable'],
      [2, 'unstable'],
    ],
  );
  // 低成交的判定比例可调：按 20% 算时矿 1 一天都不算低
  const wide = planRefining(volArgs(200, { volumeOf, volumeConstraint: { lowPercent: 20 } }));
  assert.deepEqual(wide.ores.map((o) => [o.srcId, o.lowDays]), [[1, 0]]);
  // 没有每日明细时不做这项过滤
  const noHistory = planRefining(volArgs(200, { volumeOf: () => ({ avg7: 1000, avg30: 1000 }) }));
  assert.equal(noHistory.ores[0].lowDays, null);
  assert.deepEqual(noHistory.excludedOres, []);
});

test('成交量约束：采购天数“必须小于”和“超过即剔除”的天数可调', () => {
  // 日均 20：2 批（200 单位）要买 10 天。默认 7 天买不齐 → 放宽；“必须小于”改成 12 天 → 直接满足
  const slow = () => ({ avg7: 20, avg30: 20 });
  const only = { sourcesOf: { [MAT]: [1] } };
  assert.equal(planRefining(volArgs(200, { ...only, volumeOf: slow })).volumeStatus, 'relaxed');
  const lenient = planRefining(volArgs(200, { ...only, volumeOf: slow, volumeConstraint: { strictDays: 12 } }));
  assert.equal(lenient.volumeStatus, 'strict');
  assert.deepEqual(lenient.ores.map((o) => [o.srcId, o.batches, o.days]), [[1, 2, 10]]);
  // 日均 8：2 批要买 25 天。默认 14 天能买 112 单位（1 批）：用到上限，缺口直接购买
  const sparse = () => ({ avg7: 8, avg30: 8 });
  const base = planRefining(volArgs(200, { ...only, volumeOf: sparse, purchaseCost: () => 150 }));
  assert.deepEqual(base.ores.map((o) => o.batches), [1]);
  assert.equal(base.materials[0].shortfall, 100);
  // 剔除天数改成 8：8 天只能买 64 单位，不到一批 → 整种剔除，缺口全部直接购买
  const shorter = planRefining(volArgs(200, { ...only, volumeOf: sparse, purchaseCost: () => 150, volumeConstraint: { maxDays: 8 } }));
  assert.deepEqual(shorter.ores, []);
  assert.equal(shorter.materials[0].shortfall, 200);
  assert.equal(shorter.excludedOres[0].reason, 'overMax');
  assert.equal(shorter.excludedOres[0].days, 12.5); // 买一批（100 单位）就要 12.5 天
  // “必须小于”大于剔除天数时按剔除天数算：矿 1 日均 50，仍然最多用 7 天的量（3 批），其余用矿 2
  const capped = planRefining(
    volArgs(700, {
      volumeOf: (srcId) => (srcId === 1 ? { avg7: 50, avg30: 100 } : { avg7: 1000, avg30: 1000 }),
      volumeConstraint: { strictDays: 60, maxDays: 7 },
    }),
  );
  assert.equal(capped.volumeStatus, 'strict');
  assert.deepEqual(capped.ores.map((o) => [o.srcId, o.batches]), [[1, 3], [2, 4]]);
});
