/**
 * 市场数据：贸易枢纽挂单价格、ESI 调整后价格（用于安装费 EIV）、星系成本指数。
 *
 * 价格有两个来源，结果格式一致：
 *  - fuzzwork 聚合接口：一次请求可查上百种物品，速度快，仅支持主要贸易枢纽。
 *  - ESI 原始挂单：官方接口，按物品逐个请求，作为聚合接口失败时的后备。
 *
 * 两种来源都会做“异常挂单过滤”：市场上常有 1 个单位标价接近 0 的钓鱼单，
 * 直接取最低卖价会把东西算成白送。这里同时取“最低价”和“5% 分位价”
 * （从最优一侧累计成交量到 5% 时的价格），最低价明显偏低时改用分位价。
 *
 * 所有数据落盘缓存到 data/cache/，并按上游 Expires 头过期；本地再设最小/最大缓存时长，
 * 避免上游给的过期时间过短（如 1～5 分钟）导致频繁刷新外部接口。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { logOutbound } from './outbound.mjs';

const USER_AGENT = 'eve-indy-calc/0.1 (local industry calculator)';
const FUZZWORK_AGGREGATES = 'https://market.fuzzwork.co.uk/aggregates/';
const ESI = 'https://esi.evetech.net/latest';
const FUZZWORK_CHUNK = 150;
const NO_DATA_TTL_MS = 60 * 60_000;

// 本地缓存时长（毫秒）：上游 Expires 会夹在 [min, max] 之间
/** 市场价格（fuzzwork / ESI 挂单）：至少缓存 30 分钟，最多 6 小时，上游没有 Expires 时按 1 小时 */
const MARKET_PRICE_TTL = { fallback: 60 * 60_000, min: 30 * 60_000, max: 6 * 3_600_000 };
/** ESI 调整后价格（安装费 EIV）：至少 6 小时，最多 7 天，默认 24 小时 */
const ADJUSTED_PRICE_TTL = { fallback: 24 * 3_600_000, min: 6 * 3_600_000, max: 7 * 24 * 3_600_000 };
/** 星系成本指数：至少 30 分钟，最多 24 小时，默认 1 小时 */
const COST_INDEX_TTL = { fallback: 60 * 60_000, min: 30 * 60_000, max: 24 * 3_600_000 };
/**
 * 市场历史（成交历史）按天缓存：成交历史每天才更新一次（ESI 在每天维护后发布前一天的成交），
 * 所以条目一整天有效，只有 ESI 发布了新的一天才整批重拉。
 */
/** 统计窗口：最近这么多个完整天 */
const VOLUME_WINDOW_DAYS = 30;
/** 用三钛合金的成交历史探测 ESI 是否发布了新的一天：每个有市场的星域它每天都有成交 */
const VOLUME_PROBE_TYPE = 34;
/** 探测结果在这段时间内复用，期间打开页面、增删成品都不请求 ESI */
const VOLUME_PROBE_INTERVAL_MS = 15 * 60_000;
/**
 * 整批重拉时有的矿石到了新的一天、有的没到（ESI 各节点发布时间有先后）：
 * 之前天天有成交、这次却没到的矿石，隔这么久再核对一次，最多核对这么多次。
 */
const VOLUME_RECHECK_DELAY_MS = 20 * 60_000;
const VOLUME_RECHECK_LIMIT = 3;
const DAY_MS = 86_400_000;
/** 超过这么多天没再取用过的成交历史条目从缓存文件里删除 */
const VOLUME_KEEP_MS = 7 * DAY_MS;
const COST_ACTIVITIES = ['manufacturing', 'reaction', 'invention', 'copying'];
/** 最低卖价低于 5% 分位价的这个比例时，视为异常挂单。 */
const SELL_JUNK_RATIO = 0.8;
/** 最高买价高于 5% 分位价的这个比例时，视为异常挂单。 */
const BUY_JUNK_RATIO = 1.25;

