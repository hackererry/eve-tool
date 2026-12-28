// Replaces window.fetch with canned answers from mock-data.js, so the real frontend runs without the server.
// Any request that is not part of the snapshot is answered with a 404 and shown in the console.
(() => {
  const mock = window.__MOCK;
  const answer = (status, body) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
  window.fetch = async (path, init = {}) => {
    const url = new URL(path, 'http://mock.local');
    const route = `${init.method ?? 'GET'} ${url.pathname}`;
    if (route === 'GET /api/meta') return answer(200, mock.meta);
    if (route === 'GET /api/search') {
      // 与服务端类似：不区分大小写和空格，按英文 / 中文名过滤，越接近的越靠前
      const q = (url.searchParams.get('q') ?? '').trim().toLowerCase().replace(/\s+/g, '');
      const rank = (item) => {
        const en = item.en.toLowerCase().replace(/\s+/g, '');
        const zh = item.zh.toLowerCase().replace(/\s+/g, '');
        if (en === q || zh === q) return 0;
        if (en.startsWith(q) || zh.startsWith(q)) return 1;
        if (en.includes(q) || zh.includes(q)) return 2;
        return -1;
      };
      return answer(200, mock.searchAll.map((item) => ({ item, rank: rank(item) })).filter((x) => x.rank >= 0).sort((a, b) => a.rank - b.rank).slice(0, 12).map((x) => x.item));
    }
    if (route === 'GET /api/product') {
      const product = mock.products[url.searchParams.get('id')];
      return product ? answer(200, product) : answer(404, { error: '该物品没有可用的生产配方' });
    }
    if (route === 'GET /api/types') {
      const out = {};
      for (const id of url.searchParams.get('ids').split(',')) if (mock.meta.__types[id]) out[id] = mock.meta.__types[id];
      return answer(200, out);
    }
    if (route === 'GET /api/prices') {
      const prices = {};
      const adjusted = {};
      const missing = [];
      for (const id of url.searchParams.get('ids').split(',').map(Number)) {
        if (mock.prices[id]) prices[id] = mock.prices[id];
        else missing.push(id);
        if (mock.adjusted[id]) adjusted[id] = mock.adjusted[id];
      }
      return answer(200, { hub: mock.meta.hubs[0], provider: mock.provider, stale: false, prices, missing, adjusted });
    }
    if (route === 'GET /api/systems') return answer(200, mock.systems);
    if (route === 'GET /api/cost-index') {
      const entry = mock.indices[url.searchParams.get('system')] ?? {};
      return answer(200, {
        systemId: Number(url.searchParams.get('system')),
        indices: { manufacturing: entry.manufacturing ?? 0, reaction: entry.reaction ?? 0, invention: entry.invention ?? 0, copying: entry.copying ?? 0 },
      });
    }
    if (route === 'GET /api/low-index') return answer(200, mock.lowIndex);
    if (route === 'GET /api/hot-products') return answer(200, mock.hot);
    if (route === 'GET /api/sde/status') return answer(200, { state: 'idle', message: '', current: mock.meta.sde.release });
    console.error(`ui-smoke: 没有模拟的接口 ${route}`);
    return answer(404, { error: `mock 没有这个接口: ${route}` });
  };
})();
