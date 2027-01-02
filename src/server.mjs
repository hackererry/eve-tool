/**
 * 本地 Web 服务：提供页面静态文件和一组 JSON 接口。
 *
 *   npm start                                  启动（首次会自动导入 SDE）
 *   node src/server.mjs --port 9000 --no-open  指定端口、不自动打开浏览器
 *
 * 只监听本机回环地址；所有文件均为 UTF-8。
 */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importSde } from '../tools/import-sde.mjs';
import { HotProductsService } from './hot.mjs';
import { setOutboundLogger } from './outbound.mjs';
import { EsiService } from './esi.mjs';
import { PlanetService } from './planets.mjs';
import { HUBS, MarketDataService } from './prices.mjs';
import { Sde } from './sde.mjs';
import { recommendSurplus } from './surplus.mjs';
import { WorkspaceConflictError, WorkspaceStore, WorkspaceValidationError } from './workspace.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WEB_DIR = join(ROOT, 'web');
const DATA_DIR = join(ROOT, 'data');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const log = (msg) => console.log(`[server] ${msg}`);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function parseArgs(argv) {
  const envAccessLog = process.env.ACCESS_LOG;
  const accessLog = envAccessLog !== '0' && envAccessLog !== 'false';
  const args = { port: 8765, host: '127.0.0.1', open: true, accessLog, accessLogFile: process.env.ACCESS_LOG_FILE || '', externalLogFile: process.env.EXTERNAL_LOG_FILE || '' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-open') args.open = false;
    else if (arg === '--port') args.port = Number(argv[++i]);
    else if (arg.startsWith('--port=')) args.port = Number(arg.slice(7));
    else if (arg === '--host') args.host = argv[++i];
    else if (arg === '--access-log') args.accessLog = true;
    else if (arg === '--no-access-log') args.accessLog = false;
    else if (arg === '--access-log-file') args.accessLogFile = argv[++i];
    else if (arg.startsWith('--access-log-file=')) args.accessLogFile = arg.slice('--access-log-file='.length);
    else if (arg === '--external-log-file') args.externalLogFile = argv[++i];
    else if (arg.startsWith('--external-log-file=')) args.externalLogFile = arg.slice('--external-log-file='.length);
  }
  if (!Number.isInteger(args.port) || args.port < 0 || args.port > 65535) throw new Error('--port 需要是 0~65535 的整数');
  return args;
}

// 日志里的 URL 里去掉换行等控制字符，避免伪造日志行
const sanitizeLogText = (text) => String(text).replace(/[\r\n\t\u0000-\u001f\u007f]/g, ' ');

/** 由请求得到客户端 IP；来自本机反向代理（nginx）的请求才采用 X-Forwarded-For。 */
function clientIp(req) {
  const raw = req.socket?.remoteAddress ?? '';
  const ip = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  if (ip === '127.0.0.1' || ip === '::1') {
    const forwarded = req.headers?.['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
  }
  return ip || '-';
}

/** 创建访问日志函数：每行记录时间、IP、方法、URL、状态码与耗时。 */
function createAccessLogger({ accessLog, accessLogFile, logger }) {
  if (!accessLog) return null;
  return (line) => {
    if (accessLogFile) {
      try {
        appendFileSync(accessLogFile, `${line}\n`, 'utf8');
      } catch (err) {
        logger(`写入访问日志失败 ${accessLogFile}: ${err.message}`);
      }
    } else {
      logger(line);
    }
  };
}

/** 读取逗号分隔的正整数列表参数，去重并限制数量。 */
function intList(raw, name, max = 6000) {
  if (raw == null || raw === '') throw new HttpError(400, `缺少参数 ${name}`);
  const values = raw.split(',').map(Number);
  if (values.some((v) => !Number.isInteger(v) || v <= 0)) throw new HttpError(400, `参数 ${name} 必须是逗号分隔的正整数`);
  if (values.length > max) throw new HttpError(400, `参数 ${name} 一次最多 ${max} 个`);
  return [...new Set(values)];
}

function intParam(raw, name) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new HttpError(400, `参数 ${name} 必须是正整数`);
  return value;
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const MAX_JSON_BODY_BYTES = 1024 * 1024;

/** 读取 JSON 请求体，超过大小上限返回 413，解析失败返回 400。 */
function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) {
        fail(new HttpError(413, `请求体不能超过 ${maxBytes} 字节`));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolvePromise(text ? JSON.parse(text) : null);
      } catch {
        reject(new HttpError(400, '请求体不是有效的 JSON'));
      }
    });
    req.on('error', (err) => fail(err));
  });
}

