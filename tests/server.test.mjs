import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { HUBS } from '../src/prices.mjs';
import { Sde } from '../src/sde.mjs';
import { createHandler } from '../src/server.mjs';
import { WorkspaceStore } from '../src/workspace.mjs';

// 直接调用请求处理函数（不开端口、不联网），验证路由、参数校验、静态文件与错误响应。
const DATA_DIR = fileURLToPath(new URL('../data/sde/', import.meta.url));
const skipReason = existsSync(`${DATA_DIR}meta.json`) ? false : '尚未导入 SDE 数据，先运行 npm run import';
const JITA = 30000142;
const AMARR = 30002187;

function mockResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    headersSent: false,
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(text = '') {
      this.body += text;
    },
  };
}

async function request(handle, method, url) {
  const res = mockResponse();
  await handle({ method, url, headers: {} }, res);
  const isJson = (res.headers['Content-Type'] ?? '').includes('json');
  return { status: res.statusCode, headers: res.headers, text: res.body, json: isJson ? JSON.parse(res.body) : undefined };
}

function fakeMarket(indicesBySystem) {
  return {
    calls: [],
    failPrices: false,
    async prices(hub, ids, options) {
      this.calls.push({ name: 'prices', hub: hub.id, ids, refresh: options.refresh });
      if (this.failPrices) throw new Error('上游不可用');
      return { provider: 'test', stale: false, prices: Object.fromEntries(ids.map((id) => [id, { sell: id, buy: id - 1 }])), missing: ids.length > 3 ? [ids[0]] : [] };
    },
    async adjustedPrices() {
      return { data: { 34: 3.2 }, stale: false };
    },
    async indicesFor(systemId) {
      return { systemId, indices: indicesBySystem(systemId), stale: false };
    },
    async costIndices() {
      return { data: Object.fromEntries(sde.systems.map((s) => [s[0], indicesBySystem(s[0])])), stale: false };
    },
  };
}

const sde = skipReason ? null : new Sde(DATA_DIR).load();
const setup = (runImport, indicesBySystem = () => ({ manufacturing: 0.1, reaction: 0.01, invention: 0.02, copying: 0.03 })) => {
  const market = fakeMarket(indicesBySystem);
  const logs = [];
  const handle = createHandler({ sde, market, runImport, logger: (line) => logs.push(line) });
  return { handle, market, logs };
};

