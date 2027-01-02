// Replaces window.fetch with canned answers from mock-data.js, so the real frontend runs without the server.
// Any request that is not part of the snapshot is answered with a 404 and shown in the console.
(() => {
  const mock = window.__MOCK;
  // 模拟服务端工作区存储：GET 取当前内容，PUT 校验 baseRev 后递增 rev 保存
  let workspace = { version: 1, rev: 0, updatedAt: null, state: null, plans: null };
  // 模拟 ESI：初始只有已关联角色，快照为空；点手动同步后才写入快照
  const esiLinked = { ...mock.esi.linked, sections: JSON.parse(JSON.stringify(mock.esi.linked.sections)) };
  let esiStatus = { configured: true, redirectUri: 'http://mock.local/api/esi/callback', requiredScopes: esiLinked.scopes, characters: [esiLinked, ...(mock.esi.extraLinked ?? [])] };
  let esiSnapshots = [];
  window.__esiSyncCalls = 0;
  const syncedAt = '2027-01-01T01:00:00.000Z';
  // 模拟热门成品后台同步：同一时间只能有一个任务
  let hotSync = { state: 'idle', message: '', startedAt: null, finishedAt: null };
  const hotStatus = () => ({ ...hotSync, cacheAvailable: true, cachedAt: mock.hot.generatedAt });
  const answer = (status, body) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
  window.fetch = async (path, init = {}) => {
    const url = new URL(path, 'http://mock.local');
    const route = `${init.method ?? 'GET'} ${url.pathname}`;
    if (route === 'GET /api/workspace') return answer(200, workspace);
    if (route === 'PUT /api/workspace') {
      const body = JSON.parse(init.body ?? 'null');
      if (!body || body.baseRev !== workspace.rev) return answer(409, { error: '数据已被其他页面或设备更新', workspace });
      workspace = { version: 1, rev: workspace.rev + 1, updatedAt: new Date().toISOString(), state: body.state ?? null, plans: body.plans ?? null };
      return answer(200, { rev: workspace.rev, updatedAt: workspace.updatedAt });
    }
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
    if (route === 'GET /api/volumes') {
      const volumes = {};
      // 成交量给得足够大：每种矿石都在 7 天内买齐，每天成交量相同（没有低成交日）
      for (const id of (url.searchParams.get('ids') ?? '').split(',').filter(Boolean)) {
        volumes[id] = { avg7: 1e12, avg30: 1e12, lastDate: '2026-12-28', days: Array(30).fill(1e12), windowEnd: '2026-12-28', stale: false };
      }
      return answer(200, { volumes, asOf: '2026-12-28', missing: [], stale: false });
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
    if (route === 'GET /api/planetary/catalog') return answer(200, mock.planetaryCatalog);
    if (route === 'GET /api/esi/status') return answer(200, esiStatus);
    if (route === 'PUT /api/esi/config') {
      esiStatus = { ...esiStatus, configured: true };
      return answer(200, esiStatus);
    }
    if (route === 'GET /api/esi/snapshots') return answer(200, { snapshots: esiSnapshots });
    if (route === 'POST /api/esi/sync') {
      if (window.__esiSyncGate) await window.__esiSyncGate;
      window.__esiSyncCalls++;
      // 每次同步行星快照的时间都变：前端据此把真实殖民地重新写进行星规划
      const snapshot = JSON.parse(JSON.stringify(mock.esi.snapshot));
      snapshot.sections.planets.at = new Date(Date.parse(snapshot.sections.planets.at) + window.__esiSyncCalls * 60_000).toISOString();
      esiSnapshots = [snapshot];
      const synced = { at: syncedAt, error: null, hasData: true };
      esiStatus = { ...esiStatus, characters: [{ ...esiLinked, sections: { skills: synced, assets: synced, blueprints: synced, planets: synced } }, ...(mock.esi.extraLinked ?? [])] };
      return answer(200, { results: [{ characterId: 90000001, ok: true, sections: { skills: { ok: true }, assets: { ok: true }, blueprints: { ok: true }, planets: { ok: true } } }], status: esiStatus });
    }
    if (route === 'GET /api/system-planets') {
      const systemId = Number(url.searchParams.get('system'));
      const planets = mock.planetsBySystem?.[systemId];
      return planets ? answer(200, { systemId, planets, source: 'cache' }) : answer(404, { error: '未知星系' });
    }
    if (route === 'GET /api/system-neighbors') {
      const systemId = Number(url.searchParams.get('system'));
      return answer(200, { systemId, systems: mock.systemNeighbors?.[systemId] ?? [], source: 'mock' });
    }
    if (route === 'GET /api/cost-index') {
      const entry = mock.indices[url.searchParams.get('system')] ?? {};
      return answer(200, {
        systemId: Number(url.searchParams.get('system')),
        indices: { manufacturing: entry.manufacturing ?? 0, reaction: entry.reaction ?? 0, invention: entry.invention ?? 0, copying: entry.copying ?? 0 },
      });
    }
    if (route === 'GET /api/low-index') return answer(200, mock.lowIndex);
    if (route === 'GET /api/hot-products') return answer(200, { available: true, data: mock.hot, sync: hotStatus() });
    if (route === 'POST /api/surplus-recommendations') {
      return answer(200, { generatedAt: new Date().toISOString(), scanned: 0, skipped: 0, total: 0, items: [] });
    }
    if (route === 'GET /api/hot-products/status') return answer(200, { sync: hotStatus() });
    if (route === 'POST /api/hot-products/sync') {
      if (hotSync.state === 'running') return answer(409, { error: '热门成品正在同步中，请稍候', sync: hotStatus() });
      hotSync = { state: 'running', message: '正在同步热门成品数据…', startedAt: new Date().toISOString(), finishedAt: null };
      setTimeout(() => {
        hotSync = { state: 'done', message: '已同步 4 种物品', startedAt: hotSync.startedAt, finishedAt: new Date().toISOString() };
      }, 150);
      return answer(202, { started: true, sync: hotStatus() });
    }
    if (route === 'GET /api/sde/status') return answer(200, { state: 'idle', message: '', current: mock.meta.sde.release });
    console.error(`ui-smoke: 没有模拟的接口 ${route}`);
    return answer(404, { error: `mock 没有这个接口: ${route}` });
  };
})();
