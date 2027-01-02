/**
 * EVE SSO 授权与角色数据手动同步。
 *
 * 只有显式调用 sync() 才会访问角色的技能、资产和行星接口；查看页面只读本地快照。
 * Client Secret 和令牌只保存在服务端数据目录，不通过接口返回。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { logOutbound } from './outbound.mjs';

const SSO = 'https://login.eveonline.com';
const ESI = 'https://esi.evetech.net/latest';
const USER_AGENT = 'eve-indy-calc/0.1 (local industry calculator)';
const TIMEOUT_MS = 20_000;
export const REQUIRED_SCOPES = [
  'esi-access.read_lists.v1',
  'esi-activities.read_character.v1',
  'esi-alliances.read_contacts.v1',
  'esi-assets.read_assets.v1',
  'esi-assets.read_corporation_assets.v1',
  'esi-calendar.read_calendar_events.v1',
  'esi-characters.read_agents_research.v1',
  'esi-characters.read_blueprints.v1',
  'esi-characters.read_contacts.v1',
  'esi-characters.read_corporation_roles.v1',
  'esi-characters.read_fatigue.v1',
  'esi-characters.read_freelance_jobs.v1',
  'esi-characters.read_fw_stats.v1',
  'esi-characters.read_loyalty.v1',
  'esi-characters.read_medals.v1',
  'esi-characters.read_notifications.v1',
  'esi-characters.read_standings.v1',
  'esi-characters.read_titles.v1',
  'esi-clones.read_clones.v1',
  'esi-clones.read_implants.v1',
  'esi-contracts.read_character_contracts.v1',
  'esi-contracts.read_corporation_contracts.v1',
  'esi-corporations.read_blueprints.v1',
  'esi-corporations.read_contacts.v1',
  'esi-corporations.read_container_logs.v1',
  'esi-corporations.read_corporation_membership.v1',
  'esi-corporations.read_divisions.v1',
  'esi-corporations.read_facilities.v1',
  'esi-corporations.read_freelance_jobs.v1',
  'esi-corporations.read_fw_stats.v1',
  'esi-corporations.read_medals.v1',
  'esi-corporations.read_projects.v1',
  'esi-corporations.read_standings.v1',
  'esi-corporations.read_starbases.v1',
  'esi-corporations.read_structures.v1',
  'esi-corporations.read_titles.v1',
  'esi-corporations.track_members.v1',
  'esi-fittings.read_fittings.v1',
  'esi-fleets.read_fleet.v1',
  'esi-industry.read_character_jobs.v1',
  'esi-industry.read_character_mining.v1',
  'esi-industry.read_corporation_jobs.v1',
  'esi-industry.read_corporation_mining.v1',
  'esi-killmails.read_corporation_killmails.v1',
  'esi-killmails.read_killmails.v1',
  'esi-location.read_location.v1',
  'esi-location.read_online.v1',
  'esi-location.read_ship_type.v1',
  'esi-mail.read_mail.v1',
  'esi-markets.read_character_orders.v1',
  'esi-markets.read_corporation_orders.v1',
  'esi-markets.structure_markets.v1',
  'esi-planets.manage_planets.v1',
  'esi-planets.read_customs_offices.v1',
  'esi-search.search_structures.v1',
  'esi-skills.read_skillqueue.v1',
  'esi-skills.read_skills.v1',
  'esi-structures.read_character.v1',
  'esi-structures.read_corporation.v1',
  'esi-universe.read_structures.v1',
  'esi-wallet.read_character_wallet.v1',
  'esi-wallet.read_corporation_wallets.v1',
  'esi.activity.char:read',
  'esi.cosmetic.char:read',
];
const PI_TIERS = ['pi4', 'pi3', 'pi2', 'pi1'];

const readJsonFile = (file) => {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};
const writePrivateJson = (file, data) => {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
};

export class EsiService {
  constructor({ dataDir, sde, planets, fetchImpl = fetch, now = Date.now } = {}) {
    this.dataDir = dataDir;
    this.sde = sde;
    this.planets = planets;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.pending = new Map();
    const envId = process.env.EVE_CLIENT_ID;
    const envSecret = process.env.EVE_CLIENT_SECRET;
    this.config = envId && envSecret ? { clientId: envId, clientSecret: envSecret } : readJsonFile(join(dataDir, 'config.json')) ?? null;
    this.tokens = readJsonFile(join(dataDir, 'tokens.json')) ?? {};
    this.locationNames = readJsonFile(join(dataDir, 'location-names.json')) ?? {};
  }

  configured() {
    return !!(this.config?.clientId && this.config?.clientSecret);
  }

  saveConfig(clientId, clientSecret) {
    const id = String(clientId ?? '').trim();
    const secret = String(clientSecret ?? '').trim();
    if (!id || !secret) throw new Error('Client ID 和 Client Secret 都不能为空');
    if (!existsSync(this.dataDir)) mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    this.config = { clientId: id, clientSecret: secret };
    writePrivateJson(join(this.dataDir, 'config.json'), this.config);
  }

  tokenFile() {
    return join(this.dataDir, 'tokens.json');
  }

  saveTokens() {
    if (!existsSync(this.dataDir)) mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    writePrivateJson(this.tokenFile(), this.tokens);
  }

  snapshotFile(characterId) {
    return join(this.dataDir, 'snapshots', `${Number(characterId)}.json`);
  }

  loadSnapshot(characterId) {
    const id = Number(characterId);
    const raw = readJsonFile(this.snapshotFile(id));
    const token = this.tokens[id];
    return {
      characterId: id,
      name: token?.name ?? raw?.name ?? '',
      sections: { skills: null, assets: null, blueprints: null, planets: null, ...(raw?.sections ?? {}) },
    };
  }

  saveSnapshot(snapshot) {
    const dir = join(this.dataDir, 'snapshots');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    writePrivateJson(this.snapshotFile(snapshot.characterId), snapshot);
  }

  /** 给前端的授权状态：不含任何令牌或 Secret。 */
  status(redirectUri = '') {
    const characters = Object.values(this.tokens).map((token) => {
      const snap = this.loadSnapshot(token.characterId);
      const missingScopes = REQUIRED_SCOPES.filter((scope) => !(token.scopes ?? []).includes(scope));
      return {
        characterId: token.characterId,
        name: token.name,
        scopes: token.scopes ?? [],
        missingScopes,
        needsReauth: !!token.needsReauth || missingScopes.length > 0,
        lastError: token.lastError ?? null,
        sections: Object.fromEntries(Object.entries(snap.sections).map(([key, section]) => [key, section ? { at: section.at ?? null, error: section.error ?? null, hasData: section.data != null } : { at: null, error: null, hasData: false }])),
      };
    });
    return {
      configured: this.configured(),
      redirectUri,
      requiredScopes: [...REQUIRED_SCOPES],
      characters,
    };
  }

  beginLogin(redirectUri) {
    if (!this.configured()) throw new Error('请先填写 EVE 应用的 Client ID 和 Client Secret');
    const state = randomBytes(24).toString('hex');
    this.pending.set(state, { redirectUri, expiresAt: this.now() + 10 * 60_000 });
    const url = new URL(`${SSO}/v2/oauth/authorize`);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('client_id', this.config.clientId);
    url.searchParams.set('scope', REQUIRED_SCOPES.join(' '));
    url.searchParams.set('state', state);
    return { url: url.toString(), state };
  }

  consumeState(state) {
    const entry = this.pending.get(state);
    this.pending.delete(state);
    if (!entry || entry.expiresAt < this.now()) return null;
    return entry;
  }

  authHeader() {
    return `Basic ${Buffer.from(`${this.config.clientId}:${this.config.clientSecret}`).toString('base64')}`;
  }

  async request(url, { token = null, method = 'GET', headers = {}, body = undefined } = {}) {
    const started = Date.now();
    const finalHeaders = { 'User-Agent': USER_AGENT, Accept: 'application/json', ...headers };
    if (token) finalHeaders.Authorization = `Bearer ${token}`;
    let res;
    try {
      res = await this.fetchImpl(url, { method, headers: finalHeaders, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      logOutbound({ method, url, error: err?.message ?? String(err), ms: Date.now() - started });
      throw new Error(err?.message ?? String(err));
    }
    if (!res.ok) {
      logOutbound({ method, url, status: res.status, ms: Date.now() - started });
      throw new Error(`ESI 返回 ${res.status}`);
    }
    logOutbound({ method, url, status: res.status, ms: Date.now() - started });
    let data = null;
    try {
      data = await res.json();
    } catch {
      throw new Error('ESI 返回的内容无法解析');
    }
    const pagesHeader = res.headers?.get?.('x-pages') ?? res.headers?.get?.('X-Pages');
    return { data, pages: Math.max(1, Number(pagesHeader) || 1) };
  }

  async tokenRequest(fields) {
    const body = new URLSearchParams(fields).toString();
    const { data } = await this.request(`${SSO}/v2/oauth/token`, {
      method: 'POST',
      headers: { Authorization: this.authHeader(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!data?.access_token) throw new Error('SSO 没有返回访问令牌');
    return data;
  }

  async verify(accessToken) {
    const { data } = await this.request(`${SSO}/v2/oauth/verify`, { token: accessToken });
    const characterId = Number(data?.CharacterID);
    if (!Number.isSafeInteger(characterId) || !data?.CharacterName) throw new Error('无法确认 SSO 角色身份');
    const scopes = Array.isArray(data.Scopes) ? data.Scopes : typeof data.Scopes === 'string' ? data.Scopes.split(' ') : [];
    return { characterId, name: String(data.CharacterName), scopes };
  }

  /** 授权回调：只换令牌并保存角色身份，不拉技能 / 资产 / 行星。 */
  async completeLogin(code, redirectUri) {
    const token = await this.tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
    const identity = await this.verify(token.access_token);
    this.tokens[identity.characterId] = {
      characterId: identity.characterId,
      name: identity.name,
      scopes: identity.scopes,
      accessToken: token.access_token,
      refreshToken: token.refresh_token ?? null,
      expiresAt: this.now() + Math.max(0, Number(token.expires_in) || 0) * 1000,
      needsReauth: false,
      lastError: null,
    };
    this.saveTokens();
    return identity;
  }

  /** 只在手动同步里调用：令牌快过期时用刷新令牌换新。 */
  async accessTokenFor(characterId) {
    const record = this.tokens[characterId];
    if (!record || record.needsReauth) throw new Error('需要重新授权');
    const missing = REQUIRED_SCOPES.filter((scope) => !(record.scopes ?? []).includes(scope));
    if (missing.length) {
      record.needsReauth = true;
      record.lastError = `缺少权限：${missing.join('、')}`;
      this.saveTokens();
      throw new Error('授权缺少所需权限，请重新授权该角色');
    }
    if (record.accessToken && record.expiresAt > this.now() + 60_000) return record.accessToken;
    if (!record.refreshToken) {
      record.needsReauth = true;
      record.lastError = '没有可用的刷新令牌';
      this.saveTokens();
      throw new Error('授权已失效，请重新授权该角色');
    }
    try {
      const token = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: record.refreshToken });
      record.accessToken = token.access_token;
      if (token.refresh_token) record.refreshToken = token.refresh_token;
      record.expiresAt = this.now() + Math.max(0, Number(token.expires_in) || 0) * 1000;
      record.needsReauth = false;
      record.lastError = null;
      this.saveTokens();
      return record.accessToken;
    } catch (err) {
      record.needsReauth = true;
      record.lastError = `刷新令牌失败：${err.message}`;
      this.saveTokens();
      throw new Error('授权已失效，请重新授权该角色');
    }
  }

  async fetchSkills(characterId, accessToken) {
    const { data } = await this.request(`${ESI}/characters/${characterId}/skills/`, { token: accessToken });
    if (!Array.isArray(data?.skills)) throw new Error('技能数据格式不正确');
    const levels = {};
    const names = {};
    for (const skill of data.skills) {
      const id = Number(skill?.skill_id);
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      const level = Math.max(0, Math.min(5, Math.round(Number(skill.active_skill_level ?? skill.trained_skill_level) || 0)));
      if (level <= 0) continue;
      levels[id] = level;
      const type = this.sde.type(id);
      if (type) names[id] = { en: type[0], zh: type[1] };
    }
    return { levels, names };
  }

  saveLocationNames() {
    writePrivateJson(join(this.dataDir, 'location-names.json'), this.locationNames);
  }

  async stationName(stationId) {
    const key = String(stationId);
    if (this.locationNames[key]) return this.locationNames[key];
    try {
      const { data } = await this.request(`${ESI}/universe/stations/${stationId}/?language=zh`);
      const name = String(data?.name ?? '').trim();
      if (name) {
        this.locationNames[key] = name;
        return name;
      }
    } catch {
      /* 名字取不到时用编号兜底，不影响资产同步 */
    }
    return `空间站 #${stationId}`;
  }

  async structureName(structureId, token) {
    const key = `structure:${structureId}`;
    if (this.locationNames[key]) return this.locationNames[key];
    try {
      const { data } = await this.request(`${ESI}/universe/structures/${structureId}/?language=zh`, { token });
      const name = String(data?.name ?? '').trim();
      if (name) {
        this.locationNames[key] = name;
        return name;
      }
    } catch {
      /* 没有权限或无法访问时用编号兜底 */
    }
    return `建筑 #${structureId}（无权限读取名称）`;
  }

  async describeLocation(asset, byItem, cache, token, stack = new Set()) {
    if (!asset?.locationId) return '未知位置';
    const key = `${asset.locationType || ''}:${asset.locationId}`;
    if (cache.has(key)) return cache.get(key);
    const id = asset.locationId;
    const type = asset.locationType || '';
    let label;
    if (type === 'station') {
      label = await this.stationName(id);
    } else if (type === 'solar_system') {
      const system = this.sde.systemById.get(id);
      label = system ? system[2] || system[1] : `星系 #${id}`;
    } else if (type === 'item' && byItem.has(id) && !stack.has(id)) {
      const parent = byItem.get(id);
      const parentType = this.sde.type(parent.typeId);
      const parentName = parentType ? parentType[1] || parentType[0] : `物品 #${parent.typeId}`;
      const next = new Set(stack);
      next.add(id);
      label = `${parentName}（${await this.describeLocation(parent, byItem, cache, token, next)}）`;
    } else if (type === 'other' || (type === 'item' && id > 90_000_000_000)) {
      label = await this.structureName(id, token);
    } else {
      label = `${type === 'item' ? '物品' : '位置'} #${id}`;
    }
    cache.set(key, label);
    return label;
  }

  async assetHoldings(assets, token) {
    const byItem = new Map(assets.filter((a) => a.itemId).map((a) => [a.itemId, a]));
    const cache = new Map();
    const holdings = new Map();
    for (const asset of assets) {
      const location = await this.describeLocation(asset, byItem, cache, token);
      const key = `${asset.typeId}:${asset.locationId ?? 0}`;
      const entry = holdings.get(key) ?? { typeId: asset.typeId, locationId: asset.locationId ?? null, location, qty: 0 };
      entry.qty += asset.qty;
      holdings.set(key, entry);
    }
    return [...holdings.values()].sort((a, b) => a.typeId - b.typeId || b.qty - a.qty || String(a.location).localeCompare(String(b.location)));
  }

  async fetchAssets(characterId, accessToken) {
    const totals = {};
    const rawAssets = [];
    let pages = 1;
    let page = 1;
    let items = 0;
    do {
      const result = await this.request(`${ESI}/characters/${characterId}/assets/?page=${page}`, { token: accessToken });
      if (!Array.isArray(result.data)) throw new Error('资产数据格式不正确');
      pages = Math.min(200, result.pages);
      for (const asset of result.data) {
        const typeId = Number(asset?.type_id);
        const qty = Number(asset?.quantity);
        if (!Number.isSafeInteger(typeId) || typeId <= 0 || !(qty > 0)) continue;
        totals[typeId] = (totals[typeId] ?? 0) + qty;
        items += qty;
        rawAssets.push({
          itemId: Number(asset?.item_id) || null,
          typeId,
          qty,
          locationId: Number(asset?.location_id) || null,
          locationType: String(asset?.location_type ?? ''),
        });
      }
      page++;
    } while (page <= pages);
    const before = JSON.stringify(this.locationNames);
    const holdings = await this.assetHoldings(rawAssets, accessToken);
    if (JSON.stringify(this.locationNames) !== before) this.saveLocationNames();
    return { totals, pages, items, holdings };
  }

  /** 角色拥有的蓝图：只保留原图及位置，供方案所需蓝图原图核对（副本数量仅作摘要）。 */
  async fetchBlueprints(characterId, accessToken, holdings = []) {
    const originals = [];
    const locations = new Map();
    for (const holding of holdings ?? []) {
      if (holding?.locationId && holding.location) locations.set(Number(holding.locationId), String(holding.location));
    }
    const locationOf = async (locationId) => {
      if (!locationId) return '未知位置';
      if (locations.has(locationId)) return locations.get(locationId);
      const system = this.sde.systemById.get(locationId);
      let label;
      if (system) label = system[2] || system[1];
      else if (locationId >= 60_000_000 && locationId < 64_000_000) label = await this.stationName(locationId);
      else if (locationId >= 1_000_000_000_000) label = await this.structureName(locationId, accessToken);
      else label = `位置 #${locationId}`;
      locations.set(locationId, label);
      return label;
    };
    const copies = [];
    let pages = 1;
    let page = 1;
    do {
      const result = await this.request(`${ESI}/characters/${characterId}/blueprints/?page=${page}`, { token: accessToken });
      if (!Array.isArray(result.data)) throw new Error('蓝图数据格式不正确');
      pages = Math.min(200, result.pages);
      for (const bp of result.data) {
        const typeId = Number(bp?.type_id);
        if (!Number.isSafeInteger(typeId) || typeId <= 0) continue;
        const runs = Number(bp?.runs);
        const quantity = Number(bp?.quantity);
        const locationId = Number(bp?.location_id) || null;
        const entry = {
          typeId,
          itemId: Number(bp?.item_id) || null,
          locationId,
          location: await locationOf(locationId),
          locationFlag: String(bp?.location_flag ?? ''),
          materialEfficiency: Math.max(0, Number(bp?.material_efficiency) || 0),
          timeEfficiency: Math.max(0, Number(bp?.time_efficiency) || 0),
        };
        // ESI：quantity -1 是原图，-2 是拷贝图，正数是未研究过的原图堆叠；runs 只有原图是 -1，拷贝图为剩余 run 数
        const isOriginal = runs === -1 && quantity !== -2;
        if (isOriginal) originals.push(entry);
        else copies.push({ ...entry, runs: Math.max(0, runs) });
      }
      page++;
    } while (page <= pages);
    originals.sort((a, b) => a.typeId - b.typeId || b.materialEfficiency - a.materialEfficiency || b.timeEfficiency - a.timeEfficiency);
    copies.sort((a, b) => a.typeId - b.typeId || b.materialEfficiency - a.materialEfficiency || b.timeEfficiency - a.timeEfficiency || b.runs - a.runs);
    return { format: 2, originals, copies, copyCount: copies.length, pages };
  }

  colonyFromDetail(entry, detail) {
    const pins = Array.isArray(detail?.pins) ? detail.pins : [];
    const products = new Map();
    const factoryCount = new Map(); // 产物 id -> 游戏里跑这个配方的工厂数量
    const extracted = new Set();
    const extractors = []; // 采集器上安装的采集程序
    const positiveId = (value) => {
      const n = Number(value);
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    };
    for (const pin of pins) {
      // 采集器当前安装的程序在 extractor_detail 里（产物、每头每周期数量、周期、采集头）
      const program = pin?.extractor_detail && typeof pin.extractor_detail === 'object' ? pin.extractor_detail : null;
      const extractedId = positiveId(program?.product_type_id) ?? positiveId(pin?.extractor_product_type_id);
      if (extractedId) extracted.add(extractedId);
      if (extractedId && program) {
        const type = this.sde.type(extractedId);
        const cycle = Number(program.cycle_time);
        extractors.push({
          id: extractedId,
          zh: type?.[1] ?? '',
          en: type?.[0] ?? '',
          heads: Array.isArray(program.heads) ? program.heads.length : Array.isArray(pin?.heads) ? pin.heads.length : 0,
          qtyPerCycle: Number(program.qty_per_cycle) || 0,
          // 接口文档没写周期单位：游戏里一个周期至少 5 分钟，小于 60 的值只能是分钟
          cycleTimeSec: Number.isFinite(cycle) && cycle > 0 ? (cycle < 60 ? cycle * 60 : cycle) : 0,
          installedTime: pin?.installed_time ? String(pin.installed_time) : null,
          expiryTime: pin?.expiry_time ? String(pin.expiry_time) : null,
        });
      }
      const schematicId = positiveId(pin?.schematic_id);
      let productId = schematicId ? this.sde.planetaryProductOfSchematic(schematicId) : null;
      if (!productId) productId = positiveId(pin?.product_type_id);
      if (!productId) continue;
      const tier = this.sde.type(productId)?.[9];
      if (!PI_TIERS.includes(tier)) continue;
      products.set(productId, tier);
      if (schematicId) factoryCount.set(productId, (factoryCount.get(productId) ?? 0) + 1);
    }
    const sorted = [...products].map(([id, tier]) => ({ id, tier })).sort((a, b) => PI_TIERS.indexOf(a.tier) - PI_TIERS.indexOf(b.tier) || a.id - b.id);
    const factories = [...factoryCount]
      .map(([id, count]) => ({ id, tier: products.get(id), count }))
      .sort((a, b) => PI_TIERS.indexOf(a.tier) - PI_TIERS.indexOf(b.tier) || a.id - b.id);
    const selected = sorted[0] ?? null;
    const system = this.sde.systemById.get(Number(entry.solar_system_id));
    return {
      planetId: Number(entry.planet_id),
      solarSystemId: Number(entry.solar_system_id),
      system: system ? { id: system[0], en: system[1], zh: system[2], security: system[3] } : { id: Number(entry.solar_system_id), en: '', zh: '', security: null },
      upgradeLevel: Number(entry.upgrade_level) || 0,
      lastUpdate: entry.last_update ?? null,
      numPins: Number(entry.num_pins) || pins.length,
      products: sorted,
      // 游戏里每种产物的工厂数量，以及采集器上的采集程序：估产量用
      factories,
      extractors,
      selectedProductId: selected?.id ?? null,
      selectedTier: selected?.tier ?? null,
      extractedProducts: [...extracted].map((id) => {
        const type = this.sde.type(id);
        return { id, zh: type?.[1] ?? '', en: type?.[0] ?? '' };
      }),
    };
  }

  async fetchPlanets(characterId, accessToken) {
    const { data: list } = await this.request(`${ESI}/characters/${characterId}/planets/`, { token: accessToken });
    if (!Array.isArray(list)) throw new Error('行星殖民地数据格式不正确');
    const colonies = [];
    const systemPlanets = new Map();
    const systems = [...new Set(list.map((c) => Number(c.solar_system_id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
    for (const systemId of systems) {
      const result = await this.planets.systemPlanets(systemId);
      systemPlanets.set(systemId, new Map((result.planets ?? []).map((p) => [p.id, p])));
    }
    for (const entry of list) {
      const planetId = Number(entry?.planet_id);
      const systemId = Number(entry?.solar_system_id);
      if (!Number.isSafeInteger(planetId) || planetId <= 0 || !Number.isSafeInteger(systemId) || systemId <= 0) continue;
      const { data: detail } = await this.request(`${ESI}/characters/${characterId}/planets/${planetId}/`, { token: accessToken });
      const colony = this.colonyFromDetail(entry, detail);
      const planet = systemPlanets.get(systemId)?.get(planetId) ?? null;
      colony.planetName = planet?.name ?? `#${planetId}`;
      colony.planetTypeId = planet?.typeId ?? null;
      colony.planetTypeName = planet?.typeName ?? '';
      colonies.push(colony);
    }
    colonies.sort((a, b) => a.solarSystemId - b.solarSystemId || a.planetId - b.planetId);
    return { colonies };
  }

  setSection(snapshot, key, update) {
    const previous = snapshot.sections[key];
    if (update.ok) {
      snapshot.sections[key] = { at: new Date(this.now()).toISOString(), data: update.data, error: null };
    } else {
      snapshot.sections[key] = { at: previous?.at ?? null, data: previous?.data ?? null, error: update.error };
    }
  }

  /** 手动同步一个角色：技能、资产、蓝图、行星各自保存，某一部分失败不影响其它部分。 */
  async syncCharacter(characterId) {
    const id = Number(characterId);
    const record = this.tokens[id];
    if (!record) throw new Error('没有这个已关联角色');
    let accessToken;
    try {
      accessToken = await this.accessTokenFor(id);
    } catch (err) {
      return { characterId: id, ok: false, error: err.message, sections: {} };
    }
    const snapshot = this.loadSnapshot(id);
    snapshot.name = record.name;
    const results = {};
    const run = async (key, label, fn) => {
      try {
        const data = await fn();
        this.setSection(snapshot, key, { ok: true, data });
        results[key] = { ok: true };
        record.lastError = null;
      } catch (err) {
        this.setSection(snapshot, key, { ok: false, error: err.message });
        results[key] = { ok: false, error: `${label}同步失败：${err.message}` };
        record.lastError = `${label}同步失败：${err.message}`;
      }
    };
    await run('skills', '技能', () => this.fetchSkills(id, accessToken));
    await run('assets', '资产', () => this.fetchAssets(id, accessToken));
    await run('blueprints', '蓝图', () => this.fetchBlueprints(id, accessToken, snapshot.sections.assets?.data?.holdings ?? []));
    await run('planets', '行星', () => this.fetchPlanets(id, accessToken));
    this.saveSnapshot(snapshot);
    this.saveTokens();
    const ok = Object.values(results).every((r) => r.ok);
    return { characterId: id, ok, sections: results, snapshot: this.publicSnapshot(snapshot) };
  }

  publicSnapshot(snapshot) {
    return snapshot;
  }

  async syncAll(ids = null) {
    const list = Array.isArray(ids) && ids.length ? ids.map(Number) : Object.keys(this.tokens).map(Number);
    const results = [];
    for (const id of list) {
      try {
        results.push(await this.syncCharacter(id));
      } catch (err) {
        results.push({ characterId: id, ok: false, error: err.message, sections: {} });
      }
    }
    return results;
  }
}