function serveStatic(res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, 'URL 编码无效');
  }
  const relative = pathname === '/' ? 'index.html' : decoded.replace(/^[/\\]+/, '');
  const file = normalize(join(WEB_DIR, relative));
  // 必须在 web 目录之内（按目录边界判断，不能只看字符串前缀，否则同前缀的兄弟目录 web-xxx 也能被读到）
  if (!(file === WEB_DIR || file.startsWith(WEB_DIR + sep)) || !existsSync(file) || !statSync(file).isFile()) throw new HttpError(404, '找不到该文件');
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
  res.end(readFileSync(file));
}

function openBrowser(url) {
  const platform = process.platform;
  const command = platform === 'win32' ? 'cmd' : platform === 'darwin' ? 'open' : 'xdg-open';
  const args = platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* 打不开浏览器时，用户可以手动打开终端里打印的地址 */
  }
}

/** 在指定端口监听；端口被占用时依次尝试下一个端口。 */
function listen(server, host, port) {
  return new Promise((resolvePromise, reject) => {
    const onError = (err) => {
      server.removeListener('error', onError);
      if (err.code === 'EADDRINUSE' && port < 65535) resolvePromise(listen(server, host, port + 1));
      else reject(err);
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      resolvePromise(server.address().port);
    });
  });
}

/**
 * 创建请求处理函数：路由、参数校验、错误响应都在这里，不依赖监听端口，因此可以直接用假的 req / res 测试。
 * @param {object} args
 * @param {Sde} args.sde 已加载的 SDE
 * @param {MarketDataService} args.market 市场数据
 * @param {HotProductsService} [args.hot] 热门成品榜单
 * @param {object[]} [args.hubs] 贸易枢纽列表
 * @param {Function} [args.runImport] 执行 SDE 更新的函数（测试时可替换）
 * @param {Function} [args.logger] 日志函数
 * @param {Function} [args.accessLog] 访问日志函数，每个请求结束时调用一次；不传则不记录
 * @param {WorkspaceStore|null} [args.workspace] 服务端工作区存储；不传则相关接口返回 503
 * @returns {(req:import('node:http').IncomingMessage, res:import('node:http').ServerResponse) => Promise<void>}
 */
