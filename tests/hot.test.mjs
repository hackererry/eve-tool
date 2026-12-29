import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CACHE_VERSION, HotProductsService, dailyAverages, filterAbnormalOrders } from '../src/hot.mjs';

const DAY = 86_400_000;
const TODAY_MS = Date.parse('2026-12-28T10:00:00Z');
const TODAY = '2026-12-28';
const dayBefore = (offset) => new Date(TODAY_MS - offset * DAY).toISOString().slice(0, 10);

/** 生成从昨天往前连续 days 天的历史行；volume 可以是数字或 (offset) => 数字。 */
function historyRows(volume, { days = 40, average = 100 } = {}) {
  return Array.from({ length: days }, (_, i) => {
    const offset = i + 1;
    return { date: dayBefore(offset), volume: typeof volume === 'function' ? volume(offset) : volume, average, highest: average, lowest: average, order_count: 10 };
  });
}

/** 假的 SDE：只实现热门榜用到的查询。 */
function fakeSde(items) {
  const byId = new Map(items.map((item) => [item.id, item]));
  return {
    searchIndex: items.map(({ id, en, zh }) => ({ id, en, zh })),
    tradable: (id) => byId.get(id)?.tradable !== false,
    type: (id) => {
      const item = byId.get(id);
      return [item.en, item.zh, 1, 1, 1, 1, 1, item.tech ?? 1, true, item.cls ?? 'other'];
    },
    categoryId: (id) => byId.get(id)?.category ?? 7,
    categories: { 4: ['Material', '材料'], 6: ['Ship', '舰船'], 7: ['Module', '装备'], 18: ['Drone', '无人机'] },
  };
}

function aggregateRow({ sellVol = 100, orderCount = 5, sellMin = 1000 } = {}) {
  return { sell: { volume: String(sellVol), orderCount: String(orderCount), min: String(sellMin) }, buy: { volume: '1', orderCount: '1', max: '900' } };
}

function setup({ items, rows = () => historyRows(10), aggregates, buys = () => ({ volume: 50, orderCount: 4 }), now = TODAY_MS } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'eve-hot-test-'));
  const calls = { aggregates: 0, history: [], buys: [] };
  const service = new HotProductsService({
    sde: fakeSde(items),
    cacheDir: dir,
    now: () => now,
    concurrency: 4,
    fetchAggregates: async (hub, ids) => {
      calls.aggregates++;
      assert.equal(hub.stationId, 60003760);
      if (aggregates) return aggregates(ids, calls.aggregates);
      return new Map(ids.map((id, i) => [id, { row: aggregateRow({ sellVol: 1000 - i, sellMin: 100 + i }) }]));
    },
    fetchHistory: async (id) => {
      calls.history.push(id);
      return rows(id);
    },
    fetchBuyOrders: async (id) => {
      calls.buys.push(id);
      return buys(id);
    },
  });
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { dir, service, calls, cleanup };
}

/** 触发一次后台同步并等待完成，返回缓存里的榜单数据。 */
async function syncAndGet(service) {
  const { started } = service.startSync();
  assert.equal(started, true);
  await service.waitForSync();
  return service.getCached();
}

test('dailyAverages：排除今天，缺日按窗口天数平均，均价按成交量加权', () => {
  const rows = [
    { date: '2026-12-28', volume: 9999, average: 1 }, // 今天，不计
    { date: '2026-12-27', volume: 70, average: 10 },
    { date: '2026-12-26', volume: 30, average: 20 },
    { date: '2026-12-22', volume: 100, average: 50 }, // 7 天窗口内（12-21 ～ 12-27）
    { date: '2026-11-01', volume: 500, average: 5 }, // 30 天窗口外
  ];
  const week = dailyAverages(rows, TODAY, 7);
  assert.equal(week.avg, (70 + 30 + 100) / 7);
  assert.equal(week.avgPrice, (70 * 10 + 30 * 20 + 100 * 50) / 200);
  const month = dailyAverages(rows, TODAY, 30);
  assert.equal(month.avg, (70 + 30 + 100) / 30);
  assert.equal(month.volume, 200);

  assert.deepEqual(dailyAverages([], TODAY, 7), { avg: 0, avgPrice: null, volume: 0 });
  assert.deepEqual(dailyAverages(historyRows(0), TODAY, 30), { avg: 0, avgPrice: null, volume: 0 });
  assert.deepEqual(dailyAverages(null, TODAY, 7), { avg: 0, avgPrice: null, volume: 0 });
});

