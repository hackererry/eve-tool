import assert from 'node:assert/strict';
import test from 'node:test';
import { calculate } from '../web/engine.js';
import { characterMeets, characterSlots, defaultCharacter, inventorSkills, jobTimeMultiplier, normalizeCharacter } from '../web/rules.js';
import { planSchedule } from '../web/schedule.js';
import { collectTasks } from '../web/tasks.js';

const near = (actual, expected, tolerance = 1e-9) => assert.ok(Math.abs(actual - expected) <= tolerance * Math.max(1, Math.abs(expected)), `${actual} ≈ ${expected}`);
/** 指定几项技能，其余为 0。 */
const NO_SKILLS = Object.fromEntries(Object.keys(defaultCharacter('x').skills).map((key) => [key, 0]));
const char = (name, skills = {}) => normalizeCharacter({ id: name, name, skills: { ...NO_SKILLS, ...skills } });

test('任务时间乘数：通用技能按活动取，配方技能只有带加成的才算', () => {
  const full = defaultCharacter('x').skills;
  near(jobTimeMultiplier(full, 'manufacturing', [[4242, 5]], [4242]), 0.85 * 0.8 * 0.95);
  near(jobTimeMultiplier(full, 'manufacturing', [[4242, 5], [3380, 5]], [4242]), 0.85 * 0.8 * 0.95); // 工业理论是通用技能，不重复计算
  near(jobTimeMultiplier(full, 'manufacturing', [[4242, 5], [99, 5]], [4242]), 0.85 * 0.8 * 0.95); // 99 不在带加成的名单里
  near(jobTimeMultiplier(full, 'manufacturing', [[4242, 5]], null), 0.85 * 0.8 * 0.95); // 不给名单时按全部都有算
  near(jobTimeMultiplier(full, 'reaction', [[45746, 5]], [45746]), 0.85 * 0.8); // 反应理论每级 -4%
  near(jobTimeMultiplier(full, 'copying', [], null), 0.85 * 0.75); // 科学原理只加快拷贝
  near(jobTimeMultiplier(full, 'invention', [[4242, 5], [23121, 5]], [4242]), 0.85 * 0.95); // 发明：高级工业理论 + 数据核心技能，不含加密技术和科学原理
  near(jobTimeMultiplier(char('none').skills, 'manufacturing', [[4242, 5]], [4242]), 0.95);
});

test('角色的任务槽：基础 1 个，高级技能有前置要求', () => {
  assert.deepEqual(characterSlots(char('a', { massProduction: 3 })), { manufacturing: 4, reaction: 1, science: 1 });
  assert.equal(characterSlots(char('a', { massProduction: 3, advancedMassProduction: 5 })).manufacturing, 4); // 没学到 5 级，高级的不算
  assert.equal(characterSlots(char('a', { massProduction: 5, advancedMassProduction: 4 })).manufacturing, 10);
  assert.equal(characterSlots(char('a', { massReactions: 5, advancedMassReactions: 5 })).reaction, 11);
  assert.equal(characterSlots(char('a', { laboratoryOperation: 5, advancedLaboratoryOperation: 1 })).science, 7);
  assert.equal(characterSlots(defaultCharacter('a')).manufacturing, 11);
});

test('技能门槛：通用技能看对应等级，其它技能看专业配方技能', () => {
  const c = char('a', { industry: 5, encryption: 2, specialist: 4 });
  assert.equal(characterMeets(c, [[3380, 5], [11442, 4], [23121, 2]]), true);
  assert.equal(characterMeets(c, [[11442, 5]]), false);
  assert.equal(characterMeets(c, [[23121, 3]]), false);
  assert.deepEqual(inventorSkills(c), { science: 4, encryption: 2 });
});

// ---- 排程 ------------------------------------------------------------------------
const task = (key, runs, extra = {}) => ({ key, activity: 'manufacturing', typeId: 1, en: key, zh: '', runs, maxRuns: 100, baseTime: 3600, skills: [], needs: [], next: [], ...extra });
const scheduledOf = (schedule, key) => schedule.scheduled.find((t) => t.key === key);

test('排程：同一个角色的多个任务槽并行工作，有先后关系的任务依次进行', () => {
  const worker = char('w', { massProduction: 1 });
  const free = planSchedule([task('a', 1), task('b', 1)], [worker]);
  assert.equal(free.makespan, 3600);
  assert.equal(free.totalWork, 7200);
  const chained = planSchedule([task('a', 1, { next: ['b'] }), task('b', 1, { needs: ['a'] })], [worker]);
  assert.equal(chained.makespan, 7200);
  assert.equal(scheduledOf(chained, 'b').start, 3600);
});

