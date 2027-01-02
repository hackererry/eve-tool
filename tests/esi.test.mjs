import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EsiService, REQUIRED_SCOPES } from '../src/esi.mjs';
import { Sde } from '../src/sde.mjs';
import { colonyMainProduct } from '../web/planetary-plan.js';

const sde = new Sde(new URL('../data/sde', import.meta.url).pathname).load();
const headersWith = (obj = {}) => new Headers(obj);
const response = (data, status = 200, headers = {}) => ({ ok: status >= 200 && status < 300, status, headers: headersWith(headers), json: async () => data });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'esi-'));
  const systems = sde.systems.slice(0, 2).map((s) => s[0]);
  const planets = {
    systemPlanets: async (id) => ({ planets: [{ id: 40000001 + id % 1000, name: '测试行星', typeId: 11, typeName: '温和行星' }] }),
  };
  return { dir, systems, planets };
}

test('ESI 授权配置、登录只记身份，任何状态都不返回 Secret 或令牌', async () => {
  const { dir } = setup();
  const calls = [];
  let service;
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET' });
    if (url.includes('/v2/oauth/token')) return response({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 1200 });
    if (url.includes('/v2/oauth/verify')) return response({ CharacterID: 90000001, CharacterName: '测试角色', Scopes: REQUIRED_SCOPES });
    throw new Error(`不应请求 ${url}`);
  };
  service = new EsiService({ dataDir: dir, sde, planets: null, fetchImpl });
  assert.equal(service.status('http://localhost/api/esi/callback').configured, false);
  service.saveConfig('client-id', 'client-secret');
  const status = service.status('http://localhost/api/esi/callback');
  assert.equal(status.configured, true);
  assert.equal('clientSecret' in status, false);
  assert.equal(JSON.stringify(status).includes('client-secret'), false);

  const login = service.beginLogin('http://localhost/api/esi/callback');
  assert.match(login.url, /client_id=client-id/);
  assert.match(login.url, new RegExp(REQUIRED_SCOPES[0].replaceAll('.', '\\.')));
  assert.ok(REQUIRED_SCOPES.length > 50);
  assert.ok(REQUIRED_SCOPES.includes('esi-industry.read_character_jobs.v1'));
  assert.ok(REQUIRED_SCOPES.includes('esi-universe.read_structures.v1'));
  assert.equal(REQUIRED_SCOPES.some((scope) => scope.includes('write_') || scope.includes('send_mail') || scope.includes('organize_mail')), false);
  assert.ok(service.consumeState(login.state));
  assert.equal(service.consumeState(login.state), null);
  const second = service.beginLogin('http://localhost/api/esi/callback');
  const identity = await service.completeLogin('code-1', 'http://localhost/api/esi/callback');
  assert.equal(identity.characterId, 90000001);
  assert.equal(identity.name, '测试角色');
  // 只请求了换令牌和校验身份，没有拉技能 / 资产 / 行星
  assert.equal(calls.length, 2);
  assert.equal(calls.some((c) => c.url.includes('/characters/')), false);

  const after = service.status();
  assert.equal(after.characters.length, 1);
  const text = JSON.stringify(after);
  assert.equal(text.includes('access-1'), false);
  assert.equal(text.includes('refresh-1'), false);
  assert.equal(text.includes('client-secret'), false);
  service.pending.clear();
  rmSync(dir, { recursive: true, force: true });
});

