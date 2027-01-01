/**
 * EVE 工业规则：常量、默认设置与各项公式。
 * 纯函数模块，无 DOM、无 I/O，可在浏览器与 Node 中运行。
 *
 * 公式来源（Tranquility 当前规则）：
 *  - 安装费：EVE Online「Viridian」版本说明 Tax Reforms
 *      TIF = EIV × (星系成本指数 × 加成 + 设施税 + SCC 附加费 + Alpha 税)
 *  - EIV 基数与材料取整：CCP 开发者博客「EVE Industry - All you want to know」(Crius)
 *      · 制造：ME0 基础材料；拷贝：该蓝图制造材料的 2%；发明：产出蓝图可制造数量的材料价值的 2%
 *      · 材料按整个任务向上取整，每个 run 每种材料至少 1 单位
 *  - 提炼：EVE University Wiki「Reprocessing」
 *  - 市场税费：EVE Online 客服文档「Broker Fee and Sales Tax」
 *  - 改装件安等倍率：高安 1.0 / 低安 1.9 / 00 与虫洞 2.1
 */

export const SCC_SURCHARGE = 0.04;
export const ALPHA_CLONE_TAX = 0.0025;
export const NPC_FACILITY_TAX = 0.0025;
/** 行星产物进出口关税的计税单价（ISK/单位），按等级。 */
export const PI_TAXABLE_VALUE = { pi1: 400, pi2: 7200, pi3: 60_000, pi4: 1_200_000 };
/** 行星原料 -> 一级行星产物的转换比（3000 单位原料出 20 单位 P1）。 */
export const P0_PER_P1 = 150;
/**
 * 行星原料（P0）可生产的星球类型，按 P0 的 typeId 列出。
 * 来自 SDE 里各星球采集器的物品名（例如「贫瘠行星水基液体采集器」「温和行星自养生物采集器」）。
 */
export const PI_P0_PLANETS = {
  2267: ['气体行星', '熔岩行星', '等离子行星', '风暴行星', '贫瘠行星'], // 基础金属
  2270: ['贫瘠行星', '等离子行星'], // 贵金属
  2272: ['冰体行星', '熔岩行星', '等离子行星'], // 重金属
  2286: ['海洋行星', '冰体行星'], // 浮游生物群
  2287: ['温和行星', '海洋行星'], // 复杂有机生命体
  2288: ['温和行星', '贫瘠行星', '海洋行星'], // 碳化合物
  2305: ['温和行星'], // 自养生物
  2306: ['熔岩行星', '等离子行星'], // 非立方晶体
  2307: ['熔岩行星'], // 长英矿物岩浆
  2308: ['熔岩行星', '等离子行星', '风暴行星'], // 悬浮等离子
  2309: ['气体行星', '风暴行星'], // 离子溶液
  2310: ['冰体行星', '气体行星', '风暴行星'], // 稀有气体
  2311: ['气体行星'], // 活性气体
  2268: ['温和行星', '贫瘠行星', '海洋行星', '冰体行星', '气体行星', '风暴行星'], // 水基液体
  2073: ['温和行星', '贫瘠行星', '海洋行星', '冰体行星'], // 微生物
};
/** 提炼改装件加成（百分点）：无 / T1 / T2。 */
export const REFINE_RIG_BONUS = { 0: 0, 1: 1, 2: 3 };

/**
 * 行星开发设施的资源占用（来源：EVE University「Planetary buildings」）：
 * 指挥中心升级 V 提供 CPU 25,415 tf / 电网 19,000 MW；
 * 一级用基础工业设施，二、三级用高级工业设施，四级用高科技工业设施（只能建在贫瘠 / 温和行星），
 * 另按每颗星球一座发射台估算。采集器与设施间链路不包含在内。
 */
export const PI_COLONY = {
  commandCenter: { cpu: 25415, power: 19000 },
  facilities: {
    basic: { cpu: 200, power: 800 },
    advanced: { cpu: 500, power: 700 },
    highTech: { cpu: 1100, power: 400 },
    launchpad: { cpu: 3600, power: 700 },
  },
};

/**
 * 按各类设施数量估算需要多少颗星球（约数）。
 * 每颗星球最多 10 座工业设施配 1 座发射台（至少 1 座发射台），CPU 与电网取更紧的一项，迭代到稳定。
 * @param {{basic?:number, advanced?:number, highTech?:number}} counts
 * @returns {{planets:number, cpu:number, power:number, launchpads:number}}
 */
