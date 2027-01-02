import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PLANS_KEY,
  activePlan,
  cleanPlanName,
  createPlan,
  deletePlan,
  emptyStore,
  loadPlanStore,
  normalizeDecisions,
  normalizePlanData,
  normalizeProducts,
  parsePlanJson,
  renamePlan,
  selectPlan,
  serializePlan,
  snapshotState,
  updatePlan,
  writePlanStore,
} from '../web/plans.js';
import { defaultSettings } from '../web/rules.js';

const META = { hubs: [{ id: 'jita', name: 'Jita 4-4' }, { id: 'amarr', name: 'Amarr VIII' }] };

const sampleData = () => ({
  products: [{ id: 2456, qty: 10 }, { id: 2454, qty: 2 }],
  hubId: 'amarr',
  system: { id: 30002187, en: 'Amarr', zh: '阿玛尔' },
  settings: { mode: 'make', batchMode: 'exact' },
  characters: [{ id: 'c1', name: '角色 1', skills: { massProduction: 3 } }],
  decisions: { 2454: { kind: 'buy' }, 34: { kind: 'refine', src: 1230 }, bad: { kind: 'x' } },
  currentProductId: 2454,
});

const fakeStorage = () => {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    _map: map,
  };
};

test('成品清单只保留正整数 id 与有效数量并按 id 去重', () => {
  assert.deepEqual(normalizeProducts([{ id: 18, qty: 0 }, { id: '18', qty: 99 }, { id: -1, qty: 1 }, { id: 'abc' }, null, { id: 34, qty: 2.6 }]), [
    { id: 18, qty: 1 },
    { id: 34, qty: 3 },
  ]);
  assert.deepEqual(normalizeProducts('bad'), []);
});

test('逐行选择只保留已知字段与合法 kind', () => {
  assert.deepEqual(normalizeDecisions({ 34: { kind: 'refine', src: 1230, junk: 1 }, 35: { kind: 'nope' }, 36: { kind: 'make', recipe: 0 }, x: { kind: 'buy' } }), {
    34: { kind: 'refine', src: 1230 },
    36: { kind: 'make' },
  });
});

test('逐行选择保留蓝图 ME / TE 覆盖：只含 me / te 的条目也保留，越界的截到边界，非法值丢弃', () => {
  assert.deepEqual(normalizeDecisions({ 34: { me: 4 }, 35: { te: 99, me: -3 }, 36: { me: 'x' }, 37: { kind: 'make', me: 2.6 } }), {
    34: { me: 4 },
    35: { te: 20, me: 0 },
    37: { kind: 'make', me: 3 },
  });
});

test('方案数据校验：坏字段回退默认值，不抛错', () => {
  const normalized = normalizePlanData(
    {
      products: [{ id: 2456, qty: 5 }, { id: 'x' }],
      hubId: 'nowhere',
      system: { en: 'no id' },
      settings: { mode: 'auto', facility: { rig: 2 } },
      decisions: { 2456: { kind: 'buy' }, nope: 1 },
      characters: Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, name: `角色 ${i}`, skills: { massProduction: 99 } })),
      currentProductId: 9999,
    },
    META,
  );
  assert.deepEqual(normalized.products, [{ id: 2456, qty: 5 }]);
  assert.equal(normalized.hubId, 'jita'); // 未知枢纽退回第一个
  assert.equal(normalized.system, null);
  assert.equal(normalized.settings.mode, 'auto');
  assert.equal(normalized.settings.facility.rig, 2);
  assert.equal(normalized.settings.batchMode, defaultSettings().batchMode); // 缺的字段用默认值
  // 旧方案内嵌角色转成全局角色的迁移数据，方案本身只保留选中的角色 id
  assert.equal(normalized.legacyCharacters.length, 20); // 不再截断角色数量
  assert.equal(normalized.legacyCharacters[0].skills.massProduction, 5); // 技能等级限制在 0～5
  assert.equal(normalized.planCharacters.length, 20);
  assert.equal(normalized.planCharacters[0].characterId, 'c0');
  assert.deepEqual(normalized.decisions, { 2456: { kind: 'buy' } });
  assert.equal(normalized.currentProductId, 2456); // 不存在的成品回退到第一个

  const empty = normalizePlanData(null, META);
  assert.deepEqual(empty.products, []);
  assert.equal(empty.hubId, 'jita');
  assert.equal(empty.planCharacters.length, 0);
  assert.equal(empty.legacyCharacters.length, 0);
  assert.equal(empty.settings.mode, defaultSettings().mode);
});

test('快照是深拷贝，之后改状态不影响快照', () => {
  const state = {
    products: [{ id: 2456, qty: 1 }],
    hubId: 'jita',
    system: null,
    settings: { mode: 'buy', oreChoice: { 34: 1230 } },
    planCharacters: [{ characterId: 'c1', stages: ['t1'] }],
    decisions: { 34: { kind: 'buy' } },
    currentProductId: 2456,
  };
  const snapshot = snapshotState(state);
  state.products[0].qty = 100;
  state.decisions[34].kind = 'make';
  state.settings.oreChoice[34] = 999;
  assert.equal(snapshot.products[0].qty, 1);
  assert.equal(snapshot.decisions[34].kind, 'buy');
  assert.equal(snapshot.settings.oreChoice[34], 1230);
  assert.deepEqual(snapshot.planCharacters, [{ characterId: 'c1', stages: ['t1'] }]);
  assert.equal('characters' in snapshot, false);
});

