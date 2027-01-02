/**
 * 按需求量和角色技能给出“合理安排”，和当前规划对比，列出差异和调整建议。纯函数，无 DOM / 网络。
 *
 *  - 技能：只按行星统筹管理学，每个角色可管 等级 + 1 颗星球；空槽位可以新建殖民地。
 *  - 合理安排：把全部产能按需求量平衡，让同一级的各种产物大约同时做完；可行的分法里优先保留现有安排。
 *  - 一级产物整颗星球改产一种产物，受行星类型限制（产物目录里的可采类型）；有二级以上产线的工厂星不参与改产。
 *  - 二级以上只按工厂数在同一级内对比，不逐颗调整。
 *  - 新殖民地优先在同一星系（角色已有星球的星系；或搬迁前的星系）里找该角色还没建的行星，没有再找相邻星系（星门直达）；
 *    产能按现有一级星的平均工厂数。用不到的殖民地也可以停掉后在别处新建（搬迁），占用同一个星球槽位。
 */
import { planForCharacter } from './planetary-plan.js';
import { allocateByShare, planetarySlots } from './rules.js';
import { MAX_SIM_CYCLES, simulateDemand } from './planetary-forecast.js';

const EPS = 1e-9;
const TIER_LABEL = { pi2: '二级', pi3: '三级', pi4: '四级' };
const FALLBACK_RATE = { pi1: 40, pi2: 5, pi3: 3, pi4: 1 };

/**
 * @param {object} args
 * @param {object} args.forecast forecastPlanetary() 的结果（需求、各星球的产线和工厂数）
 * @param {object} args.plan 规划数据（角色等级）
 * @param {Array} args.characters 规划里已加入的角色
 * @param {Map} [args.planetsBySystem] 已取到的星系行星（包括相邻星系的）
 * @param {Map} [args.neighborsBySystem] 已取到的相邻星系：星系 id -> { status, systems:[{id,en,zh,security}] }
 * @param {object} [args.catalog] 产物目录（一级行星产物的可采行星类型）
 * @returns {object|null} 清单里没有自产行星产物时为 null
 */
