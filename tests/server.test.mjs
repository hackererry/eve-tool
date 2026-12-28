import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { HUBS } from '../src/prices.mjs';
import { Sde } from '../src/sde.mjs';
import { createHandler } from '../src/server.mjs';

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
  assert.equal(product.json.reprocess.entries[1230].b, 100);
  assert.equal(product.json.reprocess.sources[34].includes(1230), true);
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

test('热门成品接口：返回榜单、透传 refresh，未启用时 503，上游出错 502', { skip: skipReason }, async () => {
  const calls = [];
  const ranking = {
    regionId: 10000002,
    regionName: 'The Forge',
    stationId: 60003760,
    station: 'Jita 4-4',
    generatedAt: '2026-12-28T10:00:00.000Z',
    stale: false,
    scanned: 2,
    queried: 1,
    failed: 0,
    items: [{ id: 2456, zh: '地精灵 II', en: 'Hobgoblin II', avg7: 10, avg30: 8 }],
  };
  const hot = {
    async ranking(options) {
      calls.push(options.refresh);
      return ranking;
    },
  };
  const market = fakeMarket(() => ({ manufacturing: 0.1, reaction: 0.01, invention: 0.02, copying: 0.03 }));
  const handle = createHandler({ sde, market, hot });
  const res = await request(handle, 'GET', '/api/hot-products');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, ranking);
  await request(handle, 'GET', '/api/hot-products?refresh=1');
  assert.deepEqual(calls, [false, true]);

  const failing = createHandler({ sde, market, hot: { async ranking() { throw new Error('上游不可用'); } }, logger: () => {} });
  const failed = await request(failing, 'GET', '/api/hot-products');
  assert.equal(failed.status, 502);
  assert.equal(failed.json.error, '上游不可用');

  const { handle: noHot } = setup();
  assert.equal((await request(noHot, 'GET', '/api/hot-products')).status, 503);
});
