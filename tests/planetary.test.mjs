import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlanetService } from '../src/planets.mjs';
import { normalizeWorkspaceState } from '../src/workspace.mjs';
import {
  colonyFactories,
  colonyMainProduct,
  isCharacterCollapsed,
  isInGameColonySlot,
  normalizePlanetaryPlan,
  planForCharacter,
  productAllowedOnType,
  productWarning,
  productsForTier,
  reconcileCharacter,
  setCharacterCollapsed,
  setCharacterPlan,
  slotsFromColonies,
  visibleSlotCount,
} from '../web/planetary-plan.js';

const catalog = {
  products: [
    { id: 1, zh: '水', en: 'Water', tier: 'pi1', planetTypes: ['温和行星', '海洋行星'] },
    { id: 2, zh: '细菌', en: 'Bacteria', tier: 'pi1', planetTypes: ['温和行星', '贫瘠行星'] },
    { id: 10, zh: '二级', en: 'P2', tier: 'pi2', planetTypes: null },
    { id: 40, zh: '四级', en: 'P4', tier: 'pi4', planetTypes: null, recommendedPlanetTypes: ['贫瘠行星', '温和行星'] },
  ],
};

test('行星规划数据规范化：等级 0–5、固定 6 个槽位，调低等级不丢隐藏内容', () => {
  const plan = normalizePlanetaryPlan({
    characters: {
      c1: {
        level: 9,
        system: { id: 30000142, en: 'Jita', zh: '吉他', security: 0.95 },
        slots: [{ planetId: 1, tier: 'pi2', productId: 10 }, null, { planetId: 'x', tier: 'bad', productId: 2 }],
      },
      bad: 'x',
    },
  });
  assert.equal(plan.characters.c1.level, 5);
  assert.equal(plan.characters.c1.slots.length, 6);
  // 旧版角色级星系迁移到每个已选星球的槽位
  assert.deepEqual(plan.characters.c1.slots[0].system, { id: 30000142, en: 'Jita', zh: '吉他', security: 0.95 });
  assert.deepEqual(plan.characters.c1.slots[0], { system: { id: 30000142, en: 'Jita', zh: '吉他', security: 0.95 }, planetId: 1, tier: 'pi2', productId: 10, colony: null });
  assert.deepEqual(plan.characters.c1.slots[1], { system: null, planetId: null, tier: 'pi1', productId: null, colony: null });
  assert.equal(plan.characters.c1.slots[2].planetId, null);
  // 新结构：同一角色不同槽位可以在不同星系
  const multi = normalizePlanetaryPlan({ characters: { c2: { level: 1, slots: [{ system: { id: 1, en: 'A' }, planetId: 11, productId: 1 }, { system: { id: 2, en: 'B' }, planetId: 12, productId: null }] } } });
  assert.equal(multi.characters.c2.slots[0].system.id, 1);
  assert.equal(multi.characters.c2.slots[1].system.id, 2);
  assert.equal(plan.characters.bad, undefined);
  assert.equal(normalizePlanetaryPlan(null).characters.c1, undefined);

  assert.equal(visibleSlotCount({ level: 0 }), 1);
  assert.equal(visibleSlotCount({ level: 5 }), 6);
  // 等级降低只影响显示，槽位里的内容仍在
  const lowered = setCharacterPlan(plan, 'c1', { ...plan.characters.c1, level: 0 });
  assert.equal(lowered.characters.c1.slots[0].productId, 10);
  assert.equal(planForCharacter(lowered, 'c1').slots.length, 6);
  assert.equal(planForCharacter(lowered, 'missing').level, 0);
});