test('排程：任务很多时拆成多份放到各个任务槽上，每份不超过蓝图的单任务上限', () => {
  const oneSlot = planSchedule([task('a', 1000)], [char('s', { massProduction: 0 })]);
  assert.equal(oneSlot.makespan, 1000 * 3600);
  assert.equal(oneSlot.scheduled[0].chunks.length, 10); // 上限 100 run，至少拆 10 份
  const many = planSchedule([task('a', 1000)], [char('m', { massProduction: 5, advancedMassProduction: 5 })]);
  const chunks = many.scheduled[0].chunks;
  assert.equal(chunks.length, 11);
  assert.ok(chunks.every((c) => c.runs <= 100 + 1e-6));
  assert.equal(new Set(chunks.map((c) => c.slot)).size, 11);
  near(many.makespan, (1000 / 11) * 3600);
  assert.equal(many.characters[0].slots.manufacturing, 11);
});

test('排程：做得快的角色优先；没人满足技能要求时不排，并明确列出来', () => {
  const slow = char('慢', { massProduction: 0 });
  const fast = char('快', { massProduction: 0, industry: 5, advancedIndustry: 5 });
  const pick = planSchedule([task('a', 1)], [slow, fast]);
  assert.equal(pick.scheduled[0].chunks[0].character, 1);
  near(pick.makespan, 3600 * 0.8 * 0.85);
  const stuck = planSchedule([task('a', 1, { skills: [[11442, 5]] })], [char('新手', { specialist: 3 })]);
  assert.equal(stuck.scheduled.length, 0);
  assert.equal(stuck.unscheduled.length, 1);
  assert.equal(stuck.makespan, 0);
});

test('排程：反应和科学任务用各自的任务槽，互不占用', () => {
  const reacter = char('r', { reactions: 0 });
  const twoReactions = planSchedule([task('a', 1, { activity: 'reaction' }), task('b', 1, { activity: 'reaction' })], [reacter]);
  assert.equal(twoReactions.makespan, 7200); // 只有 1 个反应槽
  assert.equal(twoReactions.characters[0].busy.reaction, 7200);
  const mixed = planSchedule([task('a', 1, { activity: 'reaction' }), task('m', 1), task('i', 1, { activity: 'invention', maxRuns: 1 })], [reacter]);
  assert.equal(mixed.makespan, 3600); // 反应槽、制造槽、科学槽各一个，三件事同时做
});

// ---- 任务汇总 ---------------------------------------------------------------------
const make = (id, runs, children = [], extra = {}) => ({ id, en: `T${id}`, zh: `物品${id}`, kind: 'make', k: 'manufacture', recipe: 0, children, detail: { activity: 'manufacturing', runs, maxRuns: 100, baseTime: 60, skills: [[11442, 1]], ...extra } });

test('任务汇总：同一物品的工序合并，先后关系保留，T2 补上拷贝和发明', () => {
  const { tasks, droppedEdges } = collectTasks([make(1, 1, [make(2, 2)]), make(3, 1, [make(2, 3), make(4, 1, [], { bpc: { bpcs: 2, attempts: 0.5, copyTimeBase: 240, inventionTimeBase: 7800, invSkills: [[11442, 1]], t1MaxRuns: 600, t1Product: 5, from: 6 } })])], { 5: { en: 'T1', zh: '' } });
  const by = Object.fromEntries(tasks.map((t) => [t.key, t]));
  assert.equal(by['m:2:0'].runs, 5);
  assert.deepEqual([...by['m:2:0'].next].sort(), ['m:1:0', 'm:3:0']);
  assert.equal(by['m:1:0'].needs[0], 'm:2:0');
  assert.equal(by['c:4'].runs, 1); // 2 张蓝图副本 × 平均 0.5 次尝试... 即每张副本 1 / 成功率 = 2 次
  assert.equal(by['i:4'].maxRuns, 1);
  assert.deepEqual(by['m:4:0'].needs, ['i:4']);
  assert.deepEqual(by['i:4'].needs, ['c:4']);
  assert.equal(droppedEdges, 0);
});