export function planetsForPi({ basic = 0, advanced = 0, highTech = 0 } = {}) {
  const total = Math.max(0, basic + advanced + highTech);
  if (!total) return { planets: 0, cpu: 0, power: 0, launchpads: 0 };
  const cc = PI_COLONY.commandCenter;
  const f = PI_COLONY.facilities;
  const cpuOf = basic * f.basic.cpu + advanced * f.advanced.cpu + highTech * f.highTech.cpu;
  const powerOf = basic * f.basic.power + advanced * f.advanced.power + highTech * f.highTech.power;
  let planets = Math.max(1, Math.ceil(Math.max(cpuOf / cc.cpu, powerOf / cc.power)));
  let launchpads = planets;
  for (let i = 0; i < 30; i++) {
    launchpads = Math.min(planets, Math.max(1, Math.ceil(total / 10)));
    const cpu = cpuOf + launchpads * f.launchpad.cpu;
    const power = powerOf + launchpads * f.launchpad.power;
    const next = Math.max(1, Math.ceil(Math.max(cpu / cc.cpu, power / cc.power) - 1e-9));
    if (next === planets) break;
    planets = next;
  }
  return { planets, cpu: cpuOf + launchpads * f.launchpad.cpu, power: powerOf + launchpads * f.launchpad.power, launchpads };
}

/**
 * 按占比把一个整数分配给若干项（例如把星球总数分给各种一级行星产物）。
 * 占比 = 权重 ÷ 权重总和；先取整数部分，再按小数部分从大到小把余数分完（最大余数法），合计恰好等于 total。
 * 小数部分相同时权重大的优先，再按传入顺序。不保证每项至少 1：占比不足 1 的项可能是 0。
 * @param {number[]} weights 非负权重（全为 0 时平均分）
 * @param {number} total 要分配的总数
 * @returns {number[]}
 */
export function allocateByShare(weights, total = 0) {
  const list = weights ?? [];
  const count = Math.floor(Number(total));
  if (!Number.isFinite(count) || count <= 0) return list.map(() => 0);
  const values = list.map((w) => (Number(w) > 0 ? Number(w) : 0));
  const sum = values.reduce((a, b) => a + b, 0);
  const quotas = values.map((w) => count * (sum > 0 ? w / sum : 1 / list.length));
  const result = quotas.map((q) => Math.floor(q + 1e-9));
  let remainder = count - result.reduce((a, b) => a + b, 0);
  const byFraction = quotas.map((q, i) => ({ i, fraction: q - Math.floor(q), weight: values[i] })).sort((a, b) => b.fraction - a.fraction || b.weight - a.weight || a.i - b.i);
  for (let k = 0; remainder > 0 && k < byFraction.length; k++, remainder--) result[byFraction[k].i] += 1;
  return result;
}

/**
 * 反过来：给定星球数，按各产物的设施工时占比分配设施，使所有产物尽量同时完成，推算各产物的制造时间。
 * 每种产物至少 1 座设施（设施类型为 basic / advanced / highTech）；星球容量估算沿用 planetsForPi（含发射台）。
 * @param {{facility:string, facilityHours:number}[]} items
 * @param {number} planets
 * @returns {{feasible:boolean, minPlanets:number, days:number, facilities:number[], times:number[], counts:{basic:number,advanced:number,highTech:number}, colony:object}}
 */
export function planetaryScheduleForPlanets(items, planets) {
  const list = (items ?? []).filter((x) => x && (x.facilityHours ?? 0) > 0);
  const countOf = (facilities) => {
    const counts = { basic: 0, advanced: 0, highTech: 0 };
    list.forEach((x, i) => {
      if (counts[x.facility] != null) counts[x.facility] += facilities[i];
    });
    return counts;
  };
  if (!list.length) {
    const empty = { basic: 0, advanced: 0, highTech: 0 };
    return { feasible: true, minPlanets: 0, days: 0, facilities: [], times: [], counts: empty, colony: planetsForPi(empty) };
  }
  const p = Math.max(1, Math.floor(Number(planets) || 0));
  const minimum = list.map(() => 1);
  const minCounts = countOf(minimum);
  const minColony = planetsForPi(minCounts);
  if (minColony.planets > p) {
    // 连每种产物 1 座设施都放不下：给出至少需要的星球数
    return { feasible: false, minPlanets: minColony.planets, days: Infinity, facilities: list.map(() => 0), times: list.map(() => Infinity), counts: minCounts, colony: minColony };
  }
  const facilitiesFor = (days) => list.map((x) => Math.max(1, Math.ceil(x.facilityHours / (24 * days) - 1e-9)));
  // 二分找能让设施装进 P 颗星球的最短工期；上界是每种产物 1 座设施时的最长工期
  let lo = 0;
  let hi = Math.max(...list.map((x) => x.facilityHours / 24));
  let best = { facilities: minimum, counts: minCounts, colony: minColony };
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if (!(mid > 0)) break;
    const facilities = facilitiesFor(mid);
    const counts = countOf(facilities);
    const colony = planetsForPi(counts);
    if (colony.planets <= p) {
      best = { facilities, counts, colony };
      hi = mid;
    } else {
      lo = mid;
    }
  }
  const times = list.map((x, i) => x.facilityHours / (24 * best.facilities[i]));
  return { feasible: true, minPlanets: minColony.planets, days: Math.max(...times), facilities: best.facilities, times, counts: best.counts, colony: best.colony };
}

