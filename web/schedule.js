/**
 * 任务排程：把所有工序分配到各个角色的任务槽上，按玩家的实际操作习惯安排。
 *
 * 默认（allowSplit = false，「按人的操作」）：
 *  1. 按“关键路径”排优先级：自身耗时加上它之后还要做的工序里最长的一条，越长的越先安排。
 *  2. 每个工序保持为一个连续任务，整体交给一个角色：在该工序所有满足技能要求的角色里，
 *     选整道工序排完最早完工的那个角色（做得快、槽位早空闲的优先）。
 *  3. 只有超过蓝图单任务 run 上限时才拆，拆成最少的整数 run 任务（splitRuns），并放在这个角色的
 *     任务槽上依次/并行排入；同一工序的几份都留在同一个角色上，方便统一安装。
 *  4. 一个任务要等它的前置任务全部完成后才能开始。
 *
 * 开启 allowSplit = true（可选的“机械求最优”模式）时，才会为了缩短完工时间把整数 run 的任务
 * 主动拆成多份并行到多个任务槽/角色上（同样按整数 run 拆；分数 run 不主动拆）。
 *
 * 这是近似算法，不保证最优；角色是否做得了某个任务看技能是否达到要求，做得快慢看各自的时间加成。
 */
import { characterLevel, characterMeets, characterSlots, jobTimeMultiplier, normalizeCharacter, splitRuns } from './rules.js';

const POOLS = ['manufacturing', 'reaction', 'science'];
const POOL_OF = { manufacturing: 'manufacturing', reaction: 'reaction', copying: 'science', invention: 'science' };
const EPS = 1e-9;

/** 把整数 run 数分成 k 份尽量均匀的整数（前 rem 份多 1）。 */
function integerParts(n, k) {
  const base = Math.floor(n / k);
  const rem = n % k;
  return Array.from({ length: k }, (_, i) => base + (i < rem ? 1 : 0));
}

/**
 * @param {object[]} tasks collectTasks() 的结果
 * @param {object[]} characters 角色（已规范化）
 * @param {number[]|null} [itemTimeSkills] 对要求它的配方有时间加成的技能
 * @param {{allowSplit?:boolean}} [options] allowSplit 为 true 时允许主动拆分任务并行到多个槽
 * @returns {{makespan:number, totalWork:number, scheduled:object[], unscheduled:object[], characters:object[]}}
 */