test('手动同步：刷新过期令牌、分页合并资产、推导殖民地产物并分别保存快照', async () => {
  const { dir, systems, planets } = setup();
  let calls = [];
  let failAssets = false;
  let failRefresh = false;
  const systemPlanets = [
    { id: 40000001, name: '星球一', typeId: 11, typeName: '温和行星' },
    { id: 40000002, name: '星球二', typeId: 2015, typeName: '熔岩行星' },
  ];
  planets.systemPlanets = async () => ({ planets: systemPlanets });
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET' });
    if (url.includes('/v2/oauth/token')) {
      if (failRefresh) return response({ error: 'invalid_grant' }, 400);
      const body = String(init.body ?? '');
      if (/grant_type=authorization_code/.test(body)) return response({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 1200 });
      assert.match(body, /grant_type=refresh_token/);
      return response({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 1200 });
    }
    if (url.includes('/v2/oauth/verify')) return response({ CharacterID: 90000001, CharacterName: '测试角色', Scopes: REQUIRED_SCOPES });
    if (url.includes('/characters/90000001/skills')) return response({ skills: [{ skill_id: 3380, active_skill_level: 5 }, { skill_id: 2495, active_skill_level: 3 }, { skill_id: 3387, active_skill_level: 4 }] });
    if (url.includes('/universe/stations/60003760/')) return response({ name: '吉他 IV - 海军集会所' });
    if (url.includes('/universe/structures/1034736246072/')) return response({ name: '测试建筑' });
    if (url.includes('/characters/90000001/assets')) {
      if (failAssets) return response({ error: 'boom' }, 500);
      if (url.includes('page=1')) return response([
        { type_id: 34, quantity: 100, location_id: 60003760, location_type: 'station', item_id: 1 },
        { type_id: 35, quantity: 2, location_id: systems[0], location_type: 'solar_system', item_id: 2 },
      ], 200, { 'x-pages': '2' });
      return response([{ type_id: 34, quantity: 50, location_id: 60003760, location_type: 'station', item_id: 3 }, { type_id: 36, quantity: 1, location_id: 1034736246072, location_type: 'other', item_id: 4 }], 200, { 'x-pages': '2' });
    }
    if (url.includes('/characters/90000001/blueprints')) {
      if (url.includes('page=1')) return response([
        { type_id: 691, item_id: 10, location_id: 60003760, location_flag: 'Hangar', material_efficiency: 10, time_efficiency: 20, runs: -1, quantity: -1 },
        { type_id: 691, item_id: 11, location_id: 60003760, location_flag: 'Hangar', material_efficiency: 0, time_efficiency: 0, runs: 10, quantity: -2 },
      ], 200, { 'x-pages': '2' });
      return response([
        { type_id: 692, item_id: 12, location_id: 60003760, location_flag: 'Hangar', material_efficiency: 2, time_efficiency: 4, runs: -1, quantity: -1 },
      ], 200, { 'x-pages': '2' });
    }
    if (url.endsWith('/characters/90000001/planets/')) return response([
      { planet_id: 40000001, solar_system_id: systems[0], upgrade_level: 4, num_pins: 2, last_update: '2027-01-01T00:00:00Z' },
      { planet_id: 40000002, solar_system_id: systems[1], upgrade_level: 3, num_pins: 1, last_update: '2027-01-01T00:00:00Z' },
    ]);
    // 殖民地引脚：工厂带 schematic_id；采集器上安装的程序在 extractor_detail 里（周期按分钟给，换算成秒）
    if (url.includes('/characters/90000001/planets/40000001/')) {
      return response({
        pins: [
          { pin_id: 1, type_id: 2481, schematic_id: 75 },
          { pin_id: 2, type_id: 2481, schematic_id: 75 },
          { pin_id: 3, type_id: 2480, schematic_id: 127 },
          {
            pin_id: 4,
            type_id: 2253,
            installed_time: '2027-01-01T00:00:00Z',
            expiry_time: '2027-01-02T00:00:00Z',
            extractor_detail: { product_type_id: 2270, qty_per_cycle: 1234, cycle_time: 15, head_radius: 1.5, heads: [{ head_id: 1 }, { head_id: 2 }, { head_id: 3 }] },
          },
        ],
      });
    }
    // 旧字段写法：只给了采集产物，没有采集程序
    if (url.includes('/characters/90000001/planets/40000002/')) return response({ pins: [{ extractor_product_type_id: 2267 }] });
    throw new Error(`未模拟 ${url}`);
  };
  const service = new EsiService({ dataDir: dir, sde, planets, fetchImpl, now: () => 1_000_000 });
  service.saveConfig('id', 'secret');
  service.beginLogin('http://localhost/api/esi/callback');
  await service.completeLogin('code', 'http://localhost/api/esi/callback');
  // 让访问令牌过期，只有手动同步才会刷新
  service.tokens[90000001].expiresAt = 0;
  service.saveTokens();
  calls = [];

  const result = await service.syncCharacter(90000001);
  assert.equal(result.ok, true);
  assert.ok(calls.some((c) => c.url.includes('/v2/oauth/token')));
  const snapshot = service.loadSnapshot(90000001);
  assert.equal(snapshot.sections.skills.data.levels[3380], 5);
  assert.equal(snapshot.sections.skills.data.names[3380].zh, '工业理论');
  assert.deepEqual(snapshot.sections.assets.data.totals, { 34: 150, 35: 2, 36: 1 });
  assert.equal(snapshot.sections.assets.data.pages, 2);
  assert.deepEqual(
    snapshot.sections.assets.data.holdings.map((h) => [h.typeId, h.location, h.qty]),
    [
      [34, '吉他 IV - 海军集会所', 150],
      [35, sde.systemById.get(systems[0])[2], 2],
      [36, '测试建筑', 1],
    ],
  );
  assert.deepEqual(
    snapshot.sections.blueprints.data.originals.map((bp) => [bp.typeId, bp.materialEfficiency, bp.timeEfficiency]),
    [[691, 10, 20], [692, 2, 4]],
  );
  assert.equal(snapshot.sections.blueprints.data.format, 2);
  assert.equal(snapshot.sections.blueprints.data.copyCount, 1);
  assert.deepEqual(snapshot.sections.blueprints.data.copies.map((bp) => [bp.typeId, bp.runs, bp.location]), [[691, 10, '吉他 IV - 海军集会所']]);
  assert.equal(snapshot.sections.blueprints.data.originals[0].location, '吉他 IV - 海军集会所');
  const colonies = snapshot.sections.planets.data.colonies;
  assert.equal(colonies.length, 2);
  assert.equal(colonies[0].solarSystemId, systems[0]);
  assert.equal(colonies[0].selectedProductId, 44);
  assert.equal(colonies[0].selectedTier, 'pi2');
  assert.deepEqual(colonies[0].extractedProducts.map((p) => p.id), [2270]);
  // 游戏里每种产物的工厂数量（按配方数引脚），以及采集器上的采集程序：估产量用
  assert.deepEqual(colonies[0].factories, [
    { id: 44, tier: 'pi2', count: 2 },
    { id: 2399, tier: 'pi1', count: 1 },
  ]);
  assert.deepEqual(colonies[0].extractors, [
    { id: 2270, zh: '贵金属', en: 'Noble Metals', heads: 3, qtyPerCycle: 1234, cycleTimeSec: 900, installedTime: '2027-01-01T00:00:00Z', expiryTime: '2027-01-02T00:00:00Z' },
  ]);
  assert.equal(colonies[1].selectedProductId, null);
  assert.deepEqual(colonies[1].extractedProducts.map((p) => p.id), [2267]);
  assert.deepEqual(colonies[1].factories, []);
  assert.deepEqual(colonies[1].extractors, []);
  // 行星规划里只读显示用的“主产物”（取游戏内产物里层级最高的）要和服务端选的一致
  for (const colony of colonies) {
    assert.deepEqual(colonyMainProduct(colony), colony.selectedProductId ? { id: colony.selectedProductId, tier: colony.selectedTier } : null);
  }

  // 资产同步失败：保留上次资产数据，只记录错误
  failAssets = true;
  const second = await service.syncCharacter(90000001);
  assert.equal(second.ok, false);
  assert.equal(second.sections.assets.ok, false);
  assert.equal(second.sections.skills.ok, true);
  const kept = service.loadSnapshot(90000001);
  assert.deepEqual(kept.sections.assets.data.totals, { 34: 150, 35: 2, 36: 1 });
  assert.match(kept.sections.assets.error, /500/);

  // 读取状态和快照不访问 ESI
  const before = calls.length;
  service.status();
  service.loadSnapshot(90000001);
  assert.equal(calls.length, before);

  // 刷新令牌失败：标记需要重新授权，不自动重试
  failAssets = false;
  service.tokens[90000001].expiresAt = 0;
  service.saveTokens();
  failRefresh = true;
  calls = [];
  const failed = await service.syncCharacter(90000001);
  assert.equal(failed.ok, false);
  assert.equal(service.tokens[90000001].needsReauth, true);
  const refreshCalls = calls.filter((c) => c.url.includes('/v2/oauth/token')).length;
  assert.equal(refreshCalls, 1);
  const status = service.status();
  assert.equal(status.characters[0].needsReauth, true);
  rmSync(dir, { recursive: true, force: true });
});

