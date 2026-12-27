/**
 * 任务排程：把所有工序分配到各个角色的任务槽上，让整批工作尽早完成。
 *
 * 做法（列表调度）：
 *  1. 按“关键路径”排优先级：自身耗时加上它之后还要做的工序里最长的一条，越长的越先安排。
 *  2. 轮到某个任务时，在所有能做这个任务的角色任务槽里，挑完成最早的；必要时把任务拆成几份并排放到多个槽上，
 *     只要拆分能让这个任务更早完成（单份不超过蓝图的单任务 run 上限）。
 *  3. 一个任务要等它的前置任务全部完成后才能开始。
 *
 * 这是近似算法，不保证最优；角色是否做得了某个任务看技能是否达到要求，做得快慢看各自的时间加成。
 */
import { characterLevel, characterMeets, characterSlots, jobTimeMultiplier, normalizeCharacter } from './rules.js';

const POOLS = ['manufacturing', 'reaction', 'science'];
const POOL_OF = { manufacturing: 'manufacturing', reaction: 'reaction', copying: 'science', invention: 'science' };

/**
 * @param {object[]} tasks collectTasks() 的结果
 * @param {object[]} characters 角色（已规范化）
 * @param {number[]|null} [itemTimeSkills] 对要求它的配方有时间加成的技能
 * @returns {{makespan:number, totalWork:number, scheduled:object[], unscheduled:object[], characters:object[]}}
 */
export function planSchedule(tasks, characters, itemTimeSkills = null) {
  const chars = characters.map((raw, index) => {
    const char = normalizeCharacter(raw);
    const slots = characterSlots(char);
    const free = {};
    for (const pool of POOLS) free[pool] = new Array(slots[pool]).fill(0);
    return { index, char, slots, free };
  });
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  // 每个任务能由哪些角色做、在这些角色手上每个 run 要多久
  const options = new Map();
  for (const t of tasks) {
    const pool = POOL_OF[t.activity] ?? 'manufacturing';
    const list = [];
    for (const c of chars) {
      if (!c.slots[pool] || !characterMeets(c.char, t.skills ?? [])) continue;
      const levels = (t.skills ?? []).map(([id, level]) => [id, characterLevel(c.char, id)]);
      list.push({ c, pool, perRun: t.baseTime * jobTimeMultiplier(c.char.skills, t.activity, levels, itemTimeSkills) });
    }
    options.set(t.key, list);
  }
  const duration = (t) => {
    const list = options.get(t.key);
    return list.length ? t.runs * Math.min(...list.map((o) => o.perRun)) : t.runs * t.baseTime;
  };
  const rank = new Map();
  const rankOf = (t) => {
    if (rank.has(t.key)) return rank.get(t.key);
    rank.set(t.key, 0); // 防御环状依赖
    const value = duration(t) + Math.max(0, ...t.next.map((key) => (byKey.has(key) ? rankOf(byKey.get(key)) : 0)));
    rank.set(t.key, value);
    return value;
  };
  const ordered = [...tasks].sort((a, b) => rankOf(b) - rankOf(a));

  const done = new Map();
  const scheduled = [];
  const unscheduled = [];
  let totalWork = 0;
  for (const t of ordered) {
    const opts = options.get(t.key);
    if (!opts.length) {
      unscheduled.push(t);
      continue;
    }
    const ready = Math.max(0, ...t.needs.map((key) => done.get(key) ?? 0));
    const candidates = [];
    for (const o of opts) {
      for (let slot = 0; slot < o.c.free[o.pool].length; slot++) candidates.push({ ...o, slot, start: Math.max(o.c.free[o.pool][slot], ready) });
    }
    // 至少拆成几个任务受蓝图的单任务 run 上限限制；至多拆成几份受“每份至少 1 run”限制（不足 1 run 时只有一份）
    const minChunks = Math.max(1, Math.ceil(t.runs / t.maxRuns - 1e-9));
    const maxChunks = Math.max(minChunks, Math.min(candidates.length, t.runs >= 1 ? Math.floor(t.runs + 1e-9) : 1));
    // 候选按何时空闲排序。拆成 k 份后轮流放到前几个槽上：槽够多时每个槽一份，槽不够时同一个槽上的几份依次执行
    candidates.sort((a, b) => a.start - b.start || a.perRun - b.perRun);
    const bySize = [];
    for (let k = minChunks; k <= maxChunks; k++) {
      const used = Math.min(k, candidates.length);
      const perSlot = Math.floor(k / used);
      let finish = 0;
      for (let index = 0; index < used; index++) {
        const count = perSlot + (index < k % used ? 1 : 0);
        const cand = candidates[index];
        finish = Math.max(finish, cand.start + cand.perRun * t.runs * (count / k));
      }
      bySize.push({ k, used, finish });
    }
    const fastest = Math.min(...bySize.map((x) => x.finish));
    // 几乎同样快时少拆几份，免得为了快一点点把任务切得很碎
    const choice = bySize.find((x) => x.finish <= fastest * 1.02 + 1e-9) ?? bySize[0];
    const perSlot = Math.floor(choice.k / choice.used);
    const chunks = [];
    for (let index = 0; index < choice.used; index++) {
      const count = perSlot + (index < choice.k % choice.used ? 1 : 0);
      const cand = candidates[index];
      const runs = t.runs / choice.k;
      for (let j = 0; j < count; j++) {
        const start = cand.start + cand.perRun * runs * j;
        const end = start + cand.perRun * runs;
        cand.c.free[cand.pool][cand.slot] = end;
        totalWork += end - start;
        chunks.push({ character: cand.c.index, slot: cand.slot, pool: cand.pool, runs, start, end });
      }
    }
    done.set(t.key, choice.finish);
    scheduled.push({ ...t, chunks, start: Math.min(...chunks.map((c) => c.start)), finish: choice.finish });
  }

  const makespan = Math.max(0, ...scheduled.map((t) => t.finish));
  const stats = chars.map((c) => {
    const busy = Object.fromEntries(POOLS.map((pool) => [pool, 0]));
    for (const t of scheduled) for (const chunk of t.chunks) if (chunk.character === c.index) busy[chunk.pool] += chunk.end - chunk.start;
    const busyTotal = POOLS.reduce((sum, pool) => sum + busy[pool], 0);
    const capacity = POOLS.reduce((sum, pool) => sum + c.slots[pool] * makespan, 0);
    return { index: c.index, char: c.char, slots: c.slots, busy, busyTotal, utilization: capacity > 0 ? busyTotal / capacity : 0 };
  });
  return { makespan, totalWork, scheduled, unscheduled, characters: stats };
}
