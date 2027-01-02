/**
 * SDE 精简数据的内存加载与查询。
 *
 * 数据文件由 tools/import-sde.mjs 生成到 data/sde/，全部为 UTF-8 JSON。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

import { CLASS_LABELS, ENCRYPTION_SKILL_IDS, PI_P0_PLANETS, PI_P4_PLANET_TYPES, PLANETARY_SKILL_ID, SKILL_IDS } from '../web/rules.js';

// 物品类别的中文名称与前端共用一份，避免两边不一致
export { CLASS_LABELS };

const FILES = ['meta', 'types', 'groups', 'categories', 'marketGroups', 'blueprints', 'invention', 'pi', 'reprocess', 'industry', 'skills', 'regions', 'systems'];
const ACTIVITY_NAME = { manufacturing: 'manufacture', reaction: 'reaction' };

/** 是否高密度（压缩）矿石：英文名以 Compressed 开头，中文名以「高密度」或「压缩」开头。 */
const isCompressedOreType = (t) => !!t && (/^Compressed\b/i.test(t[0] ?? '') || /^(高密度|压缩)/.test(t[1] ?? ''));

export class Sde {
  constructor(dir) {
    this.dir = dir;
    this.meta = null;
  }

  get ready() {
    return this.meta != null;
  }

  /** 读取并索引全部数据；可重复调用以热重载。 */
  load() {
    for (const name of FILES) {
      if (!existsSync(join(this.dir, `${name}.json`))) {
        throw new Error(`缺少数据文件 ${name}.json，请先运行 npm run import`);
      }
    }
    this.meta = readJson(join(this.dir, 'meta.json'));
    this.groups = readJson(join(this.dir, 'groups.json'));
    this.categories = readJson(join(this.dir, 'categories.json'));
    this.marketGroups = readJson(join(this.dir, 'marketGroups.json'));
    this.regions = readJson(join(this.dir, 'regions.json'));
    this.systems = readJson(join(this.dir, 'systems.json'));
    this.industry = readJson(join(this.dir, 'industry.json'));
    this.decryptors = this.industry.decryptors ?? [];
    // 技能效果：id -> { n, z, manufacturingTime?, allJobTime?, reactionTime?, copySpeed?, itemTime?, manufacturingSlots?, ... }
    this.skills = new Map(Object.entries(readJson(join(this.dir, 'skills.json'))).map(([id, s]) => [Number(id), s]));
    /** 对“要求该技能”的配方有制造时间加成的技能（各类建造、工程技能）。 */
    this.itemTimeSkills = [...this.skills].filter(([, s]) => s.itemTime != null).map(([id]) => id);

    // types: id -> [en, zh, groupId, marketGroupId, portionSize, volume, metaGroupID, techLevel, published, cls]
    this.types = new Map(Object.entries(readJson(join(this.dir, 'types.json'))).map(([id, t]) => [Number(id), t]));

    this.recipesByProduct = new Map();
    const blueprints = readJson(join(this.dir, 'blueprints.json'));
    const invention = readJson(join(this.dir, 'invention.json'));
    for (const [bpIdStr, bp] of Object.entries(blueprints)) {
      const bpId = Number(bpIdStr);
      const productId = bp.p[0];
      const invent = invention[bpId] ?? null;
      const recipe = {
        k: ACTIVITY_NAME[bp.a] ?? bp.a,
        bp: bpId,
        out: bp.p[1],
        time: bp.t,
        mats: bp.m,
        skills: bp.s,
        maxRuns: bp.n,
        tech: bp.x,
        bpo: bp.b === 1,
        copyTime: bp.c ?? null, // 每个运行周期的蓝图拷贝时间（秒）
      };
      if (invent) {
        recipe.inv = invent;
        recipe.bpcRuns = invent.runs;
      }
      if (!this.recipesByProduct.has(productId)) this.recipesByProduct.set(productId, []);
      this.recipesByProduct.get(productId).push(recipe);
    }

    const pi = readJson(join(this.dir, 'pi.json'));
    /** 行星示意图编号 -> 产物 id。 */
    this.piSchematic = new Map(Object.entries(pi).map(([outId, sc]) => [Number(sc.sid), Number(outId)]));
    for (const [outIdStr, sc] of Object.entries(pi)) {
      const outId = Number(outIdStr);
      const recipe = { k: 'pi', sid: sc.sid, out: sc.o, time: sc.t, mats: sc.i, skills: [], maxRuns: Infinity, tech: 0, bpo: false };
      if (!this.recipesByProduct.has(outId)) this.recipesByProduct.set(outId, []);
      this.recipesByProduct.get(outId).push(recipe);
    }

    // 矿石 / 冰矿 / 卫星矿只保留高密度（压缩）版本；未精炼中间物（unrefined）保留
    this.reprocess = new Map(
      Object.entries(readJson(join(this.dir, 'reprocess.json')))
        .map(([id, r]) => [Number(id), r])
        .filter(([id, r]) => r.k === 'unrefined' || isCompressedOreType(this.types.get(id))),
    );
    this.sourcesOf = new Map();
    for (const [srcId, r] of this.reprocess) {
      for (const [matId] of r.m) {
        if (!this.sourcesOf.has(matId)) this.sourcesOf.set(matId, []);
        this.sourcesOf.get(matId).push(srcId);
      }
    }

    this.systemById = new Map(this.systems.map((s) => [s[0], s]));
    this.buildSearchIndex();
    return this;
  }