test('角色卡片折叠：折叠状态随规划保存，规范化时去重并丢弃无效的 id', () => {
  assert.deepEqual(normalizePlanetaryPlan(null).collapsedIds, []);
  assert.deepEqual(normalizePlanetaryPlan({ collapsedIds: 'x' }).collapsedIds, []);
  const plan = normalizePlanetaryPlan({ characters: { c1: { level: 1 } }, selectedIds: ['c1', 'c2'], collapsedIds: ['c1', 'c1', 3, null, 'c9'] });
  assert.deepEqual(plan.collapsedIds, ['c1', 'c9']);
  assert.equal(isCharacterCollapsed(plan, 'c1'), true);
  assert.equal(isCharacterCollapsed(plan, 'c2'), false);
  assert.equal(isCharacterCollapsed(null, 'c1'), false);
  // 重复设置同一状态时原样返回；改动只动折叠名单，不动角色记录
  assert.equal(setCharacterCollapsed(plan, 'c1', true), plan);
  assert.equal(setCharacterCollapsed(plan, 'c2', false), plan);
  const folded = setCharacterCollapsed(plan, 'c2', true);
  assert.deepEqual(folded.collapsedIds, ['c1', 'c9', 'c2']);
  assert.deepEqual(folded.characters, plan.characters);
  assert.equal(plan.collapsedIds.includes('c2'), false);
  assert.deepEqual(setCharacterCollapsed(folded, 'c1', false).collapsedIds, ['c9', 'c2']);
  // 改角色记录（等级、槽位）时折叠状态跟着保留
  assert.deepEqual(setCharacterPlan(folded, 'c1', { ...folded.characters.c1, level: 3 }).collapsedIds, ['c1', 'c9', 'c2']);
  // 旧数据没有折叠字段也能直接折叠
  assert.deepEqual(setCharacterCollapsed({ characters: {} }, 'c1', true).collapsedIds, ['c1']);
});

test('产物筛选：P1 按行星类型过滤，P2–P4 全部列出；P4 在非贫瘠 / 温和行星上提示', () => {
  assert.deepEqual(productsForTier(catalog, 'pi1', '海洋行星').map((p) => p.id), [1]);
  assert.deepEqual(productsForTier(catalog, 'pi1', '温和行星').map((p) => p.id), [1, 2]);
  assert.deepEqual(productsForTier(catalog, 'pi1', '未知类型'), []);
  assert.deepEqual(productsForTier(catalog, 'pi2', '熔岩行星').map((p) => p.id), [10]);
  assert.deepEqual(productsForTier(catalog, 'pi4', '熔岩行星').map((p) => p.id), [40]);

  const p4 = catalog.products.find((p) => p.id === 40);
  assert.equal(productAllowedOnType(p4, '熔岩行星'), true);
  assert.match(productWarning(p4, '熔岩行星'), /四级产物/);
  assert.equal(productWarning(p4, '温和行星'), null);
  assert.equal(productAllowedOnType(catalog.products[0], '熔岩行星'), false);
});

test('槽位校正：星球不在当前星系时清空；P1 与新行星类型不符时清掉，P2 保留；数据没到齐时先不清', () => {
  const record = normalizePlanetaryPlan({
    characters: {
      c1: {
        level: 2,
        system: { id: 1, en: 'S', zh: 'S', security: 1 },
        slots: [
          { planetId: 11, tier: 'pi1', productId: 1 },
          { planetId: 12, tier: 'pi1', productId: 1 },
          { planetId: 99, tier: 'pi2', productId: 10 },
          { planetId: 12, tier: 'pi2', productId: 10 },
        ],
      },
    },
  }).characters.c1;
  const planets = [
    { id: 11, name: 'A', typeId: 2014, typeName: '海洋行星' },
    { id: 12, name: 'B', typeId: 2015, typeName: '熔岩行星' },
  ];
  // 行星列表和目录都还没取到：不动
  assert.deepEqual(reconcileCharacter(record, {}), record);
  const fixed = reconcileCharacter(record, { planetsBySystem: new Map([[1, planets]]), catalog });
  assert.equal(fixed.slots[0].planetId, 11);
  assert.equal(fixed.slots[0].productId, 1);
  assert.equal(fixed.slots[1].planetId, 12);
  assert.equal(fixed.slots[1].productId, null);
  assert.equal(fixed.slots[2].planetId, null);
  assert.equal(fixed.slots[2].productId, null);
  assert.equal(fixed.slots[3].planetId, 12);
  assert.equal(fixed.slots[3].productId, 10);
});

