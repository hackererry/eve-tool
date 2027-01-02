/**
 * 按角色行星规划估算自产行星产物的生产时间。纯函数，无 DOM / 网络。
 *
 *  - 需求：工艺树里选择“行星开发”的一到四级产物，数量与「自产行星产物」各层表格一致；
 *    同时记下每种产物消耗了哪些自制的下级产物。
 *  - 产量：只算行星规划里已加入的角色。游戏内殖民地按同步到的工厂数量，一级产物再受采集程序的限制；
 *    手动安排的星球按每种产物 1 座工厂。
 *  - 时间：按周期模拟。一级产线随时开工；二级以上的产线要等自制的下级产物凑够一个周期的用量才开工；
 *    产物在星球之间自由调拨，不计发射和运输时间。最后不足一个周期的部分按比例折算，每种产物的投入和产出正好等于需求数量。
 */
import { PRODUCT_TIERS, colonyFactories, isInGameColonySlot, planetById, planForCharacter } from './planetary-plan.js';
import { MAX_PLANET_SLOTS } from './rules.js';

const TIER_ORDER = { pi1: 0, pi2: 1, pi3: 2, pi4: 3 };
const isPiClass = (node) => TIER_ORDER[node?.cls] != null;
const isPiMade = (node) => node?.kind === 'make' && node.detail?.activity === 'pi' && isPiClass(node);
const piRecipeOf = (nodes, id) => (nodes?.[id]?.recipes ?? []).find((r) => r.k === 'pi') ?? null;

/** 采集程序默认时长（秒）：同步数据里没有安装和到期时间时按 1 天算 */
export const DEFAULT_PROGRAM_SEC = 86_400;
/** 要等下级产物的产物的周期总数（需求量 ÷ 单周期产量）超过这个数时，把一个模拟周期放大成若干个配方周期（产量和时长同比放大），避免超大批量卡住页面 */
export const MAX_SIM_CYCLES = 25_000;
const EPS = 1e-7;

/**
 * 采集程序的平均采集速度（单位 / 秒）。
 * 每个采集头每个周期的产量随时间衰减并带周期性波动，公式取自 EVE 开发者文档「Planetary Industry」
 * （developers.eveonline.com/docs/guides/pi/）：衰减系数 0.012、波动系数 0.8 是采集器这类引脚的 Dogma 默认值。
 * @param {object} program
 * @param {number} program.heads 采集头数量
 * @param {number} program.qtyPerCycle 每个采集头每个周期的产量（ESI 的 qty_per_cycle）
 * @param {number} program.cycleTimeSec 周期（秒）
 * @param {number} [program.durationSec] 程序时长（秒）
 */
export function extractionProgramRate(program) {
  const { heads, qtyPerCycle, cycleTimeSec, durationSec } = program ?? {};
  const headCount = Number(heads);
  const qty = Number(qtyPerCycle);
  const cycle = Number(cycleTimeSec);
  if (!(headCount > 0) || !(qty > 0) || !(cycle > 0)) return 0;
  const duration = Number(durationSec) > 0 ? Number(durationSec) : DEFAULT_PROGRAM_SEC;
  const cycles = Math.max(1, Math.floor(duration / cycle));
  const barWidth = cycle / 900; // 程序进度条每格 15 分钟
  let total = 0;
  for (let i = 0; i < cycles; i++) {
    const t = (i + 0.5) * barWidth;
    const decayValue = qty / (1 + t * 0.012);
    const phaseShift = qty ** 0.7;
    const sinStuff = Math.max((Math.cos(phaseShift + t / 12) + Math.cos(phaseShift / 2 + t * 0.2) + Math.cos(t * 0.5)) / 3, 0);
    total += barWidth * decayValue * (1 + 0.8 * sinStuff);
  }
  return (headCount * total) / (cycles * cycle);
}