/** 主要贸易枢纽。systemName 在 SDE 中解析为星系 ID（用于星系成本指数）。 */
export const HUBS = [
  { id: 'jita', name: 'Jita 4-4', zh: '吉他', stationId: 60003760, regionId: 10000002, systemName: 'Jita' },
  { id: 'amarr', name: 'Amarr VIII', zh: '阿玛尔', stationId: 60008494, regionId: 10000043, systemName: 'Amarr' },
  { id: 'dodixie', name: 'Dodixie IX', zh: '多迪希', stationId: 60011866, regionId: 10000032, systemName: 'Dodixie' },
  { id: 'rens', name: 'Rens VI', zh: '伦斯', stationId: 60004588, regionId: 10000030, systemName: 'Rens' },
  { id: 'hek', name: 'Hek VIII', zh: '赫克', stationId: 60005686, regionId: 10000042, systemName: 'Hek' },
];

const num = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
const positive = (v) => {
  const n = num(v);
  return n != null && n > 0 ? n : null;
};

/**
 * 由最优价与 5% 分位价得到可信的价格。
 * @param {number|null} best 该侧最优价（卖单的最低价 / 买单的最高价）
 * @param {number|null} percentile 该侧 5% 分位价
 * @param {number} junkRatio 卖单低于“分位价 × 比例”（比例 < 1）或买单高于“分位价 × 比例”（比例 > 1）时视为异常
 * @returns {{price:number|null, adjusted:boolean}} adjusted 为 true 表示最优价被判定为异常、已改用分位价
 */
export function trustworthyPrice(best, percentile, junkRatio) {
  const p5 = positive(percentile);
  const optimal = positive(best);
  if (optimal == null) return { price: p5, adjusted: p5 != null };
  if (p5 == null) return { price: optimal, adjusted: false };
  const junk = junkRatio < 1 ? optimal < p5 * junkRatio : optimal > p5 * junkRatio;
  return junk ? { price: p5, adjusted: true } : { price: optimal, adjusted: false };
}

/** 从一组挂单计算一侧的价格统计：最优价、5% 分位价、加权均价、总量。orders 已按最优在前排序。 */
function summarizeOrders(orders) {
  const valid = orders.filter((o) => o.price > 0 && o.volume_remain > 0);
  const total = valid.reduce((sum, o) => sum + o.volume_remain, 0);
  let percentile = null;
  let cumulative = 0;
  for (const order of valid) {
    cumulative += order.volume_remain;
    if (percentile == null && cumulative >= total * 0.05) percentile = order.price;
  }
  const weightedAverage = total > 0 ? valid.reduce((sum, o) => sum + o.price * o.volume_remain, 0) / total : null;
  return { best: valid[0]?.price ?? null, percentile: percentile ?? valid[0]?.price ?? null, weightedAverage, volume: total };
}

export async function get(url, { timeout = 60_000, retries = 3 } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const started = Date.now();
    let res;
    try {
      res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, 'Accept-Encoding': 'gzip' }, signal: AbortSignal.timeout(timeout) });
    } catch (err) {
      logOutbound({ method: 'GET', url, error: err?.message ?? String(err), ms: Date.now() - started });
      lastErr = err;
      if (attempt < retries) await new Promise((r) => setTimeout(r, err.cause?.waitMs ?? 800 * 2 ** (attempt - 1)));
      continue;
    }
    logOutbound({ method: 'GET', url, status: res.status, ms: Date.now() - started });
    if (res.status === 404) return res;
    if (res.status === 420) {
      // ESI 限流：等到限流窗口重置后再试
      const reset = Math.min(Number(res.headers.get('x-esi-error-limit-reset')) || 5000, 60_000);
      lastErr = new Error(`HTTP 420 限流，${reset}ms 后重试`, { cause: { waitMs: reset } });
    } else if (!res.ok) {
      lastErr = new Error(`HTTP ${res.status}`);
    } else {
      return res;
    }
    if (attempt < retries) await new Promise((r) => setTimeout(r, lastErr.cause?.waitMs ?? 800 * 2 ** (attempt - 1)));
  }
  throw lastErr;
}

/** 把上游 Expires 头转成过期时间戳，并限制在 [minTtl, maxTtl] 内。 */
function expiryFrom(res, fallbackTtlMs, minTtlMs, maxTtlMs) {
  const base = Date.now();
  const header = Date.parse(res.headers.get('expires') ?? '');
  return Number.isFinite(header) ? Math.min(base + maxTtlMs, Math.max(base + minTtlMs, header)) : base + fallbackTtlMs;
}