const colony = (overrides) => ({
  planetId: 4001,
  system: { id: 1, en: 'Jita', zh: '吉他', security: 0.95 },
  upgradeLevel: 4,
  lastUpdate: '2027-01-01T00:00:00Z',
  products: [{ id: 1, tier: 'pi1' }],
  selectedProductId: 1,
  selectedTier: 'pi1',
  extractedProducts: [{ id: 2268, zh: '水基液体', en: 'Aqueous Liquids' }],
  ...overrides,
});
const JITA = { id: 1, en: 'Jita', zh: '吉他', security: 0.95 };

test('游戏内已安排的殖民地槽位：只认 ESI 角色带殖民地数据的槽位', () => {
  const esi = { id: 'esi-1', esiId: 1 };
  const manual = { id: 'c1', esiId: null };
  const inGame = slotsFromColonies([colony()])[0];
  assert.equal(isInGameColonySlot(esi, inGame), true);
  // ESI 角色还没在游戏里安排的空槽位、手动填的槽位照常可以调整
  assert.equal(isInGameColonySlot(esi, slotsFromColonies([colony()])[1]), false);
  assert.equal(isInGameColonySlot(esi, { ...inGame, colony: null }), false);
  assert.equal(isInGameColonySlot(manual, inGame), false);
  assert.equal(isInGameColonySlot(null, inGame), false);
});

test('殖民地主产物：取游戏内产物里层级最高的，同级取编号小的；没有生产设施时为 null', () => {
  assert.deepEqual(colonyMainProduct({ products: [{ id: 1, tier: 'pi1' }, { id: 44, tier: 'pi2' }, { id: 10, tier: 'pi2' }] }), { id: 10, tier: 'pi2' });
  assert.deepEqual(colonyMainProduct({ products: [{ id: 23074, tier: 'pi4' }, { id: 44, tier: 'pi2' }] }), { id: 23074, tier: 'pi4' });
  // 层级不认识的产物不参与
  assert.deepEqual(colonyMainProduct({ products: [{ id: 5, tier: 'pi0' }, { id: 1, tier: 'pi1' }] }), { id: 1, tier: 'pi1' });
  assert.equal(colonyMainProduct({ products: [] }), null);
  assert.equal(colonyMainProduct(null), null);
});

