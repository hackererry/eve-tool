import assert from 'node:assert/strict';
import test from 'node:test';
import { calculate } from '../web/engine.js';
import { characterAllowsStage, characterMeets, characterSlots, defaultCharacter, inventorSkills, jobTimeMultiplier, normalizeCharacter, stageOfTask, TASK_STAGE_KEYS } from '../web/rules.js';
import { planSchedule } from '../web/schedule.js';
import { collectTasks } from '../web/tasks.js';
import { mergeWorkspaces } from '../web/plans.js';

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

test('任务阶段：按任务类别和物品类型自动划分', () => {
  assert.equal(stageOfTask({ activity: 'copying' }), 'science');
  assert.equal(stageOfTask({ activity: 'invention' }), 'science');
  assert.equal(stageOfTask({ activity: 'reaction', cls: 'moon_processed' }), 'reaction1');
  assert.equal(stageOfTask({ activity: 'reaction', cls: 'moon_advanced' }), 'reaction2');
  assert.equal(stageOfTask({ activity: 'manufacturing', cls: 'component', tech: 0 }), 'component');
  assert.equal(stageOfTask({ activity: 'manufacturing', cls: 'other', tech: 2 }), 't2final');
  assert.equal(stageOfTask({ activity: 'manufacturing', cls: 'other', tech: 1 }), 't1');
  assert.equal(stageOfTask({ activity: 'manufacturing', cls: 'fuel_block', tech: 0 }), 't1');
});

test('任务汇总：每个任务带上所属阶段（制造 / 反应 / 科学）', () => {
  const nodes = {
    10: { cls: 'moon_processed', recipes: [{ k: 'reaction', tech: 0 }] },
    11: { cls: 'moon_advanced', recipes: [{ k: 'reaction', tech: 0 }] },
    12: { cls: 'fuel_block', recipes: [{ k: 'manufacture', tech: 0 }] },
    13: { cls: 'other', recipes: [{ k: 'manufacture', tech: 1 }] },
    14: { cls: 'component', recipes: [{ k: 'manufacture', tech: 0 }] },
    15: { cls: 'other', recipes: [{ k: 'manufacture', tech: 2 }] },
    5: { en: 'T1', zh: '' },
  };
  const inv = { bpcs: 1, attempts: 1, copyTimeBase: 240, inventionTimeBase: 7800, invSkills: [], t1MaxRuns: 600, t1Product: 5, from: 6 };
  const roots = [
    make(10, 1, [], { activity: 'reaction' }),
    make(11, 1, [], { activity: 'reaction' }),
    make(12, 1),
    make(13, 1),
    make(14, 1),
    make(15, 1, [], { bpc: inv }),
  ];
  const { tasks } = collectTasks(roots, nodes);
  const stageOf = Object.fromEntries(tasks.map((t) => [t.key, t.stage]));
  assert.equal(stageOf['m:10:0'], 'reaction1');
  assert.equal(stageOf['m:11:0'], 'reaction2');
  assert.equal(stageOf['m:12:0'], 't1'); // 燃料块
  assert.equal(stageOf['m:13:0'], 't1'); // T1 物品
  assert.equal(stageOf['m:14:0'], 'component');
  assert.equal(stageOf['m:15:0'], 't2final');
  assert.equal(stageOf['c:15'], 'science');
  assert.equal(stageOf['i:15'], 'science');
});