  // ---- 基础查询 -----------------------------------------------------------------

  type(id) {
    return this.types.get(Number(id)) ?? null;
  }

  name(id) {
    const t = this.type(id);
    return t ? t[0] : `#${id}`;
  }

  categoryId(id) {
    const t = this.type(id);
    const g = t && t[2] != null ? this.groups[t[2]] : null;
    return g ? g[2] : null;
  }

  /** 是否可在市场上交易（行星原料与蓝图不可） */
  tradable(id) {
    const t = this.type(id);
    return !!(t && t[8] && t[3] != null && t[9] !== 'pi0' && t[9] !== 'blueprint');
  }

  recipesOf(id) {
    return this.recipesByProduct.get(Number(id)) ?? [];
  }

  // ---- 搜索 ---------------------------------------------------------------------

  buildSearchIndex() {
    // 归一化：忽略首尾与连续空白、忽略大小写；再去掉全部空白得到“紧凑”形式，用于忽略空格的匹配
    const norm = (text) => text.trim().replace(/\s+/g, ' ').toLowerCase();
    const squash = (text) => norm(text).replace(/ /g, '');
    const index = [];
    for (const [productId, recipes] of this.recipesByProduct) {
      const t = this.types.get(productId);
      if (!t) continue;
      // 非压缩矿石不在搜索/展示中出现
      if (['ore', 'ice_ore', 'moon_ore'].includes(t[9]) && !isCompressedOreType(t)) continue;
      const en = norm(t[0]);
      const zh = norm(t[1]);
      index.push({
        id: productId,
        en: t[0],
        zh: t[1],
        enLower: en,
        zhLower: zh,
        enSquashed: squash(t[0]),
        zhSquashed: squash(t[1]),
        words: en.split(' '),
        cls: t[9],
        tech: t[7],
        kinds: [...new Set(recipes.map((r) => r.k))],
      });
    }
    index.sort((a, b) => a.enLower.localeCompare(b.enLower));
    this.searchIndex = index;
  }