/** 同步到的采集器的平均采集速度（单位 / 秒）；程序时长取到期时间减安装时间，缺省 1 天。 */
export function extractorRate(extractor) {
  const installed = Date.parse(extractor?.installedTime ?? '');
  const expiry = Date.parse(extractor?.expiryTime ?? '');
  const durationSec = Number.isFinite(installed) && Number.isFinite(expiry) && expiry > installed ? (expiry - installed) / 1000 : 0;
  return extractionProgramRate({ heads: extractor?.heads, qtyPerCycle: extractor?.qtyPerCycle, cycleTimeSec: extractor?.cycleTimeSec, durationSec });
}

/**
 * 工艺树里自产的行星产物，以及清单里直接购买的行星产物。
 * @param {object[]} roots 各成品的工艺树根节点（result.products[].root）
 * @param {object} nodes 工艺子图（取行星配方：单周期产量、周期、投入）
 * @returns {{demand: Map<number, object>, purchased: Map<number, number>}}
 * demand 的每项：{ id, zh, en, tier, qty, out, timeSec, mats, inputs: Map<自制的下级产物 id, 数量> }
 */
export function collectPiDemand(roots, nodes = {}) {
  const demand = new Map();
  const purchased = new Map();
  const visit = (node) => {
    if (!node) return;
    if (isPiMade(node)) {
      let entry = demand.get(node.id);
      if (!entry) {
        const recipe = piRecipeOf(nodes, node.id);
        entry = { id: node.id, zh: node.zh ?? '', en: node.en ?? '', tier: node.cls, qty: 0, out: recipe?.out ?? 0, timeSec: recipe?.time ?? 0, mats: recipe?.mats ?? [], inputs: new Map() };
        demand.set(node.id, entry);
      }
      entry.qty += node.qty;
      for (const child of node.children ?? []) {
        if (isPiMade(child)) entry.inputs.set(child.id, (entry.inputs.get(child.id) ?? 0) + child.qty);
      }
    } else if (isPiClass(node)) {
      purchased.set(node.id, (purchased.get(node.id) ?? 0) + node.qty);
    }
    for (const child of node.children ?? []) visit(child);
  };
  for (const root of roots ?? []) visit(root);
  return { demand, purchased };
}

/**
 * 行星规划里每颗已安排的星球，以及它每种产物的一条产线（同星球同产物合并成一条，count 是设施数）。
 * @param {object} args
 * @param {object} args.plan 规划数据
 * @param {Array} args.characters 规划里已加入的角色
 * @param {object} args.nodes 工艺子图
 * @param {Map} [args.planetsBySystem] 已取到的星系行星
 * @returns {{planets: Array}} 每颗星球：{ key, charId, charName, index, system, planetId, planetName, planetTypeName, inGame, lines }
 *   每条产线：{ productId, tier, factories, count, ratePerHour, out, timeSec, usable, limitedBy, assumed, manual, order }
 */