test('静态文件：返回页面与脚本，找不到的文件和目录穿越一律 404', { skip: skipReason }, async () => {
  const { handle } = setup();
  const page = await request(handle, 'GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.headers['Content-Type'], /text\/html; charset=utf-8/);
  assert.match(page.text, /<title>EVE 工业计算<\/title>/);
  assert.match(page.text, /<script type="module" src="\/app.js"><\/script>/);
  const script = await request(handle, 'GET', '/app.js');
  assert.equal(script.status, 200);
  assert.match(script.headers['Content-Type'], /text\/javascript; charset=utf-8/);
  const style = await request(handle, 'GET', '/styles.css');
  assert.equal(style.status, 200);
  for (const path of ['/nope.js', '/src/server.mjs', '/../package.json', '/%2e%2e%2fpackage.json', '/..%5cpackage.json']) {
    const res = await request(handle, 'GET', path);
    assert.equal(res.status, 404, path);
    assert.equal(res.json.error, '找不到该文件', path);
    assert.ok(!res.text.includes('"name": "eve-indy-calc"'), `通过 ${path} 读到了项目文件`);
  }
  const post = await request(handle, 'POST', '/api/nothing');
  assert.equal(post.status, 405);
});

test('接口元数据与搜索', { skip: skipReason }, async () => {
  const { handle } = setup();
  const meta = await request(handle, 'GET', '/api/meta');
  assert.equal(meta.status, 200);
  assert.equal(meta.json.sde.release, sde.meta.release);
  assert.ok(meta.json.hubs.every((hub) => Number.isInteger(hub.systemId)), '每个贸易枢纽都应解析出所在星系');
  assert.equal(meta.json.hubs.find((hub) => hub.id === 'jita').systemId, JITA);
  assert.ok(meta.json.industry.rigs.length > 0);

  const search = await request(handle, 'GET', `/api/search?q=${encodeURIComponent('地精灵 II')}`);
  assert.equal(search.json[0].id, 2456);
  for (const item of search.json) assert.deepEqual(Object.keys(item).sort(), ['cls', 'en', 'id', 'kinds', 'tech', 'zh'].sort(), '不外露内部检索字段');
  const limited = await request(handle, 'GET', `/api/search?q=${encodeURIComponent('加力')}&limit=3`);
  assert.ok(limited.json.length <= 3);
  assert.deepEqual((await request(handle, 'GET', '/api/search')).json, []); // 缺少 q 时返回空列表
});

test('工艺子图、物品信息、星系搜索', { skip: skipReason }, async () => {
  const { handle } = setup();
  const product = await request(handle, 'GET', '/api/product?id=2456');
  assert.equal(product.status, 200);
  assert.equal(product.json.product, 2456);
  assert.ok(product.json.nodes[2456].recipes[0].inv, 'T2 蓝图应带有发明信息');
  assert.equal(product.json.reprocess.entries[62516].b, 100);
  assert.equal(product.json.reprocess.sources[34].includes(62516), true);
  assert.equal((await request(handle, 'GET', '/api/product')).status, 400);
  assert.equal((await request(handle, 'GET', '/api/product?id=abc')).status, 400);
  assert.equal((await request(handle, 'GET', '/api/product?id=34')).status, 404, '矿物没有生产配方');
  assert.equal((await request(handle, 'GET', '/api/product?id=999999999')).status, 404);

  const types = await request(handle, 'GET', '/api/types?ids=34,2456');
  assert.equal(types.json[34].zh, '三钛合金');
  assert.equal(types.json[2456].en, 'Hobgoblin II');
  assert.equal((await request(handle, 'GET', '/api/types?ids=34,-5')).status, 400);
  assert.equal((await request(handle, 'GET', '/api/types?ids=' + Array(6001).fill(34).join(','))).status, 400, '一次最多 6000 个');

  const systems = await request(handle, 'GET', `/api/systems?q=${encodeURIComponent('吉他')}`);
  assert.equal(systems.json[0].id, JITA);
  assert.deepEqual(systems.json[0].region, ['The Forge', '伏尔戈']);
});

test('价格与成本指数接口', { skip: skipReason }, async () => {
  const { handle, market } = setup();
  const prices = await request(handle, 'GET', '/api/prices?hub=jita&ids=34,36,34');
  assert.equal(prices.status, 200);
  assert.deepEqual(Object.keys(prices.json.prices).map(Number).sort(), [34, 36], '重复的 id 会去重');
  assert.deepEqual(prices.json.adjusted, { 34: 3.2 }, '只返回请求过的物品的调整后价格');
  assert.equal(prices.json.provider, 'test');
  assert.equal(market.calls[0].refresh, false);
  assert.equal((await request(handle, 'GET', '/api/prices?hub=jita&ids=34&refresh=1')).status, 200);
  assert.equal(market.calls.at(-1).refresh, true);
  const otherHub = await request(handle, 'GET', '/api/prices?hub=hek&ids=34');
  assert.equal(otherHub.json.hub.id, 'hek');
  const unknownHub = await request(handle, 'GET', '/api/prices?hub=nowhere&ids=34');
  assert.equal(unknownHub.json.hub.id, HUBS[0].id, '未知的枢纽退回第一个');
  assert.equal((await request(handle, 'GET', '/api/prices?ids=34')).json.hub.id, HUBS[0].id);
  assert.equal((await request(handle, 'GET', '/api/prices?hub=jita&ids=3.5')).status, 400);
  assert.equal((await request(handle, 'GET', '/api/prices?hub=jita')).status, 400);

  const index = await request(handle, 'GET', `/api/cost-index?system=${JITA}`);
  assert.equal(index.json.systemId, JITA);
  assert.deepEqual(index.json.indices, { manufacturing: 0.1, reaction: 0.01, invention: 0.02, copying: 0.03 });
  assert.equal((await request(handle, 'GET', '/api/cost-index?system=1')).status, 404);
  assert.equal((await request(handle, 'GET', '/api/cost-index')).status, 400);
});

test('成交量接口：返回 7/30 日均成交量并透传 refresh / check，参数校验', { skip: skipReason }, async () => {
  const { handle, market } = setup();
  const calls = [];
  market.volumes = async (hub, ids, options) => {
    calls.push({ hub: hub.id, ids, refresh: options.refresh, check: options.check });
    return {
      volumes: Object.fromEntries(ids.map((id) => [id, { avg7: 10, avg30: 20, lastDate: '2026-12-30', days: Array(30).fill(20), windowEnd: '2026-12-30', stale: false }])),
      asOf: '2026-12-30',
      missing: [],
      stale: false,
    };
  };
  const res = await request(handle, 'GET', '/api/volumes?hub=jita&ids=62516,62517,62516');
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.json.volumes).map(Number).sort((a, b) => a - b), [62516, 62517]);
  assert.equal(res.json.volumes[62516].avg7, 10);
  assert.equal(res.json.volumes[62516].days.length, 30);
  assert.equal(res.json.asOf, '2026-12-30');
  assert.equal(calls[0].refresh, false);
  assert.equal(calls[0].check, false);
  assert.equal(calls[0].hub, 'jita');
  await request(handle, 'GET', '/api/volumes?hub=hek&ids=62516&refresh=1');
  assert.equal(calls.at(-1).hub, 'hek');
  assert.equal(calls.at(-1).refresh, true);
  assert.equal(calls.at(-1).check, false);
  await request(handle, 'GET', '/api/volumes?hub=jita&ids=62516&check=1');
  assert.equal(calls.at(-1).refresh, false);
  assert.equal(calls.at(-1).check, true);
  assert.equal((await request(handle, 'GET', '/api/volumes?ids=62516')).json.volumes[62516].avg30, 20);
  assert.equal((await request(handle, 'GET', '/api/volumes?hub=jita&ids=abc')).status, 400);
  assert.equal((await request(handle, 'GET', '/api/volumes?hub=jita')).status, 400);
});