test('方案的保存、更新、重命名、切换与删除', () => {
  let store = emptyStore();
  store = createPlan(store, '  吉他   制造  ', sampleData());
  const first = activePlan(store);
  assert.equal(first.name, '吉他 制造');
  assert.equal(activePlan(store).id, first.id);

  // 重名自动加序号
  store = createPlan(store, '吉他 制造', sampleData());
  const second = activePlan(store);
  assert.equal(second.name, '吉他 制造 (2)');
  assert.notEqual(second.id, first.id);
  assert.equal(store.plans.length, 2);

  // 空名用默认名称
  store = createPlan(store, '   ', sampleData());
  assert.equal(activePlan(store).name, '未命名方案');

  // 更新
  store = updatePlan(store, first.id, { ...sampleData(), products: [{ id: 18, qty: 3 }] });
  assert.deepEqual(store.plans.find((p) => p.id === first.id).data.products, [{ id: 18, qty: 3 }]);
  assert.equal(store.plans.find((p) => p.id === second.id).data.products.length, 2);
  // 不存在的 id 不改变 store
  assert.equal(updatePlan(store, 'missing', sampleData()), store);

  // 切换
  store = selectPlan(store, first.id);
  assert.equal(store.activeId, first.id);
  assert.equal(selectPlan(store, 'missing').activeId, null);

  // 重命名：改成已有的名字时自动避免重名，自身原名不算占用
  store = renamePlan(store, first.id, '吉他 制造 (2)');
  assert.equal(store.plans.find((p) => p.id === first.id).name, '吉他 制造 (2) (2)');
  store = renamePlan(store, first.id, '吉他 制造 (2) (2)');
  assert.equal(store.plans.find((p) => p.id === first.id).name, '吉他 制造 (2) (2)');

  // 删除活动方案后变为未保存状态；删除其它方案不影响 activeId
  store = selectPlan(store, second.id);
  store = deletePlan(store, first.id);
  assert.equal(store.activeId, second.id);
  assert.equal(store.plans.length, 2);
  store = deletePlan(store, second.id);
  assert.equal(store.activeId, null);
  assert.equal(activePlan(store), null);
});

test('导出与导入往返；非法内容报错', () => {
  const store = createPlan(emptyStore(), '方案 A', sampleData());
  const plan = activePlan(store);
  const text = serializePlan(plan);
  const parsed = parsePlanJson(text, META);
  assert.equal(parsed.name, '方案 A');
  assert.deepEqual(parsed.data.products, [{ id: 2456, qty: 10 }, { id: 2454, qty: 2 }]);
  assert.equal(parsed.data.hubId, 'amarr');
  assert.equal(parsed.data.system.id, 30002187);
  assert.equal(parsed.data.settings.mode, 'make');
  assert.deepEqual(parsed.data.decisions[2454], { kind: 'buy' });
  assert.equal(parsed.data.currentProductId, 2454);

  assert.throws(() => parsePlanJson('{bad', META), /JSON/);
  assert.throws(() => parsePlanJson('{"format":"other"}', META), /不是本工具/);
  assert.throws(() => parsePlanJson(JSON.stringify({ format: 'eve-indy-plan', version: 99, data: {} }), META), /版本/);
  assert.throws(() => parsePlanJson(JSON.stringify({ format: 'eve-indy-plan', version: 1, name: '空', data: { products: [] } }), META), /没有成品/);
});

test('本地存储读写：兼容损坏内容与不可用的存储', () => {
  const storage = fakeStorage();
  const store = createPlan(emptyStore(), '方案 A', sampleData());
  assert.equal(writePlanStore(store, storage), true);
  assert.equal(loadPlanStore(storage).plans[0].name, '方案 A');
  assert.equal(loadPlanStore(storage).activeId, store.activeId);

  storage.setItem(PLANS_KEY, '{broken');
  assert.deepEqual(loadPlanStore(storage), emptyStore());

  storage.setItem(PLANS_KEY, JSON.stringify({ activeId: 'p1', plans: [{ id: 'p1', name: 'A', data: {} }, { id: 'p1', name: 'dup', data: {} }, { name: 'no id', data: {} }, null] }));
  const loaded = loadPlanStore(storage);
  assert.equal(loaded.plans.length, 1);
  assert.equal(loaded.activeId, 'p1');

  const brokenStorage = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  assert.deepEqual(loadPlanStore(brokenStorage), emptyStore());
  assert.equal(writePlanStore(store, brokenStorage), false);
  assert.equal(writePlanStore(store, null), false);
  assert.equal(loadPlanStore(null).plans.length, 0);

  assert.equal(cleanPlanName('a\u0000  b'), 'a\u0000 b');
});