export function buildPlanetLines({ plan, characters = [], nodes = {}, planetsBySystem = new Map() }) {
  const planets = [];
  let order = 0;
  for (const char of characters) {
    const record = planForCharacter(plan, char.id);
    record.slots.slice(0, MAX_PLANET_SLOTS).forEach((slot, index) => {
      if (!slot.planetId) return;
      const planet = planetById(planetsBySystem.get(slot.system?.id)?.planets, slot.planetId);
      const inGame = isInGameColonySlot(char, slot);
      const entries = inGame
        ? colonyFactories(slot.colony)
        : slot.productId
          ? [{ id: slot.productId, tier: slot.tier, count: 1, assumed: false }]
          : [];
      const lines = entries.map((entry) => {
        const recipe = piRecipeOf(nodes, entry.id);
        const tier = PRODUCT_TIERS.includes(entry.tier) ? entry.tier : nodes[entry.id]?.cls ?? null;
        let count = entry.count;
        // 产量受什么限制：extractor 采集程序只够这么多座工厂；no-program 有采集程序数据但没有这种原料的；
        // no-extractor-data 同步数据里没有采集程序（按工厂数估，可能偏高）；assumed 旧快照没有设施明细，按 1 座估；
        // manual 手动安排，按 1 座工厂计
        let limitedBy = entry.assumed ? 'assumed' : inGame ? null : 'manual';
        if (recipe && tier === 'pi1' && inGame) {
          const [rawId, rawQty] = recipe.mats[0] ?? [null, 0];
          const extractors = slot.colony.extractors ?? [];
          const extractor = extractors.find((e) => e.id === rawId);
          const supply = extractor ? extractorRate(extractor) : 0;
          if (supply > 0 && rawQty > 0) {
            const affordable = (supply * recipe.time) / rawQty; // 一个采集周期内采到的原料够几座工厂跑一个周期
            if (affordable < count) {
              count = affordable;
              limitedBy = 'extractor';
            }
          } else {
            limitedBy = extractors.length ? 'no-program' : 'no-extractor-data';
          }
        }
        const out = recipe?.out ?? 0;
        const timeSec = recipe?.time ?? 0;
        return {
          productId: entry.id,
          tier,
          factories: entry.count,
          count,
          ratePerHour: timeSec > 0 ? (count * out * 3600) / timeSec : 0,
          out,
          timeSec,
          usable: count > 0 && out > 0 && timeSec > 0,
          limitedBy,
          assumed: !!entry.assumed,
          manual: !inGame,
          order: order++,
        };
      });
      planets.push({
        key: `${char.id}:${index}`,
        charId: char.id,
        charName: char.name,
        index,
        system: slot.system,
        planetId: slot.planetId,
        planetName: planet?.name ?? `星球 #${slot.planetId}`,
        planetTypeName: planet?.typeName ?? '',
        inGame,
        lines,
      });
    });
  }
  return { planets };
}

/**
 * 按周期模拟生产。
 * @param {Map<number,{qty:number, inputs:Map<number,number>}>} products 参加模拟的产物：需求量，以及每生产 1 单位要消耗多少自制的下级产物。
 *   不在其中的下级产物视为随时可买，不占产能。
 * @param {Array} lines 产线（已按优先级排好）：{ productId, yieldPerCycle, timeSec, inputs: Array<[id, 每单位用量]> }
 * @returns {{startAt: Map<number, number>, doneAt: Map<number, number>}} 各产物第一次开工、全部完成的时刻（相对开始的秒数）
 *
 * 不等料的产线（一级产物，或下级全部外购的产物）随时能开工、节奏固定，不逐周期模拟，直接按公式给出任意时刻的累计产量；
 * 等料的产线只在所缺的产物交付够了的时候被唤醒。结果与逐周期模拟相同。
 * 数量和时间都靠浮点累加，容差随规模走：数量按需求量的十亿分之一，时间按时刻的十亿分之一。
 */