test('filterAbnormalOrders：剔除 0.01 等价格异常的买单，保留正常价格区间', () => {
  // 基准价取 5% 分位：总量 100+100+200+... ，正好落在 100 那一档 → 区间 [80, 125]
  const orders = [
    { price: '0.01', volume_remain: 10_000_000 },
    { price: '100', volume_remain: 100 },
    { price: '99', volume_remain: 100 },
    { price: '95', volume_remain: 200 },
    { price: '50', volume_remain: 500 }, // 远低于基准价
    { price: '500', volume_remain: 5 }, // 极端高价
  ];
  assert.deepEqual(filterAbnormalOrders(orders), { volume: 400, orderCount: 3 });

  // 价格在区间内的低单不剔除；少于 2 单时按自身价格为基准
  assert.deepEqual(filterAbnormalOrders([{ price: 10, volume_remain: 0.5 }]), { volume: 0.5, orderCount: 1 });
  assert.deepEqual(filterAbnormalOrders([]), { volume: 0, orderCount: 0 });
  assert.deepEqual(filterAbnormalOrders(null), { volume: 0, orderCount: 0 });
  assert.deepEqual(filterAbnormalOrders([{ price: '0', volume_remain: 5 }, { price: -1, volume_remain: 5 }]), { volume: 0, orderCount: 0 });
  // 字符串数字也能处理
  assert.deepEqual(filterAbnormalOrders([{ price: '3.5', volume_remain: '20' }, { price: '3.0', volume_remain: '20' }]), { volume: 40, orderCount: 2 });
});

test('没有缓存时只读接口不请求上游，返回 null；状态为 idle', () => {
  const items = [{ id: 1, en: 'A', zh: '甲' }];
  const { service, calls, cleanup } = setup({
    items,
    aggregates: async () => {
      throw new Error('不应自动请求上游');
    },
    rows: () => {
      throw new Error('不应自动请求上游');
    },
  });
  try {
    assert.equal(service.getCached(), null);
    const status = service.status();
    assert.equal(status.state, 'idle');
    assert.equal(status.cacheAvailable, false);
    assert.equal(status.cachedAt, null);
    assert.equal(calls.aggregates, 0);
  } finally {
    cleanup();
  }
});

test('榜单严格按历史日均成交量排序，不按挂单量；全部候选都查历史', async () => {
  const items = [
    // 挂单量巨大的材料，但近 30 天几乎没有成交
    { id: 1, en: 'Material', zh: '材料', category: 4, tech: 1 },
    // 挂单量很小的舰船，但成交旺盛
    { id: 2, en: 'Ship', zh: '舰船', category: 6, tech: 1 },
    { id: 3, en: 'Drone', zh: '无人机', category: 18, tech: 2 },
    { id: 4, en: 'Untradable', zh: '不可交易', tradable: false },
    { id: 5, en: 'Dead', zh: '无人问津', category: 7, tech: 1 }, // 没有历史成交
  ];
  const { service, calls, cleanup } = setup({
    items,
    rows: (id) => (id === 5 ? [] : historyRows({ 1: 0.5, 2: 300, 3: 6000 }[id])),
    aggregates: (ids) => new Map(ids.map((id) => [id, { row: aggregateRow({ sellVol: id === 1 ? 10_000_000 : id === 2 ? 10 : 500, sellMin: 500 + id }), }])),
    buys: () => ({ volume: 123, orderCount: 7 }),
  });
  try {
    const result = await syncAndGet(service);
    assert.equal(result.stale, undefined);
    assert.equal(result.scanned, 4); // 不可交易的 id=4 没参与
    assert.equal(result.queried, 4);
    assert.deepEqual(calls.history.sort(), [1, 2, 3, 5]); // 全部候选都查了历史，没有按挂单量截取
    assert.deepEqual(result.items.map((x) => x.id), [3, 2, 1]); // 按成交：6000 > 300 > 0.5，挂单量最大的材料排最后
    const ship = result.items.find((x) => x.id === 2);
    assert.equal(ship.avg7, 300);
    assert.equal(ship.avg30, 300);
    assert.equal(ship.avgPrice30, 100);
    assert.equal(ship.sell, 502);
    assert.equal(ship.sellVol, 10);
    assert.equal(ship.buyVol, 123);
    assert.equal(ship.buyCount, 7);
    assert.deepEqual(ship.category, { id: 6, en: 'Ship', zh: '舰船' });
    assert.equal(ship.tech, 1);
    const status = service.status();
    assert.equal(status.state, 'done');
    assert.equal(status.cacheAvailable, true);
    assert.equal(status.cachedAt, new Date(TODAY_MS).toISOString());
  } finally {
    cleanup();
  }
});

