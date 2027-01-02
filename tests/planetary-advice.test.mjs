import assert from 'node:assert/strict';
import test from 'node:test';
import { advisePlanetaryPlan } from '../web/planetary-advice.js';

// 一级：每座工厂每小时 40 个（20 个 / 30 分钟）；二级：每小时 5 个
const p1Recipe = { out: 20, timeSec: 1800, inputs: new Map() };
const p2Recipe = (inputs) => ({ out: 5, timeSec: 3600, inputs: new Map(inputs) });
const line = (productId, tier, count) => ({ productId, tier, count, usable: true, out: tier === 'pi1' ? 20 : 5, timeSec: tier === 'pi1' ? 1800 : 3600, order: 0 });
const planet = (char, name, typeName, ...lines) => ({ key: `${char.id}:${name}`, charId: char.id, charName: char.name, system: { id: 1, en: 'Sys', zh: '' }, planetId: name, planetName: name, planetTypeName: typeName, lines });
const planetIn = (char, system, name, typeName, ...lines) => ({ key: `${char.id}:${name}`, charId: char.id, charName: char.name, system, planetId: name, planetName: name, planetTypeName: typeName, lines });
const character = (id, name, level, ...planetIds) => ({ id, name, esiId: Number(id.slice(1)), planetIds, level });

/** 把角色、星球和需求拼成估算结果的形状，交给合理安排 */
function advise({ characters, planets, needs, catalog, planetsBySystem = new Map(), neighborsBySystem = new Map() }) {
  const plan = { characters: Object.fromEntries(characters.map((char) => [char.id, { level: char.level, slots: char.planetIds.map((planetId) => ({ planetId })) }])) };
  const demand = new Map(needs.map((need) => [need.id, { id: need.id, zh: need.zh, tier: need.tier, qty: need.qty, ...(need.recipe ?? p1Recipe) }]));
  const forecast = {
    products: needs.map((need) => ({ id: need.id, zh: need.zh, tier: need.tier, qty: need.qty })),
    total: { blockedCount: 0, doneAt: 3600 },
    demand,
    planets,
  };
  const types = Object.fromEntries(catalog.map(([id, planetTypes]) => [id, planetTypes]));
  return advisePlanetaryPlan({ forecast, plan, characters, planetsBySystem, neighborsBySystem, catalog: { products: Object.entries(types).map(([id, planetTypes]) => ({ id: Number(id), planetTypes })) } });
}
const rowOf = (advice, id) => advice.p1.find((row) => row.id === id);

test('合理安排：按技能算槽位，过剩和闲置的星球转给缺口产物，空槽位新建殖民地', () => {
  const a = character('c1', '角色一', 4, 'p1', 'p2', 'p3', 'p4'); // 可管 5 颗，已安排 4 颗
  const advice = advise({
    characters: [a],
    planets: [planet(a, 'p1', '温和行星', line(1, 'pi1', 10)), planet(a, 'p2', '温和行星', line(1, 'pi1', 10)), planet(a, 'p3', '温和行星', line(9, 'pi1', 10)), planet(a, 'p4', '温和行星', line(2, 'pi1', 10))],
    needs: [{ id: 1, zh: '甲', tier: 'pi1', qty: 12_000 }, { id: 2, zh: '乙', tier: 'pi1', qty: 800 }],
    catalog: [[1, ['温和行星']], [2, ['温和行星']], [9, ['温和行星']]],
    planetsBySystem: new Map([[1, { status: 'ready', planets: [{ id: 'p5', name: 'p5', typeName: '温和行星' }] }]]),
  });
  // 产物 9 不在需求里：它的星球改产甲；甲还差一截，用空槽位再建一颗
  assert.deepEqual(advice.slots.map((slot) => [slot.allowed, slot.used, slot.free, slot.over]), [[5, 4, 1, 0]]);
  assert.deepEqual(advice.changes.map((change) => [change.planetName, change.from, change.to, change.wasIdle]), [['p3', 9, 1, true]]);
  assert.deepEqual(advice.newColonies.map((colony) => [colony.charName, colony.planetName, colony.productId]), [['角色一', 'p5', 1]]);
  assert.deepEqual([rowOf(advice, 1).planets, rowOf(advice, 1).capacity, rowOf(advice, 1).hours], [4, 40, 7.5]);
  // 乙的需求很小，自己的星球够用，保持不变
  assert.deepEqual([rowOf(advice, 2).planets, rowOf(advice, 2).capacity, rowOf(advice, 2).hours], [1, 10, 2]);
  assert.deepEqual([advice.gaps.length, advice.keptIdle.length, advice.surplus.length], [0, 0, 0]);
});