  /**
   * 按英文或中文名称搜索可生产的产品。不区分大小写和空格（“地精灵II”“Hobgoblin  ii”都能命中）。
   * 越靠前的结果越接近：完全相同 > 开头匹配 > 包含 > 英文单词前缀。
   */
  search(query, limit = 20) {
    const q = query.trim().replace(/\s+/g, ' ').toLowerCase();
    if (!q) return [];
    const qs = q.replace(/ /g, '');
    const starts = (item) => item.enLower.startsWith(q) || item.zhLower.startsWith(q) || item.enSquashed.startsWith(qs) || item.zhSquashed.startsWith(qs);
    const contains = (item) => item.enLower.includes(q) || item.zhLower.includes(q) || item.enSquashed.includes(qs) || item.zhSquashed.includes(qs);
    const scored = [];
    for (const item of this.searchIndex) {
      let score = -1;
      if (item.enLower === q || item.zhLower === q || item.enSquashed === qs || item.zhSquashed === qs) score = 0;
      else if (starts(item)) score = 1;
      else if (contains(item)) score = 2;
      else if (item.words.some((word) => word.startsWith(q))) score = 3; // 英文单词前缀，例如 "after" -> Afterburner
      if (score >= 0) scored.push({ score, item });
    }
    scored.sort((a, b) => a.score - b.score || a.item.enLower.localeCompare(b.item.enLower));
    return scored.slice(0, limit).map(({ item }) => ({ id: item.id, en: item.en, zh: item.zh, cls: item.cls, tech: item.tech, kinds: item.kinds }));
  }

  searchSystems(query, limit = 12) {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const out = [];
    for (const s of this.systems) {
      const en = s[1].toLowerCase();
      const zh = s[2];
      const score = en === q || zh === q ? 0 : en.startsWith(q) || zh.startsWith(q) ? 1 : en.includes(q) || zh.includes(q) ? 2 : -1;
      if (score >= 0) out.push({ score, s });
    }
    out.sort((a, b) => a.score - b.score || b.s[3] - a.s[3] || a.s[1].localeCompare(b.s[1]));
    return out.slice(0, limit).map(({ s }) => ({ id: s[0], en: s[1], zh: s[2], security: s[3], regionId: s[4], region: this.regions[s[4]] ?? null }));
  }

  /** 行星产物目录：P1–P4 的 id、名称、层级，以及按行星类型筛选 / 提示所需的信息。 */
  planetaryCatalog() {
    const order = { pi1: 0, pi2: 1, pi3: 2, pi4: 3 };
    const products = [];
    for (const [id, t] of this.types) {
      if (!(t[9] in order)) continue;
      const tier = t[9];
      let planetTypes = null;
      if (tier === 'pi1') {
        const types = new Set();
        for (const recipe of this.recipesByProduct.get(id) ?? []) {
          if (recipe.k !== 'pi') continue;
          for (const [p0] of recipe.mats ?? []) for (const type of PI_P0_PLANETS[p0] ?? []) types.add(type);
        }
        planetTypes = [...types];
      }
      products.push({
        id,
        en: t[0],
        zh: t[1],
        tier,
        planetTypes,
        recommendedPlanetTypes: tier === 'pi4' ? [...PI_P4_PLANET_TYPES] : null,
      });
    }
    products.sort((a, b) => order[a.tier] - order[b.tier] || a.zh.localeCompare(b.zh, 'zh'));
    return { products };
  }

  /** ESI 技能等级到界面角色技能字段的映射，以及“专业配方技能”平均值的技能范围。 */
  esiSkillMap() {
    const general = { ...SKILL_IDS };
    const encryption = [...ENCRYPTION_SKILL_IDS];
    const exclude = new Set([...Object.values(SKILL_IDS), ...ENCRYPTION_SKILL_IDS, PLANETARY_SKILL_ID]);
    const specialist = new Set();
    for (const recipes of this.recipesByProduct.values()) {
      for (const recipe of recipes) {
        if (recipe.k !== 'manufacture' && recipe.k !== 'reaction') continue;
        for (const [skillId] of recipe.skills ?? []) if (!exclude.has(skillId)) specialist.add(skillId);
      }
    }
    return { general, encryption, specialist: [...specialist], planetary: PLANETARY_SKILL_ID };
  }