export function planSchedule(tasks, characters, itemTimeSkills = null, { allowSplit = false } = {}) {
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

  /** 把一组 chunk 排到一个角色的任务槽上：每份挑该角色该类别里最早空闲的槽，按块依次排入。 */
  const placeOnCharacter = (o, ready, sizes) => {
    const free = o.c.free[o.pool].slice();
    const chunks = [];
    let finish = ready;
    for (const runs of sizes) {
      let slot = 0;
      for (let i = 1; i < free.length; i++) if (free[i] < free[slot]) slot = i;
      const start = Math.max(free[slot], ready);
      const end = start + o.perRun * runs;
      free[slot] = end;
      finish = Math.max(finish, end);
      chunks.push({ character: o.c.index, slot, pool: o.pool, runs, start, end });
    }
    return { chunks, finish };
  };

  for (const t of ordered) {
    const opts = options.get(t.key);
    if (!opts.length) {
      unscheduled.push(t);
      continue;
    }
    const ready = Math.max(0, ...t.needs.map((key) => done.get(key) ?? 0));

    if (!allowSplit) {
      // 按人的操作：整个工序保持连续，交给一个角色；只为满足蓝图的单任务 run 上限拆成最少的整 run 任务
      const sizes = splitRuns(t.runs, t.maxRuns);
      let best = null;
      for (const o of opts) {
        const placed = placeOnCharacter(o, ready, sizes);
        if (
          !best ||
          placed.finish < best.finish - EPS ||
          (Math.abs(placed.finish - best.finish) <= EPS &&
            (o.perRun < best.o.perRun - EPS || (Math.abs(o.perRun - best.o.perRun) <= EPS && o.c.index < best.o.c.index)))
        ) {
          best = { o, ...placed };
        }
      }
      for (const chunk of best.chunks) best.o.c.free[best.o.pool][chunk.slot] = chunk.end;
      totalWork += best.chunks.reduce((sum, chunk) => sum + chunk.end - chunk.start, 0);
      done.set(t.key, best.finish);
      scheduled.push({ ...t, chunks: best.chunks, start: Math.min(...best.chunks.map((chunk) => chunk.start)), finish: best.finish });
      continue;
    }

    // 开启并行拆分：才允许把整数 run 的任务主动拆成多份，分到多个任务槽 / 角色
    const candidates = [];
    for (const o of opts) {
      for (let slot = 0; slot < o.c.free[o.pool].length; slot++) {
        candidates.push({ ...o, slot, start: Math.max(o.c.free[o.pool][slot], ready) });
      }
    }
    candidates.sort((a, b) => a.start - b.start || a.perRun - b.perRun || a.c.index - b.c.index || a.slot - b.slot);
    const rounded = Math.round(t.runs);
    const isInteger = Math.abs(t.runs - rounded) < EPS && rounded >= 2;
    const chunks = [];
    let finish = 0;

    let placed = false;
    if (isInteger) {
      const maxRuns = Number.isFinite(t.maxRuns) && t.maxRuns > 0 ? Math.floor(t.maxRuns) : Infinity;
      const minK = Math.max(1, Math.ceil(rounded / maxRuns - EPS));
      const maxK = Math.min(candidates.length, rounded);
      const choices = [];
      for (let k = minK; k <= maxK; k++) {
        const parts = integerParts(rounded, k);
        if (parts[0] < 1 || parts[0] > maxRuns) continue;
        let endMax = 0;
        for (let i = 0; i < k; i++) endMax = Math.max(endMax, candidates[i].start + candidates[i].perRun * parts[i]);
        choices.push({ k, finish: endMax, parts });
      }
      if (choices.length) {
        const fastest = Math.min(...choices.map((x) => x.finish));
        // 几乎同样快时少拆几份，免得为了快一点点把任务切得很碎
        const choice = choices.find((x) => x.finish <= fastest * 1.02 + EPS) ?? choices[0];
        for (let i = 0; i < choice.k; i++) {
          const cand = candidates[i];
          const runs = choice.parts[i];
          const start = cand.start;
          const end = start + cand.perRun * runs;
          cand.c.free[cand.pool][cand.slot] = end;
          totalWork += end - start;
          finish = Math.max(finish, end);
          chunks.push({ character: cand.c.index, slot: cand.slot, pool: cand.pool, runs, start, end });
        }
        placed = true;
      }
    }
    if (!placed) {
      // 分数 run（按比例折算的中间产物、拷贝 / 发明期望次数）不做主动拆分；
      // 整数任务但必须拆的份数已超过可用任务槽数量时也一样：只在超过上限时拆成最少的份，逐份放到最早空闲的槽
      const sizes = splitRuns(t.runs, t.maxRuns);
      const cursors = candidates.map((cand) => cand.start);
      for (const runs of sizes) {
        let bestIndex = 0;
        for (let i = 1; i < candidates.length; i++) {
          if (cursors[i] < cursors[bestIndex] - EPS) bestIndex = i;
        }
        const cand = candidates[bestIndex];
        const start = cursors[bestIndex];
        const end = start + cand.perRun * runs;
        cursors[bestIndex] = end;
        cand.c.free[cand.pool][cand.slot] = end;
        totalWork += end - start;
        finish = Math.max(finish, end);
        chunks.push({ character: cand.c.index, slot: cand.slot, pool: cand.pool, runs, start, end });
      }
    }
    done.set(t.key, finish);
    scheduled.push({ ...t, chunks, start: Math.min(...chunks.map((chunk) => chunk.start)), finish });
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