export async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 从 fuzzwork 聚合接口取一组物品在指定枢纽空间站的当前挂单数据，每包最多 150 个物品。
 * @returns {Promise<Map<number, {row:object, expiresAt:number}>>} row 为接口返回的原始行（含 sell / buy 统计）
 */
export async function fuzzworkAggregates(hub, ids, { concurrency = 3, delayMs = 0 } = {}) {
  const unique = [...new Set(ids.map(Number).filter(Number.isInteger))];
  const chunks = [];
  for (let i = 0; i < unique.length; i += FUZZWORK_CHUNK) chunks.push(unique.slice(i, i + FUZZWORK_CHUNK));
  const out = new Map();
  await pool(chunks, concurrency, async (chunk) => {
    if (delayMs > 0) await sleep(delayMs);
    const res = await get(`${FUZZWORK_AGGREGATES}?station=${hub.stationId}&types=${chunk.join(',')}`);
    const json = await res.json();
    const expiresAt = expiryFrom(res, MARKET_PRICE_TTL.fallback, MARKET_PRICE_TTL.min, MARKET_PRICE_TTL.max);
    for (const [id, row] of Object.entries(json)) out.set(Number(id), { row, expiresAt });
  });
  return out;
}


/** 成交历史窗口的最后一天：默认昨天；指定的日期更早时按指定的算（当天还没过完，不会取到昨天之后）。 */
function volumeWindowEndMs(endDate, nowMs) {
  const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
  const yesterday = Date.parse(`${todayUtc}T00:00:00Z`) - DAY_MS;
  const wanted = Date.parse(`${endDate}T00:00:00Z`);
  return Number.isFinite(wanted) && wanted < yesterday ? wanted : yesterday;
}

/**
 * 由 ESI 市场历史日线计算最近 7 天 / 30 天的日均成交量，并给出这 30 天每天的成交量（排除今天，缺日计 0）。
 * ESI 要到每天维护之后才发布前一天的成交：调用方应传入该星域已发布的最新一天（见 latestPublishedDate），
 * 否则还没发布的那天会被当成 0 成交，日均量偏低、低成交天数偏多。
 * @param {Array<{date:string, volume:number}>} rows
 * @param {number} nowMs
 * @param {string|null} [endDate] 窗口的最后一天（YYYY-MM-DD）；不传或超过昨天时按昨天算
 * @returns {{avg7:number, avg30:number, lastDate:string|null, days:number[], windowEnd:string}} days 是窗口内每天的成交量，从旧到新
 */
export function dailyVolumeAverages(rows, nowMs = Date.now(), endDate = null) {
  const endMs = volumeWindowEndMs(endDate, nowMs);
  const days = new Array(VOLUME_WINDOW_DAYS).fill(0);
  let lastDate = null;
  // 30 日成交量加权均价（ESI 的 average 是每天的成交量加权均价）
  let priceValue = 0;
  let priceVolume = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (typeof row?.date !== 'string') continue;
    const ms = Date.parse(`${row.date}T00:00:00Z`);
    if (!Number.isFinite(ms)) continue;
    const offset = Math.round((endMs - ms) / DAY_MS);
    const volume = Number(row.volume);
    if (offset >= 0 && offset < VOLUME_WINDOW_DAYS && Number.isFinite(volume) && volume > 0) {
      days[VOLUME_WINDOW_DAYS - 1 - offset] += volume;
      const average = Number(row.average);
      if (Number.isFinite(average) && average > 0) {
        priceValue += average * volume;
        priceVolume += volume;
      }
    }
    if (ms <= endMs && (!lastDate || row.date > lastDate)) lastDate = row.date;
  }
  const mean = (list) => list.reduce((sum, value) => sum + value, 0) / list.length;
  return {
    avg7: mean(days.slice(-7)),
    avg30: mean(days),
    lastDate,
    days,
    windowEnd: new Date(endMs).toISOString().slice(0, 10),
    avgPrice30: priceVolume > 0 ? priceValue / priceVolume : null,
  };
}

/**
 * ESI 已发布的最新一天：日线里不超过昨天的最大日期。没有数据时返回 null。
 * @param {Array<{date:string}>} rows
 * @param {number} nowMs
 */
export function latestPublishedDate(rows, nowMs = Date.now()) {
  const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
  let latest = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (typeof row?.date !== 'string' || row.date >= todayUtc) continue;
    if (!latest || row.date > latest) latest = row.date;
  }
  return latest;
}