export function simulatePiProduction(products, lines) {
  // 每种产物的进度；slack 是数量的容差（需求量是几百万时，浮点累加的误差会到 1e-5 左右）
  const states = new Map();
  for (const [id, product] of products) {
    states.set(id, { id, qty: product.qty, slack: 1e-9 * Math.max(1, product.qty), hasInputs: product.inputs.size > 0, produced: 0, inflight: 0, pool: 0, consumed: 0, startAt: null, doneAt: null, supplier: null, waiters: null, lines: [] });
  }
  const priority = new Map();
  lines.forEach((line, index) => {
    const state = states.get(line.productId);
    if (!state) return;
    priority.set(line, index);
    line.state = state;
    line.busy = false;
    line.waitingOn = null;
    line.wakeAt = null;
    // 每种投入直接指向它的进度，热循环里不用再查表
    line.needs = line.inputs.map(([inputId, perUnit]) => ({ input: states.get(inputId), perUnit }));
    state.lines.push(line);
  });

  // 不等料的产物：各条产线同时开始，每个周期交付 full；最后一个周期按优先级依次领走剩余数量（不足一个周期的按比例折算）
  const active = [];
  for (const state of states.values()) {
    if (!state.lines.length) continue;
    if (state.hasInputs) {
      active.push(...state.lines);
      continue;
    }
    const unit = state.lines[0].timeSec;
    const full = state.lines.reduce((sum, line) => sum + line.yieldPerCycle, 0);
    const cycles = Math.floor(state.qty / full + 1e-9);
    const tail = [];
    let rest = state.qty - cycles * full;
    for (const line of state.lines) {
      const amount = Math.min(line.yieldPerCycle, rest);
      if (amount <= state.slack) break;
      tail.push({ t: cycles * unit + unit * (amount / line.yieldPerCycle), amount });
      rest -= amount;
    }
    state.supplier = { unit, full, cycles, tail, lastT: tail.at(-1)?.t ?? cycles * unit };
    state.startAt = 0;
    state.doneAt = state.supplier.lastT;
  }
  /** 不等料的产物到 time 为止的累计产量 */
  const delivered = (supplier, time) =>
    supplier.full * Math.min(Math.floor(time / supplier.unit + 1e-9), supplier.cycles) +
    supplier.tail.reduce((sum, d) => sum + (d.t <= time || Math.abs(d.t - time) <= 1e-9 * time ? d.amount : 0), 0);
  /** 不等料的产物的累计产量第一次达到 target 的时刻 */
  const readyAt = (supplier, state, target) => {
    if (target <= state.slack) return 0;
    if (target <= supplier.full * supplier.cycles + state.slack) return Math.max(1, Math.ceil(target / supplier.full - 1e-9)) * supplier.unit;
    let sum = supplier.full * supplier.cycles;
    for (const d of supplier.tail) {
      sum += d.amount;
      if (sum + state.slack >= target) return d.t;
    }
    return supplier.lastT;
  };

  // 事件队列（按时刻从小到大）：{ t, job: { line, amount } } 完工的周期，{ t, line } 闹钟
  const queue = [];
  const push = (event) => {
    queue.push(event);
    for (let i = queue.length - 1; i > 0; ) {
      const parent = (i - 1) >> 1;
      if (queue[parent].t <= queue[i].t) break;
      [queue[parent], queue[i]] = [queue[i], queue[parent]];
      i = parent;
    }
  };
  const pop = () => {
    const top = queue[0];
    const last = queue.pop();
    if (queue.length) {
      queue[0] = last;
      for (let i = 0; ; ) {
        const left = 2 * i + 1;
        const right = left + 1;
        let min = i;
        if (left < queue.length && queue[left].t < queue[min].t) min = left;
        if (right < queue.length && queue[right].t < queue[min].t) min = right;
        if (min === i) break;
        [queue[i], queue[min]] = [queue[min], queue[i]];
        i = min;
      }
    }
    return top;
  };

  /** 取消这条产线的排队：从“在等某种产物”的名单里移除，作废它的闹钟 */
  const unregister = (line) => {
    const on = line.waitingOn;
    if (on?.size) {
      for (const input of on) input.waiters.delete(line);
      on.clear();
    }
    line.wakeAt = null;
  };
  let now = 0;
  const tryStart = (line) => {
    if (line.busy) return;
    const state = line.state;
    const remaining = state.qty - state.produced - state.inflight;
    if (remaining <= state.slack) return;
    const amount = Math.min(line.yieldPerCycle, remaining); // 最后不足一个周期的部分按比例折算
    let short = null;
    let wake = now;
    for (const { input, perUnit } of line.needs) {
      const need = perUnit * amount;
      const supplier = input.supplier;
      if (supplier) {
        if (delivered(supplier, now) - input.consumed + input.slack < need) {
          const ready = readyAt(supplier, input, input.consumed + need);
          if (ready > wake) wake = ready;
        }
      } else if (input.pool + input.slack < need) {
        (short ??= []).push(input);
      }
    }
    if (short || wake > now + 1e-9) {
      unregister(line);
      if (short) {
        const on = (line.waitingOn ??= new Set());
        for (const input of short) {
          (input.waiters ??= new Set()).add(line);
          on.add(input);
        }
      }
      // 只缺不等料的产物：等它交付够了再来。同时还缺别的产物：等那种产物交付时再来
      if (!short && wake > now + 1e-9) {
        line.wakeAt = wake;
        push({ t: wake, line });
      }
      return;
    }
    unregister(line);
    for (const { input, perUnit } of line.needs) {
      if (input.supplier) input.consumed += perUnit * amount;
      else input.pool -= perUnit * amount;
    }
    state.inflight += amount;
    line.busy = true;
    if (state.startAt == null) state.startAt = now;
    push({ t: now + line.timeSec * (amount / line.yieldPerCycle), job: { line, amount } });
  };

  active.forEach(tryStart);
  const woken = []; // 这一时刻要重新检查的产线（数组复用，不每次新建）
  while (queue.length) {
    now = queue[0].t;
    woken.length = 0;
    // 同一时刻的完工和闹钟一起处理，然后这些产线按优先级重新领料
    while (queue.length && queue[0].t <= now + 1e-9 * Math.max(1, now)) {
      const event = pop();
      if (event.job) {
        const { line, amount } = event.job;
        const state = line.state;
        line.busy = false;
        state.produced += amount;
        state.inflight -= amount;
        state.pool += amount;
        if (state.doneAt == null && state.qty - state.produced - state.inflight <= state.slack) state.doneAt = now;
        woken.push(line);
        if (state.waiters) for (const waiter of state.waiters) woken.push(waiter);
      } else if (event.line.wakeAt === event.t) {
        event.line.wakeAt = null;
        woken.push(event.line);
      }
    }
    if (woken.length > 1) woken.sort((a, b) => priority.get(a) - priority.get(b));
    for (let i = 0; i < woken.length; i++) tryStart(woken[i]);
  }
  const startAt = new Map();
  const doneAt = new Map();
  for (const [id, state] of states) {
    startAt.set(id, state.startAt);
    doneAt.set(id, state.doneAt);
  }
  return { startAt, doneAt };
}

