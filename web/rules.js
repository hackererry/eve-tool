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
/** 提炼改装件加成（百分点）：无 / T1 / T2。 */
export const REFINE_RIG_BONUS = { 0: 0, 1: 1, 2: 3 };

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

/** 按前置技能自动调整：前置等级不够时，依赖它的高级技能归零。原地修改并返回 skills。 */
export function applySkillPrerequisites(skills) {
  for (const [key, req] of Object.entries(SKILL_PREREQUISITES)) {
    if ((Number(skills[key]) || 0) > 0 && (Number(skills[req.key]) || 0) < req.level) skills[key] = 0;
  }
  return skills;
}

/** 新建一个满技能（全部 5 级）的角色。 */
export function defaultCharacter(name) {
  return { id: `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name, skills: Object.fromEntries(CHARACTER_SKILLS.map((s) => [s.key, 5])) };
}

/** 规范化角色：技能等级取 0～5 的整数，缺的补 0；前置技能不够时自动把高级技能归零。 */
export function normalizeCharacter(char) {
  const skills = {};
  for (const { key } of CHARACTER_SKILLS) skills[key] = clamp(Math.round(Number(char?.skills?.[key]) || 0), 0, 5);
  applySkillPrerequisites(skills);
  return { id: char?.id ?? null, name: char?.name ?? '', skills };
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

// ---- 市场深度 ---------------------------------------------------------------------

/**
 * 估计买入 / 卖出 qty 个单位的成交单价。
 * 数量不超过该侧挂单总量的 5% 时就是最优价（与 5% 分位价的口径一致）；
 * 再往上，向全部挂单的加权均价线性靠拢，达到挂单总量时就是加权均价（保守估计）。
 * @param {{sell:number|null, buy:number|null, sellVol?:number|null, buyVol?:number|null, sellWavg?:number|null, buyWavg?:number|null}} entry 一个物品的价格
 * @param {'sell'|'buy'} side sell 表示从卖单买，buy 表示卖给买单
 */
export function estimateFill(entry, side, qty) {
  const best = entry?.[side];
  if (best == null) return null;
  const volume = entry?.[side === 'sell' ? 'sellVol' : 'buyVol'];
  const weighted = entry?.[side === 'sell' ? 'sellWavg' : 'buyWavg'];
  if (!(qty > 0) || !(volume > 0) || !(weighted > 0)) return best;
  const share = clamp((qty / volume - 0.05) / 0.95, 0, 1);
  return best + (weighted - best) * share;
}

/** 用于“按买一价抵扣”的估值：取 5% 分位价而不是最高买价，避免被一两单位的高价买单误导。 */
export function robustPrice(entry, side) {
  if (!entry) return null;
  const percentile = side === 'buy' ? entry.buyP95 : entry.sellP5;
  return percentile != null && percentile > 0 ? percentile : (entry[side] ?? null);
}
