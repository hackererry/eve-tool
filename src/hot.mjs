/**
 * Jita 热门成品：按近 7 / 30 天日均成交量排行的可制造物品榜单。
 *
 * 数据来源与口径：
 *  - 榜单排序只看真实成交量：对全部可交易的可制造物品逐个查询 CCP ESI 市场历史接口，
 *    计算近 7 / 30 个自然日（不含今天）的平均日成交量。官方历史只有星域粒度，
 *    这里用 Jita 4-4 所在的 The Forge 星域（10000002）作为 Jita 的近似。
 *  - Jita 4-4 站内当前买单量来自 ESI 挂单接口，只统计空间站 60003760 的买单，
 *    并剔除价格异常的挂单（相对买单价格中位数低于 0.8 倍或高于 1.25 倍，例如 0.01 ISK 钓鱼单）。
 *  - 站内卖一价与卖单量来自 fuzzwork 聚合接口，仅作参考展示，不参与筛选或排序。
 *  - 结果缓存到 data/cache/hot-products.json；页面只读取已缓存的数据，不会自动触发拉取，
 *    由用户点击「同步数据」调用 POST /api/hot-products/sync 在后台手动同步；
 *    同一时间只允许一个同步任务运行。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fuzzworkAggregates, get, pool } from './prices.mjs';

const ESI_BASE = 'https://esi.evetech.net/latest/markets';
export const REGION_ID = 10000002; // The Forge
export const REGION_NAME = 'The Forge';
export const STATION_ID = 60003760; // Jita 4-4
export const STATION_NAME = 'Jita 4-4';
const JITA_HUB = { id: 'jita', name: STATION_NAME, stationId: STATION_ID };
const CACHE_FILE = 'hot-products.json';
export const CACHE_VERSION = 3;
const WINDOW_SHORT = 7;
const WINDOW_LONG = 30;
const HISTORY_CONCURRENCY = 12;
const MAX_ORDER_PAGES = 50;
const DAY_MS = 86_400_000;
/** 买单价格相对稳健价的合理区间：低于 0.8 倍或高于 1.25 倍视为异常挂单 */
export const BUY_LOW_RATIO = 0.8;
export const BUY_HIGH_RATIO = 1.25;

const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * 由 ESI 市场历史日线计算最近 days 个自然日（不含今天）的平均日成交量与成交量加权均价。
 * 没有成交的日子按 0 计入分母；窗口内没有任何成交时 avg 为 0、avgPrice 为 null。
 * @param {Array<{date:string, volume:number, average:number}>} rows
 * @param {string} todayUtc 今天的 UTC 日期，如 2026-12-28
 * @returns {{avg:number, avgPrice:number|null, volume:number}}
 */
export function dailyAverages(rows, todayUtc, days) {
  const endMs = Date.parse(`${todayUtc}T00:00:00Z`) - DAY_MS;
  const startMs = endMs - (days - 1) * DAY_MS;
  const start = utcDate(startMs);
  const end = utcDate(endMs);
  let volume = 0;
  let value = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (typeof row?.date !== 'string' || row.date < start || row.date > end) continue;
    const v = Number(row.volume);
    if (!Number.isFinite(v) || v <= 0) continue;
    volume += v;
    const price = Number(row.average);
    if (Number.isFinite(price) && price > 0) value += price * v;
  }
  return { avg: volume / days, avgPrice: volume > 0 ? value / volume : null, volume };
}

/**
 * 从一堆买单中剔除价格异常的挂单（0.01 ISK 钓鱼单、远低于市价的低价单、极端高价单）。
 * 以所有买单价格的**中位数**作为稳健基准价（按笔数取中位，不用成交量加权，
 * 因为一笔数量巨大的 0.01 ISK 钓鱼单会把成交量分位价拉偏），
 * 只保留基准价 × lowRatio ～ × highRatio 之间的买单。
 * @param {Array<{price:number|string, volume_remain:number|string}>} orders
 * @returns {{volume:number, orderCount:number}}
 */