test('同步真实殖民地：殖民地占前几个槽位，其余位置保留原来的手动安排', () => {
  const colonies = [
    colony({ planetId: 4001, products: [{ id: 1, tier: 'pi1' }, { id: 10, tier: 'pi2' }], selectedProductId: 10, selectedTier: 'pi2' }),
    colony({ planetId: 5001, system: { id: 2, en: 'Perimeter', zh: '佩里', security: 1 }, upgradeLevel: 0, lastUpdate: null, products: [], selectedProductId: null, selectedTier: null, extractedProducts: [] }),
  ];
  const planned = [
    { system: { id: 3, en: 'S3', zh: '', security: null }, planetId: 6001, tier: 'pi2', productId: 10, colony: null },
    { system: null, planetId: null, tier: 'pi1', productId: null, colony: null },
    { system: { id: 3, en: 'S3', zh: '', security: null }, planetId: null, tier: 'pi1', productId: null, colony: null },
  ];
  const previous = [
    slotsFromColonies([colony({ planetId: 4002 })])[0], // 游戏里已经放弃的殖民地：不再保留
    { system: JITA, planetId: 4001, tier: 'pi1', productId: 1, colony: null }, // 手动安排过、现在已在游戏里建好的星球：由殖民地取代，不留重复
    ...planned,
  ];
  const slots = slotsFromColonies(colonies, previous);
  assert.equal(slots.length, 6);
  assert.deepEqual(slots[0], {
    system: JITA,
    planetId: 4001,
    tier: 'pi2',
    productId: 10,
    // 旧快照没有设施明细和采集程序：这两项为 null
    colony: {
      upgradeLevel: 4,
      lastUpdate: '2027-01-01T00:00:00Z',
      products: [{ id: 1, tier: 'pi1' }, { id: 10, tier: 'pi2' }],
      extractedProducts: [{ id: 2268, zh: '水基液体', en: 'Aqueous Liquids' }],
      factories: null,
      extractors: null,
    },
  });
  // 游戏内没有生产设施的殖民地：层级按 P1、产物为空
  assert.deepEqual([slots[1].planetId, slots[1].tier, slots[1].productId, slots[1].colony.upgradeLevel], [5001, 'pi1', null, 0]);
  assert.deepEqual(slots.slice(2, 5), planned);
  assert.deepEqual(slots[5], { system: null, planetId: null, tier: 'pi1', productId: null, colony: null });
  // 游戏里的殖民地全部放弃后：手动安排全部保留（包括之前被殖民地取代的那颗星球）；之前的记录为空时都是空槽位
  assert.deepEqual(slotsFromColonies([], previous).slice(0, 4), [previous[1], ...planned]);
  assert.deepEqual(slotsFromColonies([colony()])[1], { system: null, planetId: null, tier: 'pi1', productId: null, colony: null });
});

test('殖民地设施与采集程序：规范化时清洗并保留，同步时写进槽位；旧快照按每种产物 1 座工厂估', () => {
  const extractor = { id: 2268, zh: '水基液体', en: 'Aqueous Liquids', heads: 6, qtyPerCycle: 1500, cycleTimeSec: 900, installedTime: '2027-01-01T00:00:00Z', expiryTime: '2027-01-02T00:00:00Z' };
  const [slot] = slotsFromColonies([colony({
    factories: [{ id: 1, tier: 'pi1', count: 3 }, { id: 'x', tier: 'pi1', count: 1 }, { id: 10, tier: 'bad', count: 2 }, { id: 10, tier: 'pi2', count: 0 }],
    extractors: [extractor, { id: 'bad' }],
  })]);
  assert.deepEqual(slot.colony.factories, [{ id: 1, tier: 'pi1', count: 3 }]);
  assert.deepEqual(slot.colony.extractors, [extractor]);
  // 保存再读回也不丢
  const restored = normalizePlanetaryPlan({ characters: { c1: { level: 2, slots: [slot] } } }).characters.c1.slots[0];
  assert.deepEqual(restored.colony.factories, [{ id: 1, tier: 'pi1', count: 3 }]);
  assert.deepEqual(restored.colony.extractors, [extractor]);
  // 工厂数：有明细用明细；旧快照（null）和没有工厂的明细都按产物列表每种 1 座，并标成估算
  assert.deepEqual(colonyFactories(slot.colony), [{ id: 1, tier: 'pi1', count: 3, assumed: false }]);
  const legacy = slotsFromColonies([colony()])[0].colony;
  assert.equal(legacy.factories, null);
  assert.deepEqual(colonyFactories(legacy), [{ id: 1, tier: 'pi1', count: 1, assumed: true }]);
  assert.deepEqual(colonyFactories({ factories: [], products: [{ id: 10, tier: 'pi2' }] }), [{ id: 10, tier: 'pi2', count: 1, assumed: true }]);
  assert.deepEqual(colonyFactories({ factories: [{ id: 1, tier: 'pi1', count: 0 }], products: [{ id: 1, tier: 'pi1' }] }), [{ id: 1, tier: 'pi1', count: 1, assumed: true }]);
  assert.deepEqual(colonyFactories(null), []);
});