test('Fuzzwork 挂单数据失败不影响榜单；单个买单取不到时按 0 处理', async () => {
  const items = [
    { id: 1, en: 'A', zh: '甲' },
    { id: 2, en: 'B', zh: '乙' },
  ];
  const { service, cleanup } = setup({
    items,
    aggregates: () => {
      throw new Error('fuzzwork down');
    },
    buys: (id) => {
      if (id === 1) throw new Error('orders down');
      return { volume: 20, orderCount: 2 };
    },
  });
  try {
    const result = await syncAndGet(service);
    assert.equal(result.items.length, 2);
    const a = result.items.find((x) => x.id === 1);
    const b = result.items.find((x) => x.id === 2);
    assert.equal(a.sell, null);
    assert.equal(a.sellVol, 0);
    assert.equal(a.buyVol, 0);
    assert.equal(a.buyCount, 0);
    assert.equal(b.buyVol, 20);
    assert.equal(b.buyCount, 2);
  } finally {
    cleanup();
  }
});

test('缓存：只读接口不触发上游，手动同步才重拉，新实例能读缓存，版本不符的旧缓存被忽略', async () => {
  const items = [{ id: 1, en: 'A', zh: '甲' }];
  const { dir, service, calls, cleanup } = setup({ items, now: TODAY_MS });
  try {
    const data = await syncAndGet(service);
    assert.equal(calls.aggregates, 1);
    assert.equal(data.items[0].id, 1);

    // 只读缓存不会再请求上游，即便时间已经过去很久
    assert.equal(service.getCached().items[0].id, 1);
    assert.equal(calls.aggregates, 1, '读取缓存不应再次请求上游');

    // 手动同步会重新拉取
    await syncAndGet(service);
    assert.equal(calls.aggregates, 2, '再次同步应重新拉取上游');

    // 新实例直接读取磁盘缓存，不请求上游
    const second = new HotProductsService({
      sde: fakeSde(items),
      cacheDir: dir,
      now: () => TODAY_MS,
      fetchAggregates: async () => {
        throw new Error('不应请求上游');
      },
      fetchHistory: async () => {
        throw new Error('不应请求上游');
      },
      fetchBuyOrders: async () => {
        throw new Error('不应请求上游');
      },
    });
    const cached = second.getCached();
    assert.equal(cached.items[0].id, 1);
    assert.equal(second.status().state, 'idle');
    assert.equal(second.status().cachedAt, cached.generatedAt);

    // 第二天打开页面也不会自动重建，仍展示已拉取的数据
    const later = new HotProductsService({
      sde: fakeSde(items),
      cacheDir: dir,
      now: () => Date.parse('2026-12-29T00:31:00Z'),
      fetchAggregates: async () => {
        throw new Error('不应请求上游');
      },
      fetchHistory: async () => {
        throw new Error('不应请求上游');
      },
      fetchBuyOrders: async () => {
        throw new Error('不应请求上游');
      },
    });
    assert.equal(later.getCached().generatedAt, new Date(TODAY_MS).toISOString());

    // 旧版本缓存的榜单（版本号不符）忽略，读取为空，需要手动同步才重建
    writeFileSync(join(dir, 'hot-products.json'), JSON.stringify({ version: CACHE_VERSION - 1, data: { items: [{ id: 999 }] } }), 'utf8');
    const rebuilt = new HotProductsService({
      sde: fakeSde(items),
      cacheDir: dir,
      now: () => TODAY_MS,
      fetchAggregates: async (hub, ids) => new Map(ids.map((id) => [id, { row: aggregateRow() }])),
      fetchHistory: async () => historyRows(10),
      fetchBuyOrders: async () => ({ volume: 0, orderCount: 0 }),
    });
    assert.equal(rebuilt.getCached(), null);
    const fresh = await syncAndGet(rebuilt);
    assert.deepEqual(fresh.items.map((x) => x.id), [1]);
  } finally {
    cleanup();
  }
});