export function filterAbnormalOrders(orders, { lowRatio = BUY_LOW_RATIO, highRatio = BUY_HIGH_RATIO } = {}) {
  const valid = (Array.isArray(orders) ? orders : [])
    .map((o) => ({ price: Number(o?.price), volume: Number(o?.volume_remain) }))
    .filter((o) => Number.isFinite(o.price) && o.price > 0 && Number.isFinite(o.volume) && o.volume > 0)
    .sort((a, b) => b.price - a.price);
  if (!valid.length) return { volume: 0, orderCount: 0 };
  const mid = Math.floor(valid.length / 2);
  const reference = valid.length % 2 ? valid[mid].price : (valid[mid - 1].price + valid[mid].price) / 2;
  const min = reference * lowRatio;
  const max = reference * highRatio;
  let volume = 0;
  let orderCount = 0;
  for (const order of valid) {
    if (order.price < min || order.price > max) continue;
    volume += order.volume;
    orderCount++;
  }
  return { volume, orderCount };
}

/** 拉取某个物品在 The Forge 的市场历史日线；没有历史（404）时返回空数组。 */
export async function fetchHistory(typeId) {
  const res = await get(`${ESI_BASE}/${REGION_ID}/history/?type_id=${typeId}`, { timeout: 30_000, retries: 3 });
  if (res.status === 404) return [];
  const body = await res.json();
  return Array.isArray(body) ? body : [];
}

/** 拉取某个物品在 The Forge 的买单，筛出 Jita 4-4 站内订单后剔除价格异常的挂单。 */
export async function fetchBuyOrders(typeId) {
  const stationOrders = [];
  let page = 1;
  let pages = 1;
  do {
    const res = await get(`${ESI_BASE}/${REGION_ID}/orders/?type_id=${typeId}&order_type=buy&page=${page}`, { timeout: 30_000, retries: 3 });
    if (res.status === 404) break;
    const body = await res.json();
    if (Array.isArray(body)) for (const order of body) if (order.location_id === STATION_ID) stationOrders.push(order);
    pages = Number(res.headers.get('x-pages')) || 1;
    page++;
  } while (page <= pages && page <= MAX_ORDER_PAGES);
  return filterAbnormalOrders(stationOrders);
}

export class HotProductsService {
  /**
   * @param {object} args
   * @param {import('./sde.mjs').Sde} args.sde
   * @param {string} args.cacheDir
   * @param {Function} [args.fetchAggregates] 卖一价/卖单量用，默认 fuzzworkAggregates
   * @param {Function} [args.fetchHistory] 查单个物品的成交历史，默认 fetchHistory
   * @param {Function} [args.fetchBuyOrders] 查单个物品的 Jita 4-4 过滤后买单，默认 fetchBuyOrders
   * @param {Function} [args.now] 返回当前时间戳（毫秒），测试可替换
   * @param {number} [args.concurrency]
   */
  constructor({
    sde,
    cacheDir,
    fetchAggregates = fuzzworkAggregates,
    fetchHistory: historyFetcher = fetchHistory,
    fetchBuyOrders: buyFetcher = fetchBuyOrders,
    now = () => Date.now(),
    concurrency = HISTORY_CONCURRENCY,
  }) {
    this.sde = sde;
    this.cacheDir = cacheDir;
    this.fetchAggregates = fetchAggregates;
    this.fetchHistory = historyFetcher;
    this.fetchBuyOrders = buyFetcher;
    this.now = now;
    this.concurrency = concurrency;
    this.cached = null;
    this.inflight = null;
    this.syncJob = { state: 'idle', message: '', startedAt: null, finishedAt: null };
  }

  cachePath() {
    return join(this.cacheDir, CACHE_FILE);
  }

  loadCache() {
    if (this.cached) return this.cached;
    const file = this.cachePath();
    if (!existsSync(file)) return null;
    try {
      const cached = JSON.parse(readFileSync(file, 'utf8'));
      if (cached?.version !== CACHE_VERSION || !cached?.data?.items) return null;
      this.cached = cached.data;
    } catch {
      return null;
    }
    return this.cached;
  }