/**
 * 用一组产线模拟自产需求。产线可以不是规划里的，例如调整建议里的安排。
 * @param {Map<number, object>} demand collectPiDemand() 的需求
 * @param {Set<number>} ids 参加模拟的产物；没参加的自制下级产物视为随时可买，不占产能
 * @param {Array} lines 产线：{ productId, usable, count, out, timeSec }
 * @param {object} [options]
 * @param {number} [options.scale] 一个模拟周期放大成几个配方周期
 * @param {(a:object, b:object) => number} [options.byPriority] 产线优先级（抢同一种下级产物时排在前面的先领料）
 * @returns {{startAt: Map<number, number>, doneAt: Map<number, number>}} 各产物第一次开工、全部完成的时刻（相对开始的秒数）
 */
export function simulateDemand(demand, ids, lines, { scale = 1, byPriority = (a, b) => a.productId - b.productId } = {}) {
  const products = new Map();
  const inputsOf = new Map();
  for (const entry of demand.values()) {
    if (!ids.has(entry.id) || entry.qty <= EPS) continue;
    // 每单位产物要消耗的自制下级产物数量：实际消耗总量 ÷ 需求量（下级产物一部分外购时小于配方用量）
    const inputs = [...entry.inputs].filter(([id]) => ids.has(id) && id !== entry.id).map(([id, qty]) => [id, qty / entry.qty]);
    products.set(entry.id, { qty: entry.qty, inputs: new Map(inputs) });
    inputsOf.set(entry.id, inputs);
  }
  const simLines = lines
    .filter((line) => line.usable && products.has(line.productId))
    .sort(byPriority)
    .map((line) => ({ productId: line.productId, yieldPerCycle: line.out * line.count * scale, timeSec: line.timeSec * scale, inputs: inputsOf.get(line.productId) }));
  return simulatePiProduction(products, simLines);
}

/**
 * 按角色行星规划估算自产行星产物的生产时间。
 * @param {object} args
 * @param {object[]} args.roots 各成品的工艺树根节点（result.products[].root）
 * @param {object} args.nodes 工艺子图（state.nodes）
 * @param {object} args.plan 规划数据
 * @param {Array} args.characters 规划里已加入的角色
 * @param {Map} [args.planetsBySystem] 已取到的星系行星
 * @param {object} [args.catalog] 行星产物目录（给不在需求里的产物补名字）
 * @returns {{products: Array, total: object, planets: Array, idle: Array, legacy: Array, unverifiedP1: Array, demand: Map, scale: number}}
 *   时间都是相对开始的秒数；无法完成的产物 doneAt 为 null，blocked 里给出直接缺少的下级产物。
 */