const SECURITY_MULTIPLIER = { hs: 1, ls: 1.9, ns: 2.1 };
/** 提炼公式中的安等系数（仅在安装了改装件时生效）。 */
const REFINE_SECURITY = { hs: 0, ls: 0.06, ns: 0.12 };


export const CLASS_LABELS = {
  mineral: '矿物',
  ore: '普通矿石',
  ice_ore: '冰矿',
  moon_ore: '卫星矿石',
  ice_product: '冰矿产物',
  moon_raw: '卫星原材料',
  moon_processed: '卫星加工材料',
  moon_advanced: '卫星高级材料',
  polymer: '聚合物',
  booster_material: '增效剂反应材料',
  molecular: '分子熔铸材料',
  unrefined: '未精炼中间物',
  pi0: '行星原料',
  pi1: '一级行星产物',
  pi2: '二级行星产物',
  pi3: '三级行星产物',
  pi4: '四级行星产物',
  gas: '气云',
  fuel_block: '燃料块',
  component: '组件',
  salvage: '打捞材料',
  datacore: '数据核心',
  decryptor: '解码器',
  relic: '古文物',
  blueprint: '蓝图',
  other: '其它',
};

/** 提炼家族：同一类原料提炼出的一组产物，在整棵工艺树范围内统一规划用量。 */
export const REFINE_FAMILIES = {
  ore: { label: '普通矿石 → 矿物' },
  ice: { label: '冰矿 → 冰矿产物' },
  moon: { label: '卫星矿石 → 卫星原材料' },
};

// ---- 设施 -----------------------------------------------------------------------

/** SDE 中没有写明的信息：建筑可安装的改装件尺寸。 */
const STRUCTURE_RIG_SIZE = { 35825: 'M', 35826: 'M', 35827: 'L', 35835: 'M', 35836: 'L' };

/** NPC 空间站与无加成建筑作为虚拟设施，与 SDE 中的昇威建筑共用一张设施表。 */
export const VIRTUAL_FACILITIES = {
  npc: { id: 'npc', en: 'NPC Station', zh: 'NPC 空间站', rigSize: null },
  'plain-m': { id: 'plain-m', en: 'Other Medium', zh: '其它中型建筑（无加成）', rigSize: 'M' },
  'plain-l': { id: 'plain-l', en: 'Other Large', zh: '其它大型建筑（无加成）', rigSize: 'L' },
};

/** 各类活动可选的设施（顺序即界面顺序）。 */
export const FACILITY_PRESETS = {
  manufacturing: ['npc', 35825, 35826, 35827],
  reaction: ['plain-m', 'plain-l', 35835, 35836],
  refine: ['npc', 'plain-m', 'plain-l', 35835, 35836],
};

/** 各方面均为 1 的乘数（无加成）。 */
export const neutralMultipliers = () => ({ material: 1, time: 1, cost: 1 });

/**
 * 把 SDE 的建筑列表整理成设施表：id -> { id, en, zh, rigSize, activities, refineBonus }。
 * activities[活动] = { material, time, cost } 均为乘数（1 表示无加成）。
 */
export function buildFacilities(structures) {
  const map = new Map(Object.entries(VIRTUAL_FACILITIES).map(([id, f]) => [id, { ...f, activities: {}, refineBonus: 0 }]));
  for (const s of structures) {
    const entry = map.get(s.id) ?? { id: s.id, zh: s.zh, rigSize: STRUCTURE_RIG_SIZE[s.id] ?? null, activities: {}, refineBonus: 0 };
    entry.en = s.en;
    entry.zh = s.zh;
    entry.rigSize ??= STRUCTURE_RIG_SIZE[s.id] ?? null;
    for (const m of s.mods ?? []) {
      if (m.f != null) continue;
      (entry.activities[m.a] ??= neutralMultipliers())[m.x] = m.v;
    }
    if (s.reactionTime != null) (entry.activities.reaction ??= neutralMultipliers()).time = s.reactionTime;
    if (s.refineBonus != null) entry.refineBonus = s.refineBonus;
    map.set(s.id, entry);
  }
  return map;
}