test('低成本指数星系：按指定活动的成本指数从低到高，默认只看高安', { skip: skipReason }, async () => {
  const lowsec = sde.systems.find((s) => s[3] < 0.4);
  const hisec = sde.systems.find((s) => s[3] >= 0.5 && s[0] !== JITA && s[0] !== AMARR);
  const table = {
    [JITA]: { manufacturing: 0.17, reaction: 0.001 },
    [AMARR]: { manufacturing: 0.05, reaction: 0.2 },
    [hisec[0]]: { manufacturing: 0.05, reaction: 0.01 },
    [lowsec[0]]: { manufacturing: 0.0001, reaction: 0.01 },
  };
  const { handle } = setup(undefined, (systemId) => table[systemId] ?? { manufacturing: 0.3, reaction: 0.3 });
  const res = await request(handle, 'GET', '/api/low-index');
  assert.equal(res.status, 200);
  assert.equal(res.json.minSecurity, 0.5);
  assert.deepEqual(
    res.json.systems.slice(0, 3).map((s) => s.id),
    [AMARR, hisec[0], JITA], // 成本相同的安等高的在前；低安星系不在默认结果里
  );
  assert.ok(res.json.systems.length <= 12, '结果数量受上限限制');
  assert.ok(res.json.systems.every((s) => s.security >= 0.5), '默认只返回高安');
  assert.equal(res.json.systems[0].index, 0.05);
  assert.equal(res.json.systems[0].security, 0.949);
  assert.equal(res.json.activity, 'manufacturing');
  const reaction = await request(handle, 'GET', '/api/low-index?activity=reaction&limit=2');
  assert.deepEqual(
    reaction.json.systems.map((s) => s.id),
    [JITA, hisec[0]], // 换成反应活动后排序不同；结果数量受 limit 限制
  );
  const all = await request(handle, 'GET', '/api/low-index?minSecurity=0&limit=1');
  assert.equal(all.json.systems[0].id, lowsec[0]);
  assert.equal((await request(handle, 'GET', '/api/low-index?activity=mining')).status, 400);
});