  writeCache(data) {
    if (!existsSync(this.cacheDir)) mkdirSync(this.cacheDir, { recursive: true });
    const file = this.cachePath();
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: CACHE_VERSION, data }), 'utf8');
    renameSync(tmp, file);
  }

  /** 已缓存的热门榜单数据；从未同步过或缓存损坏时返回 null（不会自动去上游拉取）。 */
  getCached() {
    return this.loadCache();
  }

  /** 同步任务状态；cachedAt 为当前缓存数据的生成时间。 */
  status() {
    const data = this.loadCache();
    return {
      ...this.syncJob,
      cacheAvailable: !!data,
      cachedAt: data?.generatedAt ?? null,
    };
  }

  /**
   * 触发一次后台同步。已有同步任务在运行时不会重复启动（started 为 false）。
   * @returns {{started:boolean, sync:object}}
   */
  startSync() {
    if (this.syncJob.state === 'running') return { started: false, sync: this.status() };
    this.syncJob = { state: 'running', message: '正在同步热门成品数据…', startedAt: new Date(this.now()).toISOString(), finishedAt: null };
    this.inflight = this.performSync();
    return { started: true, sync: this.status() };
  }

  /** 等待当前后台同步任务结束（测试用）。 */
  async waitForSync() {
    if (this.inflight) await this.inflight;
  }

  async performSync() {
    try {
      const data = await this.build();
      this.cached = data;
      try {
        this.writeCache(data);
      } catch {
        /* 缓存写不进去不影响本次同步结果，内存里仍有数据 */
      }
      this.syncJob = {
        ...this.syncJob,
        state: 'done',
        message: `已同步 ${data.items.length} 种物品`,
        finishedAt: new Date(this.now()).toISOString(),
      };
      return data;
    } catch (err) {
      this.syncJob = {
        ...this.syncJob,
        state: 'error',
        message: `同步失败：${err.message}`,
        finishedAt: new Date(this.now()).toISOString(),
      };
      return null;
    } finally {
      this.inflight = null;
    }
  }

  async build() {
    const candidates = this.sde.searchIndex.map((item) => item.id).filter((id) => this.sde.tradable(id));
    if (!candidates.length) throw new Error('没有可计算的可交易物品');

    // 1) 站内卖一价与卖单量（仅作展示参考；失败不影响榜单）
    let aggregates = null;
    try {
      aggregates = await this.fetchAggregates(JITA_HUB, candidates, { concurrency: 2, delayMs: 150 });
    } catch {
      aggregates = null;
    }

    // 2) 对全部候选逐个查成交历史（排序依据）+ Jita 4-4 过滤后买单
    const todayUtc = utcDate(this.now());
    let failures = 0;
    let lastError = null;
    const items = (
      await pool(candidates, this.concurrency, async (id) => {
        let rows;
        try {
          rows = await this.fetchHistory(id);
        } catch (err) {
          failures++;
          lastError = err;
          return null;
        }
        const long = dailyAverages(rows, todayUtc, WINDOW_LONG);
        if (long.avg <= 0) return null; // 近 30 天没有成交，不进榜单
        const short = dailyAverages(rows, todayUtc, WINDOW_SHORT);

        let buy = { volume: 0, orderCount: 0 };
        try {
          const result = await this.fetchBuyOrders(id);
          if (result) buy = { volume: Number(result.volume) || 0, orderCount: Number(result.orderCount) || 0 };
        } catch {
          /* 单个物品买单取不到时按 0 处理 */
        }

        const row = aggregates?.get?.(id)?.row;
        const sellRaw = Number(row?.sell?.min);
        const sell = Number.isFinite(sellRaw) && sellRaw > 0 ? sellRaw : null;
        const sellVol = Math.max(0, Number(row?.sell?.volume) || 0);
        const t = this.sde.type(id);
        const categoryId = this.sde.categoryId(id);
        const cat = categoryId != null ? this.sde.categories?.[categoryId] : null;
        return {
          id,
          zh: t?.[1] ?? '',
          en: t?.[0] ?? '',
          cls: t?.[9] ?? 'other',
          tech: t?.[7] ?? 0,
          category: categoryId != null ? { id: categoryId, en: cat?.[0] ?? '', zh: cat?.[1] ?? '' } : null,
          avg7: short.avg,
          avg30: long.avg,
          avgPrice30: long.avgPrice,
          sell,
          sellVol,
          buyVol: buy.volume,
          buyCount: buy.orderCount,
        };
      })
    ).filter(Boolean);
    if (failures && failures === candidates.length) throw new Error(`ESI 市场历史全部获取失败：${lastError?.message ?? '未知错误'}`);

    items.sort((a, b) => b.avg30 - a.avg30 || b.avg7 - a.avg7 || a.id - b.id);
    return {
      regionId: REGION_ID,
      regionName: REGION_NAME,
      stationId: STATION_ID,
      station: STATION_NAME,
      generatedAt: new Date(this.now()).toISOString(),
      scanned: candidates.length,
      queried: candidates.length,
      failed: failures,
      items,
    };
  }
}