// ---- 默认设置 -------------------------------------------------------------------

export function defaultSettings() {
  return {
    productId: null,
    qty: 1,
    /** 中间产物默认获取方式：buy 购买 | make 全流程自制 | auto 自动择优 */
    mode: 'buy',
    /** 任务排程是否允许主动拆分到多个任务槽并行（默认 false：按人的操作，每个工序保持连续任务） */
    splitJobs: false,
    /** 排程的操作周期（天）：新任务尽量在周期起点切换，同一槽连续的同任务合并成批次；0 表示不按周期对齐 */
    planCycleDays: 1,
    /** 采购计价：sell 卖一价（立即买到） | buy 买一价（挂单收购） */
    buySide: 'sell',
    /** 成品出售：order 挂单 | instant 立即出售 */
    saleMode: 'order',
    /**
     * 中间产物的任务如何取整：
     *  scaled 按比例折算 —— 需要 0.2 个反应产物就只算 0.2 个的料，不产生余量，单件成本与产量无关；
     *  exact  按整批计算 —— 每道工序至少跑满一个 run，多出来的产物按“余量抵扣”设置处理。
     */
    batchMode: 'scaled',
    /** 未精炼中间物的副产品、提炼盈余、多生产出的产物按买一价抵扣成本 */
    creditByproducts: true,
    creditSurplus: true,
    /** T2 蓝图来源：invent 自行发明（摊销成本） | free 已有蓝图（不计成本） */
    bpcSource: 'invent',
    decryptor: null,
    /** 是否允许自动选用“未精炼中间物”这条少用的精炼路线（默认只在手动指定时使用） */
    allowUnrefined: false,
    blueprint: {
      t1: { me: 10, te: 20 },
      t2: { me: 2, te: 4 },
      other: { me: 2, te: 4 },
    },
    facility: { id: 'npc', rig: 0, security: 'hs', tax: NPC_FACILITY_TAX, alpha: false },
    reaction: { id: 35835, rig: 0, security: 'hs', tax: NPC_FACILITY_TAX, alpha: false },
    refine: { id: 'npc', rig: 0, security: 'hs', tax: 0 },
    /** 三类原料产物的来源：refine 提炼 | buy 购买 | auto 自动择优 */
    refineSource: { ore: 'buy', ice: 'buy', moon: 'buy' },
    /** 指定某种矿物用哪种矿石提炼（typeId -> 矿石 typeId），留空则自动选最便宜的。 */
    oreChoice: {},
    /** 提炼选矿的成交量约束（只在有成交量数据时生效），取值范围与含义见 volumeLimits()。 */
    volumeConstraint: { strictDays: 7, maxDays: 14, lowPercent: 70, lowDays: 20 },
    /** 矿物类产物直接购买时的买单价格比例（%），含义见 mineralBuyRatio()。 */
    mineralPurchase: { ratio: 100 },
    skills: {
      reprocessing: 5,
      reprocessingEfficiency: 5,
      oreProcessing: 5,
      scrapmetal: 5,
      implant: 0,
      reactions: 5,
      industry: 5,
      advancedIndustry: 5,
      specific: 5,
      science: 5,
      encryption: 5,
      accounting: 5,
      brokerRelations: 5,
      factionStanding: 0,
      corpStanding: 0,
    },
    /** 行星原料计价：market 按其一级产物的市价折算 | fixed 固定单价 */
    pi: { p0Mode: 'market', p0Price: 0, taxRate: 0 },
    costIndex: { manufacturing: 0, reaction: 0, invention: 0, copying: 0 },
    scc: SCC_SURCHARGE,
    alphaTax: ALPHA_CLONE_TAX,
  };
}

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * 提炼选矿的成交量约束：settings.volumeConstraint 的四个阈值，取整并限制在可填范围内。
 * 成交历史每天才更新一次，这些阈值决定高密度矿能不能进入提炼方案：
 *   - strictDays：矿石的采购天数（所需数量 ÷ 日均可采购量）必须小于几天，先按它求解；
 *   - maxDays：采购超过几天的矿石直接剔除，strictDays 买不齐时放宽到它；strictDays 大于它时按它算；
 *   - lowPercent：近 30 天里，日成交量低于 30 日均值的百分之多少算低成交；
 *   - lowDays：近 30 天里低成交达到几天的矿石剔除（成交断断续续，均值被个别几天拉高）。
 * 缺失或不合法的值用默认值。
 * @param {object} [settings]
 * @returns {{strictDays:number, maxDays:number, lowPercent:number, lowDays:number}}
 */