test('SDE 更新：进行中时拒绝重复触发，完成后状态更新，失败时记录原因', { skip: skipReason }, async () => {
  let finish;
  const pending = new Promise((resolve) => (finish = resolve));
  const { handle } = setup(() => pending);
  const started = await request(handle, 'POST', '/api/sde/update');
  assert.equal(started.status, 202);
  assert.equal(started.json.state, 'running');
  assert.equal((await request(handle, 'POST', '/api/sde/update')).status, 409);
  finish({ release: '20990101T000000Z', skipped: false });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const done = await request(handle, 'GET', '/api/sde/status');
  assert.equal(done.json.state, 'done');
  assert.equal(done.json.message, '已更新到 20990101T000000Z');
  assert.equal(done.json.current, sde.meta.release, '数据重新加载后仍是磁盘上的版本');

  const skipped = setup(async () => ({ release: sde.meta.release, skipped: true }));
  await request(skipped.handle, 'POST', '/api/sde/update');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await request(skipped.handle, 'GET', '/api/sde/status')).json.message, '本地数据已是最新版本');

  const failing = setup(async () => {
    throw new Error('网络断了');
  });
  await request(failing.handle, 'POST', '/api/sde/update');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const errored = await request(failing.handle, 'GET', '/api/sde/status');
  assert.equal(errored.json.state, 'error');
  assert.equal(errored.json.message, '更新失败：网络断了');
});

test('上游出错时返回 502 并记录日志，非法参数返回 400', { skip: skipReason }, async () => {
  const { handle, market, logs } = setup();
  market.failPrices = true;
  const res = await request(handle, 'GET', '/api/prices?hub=jita&ids=34');
  assert.equal(res.status, 502);
  assert.equal(res.json.error, '上游不可用');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /请求处理出错 GET \/api\/prices/);
});

test('访问日志：请求结束时记录时间、客户端 IP、方法、URL、状态码与耗时', { skip: skipReason }, async () => {
  const lines = [];
  const market = fakeMarket(() => ({ manufacturing: 0.1, reaction: 0.01, invention: 0.02, copying: 0.03 }));
  const handle = createHandler({ sde, market, logger: () => {}, accessLog: (line) => lines.push(line) });

  async function send(method, url, remoteAddress = '127.0.0.1') {
    const res = new EventEmitter();
    Object.assign(res, mockResponse());
    res.end = function (text = '') {
      mockResponse().end.call(this, text);
      this.writableEnded = true;
      this.emit('finish');
    };
    await handle({ method, url, headers: {}, socket: { remoteAddress } }, res);
    return res;
  }

  await send('GET', '/api/meta');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[access\] \d{4}-\d{2}-\d{2}T[\d:.]+Z 127\.0\.0\.1 GET \/api\/meta 200 \d+ms$/);

  await send('GET', '/api/product', '::ffff:192.168.1.5');
  assert.match(lines[1], / 192\.168\.1\.5 GET \/api\/product 400 \d+ms$/);

  // URL 中的换行会被替换，避免伪造日志行
  await send('GET', '/api/search?q=a\nb');
  assert.ok(!lines[2].includes('\n'), '日志行内不能包含换行');

  // 客户端提前断开（未 finish）时用 close 补记
  const res = new EventEmitter();
  Object.assign(res, mockResponse());
  res.writableEnded = false;
  const pending = handle({ method: 'GET', url: '/api/meta', headers: {}, socket: { remoteAddress: '10.0.0.2' } }, res);
  res.emit('close');
  await pending;
  assert.match(lines[3], /^\[access\] .* 10\.0\.0\.2 GET \/api\/meta 200 \d+ms aborted$/);
});