test('任务汇总：两个成品互相依赖时丢掉会让关系成环的那条', () => {
  // 成品甲：A 需要 B，B 需要 C；成品乙：C 需要 B，B 需要 A
  const { tasks, droppedEdges } = collectTasks([make(1, 1, [make(2, 1, [make(3, 1)])]), make(3, 1, [make(2, 1, [make(1, 1)])])]);
  const by = Object.fromEntries(tasks.map((t) => [t.key, t]));
  assert.ok(droppedEdges >= 1);
  const next = (key) => by[key].next;
  assert.ok(!next('m:1:0').some((k) => next(k).includes('m:1:0')), '不成环');
  const schedule = planSchedule(tasks, [defaultCharacter('a')]);
  assert.equal(schedule.unscheduled.length, 0);
  assert.equal(schedule.scheduled.length, tasks.length);
});

// ---- 引擎：多个成品与角色 -----------------------------------------------------------
const item = (id, extra = {}) => ({ id, en: `Item ${id}`, zh: `物品 ${id}`, cls: 'other', tradable: true, cat: 7, grp: 1, recipes: [], ...extra });
const manufacture = (mats, extra = {}) => ({ k: 'manufacture', bp: 9000, out: 1, time: 600, mats, skills: [[3380, 1]], maxRuns: 100, tech: 1, bpo: true, ...extra });

test('引擎：多个成品合并计算，合计等于各成品之和，任务按物品合并', () => {
  const nodes = {
    1: item(1, { recipes: [manufacture([[2, 10]])] }),
    3: item(3, { recipes: [manufacture([[2, 20]])] }),
    2: item(2, { recipes: [manufacture([[4, 1]])] }),
    4: item(4),
  };
  const prices = { 1: { sell: 100, buy: 90 }, 2: { sell: 1, buy: 0.9 }, 3: { sell: 100, buy: 90 }, 4: { sell: 1, buy: 0.9 } };
  const input = { nodes, priceOf: (id, side) => prices[id]?.[side] ?? null, adjustedOf: () => 1, settings: { mode: 'make' } };
  const both = calculate({ ...input, products: [{ id: 1, qty: 1 }, { id: 3, qty: 2 }] });
  const first = calculate({ ...input, productId: 1, qty: 1 });
  const second = calculate({ ...input, productId: 3, qty: 2 });
  assert.equal(both.products.length, 2);
  near(both.summary.totalCost, first.summary.totalCost + second.summary.totalCost);
  near(both.summary.profit, first.summary.profit + second.summary.profit);
  assert.equal(both.summary.qty, null); // 多个成品时没有“单件”可言
  assert.equal(both.root, both.products[0].root);
  const merged = both.tasks.find((t) => t.key === 'm:2:0');
  near(merged.runs, 9 + 36); // 中间产物按比例折算：ME 10% 后分别是 9 个和 36 个
});

test('引擎：工序时间取能做的角色里最快的；没人能做时标记出来', () => {
  const nodes = { 1: item(1, { recipes: [manufacture([[2, 1]])] }), 2: item(2, { recipes: [manufacture([[4, 1]], { skills: [[3380, 5]] })] }), 4: item(4) };
  const prices = { 1: { sell: 100, buy: 90 }, 2: { sell: 1, buy: 0.9 }, 4: { sell: 1, buy: 0.9 } };
  const input = { nodes, priceOf: (id, side) => prices[id]?.[side] ?? null, adjustedOf: () => 1, settings: { mode: 'make' } };
  const [root] = calculate({ ...input, productId: 1, qty: 1 }).root.children;
  near(root.detail.baseTime, 600 * 0.8); // TE 20%，不含角色技能
  const speedy = calculate({ ...input, productId: 1, qty: 1, characters: [char('新手', { specialist: 5 }), char('老手', { industry: 5, advancedIndustry: 5, specialist: 5 })] });
  const job = speedy.products[0].root.children[0];
  assert.equal(job.detail.noCharacter, false);
  near(job.detail.timeSec, 600 * 0.8 * 0.8 * 0.85);
  const nobody = calculate({ ...input, productId: 1, qty: 1, characters: [char('新手', { specialist: 5 })] });
  assert.equal(nobody.products[0].root.children[0].detail.noCharacter, true); // 工业理论不到 5 级
  assert.equal(nobody.products[0].root.children[0].kind, 'make'); // 成本照常计算，只是排不进任务安排
});