export function volumeLimits(settings) {
  const v = settings?.volumeConstraint ?? {};
  const whole = (value, fallback, min, max) => {
    const n = Math.round(Number(value));
    // 缺失或不合法的值用默认值，但同样受范围限制（例如剔除天数设成 5 时，“必须小于”的默认值 7 要按 5 算）
    return clamp(Number.isFinite(n) && n > 0 ? n : fallback, min, max);
  };
  const maxDays = whole(v.maxDays, 14, 1, 60);
  return {
    strictDays: whole(v.strictDays, 7, 1, maxDays),
    maxDays,
    lowPercent: whole(v.lowPercent, 70, 1, 100),
    lowDays: whole(v.lowDays, 20, 1, 30),
  };
}

/**
 * 矿物类产物（矿物 / 冰矿产物 / 卫星原材料）直接购买时的买单价格比例：settings.mineralPurchase.ratio，单位 %。
 * 采购按买一价（挂单收购）计价时，这类产物的购买单价 = 买一价 × 这个比例：
 *   - 100%：在市场挂买单收购，要付挂单的经纪人费用；
 *   - 不到 100%：视为场外直接收购（例如直接从矿工手里收，不经过市场），不付挂单费用；
 *   - 超过 100%：仍是在市场挂买单收购（出价比当前买一价高），要付挂单费用。
 * 取整并限制在 [10, 200]；缺失或不合法时用默认的 100。
 * @param {object} [settings]
 * @returns {number}
 */
export function mineralBuyRatio(settings) {
  const n = Math.round(Number(settings?.mineralPurchase?.ratio));
  return Number.isFinite(n) && n > 0 ? clamp(n, 10, 200) : 100;
}

/** 合并默认设置与用户设置（深合并一层嵌套对象）。 */
export function mergeSettings(base, patch) {
  if (!patch) return structuredCloneSafe(base);
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const baseValue = base[key];
    out[key] = value && typeof value === 'object' && !Array.isArray(value) && baseValue && typeof baseValue === 'object' && !Array.isArray(baseValue) ? { ...baseValue, ...value } : value;
  }
  return out;
}

function structuredCloneSafe(value) {
  return typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value));
}

// ---- 公式 -----------------------------------------------------------------------

export const securityMultiplier = (security) => SECURITY_MULTIPLIER[security] ?? 1;

/** 目标过滤器：按成品的类别或分组判断改装件是否适用。 */
export function filterMatches(filter, target) {
  if (!filter) return true;
  if (!target) return false;
  return (filter.categories ?? []).includes(target.cat) || (filter.groups ?? []).includes(target.grp);
}

/**
 * 作用于某个成品的改装件加成合计（百分比，负数表示减少）。
 * 同一等级下所有适配该成品的改装件都会计入（例如中型建筑同时装材料与时间两件）。
 */
export function rigBonuses(rigs, filters, target, activity, tier, rigSize) {
  const out = { material: 0, time: 0, cost: 0 };
  if (!tier) return out;
  for (const rig of rigs) {
    if (rig.tier !== tier || (rigSize && rig.size && rig.size !== rigSize)) continue;
    for (const mod of rig.mods ?? []) {
      if (mod.a !== activity) continue;
      if (mod.f != null && !filterMatches(filters[mod.f], target)) continue;
      out[mod.x] = (out[mod.x] ?? 0) + mod.v;
    }
  }
  return out;
}

/** 改装件百分比加成 -> 乘数（含安等倍率）。 */
export const rigMultiplier = (bonusPercent, security, scaled = true) => 1 + (bonusPercent / 100) * (scaled ? securityMultiplier(security) : 1);

/**
 * 一个任务里某种材料的实际用量：按整个任务向上取整，且每个 run 至少 1 单位。
 * 对浮点误差做了保护（32000 × 0.9 必须得到 28800 而不是 28801）。
 */
export function materialQuantity(runs, baseQty, materialMultiplier) {
  const exact = runs * baseQty * materialMultiplier;
  const rounded = Math.ceil(exact - Math.max(1e-9, Math.abs(exact) * 1e-12));
  return Math.max(runs, rounded);
}

/** 把总 run 数按单个任务的上限拆分。 */
export function splitRuns(runs, maxPerJob) {
  const limit = Number.isFinite(maxPerJob) && maxPerJob > 0 ? Math.floor(maxPerJob) : Infinity;
  const jobs = [];
  let left = runs;
  while (left > 0) {
    const size = Math.min(left, limit);
    jobs.push(size);
    left -= size;
  }
  return jobs;
}

