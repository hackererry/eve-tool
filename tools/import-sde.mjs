#!/usr/bin/env node
/**
 * 从 CCP 官方 SDE API (https://sde.evetech.net) 下载静态数据表，
 * 精简成本计算工具需要的 data/sde/*.json。
 *
 * 用法:
 *   node tools/import-sde.mjs            # 若本地数据已是最新版本则跳过
 *   node tools/import-sde.mjs --force    # 强制重新导入
 *   node tools/import-sde.mjs --check    # 只检查是否有新版本，不下载
 *
 * 任何文件都以 UTF-8 写入。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { logOutbound } from '../src/outbound.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'data', 'sde');
const SDE_ROOT = 'https://sde.evetech.net';
const TENANT = 'tranquility';
const USER_AGENT = 'eve-indy-calc/0.1 (local industry calculator)';

const log = (msg) => console.log(`[import] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 市场分组路径 -> 物品类别（用于默认取值方式与原材料汇总分组）。顺序即优先级。 */
const MAT = 'Manufacture & Research>Materials';
const MARKET_CLASS_RULES = [
  [`${MAT}>Raw Materials>Standard Ores`, 'ore'],
  [`${MAT}>Raw Materials>Ice Ores`, 'ice_ore'],
  [`${MAT}>Raw Materials>Moon Ores`, 'moon_ore'],
  [`${MAT}>Minerals`, 'mineral'],
  [`${MAT}>Ice Products`, 'ice_product'],
  [`${MAT}>Reaction Materials>Raw Moon Materials`, 'moon_raw'],
  [`${MAT}>Reaction Materials>Processed Moon Materials`, 'moon_processed'],
  [`${MAT}>Reaction Materials>Advanced Moon Materials`, 'moon_advanced'],
  [`${MAT}>Reaction Materials>Polymer Materials`, 'polymer'],
  [`${MAT}>Reaction Materials>Booster Materials`, 'booster_material'],
  [`${MAT}>Reaction Materials>Molecular-Forged Materials`, 'molecular'],
  [`${MAT}>Planetary Materials>Raw Planetary Materials`, 'pi0'],
  [`${MAT}>Planetary Materials>Processed Planetary Materials`, 'pi1'],
  [`${MAT}>Planetary Materials>Refined Planetary Materials`, 'pi2'],
  [`${MAT}>Planetary Materials>Specialized Planetary Materials`, 'pi3'],
  [`${MAT}>Planetary Materials>Advanced Planetary Materials`, 'pi4'],
  [`${MAT}>Gas Clouds Materials`, 'gas'],
  ['Manufacture & Research>Components>Fuel Blocks', 'fuel_block'],
  ['Manufacture & Research>Components', 'component'],
  [`${MAT}>Salvage Materials`, 'salvage'],
  ['Manufacture & Research>Research Equipment>Datacores', 'datacore'],
  ['Manufacture & Research>Research Equipment>Decryptors', 'decryptor'],
  ['Manufacture & Research>Research Equipment>Ancient Relics', 'relic'],
];

const CATEGORY_IDS = { blueprint: 9, structure: 65, planetaryResources: 42, decryptor: 35, skill: 16 };

/** 技能的加成属性。数值都是“每技能等级”的百分点（时间加成为负值）或任务槽数。 */
const SKILL_ATTRS = {
  manufacturingTime: 440, // 制造时间（工业理论）
  allJobTime: 1961, // 所有工业任务时间（高级工业理论）
  reactionTime: 2660, // 反应时间（反应理论）
  copySpeed: 452, // 蓝图拷贝速度（科学原理）
  itemTime: 1982, // 要求该技能的配方的制造时间（各类建造、工程技能）
  manufacturingSlots: 450, // 制造任务槽（大规模生产 / 高级大规模生产）
  reactionSlots: 2661, // 反应任务槽（大规模反应 / 高级大规模反应）
  laboratorySlots: 471, // 科学任务槽（实验室运作 / 高级实验室运作）
};