test('槽位校正不动游戏内已安排的殖民地：产物与行星类型不符、星球不在行星列表里都保留同步结果，手动槽位照常校正', () => {
  const record = normalizePlanetaryPlan({
    characters: {
      esi1: {
        level: 1,
        slots: [
          { system: JITA, planetId: 11, tier: 'pi1', productId: 2, colony: { upgradeLevel: 3, products: [{ id: 2, tier: 'pi1' }], extractedProducts: [] } },
          { system: JITA, planetId: 12, tier: 'pi1', productId: 1 },
        ],
      },
    },
  }).characters.esi1;
  const planets = [
    { id: 11, name: 'A', typeId: 2014, typeName: '海洋行星' },
    { id: 12, name: 'B', typeId: 2015, typeName: '熔岩行星' },
  ];
  // 两颗星球上选的 P1 都和行星类型不符：殖民地的保留，手动的清掉
  const fixed = reconcileCharacter(record, { planetsBySystem: new Map([[1, planets]]), catalog });
  assert.deepEqual(fixed.slots[0], record.slots[0]);
  assert.deepEqual([fixed.slots[1].planetId, fixed.slots[1].productId], [12, null]);
  // 星球不在星系的行星列表里：殖民地槽位原样保留，手动槽位被清空
  const noColonyPlanet = reconcileCharacter(record, { planetsBySystem: new Map([[1, [planets[1]]]]), catalog });
  assert.deepEqual(noColonyPlanet.slots[0], record.slots[0]);
  assert.deepEqual([noColonyPlanet.slots[1].planetId, noColonyPlanet.slots[1].productId], [12, null]);
  const noManualPlanet = reconcileCharacter(record, { planetsBySystem: new Map([[1, [planets[0]]]]), catalog });
  assert.deepEqual(noManualPlanet.slots[0], record.slots[0]);
  assert.deepEqual([noManualPlanet.slots[1].planetId, noManualPlanet.slots[1].productId, noManualPlanet.slots[1].colony], [null, null, null]);
});

