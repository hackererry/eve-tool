#!/usr/bin/env node
/**
 * 命令行计算：用真实市场价格算一个成品的成本与利润。
 *
 *   node tools/calc.mjs <成品名或 typeId> [数量] [buy|make|auto] [选项]
 *
 * 成品名可以用中文或英文，可以带空格（数量和模式从末尾识别）。
 * 例：npm run calc -- 地精灵 II 10 make --tree
 *     npm run calc -- "Cap Booster 800" 100 buy --hub=hek
 *
 * 选项：
 *   --hub=jita|amarr|dodixie|rens|hek   贸易枢纽（默认 jita）
 *   --refine=buy|refine|auto            矿物类产物的来源（默认购买；make 模式下也是购买）
 *   --tree                              打印工艺树（前三层）
 *   --limit=N                           原材料列表显示前 N 项（默认 15）
 *   --chars=N                          用 N 个满技能角色并行生产的完成用时与每小时利润（默认 1）
 *
 * 需要先运行过 npm run import（或启动过 npm start）以生成 data/sde。
 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fmtDuration, fmtIsk, fmtPct, fmtQty, fmtUnit } from '../web/format.js';
import { calculate } from '../web/engine.js';
import { defaultCharacter, robustPrice, volumeLimits } from '../web/rules.js';
import { planSchedule } from '../web/schedule.js';
import { HUBS, MarketDataService } from '../src/prices.mjs';
import { Sde } from '../src/sde.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MODE_LABEL = { buy: '购买中间品', make: '全流程自制', auto: '自动择优' };

/** 解析选项；位置参数先原样收起来，名称与数量、模式 的划分见 parsePositional()。 */
function parseArgs(argv) {
  const options = { positional: [], qty: 1, mode: 'buy', hub: 'jita', refine: null, tree: false, limit: 15 };
  for (const arg of argv) {
    if (arg.startsWith('--hub=')) options.hub = arg.slice(6);
    else if (arg.startsWith('--refine=')) options.refine = arg.slice(9);
    else if (arg === '--tree') options.tree = true;
    else if (arg.startsWith('--limit=')) options.limit = Number(arg.slice(8));
    else if (arg.startsWith('--chars=')) options.chars = Number(arg.slice(8));
    else options.positional.push(arg);
  }
  return options;
}

/**
 * 在 SDE 里找一个成品：优先 typeId，其次名称完全相同（不区分大小写与空格），最后取最接近的搜索结果。
 * @returns {{id:number, exact:boolean}|null}
 */
function findProduct(sde, query) {
  const name = query.trim().replace(/\s+/g, ' ');
  if (!name) return null;
  if (/^\d+$/.test(name) && sde.recipesOf(Number(name)).length) return { id: Number(name), exact: true };
  const needle = name.toLowerCase();
  const found = sde.search(name, 50);
  const exact = found.find((item) => item.en.toLowerCase() === needle || item.zh.toLowerCase() === needle);
  if (exact) return { id: exact.id, exact: true };
  return found.length ? { id: found[0].id, exact: false } : null;
}

/**
 * 把位置参数拆成 名称 / 数量 / 模式。成品名里可以带空格（在 Windows 上经 npm 传参时引号会被去掉），
 * 所以从末尾识别：最后一个是 buy / make / auto 就是模式；再往前如果是数字，并且去掉它之后才是对的成品名，就当数量。
 */
