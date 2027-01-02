#!/usr/bin/env node
/**
 * 前端交互冒烟测试：不起服务、不联网。
 *
 * 用真实的 SDE 数据和（缓存里有就用的）市场价格生成一份接口快照，在无头浏览器里加载真实的前端代码，
 * 把 window.fetch 换成快照，然后模拟一串真实操作：搜索、改数量、切换标签页、切换获取方式、保存设置等。
 * 单元测试覆盖不到“点了按钮没反应”这类问题，这个脚本是用来补这一块的。
 *
 *   npm run test:ui            需要本机装有 Chrome / Edge / Chromium（也认 Playwright 缓存里的 chrome-headless-shell）；
 *                              可用环境变量 BROWSER 指定可执行文件
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HUBS } from '../src/prices.mjs';
import { Sde } from '../src/sde.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HERE = join(ROOT, 'tools', 'ui-smoke');
/** 冒烟测试用到的成品：地精灵 II（T2，链路最长）和地精灵 I（用来验证切换成品）。 */
const PRODUCTS = [2456, 2454];
const HUB_SYSTEM = 30000142; // Jita

const readJsonOrNull = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

/** 生成接口快照。缓存里有真实价格就用真实的（不足的部分用确定性的假价格补齐），完全没有时全部用假价格。 */
function buildSnapshot() {
  const sde = new Sde(join(ROOT, 'data', 'sde')).load();
  const hubs = HUBS.map((hub) => ({ ...hub, systemId: sde.systems.find((s) => s[1] === hub.systemName)?.[0] ?? null }));
  const cachedPrices = readJsonOrNull(join(ROOT, 'data', 'cache', 'prices-60003760.json'))?.prices ?? {};
  const cachedAdjusted = readJsonOrNull(join(ROOT, 'data', 'cache', 'adjusted.json'))?.data ?? {};
  const cachedIndices = readJsonOrNull(join(ROOT, 'data', 'cache', 'cost-indices.json'))?.data ?? {};

  const reprocess = sde.reprocessTable();
  const ids = new Set(Object.keys(reprocess.entries).map(Number));
  const products = {};
  for (const id of PRODUCTS) {
    const graph = sde.closure(id);
    products[id] = { ...graph, reprocess };
    for (const key of Object.keys(graph.nodes)) ids.add(Number(key));
  }
  const fake = (id) => {
    const sell = 10 + (id % 50);
    const buy = 9 + (id % 50);
    return { sell, buy, sellP5: sell, buyP95: buy, sellWavg: sell * 1.1, buyWavg: buy * 0.9, sellVol: 1e7, buyVol: 1e7, sellAdjusted: false, buyAdjusted: false, expiresAt: Date.now() + 3_600_000 };
  };
  const prices = {};
  const adjusted = {};
  let real = 0;
  for (const id of ids) {
    prices[id] = cachedPrices[id] ?? fake(id);
    if (cachedPrices[id]) real++;
    adjusted[id] = cachedAdjusted[id] ?? 5 + (id % 20);
  }
  const useRealPrices = real >= ids.size * 0.9;
  const indices = useRealPrices && cachedIndices[HUB_SYSTEM] ? cachedIndices : { [HUB_SYSTEM]: { manufacturing: 0.02, reaction: 0.01, invention: 0.01, copying: 0.01 } };
  const types = {};
  for (const id of PRODUCTS) types[id] = sde.typesInfo([id])[id];

  const lowIndex = sde.systems
    .map((s) => ({ id: s[0], en: s[1], zh: s[2], security: s[3], index: indices[s[0]]?.manufacturing }))
    .filter((s) => s.security >= 0.5 && s.index != null)
    .sort((a, b) => a.index - b.index || b.security - a.security || a.en.localeCompare(b.en))
    .slice(0, 12);

  return {
    useRealPrices: useRealPrices && real === ids.size,
    snapshot: {
      meta: { sde: sde.meta, hubs, industry: sde.industry, esiSkills: sde.esiSkillMap(), counts: { products: sde.searchIndex.length }, __types: types },
      products,
      prices,
      adjusted,
      indices,
      systems: sde.searchSystems('jita', 5),
      planetaryCatalog: sde.planetaryCatalog(),
      // 固定两颗粒子星球：温和行星可以产 P1，也适合四级产物；熔岩行星不能产 P1 水、也不适合四级产物
      planetsBySystem: {
        [HUB_SYSTEM]: [
          { id: 40000101, name: 'Jita I', typeId: 11, typeName: '温和行星' },
          { id: 40000102, name: 'Jita II', typeId: 2015, typeName: '熔岩行星' },
        ],
        30000144: [
          { id: 40000201, name: 'Perim I', typeId: 2016, typeName: '贫瘠行星' },
        ],
      },
      esi: {
        linked: {
          characterId: 90000001,
          name: 'ESI角色',
          scopes: ['esi-skills.read_skills.v1', 'esi-assets.read_assets.v1', 'esi-planets.manage_planets.v1'],
          missingScopes: [],
          needsReauth: false,
          lastError: null,
          sections: { skills: { at: null, error: null, hasData: false }, assets: { at: null, error: null, hasData: false }, blueprints: { at: null, error: null, hasData: false }, planets: { at: null, error: null, hasData: false } },
        },
        // 额外 11 个只关联、未同步的角色：连同 ESI角色 共 12 个，加上手动角色后超过原来的 12 人上限
        extraLinked: Array.from({ length: 11 }, (_, i) => ({
          characterId: 90000101 + i,
          name: `同步角色${i + 1}`,
          scopes: ['esi-skills.read_skills.v1', 'esi-assets.read_assets.v1', 'esi-planets.manage_planets.v1'],
          missingScopes: [],
          needsReauth: false,
          lastError: null,
          sections: { skills: { at: null, error: null, hasData: false }, assets: { at: null, error: null, hasData: false }, blueprints: { at: null, error: null, hasData: false }, planets: { at: null, error: null, hasData: false } },
        })),
        snapshot: {
          characterId: 90000001,
          name: 'ESI角色',
          sections: {
            skills: { at: '2027-01-01T00:00:00.000Z', data: { levels: { 3380: 5, 3387: 4, 2495: 3 }, names: { 3380: { en: 'Industry', zh: '工业理论' }, 3387: { en: 'Mass Production', zh: '批量生产学' }, 2495: { en: 'Interplanetary Consolidation', zh: '行星统筹管理学' } } }, error: null },
            assets: { at: '2027-01-01T00:00:00.000Z', data: { totals: { 20419: 1 }, pages: 1, items: 1, holdings: [{ typeId: 20419, locationId: 60003760, location: '吉他 IV - 海军集会所', qty: 1 }] }, error: null },
            blueprints: { at: '2027-01-01T00:00:00.000Z', data: { format: 2, originals: [{ typeId: 2455, itemId: 20, locationId: 60003760, location: '吉他 IV - 海军集会所', locationFlag: 'Hangar', materialEfficiency: 10, timeEfficiency: 20 }], copies: [{ typeId: 2457, itemId: 21, locationId: 60003760, location: '吉他 IV - 海军集会所', locationFlag: 'Hangar', materialEfficiency: 2, timeEfficiency: 4, runs: 10 }, { typeId: 2457, itemId: 22, locationId: 60003760, location: '吉他 IV - 海军集会所', locationFlag: 'Hangar', materialEfficiency: 2, timeEfficiency: 4, runs: 10 }], copyCount: 2, pages: 1 }, error: null },
            // 殖民地带设施明细和采集程序：Jita I 有 2 座水工厂、采集充足（6 个头每周期 2000，一天的程序）；Perim I 有 1 座核能燃料工厂
            planets: { at: '2027-01-01T00:00:00.000Z', data: { colonies: [
              {
                planetId: 40000101, solarSystemId: HUB_SYSTEM, system: { id: HUB_SYSTEM, en: 'Jita', zh: '吉他', security: 0.95 }, upgradeLevel: 4, lastUpdate: '2027-01-01T00:00:00Z', numPins: 2,
                products: [{ id: 3645, tier: 'pi1' }], factories: [{ id: 3645, tier: 'pi1', count: 2 }], selectedProductId: 3645, selectedTier: 'pi1',
                extractedProducts: [{ id: 2268, en: 'Aqueous Liquids', zh: '水基液体' }],
                extractors: [{ id: 2268, en: 'Aqueous Liquids', zh: '水基液体', heads: 6, qtyPerCycle: 2000, cycleTimeSec: 900, installedTime: '2026-12-31T00:00:00Z', expiryTime: '2027-01-01T00:00:00Z' }],
              },
              {
                planetId: 40000201, solarSystemId: 30000144, system: { id: 30000144, en: 'Perimeter', zh: '佩里', security: 1.0 }, upgradeLevel: 3, lastUpdate: '2027-01-01T00:00:00Z', numPins: 1,
                products: [{ id: 44, tier: 'pi2' }], factories: [{ id: 44, tier: 'pi2', count: 1 }], selectedProductId: 44, selectedTier: 'pi2', extractedProducts: [], extractors: [],
              },
            ] }, error: null },
          },
        },
      },
      searchAll: sde.searchIndex.map((i) => ({ id: i.id, en: i.en, zh: i.zh, tech: i.tech })),
      lowIndex: { activity: 'manufacturing', stale: false, systems: lowIndex },
      // 热门成品榜单快照：23783 近 7 天很热但 30 天一般，用来验证排序切换
      hot: {
        regionId: 10000002,
        regionName: 'The Forge',
        stationId: 60003760,
        station: 'Jita 4-4',
        generatedAt: '2026-12-28T10:00:00.000Z',
        stale: false,
        scanned: sde.searchIndex.length,
        queried: 3,
        failed: 0,
        items: [
          { id: 23783, zh: sde.name(23783), en: sde.type(23783)[0], cls: 'other', tech: 1, category: { id: 7, en: 'Module', zh: '装备' }, avg7: 20000, avg30: 1000, avgPrice30: 40000, sell: 41000, sellVol: 12000, buyVol: 8000, buyCount: 40 },
          { id: 2454, zh: '地精灵 I', en: 'Hobgoblin I', cls: 'other', tech: 1, category: { id: 18, en: 'Drone', zh: '无人机' }, avg7: 9000, avg30: 7000, avgPrice30: 50000, sell: 52000, sellVol: 9000, buyVol: 5000, buyCount: 60 },
          { id: 2456, zh: '地精灵 II', en: 'Hobgoblin II', cls: 'other', tech: 2, category: { id: 18, en: 'Drone', zh: '无人机' }, avg7: 5000, avg30: 4000, avgPrice30: 300000, sell: 305000, sellVol: 1200, buyVol: 800, buyCount: 30 },
          { id: 587, zh: sde.name(587), en: sde.type(587)[0], cls: 'other', tech: 1, category: { id: 6, en: 'Ship', zh: '舰船' }, avg7: 127, avg30: 140, avgPrice30: 160000, sell: 162000, sellVol: 1848, buyVol: 49, buyCount: 3 },
        ],
      },
      provider: useRealPrices ? 'fuzzwork' : 'fake',
    },
  };
}