test('库存对比：多角色资产合计，给出缺少和多余数量', async () => {
  const { compareInventory } = await import('../web/inventory.js');
  const snapshots = [
    { sections: { assets: { data: { totals: { 34: 600, 35: 10 } } } } },
    { sections: { assets: { data: { totals: { 34: 50, 36: 5 } } } } },
    { sections: { assets: { error: '失败' } } },
  ];
  const result = compareInventory(
    [
      { id: 34, zh: '三钛合金', qty: 1000, cls: 'mineral' },
      { id: 35, zh: '类晶体胶矿', qty: 10, cls: 'mineral' },
      { id: 36, zh: '类银超金属', qty: 1, cls: 'mineral' },
    ],
    snapshots,
  );
  assert.equal(result.ownedCharacters, 2);
  assert.equal(result.missingCount, 1);
  assert.deepEqual(result.rows.map((r) => [r.id, r.owned, r.missing, r.surplus]), [
    [34, 650, 350, 0],
    [35, 10, 0, 0],
    [36, 5, 0, 4],
  ]);
});

test('ESI 技能映射：通用技能、加密取最高、专业取平均，行星统筹管理学单独给等级', async () => {
  const { skillsFromEsi } = await import('../web/rules.js');
  const map = sde.esiSkillMap();
  const data = { levels: { 3380: 5, 3388: 4, 3387: 3, 24625: 2, 45746: 1, 45748: 1, 45749: 0, 3402: 4, 3406: 2, 24624: 1, 23087: 3, 21790: 4, 2495: 3 } };
  const mapped = skillsFromEsi(data, map);
  assert.equal(mapped.skills.industry, 5);
  assert.equal(mapped.skills.advancedIndustry, 4);
  assert.equal(mapped.skills.massProduction, 3);
  assert.equal(mapped.skills.encryption, 4);
  assert.equal(mapped.planetaryLevel, 3);
  assert.ok(mapped.skills.specialist >= 0 && mapped.skills.specialist <= 5);
});