export function createHandler({ sde, market, planets = null, esi = null, hot = null, hubs = HUBS, runImport = importSde, logger = () => {}, accessLog = null, workspace = null }) {
  const sdeJob = { state: 'idle', message: '' };
  const hubById = new Map(hubs.map((h) => [h.id, h]));
  for (const hub of hubs) hub.systemId = sde.systems.find((s) => s[1] === hub.systemName)?.[0] ?? null;

  const requestOrigin = (req) => {
    const forwardedProto = String(req.headers?.['x-forwarded-proto'] ?? '').split(',')[0].trim();
    const forwardedHost = String(req.headers?.['x-forwarded-host'] ?? '').split(',')[0].trim();
    const proto = forwardedProto || (req.socket?.encrypted ? 'https' : 'http');
    return `${proto}://${forwardedHost || req.headers?.host || '127.0.0.1'}`;
  };
  const esiRedirectUri = (req) => `${requestOrigin(req)}/api/esi/callback`;
  const cookiesOf = (req) => Object.fromEntries(String(req.headers?.cookie ?? '').split(';').map((part) => part.trim().split('=')).filter((pair) => pair.length === 2).map(([key, value]) => [key, decodeURIComponent(value)]));
  const redirect = (res, location, cookies = []) => {
    const headers = { Location: location };
    if (cookies.length) headers['Set-Cookie'] = cookies;
    res.writeHead(302, headers);
    res.end();
  };

  /** 路由与业务处理；出错时抛出 HttpError（或上游网络错误）。 */
  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    const routeKey = `${req.method} ${pathname}`;

    if (routeKey === 'GET /api/meta') {
      sendJson(res, 200, { sde: sde.meta, hubs, industry: sde.industry, skills: sde.skillEffects(), esiSkills: sde.esiSkillMap(), counts: { products: sde.searchIndex.length } });
    } else if (routeKey === 'GET /api/search') {
      const query = (url.searchParams.get('q') ?? '').slice(0, 80);
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 20));
      sendJson(res, 200, sde.search(query, limit));
    } else if (routeKey === 'GET /api/product') {
      const id = intParam(url.searchParams.get('id'), 'id');
      const graph = sde.closure(id);
      if (!graph || !graph.nodes[id]?.recipes.length) throw new HttpError(404, '该物品没有可用的生产配方');
      // 同时计算多个成品时，提炼来源表只需要随第一个成品的子图下发一次（slim=1 表示不带）
      const slim = url.searchParams.get('slim') === '1';
      sendJson(res, 200, slim ? graph : { ...graph, reprocess: sde.reprocessTable() });
    } else if (routeKey === 'GET /api/types') {
      sendJson(res, 200, sde.typesInfo(intList(url.searchParams.get('ids'), 'ids')));
    } else if (routeKey === 'GET /api/prices') {
      const hub = hubById.get(url.searchParams.get('hub')) ?? hubs[0];
      const ids = intList(url.searchParams.get('ids'), 'ids');
      const refresh = url.searchParams.get('refresh') === '1';
      const [prices, adjusted] = await Promise.all([market.prices(hub, ids, { refresh }), market.adjustedPrices({ refresh })]);
      const adjustedOut = {};
      for (const id of ids) if (typeof adjusted.data[id] === 'number') adjustedOut[id] = adjusted.data[id];
      sendJson(res, 200, {
        hub,
        provider: prices.provider,
        stale: prices.stale || !!adjusted.stale,
        prices: prices.prices,
        missing: prices.missing,
        adjusted: adjustedOut,
      });
    } else if (routeKey === 'GET /api/volumes') {
      const hub = hubById.get(url.searchParams.get('hub')) ?? hubs[0];
      const ids = intList(url.searchParams.get('ids'), 'ids');
      const refresh = url.searchParams.get('refresh') === '1';
      // check=1：跳过探测缓存，立即探测 ESI 是否发布了新的一天（成交历史按天缓存，平时不请求）
      const check = url.searchParams.get('check') === '1';
      const result = await market.volumes(hub, ids, { refresh, check });
      sendJson(res, 200, result);
    } else if (routeKey === 'GET /api/systems') {
      sendJson(res, 200, sde.searchSystems((url.searchParams.get('q') ?? '').slice(0, 80)));
    } else if (routeKey === 'GET /api/esi/status') {
      if (!esi) throw new HttpError(503, 'ESI 服务未启用');
      sendJson(res, 200, esi.status(esiRedirectUri(req)));
    } else if (routeKey === 'GET /api/esi/login') {
      if (!esi) throw new HttpError(503, 'ESI 服务未启用');
      logger(`ESI 登录使用的回调地址：${esiRedirectUri(req)}`);
      let login;
      try {
        login = esi.beginLogin(esiRedirectUri(req));
      } catch (err) {
        throw new HttpError(400, err.message);
      }
      redirect(res, login.url, [`esi_state=${encodeURIComponent(login.state)}; HttpOnly; SameSite=Lax; Path=/api/esi; Max-Age=600`]);
    } else if (routeKey === 'GET /api/esi/callback') {
      if (!esi) throw new HttpError(503, 'ESI 服务未启用');
      const clear = 'esi_state=; HttpOnly; SameSite=Lax; Path=/api/esi; Max-Age=0';
      const oauthError = url.searchParams.get('error');
      if (oauthError) {
        redirect(res, `/#esi=error&message=${encodeURIComponent(oauthError)}`, [clear]);
        return;
      }
      const code = url.searchParams.get('code') ?? '';
      const state = url.searchParams.get('state') ?? '';
      if (!code || !state || cookiesOf(req).esi_state !== state) {
        redirect(res, `/#esi=error&message=${encodeURIComponent('授权回调校验失败，请重新发起授权')}`, [clear]);
        return;
      }
      const entry = esi.consumeState(state);
      if (!entry) {
        redirect(res, `/#esi=error&message=${encodeURIComponent('授权请求已过期，请重新发起授权')}`, [clear]);
        return;
      }
      try {
        const identity = await esi.completeLogin(code, entry.redirectUri);
        redirect(res, `/#esi=linked&character=${identity.characterId}`, [clear]);
      } catch (err) {
        redirect(res, `/#esi=error&message=${encodeURIComponent(err.message)}`, [clear]);
      }
    } else if (routeKey === 'POST /api/esi/sync') {
      if (!esi) throw new HttpError(503, 'ESI 服务未启用');
      const body = await readJsonBody(req);
      const ids = Array.isArray(body?.characterIds) ? body.characterIds.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0) : null;
      logger(`ESI 手动同步请求：${ids ? `角色 ${ids.join(', ')}` : '全部角色'}`);
      const results = await esi.syncAll(ids);
      sendJson(res, 200, { results, status: esi.status(esiRedirectUri(req)) });
    } else if (routeKey === 'GET /api/esi/snapshots') {
      if (!esi) throw new HttpError(503, 'ESI 服务未启用');
      const snapshots = Object.keys(esi.tokens).map((id) => esi.publicSnapshot(esi.loadSnapshot(Number(id))));
      sendJson(res, 200, { snapshots });
    } else if (req.method === 'GET' && pathname.startsWith('/api/esi/snapshots/')) {
      if (!esi) throw new HttpError(503, 'ESI 服务未启用');
      const id = Number(pathname.slice('/api/esi/snapshots/'.length));
      if (!Number.isSafeInteger(id) || id <= 0 || !esi.tokens[id]) throw new HttpError(404, '没有这个角色快照');
      sendJson(res, 200, esi.publicSnapshot(esi.loadSnapshot(id)));
    } else if (routeKey === 'GET /api/planetary/catalog') {
      sendJson(res, 200, sde.planetaryCatalog());
    } else if (routeKey === 'GET /api/system-planets') {
      if (!planets) throw new HttpError(503, '行星数据服务未启用');
      const systemId = intParam(url.searchParams.get('system'), 'system');
      if (!sde.systemById.has(systemId)) throw new HttpError(404, '未知星系');
      sendJson(res, 200, { systemId, ...(await planets.systemPlanets(systemId)) });
    } else if (routeKey === 'GET /api/system-neighbors') {
      if (!planets) throw new HttpError(503, '行星数据服务未启用');
      const systemId = intParam(url.searchParams.get('system'), 'system');
      if (!sde.systemById.has(systemId)) throw new HttpError(404, '未知星系');
      const result = await planets.systemNeighbors(systemId);
      const systems = result.neighbors.map((id) => {
        const entry = sde.systemById.get(id);
        return { id, en: entry?.[1] ?? `#${id}`, zh: entry?.[2] ?? '', security: entry?.[3] ?? null };
      });
      sendJson(res, 200, { systemId, systems, source: result.source });
    } else if (routeKey === 'GET /api/low-index') {
      // 某项活动的成本指数最低的星系（默认只看高安），方便挑一个安装任务便宜的地方
      const activity = url.searchParams.get('activity') ?? 'manufacturing';
      if (!['manufacturing', 'reaction', 'invention', 'copying'].includes(activity)) throw new HttpError(400, '参数 activity 无效');
      // 未指定时默认只看高安（真实安等 ≥ 0.5）
      const minSecurity = url.searchParams.has('minSecurity') ? Math.min(1, Math.max(0, Number(url.searchParams.get('minSecurity')) || 0)) : 0.5;
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 12));
      const all = await market.costIndices();
      const systems = sde.systems
        .map((s) => ({ id: s[0], en: s[1], zh: s[2], security: s[3], indices: all.data[s[0]] ?? null }))
        .filter((s) => s.security >= minSecurity && s.indices?.[activity] != null)
        .sort((a, b) => a.indices[activity] - b.indices[activity] || b.security - a.security || a.en.localeCompare(b.en))
        .slice(0, limit)
        .map((s) => ({ id: s.id, en: s.en, zh: s.zh, security: s.security, index: s.indices[activity] }));
      sendJson(res, 200, { activity, minSecurity, stale: !!all.stale, systems });
    } else if (routeKey === 'GET /api/cost-index') {
      const systemId = intParam(url.searchParams.get('system'), 'system');
      if (!sde.systemById.has(systemId)) throw new HttpError(404, '未知星系');
      sendJson(res, 200, { systemId, ...(await market.indicesFor(systemId, { refresh: url.searchParams.get('refresh') === '1' })) });
    } else if (routeKey === 'GET /api/hot-products') {
      if (!hot) throw new HttpError(503, '热门成品服务未启用');
      const data = hot.getCached();
      sendJson(res, 200, { available: !!data, data, sync: hot.status() });
    } else if (routeKey === 'GET /api/hot-products/status') {
      if (!hot) throw new HttpError(503, '热门成品服务未启用');
      sendJson(res, 200, { sync: hot.status() });
    } else if (routeKey === 'POST /api/hot-products/sync') {
      if (!hot) throw new HttpError(503, '热门成品服务未启用');
      const { started, sync } = hot.startSync();
      if (!started) {
        sendJson(res, 409, { error: '热门成品正在同步中，请稍候', sync });
        return;
      }
      sendJson(res, 202, { started: true, sync });
    } else if (routeKey === 'GET /api/workspace/history') {
      if (!workspace) throw new HttpError(503, '工作区存储未启用');
      const id = url.searchParams.get('id');
      if (id != null) {
        try {
          sendJson(res, 200, workspace.readHistory(id));
        } catch (err) {
          if (err instanceof WorkspaceValidationError) throw new HttpError(id ? 404 : 400, err.message);
          throw err;
        }
      } else {
        sendJson(res, 200, { items: workspace.history() });
      }
    } else if (routeKey === 'POST /api/workspace/restore') {
      if (!workspace) throw new HttpError(503, '工作区存储未启用');
      const body = await readJsonBody(req);
      if (!body || typeof body !== 'object' || typeof body.id !== 'string' || !body.id) throw new HttpError(400, '缺少历史版本 id');
      try {
        sendJson(res, 200, workspace.restore(body.id));
      } catch (err) {
        if (err instanceof WorkspaceValidationError) throw new HttpError(404, err.message);
        throw err;
      }
    } else if (routeKey === 'GET /api/workspace') {
      if (!workspace) throw new HttpError(503, '工作区存储未启用');
      sendJson(res, 200, workspace.read());
    } else if (routeKey === 'PUT /api/workspace') {
      if (!workspace) throw new HttpError(503, '工作区存储未启用');
      const body = await readJsonBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, '请求体必须是对象');
      if (!Number.isInteger(body.baseRev) || body.baseRev < 0) throw new HttpError(400, 'baseRev 必须是非负整数');
      try {
        const saved = workspace.save({ baseRev: body.baseRev, state: body.state ?? null, plans: body.plans ?? null });
        sendJson(res, 200, { rev: saved.rev, updatedAt: saved.updatedAt });
      } catch (err) {
        if (err instanceof WorkspaceConflictError) {
          sendJson(res, 409, { error: err.message, workspace: err.current });
          return;
        }
        if (err instanceof WorkspaceValidationError) throw new HttpError(400, err.message);
        throw err;
      }
    } else if (routeKey === 'GET /api/sde/status') {
      sendJson(res, 200, { ...sdeJob, current: sde.meta.release, importedAt: sde.meta.importedAt });
    } else if (routeKey === 'POST /api/surplus-recommendations') {
      const body = await readJsonBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, '请求体必须是对象');
      if (!Array.isArray(body.surplus) || !body.surplus.length) throw new HttpError(400, 'surplus 必须是非空数组');
      if (body.surplus.length > 100) throw new HttpError(400, 'surplus 一次最多 100 项');
      const surplus = [];
      for (const item of body.surplus) {
        const id = Number(item?.id);
        const qty = Number(item?.qty);
        if (!Number.isInteger(id) || id <= 0 || !Number.isFinite(qty) || qty <= 0) throw new HttpError(400, 'surplus 每项需要正整数 id 和正数 qty');
        surplus.push({ id, qty });
      }
      if (body.settings != null && (typeof body.settings !== 'object' || Array.isArray(body.settings))) throw new HttpError(400, 'settings 必须是对象');
      const hub = hubById.get(body.hubId) ?? hubs[0];
      const limit = body.limit == null ? null : Math.min(1000, Math.max(1, Number(body.limit) || 20));
      sendJson(res, 200, await recommendSurplus({ sde, market, hub, settings: body.settings ?? {}, surplus, limit }));
    } else if (routeKey === 'POST /api/sde/update') {
      if (sdeJob.state === 'running') throw new HttpError(409, '更新正在进行中');
      Object.assign(sdeJob, { state: 'running', message: '正在下载并导入最新 SDE…' });
      runImport()
        .then((result) => {
          sde.load();
          Object.assign(sdeJob, { state: 'done', message: result.skipped ? '本地数据已是最新版本' : `已更新到 ${result.release}` });
        })
        .catch((err) => Object.assign(sdeJob, { state: 'error', message: `更新失败：${err.message}` }));
      sendJson(res, 202, sdeJob);
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(res, pathname);
    } else {
      throw new HttpError(405, '不支持的请求方法');
    }
  }

  /** 处理一个请求：把抛出的错误转成对应的响应。 */
  return async function handle(req, res) {
    const started = Date.now();
    if (accessLog && typeof res.once === 'function') {
      let logged = false;
      const logAccess = (note = '') => {
        if (logged) return;
        logged = true;
        const url = sanitizeLogText(req.url).slice(0, 200);
        const line = `[access] ${new Date().toISOString()} ${clientIp(req)} ${req.method} ${url} ${res.statusCode} ${Date.now() - started}ms${note ? ` ${note}` : ''}`;
        accessLog(line);
      };
      res.once('finish', () => logAccess());
      // 客户端提前断开时 finish 不会触发，用 close 补记一笔
      res.once('close', () => {
        if (!res.writableEnded) logAccess('aborted');
      });
    }
    try {
      await route(req, res);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 502;
      if (!res.headersSent) sendJson(res, status, { error: err.message ?? String(err) });
      else res.end();
      if (status >= 500) logger(`请求处理出错 ${req.method} ${req.url}: ${err.message}`);
    } finally {
      if (req.url?.startsWith('/api/') && Date.now() - started > 2000) logger(`${req.method} ${req.url.slice(0, 80)} 耗时 ${Date.now() - started}ms`);
    }
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // 所有出站接口调用（fuzzwork / ESI / SDE 下载）记入日志：默认输出到终端，可写入独立文件
  if (args.externalLogFile) {
    const file = args.externalLogFile;
    setOutboundLogger((line) => {
      try {
        appendFileSync(file, `${line}\n`, 'utf8');
      } catch (err) {
        log(`写入外部接口日志失败 ${file}: ${err.message}`);
      }
    });
    log(`外部接口日志：写入 ${file}`);
  } else {
    setOutboundLogger(log);
    log('外部接口日志：输出到当前终端');
  }
  if (!existsSync(join(DATA_DIR, 'sde', 'meta.json'))) {
    log('没有找到 SDE 数据，开始首次导入（约 1~5 分钟，取决于网络）…');
    await importSde();
  }
  const sde = new Sde(join(DATA_DIR, 'sde')).load();
  const market = new MarketDataService({ cacheDir: join(DATA_DIR, 'cache') });
  const planets = new PlanetService({ cacheDir: join(DATA_DIR, 'cache') });
  const esi = new EsiService({ dataDir: join(DATA_DIR, 'esi'), sde, planets });
  log(`SDE ${sde.meta.release} 已加载：${sde.meta.counts.blueprints} 张蓝图，${sde.meta.counts.pi} 个行星配方，${sde.meta.counts.reprocess} 种可提炼原料`);

  const hot = new HotProductsService({ sde, cacheDir: join(DATA_DIR, 'cache') });
  const workspace = new WorkspaceStore({ file: join(DATA_DIR, 'workspace.json') });
  const accessLog = createAccessLogger({ accessLog: args.accessLog, accessLogFile: args.accessLogFile, logger: log });
  if (args.accessLog) log(`访问日志：${args.accessLogFile ? `写入 ${args.accessLogFile}` : '输出到当前终端'}`);
  const handle = createHandler({ sde, market, planets, esi, hot, logger: log, accessLog, workspace });
  const server = createServer((req, res) => void handle(req, res));

  const port = await listen(server, args.host, args.port);
  const address = `http://${args.host}:${port}/`;
  log(`已启动：${address}（按 Ctrl+C 停止）`);
  if (args.open) openBrowser(address);
}

// 只有直接运行本文件时才启动服务；被测试或其它模块引用时只导出 createHandler。
const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    console.error(`[server] 启动失败: ${err?.stack ?? err}`);
    process.exitCode = 1;
  });
}
