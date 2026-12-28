/**
 * 任务排程：把所有工序分配到各个角色的任务槽上，按玩家的实际操作习惯安排。
 *
 * 默认（allowSplit = false，「按人的操作」）：
 *  1. 按“关键路径”排优先级：自身耗时加上它之后还要做的工序里最长的一条，越长的越先安排。
 *  2. 每个制造 / 反应工序保持为一个连续任务，整体交给一个角色；只在超过蓝图单任务 run 上限时
 *     拆成最少的整数 run 任务，放在这个角色的任务槽上连续执行。
 *  3. 科学任务（蓝图拷贝 / 发明）：每个 run 是一次独立的尝试，可以按整数 run 成批分到多个
 *     科学槽上同时进行（例如发明 202 次 → 11 个槽各 18~19 run 的一批），不会拆成一次一个碎片。
 *  4. 设置了安排周期（cycleDays > 0）时，新任务（切到与槽上当前不同的任务）尽量对齐到周期起点
 *     开始，同一任务在同一槽上的连续批次不因周期边界中断；跨周期的长任务显示为连续段。
 *  5. 一个任务要等它的前置任务全部完成后才能开始。
 *
 * 开启 allowSplit = true 时，才会把整数 run 的制造 / 反应任务也拆成多份并行到多个任务槽 / 角色。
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
 * 把任务按周期拆成多批做流水：每个任务的 run 数均分到 batches 批，拆成独立任务（key 加 `#i`），
 * 同一任务各批按顺序串行依赖；下游任务第 i 批只依赖上游任务第 i 批（上游批数不足时依赖其最后一批），
 * 这样第 1 批图纸/中间产物完成即可开始第 1 批制造，同时继续做后面批次的发明。
 * @param {object[]} tasks
 * @param {number} batches
 * @returns {object[]}
 */
export function splitTasksIntoBatches(tasks, batches) {
  if (!(batches > 1)) return tasks;
  const taskByKey = new Map(tasks.map((t) => [t.key, t]));
  const counts = new Map();
  const partsByKey = new Map();
  for (const t of tasks) {
    const rounded = Math.round(t.runs);
    const isInteger = Math.abs(t.runs - rounded) < EPS && rounded >= 1;
    const count = isInteger ? Math.min(batches, rounded) : batches;
    counts.set(t.key, count);
    const parts = isInteger ? integerParts(rounded, count) : new Array(count).fill(t.runs / count);
    partsByKey.set(t.key, parts);
  }
  const out = [];
  for (const t of tasks) {
    const count = counts.get(t.key);
    const parts = partsByKey.get(t.key);
    for (let i = 0; i < count; i++) {
      const needs = new Set();
      if (i > 0) needs.add(`${t.key}#${i - 1}`);
      for (const need of t.needs ?? []) {
        if (need === t.key || !taskByKey.has(need)) continue;
        needs.add(`${need}#${Math.min(i, counts.get(need) - 1)}`);
      }
      out.push({ ...t, key: `${t.key}#${i}`, runs: parts[i], needs: [...needs], next: [], batch: { index: i, count } });
    }
  }
  const byKey = new Map(out.map((t) => [t.key, t]));
  for (const t of out) {
    for (const need of t.needs) byKey.get(need)?.next.push(t.key);
  }
  return out;
}

/**
 * @param {object[]} tasks collectTasks() 的结果
 * @param {object[]} characters 角色（已规范化）
 * @param {number[]|null} [itemTimeSkills] 对要求它的配方有时间加成的技能
 * @param {{allowSplit?:boolean, cycleDays?:number}} [options] allowSplit 允许制造/反应主动拆分并行；cycleDays 安排周期（天，0 表示不按周期对齐）
 * @returns {{makespan:number, totalWork:number, scheduled:object[], unscheduled:object[], characters:object[], cycleDays:number, batches:number}}
 */