export function forecastPlanetary({ roots, nodes = {}, plan, characters = [], planetsBySystem = new Map(), catalog = null, maxCycles = MAX_SIM_CYCLES } = {}) {
  const { demand, purchased } = collectPiDemand(roots, nodes);
  const { planets } = buildPlanetLines({ plan, characters, nodes, planetsBySystem });
  const lines = planets.flatMap((planet) => planet.lines.map((line) => ({ ...line, planet })));
  const nameOf = (id) => nodes[id]?.zh || catalog?.products?.find((p) => p.id === id)?.zh || nodes[id]?.en || `#${id}`;
  const label = (planet) => ({
    key: planet.key,
    charId: planet.charId,
    charName: planet.charName,
    planetId: planet.planetId,
    planetName: planet.planetName,
    planetTypeName: planet.planetTypeName,
    inGame: planet.inGame,
  });

  const linesByProduct = new Map();
  for (const line of lines) {
    if (!line.usable) continue;
    const list = linesByProduct.get(line.productId) ?? [];
    list.push(line);
    linesByProduct.set(line.productId, list);
  }
  const hasLine = (id) => (linesByProduct.get(id)?.length ?? 0) > 0;

  // 能否按规划全部自产：自己有产线，并且自制的下级产物都能自产。按层级从低到高判断
  const entries = [...demand.values()].sort((a, b) => TIER_ORDER[a.tier] - TIER_ORDER[b.tier] || a.id - b.id);
  const feasible = new Map();
  const blockedBy = new Map();
  for (const entry of entries) {
    const missing = entry.qty <= EPS ? [] : [...entry.inputs.keys()].filter((inputId) => inputId !== entry.id && !feasible.get(inputId));
    const ok = entry.qty <= EPS || (hasLine(entry.id) && missing.length === 0);
    feasible.set(entry.id, ok);
    blockedBy.set(entry.id, ok ? [] : missing);
  }

  // 抢同一种下级产物时，下游还有更多自产阶段的产线优先（关键路径优先），其次层级高、编号小、规划里靠前
  const consumers = new Map();
  for (const entry of entries) {
    for (const inputId of entry.inputs.keys()) consumers.set(inputId, [...(consumers.get(inputId) ?? []), entry.id]);
  }
  const depth = new Map();
  const depthOf = (id) => {
    if (!depth.has(id)) depth.set(id, consumers.get(id)?.length ? 1 + Math.max(...consumers.get(id).map(depthOf)) : 0);
    return depth.get(id);
  };
  entries.forEach((entry) => depthOf(entry.id));
  const byPriority = (a, b) =>
    depthOf(b.productId) - depthOf(a.productId) ||
    (TIER_ORDER[b.tier] ?? -1) - (TIER_ORDER[a.tier] ?? -1) ||
    a.productId - b.productId ||
    a.order - b.order;

  // 需求很大时把一个模拟周期放大成 scale 个配方周期（产量和时长同比放大）：要跑的周期数少了，完成时间基本不变。
  // 不等料的产线（一级产物）按公式算、不占事件，只统计要等下级产物的产物；周期数是“需求量 ÷ 单周期产量”，与有几座工厂无关
  const cycles = entries.reduce((sum, entry) => (entry.inputs.size > 0 && hasLine(entry.id) ? sum + entry.qty / entry.out : sum), 0);
  const scale = cycles > maxCycles ? cycles / maxCycles : 1;

  /** 模拟参加的产物（ids）；没参加的自制下级产物视为随时可买，不占产能。 */
  const run = (ids) => simulateDemand(demand, ids, lines, { scale, byPriority });

  // 第一遍只跑能全部自产的产物，得到可信的完成时间；第二遍把缺少的产物当作随时可买，估出“把缺的外购后”的时间
  const first = run(new Set(entries.filter((entry) => feasible.get(entry.id)).map((entry) => entry.id)));
  const blocked = entries.filter((entry) => !feasible.get(entry.id));
  const second = blocked.length ? run(new Set(entries.filter((entry) => hasLine(entry.id)).map((entry) => entry.id))) : null;

  const products = entries
    .filter((entry) => entry.qty > EPS)
    .sort((a, b) => TIER_ORDER[b.tier] - TIER_ORDER[a.tier] || b.qty - a.qty || a.id - b.id)
    .map((entry) => {
      const planetLines = [...(linesByProduct.get(entry.id) ?? [])].sort((a, b) => b.ratePerHour - a.ratePerHour || a.order - b.order);
      const ratePerHour = planetLines.reduce((sum, line) => sum + line.ratePerHour, 0);
      const ok = feasible.get(entry.id);
      return {
        id: entry.id,
        zh: entry.zh,
        en: entry.en,
        tier: entry.tier,
        qty: entry.qty,
        ratePerHour,
        selfHours: ratePerHour > 0 ? entry.qty / ratePerHour : null,
        planets: planetLines.map((line) => ({
          ...label(line.planet),
          factories: line.factories,
          count: line.count,
          ratePerHour: line.ratePerHour,
          limitedBy: line.limitedBy,
        })),
        feasible: ok,
        // 直接缺少的自制下级产物：missing 表示没有任何星球在生产它，否则是它自己受阻
        blocked: (blockedBy.get(entry.id) ?? []).map((inputId) => ({ id: inputId, zh: demand.get(inputId)?.zh ?? nameOf(inputId), missing: !hasLine(inputId) })),
        startAt: ok ? first.startAt.get(entry.id) ?? null : null,
        doneAt: ok ? first.doneAt.get(entry.id) ?? null : null,
        ifBoughtStartAt: second ? second.startAt.get(entry.id) ?? null : null,
        ifBoughtDoneAt: second ? second.doneAt.get(entry.id) ?? null : null,
      };
    });

  const finished = products.filter((p) => p.feasible && p.doneAt != null);
  const bottleneck = finished.reduce((best, p) => (!best || p.doneAt > best.doneAt ? p : best), null);
  const incomplete = products.filter((p) => !p.feasible);
  const boughtTimes = products.map((p) => p.ifBoughtDoneAt).filter((t) => t != null);
  const total = {
    // 全部产物都能自产时的整体完成时间；有产物无法自产时为 null
    doneAt: incomplete.length ? null : (bottleneck?.doneAt ?? 0),
    bottleneckId: bottleneck?.id ?? null,
    blockedCount: incomplete.length,
    // 其中没有任何星球在生产、完全产不出来的
    missingCount: incomplete.filter((p) => p.ratePerHour <= 0).length,
    // 把产不出来的产物外购后，其余产物的整体完成时间
    doneIfBoughtAt: incomplete.length && boughtTimes.length ? Math.max(...boughtTimes) : null,
  };

  const needed = (id) => (demand.get(id)?.qty ?? 0) > EPS;
  const idle = lines
    .filter((line) => !needed(line.productId))
    .map((line) => ({
      ...label(line.planet),
      productId: line.productId,
      zh: nameOf(line.productId),
      tier: line.tier,
      ratePerHour: line.ratePerHour,
      limitedBy: line.limitedBy,
      // 清单里用到了这种产物、但获取方式是购买
      purchased: (purchased.get(line.productId) ?? 0) > 0,
    }));
  const legacy = planets.filter((planet) => planet.inGame && planet.lines.some((line) => line.assumed)).map(label);
  // 产量没有用采集程序核过的一级产线（只按工厂数估，可能偏高）：没有采集程序数据、没有这种原料的程序、旧快照
  const unverifiedP1 = lines
    .filter((line) => line.tier === 'pi1' && line.usable && ['no-extractor-data', 'no-program', 'assumed'].includes(line.limitedBy))
    .map((line) => ({ ...label(line.planet), productId: line.productId, zh: nameOf(line.productId), limitedBy: line.limitedBy }));

  return { products, total, planets, idle, legacy, unverifiedP1, demand, scale };
}
