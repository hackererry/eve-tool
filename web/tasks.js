/**
 * 从工艺树汇总需要排程的任务，供 schedule.js 分配给各个角色。
 *
 * 同一物品、同一配方的工序合并成一个任务（例如三处需要的机械元件合成一个任务），
 * 工序之间“谁先谁后”的关系也从工艺树里带过来；T2 物品另外补上 T1 蓝图拷贝和发明两个科学任务。
 * 行星开发不占角色的任务槽，不进入排程。
 */
import { stageOfTask } from './rules.js';

const walk = (node, visit) => {
  const stack = [node];
  while (stack.length) {
    const current = stack.pop();
    visit(current);
    for (let i = current.children.length - 1; i >= 0; i--) stack.push(current.children[i]);
  }
};

/**
 * @param {object[]} roots 各成品的工艺树根节点
 * @param {object} nodes 工艺子图（取物品名）
 * @returns {{tasks: object[], droppedEdges: number}} tasks 的 needs 为前置任务，next 为依赖它的任务
 */
export function collectTasks(roots, nodes = {}) {
  const tasks = new Map();
  const keyOf = (node) => `m:${node.id}:${node.recipe}`;
  // 只把真正的工序（制造 / 反应）连起来；未精炼中间物先做出来再提炼，所以跳过提炼节点继续往下找。
  // needRatios 记录每 1 run 本任务需要多少 run 上游任务（按比例把依赖数量带到分批流水排程里）。
  // 同一个工序（同物品同配方）会被多处引用、合并成一个任务，所以先在 needRuns 里逐处累计上游的 run 数，
  // 全部走完后再用“合计上游 run ÷ 本任务合计 run”求比例；逐处把比例相加会多算成引用次数的倍数。
  const link = (task, child) => {
    const addEdge = (upstream) => {
      const key = keyOf(upstream);
      task.needs.add(key);
      task.needRuns[key] = (task.needRuns[key] ?? 0) + upstream.detail.runs;
    };
    if (child.k !== 'pi' && child.kind === 'make') addEdge(child);
    else if (child.kind === 'refine' && !child.viaFamily) for (const grand of child.children) link(task, grand);
  };
  for (const root of roots) {
    walk(root, (node) => {
      if (node.kind !== 'make' || node.k === 'pi') return;
      const d = node.detail;
      let task = tasks.get(keyOf(node));
      if (!task) {
        const recipe = nodes[node.id]?.recipes?.[node.recipe];
        const stage = stageOfTask({ activity: d.activity, cls: node.cls ?? nodes[node.id]?.cls, tech: recipe?.tech });
        task = { key: keyOf(node), activity: d.activity, stage, typeId: node.id, en: node.en, zh: node.zh, runs: 0, maxRuns: d.maxRuns, baseTime: d.baseTime, skills: d.skills ?? [], bpc: null, needs: new Set(), needRuns: {}, needRatios: {} };
        tasks.set(task.key, task);
      }
      task.runs += d.runs;
      task.bpc ??= d.bpc;
      for (const child of node.children) link(task, child);
    });
  }
  for (const task of tasks.values()) {
    if (task.runs > 0) {
      for (const [key, runs] of Object.entries(task.needRuns)) task.needRatios[key] = runs / task.runs;
    }
    delete task.needRuns;
  }

  // T2：先拷贝 T1 蓝图副本，再发明，最后才轮到制造
  for (const task of [...tasks.values()]) {
    const b = task.bpc;
    if (!b || !(b.attempts > 0)) continue;
    // 蓝图副本数按合并后的总 run 数算：同一个 T2 物品被多个成品用到时，只按第一处的 run 数算会少排拷贝和发明
    const copies = b.runs > 0 ? Math.max(1, Math.ceil(task.runs / b.runs - 1e-9)) : b.bpcs;
    // 排程按整数尝试次数（每次尝试都消耗 T1 蓝图副本的 1 run，无法做 0.68 次尝试）；成本里仍按期望次数摊销
    const attempts = Math.max(1, Math.ceil(copies * b.attempts - 1e-9));
    let copyKey = null;
    if (b.copyTimeBase != null) {
      copyKey = `c:${task.typeId}`;
      const t1 = nodes[b.t1Product];
      tasks.set(copyKey, { key: copyKey, activity: 'copying', stage: 'science', typeId: b.t1Product, en: t1?.en ?? '', zh: t1?.zh ?? '', runs: attempts, maxRuns: b.t1MaxRuns || 1, baseTime: b.copyTimeBase, skills: [], needs: new Set(), needRatios: {}, label: '蓝图拷贝' });
    }
    const inventKey = `i:${task.typeId}`;
    // 游戏里单个发明任务可以设多个 run（每个 run 是一次尝试，消耗输入 BPC 的 1 run），单任务上限 500 run
    tasks.set(inventKey, {
      key: inventKey,
      activity: 'invention',
      stage: 'science',
      typeId: task.typeId,
      en: task.en,
      zh: task.zh,
      runs: attempts,
      maxRuns: 500,
      baseTime: b.inventionTimeBase,
      skills: b.invSkills ?? [],
      needs: new Set(copyKey ? [copyKey] : []),
      needRatios: copyKey ? { [copyKey]: 1 } : {}, // 每次尝试消耗 1 张 T1 拷贝
      label: '发明',
    });
    task.needs.add(inventKey);
    if (task.runs > 0) task.needRatios[inventKey] = attempts / task.runs; // 每 1 run 制造需要的发明次数
  }

  // 合并之后可能出现环（成品甲的工序需要乙，成品乙的工序又需要甲）。按发现顺序尽量多地保留先后关系，
  // 会让图成环的那条关系丢掉，排程时把它当作互不依赖。
  const order = [...tasks.keys()];
  const next = new Map(order.map((key) => [key, new Set()]));
  const reaches = (from, to) => {
    const seen = new Set([from]);
    const stack = [from];
    while (stack.length) {
      const current = stack.pop();
      if (current === to) return true;
      for (const follower of next.get(current) ?? []) {
        if (!seen.has(follower)) {
          seen.add(follower);
          stack.push(follower);
        }
      }
    }
    return false;
  };
  let droppedEdges = 0;
  for (const key of order) {
    for (const need of tasks.get(key).needs) {
      // 如果 key 已经能走到 need，再加上 need → key 就成环，这条关系只能丢掉
      if (need === key || !tasks.has(need)) continue;
      if (reaches(key, need)) droppedEdges++;
      else next.get(need).add(key);
    }
  }
  return {
    tasks: order.map((key) => {
      const { needs, ...rest } = tasks.get(key);
      const keptNeeds = [...needs].filter((need) => next.get(need).has(key));
      const needRatios = Object.fromEntries(Object.entries(rest.needRatios ?? {}).filter(([need]) => keptNeeds.includes(need)));
      return { ...rest, needRatios, needs: keptNeeds, next: [...next.get(key)] };
    }),
    droppedEdges,
  };
}