export function planSchedule(tasks, characters, itemTimeSkills = null, options = {}) {
  const { allowSplit = false, cycleDays = 0 } = options;
  if (cycleDays > 0 && tasks.length) {
    const cycleSeconds = cycleDays * 86400;
    // 先按不设周期试算自然完工时间；超过一个周期时按周期拆成多批做流水
    const natural = scheduleCore(tasks, characters, itemTimeSkills, { allowSplit, cycleDays: 0 });
    if (natural.makespan > cycleSeconds + EPS) {
      const batches = Math.min(20, Math.ceil(natural.makespan / cycleSeconds - EPS));
      if (batches > 1) {
        const result = scheduleCore(splitTasksIntoBatches(tasks, batches), characters, itemTimeSkills, { allowSplit, cycleDays });
        return { ...result, cycleDays, batches };
      }
    }
    return { ...scheduleCore(tasks, characters, itemTimeSkills, { allowSplit, cycleDays }), cycleDays, batches: 1 };
  }
  return { ...scheduleCore(tasks, characters, itemTimeSkills, { allowSplit, cycleDays }), cycleDays, batches: 1 };
}

function scheduleCore(tasks, characters, itemTimeSkills, { allowSplit, cycleDays }) {
  const cycleSeconds = cycleDays > 0 ? cycleDays * 86400 : 0;
  const chars = characters.map((raw, index) => {
    const char = normalizeCharacter(raw);
    const slots = characterSlots(char);
    const free = {};
    const last = {};
    for (const pool of POOLS) {
      free[pool] = new Array(slots[pool]).fill(0);
      last[pool] = new Array(slots[pool]).fill(null);
    }
    return { index, char, slots, free, last };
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

  /**
   * 没有前置的独立任务，在槽上换线时对齐到下一个安排周期起点；
   * 有前置的任务只要物料/图纸就绪且槽空闲，同周期内可以立刻接上继续做；同一任务连续批次不等待周期边界。
   */
  const alignStart = (time, lastKey, taskKey, isSource) => {
    if (!(cycleSeconds > 0) || !isSource || lastKey === taskKey || !(time > EPS)) return time;
    return Math.ceil((time - EPS) / cycleSeconds) * cycleSeconds;
  };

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
    const isSource = (t.needs?.length ?? 0) === 0;
    const rounded = Math.round(t.runs);
    const isInteger = Math.abs(t.runs - rounded) < EPS && rounded >= 2;
    // 科学任务（拷贝 / 发明）每个 run 是一次独立尝试，可以按整数 run 成批拆到多个科学槽（每批仍是完整的一单）
    const isScienceBatch = (t.activity === 'copying' || t.activity === 'invention') && isInteger && t.maxRuns > 1;

    if (!allowSplit && !isScienceBatch) {
      // 按人的操作：整个工序保持连续，交给一个角色；只为满足蓝图的单任务 run 上限拆成最少的整 run 任务
      const sizes = splitRuns(t.runs, t.maxRuns);
      let best = null;
      for (const o of opts) {
        const freeSim = o.c.free[o.pool].slice();
        const lastSim = o.c.last[o.pool].slice();
        const chunks = [];
        let finish = ready;
        for (const runs of sizes) {
          let bestSlot = -1;
          let bestEnd = Infinity;
          let bestStart = 0;
          for (let i = 0; i < freeSim.length; i++) {
            const start = alignStart(Math.max(freeSim[i], ready), lastSim[i], t.key, isSource);
            const end = start + o.perRun * runs;
            if (end < bestEnd - EPS || (Math.abs(end - bestEnd) <= EPS && (bestSlot < 0 || i < bestSlot))) {
              bestSlot = i;
              bestEnd = end;
              bestStart = start;
            }
          }
          freeSim[bestSlot] = bestEnd;
          lastSim[bestSlot] = t.key;
          finish = Math.max(finish, bestEnd);
          chunks.push({ character: o.c.index, slot: bestSlot, pool: o.pool, runs, start: bestStart, end: bestEnd });
        }
        if (
          !best ||
          finish < best.finish - EPS ||
          (Math.abs(finish - best.finish) <= EPS &&
            (o.perRun < best.o.perRun - EPS || (Math.abs(o.perRun - best.o.perRun) <= EPS && o.c.index < best.o.c.index)))
        ) {
          best = { o, chunks, finish };
        }
      }
      for (const chunk of best.chunks) {
        best.o.c.free[best.o.pool][chunk.slot] = chunk.end;
        best.o.c.last[best.o.pool][chunk.slot] = t.key;
      }
      totalWork += best.chunks.reduce((sum, chunk) => sum + chunk.end - chunk.start, 0);
      done.set(t.key, best.finish);
      scheduled.push({ ...t, chunks: best.chunks, start: Math.min(...best.chunks.map((chunk) => chunk.start)), finish: best.finish });
      continue;
    }

    // 拆分模式：科学任务批量拆分，或开启 allowSplit 后制造/反应也拆分（只拆整数 run）
    const candidates = [];
    for (const o of opts) {
      for (let slot = 0; slot < o.c.free[o.pool].length; slot++) {
        candidates.push({ o, pool: o.pool, slot, perRun: o.perRun, free: o.c.free[o.pool][slot], lastKey: o.c.last[o.pool][slot] });
      }
    }
    candidates.sort(
      (a, b) =>
        Math.max(a.free, ready) - Math.max(b.free, ready) ||
        a.perRun - b.perRun ||
        a.o.c.index - b.o.c.index ||
        a.slot - b.slot,
    );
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
        for (let i = 0; i < k; i++) {
          const cand = candidates[i];
          const start = alignStart(Math.max(cand.free, ready), cand.lastKey, t.key, isSource);
          endMax = Math.max(endMax, start + cand.perRun * parts[i]);
        }
        choices.push({ k, finish: endMax, parts });
      }
      if (choices.length) {
        const fastest = Math.min(...choices.map((x) => x.finish));
        // 几乎同样快时少拆几份，免得为了快一点点把任务切得很碎
        const choice = choices.find((x) => x.finish <= fastest * 1.02 + EPS) ?? choices[0];
        for (let i = 0; i < choice.k; i++) {
          const cand = candidates[i];
          const runs = choice.parts[i];
          const start = alignStart(Math.max(cand.free, ready), cand.lastKey, t.key, isSource);
          const end = start + cand.perRun * runs;
          cand.o.c.free[cand.pool][cand.slot] = end;
          cand.o.c.last[cand.pool][cand.slot] = t.key;
          totalWork += end - start;
          finish = Math.max(finish, end);
          chunks.push({ character: cand.o.c.index, slot: cand.slot, pool: cand.pool, runs, start, end });
        }
        placed = true;
      }
    }
    if (!placed) {
      // 分数 run（按比例折算的中间产物）不做主动拆分，只在超过上限时拆成最少的份，逐份放到最早完成的槽
      const sizes = splitRuns(t.runs, t.maxRuns);
      for (const runs of sizes) {
        let bestCand = null;
        let bestEnd = Infinity;
        let bestStart = 0;
        for (const cand of candidates) {
          const start = alignStart(Math.max(cand.free, ready), cand.lastKey, t.key, isSource);
          const end = start + cand.perRun * runs;
          if (end < bestEnd - EPS) {
            bestCand = cand;
            bestEnd = end;
            bestStart = start;
          }
        }
        bestCand.free = bestEnd;
        bestCand.lastKey = t.key;
        bestCand.o.c.free[bestCand.pool][bestCand.slot] = bestEnd;
        bestCand.o.c.last[bestCand.pool][bestCand.slot] = t.key;
        totalWork += bestEnd - bestStart;
        finish = Math.max(finish, bestEnd);
        chunks.push({ character: bestCand.o.c.index, slot: bestCand.slot, pool: bestCand.pool, runs, start: bestStart, end: bestEnd });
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
  return { makespan, totalWork, scheduled, unscheduled, characters: stats, cycleDays };
}