export class MarketDataService {
  /** now 返回当前时间戳，默认取系统时间；测试里可以换成可控的时钟 */
  constructor({ cacheDir, now = Date.now } = {}) {
    this.cacheDir = cacheDir;
    this.now = now;
    /** stationId -> Map<typeId, entry>；entry 见 makeEntry() */
    this.pricesByStation = new Map();
    this.inflight = new Map();
    this.adjusted = null;
    this.indices = null;
    this.adjustedInflight = null;
    this.indicesInflight = null;
    /** regionId -> { latestDate, store: Map<typeId, entry> }；latestDate 是该星域成交历史的窗口末尾（ESI 已发布的最新一天），entry 见 volumes() */
    this.volumesByRegion = new Map();
    this.volumeInflight = new Map();
    /** regionId -> { at, date }：最近一次探测的结果与时间 */
    this.volumeProbe = new Map();
    this.volumeProbeInflight = new Map();
  }

  cacheFile(name) {
    return join(this.cacheDir, name);
  }

  readCache(name) {
    const file = this.cacheFile(name);
    if (!existsSync(file)) return null;
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  }

  writeCache(name, data) {
    if (!existsSync(this.cacheDir)) mkdirSync(this.cacheDir, { recursive: true });
    const file = this.cacheFile(name);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), 'utf8');
    renameSync(tmp, file);
  }

  // ---- 挂单价格 -----------------------------------------------------------------

  loadStation(stationId) {
    if (!this.pricesByStation.has(stationId)) {
      const cached = this.readCache(`prices-${stationId}.json`);
      const map = new Map();
      if (cached?.prices) {
        for (const [id, entry] of Object.entries(cached.prices)) map.set(Number(id), entry);
      }
      this.pricesByStation.set(stationId, map);
    }
    return this.pricesByStation.get(stationId);
  }

  /**
   * 取得一组物品在指定枢纽的价格，缺的或过期的会去上游补齐。
   * @returns {Promise<{provider:string, stale:boolean, prices:Record<number, object>, missing:number[]}>}
   */
  async prices(hub, ids, { refresh = false } = {}) {
    const unique = [...new Set(ids.map(Number).filter(Number.isInteger))].sort((a, b) => a - b);
    const key = `${hub.stationId}`;
    // 同一空间站的并发请求合并，避免重复抓取；被等待的那次失败不连累等待者，
    // 等待结束后按自己需要的物品重新判断（自己有缓存就直接用，没缓存再自己拉）
    if (this.inflight.has(key)) await this.inflight.get(key).catch(() => {});
    const store = this.loadStation(hub.stationId);
    const now = Date.now();
    const needed = unique.filter((id) => refresh || !(store.get(id)?.expiresAt > now));
    let provider = 'cache';
    let stale = false;
    if (needed.length) {
      const run = (async () => {
        try {
          const { fetched, provider: name } = await this.fetchPrices(hub, needed);
          provider = name;
          for (const id of needed) {
            if (fetched.has(id)) store.set(id, fetched.get(id));
            // 上游没有这种物品的挂单：记一个空条目，避免每次请求都重复查询
            else store.set(id, { sell: null, buy: null, sellAdjusted: false, buyAdjusted: false, expiresAt: Date.now() + NO_DATA_TTL_MS });
          }
          this.persistStation(hub.stationId, store);
        } catch (err) {
          // 上游不可用：有旧数据就先用旧数据（标记为过期），否则报错
          stale = needed.some((id) => store.has(id));
          if (!stale) throw err;
          provider = 'cache-stale';
        }
      })();
      this.inflight.set(key, run);
      try {
        await run;
      } finally {
        this.inflight.delete(key);
      }
    }
    const prices = {};
    const missing = [];
    for (const id of unique) {
      const entry = store.get(id);
      if (!entry) {
        missing.push(id);
        continue;
      }
      const expired = !(entry.expiresAt > now);
      if (entry.sell == null && entry.buy == null) missing.push(id);
      prices[id] = { sell: entry.sell, buy: entry.buy, sellP5: entry.sellP5, buyP95: entry.buyP95, sellAdjusted: entry.sellAdjusted, buyAdjusted: entry.buyAdjusted, expiresAt: entry.expiresAt, stale: expired };
    }
    return { provider, stale, prices, missing };
  }

  persistStation(stationId, store) {
    const prices = {};
    const now = Date.now();
    for (const [id, entry] of store) {
      // 丢弃超过一天仍没能刷新的条目
      if (entry.expiresAt > now - 86_400_000) prices[id] = entry;
      else store.delete(id);
    }
    this.writeCache(`prices-${stationId}.json`, { stationId, prices });
  }

  // ---- 成交历史（7 / 30 日日均成交量与最近 30 天的每日成交量，按天缓存） ----------------------

  loadVolumes(regionId) {
    if (!this.volumesByRegion.has(regionId)) {
      const cached = this.readCache(`volumes-${regionId}.json`);
      const region = { latestDate: cached?.latestDate ?? null, store: new Map() };
      if (cached?.volumes) {
        for (const [id, entry] of Object.entries(cached.volumes)) region.store.set(Number(id), entry);
      }
      this.volumesByRegion.set(regionId, region);
    }
    return this.volumesByRegion.get(regionId);
  }

  persistVolumes(regionId, region) {
    const volumes = {};
    const now = this.now();
    for (const [id, entry] of region.store) {
      // 超过 7 天没再取用过的条目从缓存文件删除
      if (entry.fetchedAt > now - VOLUME_KEEP_MS) volumes[id] = entry;
      else region.store.delete(id);
    }
    this.writeCache(`volumes-${regionId}.json`, { regionId, latestDate: region.latestDate, volumes });
  }

  /** 一种物品在某星域的成交历史日线；没有任何历史（404）时返回空数组。 */
  async fetchHistoryRows(regionId, typeId) {
    const res = await get(`${ESI}/markets/${regionId}/history/?type_id=${typeId}`, { timeout: 30_000 });
    if (res.status === 404) return [];
    const body = await res.json();
    return Array.isArray(body) ? body : [];
  }

  /**
   * ESI 在某星域已发布的最新一天：用三钛合金的成交历史探测（每个有市场的星域它每天都有成交）。
   * 探测结果在 VOLUME_PROBE_INTERVAL_MS 内复用，同一星域并发的探测合并成一次；force 为 true 时不复用。
   * 探测失败时返回 null：不知道有没有新的一天，调用方沿用缓存。
   */
  probeVolumeDate(regionId, { force = false } = {}) {
    const memo = this.volumeProbe.get(regionId);
    if (!force && memo && this.now() - memo.at < VOLUME_PROBE_INTERVAL_MS) return Promise.resolve(memo.date);
    if (this.volumeProbeInflight.has(regionId)) return this.volumeProbeInflight.get(regionId);
    const run = (async () => {
      let date = null;
      try {
        date = latestPublishedDate(await this.fetchHistoryRows(regionId, VOLUME_PROBE_TYPE), this.now());
      } catch {
        /* 探测失败：沿用缓存，不触发整批重拉 */
      }
      this.volumeProbe.set(regionId, { at: this.now(), date });
      return date;
    })().finally(() => this.volumeProbeInflight.delete(regionId));
    this.volumeProbeInflight.set(regionId, run);
    return run;
  }

  /**
   * 成交历史的缓存条目是否需要重拉。按天缓存：不看过了几小时，只在下列情形才重拉
   *   - 没有最近 30 天的每日成交量（旧格式的条目）；
   *   - 计算时的窗口末尾不是星域当前的窗口末尾（ESI 发布了新的一天，旧数据整批失效）；
   *   - 处于“待核对”状态（见 volumeRecheck）且核对时间已到。
   */
  volumeEntryDue(entry, latestDate, now) {
    if (!entry || !Array.isArray(entry.days) || entry.days.length !== VOLUME_WINDOW_DAYS) return true;
    if (latestDate && entry.windowEnd !== latestDate) return true;
    return entry.rechecks > 0 && entry.recheckAt > 0 && entry.recheckAt <= now;
  }

  /**
   * 整批重拉时有的矿石到了新的一天、有的没到：多半是 ESI 各节点发布时间有先后（同一天里不同请求拿到的最后日期不一样）。
   * 之前天天有成交到窗口末尾、这次却没到的矿石，稍后再核对一次（最多 VOLUME_RECHECK_LIMIT 次），
   * 避免把还没发布的那天当成 0 成交缓存一整天。
   */
  volumeRecheck(prev, stats, latestDate, now) {
    const tradedOnLatestDay = stats.lastDate != null && stats.lastDate === latestDate;
    const liquidBefore = !!prev?.windowEnd && (prev.lastDate === prev.windowEnd || prev.rechecks > 0);
    if (!latestDate || tradedOnLatestDay || !liquidBefore) return { rechecks: 0, recheckAt: 0 };
    const rechecks = Math.min((prev.rechecks ?? 0) + 1, VOLUME_RECHECK_LIMIT);
    return { rechecks, recheckAt: rechecks < VOLUME_RECHECK_LIMIT ? now + VOLUME_RECHECK_DELAY_MS : 0 };
  }

  /**
   * 取得一组物品在某星域最近 7 / 30 天的日均成交量，以及最近 30 天每天的成交量（ESI 市场历史）。
   *
   * 成交历史按天缓存：先用一次探测请求看 ESI 是否发布了新的一天，只有发布了才把失效的条目整批重拉。
   * 探测结果 15 分钟内复用，所以平时打开页面、增删成品都不会请求 ESI；还没缓存的矿石总是会补齐。
   * 缓存条目：{ avg7, avg30, lastDate, days, windowEnd, fetchedAt, rechecks?, recheckAt? }
   *
   * @param {{refresh?:boolean, check?:boolean}} options refresh 不探测、强制重拉全部；check 跳过探测缓存、立即探测
   * @returns {Promise<{volumes:Record<number,{avg7:number,avg30:number,lastDate:string|null,days:number[]|null,windowEnd:string|null,stale:boolean}>, asOf:string|null, missing:number[], stale:boolean}>}
   *   asOf 是该星域成交历史的窗口末尾（ESI 已发布的最新一天）
   */
  async volumes(hub, ids, { refresh = false, check = false } = {}) {
    const regionId = hub.regionId;
    const unique = [...new Set(ids.map(Number).filter(Number.isInteger))].sort((a, b) => a - b);
    const region = this.loadVolumes(regionId);
    // 探测之前先等同一星域正在进行的补齐，避免它拿着旧的窗口末尾算出“全都需要重拉”
    if (this.volumeInflight.has(regionId)) await this.volumeInflight.get(regionId);
    let latest = region.latestDate;
    if (!refresh) {
      const probed = await this.probeVolumeDate(regionId, { force: check });
      if (probed && (!latest || probed > latest)) latest = probed;
    }
    // 探测期间可能有别的请求刚好完成了补齐：再等一次，并采用较新的窗口末尾
    if (this.volumeInflight.has(regionId)) await this.volumeInflight.get(regionId);
    if (region.latestDate && (!latest || region.latestDate > latest)) latest = region.latestDate;
    const needed = unique.filter((id) => refresh || this.volumeEntryDue(region.store.get(id), latest, this.now()));
    let allFailed = false;
    if (needed.length) {
      const run = (async () => {
        let failures = 0;
        const fetched = new Map(); // typeId -> 原始日线
        await pool(needed, 8, async (id) => {
          try {
            fetched.set(id, await this.fetchHistoryRows(regionId, id));
          } catch {
            failures++;
          }
        });
        // 窗口末尾：ESI 已发布的最新一天 = 探测结果与这批日线里不超过昨天的最大日期，只进不退
        const now = this.now();
        for (const rows of fetched.values()) {
          const date = latestPublishedDate(rows, now);
          if (date && (!latest || date > latest)) latest = date;
        }
        for (const [id, rows] of fetched) {
          const stats = dailyVolumeAverages(rows, now, latest);
          region.store.set(id, { ...stats, fetchedAt: now, ...this.volumeRecheck(region.store.get(id), stats, latest, now) });
        }
        if (failures < needed.length) {
          region.latestDate = latest;
          this.persistVolumes(regionId, region);
        }
        return failures === needed.length;
      })();
      this.volumeInflight.set(regionId, run);
      try {
        allFailed = await run;
      } finally {
        this.volumeInflight.delete(regionId);
      }
    }
    const volumes = {};
    const missing = [];
    const now = this.now();
    let stale = allFailed;
    for (const id of unique) {
      const entry = region.store.get(id);
      if (!entry) {
        missing.push(id);
        continue;
      }
      // stale：需要重拉却没拉成，或者还在等核对（这种矿石可能还没拿到新的一天）
      const waiting = entry.rechecks > 0 && entry.recheckAt > 0;
      const staleEntry = this.volumeEntryDue(entry, latest, now) || waiting;
      if (staleEntry) stale = true;
      volumes[id] = {
        avg7: entry.avg7,
        avg30: entry.avg30,
        lastDate: entry.lastDate ?? null,
        days: Array.isArray(entry.days) ? entry.days : null,
        windowEnd: entry.windowEnd ?? null,
        avgPrice30: Number.isFinite(entry.avgPrice30) ? entry.avgPrice30 : null,
        stale: staleEntry,
      };
    }
    return { volumes, asOf: latest ?? null, missing, stale };
  }

  async fetchPrices(hub, ids) {
    const errors = [];
    for (const provider of this.providers(hub)) {
      try {
        return { fetched: await provider.run(ids), provider: provider.name };
      } catch (err) {
        errors.push(`${provider.name}: ${err.message}`);
      }
    }
    throw new Error(errors.join('; ') || '没有可用的价格来源');
  }

  /**
   * 一个物品在某个空间站的价格。
   * sell / buy 是最优价（最低卖价 / 最高买价），sellP5 / buyP95 是 5% 分位价（用于过滤异常挂单与保守估值）。
   * 不保存挂单量等深度数据。
   */
  static makeEntry({ sell, sellP5, buy, buyP95 }, expiresAt) {
    const sellTrust = trustworthyPrice(sell, sellP5, SELL_JUNK_RATIO);
    const buyTrust = trustworthyPrice(buy, buyP95, BUY_JUNK_RATIO);
    if (sellTrust.price == null && buyTrust.price == null) return null;
    return {
      sell: sellTrust.price,
      buy: buyTrust.price,
      sellP5: positive(sellP5),
      buyP95: positive(buyP95),
      sellAdjusted: sellTrust.adjusted,
      buyAdjusted: buyTrust.adjusted,
      expiresAt,
    };
  }

  /** 价格来源，按优先级排列：聚合接口在前，ESI 原始挂单在后。 */
  *providers(hub) {
    yield {
      name: 'fuzzwork',
      run: async (ids) => {
        const results = await fuzzworkAggregates(hub, ids);
        const fetched = new Map();
        for (const [id, { row, expiresAt }] of results) {
          const entry = MarketDataService.makeEntry(
            {
              sell: row.sell?.min,
              sellP5: row.sell?.percentile,
              buy: row.buy?.max,
              buyP95: row.buy?.percentile,
            },
            expiresAt,
          );
          if (entry) fetched.set(id, entry);
        }
        if (!fetched.size && ids.length) throw new Error('聚合接口没有返回任何价格');
        return fetched;
      },
    };

    yield {
      name: 'esi',
      run: async (ids) => {
        const fetched = new Map();
        await pool(ids, 8, async (id) => {
          const entry = await this.fetchEsiOrders(hub, id);
          if (entry) fetched.set(id, entry);
        });
        // ESI 正常返回但没有任何挂单（或空间站内无该物品挂单）是有效结果：返回空 Map，
        // 由上层写入“无数据”缓存，不能当成上游失败，否则每次请求都会重新拉取这些物品。
        return fetched;
      },
    };
  }

  async fetchEsiOrders(hub, typeId) {
    const orders = [];
    let page = 1;
    let pages = 1;
    let expiresAt;
    do {
      const res = await get(`${ESI}/markets/${hub.regionId}/orders/?type_id=${typeId}&page=${page}`, { timeout: 30_000 });
      if (res.status === 404) break;
      const body = await res.json();
      expiresAt ??= expiryFrom(res, MARKET_PRICE_TTL.fallback, MARKET_PRICE_TTL.min, MARKET_PRICE_TTL.max);
      orders.push(...body);
      pages = Number(res.headers.get('x-pages')) || 1;
      page++;
    } while (page <= pages && page <= 50);
    const sells = orders.filter((o) => !o.is_buy_order && o.location_id === hub.stationId).sort((a, b) => a.price - b.price);
    const buys = orders.filter((o) => o.is_buy_order && o.location_id === hub.stationId).sort((a, b) => b.price - a.price);
    const sell = summarizeOrders(sells);
    const buy = summarizeOrders(buys);
    return MarketDataService.makeEntry(
      {
        sell: sell.best,
        sellP5: sell.percentile,
        buy: buy.best,
        buyP95: buy.percentile,
      },
      expiresAt,
    );
  }

  // ---- ESI 调整后价格（安装费基数） ---------------------------------------------

  /** 上一次抓取失败后，至少隔这么久才重试。 */
  static RETRY_DELAY_MS = 60_000;

  async adjustedPrices({ refresh = false } = {}) {
    const now = Date.now();
    if (!refresh && this.adjusted && this.adjusted.expiresAt > now) return this.adjusted;
    if (this.adjusted?.stale && now - (this.adjusted.retryAt ?? 0) < MarketDataService.RETRY_DELAY_MS) return this.adjusted;
    if (!this.adjusted) {
      const cached = this.readCache('adjusted.json');
      if (cached?.data) {
        const expiresAt = Number(cached.expiresAt) || 0;
        this.adjusted = { expiresAt, data: cached.data, stale: !(expiresAt > now) };
      }
    }
    // 磁盘缓存还在有效期内（重启后第一个请求）直接使用，不请求 ESI
    if (!refresh && this.adjusted && this.adjusted.expiresAt > now) return this.adjusted;
    // 并发请求合并成一次
    if (this.adjustedInflight) return this.adjustedInflight;
    const run = (async () => {
      try {
        const res = await get(`${ESI}/markets/prices/`, { timeout: 90_000 });
        const list = await res.json();
        const data = {};
        for (const row of list) if (typeof row.adjusted_price === 'number' && row.adjusted_price > 0) data[row.type_id] = row.adjusted_price;
        this.adjusted = { expiresAt: expiryFrom(res, ADJUSTED_PRICE_TTL.fallback, ADJUSTED_PRICE_TTL.min, ADJUSTED_PRICE_TTL.max), data, stale: false };
        this.writeCache('adjusted.json', this.adjusted);
      } catch (err) {
        if (!this.adjusted?.data) throw err;
        this.adjusted = { ...this.adjusted, stale: true, retryAt: Date.now() };
      }
      return this.adjusted;
    })();
    this.adjustedInflight = run;
    try {
      return await run;
    } finally {
      this.adjustedInflight = null;
    }
  }

  // ---- 星系成本指数 -------------------------------------------------------------

  async costIndices({ refresh = false } = {}) {
    const now = Date.now();
    if (!refresh && this.indices && this.indices.expiresAt > now) return this.indices;
    if (this.indices?.stale && now - (this.indices.retryAt ?? 0) < MarketDataService.RETRY_DELAY_MS) return this.indices;
    if (!this.indices) {
      const cached = this.readCache('cost-indices.json');
      if (cached?.data) {
        const expiresAt = Number(cached.expiresAt) || 0;
        this.indices = { expiresAt, data: cached.data, stale: !(expiresAt > now) };
      }
    }
    if (!refresh && this.indices && this.indices.expiresAt > now) return this.indices;
    if (this.indicesInflight) return this.indicesInflight;
    const run = (async () => {
      try {
        const res = await get(`${ESI}/industry/systems/`, { timeout: 90_000 });
        const list = await res.json();
        const data = {};
        for (const row of list) {
          const entry = {};
          for (const c of row.cost_indices ?? []) entry[c.activity] = c.cost_index;
          data[row.solar_system_id] = entry;
        }
        this.indices = { expiresAt: expiryFrom(res, COST_INDEX_TTL.fallback, COST_INDEX_TTL.min, COST_INDEX_TTL.max), data, stale: false };
        this.writeCache('cost-indices.json', this.indices);
      } catch (err) {
        if (!this.indices?.data) throw err;
        this.indices = { ...this.indices, stale: true, retryAt: Date.now() };
      }
      return this.indices;
    })();
    this.indicesInflight = run;
    try {
      return await run;
    } finally {
      this.indicesInflight = null;
    }
  }

  /** 某星系四类活动的成本指数（未知时为 0）。 */
  async indicesFor(systemId, { refresh = false } = {}) {
    const all = await this.costIndices({ refresh });
    const entry = all.data[systemId] ?? {};
    const indices = {};
    for (const a of COST_ACTIVITIES) indices[a] = typeof entry[a] === 'number' ? entry[a] : 0;
    return { indices, expiresAt: all.expiresAt, stale: !!all.stale };
  }
}