test('角色负责阶段：默认全选，旧数据没有阶段字段也按全选处理，非法值被过滤', () => {
  assert.deepEqual(defaultCharacter('a').stages, TASK_STAGE_KEYS);
  const kept = normalizeCharacter({ id: 'x', name: 'x', skills: {}, stages: ['science', 't1', 'bad', 't1'] });
  assert.deepEqual(kept.stages, ['t1', 'science']); // 按固定顺序、去重、过滤非法值
  assert.deepEqual(normalizeCharacter({ id: 'y', name: 'y', skills: {}, stages: [] }).stages, []); // 全部不负责
  const old = normalizeCharacter({ id: 'z', name: 'z', skills: {} });
  assert.deepEqual(old.stages, TASK_STAGE_KEYS);
  assert.equal(characterAllowsStage(old, 'component'), true);
  assert.equal(characterAllowsStage(kept, 'component'), false);
  assert.equal(characterAllowsStage(kept, 'science'), true);
  assert.equal(characterAllowsStage(kept, undefined), true); // 没有阶段的任务不限制
  assert.equal(characterAllowsStage({ skills: {} }, 't1'), true);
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

test('排程（默认按人的操作）：每个工序保持连续，只为单任务上限拆成最少的整 run 任务', () => {
  const full = char('m', { massProduction: 5, advancedMassProduction: 5 });
  // 1000 run / 上限 600 → 600 + 400，都在同一个角色上（放到两个槽并行）
  const two = planSchedule([task('a', 1000, { maxRuns: 600 })], [full]);
  const chunks = two.scheduled[0].chunks;
  assert.deepEqual(chunks.map((c) => c.runs), [600, 400]);
  assert.ok(chunks.every((c) => c.character === 0 && Number.isInteger(c.runs)));
  assert.equal(two.makespan, 600 * 3600);

  // 上限 100 → 10 个 100 run 的整任务，全部属于同一角色
  const many = planSchedule([task('a', 1000)], [full]);
  const manyChunks = many.scheduled[0].chunks;
  assert.equal(manyChunks.length, 10);
  assert.ok(manyChunks.every((c) => c.runs === 100 && c.character === 0));
  assert.equal(manyChunks.length, 10);
  near(many.makespan, 100 * 3600);
  assert.equal(many.characters[0].slots.manufacturing, 11);

  // 只有一个槽时 10 份依次执行
  const oneSlot = planSchedule([task('a', 1000)], [char('s', { massProduction: 0 })]);
  assert.equal(oneSlot.makespan, 1000 * 3600);
  assert.equal(oneSlot.scheduled[0].chunks.length, 10);

  // 不超过上限时不拆：整数 run 是一个任务，分数 run 的反应也是一个连续任务
  const whole = planSchedule([task('a', 500, { maxRuns: 600 })], [full]);
  assert.equal(whole.scheduled[0].chunks.length, 1);
  assert.equal(whole.scheduled[0].chunks[0].runs, 500);
  near(whole.makespan, 500 * 3600);
  const reaction = planSchedule([task('r', 3.04, { activity: 'reaction', maxRuns: 1000 })], [char('r', { reactions: 0 })]);
  assert.equal(reaction.scheduled[0].chunks.length, 1);
  assert.equal(reaction.scheduled[0].chunks[0].runs, 3.04);
});

test('排程（默认按人的操作）：整个工序只交给一个角色，不为了并行拆给多个角色', () => {
  const a = char('a', { massProduction: 5 });
  const b = char('b', { massProduction: 5 });
  const one = planSchedule([task('a', 100, { maxRuns: 600 })], [a, b]);
  assert.equal(one.scheduled[0].chunks.length, 1);
  assert.equal(new Set(one.scheduled[0].chunks.map((c) => c.character)).size, 1);

  // 每个角色只有 1 个槽时，两个互不依赖的任务分别落到不同角色上（而不是把一个任务拆给两人）
  const oneEach = [char('a', { massProduction: 0 }), char('b', { massProduction: 0 })];
  const both = planSchedule([task('x', 10, { maxRuns: 600 }), task('y', 10, { maxRuns: 600 })], oneEach);
  assert.deepEqual(
    both.scheduled.map((t) => t.chunks.map((c) => c.character)).flat(),
    both.scheduled.map((t) => t.chunks[0].character),
  );
  assert.equal(new Set(both.scheduled.map((t) => t.chunks[0].character)).size, 2);
});

test('排程（开启并行拆分）：整数 run 的任务拆成整数份并行，分数 run 不主动拆', () => {
  const full = char('m', { massProduction: 5, advancedMassProduction: 5 });
  const split = planSchedule([task('a', 1000, { maxRuns: 100 })], [full], null, { allowSplit: true });
  const chunks = split.scheduled[0].chunks;
  assert.equal(chunks.length, 11);
  assert.ok(chunks.every((c) => Number.isInteger(c.runs) && c.runs >= 1 && c.runs <= 100));
  assert.equal(chunks.reduce((sum, c) => sum + c.runs, 0), 1000);
  near(split.makespan, 91 * 3600); // 10 份 91 + 1 份 90
  const normal = planSchedule([task('a', 1000, { maxRuns: 100 })], [full]);
  assert.ok(split.makespan <= normal.makespan);

  const split600 = planSchedule([task('a', 1000, { maxRuns: 600 })], [full], null, { allowSplit: true });
  assert.equal(split600.scheduled[0].chunks.length, 11);
  assert.ok(split600.scheduled[0].chunks.every((c) => Number.isInteger(c.runs) && c.runs >= 1 && c.runs <= 600));

  // 分数 run 的项目即使开启开关也不主动拆
  const frac = planSchedule([task('r', 3.04, { activity: 'reaction', maxRuns: 1000 })], [char('r', { reactions: 0 })], null, { allowSplit: true });
  assert.equal(frac.scheduled[0].chunks.length, 1);
  assert.equal(frac.scheduled[0].chunks[0].runs, 3.04);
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

test('排程：按角色负责的阶段过滤任务，没人负责的阶段列为未排', () => {
  const withStages = (name, stages) => normalizeCharacter({ id: name, name, skills: { ...NO_SKILLS }, stages });
  const a = withStages('a', ['reaction1', 'component']);
  const b = withStages('b', ['reaction2', 't1', 't2final', 'science']);
  const tasks = [
    task('r1', 1, { activity: 'reaction', stage: 'reaction1' }),
    task('r2', 1, { activity: 'reaction', stage: 'reaction2' }),
    task('c', 1, { stage: 'component' }),
    task('t1', 1, { stage: 't1' }),
    task('t2', 1, { stage: 't2final' }),
    task('s', 1, { activity: 'invention', maxRuns: 1, stage: 'science' }),
  ];
  const schedule = planSchedule(tasks, [a, b]);
  assert.equal(schedule.unscheduled.length, 0);
  const assigned = Object.fromEntries(schedule.scheduled.map((t) => [t.key, [...new Set(t.chunks.map((c) => c.character))]]));
  assert.deepEqual(assigned.r1, [0]);
  assert.deepEqual(assigned.c, [0]);
  assert.deepEqual(assigned.r2, [1]);
  assert.deepEqual(assigned.t1, [1]);
  assert.deepEqual(assigned.t2, [1]);
  assert.deepEqual(assigned.s, [1]);

  // 没有角色负责 component：该阶段任务进入 unscheduled，其它阶段照常排
  const noComponent = withStages('b', ['reaction1', 'reaction2', 't1', 't2final', 'science']);
  const partial = planSchedule(tasks, [noComponent]);
  assert.deepEqual(partial.unscheduled.map((t) => t.key), ['c']);
  assert.equal(partial.scheduled.length, 5);

  // 角色什么都没勾：所有带阶段的任务都不排；没有阶段字段的旧任务不受限制
  const nobody = withStages('n', []);
  const blocked = planSchedule([...tasks, task('legacy', 1)], [nobody]);
  assert.deepEqual(blocked.scheduled.map((t) => t.key), ['legacy']);
  assert.equal(blocked.unscheduled.length, tasks.length);

  // 周期模式（会先按周期产能切批）同样遵守阶段分工
  const cyclic = planSchedule(tasks, [a, b], null, { cycleDays: 1 });
  assert.equal(cyclic.unscheduled.length, 0);
  for (const t of cyclic.scheduled) {
    const expected = t.stage === 'reaction1' || t.stage === 'component' ? 0 : 1;
    assert.ok(t.chunks.every((c) => c.character === expected), `${t.key} 应派给角色 ${expected}，实际 ${t.chunks.map((c) => c.character)}`);
  }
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
  assert.equal(by['i:4'].maxRuns, 500); // 发明单个任务最多 500 run（每个 run 是一次尝试）
  assert.deepEqual(by['m:4:0'].needs, ['i:4']);
  assert.deepEqual(by['i:4'].needs, ['c:4']);
  assert.equal(droppedEdges, 0);
});

test('排程：上游没人做时，依赖它的工序也不排，并标明原因（不把缺失的前置当成已完成）', () => {
  const worker = char('w', { massProduction: 0, reactions: 0 });
  const tasks = [
    task('raw', 1, { activity: 'reaction', skills: [[45746, 5]] }), // 没有角色满足反应技能
    task('part', 1, { needs: ['raw'] }),
    task('final', 1, { needs: ['part'] }),
    task('free', 1), // 不依赖任何前置，照常排
  ];
  for (const options of [{}, { cycleDays: 1 }, { allowSplit: true }]) {
    const schedule = planSchedule(tasks, [worker], null, options);
    assert.deepEqual(schedule.scheduled.map((t) => t.key), ['free'], JSON.stringify(options));
    const byKey = Object.fromEntries(schedule.unscheduled.map((t) => [t.key, t]));
    assert.equal(byKey.raw.unscheduledReason, 'unassigned');
    assert.equal(byKey.part.unscheduledReason, 'prerequisite');
    assert.deepEqual(byKey.part.blockedBy, ['raw']);
    assert.equal(byKey.final.unscheduledReason, 'prerequisite'); // 传递：上游的上游没人做
    near(schedule.makespan, 3600);
  }
});

test('任务汇总：同一工序被多处引用时，用量比例 = 合计上游 run ÷ 合计本任务 run', () => {
  // 成品 1、3 各用 1 run 的物品 2；物品 2 每 run 用 4.5 run 的物品 4
  const inner = make(2, 1, [make(4, 4.5)]);
  const { tasks } = collectTasks([make(1, 1, [inner]), make(3, 1, [inner])], {});
  const by = Object.fromEntries(tasks.map((t) => [t.key, t]));
  assert.equal(by['m:2:0'].runs, 2);
  assert.equal(by['m:2:0'].needRatios['m:4:0'], 4.5); // 逐处把比例相加会得到 9
  assert.equal(by['m:1:0'].needRatios['m:2:0'], 1);
  assert.equal('needRuns' in by['m:2:0'], false);
});

test('任务汇总：多个成品共用的 T2 中间产物，蓝图副本与发明次数按合计 run 数算', () => {
  const bpc = { bpcs: 2, runs: 10, attempts: 0.5, copyTimeBase: 240, inventionTimeBase: 7800, invSkills: [], t1MaxRuns: 600, t1Product: 5, from: 6 };
  const { tasks } = collectTasks([make(1, 1, [make(4, 15, [], { bpc })]), make(3, 1, [make(4, 15, [], { bpc })])], { 5: { en: 'T1', zh: '' } });
  const by = Object.fromEntries(tasks.map((t) => [t.key, t]));
  assert.equal(by['m:4:0'].runs, 30);
  assert.equal(by['c:4'].runs, 2); // 30 run ÷ 每张 10 run = 3 张 × 期望 0.5 次尝试 → 2 次（只按第一处算是 1 次）
  assert.equal(by['i:4'].runs, 2);
});

test('引擎：成品没有任何工序时每工时利润不适用（null），不是 Infinity', () => {
  const result = calculate({
    productId: 1,
    products: [{ id: 1, qty: 1 }],
    nodes: { 1: item(1, { recipes: [manufacture([[2, 100]])] }), 2: item(2) },
    reprocess: { sources: {}, entries: {} },
    structures: [],
    rigs: [],
    filters: {},
    decryptors: [],
    priceOf: (id, side) => ({ 1: { sell: 100, buy: 90 }, 2: { sell: 10, buy: 8 } })[id]?.[side] ?? null,
    adjustedOf: () => null,
    settings: { mode: 'buy' },
    decisions: { 1: { kind: 'buy' } }, // 成品本身也指定为购买，整棵树没有任何工序
  });
  assert.equal(result.summary.jobSeconds, 0);
  assert.equal(result.summary.profitPerJobHour, null);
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

test('高级技能的前置：基础技能不足时自动归零，时间加成也不生效', () => {
  const base = defaultCharacter('x').skills;
  const lowered = normalizeCharacter({ id: 'x', name: 'x', skills: { ...base, massProduction: 4, advancedMassProduction: 5 } });
  assert.equal(lowered.skills.advancedMassProduction, 0);
  assert.equal(characterSlots(lowered).manufacturing, 5); // 1 + 4 + 0
  const noIndustry = normalizeCharacter({ id: 'y', name: 'y', skills: { ...base, industry: 3, advancedIndustry: 5 } });
  assert.equal(noIndustry.skills.advancedIndustry, 0);
  // 即使直接传原始技能对象，前置不足时高级工业理论的时间加成也不生效
  near(jobTimeMultiplier({ industry: 3, advancedIndustry: 5 }, 'manufacturing', [], null), 1 - 0.04 * 3);

  // 基础技能升回 5 级后高级技能可选，但不会自动恢复原来的等级（需手动点选）
  const kept = normalizeCharacter({ id: 'z', name: 'z', skills: { ...base, massProduction: 5, advancedMassProduction: 0 } });
  assert.equal(kept.skills.advancedMassProduction, 0);
  assert.equal(characterSlots(kept).manufacturing, 6);
  // 三个高级任务槽技能同样受前置约束
  const slots = normalizeCharacter({ id: 'w', name: 'w', skills: { ...base, massProduction: 2, advancedMassProduction: 5, massReactions: 1, advancedMassReactions: 5, laboratoryOperation: 0, advancedLaboratoryOperation: 5 } });
  assert.equal(slots.skills.advancedMassProduction, 0);
  assert.equal(slots.skills.advancedMassReactions, 0);
  assert.equal(slots.skills.advancedLaboratoryOperation, 0);
});

test('科学任务按整数 run 成批拆分到各科学槽，不会拆成一次一个碎片', () => {
  const full = char('m', { massProduction: 0, laboratoryOperation: 5, advancedLaboratoryOperation: 5 }); // 11 个科学槽
  // 发明 202 次（每次尝试消耗 1 run，单任务上限 500）
  const invention = planSchedule([task('i:1', 202, { activity: 'invention', maxRuns: 500, baseTime: 3600 })], [full]);
  const chunks = invention.scheduled[0].chunks;
  assert.equal(chunks.length, 11); // 分到 11 个科学槽各一批，而不是 202 个 1 run 任务
  assert.ok(chunks.every((c) => Number.isInteger(c.runs) && c.runs >= 1 && c.runs <= 500));
  assert.equal(chunks.reduce((sum, c) => sum + c.runs, 0), 202);
  assert.equal(new Set(chunks.map((c) => c.slot)).size, 11);
  near(invention.makespan, 19 * 3600); // 每份 18~19 run，最长一份 19 run
  // 拷贝同理：有上限时按整数 run 分批
  const copying = planSchedule([task('c:1', 25, { activity: 'copying', maxRuns: 600, baseTime: 240 })], [full]);
  // 分成若干批整数 run（每份 3 run 左右）；同样快时少拆几份
  assert.ok(copying.scheduled[0].chunks.length >= 1 && copying.scheduled[0].chunks.length <= 11);
  assert.ok(copying.scheduled[0].chunks.every((c) => Number.isInteger(c.runs) && c.runs >= 1));
  assert.equal(copying.scheduled[0].chunks.reduce((sum, c) => sum + c.runs, 0), 25);
});

test('安排周期：有前置的任务同周期接上继续做，独立新任务换线对齐周期起点', () => {
  const worker = char('w', { massProduction: 1 }); // 2 个制造槽
  const DAY = 86400;
  // a 1 小时完成，b 依赖 a：按 1 天周期，b 在 a 完成后立即接着开始（同一周期内）
  const chained = planSchedule([task('a', 1, { next: ['b'] }), task('b', 1, { needs: ['a'] })], [worker], null, { cycleDays: 1 });
  const ca = scheduledOf(chained, 'a') ?? scheduledOf(chained, 'a#0');
  const cb = scheduledOf(chained, 'b') ?? scheduledOf(chained, 'b#0');
  assert.equal(ca.start, 0);
  assert.equal(ca.finish, 3600);
  assert.equal(cb.start, 3600);
  assert.equal(cb.finish, 7200);

  // 只有一个槽时，两个互不依赖的独立任务：第二件要在槽上换线，对齐到下一个周期起点
  const single = char('s', { massProduction: 0 });
  const independent = planSchedule([task('a', 1), task('c', 1)], [single], null, { cycleDays: 1 });
  assert.equal((scheduledOf(independent, 'a') ?? scheduledOf(independent, 'a#0')).start, 0);
  assert.equal((scheduledOf(independent, 'c') ?? scheduledOf(independent, 'c#0')).start, DAY);

  // 同一任务的连续批次（受单任务上限 100 强制拆成 10 份）不受周期边界影响
  const many = planSchedule([task('x', 1000, { maxRuns: 100, baseTime: 10 })], [worker], null, { cycleDays: 1 });
  const x = scheduledOf(many, 'x') ?? scheduledOf(many, 'x#0');
  assert.equal(x.chunks.length, 10);
  assert.equal(x.start, 0);
  // 2 个槽：各 5 份连续 100 run，完成时间 500 × 10 秒，不会每份都等一天
  assert.equal(x.finish, 500 * 10);
  // 不设周期时与原来的行为一致（b 紧接着 a 开始）
  const noCycle = planSchedule([task('a', 1, { next: ['b'] }), task('b', 1, { needs: ['a'] })], [worker]);
  assert.equal(scheduledOf(noCycle, 'b').start, 3600);
});

test('周期流水：大订单自动按周期拆批，下游先用第 1 批上游产出开始，不等全部上游完成', () => {
  // 制造链 a（100 小时）→ 反应链 b（200 小时）；一天一个周期时自然完工 300 小时，拆成多批流水
  const worker = char('w'); // 制造 1 槽、反应 1 槽
  const a = task('a', 100, { baseTime: 3600, next: ['b'] });
  const b = task('b', 200, { activity: 'reaction', baseTime: 3600, needs: ['a'] });
  const sched = planSchedule([a, b], [worker], null, { cycleDays: 1 });
  assert.ok(sched.batches > 1, `应自动拆批，实际 batches=${sched.batches}`);
  // 按角色一个周期的产能（1 个槽 × 24 run/天）切批：a 100 run → 5 批（24,24,24,24,4），b 200 run → 9 批（24×8+8）
  const aBatches = sched.scheduled.filter((t) => t.key.startsWith('a#'));
  const bBatches = sched.scheduled.filter((t) => t.key.startsWith('b#'));
  assert.equal(aBatches.length, 5);
  assert.equal(bBatches.length, 9);
  assert.equal(sched.batches, 9);
  assert.deepEqual(aBatches.map((t) => t.runs).sort((x, y) => y - x), [24, 24, 24, 24, 4]);
  assert.equal(aBatches.reduce((sum, t) => sum + t.runs, 0), 100);
  assert.equal(bBatches.reduce((sum, t) => sum + t.runs, 0), 200);
  assert.ok(bBatches.every((t) => t.batch && t.batch.count === 9));
  assert.ok(aBatches.every((t) => t.batch && t.batch.count === 5));
  // 流水重叠：b 第 1 批在 a 最后一批完成之前就已经开始（甚至完成）
  const a0 = scheduledOf(sched, 'a#0');
  const aLast = scheduledOf(sched, `a#${aBatches.length - 1}`);
  const b0 = scheduledOf(sched, 'b#0');
  assert.ok(b0.start >= a0.finish);
  assert.ok(b0.start < aLast.finish, `b#0 应在 a 最后一批结束前开始：${b0.start} vs ${aLast.finish}`);
  // 比不拆批（自然排程 300 小时 = 1080000 秒）更快
  const natural = planSchedule([a, b], [worker]);
  assert.ok(sched.makespan < natural.makespan, `${sched.makespan} < ${natural.makespan}`);
});

test('多角色：同一工序不跨角色拆分，先拉满一个角色的周期产能再溢出', () => {
  const c1 = char('a', { laboratoryOperation: 5, advancedLaboratoryOperation: 5 }); // 11 个科学槽
  const c2 = char('b', { laboratoryOperation: 5, advancedLaboratoryOperation: 5 });
  // 发明 202 次、单个 3600s：一个角色一个周期（3 天）产能 = 11 × 72 = 792 run > 202，全部只给一个角色
  const small = planSchedule([task('i:1', 202, { activity: 'invention', maxRuns: 500, baseTime: 3600 })], [c1, c2], null, { cycleDays: 3 });
  const smallChunks = small.scheduled[0].chunks;
  assert.equal(new Set(smallChunks.map((c) => c.character)).size, 1);
  assert.equal(smallChunks.reduce((sum, c) => sum + c.runs, 0), 202);
  // 周期内能做完的最少槽数（202 次 ÷ 每槽每周期 72 次 → 3 个槽），把周期填满同时不留碎片
  assert.equal(smallChunks.length, 3);
  assert.ok(smallChunks.every((c) => c.runs >= 1 && c.runs <= 72));

  // 1500 次超过一个角色一个周期产能：第 1 批正好 792 且只属于一个角色，剩余溢出到另一个角色
  const big = planSchedule([task('i:2', 1500, { activity: 'invention', maxRuns: 500, baseTime: 3600 })], [c1, c2], null, { cycleDays: 3 });
  const batches = big.scheduled.filter((t) => t.key.startsWith('i:2#'));
  assert.equal(batches.length, 2);
  assert.equal(batches[0].runs, 792);
  assert.equal(batches[1].runs, 708);
  for (const t of batches) assert.equal(new Set(t.chunks.map((c) => c.character)).size, 1);
  assert.notEqual(batches[0].chunks[0].character, batches[1].chunks[0].character); // 溢出的批次交给另一个角色
});

test('工作区合并：方案按 id 比较更新时间取新者，只在一边的保留，state 跟随活动方案的来源', () => {
  const local = {
    state: { marker: 'local' },
    plans: {
      version: 1,
      activeId: 'a',
      plans: [
        { id: 'a', name: 'A 本地', updatedAt: 100, data: {} },
        { id: 'b', name: 'B 本地', updatedAt: 100, data: {} },
      ],
    },
  };
  const remote = {
    state: { marker: 'remote' },
    plans: {
      version: 1,
      activeId: 'b',
      plans: [
        { id: 'a', name: 'A 服务器', updatedAt: 50, data: {} },
        { id: 'b', name: 'B 服务器', updatedAt: 200, data: {} },
        { id: 'c', name: 'C 服务器', updatedAt: 10, data: {} },
      ],
    },
  };
  const merged = mergeWorkspaces(local, remote);
  assert.deepEqual(merged.plans.plans.map((p) => [p.id, p.name]), [['a', 'A 本地'], ['b', 'B 服务器'], ['c', 'C 服务器']]);
  assert.equal(merged.plans.activeId, 'a'); // 优先本地选中的方案
  assert.equal(merged.state.marker, 'local'); // 活动方案 A 来自本地
  // 本地活动方案采用服务器版本时，state 也用服务器的
  const local2 = { ...local, plans: { ...local.plans, activeId: 'b' } };
  const merged2 = mergeWorkspaces(local2, remote);
  assert.equal(merged2.plans.activeId, 'b');
  assert.equal(merged2.state.marker, 'remote');
});