function parsePositional(sde, positional) {
  const parts = [...positional];
  let mode = 'buy';
  let qty = 1;
  if (parts.length > 1 && MODE_LABEL[parts.at(-1)]) mode = parts.pop();
  const last = parts.at(-1);
  if (parts.length > 1 && /^\d+$/.test(last)) {
    const asName = findProduct(sde, parts.join(' '));
    const asQuantity = findProduct(sde, parts.slice(0, -1).join(' '));
    // “Cap Booster 800”本身就是一个成品，不能把 800 当成数量
    if (asQuantity && !(asName?.exact)) {
      qty = Number(last);
      parts.pop();
    }
  }
  return { query: parts.join(' '), qty, mode };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.positional.length) {
    console.log('用法: node tools/calc.mjs <成品名或 typeId> [数量] [buy|make|auto] [--hub=...] [--refine=...] [--tree]');
    console.log('例:   npm run calc -- 地精灵 II 10 make --tree');
    process.exitCode = 2;
    return;
  }
  if (!existsSync(join(ROOT, 'data', 'sde', 'meta.json'))) throw new Error('没有找到 SDE 数据，请先运行 npm run import');

  const sde = new Sde(join(ROOT, 'data', 'sde')).load();
  const market = new MarketDataService({ cacheDir: join(ROOT, 'data', 'cache') });
  const hub = HUBS.find((h) => h.id === options.hub);
  if (!hub) throw new Error(`未知贸易枢纽 ${options.hub}，可选：${HUBS.map((h) => h.id).join(', ')}`);
  hub.systemId = sde.systems.find((s) => s[1] === hub.systemName)?.[0];

  const { query, qty, mode } = parsePositional(sde, options.positional);
  const found = findProduct(sde, query);
  if (!found) throw new Error(`找不到名为「${query}」的可生产成品`);
  const productId = found.id;

  const graph = sde.closure(productId);
  const reprocess = sde.reprocessTable();
  // 除工艺树里的物品外，所有可提炼的原料（矿石 / 冰矿 / 卫星矿石）也需要价格，供规划提炼方案
  const ids = [...Object.keys(graph.nodes), ...Object.keys(reprocess.entries)].map(Number);
  const oreIds = Object.entries(reprocess.entries)
    .filter(([, entry]) => entry.k !== 'unrefined')
    .map(([id]) => Number(id));
  const t0 = Date.now();
  const [prices, adjusted, index, volumes] = await Promise.all([market.prices(hub, ids), market.adjustedPrices(), market.indicesFor(hub.systemId), market.volumes(hub, oreIds)]);
  const fetchedMs = Date.now() - t0;

  // 全流程自制 = 中间产物全部自制，矿物类产物仍按市价采购；--refine 可改为买原料自行提炼
  const source = options.refine ?? 'buy';
  const result = calculate({
    productId,
    nodes: graph.nodes,
    reprocess,
    structures: sde.industry.structures,
    rigs: sde.industry.rigs,
    filters: sde.industry.filters,
    decryptors: sde.industry.decryptors,
    priceOf: (typeId, side) => prices.prices[typeId]?.[side] ?? null,
    robustPriceOf: (typeId, side) => robustPrice(prices.prices[typeId], side),
    adjustedOf: (typeId) => adjusted.data[typeId] ?? null,
    volumeOf: (typeId) => volumes.volumes[typeId] ?? null,
    settings: { qty, mode, refineSource: { ore: source, ice: source, moon: source }, costIndex: index.indices },
  });
  const s = result.summary;
  const charCount = Math.max(1, Math.min(20, Number(options.chars) || 1));
  const schedule = planSchedule(result.tasks, Array.from({ length: charCount }, (_, i) => defaultCharacter(`角色 ${i + 1}`)), sde.itemTimeSkills);
  const name = sde.name(productId);
  const zh = sde.type(productId)?.[1];
  const out = [];
  out.push(`${zh && zh !== name ? `${zh} ` : ''}${name} (${productId}) × ${fmtQty(qty)}    ${hub.name}    模式: ${MODE_LABEL[mode]}    价格来源: ${prices.provider}${prices.stale ? '（缓存）' : ''}`);
  out.push(`单件成本 ${fmtIsk(s.unitCost, { compact: false })}    单件净售价 ${fmtIsk(s.sale.net / qty, { compact: false })}    利润 ${fmtIsk(s.profit, { compact: false })} (${fmtPct(s.margin)})    成本利润率 ${fmtPct(s.roi)}    每工时利润 ${fmtIsk(s.profitPerJobHour)}`);
  if (s.marketUnit != null) out.push(`成品市场卖一价 ${fmtUnit(s.marketUnit)}，自制单件成本${s.unitCost <= s.marketUnit ? '低' : '高'} ${fmtPct(Math.abs(1 - s.unitCost / s.marketUnit))}`);
  const b = s.breakdown;
  const parts = [
    ['外购物料', b.purchases],
    ['提炼原料', b.refine],
    ['安装费', b.fees],
    ['发明', b.bpc],
    ['行星关税', b.piTax],
    ['抵扣', -b.credits],
  ].filter(([, v]) => Math.abs(v) >= 0.005);
  out.push(`成本构成: ${parts.map(([label, v]) => `${label} ${fmtIsk(v, { compact: false })}`).join(' | ')}    工序 ${b.jobs} 个，串行约 ${fmtDuration(s.jobSeconds)}`);
  if (schedule.scheduled.length) {
    const hours = schedule.makespan / 3600;
    out.push(
      `并行生产（${charCount} 个满技能角色）：完成用时 ${fmtDuration(schedule.makespan)}，单线串行 ${fmtDuration(schedule.totalWork)}，整体每小时利润 ${fmtIsk(s.profit / hours)}，每日利润 ${fmtIsk((s.profit * 24) / hours)}${schedule.unscheduled.length ? `；${schedule.unscheduled.length} 道工序没有角色能满足技能要求` : ''}`,
    );
  }
  out.push(`星系成本指数 ${hub.systemName}: 制造 ${(index.indices.manufacturing * 100).toFixed(2)}%  反应 ${(index.indices.reaction * 100).toFixed(2)}%  发明 ${(index.indices.invention * 100).toFixed(2)}%  拷贝 ${(index.indices.copying * 100).toFixed(2)}%`);

  out.push(`\n外购物料（共 ${result.purchases.length} 种，合计 ${fmtIsk(result.purchases.reduce((sum, p) => sum + p.cost, 0), { compact: false })}）:`);
  for (const p of result.purchases.slice(0, options.limit)) {
    out.push(`  ${fmtIsk(p.cost, { compact: false }).padStart(16)}  ${fmtQty(p.qty).padStart(14)}  ${fmtUnit(p.qty > 0 ? p.cost / p.qty : 0).padStart(10)}  ${p.zh && p.zh !== p.en ? `${p.zh} ${p.en}` : p.en}`);
  }
  if (result.purchases.length > options.limit) out.push(`  … 另有 ${result.purchases.length - options.limit} 种`);

  for (const [family, plan] of Object.entries(result.refinePlans)) {
    out.push(`\n${plan.informational ? '参考：若自行提炼' : '提炼方案'} ${family}: 提炼率 ${fmtPct(result.refineYield, 1)}，原料成本 ${fmtIsk(plan.oreCost, { compact: false })}，盈余抵扣 ${fmtIsk(plan.surplusCredit, { compact: false })}，净成本 ${fmtIsk(plan.netCost, { compact: false })}${(plan.purchaseCost ?? 0) > 0 ? `，缺口直接购买 ${fmtIsk(plan.purchaseCost, { compact: false })}` : ''}${plan.converged ? '' : '（未完全收敛）'}`);
    for (const m of plan.materials) {
      const unmet = (plan.unmet ?? []).some((item) => item.id === m.id);
      out.push(`  ${sde.name(m.id).padEnd(22)} 需求 ${fmtQty(m.demand).padStart(12)}  产量 ${fmtQty(m.produced).padStart(12)}${m.shortfall > 0 ? `  直接购买 ${unmet ? '买不到' : fmtQty(m.shortfall).padStart(12)}` : ''}  单位成本 ${fmtUnit(m.unit).padStart(10)}  市价 ${fmtUnit(result.helpers.buyUnit(m.id)).padStart(10)}  用 ${reprocess.entries[m.srcId]?.n ?? m.srcId} × ${fmtQty(m.batches)} 批`);
    }
  }
  if (result.missing.length) out.push(`\n没有市场价格的物品: ${result.missing.slice(0, 20).map((id) => sde.name(id)).join(', ')}${result.missing.length > 20 ? ' …' : ''}`);

  const limits = volumeLimits(result.settings);
  for (const [family, plan] of Object.entries(result.refinePlans)) {
    if (!plan || plan.informational) continue;
    const excludedBy = (reason) => (plan.excludedOres ?? []).filter((item) => item.reason === reason).length;
    const statusText =
      plan.volumeStatus === 'strict'
        ? `已按成交量约束(<${limits.strictDays}天)`
        : plan.volumeStatus === 'relaxed'
          ? `已放宽到${limits.maxDays}天以内`
          : plan.volumeStatus === 'supplement'
            ? `${limits.maxDays}天内可买的矿石不够提炼，缺口已改为直接购买`
            : '';
    if (statusText) {
      const excluded = plan.excludedOres?.length
        ? `，已剔除 ${plan.excludedOres.length} 种矿石（无成交 ${excludedBy('noVolume')}、采购超过 ${limits.maxDays} 天 ${excludedBy('overMax')}、近 30 天低成交天数达到 ${limits.lowDays} ${excludedBy('unstable')}）`
        : '';
      out.push(`提炼[${family}] 成交量约束: ${statusText}${excluded}`);
    }
    for (const ore of (plan.ores ?? []).slice(0, 8)) {
      const days = ore.days != null ? (Number.isFinite(ore.days) ? `${ore.days.toFixed(1)} 天` : '∞') : '—';
      const lowDays = ore.lowDays == null ? '—' : `低于均值${limits.lowPercent}% ${ore.lowDays} 天`;
      out.push(`  ${sde.name(ore.srcId).padEnd(32)} 批数 ${fmtQty(ore.batches).padStart(10)}  7日均量 ${fmtQty(ore.avg7 ?? 0).padStart(12)}  30日均量 ${fmtQty(ore.avg30 ?? 0).padStart(12)}  ${lowDays}  采购 ${days}`);
    }
  }
  if (options.tree) {
    out.push('\n工艺树:');
    const print = (node, depth) => {
      const d = node.detail ?? {};
      const extra = node.kind === 'make' ? `run ${fmtQty(d.runs ?? d.cycles)}${d.fee ? `，安装费 ${fmtIsk(d.fee)}` : ''}` : node.kind === 'buy' ? `单价 ${fmtUnit(node.unitCost)}` : node.src ? `精炼自 ${sde.name(node.src)}` : '提炼';
      out.push(`${'    '.repeat(depth)}${node.en}${node.zh && node.zh !== node.en ? `（${node.zh}）` : ''} × ${fmtQty(node.qty)}  [${node.kind}] ${fmtIsk(node.cost, { compact: false })}  ${extra}`);
      if (depth < 2) for (const child of node.children) print(child, depth + 1);
    };
    print(result.root, 0);
  }
  out.push(`\n计算用时 ${Date.now() - t0 - fetchedMs} ms（取价 ${fetchedMs} ms）`);
  console.log(out.join('\n'));
}

main().catch((err) => {
  console.error(`计算失败: ${err.message}`);
  process.exitCode = 1;
});