test('行星类型限制：只能熔岩的产物先拿到熔岩星，补不齐时列出类型合适的工厂星', () => {
  const a = character('c1', '角色一', 2, 'L1', 'P1', 'G1'); // 可管 3 颗，没有空槽
  const b = character('c2', '角色二', 0, 'L2');
  const advice = advise({
    characters: [a, b],
    planets: [
      planet(a, 'L1', '熔岩行星', line(2, 'pi1', 10)),
      planet(a, 'P1', '等离子行星', line(2, 'pi1', 10)),
      planet(a, 'G1', '气体行星', line(3, 'pi1', 10)), // 产物 3 不在需求里，气体行星采不了甲和乙
      planet(b, 'L2', '熔岩行星', line(4, 'pi2', 4)), // 工厂星：不参与改产
    ],
    needs: [{ id: 1, zh: '甲', tier: 'pi1', qty: 8000 }, { id: 2, zh: '乙', tier: 'pi1', qty: 4000 }, { id: 4, zh: '丙', tier: 'pi2', qty: 400, recipe: p2Recipe([[2, 8]]) }],
    catalog: [[1, ['熔岩行星']], [2, ['熔岩行星', '等离子行星']], [3, ['气体行星']]],
  });
  // 甲只能用熔岩星：把乙的熔岩星拿过来；乙留在等离子星上
  assert.deepEqual(advice.changes.map((change) => [change.planetName, change.from, change.to, change.wasIdle]), [['L1', 2, 1, false]]);
  assert.deepEqual([rowOf(advice, 1).capacity, rowOf(advice, 1).hours, rowOf(advice, 2).planets], [10, 20, 1]);
  // 甲还要更多熔岩星，但没有空槽：报成缺口，并列出可以改成一级星的工厂星
  assert.equal(advice.gaps.length, 1);
  assert.deepEqual([advice.gaps[0].id, advice.gaps[0].gapPlanets, advice.gaps[0].types, advice.gaps[0].slotsLeft], [1, 1, ['熔岩行星'], 0]);
  assert.deepEqual(advice.gaps[0].candidates.map((candidate) => [candidate.charName, candidate.planetName]), [['角色二', 'L2']]);
  // 气体行星没有缺口产物能用：继续闲置（带上原产物名）
  assert.deepEqual(advice.keptIdle.map((item) => [item.planetName, item.productName]), [['G1', '#3']]);
});

test('只有最慢的一级产物报缺口：产能富余的产物即使离理想分法差得远也不报', () => {
  const a = character('c1', '角色一', 5, 'A1', 'A2', 'B1', 'B2', 'B3', 'C1');
  const b = character('c2', '角色二', 3, 'C2', 'C3', 'D1', 'D2');
  const advice = advise({
    characters: [a, b],
    planets: [
      planet(a, 'A1', '熔岩行星', line(1, 'pi1', 10)),
      planet(a, 'A2', '熔岩行星', line(1, 'pi1', 10)),
      planet(a, 'B1', '气体行星', line(2, 'pi1', 10)),
      planet(a, 'B2', '气体行星', line(2, 'pi1', 10)),
      planet(a, 'B3', '气体行星', line(2, 'pi1', 10)),
      planet(a, 'C1', '温和行星', line(3, 'pi1', 10)),
      planet(b, 'C2', '温和行星', line(3, 'pi1', 10)),
      planet(b, 'C3', '温和行星', line(3, 'pi1', 10)),
      planet(b, 'D1', '冰体行星', line(4, 'pi1', 10)),
      planet(b, 'D2', '冰体行星', line(4, 'pi1', 10)),
    ],
    needs: [
      { id: 1, zh: '甲', tier: 'pi1', qty: 10000 },
      { id: 2, zh: '乙', tier: 'pi1', qty: 9000 },
      { id: 3, zh: '丙', tier: 'pi1', qty: 100 },
      { id: 4, zh: '丁', tier: 'pi1', qty: 100 },
    ],
    catalog: [[1, ['熔岩行星']], [2, ['气体行星']], [3, ['温和行星']], [4, ['冰体行星']]],
  });
  // 甲最慢（12.5 小时）且离理想分法差约 2 颗，报缺口；乙 7.5 小时，离理想分法也差 1 颗左右，但补它不会缩短总时间，不报
  assert.deepEqual([advice.gaps.length, advice.gaps[0].id, advice.gaps[0].gapPlanets], [1, 1, 2]);
  assert.deepEqual([rowOf(advice, 1).hours, rowOf(advice, 2).hours], [12.5, 7.5]);
  assert.deepEqual([rowOf(advice, 2).gap, rowOf(advice, 2).gapPlanets], [0, 0]);
});

