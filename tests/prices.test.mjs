import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MarketDataService, dailyVolumeAverages, latestPublishedDate } from '../src/prices.mjs';

const HUB = { id: 'jita', stationId: 60003760, regionId: 10000002 };

test('ESI 正常返回但没有挂单时写入无数据缓存，不会每次都重新请求 ESI', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-prices-test-'));
  const originalFetch = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = async (url) => {
      calls++;
      if (String(url).includes('fuzzwork')) {
        // fuzzwork 返回全 0（当前实际情况）：应回退到 ESI
        const body = { 123: { buy: { max: 0, min: 0, volume: 0, weightedAverage: 0, percentile: 0 }, sell: { max: 0, min: 0, volume: 0, weightedAverage: 0, percentile: 0 } } };
        return new Response(JSON.stringify(body), { status: 200, headers: { expires: new Date(Date.now() + 60_000).toUTCString() } });
      }
      // ESI orders 正常返回空数组
      return new Response('[]', { status: 200, headers: { expires: new Date(Date.now() + 60_000).toUTCString(), 'x-pages': '1' } });
    };
    const market = new MarketDataService({ cacheDir: dir });
    const first = await market.prices(HUB, [123]);
    assert.equal(first.provider, 'esi');
    assert.deepEqual(first.prices[123].sell, null);
    const callsAfterFirst = calls;
    const second = await market.prices(HUB, [123]);
    assert.equal(second.provider, 'cache');
    assert.equal(calls, callsAfterFirst, '无数据缓存有效期内不应再次请求外部接口');
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});


test('dailyVolumeAverages：排除今天，7/30 日缺日按窗口天数折算，并给出每天的成交量', () => {
  const now = Date.parse('2026-12-31T10:00:00Z');
  const day = (offset) => new Date(now - offset * 86_400_000).toISOString().slice(0, 10);
  const rows = [
    { date: day(0), volume: 99999 }, // 今天不计
    { date: day(1), volume: 700 },
    { date: day(2), volume: 300 },
    { date: day(8), volume: 600 }, // 7 天窗口外，30 天窗口内
    { date: day(40), volume: 5000 }, // 30 天窗口外
  ];
  const stats = dailyVolumeAverages(rows, now);
  assert.ok(Math.abs(stats.avg7 - 1000 / 7) < 1e-9);
  assert.ok(Math.abs(stats.avg30 - 1600 / 30) < 1e-9);
  assert.equal(stats.lastDate, day(1));
  assert.equal(stats.windowEnd, day(1)); // 默认以昨天结尾
  assert.equal(stats.days.length, 30);
  const expected = Array(30).fill(0);
  expected[29] = 700; // 最后一天
  expected[28] = 300;
  expected[22] = 600; // 7 天前
  assert.deepEqual(stats.days, expected);
  assert.deepEqual(dailyVolumeAverages([], now), { avg7: 0, avg30: 0, lastDate: null, days: Array(30).fill(0), windowEnd: day(1), avgPrice30: null });

  // 指定窗口末尾（ESI 还没发布昨天时用它）：从那一天往前数 30 天，均值与每日成交量都按这个窗口算
  const anchored = dailyVolumeAverages(rows, now, day(2));
  assert.equal(anchored.windowEnd, day(2));
  assert.equal(anchored.lastDate, day(2));
  assert.ok(Math.abs(anchored.avg7 - 900 / 7) < 1e-9); // 12-23 ~ 12-29：300 + 600
  assert.ok(Math.abs(anchored.avg30 - 900 / 30) < 1e-9);
  assert.equal(anchored.days[29], 300);
  assert.equal(anchored.days[28], 0);
  assert.equal(anchored.days[23], 600);
  // 末尾超过昨天时按昨天算（当天还没过完）
  assert.equal(dailyVolumeAverages(rows, now, day(0)).windowEnd, day(1));
  assert.equal(dailyVolumeAverages(rows, now, '2099-01-01').windowEnd, day(1));
  assert.deepEqual(latestPublishedDate(rows, now), day(1));
  assert.equal(latestPublishedDate([], now), null);
  // 30 日成交量加权均价：用窗口内（不含今天、窗口外不计）的 average × volume 加权
  const priced = dailyVolumeAverages(
    [
      { date: day(0), volume: 99999, average: 999 },
      { date: day(1), volume: 700, average: 10 },
      { date: day(2), volume: 300, average: 20 },
      { date: day(40), volume: 5000, average: 999 },
    ],
    now,
  );
  assert.ok(Math.abs(priced.avgPrice30 - (700 * 10 + 300 * 20) / 1000) < 1e-9);
  assert.equal(dailyVolumeAverages([{ date: day(1), volume: 0, average: 5 }], now).avgPrice30, null);
});