test('授权凭据自动从服务端环境变量读取，不需要页面配置', async () => {
  const { dir } = setup();
  process.env.EVE_CLIENT_ID = 'env-id';
  process.env.EVE_CLIENT_SECRET = 'env-secret';
  try {
    const service = new EsiService({ dataDir: dir, sde, planets: null });
    assert.equal(service.status().configured, true);
    const login = service.beginLogin('http://localhost/api/esi/callback');
    assert.match(login.url, /client_id=env-id/);
    assert.equal(JSON.stringify(service.status()).includes('env-secret'), false);
  } finally {
    delete process.env.EVE_CLIENT_ID;
    delete process.env.EVE_CLIENT_SECRET;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('外购物料按行星材料、矿物、月矿、冰矿、发明材料等分类', async () => {
  const { groupInventoryRows } = await import('../web/inventory.js');
  const rows = [
    { id: 1, cls: 'pi1', missing: 1 },
    { id: 2, cls: 'mineral', missing: 1 },
    { id: 3, cls: 'ore', missing: 0 },
    { id: 4, cls: 'moon_processed', missing: 1 },
    { id: 5, cls: 'ice_ore', missing: 0 },
    { id: 6, cls: 'datacore', missing: 1 },
    { id: 7, cls: 'decryptor', missing: 1 },
    { id: 8, cls: 'gas', missing: 0 },
    { id: 9, cls: 'unknown_cls', missing: 0 },
  ];
  const groups = groupInventoryRows(rows);
  assert.deepEqual(groups.map((g) => [g.label, g.items.map((r) => r.id)]), [
    ['行星材料', [1]],
    ['矿物', [2, 3]],
    ['月矿', [4]],
    ['冰矿', [5]],
    ['发明材料', [6, 7]],
    ['气云', [8]],
    ['其他材料', [9]],
  ]);
});


test('已有数量明细按角色和位置展开，旧快照没有位置信息时提示重新同步', async () => {
  const { assetBreakdown } = await import('../web/inventory.js');
  const snapshots = [
    { characterId: 1, name: '甲', sections: { assets: { data: { totals: { 34: 150 }, holdings: [{ typeId: 34, location: '吉他 IV', qty: 100 }, { typeId: 34, location: '佩里', qty: 50 }] } } } },
    { characterId: 2, name: '乙', sections: { assets: { data: { totals: { 34: 20 } } } } },
    { characterId: 3, name: '丙', sections: { assets: { data: { totals: { 35: 5 } } } } },
  ];
  const breakdown = assetBreakdown(snapshots, 34);
  assert.deepEqual(breakdown.map((g) => [g.name, g.total, g.locations.map((l) => [l.location, l.qty])]), [
    ['甲', 150, [['吉他 IV', 100], ['佩里', 50]]],
    ['乙', 20, [['旧快照没有位置信息，请重新手动同步这个角色', 20]]],
  ]);
});

test('中间产物对比：按已有资产算出已有数量、待制造数量和多余数量', async () => {
  const { compareIntermediates } = await import('../web/inventory.js');
  const snapshots = [
    { sections: { assets: { data: { totals: { 10: 4, 20: 8 } } } } },
  ];
  const items = [
    { id: 10, zh: '组件甲', qty: 10, k: 'manufacture', cls: 'component' },
    { id: 20, zh: '燃料块', qty: 5, k: 'manufacture', cls: 'fuel_block' },
    { id: 30, zh: '反应物', qty: 3, k: 'reaction', cls: 'moon_processed' },
  ];
  const result = compareIntermediates(items, snapshots);
  assert.deepEqual(result.rows.map((r) => [r.id, r.needed, r.owned, r.toManufacture, r.surplus]), [
    [10, 10, 4, 6, 0],
    [30, 3, 0, 3, 0],
    [20, 5, 8, 0, 3],
  ]);
  assert.equal(result.ownedCharacters, 1);
  assert.equal(result.toManufactureCount, 2);
});
