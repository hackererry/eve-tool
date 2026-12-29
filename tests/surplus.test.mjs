import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Sde } from '../src/sde.mjs';
import { recommendSurplus } from '../src/surplus.mjs';
import { defaultSettings } from '../web/rules.js';

const DATA_DIR = fileURLToPath(new URL('../data/sde/', import.meta.url));
const skipReason = existsSync(`${DATA_DIR}meta.json`) ? false : '尚未导入 SDE 数据，先运行 npm run import';
const CAESIUM = 16647; // 苄（卫星矿产物），只有少数配方直接消耗它
const HUB = { id: 'jita', name: 'Jita 4-4', stationId: 60003760, regionId: 10000002 };

function makeEntry(price) {
  return { sell: price, buy: price, sellP5: price, buyP95: price, sellWavg: price, buyWavg: price, sellVol: 1e9, buyVol: 1e9, sellAdjusted: false, buyAdjusted: false, expiresAt: Date.now() + 3_600_000 };
}

test('余料消化推荐：找出直接消耗盈余产物的配方并按增量利润排序', { skip: skipReason }, async () => {
  const sde = new Sde(DATA_DIR).load();
  // 找出直接消耗苄的成品（测试用：成品卖 10 亿、其他原料都卖 1 ISK）
  const productIds = new Set();
  for (const [productId, recipes] of sde.recipesByProduct) {
    for (const recipe of recipes) {
      if ((recipe.k === 'manufacture' || recipe.k === 'reaction') && recipe.mats?.some(([id]) => id === CAESIUM)) productIds.add(productId);
    }
  }
  assert.ok(productIds.size > 0);
  const market = {
    async prices(hub, ids) {
      const prices = {};
      for (const id of ids) prices[id] = makeEntry(productIds.has(id) ? 1e9 : 1);
      return { provider: 'test', stale: false, prices, missing: [] };
    },
    async adjustedPrices() {
      return { data: {}, stale: false };
    },
  };
  const surplusQty = 100000;
  const result = await recommendSurplus({
    sde,
    market,
    hub: HUB,
    settings: { ...defaultSettings(), costIndex: { manufacturing: 0.01, reaction: 0.01, invention: 0.01, copying: 0.01 } },
    surplus: [{ id: CAESIUM, qty: surplusQty }],
    limit: 10,
  });
  assert.ok(result.scanned > 0);
  assert.ok(result.items.length > 0);
  const first = result.items[0];
  assert.ok(productIds.has(first.productId));
  assert.ok(first.category && Number.isInteger(first.category.id));
  assert.ok(first.profitPerRun > 0);
  assert.ok(first.runs >= 1);
  assert.equal(first.totalProfit, first.profitPerRun * first.runs);
  const consumed = first.consumed.find((c) => c.id === CAESIUM);
  assert.ok(consumed && consumed.qty > 0);
  assert.ok(consumed.opportunityUnit > 0, '盈余产物应按买一价作为机会成本');
  assert.equal(first.runs, Math.floor(surplusQty / consumed.qty));
  // 排序：总增量利润从高到低
  for (let i = 1; i < result.items.length; i++) assert.ok(result.items[i - 1].totalProfit >= result.items[i].totalProfit);
});

test('余料消化推荐：没有余料或价格无法盈利时不返回方案', { skip: skipReason }, async () => {
  const sde = new Sde(DATA_DIR).load();
  const market = {
    async prices(hub, ids) {
      return { provider: 'test', stale: false, prices: Object.fromEntries(ids.map((id) => [id, makeEntry(1)])), missing: [] };
    },
    async adjustedPrices() {
      return { data: {}, stale: false };
    },
  };
  const empty = await recommendSurplus({ sde, market, hub: HUB, surplus: [], settings: defaultSettings() });
  assert.deepEqual(empty.items, []);
  assert.equal(empty.scanned, 0);
  const unprofitable = await recommendSurplus({
    sde,
    market,
    hub: HUB,
    surplus: [{ id: CAESIUM, qty: 1000 }],
    settings: { ...defaultSettings(), costIndex: { manufacturing: 0.01, reaction: 0.01, invention: 0.01, copying: 0.01 } },
  });
  assert.ok(unprofitable.scanned > 0);
  assert.deepEqual(unprofitable.items, []);
});