test('搬迁用不到的殖民地：先在同一星系找未建行星，没有再看相邻星系', () => {
  const sys1 = { id: 1, en: 'Home', zh: '主星系' };
  const sys2 = { id: 2, en: 'Next', zh: '邻星系' };
  const a = character('c1', '角色一', 1, 'p1', 'p2'); // 可管 2 颗，已满：p1 产需要的甲，p2 产不需要的丙
  const base = {
    characters: [a],
    planets: [planetIn(a, sys1, 'p1', '温和行星', line(1, 'pi1', 10)), planetIn(a, sys1, 'p2', '温和行星', line(3, 'pi1', 10))],
    needs: [{ id: 1, zh: '甲', tier: 'pi1', qty: 4000 }, { id: 2, zh: '乙', tier: 'pi1', qty: 4000 }],
    catalog: [[1, ['温和行星']], [2, ['等离子行星']], [3, ['温和行星']]],
  };
  // 同星系的主星有未建的等离子行星 p3，相邻星系也有 q1：先选同星系的 p3
  const same = advise({
    ...base,
    planetsBySystem: new Map([
      [1, { status: 'ready', planets: [{ id: 'p3', name: 'p3', typeName: '等离子行星' }] }],
      [2, { status: 'ready', planets: [{ id: 'q1', name: 'q1', typeName: '等离子行星' }] }],
    ]),
    neighborsBySystem: new Map([[1, { status: 'ready', systems: [sys2] }]]),
  });
  assert.deepEqual(same.relocations.map((r) => [r.charName, r.from.planetName, r.from.productName, r.planetName, r.relation, r.systemName, r.productName]), [
    ['角色一', 'p2', '#3', 'p3', 'same', '主星系', '乙'],
  ]);
  assert.deepEqual([same.gaps.length, same.keptIdle.length, same.newColonies.length], [0, 0, 0]);
  // 同星系没有合适的未建行星：去相邻星系 q1 新建
  const adjacent = advise({
    ...base,
    planetsBySystem: new Map([
      [1, { status: 'ready', planets: [{ id: 'p3', name: 'p3', typeName: '温和行星' }] }],
      [2, { status: 'ready', planets: [{ id: 'q1', name: 'q1', typeName: '等离子行星' }] }],
    ]),
    neighborsBySystem: new Map([[1, { status: 'ready', systems: [sys2] }]]),
  });
  assert.deepEqual(adjacent.relocations.map((r) => [r.from.planetName, r.planetName, r.relation, r.systemName]), [['p2', 'q1', 'adjacent', '邻星系']]);
  assert.deepEqual([rowOf(adjacent, 2).capacity, rowOf(adjacent, 2).hours], [10, 10]);
});

test('二级以上按需求量分工厂，没有工厂的产物至少 1 座；二级明显更慢时给出跨级建议', () => {
  const a = character('c1', '角色一', 2, 'X1', 'F1');
  const advice = advise({
    characters: [a],
    planets: [planet(a, 'X1', '温和行星', line(1, 'pi1', 10)), planet(a, 'F1', '贫瘠行星', line(4, 'pi2', 12), line(5, 'pi2', 4))],
    needs: [
      { id: 1, zh: '甲', tier: 'pi1', qty: 4000 },
      { id: 4, zh: '丙', tier: 'pi2', qty: 5000, recipe: p2Recipe([[1, 8]]) },
      { id: 5, zh: '丁', tier: 'pi2', qty: 5000, recipe: p2Recipe([[1, 8]]) },
      { id: 6, zh: '戊', tier: 'pi2', qty: 100, recipe: p2Recipe([]) },
    ],
    catalog: [[1, ['温和行星']]],
  });
  assert.deepEqual(advice.higher.map((row) => [row.id, row.current, row.suggested, row.missing]), [[4, 12, 8, false], [5, 4, 8, false], [6, 0, 1, true]]);
  // 一级 10 小时做完，二级 16 座工厂要 126 小时：建议在工厂星上补二级工厂
  assert.deepEqual(advice.tierHours.map((row) => [row.tier, Math.round(row.hours)]), [['pi2', 126]]);
  assert.deepEqual([advice.crossTier.direction, advice.crossTier.tier, advice.crossTier.factories], ['toFactory', 'pi2', 186]);
  // 调整后每种产物都有产线：能算出全部完成的用时
  assert.ok(advice.after.doneAt > 0 && advice.after.missing.length === 0, JSON.stringify(advice.after));
});