test('工作区接口：读取、保存、版本冲突、请求体校验与未启用时 503', { skip: skipReason }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-workspace-api-'));
  try {
    const store = new WorkspaceStore({ file: join(dir, 'workspace.json') });
    const market = fakeMarket(() => ({ manufacturing: 0.1, reaction: 0.01, invention: 0.02, copying: 0.03 }));
    const handle = createHandler({ sde, market, workspace: store, logger: () => {} });

    async function send(method, url, rawBody) {
      const req = Readable.from(rawBody === undefined ? [] : [Buffer.from(rawBody)]);
      req.method = method;
      req.url = url;
      req.headers = {};
      req.socket = { remoteAddress: '127.0.0.1' };
      const res = mockResponse();
      await handle(req, res);
      const isJson = (res.headers['Content-Type'] ?? '').includes('json');
      return { status: res.statusCode, text: res.body, json: isJson ? JSON.parse(res.body) : undefined };
    }

    const empty = await send('GET', '/api/workspace');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json, { version: 1, rev: 0, updatedAt: null, state: null, plans: null });

    const state = { settings: { mode: 'make' }, hubId: 'jita', products: [{ id: 2456, qty: 2 }], decisions: {}, system: null, characters: [] };
    const plans = { version: 1, activeId: 'p1', plans: [{ id: 'p1', name: '方案 A', updatedAt: 1, data: { products: [{ id: 2456, qty: 2 }] } }] };
    const put = await send('PUT', '/api/workspace', JSON.stringify({ baseRev: 0, state, plans }));
    assert.equal(put.status, 200);
    assert.equal(put.json.rev, 1);
    assert.ok(put.json.updatedAt);

    const loaded = await send('GET', '/api/workspace');
    assert.equal(loaded.json.rev, 1);
    assert.deepEqual(loaded.json.state, state);
    assert.deepEqual(loaded.json.plans, plans);

    const conflict = await send('PUT', '/api/workspace', JSON.stringify({ baseRev: 0, state, plans }));
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.workspace.rev, 1);
    assert.equal(conflict.json.workspace.plans.activeId, 'p1');

    assert.equal((await send('PUT', '/api/workspace', '{bad json')).status, 400);
    assert.equal((await send('PUT', '/api/workspace', '[]')).status, 400);
    assert.equal((await send('PUT', '/api/workspace', JSON.stringify({ state, plans }))).status, 400, '缺少 baseRev');
    assert.equal((await send('PUT', '/api/workspace', JSON.stringify({ baseRev: 1, state: 'bad', plans: null }))).status, 400);
    assert.equal((await send('PUT', '/api/workspace', JSON.stringify({ baseRev: 1, state: 'x'.repeat(1024 * 1024 + 10), plans: null }))).status, 413);

    const disabled = createHandler({ sde, market, logger: () => {} });
    const req = Readable.from([]);
    req.method = 'GET';
    req.url = '/api/workspace';
    req.headers = {};
    req.socket = { remoteAddress: '127.0.0.1' };
    const res = mockResponse();
    await disabled(req, res);
    assert.equal(res.statusCode, 503);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('余料消化推荐接口：参数校验与正常返回', { skip: skipReason }, async () => {
  const market = fakeMarket(() => ({ manufacturing: 0.1, reaction: 0.01, invention: 0.02, copying: 0.03 }));
  market.prices = async (hub, ids) => ({
    provider: 'test',
    stale: false,
    prices: Object.fromEntries(ids.map((id) => [id, { sell: 100, buy: 100, sellP5: 100, buyP95: 100, sellWavg: 100, buyWavg: 100, sellVol: 1e6, buyVol: 1e6, expiresAt: Date.now() + 3600_000 }])),
    missing: [],
  });
  const handle = createHandler({ sde, market, logger: () => {} });
  async function send(rawBody) {
    const req = Readable.from([Buffer.from(rawBody)]);
    req.method = 'POST';
    req.url = '/api/surplus-recommendations';
    req.headers = {};
    req.socket = { remoteAddress: '127.0.0.1' };
    const res = mockResponse();
    await handle(req, res);
    const isJson = (res.headers['Content-Type'] ?? '').includes('json');
    return { status: res.statusCode, json: isJson ? JSON.parse(res.body) : undefined };
  }
  assert.equal((await send('{bad')).status, 400);
  assert.equal((await send(JSON.stringify({ surplus: [] }))).status, 400);
  assert.equal((await send(JSON.stringify({ surplus: [{ id: 'x', qty: 1 }] }))).status, 400);
  assert.equal((await send(JSON.stringify({ surplus: [{ id: 1, qty: 1 }], settings: 'bad' }))).status, 400);
  const ok = await send(JSON.stringify({ hubId: 'jita', surplus: [{ id: 16647, qty: 1000 }], settings: {} }));
  assert.equal(ok.status, 200);
  assert.ok(Number.isInteger(ok.json.scanned));
  assert.ok(Array.isArray(ok.json.items));
});