test('星系行星：逐个取行星详情并缓存；有缓存不请求 ESI；第一次请求后落盘；缓存损坏只补缺的', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'planets-'));
  try {
    let calls = 0;
    const planets = {
      40000001: { planet_id: 40000001, system_id: 30000142, name: 'Jita I', type_id: 11 },
      40000002: { planet_id: 40000002, system_id: 30000142, name: 'Jita II', type_id: 2016 },
    };
    const fetchImpl = async (url) => {
      calls++;
      if (url.includes('/universe/systems/')) {
        return { ok: true, status: 200, json: async () => ({ planets: [{ planet_id: 40000001 }, { planet_id: 40000002 }] }) };
      }
      const id = Number(url.match(/planets\/(\d+)\//)[1]);
      return { ok: true, status: 200, json: async () => planets[id] };
    };
    const service = new PlanetService({ cacheDir: dir, fetchImpl });
    const first = await service.systemPlanets(30000142);
    assert.equal(first.source, 'esi');
    assert.deepEqual(first.planets, [
      { id: 40000001, name: 'Jita I', typeId: 11, typeName: '温和行星' },
      { id: 40000002, name: 'Jita II', typeId: 2016, typeName: '贫瘠行星' },
    ]);
    assert.equal(calls, 3);
    const cached = JSON.parse(readFileSync(join(dir, 'system-planets-30000142.json'), 'utf8'));
    assert.equal(cached.planets.length, 2);
    assert.ok(readFileSync(join(dir, 'planet-40000001.json'), 'utf8'));

    // 再取一次：换成一个一调用就报错的 fetch，证明没有发外部请求
    const offline = new PlanetService({ cacheDir: dir, fetchImpl: async () => { throw new Error('不应调用'); } });
    const second = await offline.systemPlanets(30000142);
    assert.equal(second.source, 'cache');
    assert.deepEqual(second.planets, first.planets);

    // 系统缓存内容不完整：只重新取星系信息和缺失的行星详情，已缓存的行星详情不重复请求
    writeFileSync(join(dir, 'system-planets-30000142.json'), JSON.stringify({ systemId: 30000142, planets: [{ id: 'x' }] }));
    const third = await service.systemPlanets(30000142);
    assert.equal(third.source, 'esi');
    assert.equal(calls, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('相邻星系：通过星门取相邻星系并缓存；第二次直接读缓存，不请求 ESI', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'planets-'));
  try {
    let calls = 0;
    const gates = { 5001: 2, 5002: 3, 5003: 1 }; // 5003 通向本星系，要去掉
    const fetchImpl = async (url) => {
      calls++;
      if (url.includes('/universe/systems/1/')) return { ok: true, status: 200, json: async () => ({ stargates: [5001, 5002, 5003] }) };
      const gateId = Number(url.match(/stargates\/(\d+)\//)[1]);
      return { ok: true, status: 200, json: async () => ({ destination: { system_id: gates[gateId] } }) };
    };
    const service = new PlanetService({ cacheDir: dir, fetchImpl });
    const first = await service.systemNeighbors(1);
    assert.deepEqual(first, { neighbors: [2, 3], source: 'esi' });
    assert.equal(calls, 4);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'system-neighbors-1.json'), 'utf8')), { systemId: 1, neighbors: [2, 3] });
    assert.ok(readFileSync(join(dir, 'stargate-5001.json'), 'utf8'));

    const offline = new PlanetService({ cacheDir: dir, fetchImpl: async () => { throw new Error('不应调用'); } });
    assert.deepEqual(await offline.systemNeighbors(1), { neighbors: [2, 3], source: 'cache' });

    // 相邻列表缓存损坏：重新取星系信息，星门去向用已有缓存，不重复请求星门
    writeFileSync(join(dir, 'system-neighbors-1.json'), JSON.stringify({ systemId: 1, neighbors: ['x'] }));
    const third = await service.systemNeighbors(1);
    assert.equal(third.source, 'esi');
    assert.equal(calls, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('星系行星：没有缓存且 ESI 失败时报错，不写缓存', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'planets-'));
  try {
    const service = new PlanetService({ cacheDir: dir, fetchImpl: async () => ({ ok: false, status: 503 }) });
    await assert.rejects(() => service.systemPlanets(30000142), /503/);
    assert.throws(() => readFileSync(join(dir, 'system-planets-30000142.json'), 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('工作区接受 planetaryPlan，未知字段仍被丢弃', () => {
  const state = normalizeWorkspaceState({ planetaryPlan: { characters: { c1: { level: 2 } } }, other: 1 });
  assert.deepEqual(state.planetaryPlan, { characters: { c1: { level: 2 } } });
  assert.equal(state.other, undefined);
});

test('行星目录：P1 由 P0 来源推出可产行星类型，P2–P3 不限类型，P4 附带建议类型', async () => {
  const { Sde } = await import('../src/sde.mjs');
  const sde = new Sde(new URL('../data/sde', import.meta.url).pathname).load();
  const { products } = sde.planetaryCatalog();
  const water = products.find((p) => p.id === 3645);
  assert.equal(water.tier, 'pi1');
  assert.deepEqual([...water.planetTypes].sort(), ['冰体行星', '气体行星', '温和行星', '海洋行星', '贫瘠行星', '风暴行星'].sort());
  const p2 = products.find((p) => p.tier === 'pi2');
  assert.equal(p2.planetTypes, null);
  const p4 = products.find((p) => p.tier === 'pi4');
  assert.deepEqual(p4.recommendedPlanetTypes, ['贫瘠行星', '温和行星']);
  assert.equal(products.filter((p) => p.tier === 'pi4').length > 0, true);
});