test('后台同步失败时记录错误状态并保留旧缓存', async () => {
  const items = [{ id: 1, en: 'A', zh: '甲' }];
  let fail = false;
  const { service, cleanup } = setup({
    items,
    rows: () => {
      if (fail) throw new Error('upstream down');
      return historyRows(10);
    },
  });
  try {
    const first = await syncAndGet(service);
    assert.equal(first.items[0].id, 1);
    assert.equal(service.status().state, 'done');

    fail = true;
    service.startSync();
    await service.waitForSync();
    const status = service.status();
    assert.equal(status.state, 'error');
    assert.match(status.message, /同步失败：.*upstream down/);
    assert.ok(status.finishedAt);
    const old = service.getCached();
    assert.equal(old.items[0].id, 1, '同步失败后仍保留上一次成功的数据');
    assert.equal(old.generatedAt, first.generatedAt);

    // 全部物品历史都失败且没有旧缓存时，同步失败、没有数据
    const emptyDir = mkdtempSync(join(tmpdir(), 'eve-hot-test-'));
    try {
      const failing = new HotProductsService({
        sde: fakeSde(items),
        cacheDir: emptyDir,
        now: () => TODAY_MS,
        fetchAggregates: async () => new Map(),
        fetchHistory: async () => {
          throw new Error('upstream down');
        },
        fetchBuyOrders: async () => ({ volume: 0, orderCount: 0 }),
      });
      failing.startSync();
      await failing.waitForSync();
      assert.equal(failing.getCached(), null);
      assert.equal(failing.status().state, 'error');
      assert.match(failing.status().message, /ESI 市场历史全部获取失败/);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  } finally {
    cleanup();
  }
});

test('部分历史请求失败时继续返回其余结果，全部失败才报错', async () => {
  const items = [
    { id: 1, en: 'A', zh: '甲' },
    { id: 2, en: 'B', zh: '乙' },
  ];
  const dir = mkdtempSync(join(tmpdir(), 'eve-hot-test-'));
  try {
    const partial = new HotProductsService({
      sde: fakeSde(items),
      cacheDir: dir,
      now: () => TODAY_MS,
      fetchAggregates: async (hub, ids) => new Map(ids.map((id) => [id, { row: aggregateRow() }])),
      fetchHistory: async (id) => {
        if (id === 1) throw new Error('boom');
        return historyRows(10);
      },
      fetchBuyOrders: async () => ({ volume: 0, orderCount: 0 }),
    });
    const result = await syncAndGet(partial);
    assert.equal(result.failed, 1);
    assert.deepEqual(result.items.map((x) => x.id), [2]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('损坏的缓存文件视为没有缓存，手动同步后重建', async () => {
  const items = [{ id: 1, en: 'A', zh: '甲' }];
  const corruptDir = mkdtempSync(join(tmpdir(), 'eve-hot-test-'));
  try {
    writeFileSync(join(corruptDir, 'hot-products.json'), '{broken', 'utf8');
    const svc = new HotProductsService({
      sde: fakeSde(items),
      cacheDir: corruptDir,
      now: () => TODAY_MS,
      fetchAggregates: async (hub, ids) => new Map(ids.map((id) => [id, { row: aggregateRow() }])),
      fetchHistory: async () => historyRows(10),
      fetchBuyOrders: async () => ({ volume: 0, orderCount: 0 }),
    });
    assert.equal(svc.getCached(), null);
    const result = await syncAndGet(svc);
    assert.equal(result.items.length, 1);
  } finally {
    rmSync(corruptDir, { recursive: true, force: true });
  }
});

test('同一时间只允许一个同步任务：运行期间重复触发会被拒绝，上游只请求一次', async () => {
  const items = [{ id: 1, en: 'A', zh: '甲' }];
  const { service, calls, cleanup } = setup({
    items,
    aggregates: async (ids) => {
      await new Promise((r) => setTimeout(r, 20));
      return new Map(ids.map((id) => [id, { row: aggregateRow() }]));
    },
  });
  try {
    const first = service.startSync();
    assert.equal(first.started, true);
    assert.equal(first.sync.state, 'running');
    const second = service.startSync();
    assert.equal(second.started, false);
    assert.equal(second.sync.state, 'running');
    await Promise.all([service.waitForSync(), service.waitForSync()]);
    assert.equal(calls.aggregates, 1);
    assert.equal(service.status().state, 'done');
    assert.equal(service.getCached().items[0].id, 1);

    // 结束后可以再次同步
    const third = service.startSync();
    assert.equal(third.started, true);
    await service.waitForSync();
    assert.equal(calls.aggregates, 2);
  } finally {
    cleanup();
  }
});