export function advisePlanetaryPlan({ forecast, plan, characters = [], planetsBySystem = new Map(), neighborsBySystem = new Map(), catalog = null } = {}) {
  const products = forecast?.products ?? [];
  const planets = forecast?.planets ?? [];
  const demand = forecast?.demand ?? new Map();
  if (!products.length) return null;
  const nameOf = (id) => products.find((p) => p.id === id)?.zh || catalog?.products?.find((p) => p.id === id)?.zh || `#${id}`;
  const typesOf = (id) => catalog?.products?.find((p) => p.id === id)?.planetTypes ?? [];
  /** 每座工厂每小时产量 */
  const rateOf = (id) => {
    const entry = demand.get(id);
    return entry?.out > 0 && entry?.timeSec > 0 ? (entry.out * 3600) / entry.timeSec : FALLBACK_RATE[products.find((p) => p.id === id)?.tier] ?? 0;
  };
  const neededIds = new Set(products.map((p) => p.id));

  // ---- 星系、行星、相邻星系的索引 ------------------------------------------------------------
  const systemInfo = new Map();
  const planetsInSystem = new Map();
  const planSystems = new Set();
  const rememberSystem = (system) => {
    const id = Number(system?.id ?? system);
    if (!Number.isSafeInteger(id) || id <= 0) return;
    if (typeof system === 'object' && (system.en || system.zh || system.security != null)) systemInfo.set(id, system);
    return id;
  };
  for (const planet of planets) if (planet.system?.id) rememberSystem(planet.system);
  for (const [systemId, info] of planetsBySystem) {
    const id = rememberSystem(systemId);
    if (!id || info?.status !== 'ready' || !Array.isArray(info.planets)) continue;
    planetsInSystem.set(id, info.planets.filter((p) => p && p.id != null && p.id !== '').map((p) => ({ planetId: p.id, planetName: p.name || `#${p.id}`, typeName: p.typeName || '' })));
  }
  const comparePlanetId = (a, b) => {
    const na = Number(a);
    const nb = Number(b);
    return Number.isFinite(na) && Number.isFinite(nb) ? na - nb : String(a).localeCompare(String(b));
  };
  for (const [, data] of neighborsBySystem) {
    const systems = Array.isArray(data?.systems) ? data.systems : Array.isArray(data) ? data : [];
    for (const system of systems) {
      if (typeof system === 'object') rememberSystem(system);
      else rememberSystem({ id: system });
    }
  }
  const systemNameOf = (systemId) => {
    const s = systemInfo.get(Number(systemId));
    return s ? s.zh || s.en || `#${systemId}` : `#${systemId}`;
  };
  const neighborsOf = (systemId) => {
    const key = Number(systemId);
    const data = neighborsBySystem.get(key) ?? neighborsBySystem.get(systemId);
    const systems = Array.isArray(data?.systems) ? data.systems : Array.isArray(data) ? data : [];
    return [...new Set(systems.map((s) => Number(typeof s === 'object' ? s.id : s)).filter((id) => Number.isSafeInteger(id) && id > 0 && id !== key))];
  };

  // ---- 角色槽位：可管（等级 + 1）、已安排、空余、超出 --------------------------------
  const slots = characters.map((char) => {
    const record = planForCharacter(plan, char.id);
    const used = record.slots.filter((slot) => slot?.planetId);
    const allowed = planetarySlots(record.level);
    const systems = new Set();
    for (const slot of used) if (slot.system?.id) { rememberSystem(slot.system); systems.add(Number(slot.system.id)); }
    for (const planet of planets) if (planet.charId === char.id && planet.system?.id) systems.add(Number(planet.system.id));
    return {
      charId: char.id,
      name: char.name,
      level: record.level,
      allowed,
      used: used.length,
      free: Math.max(0, allowed - used.length),
      over: Math.max(0, used.length - allowed),
      usedPlanetIds: new Set(used.map((slot) => slot.planetId)),
      systems,
    };
  });
  const slotByChar = new Map(slots.map((slot) => [slot.charId, slot]));
  for (const record of Object.values(plan?.characters ?? {})) for (const slot of record?.slots ?? []) if (slot?.system?.id) { rememberSystem(slot.system); planSystems.add(Number(slot.system.id)); }
  for (const planet of planets) if (planet.system?.id) planSystems.add(Number(planet.system.id));
  const freeSlots = slots.filter((slot) => slot.free > 0);

  // ---- 星球分类：只产一级的（可改产）、工厂星（不改产）、安排了但没有产线的 ----------------
  const p1Planets = [];
  const factoryPlanets = [];
  const emptyPlanets = [];
  let capacitySum = 0;
  let capacityCount = 0;
  for (const planet of planets) {
    if (!planet.lines.length) {
      if (planet.planetTypeName) emptyPlanets.push(planet);
      continue;
    }
    const usable = planet.lines.filter((line) => line.usable);
    const lines = usable.length ? usable : planet.lines;
    if (lines.some((line) => line.tier !== 'pi1')) {
      factoryPlanets.push(planet);
      continue;
    }
    const line = lines[0];
    const capacity = usable.length ? line.count : line.factories || 1;
    p1Planets.push({
      key: planet.key,
      charId: planet.charId,
      charName: planet.charName,
      system: planet.system,
      systemId: Number(planet.system?.id) || null,
      planetId: planet.planetId,
      planetName: planet.planetName,
      typeName: planet.planetTypeName || '',
      productId: line.productId,
      capacity,
      wasNeeded: neededIds.has(line.productId),
    });
    capacitySum += capacity;
    capacityCount++;
  }
  /** 新殖民地的产能：现有一级星的平均工厂数 */
  const average = Math.max(1, capacityCount ? capacitySum / capacityCount : 1);
  const emptyWithCapacity = emptyPlanets.map((planet) => ({
    key: planet.key,
    charId: planet.charId,
    charName: planet.charName,
    system: planet.system,
    systemId: Number(planet.system?.id) || null,
    planetId: planet.planetId,
    planetName: planet.planetName,
    typeName: planet.planetTypeName || '',
    productId: null,
    capacity: average,
    wasNeeded: false,
  }));
  const byKey = new Map([...p1Planets, ...emptyWithCapacity].map((planet) => [planet.key, planet]));

  // ---- 一级产物：按需求量平衡，受行星类型限制 ----------------------------------------------
  const p1Needs = products.filter((p) => p.tier === 'pi1');
  let best = null; // 选定的合理安排
  const canProduce = (productId, typeName) => !!typeName && typesOf(productId).includes(typeName);
  /** 这颗星球的类型能采多少种需求里的一级产物：越少越专用 */
  const flexibility = (planet) => p1Needs.filter((need) => canProduce(need.id, planet.typeName)).length;
  /** 角色新建殖民地时，优先在哪些星系里找：自己已建殖民地的星系；一个都没有时用规划里已有的星系 */
  const sameSystemsFor = (charInfo) => {
    const own = [...(charInfo?.systems ?? [])].filter((id) => Number.isSafeInteger(id));
    return own.length ? own : [...planSystems];
  };
  /**
   * 某角色能在哪些还没建的星球上新建殖民地：先同星系（sameSystems）里的未建行星，再相邻星系里的，按这个顺序排好。
   * taken / takenGlobally 是这次建议里已经分配给该角色 / 所有角色的新行星。
   */
  const candidatePlanets = ({ productId, charInfo, sameSystems, taken = new Set(), takenGlobally = new Set(), excludePlanetId = null, specialization = () => 0 }) => {
    const same = [...new Set(sameSystems)].map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);
    const adjacent = [...new Set(same.flatMap((id) => neighborsOf(id)))].filter((id) => !same.includes(id));
    const build = (useGlobal) => {
      const seen = new Set();
      const collect = (systemIds, relation) => {
        const out = [];
        for (const systemId of systemIds) {
          for (const planet of planetsInSystem.get(Number(systemId)) ?? []) {
            if (planet.planetId === excludePlanetId || seen.has(planet.planetId)) continue;
            if (charInfo.usedPlanetIds.has(planet.planetId) || taken.has(planet.planetId) || (useGlobal && takenGlobally.has(planet.planetId))) continue;
            if (!canProduce(productId, planet.typeName)) continue;
            seen.add(planet.planetId);
            out.push({ ...planet, systemId: Number(systemId), systemName: systemNameOf(systemId), relation });
          }
        }
        return out;
      };
      return [...collect(same, 'same'), ...collect(adjacent, 'adjacent')]
        .sort((a, b) => Number(a.relation !== 'same') - Number(b.relation !== 'same') || specialization(a.typeName) - specialization(b.typeName) || comparePlanetId(a.planetId, b.planetId));
    };
    const options = build(true);
    // 不同角色的殖民地允许建在同一颗星球上：实在没有别的选择时，才让别的角色这次选过的星球再出现
    return options.length ? options : build(false);
  };

  /** 给定完成时间（小时）的分配：每种产物至少要几座工厂，保留现有、缺口从可调配池、空槽位和搬迁殖民地里补 */
  const allocate = (hours) => {
    const required = new Map(p1Needs.map((need) => [need.id, Math.max(1, need.qty / (rateOf(need.id) * hours))]));
    const assignment = new Map(); // 星球 key -> 产物 id
    const keptCapacity = new Map();
    const pool = [];
    // 1) 每种产物先保留自己现有的星球：类型越专用的越先留，其次工厂数多的；留够为止，多出的进可调配池
    for (const need of p1Needs) {
      const own = p1Planets.filter((planet) => planet.productId === need.id).sort((a, b) => flexibility(a) - flexibility(b) || b.capacity - a.capacity);
      let sum = 0;
      for (const planet of own) {
        if (sum >= required.get(need.id) - EPS) {
          pool.push(planet);
          continue;
        }
        assignment.set(planet.key, need.id);
        sum += planet.capacity;
      }
      keptCapacity.set(need.id, sum);
    }
    for (const planet of p1Planets) if (!planet.wasNeeded) pool.push(planet); // 产物不在需求里的星球
    pool.push(...emptyWithCapacity);

    // 2) 缺口产物最受限的先配：可调配池里能用的产能 ÷ 缺口，越小越先
    const deficits = p1Needs
      .map((need) => ({ id: need.id, left: Math.max(0, required.get(need.id) - keptCapacity.get(need.id)) }))
      .filter((deficit) => deficit.left > EPS);
    const newColonies = [];
    const relocations = [];
    const gaps = [];
    const freeLeft = new Map(freeSlots.map((slot) => [slot.charId, slot.free]));
    const newPlanetIds = new Map(); // 角色 -> 这次新建用掉的行星
    const takenGlobally = new Set(); // 这次已经选作新殖民地 / 搬迁目的地的行星（不同角色尽量分开）
    const charTaken = (charId) => {
      if (!newPlanetIds.has(charId)) newPlanetIds.set(charId, new Set());
      return newPlanetIds.get(charId);
    };
    /** 还能用空槽位或搬迁殖民地新增的产能 */
    const potential = (productId) => {
      let total = 0;
      for (const slot of freeSlots) {
        const options = candidatePlanets({ productId, charInfo: slot, sameSystems: sameSystemsFor(slot) });
        total += Math.min(slot.free, options.length) * average;
      }
      for (const planet of pool) {
        const charInfo = slotByChar.get(planet.charId);
        if (!charInfo) continue;
        const sameSystems = planet.systemId ? [planet.systemId] : sameSystemsFor(charInfo);
        const options = candidatePlanets({ productId, charInfo, sameSystems, excludePlanetId: planet.planetId });
        if (options.length) total += average;
      }
      return total;
    };
    const scarcity = (deficit) =>
      (pool.filter((planet) => canProduce(deficit.id, planet.typeName)).reduce((sum, planet) => sum + planet.capacity, 0) + potential(deficit.id)) / deficit.left;
    while (deficits.length) {
      deficits.sort((a, b) => scarcity(a) - scarcity(b) || a.id - b.id);
      const deficit = deficits.shift();
      const remaining = [deficit, ...deficits];
      /** 这类行星还能给几个缺口产物用：越少越应该留给最需要的 */
      const specialization = (typeName) => remaining.filter((d) => canProduce(d.id, typeName)).length;
      // 3) 从可调配池里挑：类型只能给少数缺口产物用的优先，其次工厂数多的
      for (const planet of pool.filter((planet) => canProduce(deficit.id, planet.typeName)).sort((a, b) => specialization(a.typeName) - specialization(b.typeName) || b.capacity - a.capacity)) {
        if (deficit.left <= EPS) break;
        pool.splice(pool.indexOf(planet), 1);
        assignment.set(planet.key, deficit.id);
        deficit.left -= planet.capacity;
      }
      // 4) 还不够：用空槽位新建殖民地，空槽位多的角色先用；同星系没有合适行星再找相邻星系
      if (deficit.left > EPS) {
        for (const slot of [...freeSlots].sort((a, b) => b.free - a.free)) {
          if (deficit.left <= EPS || (freeLeft.get(slot.charId) ?? 0) <= 0) continue;
          const taken = charTaken(slot.charId);
          const options = candidatePlanets({ productId: deficit.id, charInfo: slot, sameSystems: sameSystemsFor(slot), taken, takenGlobally, specialization });
          for (const option of options) {
            if (deficit.left <= EPS || (freeLeft.get(slot.charId) ?? 0) <= 0) break;
            taken.add(option.planetId);
            takenGlobally.add(option.planetId);
            freeLeft.set(slot.charId, freeLeft.get(slot.charId) - 1);
            newColonies.push({ charId: slot.charId, charName: slot.name, ...option, productId: deficit.id, capacity: average });
            deficit.left -= average;
          }
        }
      }
      // 5) 还不够：把用不上的星球停掉，用同一个槽位在它所在星系或相邻星系里另找未建行星新建（搬迁）
      if (deficit.left > EPS) {
        const sourceUsefulness = (planet) => remaining.filter((d) => canProduce(d.id, planet.typeName)).length;
        const sources = [...pool]
          .filter((planet) => slotByChar.has(planet.charId))
          .sort((a, b) => sourceUsefulness(a) - sourceUsefulness(b) || Number(a.wasNeeded) - Number(b.wasNeeded) || (a.systemId ?? 0) - (b.systemId ?? 0) || comparePlanetId(a.planetId, b.planetId));
        for (const source of sources) {
          if (deficit.left <= EPS) break;
          const charInfo = slotByChar.get(source.charId);
          const sameSystems = source.systemId ? [source.systemId] : sameSystemsFor(charInfo);
          const options = candidatePlanets({
            productId: deficit.id,
            charInfo,
            sameSystems,
            taken: charTaken(charInfo.charId),
            takenGlobally,
            excludePlanetId: source.planetId,
            specialization,
          });
          if (!options.length) continue;
          const option = options[0];
          pool.splice(pool.indexOf(source), 1);
          charTaken(charInfo.charId).add(option.planetId);
          takenGlobally.add(option.planetId);
          relocations.push({
            charId: charInfo.charId,
            charName: charInfo.name,
            from: {
              key: source.key,
              planetId: source.planetId,
              planetName: source.planetName,
              typeName: source.typeName,
              systemId: source.systemId,
              systemName: source.systemId ? systemNameOf(source.systemId) : '',
              productId: source.productId,
              productName: source.productId ? nameOf(source.productId) : '',
            },
            planetId: option.planetId,
            planetName: option.planetName,
            typeName: option.typeName,
            systemId: option.systemId,
            systemName: option.systemName,
            relation: option.relation,
            productId: deficit.id,
            productName: nameOf(deficit.id),
            capacity: average,
          });
          deficit.left -= average;
        }
      }
      // 差得不到半颗星球的零头不算缺口（分匀后快几天而已）
      if (deficit.left > average / 2) gaps.push({ id: deficit.id, missing: deficit.left });
    }
    const capacityOf = new Map(p1Needs.map((need) => [need.id, 0]));
    for (const [key, productId] of assignment) capacityOf.set(productId, capacityOf.get(productId) + (byKey.get(key)?.capacity ?? 0));
    for (const colony of newColonies) capacityOf.set(colony.productId, capacityOf.get(colony.productId) + colony.capacity);
    for (const relocation of relocations) capacityOf.set(relocation.productId, capacityOf.get(relocation.productId) + relocation.capacity);
    return {
      hours,
      assignment,
      newColonies,
      relocations,
      gaps,
      pool,
      capacityOf,
      // 调整后仍然一点产能都没有的产物
      starved: p1Needs.filter((need) => !(capacityOf.get(need.id) > 0)).map((need) => need.id),
      // 调整后最慢的产物要多久
      makespan: Math.max(0, ...p1Needs.filter((need) => capacityOf.get(need.id) > 0).map((need) => need.qty / (rateOf(need.id) * capacityOf.get(need.id)))),
      // 改产、新建和搬迁的星球数
      churn: [...assignment].filter(([key, productId]) => { const planet = byKey.get(key); return planet && planet.productId !== productId; }).length + newColonies.length + relocations.length,
      // 这个目标时间下各产物一共还差多少座工厂（含不到半颗星球、不报成缺口的零头）
      shortfall: deficits.concat(gaps.map((gap) => ({ left: gap.missing }))).reduce((sum, deficit) => sum + deficit.left, 0),
    };
  };

  // 完成时间目标：在理论下限和现状最慢用时之间扫一遍，取“调整后最慢的产物最早”的目标。
  // 有的产物受行星类型限制采不全（缺口的产物拿走了所有合适的星球），不能要求它们也没有缺口，否则目标会被它们拖长、其余产物留着多余的产能
  const totalCapacity = capacitySum + freeSlots.reduce((sum, slot) => sum + slot.free, 0) * average;
  // 理想分法里每种产物至少要占一颗星球（average 座工厂），所以不能把全部产能都按需求量分匀
  const floorCapacity = p1Needs.length * average;
  const useFloor = floorCapacity < totalCapacity - EPS;
  const lower = (() => {
    if (!(totalCapacity > 0) || !p1Needs.length) return 1;
    const used = (hours) => p1Needs.reduce((sum, need) => sum + Math.max(useFloor ? average : 0, need.qty / (rateOf(need.id) * hours)), 0);
    if (!useFloor) return p1Needs.reduce((sum, need) => sum + need.qty / rateOf(need.id), 0) / totalCapacity;
    let lo = 0;
    let hi = 1;
    while (used(hi) > totalCapacity) hi *= 2;
    for (let i = 0; i < 80; i++) {
      const mid = (lo + hi) / 2;
      if (used(mid) > totalCapacity) lo = mid;
      else hi = mid;
    }
    return hi;
  })();
  // 现状下最慢的产物要多久（一点产能都没有的按 1 座工厂算，免得范围被除零撑到无穷大）
  const currentWorst = Math.max(1, ...p1Needs.map((need) => need.qty / Math.max(rateOf(need.id), rateOf(need.id) * p1Planets.filter((planet) => planet.productId === need.id).reduce((sum, planet) => sum + planet.capacity, 0))));
  const candidates = [];
  const steps = 60;
  for (let k = 0; k <= steps; k++) candidates.push(allocate((lower * 0.7) * ((Math.max(currentWorst, lower) * 1.5) / (lower * 0.7)) ** (k / steps)));
  const score = (attempt) => [attempt.starved.length, attempt.makespan, attempt.churn];
  const better = (a, b) => {
    const [sa, ma, ca] = score(a);
    const [sb, mb, cb] = score(b);
    return sa !== sb ? sa < sb : ma !== mb ? ma < mb : ca < cb;
  };
  let fastest = candidates.reduce((best, attempt) => (better(attempt, best) ? attempt : best));
  // 用时相差不到 3% 的方案里取改动最少的：多留一颗星球换不来明显的提前，就不必动它
  best = candidates
    .filter((attempt) => attempt.starved.length === fastest.starved.length && attempt.makespan <= fastest.makespan * 1.03)
    .reduce((least, attempt) => (attempt.churn < least.churn || (attempt.churn === least.churn && attempt.shortfall < least.shortfall) ? attempt : least));

  // ---- 一级产物对照 ------------------------------------------------------------------------
  // 可调配池里最后没有缺口能用的星球保持原样：原来的产物在需求里就让它继续产（多余产能），不在需求里的继续闲置
  const assignment = new Map(best.assignment);
  const surplus = [];
  const keptIdle = [];
  for (const planet of best.pool) {
    if (!planet?.productId) continue;
    if (planet.wasNeeded) {
      assignment.set(planet.key, planet.productId);
      surplus.push({ ...planet, productName: nameOf(planet.productId) });
    } else keptIdle.push({ ...planet, productName: nameOf(planet.productId) });
  }
  const assigned = new Map(p1Needs.map((need) => [need.id, []]));
  for (const [key, productId] of assignment) {
    const planet = byKey.get(key);
    if (planet) assigned.get(productId).push(planet);
  }
  for (const colony of best.newColonies) assigned.get(colony.productId).push({ ...colony, isNew: true });
  for (const relocation of best.relocations) assigned.get(relocation.productId).push({ key: `reloc:${relocation.charId}:${relocation.planetId}`, capacity: relocation.capacity, isNew: true, relocated: true });
  const p1 = p1Needs.map((need) => {
    const list = assigned.get(need.id) ?? [];
    const capacity = list.reduce((sum, planet) => sum + planet.capacity, 0);
    const currentPlanets = p1Planets.filter((planet) => planet.productId === need.id);
    const currentCapacity = currentPlanets.reduce((sum, planet) => sum + planet.capacity, 0);
    const rate = rateOf(need.id);
    // 离理想分法（不计行星类型、全部产能按需求分匀，每种产物至少一颗星球）还差几座工厂：差半颗星球以上就是受行星类型限制补不齐的
    const idealCapacity = Math.max(useFloor ? average : 0, need.qty / (rate * lower));
    const gap = idealCapacity - capacity;
    return {
      id: need.id,
      zh: need.zh,
      qty: need.qty,
      rate,
      currentPlanets: currentPlanets.length,
      currentCapacity,
      currentHours: currentCapacity > 0 ? need.qty / (rate * currentCapacity) : null,
      planets: list.length,
      capacity,
      hours: capacity > 0 ? need.qty / (rate * capacity) : null,
      // 其中保持原产物、没有别的缺口能用的颗数
      surplusPlanets: list.filter((planet) => surplus.some((x) => x.key === planet.key)).length,
      types: typesOf(need.id),
      gap: gap > average / 2 ? gap : 0,
      gapPlanets: Math.round(gap / average),
    };
  });
  // 只有最慢的一级产物（瓶颈）的缺口才影响全部完成时间；别的产物即使离理想分法还差产能，
  // 给它们加星球也缩短不了总时间，不报成缺口（否则会出现“一边说缺星球，一边把能用的星球留作多余产能”）
  const p1Makespan = Math.max(0, ...p1.map((row) => row.hours ?? Infinity));
  for (const row of p1) {
    if ((row.hours ?? Infinity) < p1Makespan * 0.99) {
      row.gap = 0;
      row.gapPlanets = 0;
    }
  }

  // 逐颗差异：改产的星球和新建的殖民地。原来产物不在需求里的排前面（改产不占用别的需求）
  const changes = [...assignment]
    .map(([key, productId]) => {
      const planet = byKey.get(key);
      if (!planet || planet.productId === productId) return null;
      return {
        key,
        charId: planet.charId,
        charName: planet.charName,
        planetId: planet.planetId,
        planetName: planet.planetName,
        typeName: planet.typeName,
        capacity: planet.capacity,
        from: planet.productId,
        fromName: planet.productId ? nameOf(planet.productId) : '',
        to: productId,
        toName: nameOf(productId),
        wasIdle: !planet.wasNeeded,
      };
    })
    .filter(Boolean)
    .sort((a, b) => Number(a.wasIdle) - Number(b.wasIdle) || a.toName.localeCompare(b.toName, 'zh') || a.charName.localeCompare(b.charName, 'zh'));
  const newColonies = best.newColonies.map((colony) => ({ ...colony, productName: nameOf(colony.productId) }));
  const relocations = best.relocations.map((item) => ({ ...item, productName: nameOf(item.productId), from: { ...item.from, productName: item.from.productId ? nameOf(item.from.productId) : '' } }));
  const slotsLeft = freeSlots.reduce((sum, slot) => sum + slot.free, 0) - newColonies.length;

  // 受行星类型限制补不齐的缺口：能找到的合适星球都分给它了，离理想分法仍差半颗星球以上。类型合适的工厂星可以作为备选（改成一级星）
  const gaps = p1.filter((item) => item.gap > 0).map((item) => ({
    id: item.id,
    zh: item.zh,
    missing: item.gap,
    gapPlanets: item.gapPlanets,
    types: item.types,
    slotsLeft,
    candidates: factoryPlanets
      .filter((planet) => canProduce(item.id, planet.planetTypeName))
      .map((planet) => ({ charName: planet.charName, planetName: planet.planetName, typeName: planet.planetTypeName, products: [...new Set(planet.lines.map((line) => line.productId))].map(nameOf).join('、') })),
  }));

  // ---- 二级以上：同一级内按需求量比例分配现有工厂数，需要自产的产物至少 1 座 --------------------
  const higher = ['pi2', 'pi3', 'pi4'].flatMap((tier) => {
    const needs = products.filter((p) => p.tier === tier);
    if (!needs.length) return [];
    const lines = factoryPlanets.flatMap((planet) => planet.lines.filter((line) => line.usable && line.tier === tier));
    const capacity = lines.reduce((sum, line) => sum + line.count, 0);
    const suggested = allocateByShare(needs.map((need) => need.qty), Math.round(capacity)).map((count) => Math.max(1, count));
    return needs.map((need, index) => {
      const own = lines.filter((line) => line.productId === need.id);
      const current = own.reduce((sum, line) => sum + line.count, 0);
      return { id: need.id, zh: need.zh, tier, qty: need.qty, current, currentPlanets: new Set(own.map((line) => line.order)).size, suggested: suggested[index], missing: current <= 0 };
    });
  });
  /** 某一级全部需求 ÷ 这一级的产能：按建议把工厂在级内分匀后，这一级大约同时做完要多久 */
  const tierHoursOf = (tier) => {
    const rows = higher.filter((row) => row.tier === tier);
    if (!rows.length) return 0;
    const capacity = rows.reduce((sum, row) => sum + row.current, 0);
    const total = rows.reduce((sum, row) => sum + row.qty, 0);
    return capacity > 0 ? total / (rateOf(rows[0].id) * capacity) : Infinity;
  };
  const tierHours = ['pi2', 'pi3', 'pi4'].map((tier) => ({ tier, hours: tierHoursOf(tier) })).filter((row) => row.hours > 0);
  const worstTier = tierHours.reduce((worst, row) => (row.hours > worst.hours ? row : worst), tierHours[0]);

  // ---- 跨级：一级和某一级二级以上差得明显时，建议把产能往慢的那边挪 --------------------------
  const p1Hours = Math.max(...p1.map((item) => item.hours ?? Infinity));
  let crossTier = null;
  if (worstTier && worstTier.hours > p1Hours * 1.1 && Number.isFinite(p1Hours)) {
    const factories = Math.ceil(higher.filter((row) => row.tier === worstTier.tier).reduce((sum, row) => sum + Math.max(0, row.qty / (rateOf(row.id) * p1Hours) - row.current), 0));
    crossTier = { direction: 'toFactory', tier: worstTier.tier, hours: [p1Hours, worstTier.hours], factories };
  } else if (worstTier && p1Hours > worstTier.hours * 1.1 && Number.isFinite(worstTier.hours)) {
    const factories = Math.ceil(p1.reduce((sum, item) => sum + Math.max(0, item.qty / (item.rate * worstTier.hours) - item.capacity), 0));
    crossTier = { direction: 'toP1', hours: [p1Hours, worstTier.hours], factories, planets: Math.ceil(factories / average - EPS) };
  }

  // ---- 调整后的完成时间：一级按新安排，二级以上按建议的工厂数 --------------------------------
  const lines = [];
  const pushLine = (productId, count) => {
    const entry = demand.get(productId);
    if (!entry || !(count > 0) || !(entry.out > 0)) return;
    lines.push({ productId, usable: true, count, out: entry.out, timeSec: entry.timeSec });
  };
  for (const [key, productId] of assignment) pushLine(productId, byKey.get(key)?.capacity ?? 0);
  for (const colony of newColonies) pushLine(colony.productId, colony.capacity);
  for (const relocation of relocations) pushLine(relocation.productId, relocation.capacity);
  for (const row of higher) pushLine(row.id, row.suggested);
  const ids = new Set(lines.map((line) => line.productId));
  const cycles = [...demand.values()].reduce((sum, entry) => (entry.inputs.size > 0 && ids.has(entry.id) ? sum + entry.qty / entry.out : sum), 0);
  const simulation = simulateDemand(demand, ids, lines, { scale: cycles > MAX_SIM_CYCLES ? cycles / MAX_SIM_CYCLES : 1 });
  const missing = products.filter((p) => !ids.has(p.id)).map((p) => p.zh);
  const doneTimes = products.filter((p) => ids.has(p.id)).map((p) => simulation.doneAt.get(p.id)).filter((t) => t != null);
  const after = {
    // 全部产物都有产线时的完成时间；仍有没有产线的产物时为 null
    doneAt: !missing.length && doneTimes.length ? Math.max(...doneTimes) : null,
    // 把仍没有产线的产物外购后的完成时间
    doneIfBoughtAt: doneTimes.length ? Math.max(...doneTimes) : null,
    missing,
  };

  return { slots, p1, higher, tierHours, changes, newColonies, relocations, gaps, surplus, keptIdle, crossTier, after, average };
}