/** Playwright 缓存里的无头 Chrome（chrome-headless-shell），版本新的在前。容器里往往只有它能用。 */
function playwrightHeadlessShells() {
  const dir = join(homedir(), '.cache', 'ms-playwright');
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .filter((name) => name.startsWith('chromium_headless_shell-'))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
    .map((name) => join(dir, name, 'chrome-headless-shell-linux64', 'chrome-headless-shell'));
}

/** 找一个可用的 Chromium 系浏览器。 */
function findBrowser() {
  const programFiles = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)']].filter(Boolean);
  const candidates = [
    process.env.BROWSER,
    ...(process.platform === 'win32'
      ? [
          ...programFiles.map((dir) => join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe')),
          ...programFiles.map((dir) => join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
          process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : null,
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
          ]
        : []),
  ].filter(Boolean);
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
    const probe = spawnSync(name, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0) return name;
  }
  for (const shell of playwrightHeadlessShells()) if (existsSync(shell)) return shell;
  return null;
}

function decodeEntities(text) {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

function main() {
  if (!existsSync(join(ROOT, 'data', 'sde', 'meta.json'))) {
    console.error('没有找到 SDE 数据，请先运行 npm run import');
    process.exitCode = 1;
    return;
  }
  const browser = findBrowser();
  if (!browser) {
    console.error('找不到 Chrome / Edge / Chromium。可以用环境变量 BROWSER 指定浏览器可执行文件的路径。');
    process.exitCode = 1;
    return;
  }
  const { snapshot, useRealPrices } = buildSnapshot();
  const workDir = mkdtempSync(join(tmpdir(), 'eve-indy-ui-smoke-'));
  try {
    // 用真实的 index.html 作模板，只把样式和入口脚本的地址换成测试用的
    const replaceOnce = (text, from, to) => {
      if (!text.includes(from)) throw new Error(`web/index.html 里找不到：${from}`);
      return text.replace(from, to);
    };
    let html = readFileSync(join(ROOT, 'web', 'index.html'), 'utf8');
    html = replaceOnce(html, '<link rel="stylesheet" href="/styles.css">', `<link rel="stylesheet" href="${pathToFileURL(join(ROOT, 'web', 'styles.css')).href}">`);
    html = replaceOnce(
      html,
      '<script type="module" src="/app.js"></script>',
      `<script src="./mock-data.js"></script><script src="${pathToFileURL(join(HERE, 'mock-fetch.js')).href}"></script><script type="module" src="${pathToFileURL(join(ROOT, 'web', 'app.js')).href}"></script><script src="${pathToFileURL(join(HERE, 'interact.js')).href}"></script>`,
    );
    writeFileSync(join(workDir, 'index.html'), html, 'utf8');
    writeFileSync(join(workDir, 'mock-data.js'), `window.__MOCK = ${JSON.stringify(snapshot)};\n`, 'utf8');

    console.log(`浏览器：${browser}`);
    console.log(`价格：${useRealPrices ? '缓存里的真实市场价格' : '确定性的假价格（缓存不足，不影响交互逻辑的验证）'}`);
    const result = spawnSync(
      browser,
      [
        '--headless=new',
        '--disable-gpu',
        // Linux 上以 root 运行（常见于容器）时 Chromium 没有沙箱可用，不加这两项会直接退出
        ...(process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0 ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
        '--no-first-run',
        '--no-default-browser-check',
        `--user-data-dir=${join(workDir, 'profile')}`,
        '--allow-file-access-from-files',
        '--window-size=1500,1000',
        '--virtual-time-budget=60000',
        '--dump-dom',
        `${pathToFileURL(join(workDir, 'index.html')).href}#p=${PRODUCTS[0]}&tab=tree&mode=make`,
      ],
      { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 180_000 },
    );
    const stdout = result.stdout ?? '';
    const match = /<pre id="test-out">([\s\S]*?)<\/pre>/.exec(stdout);
    if (!match) {
      console.error('没有拿到测试结果。浏览器输出：');
      console.error((result.stderr ?? stdout).slice(0, 2000));
      process.exitCode = 1;
      return;
    }
    const report = decodeEntities(match[1]);
    console.log(report);
    const consoleErrors = (result.stderr ?? '').split('\n').filter((line) => /CONSOLE/.test(line) && !/"UI_SMOKE/.test(line));
    if (consoleErrors.length) {
      console.log('\n浏览器控制台：');
      for (const line of consoleErrors.slice(0, 10)) console.log(line.replace(/^.*CONSOLE:\d+\] /, '').slice(0, 300));
    }
    process.exitCode = report.startsWith('UI_SMOKE PASS') && consoleErrors.length === 0 ? 0 : 1;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main();