/** 安装费：EIV × (成本指数 × 加成 + 设施税 + SCC + Alpha 税)。 */
export function jobFee(eiv, costIndex, costMultiplier, taxRate, scc, alphaTax) {
  return eiv * (costIndex * costMultiplier + taxRate + scc + alphaTax);
}

/**
 * 任务时间乘数（只含技能部分）。数值取自 SDE 里各技能的加成属性：
 *  高级工业理论：所有工业任务时间每级 −3%；工业理论：制造时间每级 −4%；反应理论：反应时间每级 −4%；
 *  科学原理：拷贝时间每级 −5%；要求某项专业技能的配方：制造 / 发明时间按该技能每级 −1%
 *  （只有带这种加成的技能才算，旗舰建造、加密技术等没有时间加成；itemTimeSkills 为 null 时视为全部都有）。
 * @param {object} skills 技能等级（角色的，或设置里的）
 * @param {'manufacturing'|'reaction'|'copying'|'invention'} activity
 * @param {Array<[number, number]>} requiredSkills 任务要求的技能及等级
 */
export function jobTimeMultiplier(skills, activity, requiredSkills = [], itemTimeSkills = null) {
  // 高级工业理论需要工业理论 5 级：前置不够时即使传入了等级也不生效
  const advancedIndustry = (skills.industry ?? 0) >= 5 ? (skills.advancedIndustry ?? 0) : 0;
  let multiplier = 1 - 0.03 * advancedIndustry;
  if (activity === 'manufacturing') multiplier *= 1 - 0.04 * (skills.industry ?? 0);
  else if (activity === 'reaction') multiplier *= 1 - 0.04 * (skills.reactions ?? 0);
  else if (activity === 'copying') multiplier *= 1 - 0.05 * (skills.science ?? 0);
  if (activity === 'manufacturing' || activity === 'invention') {
    for (const [skillId, level] of requiredSkills ?? []) {
      if (GENERAL_SKILL_KEY[skillId]) continue; // 通用技能已在上面计算
      if (itemTimeSkills && !itemTimeSkills.includes(skillId)) continue;
      multiplier *= 1 - 0.01 * clamp(level ?? 0, 0, 5);
    }
  }
  return multiplier;
}

/** 不指定角色时的兜底估算：通用技能按设置里的等级，配方所列的专业技能按“专业配方技能”的等级计。 */
export function defaultJobTimeMultiplier(skills, activity, requiredSkills = [], itemTimeSkills = null) {
  const specialist = skills.specific ?? 0;
  const levels = (requiredSkills ?? []).map(([id, level]) => [id, GENERAL_SKILL_KEY[id] ? level : Math.max(level ?? 0, specialist)]);
  return jobTimeMultiplier(skills, activity, levels, itemTimeSkills);
}

// ---- 角色与技能 -------------------------------------------------------------------

/** 通用技能的 typeId：它们对一整类任务全局生效。其它技能只影响“要求该技能”的配方。 */
export const SKILL_IDS = {
  industry: 3380,
  advancedIndustry: 3388,
  massProduction: 3387,
  advancedMassProduction: 24625,
  reactions: 45746,
  massReactions: 45748,
  advancedMassReactions: 45749,
  science: 3402,
  laboratoryOperation: 3406,
  advancedLaboratoryOperation: 24624,
};
/** 各族的加密技术原理：影响发明成功率，没有时间加成。 */
export const ENCRYPTION_SKILL_IDS = [23087, 21790, 23121, 21791, 3408, 52308, 55025];
const GENERAL_SKILL_KEY = Object.fromEntries([...Object.entries(SKILL_IDS).map(([key, id]) => [id, key]), ...ENCRYPTION_SKILL_IDS.map((id) => [id, 'encryption'])]);

/**
 * 角色的技能项：key、名称与效果说明（数值来自 SDE 的技能加成属性）。
 * requires 表示前置技能：前置等级不够时，该技能自动归零、界面上禁用选择。
 */