test('热门成品接口：只返回已缓存数据，手动触发后台同步且不允许多个任务同时运行', { skip: skipReason }, async () => {
  const ranking = {
    regionId: 10000002,
    regionName: 'The Forge',
    stationId: 60003760,
    station: 'Jita 4-4',
    generatedAt: '2026-12-28T10:00:00.000Z',
    scanned: 2,
    queried: 1,
    failed: 0,
    items: [{ id: 2456, zh: '地精灵 II', en: 'Hobgoblin II', avg7: 10, avg30: 8 }],
  };
  const calls = { getCached: 0, sync: 0, status: 0 };
  let cached = null;
  let syncJob = { state: 'idle', message: '', startedAt: null, finishedAt: null };
  const hot = {
    getCached() {
      calls.getCached++;
      return cached;
    },
    status() {
      calls.status++;
      return { ...syncJob, cacheAvailable: !!cached, cachedAt: cached?.generatedAt ?? null };
    },
    startSync() {
      calls.sync++;
      if (syncJob.state === 'running') return { started: false, sync: this.status() };
      syncJob = { state: 'running', message: '正在同步热门成品数据…', startedAt: '2026-12-28T10:01:00.000Z', finishedAt: null };
      return { started: true, sync: this.status() };
    },
  };
  const market = fakeMarket(() => ({ manufacturing: 0.1, reaction: 0.01, invention: 0.02, copying: 0.03 }));
  const handle = createHandler({ sde, market, hot });

  // 没有缓存时只读接口返回空数据，不触发同步
  const empty = await request(handle, 'GET', '/api/hot-products');
  assert.equal(empty.status, 200);
  assert.equal(empty.json.available, false);
  assert.equal(empty.json.data, null);
  assert.equal(empty.json.sync.state, 'idle');
  assert.equal((await request(handle, 'GET', '/api/hot-products?refresh=1')).json.available, false);
  assert.equal(calls.sync, 0, 'GET 不应该触发同步');

  // 手动触发后台同步，运行中重复触发返回 409
  const started = await request(handle, 'POST', '/api/hot-products/sync');
  assert.equal(started.status, 202);
  assert.equal(started.json.started, true);
  assert.equal(started.json.sync.state, 'running');
  const dup = await request(handle, 'POST', '/api/hot-products/sync');
  assert.equal(dup.status, 409);
  assert.equal(dup.json.sync.state, 'running');
  const statusRes = await request(handle, 'GET', '/api/hot-products/status');
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.json.sync.state, 'running');

  // 同步完成后读取到缓存数据
  cached = ranking;
  syncJob = { state: 'done', message: '已同步 1 种物品', startedAt: '2026-12-28T10:01:00.000Z', finishedAt: '2026-12-28T10:02:00.000Z' };
  const loaded = await request(handle, 'GET', '/api/hot-products');
  assert.equal(loaded.status, 200);
  assert.equal(loaded.json.available, true);
  assert.deepEqual(loaded.json.data, ranking);
  assert.equal(loaded.json.sync.state, 'done');
  assert.equal(loaded.json.sync.cachedAt, ranking.generatedAt);

  const { handle: noHot } = setup();
  assert.equal((await request(noHot, 'GET', '/api/hot-products')).status, 503);
  assert.equal((await request(noHot, 'GET', '/api/hot-products/status')).status, 503);
  assert.equal((await request(noHot, 'POST', '/api/hot-products/sync')).status, 503);
});
