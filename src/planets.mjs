/**
 * 星系里的行星：先查本地缓存，没有缓存才向 ESI 的公共接口请求，结果写入缓存。
 *
 * ESI 的星系详情只给出 planet_id，行星名字和类型要逐个查行星详情；
 * 行星组成和类型基本不变，两级缓存都不设过期，缓存损坏或内容不完整时才重新请求。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { logOutbound } from './outbound.mjs';
import { planetTypeName } from '../web/rules.js';

const USER_AGENT = 'eve-indy-calc/0.1 (local industry calculator)';
const ESI = 'https://esi.evetech.net/latest';
const TIMEOUT_MS = 15_000;

const positiveId = (value) => Number.isSafeInteger(value) && value > 0;

/** 缓存内容是否可用：必须是属于该星系的完整行星列表。 */
function validSystemCache(data, systemId) {
  if (!data || data.systemId !== systemId || !Array.isArray(data.planets)) return false;
  return data.planets.every((p) => p && positiveId(p.id) && typeof p.name === 'string' && p.name && positiveId(p.typeId));
}

function validPlanetCache(data, planetId, systemId) {
  return !!data && data.id === planetId && data.systemId === systemId && typeof data.name === 'string' && data.name && positiveId(data.typeId);
}

/** 相邻星系缓存：属于该星系的完整相邻星系列表（可以为空）。 */
function validNeighborCache(data, systemId) {
  return !!data && data.systemId === systemId && Array.isArray(data.neighbors) && data.neighbors.every(positiveId);
}

/** 星门缓存：只知道它通向哪个星系。 */
function validStargateCache(data, gateId) {
  return !!data && data.id === gateId && positiveId(data.destinationSystemId);
}

export class PlanetService {
  constructor({ cacheDir, fetchImpl = fetch } = {}) {
    this.cacheDir = cacheDir;
    this.fetchImpl = fetchImpl;
  }

  readCache(name, valid) {
    const file = join(this.cacheDir, name);
    if (!existsSync(file)) return null;
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      return valid(data) ? data : null;
    } catch {
      return null;
    }
  }

  writeCache(name, data) {
    if (!existsSync(this.cacheDir)) mkdirSync(this.cacheDir, { recursive: true });
    const file = join(this.cacheDir, name);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), 'utf8');
    renameSync(tmp, file);
  }

  async fetchJson(url, what) {
    const started = Date.now();
    let res;
    try {
      res = await this.fetchImpl(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      logOutbound({ url, error: err?.message ?? String(err), ms: Date.now() - started });
      throw new Error(`读取${what}失败：${err?.message ?? err}`);
    }
    if (!res.ok) {
      logOutbound({ url, status: res.status, ms: Date.now() - started });
      throw new Error(`读取${what}失败：ESI 返回 ${res.status}`);
    }
    logOutbound({ url, status: res.status, ms: Date.now() - started });
    try {
      return await res.json();
    } catch {
      throw new Error(`读取${what}失败：ESI 返回的内容无法解析`);
    }
  }

  /** 行星详情（名字、类型）：先查单个行星的缓存。 */
  async planetDetail(planetId, systemId) {
    const name = `planet-${planetId}.json`;
    const cached = this.readCache(name, (data) => validPlanetCache(data, planetId, systemId));
    if (cached) return cached;
    const data = await this.fetchJson(`${ESI}/universe/planets/${planetId}/?language=zh`, '行星详情');
    const detail = { id: planetId, systemId: Number(data?.system_id), name: String(data?.name ?? '').trim(), typeId: Number(data?.type_id) };
    if (!validPlanetCache(detail, planetId, systemId)) throw new Error(`读取行星详情失败：行星 ${planetId} 的数据不完整`);
    this.writeCache(name, detail);
    return detail;
  }

  /** 某星系的行星列表；有系统缓存直接用，没有再请求 ESI 并落盘。 */
  async systemPlanets(systemId) {
    const id = Number(systemId);
    const cacheName = `system-planets-${id}.json`;
    const cached = this.readCache(cacheName, (data) => validSystemCache(data, id));
    if (cached) return { planets: cached.planets.map(withTypeName), source: 'cache' };

    const info = await this.fetchJson(`${ESI}/universe/systems/${id}/?language=zh`, '星系信息');
    if (!Array.isArray(info?.planets)) throw new Error('读取星系信息失败：ESI 返回格式不正确');
    const planetIds = info.planets.map((p) => Number(p?.planet_id)).filter(positiveId);
    if (planetIds.length !== info.planets.length) throw new Error('读取星系信息失败：ESI 返回的行星数据不完整');
    const details = await Promise.all(planetIds.map((planetId) => this.planetDetail(planetId, id)));
    const planets = details.map((p) => ({ id: p.id, name: p.name, typeId: p.typeId }));
    this.writeCache(cacheName, { systemId: id, planets });
    return { planets: planets.map(withTypeName), source: 'esi' };
  }

  /** 单个星门通向的星系：先查星门缓存，没有再请求 ESI 并落盘。 */
  async stargateDestination(gateId) {
    const cacheName = `stargate-${gateId}.json`;
    const cached = this.readCache(cacheName, (data) => validStargateCache(data, gateId));
    if (cached) return cached.destinationSystemId;
    const data = await this.fetchJson(`${ESI}/universe/stargates/${gateId}/`, '星门信息');
    const destinationSystemId = Number(data?.destination?.system_id);
    if (!positiveId(destinationSystemId)) throw new Error(`读取星门信息失败：星门 ${gateId} 的数据不完整`);
    this.writeCache(cacheName, { id: gateId, destinationSystemId });
    return destinationSystemId;
  }

  /** 某星系通过星门直接相连的相邻星系；有系统缓存直接用，没有再请求 ESI 并落盘。 */
  async systemNeighbors(systemId) {
    const id = Number(systemId);
    if (!positiveId(id)) throw new Error('星系编号无效');
    const cacheName = `system-neighbors-${id}.json`;
    const cached = this.readCache(cacheName, (data) => validNeighborCache(data, id));
    if (cached) return { neighbors: cached.neighbors, source: 'cache' };

    const info = await this.fetchJson(`${ESI}/universe/systems/${id}/`, '星系信息');
    if (info?.stargates != null && !Array.isArray(info.stargates)) throw new Error('读取星系信息失败：ESI 返回格式不正确');
    const gateIds = (info?.stargates ?? []).map(Number).filter(positiveId);
    const destinations = await Promise.all(gateIds.map((gateId) => this.stargateDestination(gateId)));
    const neighbors = [...new Set(destinations)].filter((n) => n !== id).sort((a, b) => a - b);
    this.writeCache(cacheName, { systemId: id, neighbors });
    return { neighbors, source: 'esi' };
  }
}

const withTypeName = (p) => ({ ...p, typeName: planetTypeName(p.typeId) ?? '' });