export const CHARACTER_SKILLS = [
  { key: 'industry', label: '工业理论', effect: '制造时间每级 −4%' },
  { key: 'advancedIndustry', label: '高级工业理论', effect: '所有工业任务时间每级 −3%（需要工业理论 5 级）', requires: { key: 'industry', level: 5 } },
  { key: 'massProduction', label: '批量生产学', effect: '制造任务槽每级 +1' },
  { key: 'advancedMassProduction', label: '高级量产技术', effect: '制造任务槽每级 +1，需要批量生产学 5 级', requires: { key: 'massProduction', level: 5 } },
  { key: 'reactions', label: '反应理论', effect: '反应时间每级 −4%' },
  { key: 'massReactions', label: '大规模反应理论', effect: '反应任务槽每级 +1' },
  { key: 'advancedMassReactions', label: '高级大规模反应理论', effect: '反应任务槽每级 +1，需要大规模反应理论 5 级', requires: { key: 'massReactions', level: 5 } },
  { key: 'science', label: '科学原理', effect: '蓝图拷贝时间每级 −5%' },
  { key: 'laboratoryOperation', label: '实验室运作理论', effect: '科学任务槽每级 +1' },
  { key: 'advancedLaboratoryOperation', label: '高级实验室运作理论', effect: '科学任务槽每级 +1，需要实验室运作理论 5 级', requires: { key: 'laboratoryOperation', level: 5 } },
  { key: 'encryption', label: '加密技术原理', effect: '发明成功率每级提高；做发明至少需要 1 级' },
  { key: 'specialist', label: '专业配方技能', effect: '各建造、工程、数据核心技能的平均等级：配方时间每级 −1%，并决定能否执行要求这些技能的任务' },
];

/** 技能 key -> 前置要求。 */
export const SKILL_PREREQUISITES = Object.fromEntries(CHARACTER_SKILLS.filter((s) => s.requires).map((s) => [s.key, s.requires]));

/**
 * 任务安排里的制造阶段。角色可以勾选自己负责的阶段，未勾选的阶段的任务不会派给该角色。
 * 阶段由任务的类别和物品类型自动判定，见 stageOfTask()。
 */
export const TASK_STAGES = [
  { key: 'reaction1', label: '一级反应', hint: '月矿加工的一级反应产物（如二硼硅、微晶合金）' },
  { key: 'reaction2', label: '二级反应', hint: '二级反应产物（如酚合成物、纳米晶体管）' },
  { key: 't1', label: '一级制造', hint: 'T1 物品与燃料块（如地精灵 I、氢燃料块）' },
  { key: 'component', label: '组件制造', hint: '组件类物品（如 R.A.M.、粒子加速装置）' },
  { key: 't2final', label: 'T2 最终产品制造', hint: 'T2 成品（如地精灵 II）' },
  { key: 'science', label: '科学（蓝图拷贝 / 发明）', hint: '蓝图拷贝与发明任务' },
];
export const TASK_STAGE_KEYS = TASK_STAGES.map((s) => s.key);

/**
 * 任务的制造阶段：
 *  - 蓝图拷贝 / 发明 → science；
 *  - 反应产物为 moon_processed → reaction1，其它反应 → reaction2；
 *  - 物品类别为 component 的制造 → component；
 *  - 配方科技等级为 2 的制造（T2 成品）→ t2final；
 *  - 其余制造（燃料块、T1 物品等）→ t1。
 * @param {{activity?:string, cls?:string, tech?:number}} task
 */
export function stageOfTask({ activity, cls, tech } = {}) {
  if (activity === 'copying' || activity === 'invention') return 'science';
  if (activity === 'reaction') return cls === 'moon_processed' ? 'reaction1' : 'reaction2';
  if (cls === 'component') return 'component';
  if (Number(tech) === 2) return 't2final';
  return 't1';
}

/** 角色是否负责某个阶段；任务没有阶段或角色没有阶段字段（旧数据）时视为不限制。 */
export function characterAllowsStage(char, stage) {
  if (!stage) return true;
  const stages = char?.stages;
  return !Array.isArray(stages) || stages.includes(stage);
}

/** 按前置技能自动调整：前置等级不够时，依赖它的高级技能归零。原地修改并返回 skills。 */
export function applySkillPrerequisites(skills) {
  for (const [key, req] of Object.entries(SKILL_PREREQUISITES)) {
    if ((Number(skills[key]) || 0) > 0 && (Number(skills[req.key]) || 0) < req.level) skills[key] = 0;
  }
  return skills;
}