/** typeDogma 中我们关心的属性 ID。 */
const ATTR = {
  reprocessingSkill: 790,
  asteroidMetaLevel: 2699,
  oreBasicType: 2711,
  inventionProbMult: 1112,
  inventionMeMod: 1113,
  inventionTeMod: 1114,
  inventionRunMod: 1124,
  engMatBonus: 2600,
  engCostBonus: 2601,
  engTimeBonus: 2602,
  rigMatBonus: 2594,
  rigTimeBonus: 2593,
  rigCostBonus: 2595,
  rigReactionMatBonus: 2714,
  rigReactionTimeBonus: 2713,
  reactionTimeMult: 2721,
  refiningYieldBonus: 2722,
};
const RIG_ATTR_RANGE = [2530, 2800];
const STRUCTURE_ATTRS = [ATTR.engMatBonus, ATTR.engCostBonus, ATTR.engTimeBonus, ATTR.reactionTimeMult, ATTR.refiningYieldBonus];
const DECRYPTOR_ATTRS = [ATTR.inventionProbMult, ATTR.inventionMeMod, ATTR.inventionTeMod, ATTR.inventionRunMod];
const ORE_ATTRS = [ATTR.reprocessingSkill, ATTR.asteroidMetaLevel, ATTR.oreBasicType];

async function withRetry(fn, label, tries = 4) {
  let lastErr;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt === tries) break;
      const delay = 1500 * 2 ** (attempt - 1);
      log(`${label} 第 ${attempt} 次失败 (${err.message})，${delay / 1000}s 后重试`);
      await sleep(delay);
    }
  }
  throw lastErr;
}

async function openUrl(url, timeoutMs = 20 * 60 * 1000) {
  const started = Date.now();
  let res;
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, 'Accept-Encoding': 'gzip' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    });
  } catch (err) {
    logOutbound({ method: 'GET', url, error: err?.message ?? String(err), ms: Date.now() - started });
    throw err;
  }
  logOutbound({ method: 'GET', url, status: res.status, ms: Date.now() - started });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res;
}

async function fetchJson(url) {
  return withRetry(async () => (await openUrl(url, 120_000)).json(), url);
}

/**
 * 流式读取 JSONL 表并归约。每次重试都会用全新的累加器，保证重试不产生重复数据。
 */
async function loadTable(name, url, createAcc, reduce) {
  const started = Date.now();
  const result = await withRetry(async () => {
    const acc = createAcc();
    const res = await openUrl(url);
    if (!res.body) throw new Error(`响应没有正文: ${url}`);
    const lines = createInterface({ input: Readable.fromWeb(res.body, { encoding: 'utf8' }), crlfDelay: Infinity });
    let count = 0;
    for await (const line of lines) {
      if (!line) continue;
      reduce(acc, JSON.parse(line), count);
      count++;
    }
    return { acc, count };
  }, name);
  log(`${name}: ${result.count} 行，${((Date.now() - started) / 1000).toFixed(1)}s`);
  return result.acc;
}

const loc = (field, lang) => (field && typeof field === 'object' ? field[lang] ?? field.en ?? '' : String(field ?? ''));
const asInt = (v) => (Number.isInteger(v) ? v : Number(v) || 0);

function writeJson(name, data) {
  writeFileSync(join(OUT_DIR, name), JSON.stringify(data), 'utf8');
}

/**
 * 执行导入。返回 { release, skipped: boolean }。
 * @param {{force?: boolean, checkOnly?: boolean, logger?: (msg: string) => void}} [options]
 */
