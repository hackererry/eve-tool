import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MarketDataService } from '../src/prices.mjs';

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