/** 新建一个满技能（全部 5 级）、负责全部阶段的角色。 */
export function defaultCharacter(name) {
  return {
    id: `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name,
    skills: Object.fromEntries(CHARACTER_SKILLS.map((s) => [s.key, 5])),
    stages: [...TASK_STAGE_KEYS],
  };
}

/**
 * 规范化角色：技能等级取 0～5 的整数，缺的补 0；前置技能不够时自动把高级技能归零。
 * stages 只保留合法阶段并按固定顺序排列；旧角色没有 stages 字段时默认负责全部阶段（显式空数组保留为空）。
 */
export function normalizeCharacter(char) {
  const skills = {};
  for (const { key } of CHARACTER_SKILLS) skills[key] = clamp(Math.round(Number(char?.skills?.[key]) || 0), 0, 5);
  applySkillPrerequisites(skills);
  const stages = Array.isArray(char?.stages) ? TASK_STAGE_KEYS.filter((key) => char.stages.includes(key)) : [...TASK_STAGE_KEYS];
  return { id: char?.id ?? null, name: char?.name ?? '', skills, stages };
}

/** 角色的任务槽数。基础 1 个；高级技能有前置要求，没学到前置时不算。 */
export function characterSlots(char) {
  const s = char.skills;
  return {
    manufacturing: 1 + s.massProduction + (s.massProduction >= 5 ? s.advancedMassProduction : 0),
    reaction: 1 + s.massReactions + (s.massReactions >= 5 ? s.advancedMassReactions : 0),
    science: 1 + s.laboratoryOperation + (s.laboratoryOperation >= 5 ? s.advancedLaboratoryOperation : 0),
  };
}

/** 角色在某项技能上的等级：通用技能各有对应的等级，其余技能都按“专业配方技能”计。 */
export function characterLevel(char, skillId) {
  const key = GENERAL_SKILL_KEY[skillId];
  return key ? char.skills[key] : char.skills.specialist;
}

/** 角色是否满足一个任务的全部技能要求。 */
export function characterMeets(char, requiredSkills = []) {
  return (requiredSkills ?? []).every(([skillId, level]) => characterLevel(char, skillId) >= (level ?? 0));
}

/** 角色做发明的成功率所用的技能：两门数据核心技能按“专业配方技能”计。 */
export function inventorSkills(char) {
  return { science: char.skills.specialist, encryption: char.skills.encryption };
}

/** 某项任务占用哪一类任务槽。 */
export const SLOT_POOL = { manufacturing: 'manufacturing', reaction: 'reaction', copying: 'science', invention: 'science' };

/**
 * 提炼产出比例（0~1）。EVE University Wiki「Reprocessing」的昇威建筑公式：
 *   (50 + 改装件)(1 + 安等)(1 + 建筑)(1 + 0.03×提炼学)(1 + 0.02×提炼效率)(1 + 0.02×矿石处理)(1 + 植入体)
 * 安等系数只对“50 + 改装件”这一项生效，且只在装了改装件时才有；NPC 空间站没有改装件与建筑加成。
 */
export function reprocessingYield({ facility, rig = 0, security = 'hs' }, skills) {
  const rigBonus = rig && facility.rigSize ? REFINE_RIG_BONUS[rig] : null;
  const base = rigBonus == null ? 0.5 : ((50 + rigBonus) * (1 + REFINE_SECURITY[security])) / 100;
  return clamp(base * (1 + (facility.refineBonus ?? 0)) * (1 + 0.03 * skills.reprocessing) * (1 + 0.02 * skills.reprocessingEfficiency) * (1 + 0.02 * skills.oreProcessing) * (1 + skills.implant), 0, 1);
}

/** 未精炼反应中间物的提炼比例：按废金属处理，只受碎铁处理技能影响。 */
export function scrapYield(skills) {
  return 0.5 * (1 + 0.02 * skills.scrapmetal);
}

/** 交易税：基础 7.5%，会计学每级降低 11%（相对值），V 级为 3.375%。 */
export const salesTaxRate = (skills) => 0.075 * (1 - 0.11 * skills.accounting);

/** 经纪人费用：3% − 0.3%×经纪人关系学 − 0.03%×势力声望 − 0.02%×军团声望，最低 1%。 */
export const brokerFeeRate = (skills) => Math.max(0.01, 0.03 - 0.003 * skills.brokerRelations - 0.0003 * skills.factionStanding - 0.0002 * skills.corpStanding);

/** 发明成功率：基础概率 × (1 + (科学1 + 科学2)/30 + 加密技术/40) × 解码器倍率。 */
export function inventionProbability(baseProbability, skills, decryptor = null) {
  if (!(baseProbability > 0)) return 0;
  return clamp(baseProbability * (1 + (2 * skills.science) / 30 + skills.encryption / 40) * (decryptor?.probMult ?? 1), 0, 1);
}

// ---- 价格可信度 -------------------------------------------------------------------

/** 用于“按买一价抵扣”的估值：取 5% 分位价而不是最高买价，避免被一两单位的高价买单误导。 */
export function robustPrice(entry, side) {
  if (!entry) return null;
  const percentile = side === 'buy' ? entry.buyP95 : entry.sellP5;
  return percentile != null && percentile > 0 ? percentile : (entry[side] ?? null);
}