  /** 行星示意图对应的产物 id；没有则返回 null。 */
  planetaryProductOfSchematic(schematicId) {
    return this.piSchematic?.get(Number(schematicId)) ?? null;
  }

  // ---- 工艺图 -------------------------------------------------------------------

  /**
   * 计算某个成品可达的全部配方子图：每个出现过的物品带上它的所有获取配方
   * （制造 / 反应 / 行星），以及发明所需的数据核心等。提炼来源见 reprocessTable()。
   */
  closure(productId) {
    const start = this.node(productId);
    if (!start) return null;
    const nodes = {};
    const queue = [productId];
    const seen = new Set(queue);
    while (queue.length) {
      const id = queue.shift();
      const node = this.node(id);
      if (!node) continue;
      nodes[id] = node;
      const push = (matId) => {
        if (!seen.has(matId)) {
          seen.add(matId);
          queue.push(matId);
        }
      };
      for (const recipe of node.recipes) {
        for (const [matId] of recipe.mats) push(matId);
        if (recipe.inv) {
          for (const [matId] of recipe.inv.m) push(matId);
          // 发明所用的 T1 蓝图：其成品、制造材料与拷贝任务都可能在结果里出现
          if (recipe.inv.t1) {
            push(recipe.inv.t1.p[0]);
            for (const [matId] of recipe.inv.t1.m) push(matId);
          }
        }
      }
      // 能提炼出该物品的“未精炼中间物”是另一条获取途径，连同它的反应配方一起纳入
      for (const srcId of this.sourcesOf.get(id) ?? []) {
        if (this.reprocess.get(srcId)?.k === 'unrefined') push(srcId);
      }
    }
    return { product: productId, nodes };
  }

  node(id) {
    const t = this.type(Number(id));
    if (!t) return null;
    const groupId = t[2];
    return {
      id: Number(id),
      en: t[0],
      zh: t[1],
      cls: t[9],
      portion: t[4],
      vol: t[5],
      tech: t[7],
      tradable: this.tradable(id),
      cat: this.categoryId(id),
      grp: groupId,
      recipes: (this.recipesByProduct.get(Number(id)) ?? []).map((r) => ({ ...r })),
    };
  }

  /** 提炼来源表（矿石/冰矿/卫星矿石/未精炼中间物 -> 产物），发给前端缓存。 */
  reprocessTable() {
    const sources = {};
    const entries = {};
    /** 所有可提炼产物的名称：id -> [en, zh]，供前端显示（许多副产物不在成品工艺树里） */
    const names = {};
    for (const [srcId, r] of this.reprocess) {
      const t = this.types.get(srcId);
      // b = 每批单位数（普通矿石 100 / 冰矿 1 / 旧式批量压缩矿石 1 单位代表一批）
      entries[srcId] = { b: r.b, k: r.k, sk: r.sk, tier: r.tier, basic: r.basic, n: t ? t[0] : `#${srcId}`, z: t ? t[1] : '', m: r.m };
      for (const [matId] of r.m) {
        (sources[matId] ??= []).push(srcId);
        if (!names[matId]) {
          const mt = this.types.get(matId);
          if (mt) names[matId] = [mt[0], mt[1]];
        }
      }
    }
    return { sources, entries, names };
  }

  /** 技能效果：带时间加成或任务槽的技能，以及“对要求它的配方有制造时间加成”的技能名单。 */
  skillEffects() {
    return { itemTimeSkills: this.itemTimeSkills, skills: Object.fromEntries(this.skills) };
  }

  typesInfo(ids) {
    const out = {};
    for (const id of ids) {
      const t = this.type(id);
      if (t) out[id] = { id: Number(id), en: t[0], zh: t[1], cls: t[9], tradable: this.tradable(id) };
    }
    return out;
  }
}
