import assert from 'node:assert/strict';
import test from 'node:test';
import { setOutboundLogger } from '../src/outbound.mjs';
import { get } from '../src/prices.mjs';

test('外部接口调用日志：记录请求 URL、状态码、错误与耗时', async () => {
  const logs = [];
  const originalFetch = globalThis.fetch;
  setOutboundLogger((line) => logs.push(line));
  try {
    globalThis.fetch = async () => new Response('{}', { status: 200, headers: { expires: new Date(Date.now() + 3600_000).toUTCString() } });
    const ok = await get('https://example.test/aggregates?station=60003760&types=34,35');
    assert.equal(ok.status, 200);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^\[external\] \d{4}-\d{2}-\d{2}T[\d:.]+Z GET https:\/\/example\.test\/aggregates\?station=60003760&types=34,35 → 200 \d+ms$/);

    globalThis.fetch = async () => new Response('', { status: 404 });
    assert.equal((await get('https://example.test/missing')).status, 404);
    assert.match(logs[1], / GET https:\/\/example\.test\/missing → 404 \d+ms$/);

    globalThis.fetch = async () => {
      throw new Error('connect ECONNREFUSED');
    };
    await assert.rejects(() => get('https://example.test/down', { retries: 2 }), /ECONNREFUSED/);
    assert.equal(logs.length, 4, '每次重试尝试都会记录一行');
    assert.match(logs[2], / GET https:\/\/example\.test\/down → 失败 connect ECONNREFUSED \d+ms$/);
    assert.match(logs[3], / GET https:\/\/example\.test\/down → 失败 connect ECONNREFUSED \d+ms$/);
  } finally {
    globalThis.fetch = originalFetch;
    setOutboundLogger(null);
  }
});

test('未设置日志输出时不报错；URL 中的换行会被替换', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('', { status: 200 });
    setOutboundLogger(null);
    assert.equal((await get('https://example.test/no-logger')).status, 200);
    const logs = [];
    setOutboundLogger((line) => logs.push(line));
    await get('https://example.test/a\nb');
    assert.equal(logs.length, 1);
    assert.ok(!logs[0].includes('\n'), '日志行内不能包含换行');
  } finally {
    globalThis.fetch = originalFetch;
    setOutboundLogger(null);
  }
});
