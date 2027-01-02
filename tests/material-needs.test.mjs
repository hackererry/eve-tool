import assert from 'node:assert/strict';
import test from 'node:test';
import { calculate } from '../web/engine.js';
import { netMaterialNeeds } from '../web/material-needs.js';

/** 造一条可展开路线：每 run 产出 out，消耗 inputs 中的数量。 */
function makeRoute(id, inputs, { out = 1, method = 'manufacture', scaled = false } = {}) {
  return {
    id, zh: `物品 ${id}`, en: `Item ${id}`, cls: 'other', method, k: method, tech: 1,
    expandable: true, out, inputIds: inputs.map((i) => i.id), scaledIntermediate: scaled,
    runsFor: (qty) => (scaled ? qty / out : Math.ceil(qty / out - 1e-9)),
    inputsFor: (runs) => inputs.map((i) => ({ ...i, qty: runs * i.perRun })),
  };
}

const terminalRoute = (id, method, cls = 'other') => ({
  id, zh: `物品 ${id}`, en: `Item ${id}`, cls, method, expandable: false,
  inputIds: [], inputsFor: () => [], runsFor: () => 0, scaledIntermediate: false,
});

const byId = (rows) => new Map(rows.map((row) => [row.id, row]));

test('中间产物先扣库存，只补造缺口并同步减少下级材料；成品库存不抵扣', () => {
  const routes = new Map([
    [1, makeRoute(1, [{ id: 2, perRun: 10 }])],
    [2, makeRoute(2, [{ id: 3, perRun: 2 }])],
    [3, terminalRoute(3, 'buy')],
  ]);
  const { rows } = netMaterialNeeds(routes, [{ id: 1, qty: 10 }], new Map([[1, 5], [2, 60], [3, 30]]));
  const map = byId(rows);
  assert.equal(map.get(2).demand, 100);
  assert.equal(map.get(2).fromStock, 60);
  assert.equal(map.get(2).needed, 40);
  assert.equal(map.get(2).produced, 40);
  assert.equal(map.get(3).demand, 80);
  assert.equal(map.get(3).needed, 50);
  assert.equal(map.has(1), false);
});

test('整批取整的余量和已有库存分开记录', () => {
  const routes = new Map([
    [1, makeRoute(1, [{ id: 2, perRun: 15 }])],
    [2, makeRoute(2, [{ id: 3, perRun: 3 }], { out: 10 })],
    [3, terminalRoute(3, 'buy')],
  ]);
  const { rows } = netMaterialNeeds(routes, [{ id: 1, qty: 1 }], new Map([[2, 2], [3, 2]]));
  const map = byId(rows);
  assert.equal(map.get(2).needed, 13);
  assert.equal(map.get(2).runs, 2);
  assert.equal(map.get(2).produced, 20);
  assert.equal(map.get(2).surplus, 7);
  assert.equal(map.get(2).stockSurplus, 0);
  assert.equal(map.get(3).demand, 6);
  assert.equal(map.get(3).needed, 4);
});

test('同一中间产物被不同成品和不同深度共用时，先汇总需求再扣库存', () => {
  const routes = new Map([
    [1, makeRoute(1, [{ id: 4, perRun: 10 }, { id: 2, perRun: 5 }])],
    [5, makeRoute(5, [{ id: 2, perRun: 5 }])],
    [2, makeRoute(2, [{ id: 4, perRun: 3 }])],
    [4, terminalRoute(4, 'buy')],
  ]);
  const { rows } = netMaterialNeeds(routes, [{ id: 1, qty: 1 }, { id: 5, qty: 1 }], new Map([[4, 15]]));
  const row4 = byId(rows).get(4);
  assert.equal(row4.demand, 40);
  assert.equal(row4.fromStock, 15);
  assert.equal(row4.needed, 25);
});

test('提炼产物整项扣库存，不再展开', () => {
  const routes = new Map([
    [1, makeRoute(1, [{ id: 2, perRun: 100 }])],
    [2, terminalRoute(2, 'refine', 'mineral')],
  ]);
  const { rows } = netMaterialNeeds(routes, [{ id: 1, qty: 1 }], new Map([[2, 30]]));
  const row = byId(rows).get(2);
  assert.equal(row.kind, 'raw');
  assert.equal(row.method, 'refine');
  assert.equal(row.needed, 70);
  assert.equal(rows.length, 1);
});

test('引擎提供当前方案的路线，供库存重算使用', () => {
  const item = (id, recipes = []) => ({ id, en: `Item ${id}`, zh: `物品 ${id}`, cls: 'other', tradable: true, cat: 7, grp: 1, recipes });
  const manufacture = (mats) => ({ k: 'manufacture', bp: 9000, out: 1, time: 600, mats, skills: [], maxRuns: 100, tech: 1, bpo: true });
  const result = calculate({
    products: [{ id: 1, qty: 10 }],
    nodes: { 1: item(1, [manufacture([[2, 2]])]), 2: item(2, [manufacture([[3, 5]])]), 3: item(3) },
    decisions: { 2: { kind: 'make' } },
    priceOf: () => 10,
    adjustedOf: () => 10,
    volumeOf: () => 1,
    settings: { mode: 'make', batchMode: 'exact', blueprint: { t1: { me: 0, te: 20 } } },
  });
  const { rows } = netMaterialNeeds(result.materialRoutes, result.products, new Map([[2, 12], [3, 15]]));
  const map = byId(rows);
  assert.equal(map.get(2).needed, 8);
  assert.equal(map.get(2).produced, 8);
  assert.equal(map.get(3).demand, 40);
  assert.equal(map.get(3).needed, 25);
});