export async function importSde({ force = false, checkOnly = false, logger = log } = {}) {
  const started = Date.now();
  const tenant = await fetchJson(`${SDE_ROOT}/${TENANT}/`);
  const manifest = await fetchJson(tenant.latestUrl);
  const { release, buildNumber, releaseDate, tables } = manifest;
  logger(`SDE 最新版本: ${release} (build ${buildNumber}, ${releaseDate})`);

  const metaPath = join(OUT_DIR, 'meta.json');
  if (!force && existsSync(metaPath)) {
    let current = null;
    try {
      current = JSON.parse(readFileSync(metaPath, 'utf8'));
    } catch {
      current = null;
    }
    if (current?.release === release) {
      logger('本地数据已是该版本，无需更新（加 --force 可强制重新导入）');
      return { release, skipped: true };
    }
  }
  if (checkOnly) {
    logger('有新版本可用');
    return { release, skipped: true, updateAvailable: true };
  }

  mkdirSync(OUT_DIR, { recursive: true });
  const urlOf = (table) => tables[table]?.jsonl?.url;
  for (const t of ['types', 'blueprints', 'typeMaterials', 'planetSchematics', 'typeDogma', 'industryModifierSources', 'industryTargetFilters', 'groups', 'categories', 'marketGroups', 'mapSolarSystems', 'mapRegions']) {
    if (!urlOf(t)) throw new Error(`SDE 清单中缺少表 ${t}`);
  }

  // ---- 市场分组 / 分组 / 类别 ------------------------------------------------
  const marketGroups = await loadTable('marketGroups', urlOf('marketGroups'), () => ({}), (acc, r) => {
    acc[asInt(r.marketGroupID)] = [loc(r.name, 'en'), loc(r.name, 'zh'), r.parentGroupID == null ? null : asInt(r.parentGroupID)];
  });
  const groups = await loadTable('groups', urlOf('groups'), () => ({}), (acc, r) => {
    acc[asInt(r.groupID)] = [loc(r.name, 'en'), loc(r.name, 'zh'), r.categoryID == null ? null : asInt(r.categoryID)];
  });
  const categories = await loadTable('categories', urlOf('categories'), () => ({}), (acc, r) => {
    acc[asInt(r.categoryID)] = [loc(r.name, 'en'), loc(r.name, 'zh')];
  });
  const filters = await loadTable('industryTargetFilters', urlOf('industryTargetFilters'), () => ({}), (acc, r) => {
    acc[asInt(r.targetFilterID)] = { name: r.name ?? '', categories: r.categoryIDs ?? [], groups: r.groupIDs ?? [] };
  });
  const modifierSources = await loadTable('industryModifierSources', urlOf('industryModifierSources'), () => new Map(), (acc, r) => {
    acc.set(asInt(r.typeID), r);
  });

  const marketPathCache = new Map();
  /** 返回 [路径字符串, 路径上的分组 id 列表(根->叶)] */
  function marketPath(marketGroupId) {
    if (marketPathCache.has(marketGroupId)) return marketPathCache.get(marketGroupId);
    const ids = [];
    let cur = marketGroupId;
    while (cur != null && marketGroups[cur] && ids.length < 16) {
      ids.unshift(cur);
      cur = marketGroups[cur][2];
    }
    const result = [ids.map((id) => marketGroups[id][0]).join('>'), ids];
    marketPathCache.set(marketGroupId, result);
    return result;
  }

  // ---- 蓝图 / 发明 -----------------------------------------------------------
  const referenced = new Set(); // 未发布但仍需保留的 typeID
  const recipes = {};           // bpId -> 制造或反应配方
  const manufacturingByBp = new Map();
  const inventionSources = [];  // T2 蓝图 <- 发明来源

  await loadTable('blueprints', urlOf('blueprints'), () => null, (_, bp) => {
    const bpId = asInt(bp.blueprintTypeID);
    const acts = bp.activities ?? {};
    const maxRuns = asInt(bp.maxProductionLimit);
    const mfg = acts.manufacturing;
    if (mfg?.products?.length) {
      const [product] = mfg.products;
      recipes[bpId] = {
        a: 'manufacturing',
        p: [asInt(product.typeID), asInt(product.quantity)],
        t: asInt(mfg.time),
        m: (mfg.materials ?? []).map((x) => [asInt(x.typeID), asInt(x.quantity)]),
        s: (mfg.skills ?? []).map((x) => [asInt(x.typeID), asInt(x.level)]),
        n: maxRuns,
        // 每个运行周期的蓝图拷贝时间：发明需要消耗 T1 蓝图副本，排程时要算拷贝任务
        c: acts.copying?.time == null ? null : asInt(acts.copying.time),
      };
      manufacturingByBp.set(bpId, recipes[bpId]);
      referenced.add(bpId);
      referenced.add(asInt(product.typeID));
      for (const x of mfg.materials ?? []) referenced.add(asInt(x.typeID));
    }
    const reaction = acts.reaction;
    if (reaction?.products?.length) {
      const [product] = reaction.products;
      const candidate = {
        a: 'reaction',
        p: [asInt(product.typeID), asInt(product.quantity)],
        t: asInt(reaction.time),
        m: (reaction.materials ?? []).map((x) => [asInt(x.typeID), asInt(x.quantity)]),
        s: (reaction.skills ?? []).map((x) => [asInt(x.typeID), asInt(x.level)]),
        n: maxRuns,
      };
      // 反应配方均为 NPC 出售的原图；未上架的属于内部测试数据，稍后按蓝图是否在市场上过滤。
      recipes[`rx:${bpId}`] = { bpId, ...candidate };
      referenced.add(bpId);
      referenced.add(asInt(product.typeID));
      for (const x of reaction.materials ?? []) referenced.add(asInt(x.typeID));
    }
    const inv = acts.invention;
    if (inv?.products?.length) {
      for (const product of inv.products) {
        inventionSources.push({
          t2: asInt(product.typeID),
          from: bpId,
          runs: asInt(product.quantity),
          prob: typeof product.probability === 'number' ? product.probability : null,
          t: asInt(inv.time),
          m: (inv.materials ?? []).map((x) => [asInt(x.typeID), asInt(x.quantity)]),
          s: (inv.skills ?? []).map((x) => [asInt(x.typeID), asInt(x.level)]),
        });
        referenced.add(asInt(product.typeID));
        referenced.add(bpId);
        for (const x of inv.materials ?? []) referenced.add(asInt(x.typeID));
      }
    }
  });

  // ---- 行星配方 ---------------------------------------------------------------
  const pi = {};
  await loadTable('planetSchematics', urlOf('planetSchematics'), () => null, (_, sc) => {
    const inputs = [];
    const outputs = [];
    for (const t of sc.types ?? []) {
      (t.isInput ? inputs : outputs).push([asInt(t.typeID), asInt(t.quantity)]);
      referenced.add(asInt(t.typeID));
    }
    if (outputs.length !== 1) return;
    pi[outputs[0][0]] = { sid: asInt(sc.schematicID), t: asInt(sc.cycleTime), i: inputs, o: outputs[0][1] };
  });

  // ---- dogma（矿石属性、建筑/改装件加成、解码器）-------------------------------
  const modifierTypeIds = new Set(modifierSources.keys());
  const WANTED_ATTRS = [...ORE_ATTRS, ...STRUCTURE_ATTRS, ...DECRYPTOR_ATTRS, ...Object.values(SKILL_ATTRS)];
  const pickAttrs = (attrs, extraRange) => {
    const pick = {};
    for (const a of attrs ?? []) {
      const id = asInt(a.attributeID);
      const inRange = extraRange && id >= extraRange[0] && id <= extraRange[1];
      if (WANTED_ATTRS.includes(id) || inRange) pick[id] = a.value;
    }
    return pick;
  };
  const dogma = await loadTable('typeDogma', urlOf('typeDogma'), () => ({}), (acc, r) => {
    const id = asInt(r.typeID);
    const attrs = r.dogmaAttributes ?? [];
    const isModifierSource = modifierTypeIds.has(id);
    const hasWanted = attrs.some((a) => WANTED_ATTRS.includes(asInt(a.attributeID)));
    if (!isModifierSource && !hasWanted) return;
    const pick = pickAttrs(attrs, isModifierSource ? RIG_ATTR_RANGE : null);
    if (Object.keys(pick).length) acc[id] = pick;
  });

  // ---- 物品 -------------------------------------------------------------------
  const types = {};
  await loadTable('types', urlOf('types'), () => null, (_, r) => {
    const id = asInt(r.typeID);
    const published = !!r.published;
    if (!published && !referenced.has(id) && !modifierTypeIds.has(id) && !dogma[id]) return;
    types[id] = [
      loc(r.name, 'en'),
      loc(r.name, 'zh'),
      r.groupID == null ? null : asInt(r.groupID),
      r.marketGroupID == null ? null : asInt(r.marketGroupID),
      asInt(r.portionSize) || 1,
      // 体积统一用打包后的体积（舰船的 volume 是组装后的体积，打包运输用 packagedVolume）
      typeof r.packagedVolume === 'number' && r.packagedVolume > 0 ? r.packagedVolume : typeof r.volume === 'number' ? r.volume : 0,
      r.metaGroupID == null ? null : asInt(r.metaGroupID),
      asInt(r.techLevel) || 0,
      published,
    ];
  });
  log(`types: 保留 ${Object.keys(types).length} 个物品`);

  const categoryIdOf = (typeId) => {
    const t = types[typeId];
    const g = t && t[2] != null ? groups[t[2]] : null;
    return g ? g[2] : null;
  };
  const groupNameOf = (typeId) => {
    const t = types[typeId];
    const g = t && t[2] != null ? groups[t[2]] : null;
    return g ? g[0] : '';
  };

  // ---- 技能效果 -----------------------------------------------------------------
  // 只保留带有任务槽或时间加成的技能；通用技能（工业理论、反应理论等）的 ID 在 web/rules.js 里写死，
  // 这里主要提供“哪些专业技能对要求它的配方有 1%/级的时间加成”。
  const skills = {};
  for (const [idStr, dg] of Object.entries(dogma)) {
    const id = Number(idStr);
    if (categoryIdOf(id) !== CATEGORY_IDS.skill) continue;
    const t = types[id];
    if (!t) continue;
    const effects = {};
    for (const [key, attr] of Object.entries(SKILL_ATTRS)) if (dg[attr] != null) effects[key] = Number(dg[attr]);
    if (Object.keys(effects).length) skills[id] = { n: t[0], z: t[1], ...effects };
  }
  log(`skills: ${Object.keys(skills).length} 个技能带任务槽或时间加成`);

  function classify(typeId) {
    const t = types[typeId];
    if (!t) return 'other';
    if (categoryIdOf(typeId) === CATEGORY_IDS.planetaryResources) return 'pi0';
    if (categoryIdOf(typeId) === CATEGORY_IDS.blueprint) return 'blueprint';
    const mkg = t[3];
    if (mkg != null && marketGroups[mkg]) {
      const [path] = marketPath(mkg);
      for (const [prefix, cls] of MARKET_CLASS_RULES) {
        if (path === prefix || path.startsWith(`${prefix}>`)) return cls;
      }
    }
    if (t[0].startsWith('Unrefined ')) return 'unrefined';
    return 'other';
  }

  // 过滤掉未上架的反应配方（如内部测试蓝图）
  const blueprintOnMarket = (bpId) => !!(types[bpId] && types[bpId][8] && types[bpId][3] != null);

  // ---- 提炼产物 ---------------------------------------------------------------
  const reprocess = {};
  const oreKinds = { ore: 'ore', ice_ore: 'ice', moon_ore: 'moon' };
  await loadTable('typeMaterials', urlOf('typeMaterials'), () => null, (_, r) => {
    const srcId = asInt(r.typeID);
    const src = types[srcId];
    const materials = (r.materials ?? []).map((x) => [asInt(x.materialTypeID), asInt(x.quantity)]).filter(([, q]) => q > 0);
    if (!src || !materials.length) return;
    const cls = classify(srcId);
    let kind = oreKinds[cls] ?? null;
    if (!kind && src[0].startsWith('Unrefined ')) kind = 'unrefined'; // 未精炼的反应中间物（如“粗糙的铁磁流体”）
    if (!kind) return;
    // 矿石只保留高密度（压缩）版本；未精炼中间物不受此限制
    if (kind !== 'unrefined' && !/^Compressed\b/i.test(src[0]) && !/^(高密度|压缩)/.test(src[1] ?? '')) return;
    const dg = dogma[srcId] ?? {};
    reprocess[srcId] = {
      b: src[4],
      k: kind,
      sk: dg[ATTR.reprocessingSkill] != null ? asInt(dg[ATTR.reprocessingSkill]) : null,
      tier: dg[ATTR.asteroidMetaLevel] != null ? asInt(dg[ATTR.asteroidMetaLevel]) : null,
      basic: dg[ATTR.oreBasicType] != null ? asInt(dg[ATTR.oreBasicType]) : null,
      m: materials,
    };
  });

  // ---- 整理蓝图 ---------------------------------------------------------------
  const blueprintsOut = {};
  for (const [key, rec] of Object.entries(recipes)) {
    const isReaction = key.startsWith('rx:');
    const bpId = isReaction ? rec.bpId : Number(key);
    if (isReaction && !blueprintOnMarket(bpId)) continue;
    const productId = rec.p[0];
    const product = types[productId];
    if (!product) continue;
    blueprintsOut[bpId] = {
      a: rec.a,
      p: rec.p,
      t: rec.t,
      m: rec.m,
      s: rec.s,
      n: rec.n,
      x: product[7], // 产品的科技等级
      b: blueprintOnMarket(bpId) ? 1 : 0, // 原图是否在 NPC 市场（可研究）
      c: rec.c ?? null, // 每个运行周期的蓝图拷贝时间（秒）
    };
  }

  const invention = {};
  for (const inv of inventionSources) {
    if (!types[inv.t2] || !blueprintsOut[inv.t2]) continue;
    const fromMfg = manufacturingByBp.get(inv.from);
    invention[inv.t2] = {
      from: inv.from,
      runs: inv.runs,
      prob: inv.prob,
      t: inv.t,
      m: inv.m,
      s: inv.s,
      // 发明所用 T1 蓝图：制造材料（用于拷贝费用的 EIV）、拷贝时间与单次拷贝的 run 上限（用于排程）
      t1: fromMfg ? { p: fromMfg.p, m: fromMfg.m, c: fromMfg.c, n: fromMfg.n } : null,
    };
  }

  // ---- 建筑 / 改装件 ----------------------------------------------------------
  // 普通改装件：industryModifierSources 只给出“对哪类产品生效”（filterID），
  // 加成数值存放在改装件自身的通用属性上（下表），每个 (活动, 方面) 取对应属性的值。
  const RIG_VALUE_ATTR = {
    material: { industry: ATTR.rigMatBonus, reaction: ATTR.rigReactionMatBonus },
    time: { industry: ATTR.rigTimeBonus, reaction: ATTR.rigReactionTimeBonus },
    cost: { industry: ATTR.rigCostBonus },
  };
  const RIG_TIER_BY_META = { 54: 1, 53: 2 }; // 其它（图克尔/哨站改装件）不参与按等级选择
  const rigs = [];
  const outpostRigs = [];
  const structuresMap = new Map();
  const num = (dg, attr) => (dg && dg[attr] != null ? Number(dg[attr]) : null);
  const activityMap = { manufacturing: 'manufacturing', reaction: 'reaction', invention: 'invention', copying: 'copying', researchMaterial: 'research_material', researchTime: 'research_time' };
  for (const [typeId, src] of modifierSources) {
    const t = types[typeId];
    if (!t) continue;
    const dg = dogma[typeId] ?? {};
    const groupName = groupNameOf(typeId);
    const isRig = /rig/i.test(groupName);
    const catId = categoryIdOf(typeId);
    if (!isRig && catId !== CATEGORY_IDS.structure && catId !== 66) continue; // 只保留建筑与建筑改装件
    const mods = [];
    for (const [activityKey, body] of Object.entries(src)) {
      if (activityKey === 'typeID' || !body) continue;
      const activity = activityMap[activityKey];
      if (!activity) continue;
      for (const aspect of ['material', 'time', 'cost']) {
        for (const mod of body[aspect] ?? []) {
          const attrId = asInt(mod.dogmaAttributeID);
          let value = num(dg, attrId);
          if (value == null && isRig) {
            // 改装件：按 (活动, 方面) 读取自身通用属性
            const family = activity === 'reaction' ? 'reaction' : 'industry';
            value = num(dg, RIG_VALUE_ATTR[aspect]?.[family]);
          }
          if (value == null || value === 0) continue;
          mods.push({ a: activity, x: aspect, v: value, f: mod.filterID == null ? null : asInt(mod.filterID) });
        }
      }
    }
    if (isRig) {
      const isOutpost = /outpost/i.test(groupName);
      const sizeMatch = /\b(M|L|XL)-Set\b/.exec(t[0]);
      const entry = { id: typeId, en: t[0], zh: t[1], tier: RIG_TIER_BY_META[t[6]] ?? 0, scaled: !isOutpost, size: sizeMatch ? sizeMatch[1] : null, mods };
      (isOutpost ? outpostRigs : rigs).push(entry);
    } else if (mods.length) {
      structuresMap.set(typeId, { id: typeId, en: t[0], zh: t[1], mods });
    }
  }
  // 提炼类建筑加成不在 industryModifierSources 中，直接从 dogma 属性读取
  for (const [typeId, dg] of Object.entries(dogma)) {
    const id = Number(typeId);
    const t = types[id];
    if (!t || categoryIdOf(id) !== CATEGORY_IDS.structure) continue;
    const rxTime = num(dg, ATTR.reactionTimeMult);
    const refine = num(dg, ATTR.refiningYieldBonus);
    if (rxTime == null && refine == null) continue;
    if (!structuresMap.has(id)) structuresMap.set(id, { id, en: t[0], zh: t[1], mods: [] });
    const entry = structuresMap.get(id);
    if (rxTime != null) entry.reactionTime = rxTime;
    if (refine != null) entry.refineBonus = refine / 100; // SDE 中为百分点
  }

  // 解码器（发明可选物品）
  const decryptors = [];
  for (const [typeId, dg] of Object.entries(dogma)) {
    const id = Number(typeId);
    const t = types[id];
    if (!t || categoryIdOf(id) !== CATEGORY_IDS.decryptor) continue;
    decryptors.push({
      id,
      en: t[0],
      zh: t[1],
      probMult: num(dg, ATTR.inventionProbMult) ?? 1,
      me: num(dg, ATTR.inventionMeMod) ?? 0,
      te: num(dg, ATTR.inventionTeMod) ?? 0,
      runs: num(dg, ATTR.inventionRunMod) ?? 0,
    });
  }
  decryptors.sort((a, b) => a.id - b.id);

  // ---- 提炼改装件（按名称识别适用矿石种类；加成公式见 engine.js reprocessingYield）
  const refineRigs = [];
  for (const [idStr, t] of Object.entries(types)) {
    const id = Number(idStr);
    if (t[6] !== 54 && t[6] !== 53) continue;
    if (t[3] == null || !marketGroups[t[3]]) continue;
    const [path] = marketPath(t[3]);
    if (!path.includes('Structure Resource Processing Rigs')) continue;
    const family = /Asteroid Ore/i.test(t[0]) ? 'ore' : /Ice/i.test(t[0]) ? 'ice' : /Moon Ore/i.test(t[0]) ? 'moon' : /Reprocessing/i.test(t[0]) ? 'all' : null;
    if (!family || /^OLD\b/.test(t[0])) continue;
    refineRigs.push({ id, en: t[0], zh: t[1], tier: RIG_TIER_BY_META[t[6]], family, size: /\bM-Set\b/.test(t[0]) ? 'M' : 'L' });
  }

  // ---- 星系 / 星域 ------------------------------------------------------------
  const regions = await loadTable('mapRegions', urlOf('mapRegions'), () => ({}), (acc, r) => {
    acc[asInt(r.regionID)] = [loc(r.name, 'en'), loc(r.name, 'zh')];
  });
  const systems = await loadTable('mapSolarSystems', urlOf('mapSolarSystems'), () => [], (acc, r) => {
    // 安等取真实值（例如吉他 0.945913）：新版 SDE 的字段名是 securityStatus，旧版是 security
    const security = typeof r.securityStatus === 'number' ? r.securityStatus : typeof r.security === 'number' ? r.security : null;
    acc.push([asInt(r.solarSystemID), loc(r.name, 'en'), loc(r.name, 'zh'), security, asInt(r.regionID)]);
  });
  systems.sort((a, b) => a[0] - b[0]);

  // ---- 写出 -------------------------------------------------------------------
  const typeOut = {};
  for (const [idStr, t] of Object.entries(types)) {
    typeOut[idStr] = [...t.slice(0, 9), classify(Number(idStr))];
  }
  writeJson('types.json', typeOut);
  writeJson('groups.json', groups);
  writeJson('categories.json', categories);
  writeJson('marketGroups.json', marketGroups);
  writeJson('blueprints.json', blueprintsOut);
  writeJson('invention.json', invention);
  writeJson('pi.json', pi);
  writeJson('reprocess.json', reprocess);
  writeJson('industry.json', { structures: [...structuresMap.values()].sort((a, b) => a.id - b.id), rigs, outpostRigs, filters, decryptors, refineRigs });
  writeJson('skills.json', skills);
  writeJson('regions.json', regions);
  writeJson('systems.json', systems);
  writeJson('meta.json', {
    release,
    buildNumber,
    releaseDate,
    importedAt: new Date().toISOString(),
    source: tenant.latestUrl,
    counts: {
      types: Object.keys(typeOut).length,
      blueprints: Object.keys(blueprintsOut).length,
      invention: Object.keys(invention).length,
      pi: Object.keys(pi).length,
      reprocess: Object.keys(reprocess).length,
      skills: Object.keys(skills).length,
      rigs: rigs.length,
      structures: structuresMap.size,
      systems: systems.length,
    },
  });
  log(`完成: ${release}，用时 ${((Date.now() - started) / 1000).toFixed(1)}s，输出目录 ${OUT_DIR}`);
  return { release, skipped: false };
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const args = new Set(process.argv.slice(2));
  importSde({ force: args.has('--force'), checkOnly: args.has('--check') }).catch((err) => {
    console.error(`[import] 失败: ${err?.stack ?? err}`);
    process.exitCode = 1;
  });
}