/** 成交历史的模拟 ESI：published 是已发布的最新一天；lagging 里的物品还停在前一天；empty 里的物品返回 404。 */
function historyMock({ published, lagging = new Set(), empty = new Set() } = {}) {
  const state = { published, lagging, empty, calls: [] };
  const dateBefore = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
  state.fetch = async (url) => {
    const id = Number(new URL(String(url)).searchParams.get('type_id'));
    state.calls.push(id);
    if (state.empty.has(id)) return new Response('', { status: 404 });
    const end = state.lagging.has(id) ? dateBefore(state.published, 1) : state.published;
    const rows = Array.from({ length: 40 }, (_, i) => ({ date: dateBefore(end, i), volume: 100 })); // 每天成交 100
    return new Response(JSON.stringify(rows), { status: 200 });
  };
  return state;
}

test('成交历史按天缓存：首次 1 次探测 + 逐个拉取，之后不请求 ESI；ESI 发布新的一天后整批重拉一次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-prices-test-'));
  const originalFetch = globalThis.fetch;
  const esi = historyMock({ published: '2026-12-29', empty: new Set([404]) });
  let now = Date.parse('2026-12-31T04:00:00Z'); // 北京时间中午：ESI 还没发布 12-30 的成交
  globalThis.fetch = (url) => esi.fetch(url);
  try {
    const market = new MarketDataService({ cacheDir: dir, now: () => now });
    const first = await market.volumes(HUB, [123, 404]);
    assert.deepEqual([...esi.calls].sort((a, b) => a - b), [34, 123, 404]); // 1 次探测（三钛合金）+ 2 种矿石
    assert.equal(first.asOf, '2026-12-29');
    assert.equal(first.volumes[123].windowEnd, '2026-12-29');
    assert.equal(first.volumes[123].lastDate, '2026-12-29');
    assert.equal(first.volumes[123].days.length, 30);
    assert.equal(first.volumes[123].days[29], 100); // 窗口末尾是已发布的最新一天，不会把还没发布的 12-30 当成 0 成交
    assert.ok(Math.abs(first.volumes[123].avg7 - 100) < 1e-9 && Math.abs(first.volumes[123].avg30 - 100) < 1e-9);
    assert.equal(first.volumes[123].stale, false);
    assert.equal(first.volumes[404].avg30, 0);
    assert.deepEqual(first.volumes[404].days, Array(30).fill(0));
    assert.equal(first.stale, false);
    assert.equal(first.missing.length, 0);

    // 15 分钟内再取：探测结果复用、条目有效，不请求 ESI
    now += 10 * 60_000;
    const second = await market.volumes(HUB, [123, 404]);
    assert.equal(esi.calls.length, 3);
    assert.deepEqual(second.volumes[123], first.volumes[123]);
    // 探测结果过期后只多 1 次探测，条目不重拉
    now += 6 * 60_000;
    await market.volumes(HUB, [123]);
    assert.deepEqual(esi.calls.slice(3), [34]);
    // 新出现的矿石总会补齐，窗口末尾与已有条目一致
    const more = await market.volumes(HUB, [555]);
    assert.deepEqual(esi.calls.slice(4), [555]);
    assert.equal(more.asOf, '2026-12-29');
    assert.equal(more.volumes[555].windowEnd, '2026-12-29');

    // ESI 发布了 12-30 的成交：探测发现新的一天，整批重拉一次
    esi.published = '2026-12-30';
    now += 60 * 60_000;
    const third = await market.volumes(HUB, [123, 404, 555]);
    assert.deepEqual([...esi.calls.slice(5)].sort((a, b) => a - b), [34, 123, 404, 555]);
    assert.equal(third.asOf, '2026-12-30');
    assert.equal(third.volumes[123].windowEnd, '2026-12-30');
    assert.equal(third.volumes[555].windowEnd, '2026-12-30');
    // 之后又不请求了（探测结果还在 15 分钟有效期内）
    await market.volumes(HUB, [123, 404]);
    assert.equal(esi.calls.length, 9);
    // check：跳过探测缓存立即探测；没有新的一天就不重拉
    await market.volumes(HUB, [123], { check: true });
    assert.deepEqual(esi.calls.slice(9), [34]);
    // refresh：不探测，直接重拉
    await market.volumes(HUB, [123], { refresh: true });
    assert.deepEqual(esi.calls.slice(10), [123]);

    // 探测拿不到数据：不知道有没有新的一天，沿用缓存、不重拉
    esi.empty.add(34);
    esi.published = '2026-12-31';
    now += 86_400_000;
    const blind = await market.volumes(HUB, [123, 404]);
    assert.deepEqual(esi.calls.slice(11), [34]);
    assert.equal(blind.asOf, '2026-12-30');
    assert.equal(blind.volumes[123].windowEnd, '2026-12-30');
    assert.equal(blind.volumes[123].stale, false);
    assert.equal(blind.stale, false);
    // 探测恢复后（点「刷新价格」会立即探测）发现新的一天，再整批重拉
    esi.empty.delete(34);
    const caughtUp = await market.volumes(HUB, [123, 404], { check: true });
    assert.deepEqual([...esi.calls.slice(12)].sort((a, b) => a - b), [34, 123, 404]);
    assert.equal(caughtUp.asOf, '2026-12-31');
    assert.equal(caughtUp.volumes[123].windowEnd, '2026-12-31');

    // 重启后的新实例：从磁盘读取窗口末尾与条目，只探测 1 次，不重拉
    const callsBefore = esi.calls.length;
    const another = new MarketDataService({ cacheDir: dir, now: () => now });
    const cached = await another.volumes(HUB, [123, 404]);
    assert.deepEqual(esi.calls.slice(callsBefore), [34]);
    assert.equal(cached.asOf, '2026-12-31');
    assert.equal(cached.volumes[123].windowEnd, '2026-12-31');
    assert.ok(Math.abs(cached.volumes[123].avg30 - 100) < 1e-9);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('成交历史：旧格式缓存（只有均值、没有每日明细）会被重拉', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-prices-test-'));
  const originalFetch = globalThis.fetch;
  const esi = historyMock({ published: '2026-12-29' });
  const now = Date.parse('2026-12-31T04:00:00Z');
  writeFileSync(join(dir, 'volumes-10000002.json'), JSON.stringify({ regionId: 10000002, volumes: { 123: { avg7: 5, avg30: 6, lastDate: '2026-12-20', expiresAt: now + 1e9 } } }));
  globalThis.fetch = (url) => esi.fetch(url);
  try {
    const market = new MarketDataService({ cacheDir: dir, now: () => now });
    const upgraded = await market.volumes(HUB, [123]);
    assert.deepEqual([...esi.calls].sort((a, b) => a - b), [34, 123]);
    assert.equal(upgraded.volumes[123].days.length, 30);
    assert.equal(upgraded.volumes[123].windowEnd, '2026-12-29');
    assert.equal(upgraded.volumes[123].stale, false);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('成交历史：整批重拉时没到新一天的矿石，到时间只核对它自己，次数有上限', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-prices-test-'));
  const originalFetch = globalThis.fetch;
  const esi = historyMock({ published: '2026-12-29' });
  let now = Date.parse('2026-12-31T04:00:00Z');
  globalThis.fetch = (url) => esi.fetch(url);
  try {
    const market = new MarketDataService({ cacheDir: dir, now: () => now });
    await market.volumes(HUB, [123, 456]); // 两种矿石都到了 12-29
    // 第二天：探测与 456 到了 12-30，123 拿到的还是旧数据（ESI 各节点发布时间有先后）
    esi.published = '2026-12-30';
    esi.lagging.add(123);
    now += 86_400_000;
    const half = await market.volumes(HUB, [123, 456]);
    assert.equal(half.asOf, '2026-12-30');
    assert.equal(half.volumes[456].windowEnd, '2026-12-30');
    assert.equal(half.volumes[456].stale, false);
    assert.equal(half.volumes[123].stale, true); // 待核对
    assert.equal(half.stale, true);
    const afterBatch = esi.calls.length;
    // 还没到核对时间：不请求
    now += 10 * 60_000;
    await market.volumes(HUB, [123, 456]);
    assert.equal(esi.calls.length, afterBatch);
    // 到了核对时间（探测缓存也已过期）：1 次探测 + 只重拉 123；数据还是旧的 → 继续等待下一次核对
    now += 11 * 60_000;
    const stillOld = await market.volumes(HUB, [123, 456]);
    assert.deepEqual(esi.calls.slice(afterBatch), [34, 123]);
    assert.equal(stillOld.volumes[123].stale, true);
    assert.equal(stillOld.volumes[456].stale, false);
    // 数据跟上来了：不再核对，之后不请求
    esi.lagging.delete(123);
    now += 21 * 60_000;
    const fixed = await market.volumes(HUB, [123, 456]);
    assert.deepEqual(esi.calls.slice(afterBatch + 2), [34, 123]);
    assert.equal(fixed.volumes[123].windowEnd, '2026-12-30');
    assert.equal(fixed.volumes[123].stale, false);
    now += 21 * 60_000;
    await market.volumes(HUB, [123, 456]);
    assert.deepEqual(esi.calls.slice(afterBatch + 4), [34]); // 只剩探测
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
  // 一直是旧数据时核对次数有上限：3 次之后接受现状，不再反复请求
  const dir2 = mkdtempSync(join(tmpdir(), 'eve-prices-test-'));
  const esi2 = historyMock({ published: '2026-12-29' });
  let clock = Date.parse('2026-12-31T04:00:00Z');
  globalThis.fetch = (url) => esi2.fetch(url);
  try {
    const market = new MarketDataService({ cacheDir: dir2, now: () => clock });
    await market.volumes(HUB, [123]);
    esi2.published = '2026-12-30';
    esi2.lagging.add(123);
    clock += 86_400_000;
    await market.volumes(HUB, [123]);
    const start = esi2.calls.length;
    // 第 1 轮、第 2 轮核对时数据仍是旧的：分别记为第 2 次、第 3 次，第 3 次之后不再核对，后面只剩探测
    const expected = [];
    for (const [round, calls, stillWaiting] of [
      [1, [34, 123], true],
      [2, [34, 123], false],
      [3, [34], false],
      [4, [34], false],
    ]) {
      clock += 21 * 60_000;
      const result = await market.volumes(HUB, [123]);
      expected.push(...calls);
      assert.deepEqual(esi2.calls.slice(start), expected, `第 ${round} 轮的请求`);
      assert.equal(result.volumes[123].stale, stillWaiting, `第 ${round} 轮是否仍在等待核对`);
    }
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('调整后价格与成本指数：有效磁盘缓存不请求 ESI，并发刷新只请求一次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-prices-test-'));
  const originalFetch = globalThis.fetch;
  const calls = [];
  const now = Date.now();
  writeFileSync(join(dir, 'adjusted.json'), JSON.stringify({ expiresAt: now + 3_600_000, data: { 1: 10 } }));
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    await new Promise((r) => setTimeout(r, 20));
    const body = String(url).includes('/markets/prices/')
      ? [{ type_id: 1, adjusted_price: 20 }]
      : [{ solar_system_id: 30000142, cost_indices: [{ activity: 'manufacturing', cost_index: 0.1 }] }];
    return new Response(JSON.stringify(body), { status: 200, headers: { expires: new Date(Date.now() + 3_600_000).toUTCString() } });
  };
  try {
    const market = new MarketDataService({ cacheDir: dir });
    const fromCache = await market.adjustedPrices();
    assert.equal(fromCache.data[1], 10);
    assert.equal(calls.length, 0); // 有效缓存直接用
    const [a, b] = await Promise.all([market.adjustedPrices({ refresh: true }), market.adjustedPrices({ refresh: true })]);
    assert.equal(calls.length, 1); // 两个并发刷新合并成一次
    assert.equal(a.data[1], 20);
    assert.equal(b.data[1], 20);
    // 成本指数：拉一次后写入缓存，新实例直接读缓存
    await market.costIndices({ refresh: true });
    const fetchCount = calls.length;
    const another = new MarketDataService({ cacheDir: dir });
    const cached = await another.costIndices();
    assert.equal(calls.length, fetchCount);
    assert.equal(cached.data[30000142].manufacturing, 0.1);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});
