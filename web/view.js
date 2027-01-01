/** 各标签页的渲染。只把计算结果画到页面上，不保存状态；用户的操作通过 actions 回调交给 app.js。 */
import { clamp, fmtDuration, fmtInt, fmtIsk, fmtPct, fmtQty, fmtSigned, fmtUnit, fmtVol, h } from './format.js';
import { CLASS_LABELS, PI_COLONY, PI_P0_PLANETS, REFINE_FAMILIES, allocateByShare, mineralBuyRatio, planetaryScheduleForPlanets, planetsForPi, volumeLimits } from './rules.js';
import { sourceCandidates } from './refine.js';

const KIND_LABEL = { manufacture: '制造', reaction: '反应', pi: '行星' };
const ACTIVITY_LABEL = { manufacturing: '蓝图制造', reaction: '反应', pi: '行星开发', unrefined: '未精炼路线' };
/** 原材料汇总中各类别的显示顺序。 */
const RAW_ORDER = ['ore', 'ice_ore', 'moon_ore', 'gas', 'pi0', 'salvage', 'datacore', 'decryptor', 'relic', 'mineral', 'ice_product', 'moon_raw', 'moon_processed', 'moon_advanced'];
const buySideLabel = (side) => (side === 'buy' ? '买一价' : '卖一价');
/** 矿物类产物（矿物 / 冰矿产物 / 卫星原材料）：直接购买时受“买单价格比例”设置影响。 */
const MINERAL_CLASSES = new Set(['mineral', 'ice_product', 'moon_raw']);

/**
 * 按买一价采购的说明。矿物类产物按“买单价格比例”设置：100% 是在市场挂买单收购（含经纪费），
 * 低于 100% 视为场外直接收购（不经过市场，不付挂单费用），高于 100% 仍按挂单收购计。
 */
function buyBasisText(buySide, mineralRatio, mineral) {
  if (buySide !== 'buy') return `按${buySideLabel(buySide)}采购`;
  if (mineral && mineralRatio !== 100) {
    return mineralRatio < 100
      ? `按买一价 × ${mineralRatio}% 收购（场外直接收购，不含挂单费）`
      : `按买一价 × ${mineralRatio}% 挂单收购（含经纪费）`;
  }
  return `按${buySideLabel(buySide)}采购（挂单收购，含经纪费）`;
}

/** 矿物类产物按比例收购时附在“直接购买补足提炼缺口”后面的说明；比例是 100% 或不是矿物类产物时为空。 */
function mineralRatioNote(buySide, mineralRatio, mineral) {
  if (buySide !== 'buy' || !mineral || mineralRatio === 100) return '';
  return mineralRatio < 100 ? `（按买一价 × ${mineralRatio}% 场外直接收购，不含挂单费）` : `（按买一价 × ${mineralRatio}% 挂单收购，含经纪费）`;
}

// ---- 提示框 -----------------------------------------------------------------------
let tooltip = null;

export function initTooltip(element) {
  tooltip = element;
}

/** 设置元素内容。与 replaceChildren 不同，会忽略 null / false，而不是把它们渲染成文字。 */
export function setContent(el, ...children) {
  // 每次渲染都会新建滚动容器（.table-wrap），直接替换会让滚动位置归零（展开/折叠时跳到顶部）；
  // 窄屏布局下滚动条在整个页面上，清空内容的一瞬间页面高度塌缩还会让浏览器夹取 / 锚定 window 滚动位置。
  // 这里先记下各滚动区域和整页的滚动位置，渲染完再还原。
  const scrolled = [...el.querySelectorAll('.table-wrap')].map((node) => [node.scrollTop, node.scrollLeft]);
  const pageX = window.scrollX;
  const pageY = window.scrollY;
  el.replaceChildren();
  for (const child of children.flat(Infinity)) if (child != null && child !== false) el.append(child);
  if (scrolled.length) {
    [...el.querySelectorAll('.table-wrap')].forEach((node, index) => {
      const saved = scrolled[index];
      if (!saved) return;
      node.scrollTop = saved[0];
      node.scrollLeft = saved[1];
    });
  }
  if (window.scrollX !== pageX || window.scrollY !== pageY) window.scrollTo(pageX, pageY);
}

/** 给元素加上悬停 / 聚焦提示。text() 返回提示内容的节点数组。 */
export function withTip(element, text) {
  const place = (x, y) => {
    tooltip.style.left = `${Math.max(8, Math.min(window.innerWidth - tooltip.offsetWidth - 8, x))}px`;
    tooltip.style.top = `${Math.max(8, Math.min(window.innerHeight - tooltip.offsetHeight - 8, y))}px`;
  };
  const show = (event) => {
    if (!tooltip) return;
    tooltip.replaceChildren(...text());
    tooltip.hidden = false;
    if (event.clientX === 0 && event.clientY === 0) {
      const rect = element.getBoundingClientRect();
      place(rect.left, rect.bottom + 6);
    } else place(event.clientX + 12, event.clientY + 16);
  };
  const hide = () => void (tooltip && (tooltip.hidden = true));
  element.addEventListener('pointerenter', show);
  element.addEventListener('pointermove', (event) => void (!tooltip?.hidden && place(event.clientX + 12, event.clientY + 16)));
  element.addEventListener('pointerleave', hide);
  element.addEventListener('focus', show);
  element.addEventListener('blur', hide);
  return element;
}

const tipValue = (value, label) => () => [h('strong', null, fmtIsk(value)), label];

/** 条形列表的一行：名称 | 条 | 数值 | 占比。全部使用同一种颜色，靠行标签区分。 */
function barRow({ name, value, max, share, tip }) {
  const row = h(
    'div',
    { class: 'bar-row', tabindex: '0', role: 'img', 'aria-label': `${name}：${fmtIsk(value, { compact: false })}` },
    h('span', { class: 'bar-name' }, name),
    h('span', { class: 'bar-track' }, h('i', { class: 'bar-fill', style: { width: `${max > 0 ? clamp(value / max, 0, 1) * 100 : 0}%` } })),
    h('span', { class: 'bar-value' }, fmtIsk(value, { compact: false })),
    h('span', { class: 'bar-share' }, share == null ? '' : fmtPct(share)),
  );
  return withTip(row, tipValue(value, tip ?? name));
}

const table = (head, body, foot) => {
  const wrap = h('div', { class: 'table-wrap' });
  const el = h('table', null, head && h('thead', null, h('tr', null, ...head.map(([label, numeric]) => h('th', { class: numeric ? 'num' : null, scope: 'col' }, label)))));
  if (body) el.append(h('tbody', null, ...body));
  if (foot) el.append(h('tfoot', null, ...foot));
  wrap.append(el);
  return wrap;
};

const tile = (label, value, note, { hero = false } = {}) =>
  h('div', { class: `tile${hero ? ' tile-hero' : ''}` }, h('div', { class: 'tile-label' }, label), h('div', { class: 'tile-value' }, value), note ? h('div', { class: 'tile-note' }, note) : null);

// ---- 汇总 -------------------------------------------------------------------------
export function renderSummary(container, result, nameOf = () => '', options = {}) {
  const { productsCollapsed = false, onToggleProducts = null, avgPriceOf = () => null } = options;
  const s = result.summary;
  const list = result.products ?? [];
  const one = list.length === 1 ? list[0] : null;
  if (!list.length) {
    container.replaceChildren();
    return;
  }
  const profitState = s.profit > 0.005 ? 'is-profit' : s.profit < -0.005 ? 'is-loss' : 'is-flat';
  const chip = h('div', { class: `status-chip ${profitState}` }, s.profit > 0.005 ? '盈利' : s.profit < -0.005 ? '亏损' : '持平');
  const costRatio = s.sale.net > 0 ? clamp(s.totalCost / s.sale.net, 0, 1) : null;
  const saving = one && one.marketUnit != null && one.marketUnit > 0 ? 1 - one.unitCost / one.marketUnit : null;
  setContent(
    container,
    h(
      'div',
      { class: 'tile tile-hero' },
      h('div', { class: 'tile-label' }, one ? `${nameOf(one.id)} × ${fmtQty(one.qty)} 的总利润` : `${list.length} 种成品的合计利润`),
      h('div', { class: 'tile-value' }, fmtIsk(s.profit)),
      h('div', { class: 'tile-hero-row' }, chip, one ? h('span', { class: 'tile-note' }, `单件 ${fmtSigned(one.profit / one.qty, fmtIsk)}`) : h('span', { class: 'tile-note' }, `单线串行 ${fmtDuration(s.jobSeconds)}`)),
      costRatio == null ? null : h('div', { class: 'meter', role: 'img', 'aria-label': `成本占售价 ${fmtPct(costRatio)}` }, h('i', { style: { width: `${costRatio * 100}%`, background: s.profit < 0 ? 'var(--critical)' : null } })),
      h('div', { class: 'tile-note' }, costRatio == null ? '成品没有市场挂单，无法计算利润率' : `成本占净售价 ${fmtPct(costRatio)}`),
    ),
    tile(
      '单件成本',
      one ? fmtIsk(one.unitCost) : '—',
      `${one ? `共 ${fmtQty(one.qty)} 件，合计 ${fmtIsk(one.totalCost)}` : `合计 ${fmtIsk(s.totalCost)}`}${s.excess > 0.005 ? `；含余料盈余 ${fmtIsk(s.excess)}（未抵成负成本）` : ''}`,
    ),
    tile('成品总体积', fmtVol(s.totalVolume), one ? `单件 ${fmtVol(one.unitVolume)} × ${fmtQty(one.qty)} 件` : `${list.length} 种成品合计`),
    tile(
      '单位体积利润',
      s.profitPerVolume == null ? '—' : `${fmtIsk(s.profitPerVolume)}/m³`,
      s.totalVolume > 0 ? `利润 ÷ 成品总体积 ${fmtVol(s.totalVolume)}` : '成品体积为 0，无法计算',
    ),
    tile('单件净售价', one ? fmtIsk(one.sale.net / one.qty) : '—', one ? `市场卖一价 ${fmtUnit(one.marketUnit)}，已扣税费` : `合计 ${fmtIsk(s.sale.net)}`),
    tile('利润率', fmtPct(s.margin), '利润 ÷ 净售价'),
    tile('成本利润率', fmtPct(s.roi), '利润 ÷ 成本'),
    tile('单线每小时利润', s.jobSeconds > 0 ? fmtIsk(s.profit / (s.jobSeconds / 3600)) : '—', '利润 ÷ 全部工序串行运行的时间，不考虑角色任务槽；多角色的每小时利润见“任务安排”'),
    saving == null ? null : tile('与直接购买成品相比', fmtPct(saving, 1), saving >= 0 ? '自制单件成本比市场价低' : '自制单件成本比市场价高'),
    one
      ? null
      : h(
          'div',
          { class: 'tile tile-wide' },
          h(
            'div',
            { class: 'tile-head' },
            h('div', { class: 'tile-label' }, `各成品（${fmtInt(list.length)} 种）`),
            options.onToggleProducts
              ? h(
                  'button',
                  { type: 'button', class: 'btn btn-sm', 'aria-expanded': options.productsCollapsed ? 'false' : 'true', onclick: options.onToggleProducts },
                  options.productsCollapsed ? '展开' : '收起',
                )
              : null,
          ),
          options.productsCollapsed
            ? h('p', { class: 'hint', style: { marginTop: '6px' } }, `已折叠 ${fmtInt(list.length)} 种成品的收益明细（仍参与计算，合计见上方）。`)
            : table(
                [['成品'], ['数量', true], ['单件成本', true], ['单件净售价', true], ['体积', true], ['单位体积利润', true], ['利润', true], ['利润率', true]],
                list.map((p) => {
                  const unitNet = p.sale.net / p.qty;
                  const avgPrice30 = avgPriceOf(p.id);
                  // 单件净售价与 30 日日均价格偏离超过 50% 时标红提示
                  const abnormal = avgPrice30 > 0 && Math.abs(unitNet - avgPrice30) / avgPrice30 > 0.5;
                  return h(
                    'tr',
                    null,
                    h('td', null, h('span', { class: 'zh' }, nameOf(p.id))),
                    h('td', { class: 'num' }, fmtQty(p.qty)),
                    h('td', { class: 'num' }, fmtIsk(p.unitCost)),
                    h(
                      'td',
                      {
                        class: 'num',
                        style: abnormal ? { color: 'var(--text-bad)', fontWeight: 600 } : null,
                        title: avgPrice30 > 0 ? `30日成交量加权均价 ${fmtUnit(avgPrice30)}${abnormal ? '，偏离超过 50%' : ''}` : null,
                      },
                      p.sale.net > 0 ? fmtIsk(unitNet) : '—',
                    ),
                    h('td', { class: 'num', title: `单件 ${fmtVol(p.unitVolume)}` }, fmtVol(p.totalVolume)),
                    h('td', { class: 'num' }, p.profitPerVolume == null ? '—' : `${fmtIsk(p.profitPerVolume)}/m³`),
                    h('td', { class: `num ${p.profit >= 0 ? 'pos' : 'neg'}` }, fmtSigned(p.profit, fmtIsk)),
                    h('td', { class: 'num' }, fmtPct(p.margin)),
                  );
                }),
              ),
        ),
  );
}

// ---- 工艺树 -----------------------------------------------------------------------
function flatten(root, expanded) {
  const rows = [];
  const visit = (node, depth, key) => {
    const hasChildren = node.children.length > 0;
    rows.push({ node, depth, key, hasChildren });
    if (hasChildren && expanded.has(key)) node.children.forEach((child, i) => visit(child, depth + 1, `${key}.${i}`));
  };
  visit(root, 0, 'r');
  return rows;
}

function detailText(node, buySide, mineralRatio = 100) {
  const d = node.detail;
  if (node.kind === 'none') return '没有市场价格，也没有可用的配方';
  if (node.kind === 'buy') {
    if (d?.source === 'pi0') return '本星球开采的行星原料，按设定单价计入';
    // 矿物类产物：节点带 family；提炼缺口的购买子节点 family 为空，按物品类别判断
    const mineral = node.family != null || MINERAL_CLASSES.has(node.cls);
    if (d?.shortfall) return `直接购买补足提炼缺口：成交量上限内可买的矿石不够提炼${mineralRatioNote(buySide, mineralRatio, mineral)}`;
    return buyBasisText(buySide, mineralRatio, mineral);
  }
  if (node.kind === 'refine') {
    if (node.family) {
      const bought = node.children.find((child) => child.detail?.shortfall);
      return bought ? `由原料提炼 ${fmtQty(node.qty - bought.qty)} 个，另直接购买 ${fmtQty(bought.qty)} 个，用量见“提炼方案”` : '由原料提炼，用量见“提炼方案”';
    }
    const parts = [`精炼 ${fmtQty(d.batches)} 批，提炼率 ${fmtPct(d.yield, 0)}`];
    if (d.credit) parts.push(`副产品抵扣 ${fmtIsk(d.creditApplied ?? d.credit)}`);
    if (d.surplusExcess > 0.005) parts.push(`余料盈余 ${fmtIsk(d.surplusExcess)}`);
    return parts.join('，');
  }
  const parts = [];
  if (d.activity === 'pi') {
    parts.push(`${fmtQty(d.cycles)} 个周期`);
    if (d.piTax) parts.push(`关税 ${fmtIsk(d.piTax)}`);
  } else {
    parts.push(`${ACTIVITY_LABEL[d.activity]} · ${fmtQty(d.runs)} run${d.jobs > 1 ? `（${d.jobs} 个任务）` : d.scaled ? '（按比例折算）' : ''}`);
    if (d.activity === 'manufacturing') parts.push(`ME ${d.me}% · TE ${d.te}%`);
    parts.push(`安装费 ${fmtIsk(d.fee)}`);
    if (d.bpc?.total) parts.push(`蓝图 ${fmtIsk(d.bpc.total)}`);
  }
  parts.push(fmtDuration(d.timeSec));
  if (d.noCharacter) parts.push('没有角色满足技能要求');
  const appliedSurplus = d.surplusCreditApplied ?? d.surplusCredit;
  if (appliedSurplus > 0.005) parts.push(`余量抵扣 ${fmtIsk(appliedSurplus)}`);
  if (d.surplusExcess > 0.005) parts.push(`余料盈余 ${fmtIsk(d.surplusExcess)}`);
  return parts.join(' · ');
}

const optionLabel = (option, qty) => {
  const unit = option.available ? fmtUnit(option.cost / qty) : '';
  if (option.kind === 'buy') return option.available ? `购买 ${unit}` : '购买 · 无价格';
  if (option.kind === 'make') return `${KIND_LABEL[option.k] ?? '自制'} ${unit}`;
  return option.family ? `提炼 ${unit}` : `精炼（未精炼路线） ${unit}`;
};

/** option 是否就是节点当前选定的获取方式。 */
const sameOption = (node, option) => {
  if (option.kind !== node.kind) return false;
  if (option.kind === 'make') return option.recipe === node.recipe;
  if (option.kind === 'refine') return option.family ? node.viaFamily : !node.viaFamily && option.src === node.src;
  return true;
};

/**
 * @param {HTMLElement} container
 * @param {object} result calculate() 的结果
 * @param {{expanded:Set<string>, buySide:string, mineralRatio?:number, isPinned:Function, toggle:Function, choose:Function, reset:Function}} args
 *   mineralRatio：矿物类产物购买时的买单价格比例（%），只在 buySide 为 buy 时生效
 */
export function renderTree(container, result, { expanded, buySide, mineralRatio = 100, isPinned, toggle, choose, reset }) {
  const root = result.root;
  const rows = flatten(root, expanded);
  const body = rows.map(({ node, depth, key, hasChildren }) => {
    const chosen = node.options.find((option) => sameOption(node, option));
    // 矿物类产物的“购买 / 提炼”按整类切换，不属于对单个物品的固定
    const pinned = isPinned(node.id) && !node.family;
    const options = node.options.map((option) =>
      h('button', {
        type: 'button',
        class: `opt${option === chosen ? ' is-on' : ''}${option === chosen && !pinned ? ' is-auto' : ''}`,
        disabled: option.available ? null : true,
        title: option === chosen && !pinned ? '当前为按设置自动选择；点击其它方式可固定' : null,
        onclick: option.available ? () => choose(node, option) : null,
      }, optionLabel(option, node.qty)),
    );
    if (pinned) options.push(h('button', { class: 'reset', type: 'button', title: '恢复为按默认方式自动选择', onclick: () => reset(node) }, '↺'));
    const share = root.cost > 0 ? clamp(node.cost / root.cost, 0, 1) : 0;
    return h(
      'tr',
      { class: `${node === root ? 'is-root' : ''}${node.kind === 'none' ? ' is-none' : ''}${node.children.length ? '' : ' is-leaf'}` },
      h('td', null,
        h('div', { class: 'name', style: { paddingLeft: `${depth * 18}px` } },
          hasChildren
            ? h('button', { class: 'twist', type: 'button', 'aria-label': expanded.has(key) ? '折叠' : '展开', 'aria-expanded': expanded.has(key) ? 'true' : 'false', onclick: () => toggle(key) }, expanded.has(key) ? '▾' : '▸')
            : h('span', { class: 'twist-off' }),
          h('span', { class: 'zh' }, node.zh || node.en),
          node.zh && node.zh !== node.en ? h('span', { class: 'en' }, node.en) : null,
          node.fallback ? h('span', { class: 'fallback', title: '指定的获取方式不可用，已回退到其它方式' }, '已回退') : null,
        )),
      h('td', { class: 'num' }, fmtQty(node.qty)),
      h('td', { class: 'options' }, ...options),
      h('td', { class: 'num' }, fmtUnit(node.unitCost)),
      h('td', { class: 'num' }, fmtIsk(node.cost, { compact: false })),
      h('td', null, h('span', { class: 'share' }, h('span', { class: 'bar' }, h('i', { style: { width: `${share * 100}%` } })), h('span', { class: 'num muted' }, fmtPct(share)))),
      h('td', { class: 'detail' }, detailText(node, buySide, mineralRatio)),
    );
  });
  setContent(container, table(
    [['物品'], ['需求', true], ['获取方式（点击切换）'], ['单价', true], ['小计', true], ['占比'], ['工序说明']],
    body,
  ));
}

// ---- 行星开发各级产物 --------------------------------------------------------------
/**
 * 自产行星产物（四级→一级）按层级的表格；没有自产行星产物时返回空数组。
 * p1（可选）：一级行星产物的星球分配 —— { total: 星球总数或 null, rows: 与一级产物逐项对应的 { share, exact, planets }, control: 标题行右侧的输入框 }。
 */
function planetaryBlocks(result, { showOwn = false, p1 = null } = {}) {
  const tiers = result.planetary?.tiers ?? [];
  if (!tiers.length) return [];
  const head = showOwn
    ? [['产物'], ['需求数量', true], ['周期', true], ['单件成本', true], ['成本小计（含下级）', true], ['本级新增', true]]
    : [['产物'], ['需求数量', true], ['周期', true], ['单件成本', true], ['成本小计（含下级）', true]];
  return tiers.map((tier) => {
    const allocation = p1 && tier.cls === 'pi1' ? p1 : null;
    const isP1 = allocation?.rows?.length === tier.items.length;
    // 精确值固定保留两位小数：fmtQty 对 1000 以上的数只显示整数，会和取整后的分配结果对不上
    const exactText = (row) => (row.exact == null ? null : `按比例 ${(Math.round(row.exact * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} 颗`);
    const planetText = (row) => (row.planets == null ? '—' : fmtInt(row.planets));
    const planetTitle = (row) => exactText(row) ?? '填写「一级产物星球总数」后按占比分配';
    const columns = head.concat(isP1 ? [['一级占比', true], ['所需星球数', true]] : []);
    const body = tier.items.map((item, index) => {
      const row = isP1 ? allocation.rows[index] : null;
      return h('tr', null,
        h('td', null, h('span', { class: 'zh' }, item.zh || item.en), item.zh && item.zh !== item.en ? h('span', { class: 'en' }, item.en) : null),
        h('td', { class: 'num' }, fmtQty(item.qty)),
        h('td', { class: 'num' }, fmtQty(item.cycles)),
        h('td', { class: 'num' }, item.qty > 0 ? fmtUnit(item.unitCost) : '—'),
        h('td', { class: 'num' }, fmtIsk(item.cost, { compact: false })),
        showOwn ? h('td', { class: 'num' }, fmtIsk(item.own, { compact: false })) : null,
        row ? h('td', { class: 'num', title: exactText(row) }, fmtPct(row.share, row.share < 0.01 ? 2 : 1)) : null, // 不到 1% 的多显示一位小数，避免显示成 0.0%
        row ? h('td', { class: 'num', title: planetTitle(row) }, planetText(row)) : null,
      );
    });
    const foot = isP1
      ? [
          h('tr', null,
            h('td', null, '合计'),
            h('td', { class: 'num' }, fmtQty(tier.items.reduce((sum, item) => sum + item.qty, 0))),
            h('td', { class: 'num' }, fmtQty(tier.items.reduce((sum, item) => sum + item.cycles, 0))),
            h('td'),
            h('td', { class: 'num' }, fmtIsk(tier.cost, { compact: false })),
            showOwn ? h('td', { class: 'num' }, fmtIsk(tier.ownCost, { compact: false })) : null,
            h('td', { class: 'num' }, '100%'),
            h('td', { class: 'num' }, allocation.total == null ? '—' : fmtInt(allocation.total)),
          ),
        ]
      : null;
    return h(
      'div',
      { class: 'group' },
      h(
        'h3',
        { style: isP1 && allocation.control ? { alignItems: 'center' } : null }, // 带输入框时标题与输入框垂直居中
        tier.label,
        h(
          'span',
          { class: 'muted', style: isP1 && allocation.control ? { marginRight: 'auto' } : null },
          `${tier.items.length} 种 · 含下级成本 ${fmtIsk(tier.cost, { compact: false })}${tier.ownCost > 0.005 ? ` · 本级新增 ${fmtIsk(tier.ownCost, { compact: false })}` : ''}`,
        ),
        isP1 ? allocation.control : null,
      ),
      table(columns, body, foot),
      h(
        'p',
        { class: 'hint' },
        isP1
          ? '一级占比 = 该产物需求数量 ÷ 一级行星产物需求总量（一级产物配方都相同，按数量、周期或设施工时算结果一致）。填写星球总数后按占比取整分配，合计等于总数；占比不足一颗的产物可能是 0 颗（悬停可看精确值）。这个总数只用于一级产物之间，与产线排布里的星球数无关。成本小计含下级产物与 P0 行星原料采购，各层不能相加。'
          : '成本小计含下级产物与 P0 行星原料采购，各层不能相加；P0 行星原料与产线排布见本页下方。',
      ),
    );
  });
}

// ---- 原材料汇总 -------------------------------------------------------------------
/**
 * 「原材料汇总」页：按类别列出外购物料的采购清单（数量、单价、成本、体积），
 * 发明用的数据核心、解码器也作为外购物料按物料汇总列入（不按产物拆分）。
 * 行星原料（P0）与行星产物见「行星产物」页，这里不再重复列。
 */
export function renderRaw(container, result) {
  const isPlanetaryRaw = (p) => p.cls === 'pi0';
  const planetaryPurchases = result.purchases.filter(isPlanetaryRaw);
  const directPurchases = result.purchases.filter((p) => !isPlanetaryRaw(p));
  const groups = result.rawGroups.filter((g) => g.cls !== 'pi0');
  if (!groups.length && !planetaryPurchases.length) {
    setContent(container, h('div', { class: 'empty' }, '没有需要外购的物料。'));
    return;
  }
  const sumCost = (list) => list.reduce((sum, p) => sum + p.cost, 0);
  const sumVolume = (list) => list.reduce((sum, p) => sum + (p.volume ?? 0), 0);
  const total = sumCost(directPurchases);
  const totalVolume = sumVolume(directPurchases);
  const planetaryTotal = sumCost(planetaryPurchases);
  const planetaryVolume = sumVolume(planetaryPurchases);
  const largest = Math.max(...groups.map((g) => g.cost), 0);
  const rank = new Map(RAW_ORDER.map((cls, i) => [cls, i]));
  const sortedGroups = [...groups].sort((a, b) => (rank.get(a.cls) ?? 99) - (rank.get(b.cls) ?? 99) || b.cost - a.cost);
  const hasInventionMaterials = directPurchases.some((p) => p.cls === 'datacore' || p.cls === 'decryptor');
  const notes = [];
  if (planetaryPurchases.length) {
    notes.push(
      `行星原料（P0）${planetaryPurchases.length} 种不在此列出（合计 ${fmtIsk(planetaryTotal, { compact: false })} ISK，体积 ${fmtVol(planetaryVolume)}），详见“行星产物”页；含行星原料的外购物料合计 ${fmtIsk(total + planetaryTotal, { compact: false })} ISK、总体积 ${fmtVol(totalVolume + planetaryVolume)}。`,
    );
  }
  if (result.planetary?.tiers?.length || result.planetary?.direct?.length) notes.push('行星产物（直接使用的行星材料、各级需求与产线排布）见“行星产物”页。');
  setContent(container,
    h('div', { class: 'pane-head' }, h('h2', null, '外购物料按类别'), h('span', { class: 'muted' }, `合计 ${fmtIsk(total, { compact: false })} ISK · ${directPurchases.length} 种 · 总体积 ${fmtVol(totalVolume)}${hasInventionMaterials ? '。发明用的数据核心、解码器已按物料汇总列入，金额同时计入成本构成的“发明（T2 蓝图）”' : ''}`)),
    h('div', { class: 'bars' }, ...groups.map((g) => barRow({ name: g.label, value: g.cost, max: largest, share: total > 0 ? g.cost / total : 0 }))),
    ...sortedGroups.map((g) =>
      h('div', { class: 'group' },
        h('h3', null, g.label, h('span', { class: 'muted' }, `${g.items.length} 种 · ${fmtIsk(g.cost, { compact: false })} · 体积 ${fmtVol(g.volume ?? 0)}`)),
        table(
          [['物品'], ['数量', true], ['单价', true], ['成本', true], ['体积', true]],
          g.items.map((p) =>
            h('tr', null,
              h('td', null, h('span', { class: 'zh' }, p.zh || p.en), p.zh && p.zh !== p.en ? h('span', { class: 'en' }, p.en) : null),
              h('td', { class: 'num' }, fmtQty(p.qty)),
              h('td', { class: 'num' }, p.qty > 0 ? fmtUnit(p.cost / p.qty) : '—'),
              h('td', { class: 'num' }, fmtIsk(p.cost, { compact: false })),
              h('td', { class: 'num', title: p.unitVolume != null ? `单件 ${fmtVol(p.unitVolume)}` : null }, fmtVol(p.volume ?? 0)),
            )),
        ),
      )),
    ...notes.map((text) => h('p', { class: 'hint' }, text)),
  );
}

// ---- 中间产物 ---------------------------------------------------------------------
/** 蓝图种类：反应公式 / 发明得到的 T2 蓝图副本 / 可研究的 T1 蓝图原图 / 其它（势力、故事线、T3 等蓝图副本）。 */
const blueprintLabel = (item) => (item.k === 'reaction' ? '反应公式' : item.tech === 2 ? 'T2 蓝图副本' : item.bpo ? 'T1 蓝图原图' : '其它蓝图副本');
/** 「下游用途」一格最多直接列出几种物品，更多的收进鼠标悬停提示。 */
const CONSUMERS_SHOWN = 5;

/**
 * 「中间产物」标签页：工艺树里选择自制的反应产物与组件，按“物品 + 配方”合并后的清单（数据见 engine.js 的 summarizeIntermediates）。
 * @param {HTMLElement} container
 * @param {object} result calculate() 的结果
 */
export function renderIntermediates(container, result) {
  const items = result.intermediates ?? [];
  if (!items.length) {
    setContent(container, h('div', { class: 'empty' }, '没有自制的中间产物。工艺树里的中间物品都是直接购买的，或者只有行星开发产物（见“行星产物”页）。'));
    return;
  }
  const groups = [
    ['reaction', '一级反应产物（moon_processed）', '一级反应', (item) => item.k === 'reaction' && item.cls === 'moon_processed'],
    ['reaction', '二级反应产物（moon_advanced）', '二级反应', (item) => item.k === 'reaction' && item.cls !== 'moon_processed'],
    ['manufacture', '制造的中间产物（组件等）', '制造', (item) => item.k === 'manufacture'],
  ]
    .map(([k, label, short, test]) => ({ label, short, items: items.filter(test) }))
    .filter((group) => group.items.length);
  const sum = (list, key) => list.reduce((total, item) => total + item[key], 0);
  const spanText = (seconds) => {
    if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return '—';
    if (seconds < 60) return `${Math.round(seconds)} 秒`;
    if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟`;
    return fmtDuration(seconds);
  };
  const head = [['物品'], ['run 数', true], ['单 run 时长', true], ['总时长（单槽）', true], ['需求数量', true], ['产量', true], ['蓝图参数'], ['单位成本', true], ['成本小计（含下级）', true], ['安装费', true], ['发明（蓝图）', true], ['下游用途']];
  const consumerText = (consumer) => `${consumer.final ? '（成品）' : ''}${consumer.zh || consumer.en} ${fmtQty(consumer.qty)}`;
  setContent(container,
    h('div', { class: 'pane-head' },
      h('h2', null, '自制中间产物'),
      h('span', { class: 'muted' }, `${groups.map((group) => `${group.short} ${group.items.length} 种`).join(' · ')}。工艺树里选择“制造 / 反应”的中间物品按“物品 + 配方”合并，不含成品本身和行星开发产物`),
    ),
    ...groups.map((group) =>
      h('div', { class: 'group' },
        h('h3', null, group.label, h('span', { class: 'muted' }, `${group.items.length} 种 · 安装费 ${fmtIsk(sum(group.items, 'fee'), { compact: false })} · 发明 ${fmtIsk(sum(group.items, 'bpc'), { compact: false })} · 总时长 ${spanText(sum(group.items, 'timeSec'))}`)),
        table(
          head,
          group.items.map((item) => {
            const surplus = item.produced - item.qty; // 整批取整多出来的部分
            const unitCost = item.qty > 0 ? item.cost / item.qty : 0;
            // 按当前采购方式直接购买反而更便宜：标成警告色（工艺树里是手动或按设置选了自制的）
            const dearer = item.marketUnit != null && item.marketUnit > 0 && item.qty > 0 && unitCost > item.marketUnit;
            const consumers = item.consumers.map(consumerText);
            return h('tr', null,
              h('td', null, h('span', { class: 'zh' }, item.zh || item.en), item.zh && item.zh !== item.en ? h('span', { class: 'en' }, item.en) : null),
              h('td', { class: 'num' }, fmtQty(item.runs)),
              h('td', { class: 'num', title: '按当前角色里做得最快的技能与设施加成估算的单 run 工时' }, spanText(item.perRunSec)),
              h('td', { class: 'num', title: '全部 run 在一个任务槽上连续生产的总工时（拆到多个槽 / 角色并行会缩短）' }, spanText(item.timeSec)),
              h('td', { class: 'num' }, fmtQty(item.qty)),
              h('td', { class: 'num' }, fmtQty(item.produced), surplus > 0.005 ? h('span', { class: 'muted' }, ` (+${fmtQty(surplus)})`) : null),
              h('td', null, h('span', { class: 'muted' }, `ME ${item.me}% · TE ${item.te}% · 单 run 产 ${fmtQty(item.out)} · ${blueprintLabel(item)}`)),
              h('td', { class: 'num', style: dearer ? { color: 'var(--warning)' } : null, title: dearer ? '自制比直接购买贵' : null },
                item.qty > 0 ? fmtUnit(unitCost) : '—',
                h('span', { class: 'muted' }, item.marketUnit != null ? ` (直接购买 ${fmtUnit(item.marketUnit)})` : ''),
              ),
              h('td', { class: 'num' }, fmtIsk(item.cost, { compact: false })),
              h('td', { class: 'num' }, fmtIsk(item.fee, { compact: false })),
              h('td', { class: 'num' }, item.bpc > 0.005 ? fmtIsk(item.bpc, { compact: false }) : '—'),
              h('td', { class: 'consumers', title: consumers.length > CONSUMERS_SHOWN ? consumers.join('；') : null },
                consumers.length > CONSUMERS_SHOWN ? `${consumers.slice(0, CONSUMERS_SHOWN).join('；')} …等 ${fmtInt(consumers.length)} 种` : consumers.join('；'),
              ),
            );
          }),
        ),
      )),
    h('p', { class: 'hint' }, '成本小计包含下级产物的成本，各行不能相加；安装费与发明已计入成本构成。需求数量是下游实际消耗的数量，产量多出的部分是整批取整的余量（按买一价抵扣）。单位成本旁是按当前采购方式直接购买的单价。单 run 时长按当前角色里做得最快的技能与设施加成估算；总时长是全部 run 在同一任务槽连续生产的时间（拆到多个槽 / 角色并行会缩短）。'),
  );
}

// ---- 行星产物 ---------------------------------------------------------------------
/** 行星产物层级顺序（四级→一级） */
const PI_TIER_ORDER = ['pi4', 'pi3', 'pi2', 'pi1'];
/** 各层级使用的设施：一级用基础工业设施，二、三级用高级工业设施，四级用高科技工业设施（只能建在贫瘠 / 温和行星）。 */
const PI_FACILITY_LABEL = { pi1: '基础工业设施', pi2: '高级工业设施', pi3: '高级工业设施', pi4: '高科技工业设施' };
/** 上下游设施配比里各层级的称呼 */
const PI_FACILITY_SHORT = { pi4: '四级高科技设施', pi3: '三级高级设施', pi2: '二级高级设施', pi1: '一级基础设施' };
const PI_DAYS_OPTIONS = [1, 3, 7, 30];

/**
 * 「行星产物」页：
 *  - 成品配方直接使用的行星材料（按 P4→P3→P2→P1 层级分组，标出用于哪些成品）；
 *  - 自产行星产物按层级的数量、周期与成本；
 *  - 所需行星原料（P0）与日均采集量；
 *  - 产线排布：按生产天数算基础工业设施 / 高级工业设施数量，以及每 1 座设施的上下游配比。
 * 计算数据来自 engine.js 的 summarizePlanetary()。
 */
export function renderPlanetary(container, result, state = {}, actions = {}) {
  const planetary = result.planetary ?? { tiers: [], direct: [], p0: [] };
  const tiers = planetary.tiers ?? [];
  const direct = planetary.direct ?? [];
  const p0 = planetary.p0 ?? [];
  const days = Math.max(1, Math.round(Number(state.planetaryDays) || 1));
  if (!tiers.length && !direct.length && !p0.length) {
    setContent(container, h('div', { class: 'empty' }, '当前生产清单没有使用行星产物。'));
    return;
  }
  const nameTd = (item) => h('td', null, h('span', { class: 'zh' }, item.zh || item.en || `#${item.id}`), item.en && item.en !== item.zh ? h('span', { class: 'en' }, item.en) : null);
  const consumerText = (consumers) => consumers.map((c) => `${c.zh || c.en || `#${c.id}`} ${fmtQty(c.qty)}`).join('；');
  const sections = [];

  // 1) 成品配方直接使用的行星材料
  if (direct.length) {
    sections.push(
      h('div', { class: 'pane-head' },
        h('h2', null, '成品直接使用的行星材料'),
        h('span', { class: 'muted' }, `按行星产物层级（四级→一级）分组，只列成品配方第一层直接消耗的行星材料；数量已含成品 ME 的影响，共 ${fmtInt(direct.length)} 种`),
      ),
    );
    for (const tier of [...PI_TIER_ORDER, 'pi0']) {
      const items = direct.filter((item) => item.tier === tier);
      if (!items.length) continue;
      sections.push(
        h('div', { class: 'group' },
          h('h3', null, CLASS_LABELS[tier] ?? tier, h('span', { class: 'muted' }, `${items.length} 种 · 合计 ${fmtQty(items.reduce((sum, item) => sum + item.qty, 0))}`)),
          table(
            [['行星材料'], ['直接需求数量', true], ['用于成品'], ['来源']],
            items.map((item) =>
              h('tr', null,
                nameTd(item),
                h('td', { class: 'num' }, fmtQty(item.qty)),
                h('td', { class: 'consumers' }, consumerText(item.consumers)),
                h('td', null, h('span', { class: 'muted' }, item.madeQty > 0 && item.boughtQty > 0 ? '自制 + 购买' : item.madeQty > 0 ? '自制' : '购买')),
              ),
            ),
          ),
        ),
      );
    }
  }

  // 一级产物：按占一级产物需求总量的比例分配星球数；总数由用户填写，未填时只显示占比
  const p1Tier = tiers.find((tier) => tier.cls === 'pi1');
  let p1 = null;
  if (p1Tier) {
    const p1Planets = Number(state.planetaryP1Planets) > 0 ? Math.floor(Number(state.planetaryP1Planets)) : null;
    const p1TotalQty = p1Tier.items.reduce((sum, item) => sum + Math.max(0, item.qty), 0);
    const p1Shares = p1Tier.items.map((item) => (p1TotalQty > 0 ? Math.max(0, item.qty) / p1TotalQty : 0));
    const p1Allocated = p1Planets == null ? null : allocateByShare(p1Shares, p1Planets);
    const p1Input = h('input', {
      type: 'number',
      min: '1',
      max: '9999',
      step: '1',
      id: 'pi1-planet-total',
      'aria-label': '一级产物星球总数',
      title: '输入用于生产一级行星产物的星球总数，按各产物占一级产物需求总量的比例分配（留空则只显示占比）',
      onchange: () => {
        const n = Math.floor(Number(p1Input.value));
        actions.setPlanetaryP1Planets?.(p1Input.value === '' || !Number.isFinite(n) || n <= 0 ? null : n);
      },
    });
    p1Input.value = p1Planets == null ? '' : String(p1Planets);
    p1 = {
      total: p1Planets,
      rows: p1Tier.items.map((item, index) => ({
        share: p1Shares[index],
        exact: p1Planets == null ? null : p1Planets * p1Shares[index],
        planets: p1Allocated?.[index] ?? null,
      })),
      control: h('label', { class: 'inline-field' }, '一级产物星球总数', p1Input),
    };
  }

  // 2) 自产行星产物按层级（数量、周期、成本；沿用原来成本构成页的表格；一级产物另按占比分配星球数）
  if (tiers.length) {
    sections.push(
      h('div', { class: 'pane-head' }, h('h2', null, '自产行星产物（按层级）'), h('span', { class: 'muted' }, '数量、周期与各级成本；成本小计含下级产物与 P0 行星原料采购，各层不能相加')),
      ...planetaryBlocks(result, { showOwn: true, p1 }),
    );
  } else if (direct.length) {
    sections.push(h('p', { class: 'hint' }, '当前行星材料都是直接购买的，没有自产行星产物，因此没有行星产物产线。'));
  }

  // 手动设定了星球数时，先按各产物设施工时占比分配设施、反推完成时间（供 P0 日均与产线排布共同使用）
  const manualPlanets = Number(state.planetaryPlanets) > 0 ? Math.floor(Number(state.planetaryPlanets)) : null;
  const flatItems = tiers.flatMap((tier) => tier.items.map((item) => ({ tier, item })));
  const activeFlat = flatItems.filter(({ item }) => (item.facilityHours ?? 0) > 0);
  const planetSchedule = manualPlanets
    ? planetaryScheduleForPlanets(activeFlat.map(({ item }) => ({ facility: item.facility, facilityHours: item.facilityHours })), manualPlanets)
    : null;
  const planetPlan = new Map(); // 手动星球数模式下：item -> { facilities, time }
  if (planetSchedule?.feasible) activeFlat.forEach(({ item }, index) => planetPlan.set(item, { facilities: planetSchedule.facilities[index], time: planetSchedule.times[index] }));
  const displayDays = planetSchedule?.feasible ? planetSchedule.days : days;

  // 3) 所需行星原料（P0）
  if (p0.length) {
    const p0Total = p0.reduce((sum, item) => sum + item.qty, 0);
    sections.push(
      h('div', { class: 'pane-head' }, h('h2', null, '所需行星原料（P0）'), h('span', { class: 'muted' }, `${p0.length} 种 · 总需求 ${fmtQty(p0Total)} · 按 ${fmtQty(Math.round(displayDays * 100) / 100)} 天日均 ${fmtQty(p0Total / displayDays)}`)),
      h('div', { class: 'group' },
        table(
          [['行星原料'], ['总需求数量', true], [`日均采集量（${fmtQty(Math.round(displayDays * 100) / 100)} 天）`, true], ['用于一级产物'], ['可生产的星球类型']],
          p0.map((item) =>
            h('tr', null,
              nameTd({ id: item.id, zh: item.zh, en: item.en }),
              h('td', { class: 'num' }, fmtQty(item.qty)),
              h('td', { class: 'num' }, fmtQty(item.qty / displayDays)),
              h('td', { class: 'consumers' }, consumerText(item.consumers)),
              h('td', null, (PI_P0_PLANETS[item.id] ?? []).join('、') || '—'),
            ),
          ),
        ),
      ),
    );
  }

  // 4) 产线排布：按生产天数算设施数量，或按设定的星球数推算各产物的制造时间
  if (tiers.length) {
    const periodHours = days * 24;
    const facilitiesOf = (item) => {
      if (planetSchedule) return planetPlan.get(item)?.facilities ?? 0;
      const hours = item.facilityHours ?? 0;
      return hours > 0 ? Math.max(1, Math.ceil(hours / periodHours - 1e-9)) : 0;
    };
    const sumFacilities = (tier) => tier.items.reduce((sum, item) => sum + facilitiesOf(item), 0);
    const basicTotal = tiers.filter((t) => t.cls === 'pi1').reduce((sum, t) => sum + sumFacilities(t), 0);
    const advancedTotal = tiers.filter((t) => t.cls === 'pi2' || t.cls === 'pi3').reduce((sum, t) => sum + sumFacilities(t), 0);
    const highTechTotal = tiers.filter((t) => t.cls === 'pi4').reduce((sum, t) => sum + sumFacilities(t), 0);
    const colony = planetSchedule?.feasible ? planetSchedule.colony : planetsForPi({ basic: basicTotal, advanced: advancedTotal, highTech: highTechTotal });
    const p0Total = p0.reduce((sum, item) => sum + item.qty, 0);
    const dayButtons = h(
      'div',
      { class: 'segmented', role: 'group', 'aria-label': '生产天数' },
      ...PI_DAYS_OPTIONS.map((value) =>
        h('button', { type: 'button', class: !manualPlanets && value === days ? 'is-active' : null, onclick: () => actions.setPlanetaryDays?.(value) }, `${value} 天`)),
    );
    const planetInput = h('input', {
      type: 'number',
      min: '1',
      max: '9999',
      step: '1',
      class: 'planet-count-input',
      'aria-label': '手动设定星球数',
      title: '输入你实际可用的星球数，按它推算各产物的制造时间（留空则回到按天数算）',
      onchange: () => {
        const n = Math.floor(Number(planetInput.value));
        actions.setPlanetaryPlanets?.(planetInput.value === '' || !Number.isFinite(n) || n <= 0 ? null : n);
      },
    });
    planetInput.value = manualPlanets == null ? '' : String(manualPlanets);
    const timeText = (dayValue) => {
      if (!Number.isFinite(dayValue)) return '—';
      if (dayValue < 1) return `${fmtQty(Math.round(dayValue * 24 * 10) / 10)} 小时`;
      return `${fmtQty(Math.round(dayValue * 100) / 100)} 天`;
    };
    const layoutSummary = planetSchedule
      ? planetSchedule.feasible
        ? [
            `按 ${fmtInt(manualPlanets)} 颗星球排产（各产物按设施工时占比分配设施、尽量同时完工）：可容纳 基础工业设施 ${fmtInt(basicTotal)} 座（P0→一级）、高级工业设施 ${fmtInt(advancedTotal)} 座（二、三级）、高科技工业设施 ${fmtInt(highTechTotal)} 座（四级，只能建在贫瘠 / 温和行星）；全部产物完成约需 ${fmtQty(Math.round(planetSchedule.days * 100) / 100)} 天，P0 行星原料日均采集 ${fmtQty(p0Total / planetSchedule.days)} 单位。`,
            `占用约 ${fmtInt(colony.planets)} 颗星球（≤ 设定 ${fmtInt(manualPlanets)} 颗；指挥中心升级 V：CPU ${fmtQty(colony.cpu)} / ${fmtQty(PI_COLONY.commandCenter.cpu)} tf，电网 ${fmtQty(colony.power)} / ${fmtQty(PI_COLONY.commandCenter.power)} MW，含发射台，不含采集器与链路）。各产物制造时间见下表。`,
          ].join('')
        : `按 ${fmtInt(manualPlanets)} 颗星球排产：每种产物至少 1 座设施就需要 ${fmtInt(planetSchedule.minPlanets)} 颗星球，当前星球数放不下；请增加星球数，或减少生产清单里的行星产物。`
      : [
          `按 ${fmtQty(days)} 天完成全部生产量（满负荷连续生产）：需要 基础工业设施 ${fmtInt(basicTotal)} 座（P0→一级）、高级工业设施 ${fmtInt(advancedTotal)} 座（二、三级）、高科技工业设施 ${fmtInt(highTechTotal)} 座（四级，只能建在贫瘠 / 温和行星）；P0 行星原料日均采集 ${fmtQty(p0Total / days)} 单位（总需求 ${fmtQty(p0Total)} ÷ ${fmtQty(days)} 天）。`,
          colony.planets
            ? `估算约需 ${fmtInt(colony.planets)} 颗星球（指挥中心升级 V：CPU ${fmtQty(colony.cpu)} / ${fmtQty(PI_COLONY.commandCenter.cpu)} tf，电网 ${fmtQty(colony.power)} / ${fmtQty(PI_COLONY.commandCenter.power)} MW，已按每颗星球至少 1 座发射台计入；不含采集器与设施间链路）。`
            : '',
          '设施数按每种产物独立产线向上取整；采集器数量取决于星球资源与采集头，不按配方估算。',
        ].join('');
    sections.push(
      h('div', { class: 'pane-head' }, h('h2', null, '产线排布'), h('div', { class: 'cycle-controls' }, dayButtons, h('label', { class: 'inline-field' }, '或按星球数', planetInput))),
      h('p', { class: 'hint', style: planetSchedule && !planetSchedule.feasible ? { color: 'var(--warning)' } : null }, layoutSummary),
    );
    for (const tier of tiers) {
      const tierFacilities = sumFacilities(tier);
      const tierHours = tier.items.reduce((sum, item) => sum + (item.facilityHours ?? 0), 0);
      const head = [['产物'], ['周期数', true], ['单周期耗时', true], ['设施工时（设施·小时）', true]];
      if (manualPlanets) head.push(['分配设施数', true], ['制造时间', true]);
      else head.push([`所需设施数（${fmtQty(days)} 天）`, true]);
      sections.push(
        h('div', { class: 'group' },
          h('h3', null, `${tier.label}（${PI_FACILITY_LABEL[tier.cls] ?? '工业设施'}）`, h('span', { class: 'muted' }, `${tier.items.length} 种 · ${fmtInt(tierFacilities)} 座 · 工时 ${fmtQty(tierHours)} 设施·小时`)),
          table(
            head,
            tier.items.map((item) => {
              const cells = [
                nameTd(item),
                h('td', { class: 'num' }, fmtQty(item.cycles)),
                h('td', { class: 'num' }, item.time != null ? fmtDuration(item.time) : '—'),
                h('td', { class: 'num' }, item.facilityHours != null ? fmtQty(item.facilityHours) : '—'),
                h('td', { class: 'num' }, fmtInt(facilitiesOf(item))),
              ];
              if (manualPlanets) cells.push(h('td', { class: 'num' }, timeText(planetPlan.get(item)?.time)));
              return h('tr', null, ...cells);
            }),
          ),
        ),
      );
    }
    if (manualPlanets) sections.push(h('p', { class: 'hint' }, '制造时间 = 设施工时 ÷（分配设施数 × 24 小时）；设施数按各产物设施工时占比分配并向上取整，使各产物完成时间接近。'));

    sections.push(h('div', { class: 'pane-head' }, h('h2', null, '上下游设施配比'), h('span', { class: 'muted' }, '每 1 座该设施满负荷连续生产需要搭配的上游设施与 P0 消耗，与生产数量无关')));
    for (const tier of tiers) {
      const items = tier.items.filter((item) => item.ratio);
      if (!items.length) continue;
      const lowerTiers = { pi4: ['pi3', 'pi2', 'pi1'], pi3: ['pi2', 'pi1'], pi2: ['pi1'], pi1: [] }[tier.cls] ?? [];
      sections.push(
        h('div', { class: 'group' },
          h('h3', null, tier.label, h('span', { class: 'muted' }, `${items.length} 种`)),
          table(
            [['产物'], ['设施'], ['每小时产能', true], ['每 1 座设施需要搭配的上游设施（满负荷）'], ['P0 采集量/小时', true]],
            items.map((item) => {
              const ratio = item.ratio;
              const parts = lowerTiers.filter((cls) => (ratio[cls] ?? 0) > 0.005).map((cls) => `${PI_FACILITY_SHORT[cls]} ${fmtQty(ratio[cls])} 座`);
              return h('tr', null,
                nameTd(item),
                h('td', null, PI_FACILITY_LABEL[tier.cls] ?? '工业设施'),
                h('td', { class: 'num' }, fmtQty(ratio.capacityPerHour)),
                h('td', null, parts.length ? parts.join('、') : '无（直接由采集的 P0 加工）'),
                h('td', { class: 'num' }, fmtQty(ratio.p0PerHour)),
              );
            }),
          ),
        ),
      );
    }
    sections.push(h('p', { class: 'hint' }, '配比按配方满负荷连续生产计算：上游设施数 = 该设施每小时的原料消耗 ÷ 上游产物的每小时产能；一级基础设施每小时消耗 6,000 P0。采集器数量取决于星球资源与采集头，不由配方确定。'));
  }

  setContent(container, ...sections);
}

// ---- 提炼方案 ---------------------------------------------------------------------
export function renderRefine(container, result, state, actions) {
  const { reprocess } = state;
  const nodes = [];
  const nodeOf = (id) => state.nodes?.[id];
  const names = reprocess.names ?? {};
  const nameOf = (id) => nodeOf(id)?.zh || nodeOf(id)?.en || names[id]?.[1] || names[id]?.[0] || reprocess.entries[id]?.z || reprocess.entries[id]?.n || `#${id}`;
  const enOf = (id) => nodeOf(id)?.en || names[id]?.[0] || reprocess.entries[id]?.n || '';
  // 成交量约束的阈值（采购天数上限、低成交天数等）与成交历史的窗口末尾
  const limits = volumeLimits(state.settings);
  const asOf = state.volumeInfo?.asOf ?? null;

  for (const [family, info] of Object.entries(REFINE_FAMILIES)) {
    const mode = state.settings.refineSource[family];
    const plan = result.refinePlans[family];
    const modeButtons = h(
      'div',
      { class: 'segmented', role: 'group', 'aria-label': info.label },
      ...[['buy', '购买'], ['refine', '提炼'], ['auto', '自动']].map(([value, label]) =>
        h('button', { type: 'button', class: value === mode ? 'is-active' : null, onclick: () => actions.setRefineSource(family, value) }, label)),
    );
    const body = [];
    if (!plan) {
      body.push(h('p', { class: 'hint' }, '工艺树中没有这一类产物。'));
    } else {
      // 缺口：成交量上限内买不够矿石的部分。买得到的按采购单价直接购买，买不到的只提示、不计成本
      const buyPriceOf = (m) => (m.shortfall > 0 ? result.helpers.buyUnit(m.id) : null);
      const boughtItems = plan.materials.filter((m) => buyPriceOf(m) > 0);
      const unmetItems = plan.materials.filter((m) => m.shortfall > 0 && !(buyPriceOf(m) > 0));
      const purchaseCost = plan.purchaseCost ?? 0;
      const comparable = plan.totalCost != null && plan.buyCost != null && plan.buyCost > 0;
      const compare = comparable
        ? `${purchaseCost > 0 ? '提炼 + 缺口直接购买合计' : '自行提炼总成本'} ${fmtIsk(plan.totalCost)}，直接购买 ${fmtIsk(plan.buyCost)}，提炼比购买${plan.cheaper ? '便宜' : '贵'} ${fmtPct(Math.abs(1 - plan.totalCost / plan.buyCost))}`
        : '部分产物没有市场价格，无法与直接购买比较';
      const manualRows = plan.materials.map((m) => {
        const candidates = sourceCandidates({
          family,
          materialId: m.id,
          demand: m.demand,
          sourcesOf: reprocess.sources,
          entries: reprocess.entries,
          yieldFraction: result.refineYield,
          batchCost: result.helpers.batchCost,
          sellValue: result.helpers.sellValue,
        });
        const pinnedSrc = state.settings.oreChoice?.[m.id];
        const effectivePinned = pinnedSrc != null && candidates.some((c) => c.srcId === pinnedSrc) ? pinnedSrc : null;
        const oreLabel = (c) => {
          const entry = reprocess.entries[c.srcId];
          return `${entry.z && entry.z !== entry.n ? `${entry.z} ${entry.n}` : entry.n} · ${entry.b} 单位一批 → ${c.per} 个`;
        };
        const oreNameOf = (srcId) => {
          const entry = reprocess.entries[srcId];
          return entry ? entry.z || entry.n : `#${srcId}`;
        };
        const autoLabel = `自动（全局最优）${m.srcId ? ` · 主用 ${oreNameOf(m.srcId)}` : ''}`;
        const select = h(
          'select',
          {
            class: 'ore-select',
            'aria-label': `${nameOf(m.id)} 的提炼原料`,
            value: effectivePinned == null ? '' : String(effectivePinned),
            onchange: () => {
              const value = select.value;
              actions.pinOre(m.id, value === '' ? null : Number(value));
            },
          },
          h('option', { value: '' }, autoLabel),
          ...candidates.map((c) => h('option', { value: String(c.srcId) }, oreLabel(c))),
        );
        return h('tr', null,
          h('td', null, h('span', { class: 'zh' }, nameOf(m.id)), enOf(m.id) && enOf(m.id) !== nameOf(m.id) ? h('span', { class: 'en' }, enOf(m.id)) : null),
          h('td', null, candidates.length ? select : h('span', { class: 'muted' }, '没有可购买的原料')),
        );
      });
      const manualPinBlock = h(
        'details',
        { class: 'manual-pin' },
        h('summary', null, '手动指定某种产物的提炼原料（可选，默认全局最优）'),
        table([['产物'], ['指定原料']], manualRows),
      );
      const supplement = [];
      if (boughtItems.length) supplement.push(`${fmtInt(boughtItems.length)} 种产物的缺口已改为直接购买，合计 ${fmtIsk(purchaseCost, { compact: false })} ISK（见产物表“直接购买”列）`);
      if (unmetItems.length) supplement.push(`${fmtInt(unmetItems.length)} 种产物买不到（见下方提示）`);
      const volumeStatusText =
        plan.volumeStatus === 'strict'
          ? `已按成交量约束选矿：日均可采购量 = min(7日均量, 30日均量)，每种矿石采购天数 <${limits.strictDays} 天。`
          : plan.volumeStatus === 'relaxed'
            ? `⚠ 无法在 ${limits.strictDays} 天内买齐全部矿石，已放宽到 ${limits.maxDays} 天以内（每种矿石的采购天数仍不超过 ${limits.maxDays} 天）。`
            : plan.volumeStatus === 'supplement'
              ? `⚠ ${limits.maxDays} 天内可购买的矿石不够提炼全部产物：${supplement.join('；')}。`
              : '';
      const unmetText = unmetItems.length
        ? `以下产物没有可购买的挂单，${limits.maxDays} 天内可购买的矿石也不够提炼，缺口数量未计入成本：${unmetItems.map((m) => `${nameOf(m.id)} ${fmtQty(m.shortfall)}`).join('、')}。`
        : '';
      // 手动指定的矿石受成交量上限限制、没能用到“覆盖需求”的批数（或被成交量规则剔除）
      const pinText = (plan.pinLimited ?? []).length
        ? `手动指定的矿石受成交量限制：${(plan.pinLimited ?? [])
            .map((item) =>
              item.excluded
                ? `${nameOf(item.materialId)} 指定的 ${nameOf(item.srcId)} 已被成交量规则剔除，未使用`
                : `${nameOf(item.materialId)} 指定的 ${nameOf(item.srcId)} 在 ${item.capDays} 天内最多可用 ${fmtQty(item.batches)} 批（覆盖需求需要 ${fmtQty(item.neededBatches)} 批），其余按自动方案补足`,
            )
            .join('；')}。`
        : '';
      const excludedOres = plan.excludedOres ?? [];
      const excludedText = (item) => {
        // 成交不稳定：日均可采购量看着够，但成交集中在个别几天（均值被这几天拉高），实际买不到
        if (item.reason === 'unstable') return `近 30 天有 ${fmtInt(item.lowDays)} 天低于均值的 ${limits.lowPercent}%（成交断断续续）`;
        const vol = item.dailyVolume > 0 ? `日均量 ${fmtQty(item.dailyVolume)}` : '无成交';
        if (item.reason === 'noVolume') return `${vol}，${item.avg7 == null || item.avg30 == null ? '缺少成交量数据' : '最近 7/30 日无成交'}`;
        const days = item.days != null && Number.isFinite(item.days) ? `约需 ${item.days.toFixed(1)} 天 >${limits.maxDays} 天` : `采购周期 >${limits.maxDays} 天`;
        return `${vol}，${days}`;
      };
      const excludedBlock = excludedOres.length
        ? h(
            'details',
            { class: 'excluded-ores' },
            h('summary', null, `已剔除矿石 ${fmtInt(excludedOres.length)} 种（无成交 / 采购超过 ${limits.maxDays} 天 / 成交不稳定）`),
            h(
              'ul',
              null,
              ...excludedOres.map((item) =>
                h('li', null, h('span', { class: 'zh' }, item.zh || item.en || `#${item.srcId}`), item.pinned ? h('span', { class: 'muted' }, '（手动指定）') : null, `：${excludedText(item)}`),
              ),
            ),
          )
        : null;
      const volNum = (value) => (value == null ? '—' : fmtQty(value));
      const daysText = (ore) => {
        if (ore.days == null) return '—';
        if (!Number.isFinite(ore.days)) return '∞';
        return `${ore.days < 0.1 ? '<0.1' : ore.days.toFixed(1)} 天`;
      };
      body.push(
        h('p', { class: 'hint' },
          plan.volumeStatus && asOf ? `成交历史截至 ${asOf}。` : '',
          plan.informational ? '当前按市价购买，以下是若改为自行提炼的参考方案。' : '',
          plan.scaled ? '批数按比例折算，实际提炼时需取整到整批。' : '',
          `提炼率 ${fmtPct(result.refineYield, 1)} · 原料成本 ${fmtIsk(plan.oreCost, { compact: false })}`,
          plan.surplusCredit ? ` · 盈余产物抵扣 ${fmtIsk(plan.surplusCredit, { compact: false })}` : '',
          ` · 净成本 ${fmtIsk(plan.netCost, { compact: false })}`,
          purchaseCost > 0 ? ` · 缺口直接购买 ${fmtIsk(purchaseCost, { compact: false })} · 合计 ${fmtIsk(plan.netCost + purchaseCost, { compact: false })}` : '',
          ` ISK · ${compare}`,
          plan.solver === 'global'
            ? plan.volumeStatus === 'supplement'
              ? ' · 自动选矿：全局最优（矿石成本 + 缺口直接购买金额最低）'
              : ' · 自动选矿：全局最优（满足需求的最低矿石采购成本）'
            : plan.converged
              ? ''
              : ' · （迭代未完全收敛，采用已找到的最佳可行方案）',
        ),
        volumeStatusText
          ? h(
              'p',
              { class: 'hint', style: plan.volumeStatus === 'strict' ? null : { color: 'var(--warning)' } },
              volumeStatusText,
            )
          : null,
        unmetText ? h('p', { class: 'hint neg' }, unmetText) : null,
        pinText ? h('p', { class: 'hint', style: { color: 'var(--warning)' } }, pinText) : null,
        table(
          [['产物'], ['需求', true], ['提炼产量', true], ['直接购买', true], [boughtItems.length + unmetItems.length ? '综合单位成本' : '提炼单位成本', true], ['市场价', true]],
          plan.materials.map((m) => {
            const market = result.helpers.buyUnit(m.id);
            const bought = buyPriceOf(m);
            return h('tr', null,
              h('td', null, h('span', { class: 'zh' }, nameOf(m.id)), h('span', { class: 'en' }, enOf(m.id))),
              h('td', { class: 'num' }, fmtQty(m.demand)),
              h('td', { class: 'num' }, fmtQty(m.produced), m.surplus > 0 ? h('span', { class: 'muted' }, ` (+${fmtQty(m.surplus)})`) : null),
              h('td', { class: 'num' },
                m.shortfall > 0 ? fmtQty(m.shortfall) : '—',
                m.shortfall > 0 ? h('span', { class: 'muted' }, bought > 0 ? ` (${fmtIsk(m.shortfall * bought, { compact: false })})` : '（买不到）') : null,
              ),
              h('td', { class: 'num' }, fmtUnit(m.unit)),
              h('td', { class: 'num muted' }, fmtUnit(market)),
            );
          }),
        ),
        h('p', { class: 'hint' }, '所需原料由全部产物的总需求统一反推（全局最优组合，一种矿可同时满足多种产物）；每批产出已按当前提炼率折算。'),
        excludedBlock,
        plan.ores.length
          ? h('h3', { style: { margin: '12px 4px 6px', fontSize: '13px' } }, '所需提炼原料（由产物需求反推）')
          : null,
        plan.ores.length
          ? table(
              [['提炼原料'], ['每批产出（含提炼率）'], ['批数', true], ['数量', true], ['单价', true], ['成本', true], ['7日均成交量', true], ['30日均成交量', true], [`低于均值${limits.lowPercent}%的天数`, true], ['日均可采购量', true], ['采购天数', true]],
              [...plan.ores]
                .sort((a, b) => b.batches * (result.helpers.batchCost(b.srcId) ?? 0) - a.batches * (result.helpers.batchCost(a.srcId) ?? 0) || a.srcId - b.srcId)
                .map((ore) => {
                  const entry = reprocess.entries[ore.srcId] ?? {};
                  const yields = (entry.m ?? [])
                    .map(([id, qty]) => {
                      const per = Math.floor(qty * result.refineYield + 1e-9);
                      return per > 0 ? `${nameOf(id)} ×${fmtQty(per)}` : null;
                    })
                    .filter(Boolean)
                    .join('、');
                  // 采购天数达到“必须小于”的天数（放宽方案）或超过上限时用警告色
                  const daysLong = ore.days != null && (!Number.isFinite(ore.days) || ore.days >= limits.strictDays);
                  return h('tr', null,
                    h('td', null, h('span', { class: 'zh' }, entry.z || entry.n || `#${ore.srcId}`), entry.z && entry.z !== entry.n ? h('span', { class: 'en' }, entry.n) : null),
                    h('td', null, h('span', { class: 'muted' }, yields || '—')),
                    h('td', { class: 'num' }, fmtQty(ore.batches)),
                    h('td', { class: 'num' }, fmtQty(ore.units)),
                    h('td', { class: 'num' }, fmtUnit(result.helpers.buyUnit(ore.srcId))),
                    h('td', { class: 'num' }, fmtIsk(ore.batches * (result.helpers.batchCost(ore.srcId) ?? 0), { compact: false })),
                    h('td', { class: 'num' }, volNum(ore.avg7)),
                    h('td', { class: 'num' }, volNum(ore.avg30)),
                    h('td', { class: 'num', title: `近 30 天里日成交量低于 30 日均值 ${limits.lowPercent}% 的天数；达到 ${limits.lowDays} 天的矿石不参与选矿` }, ore.lowDays == null ? '—' : fmtInt(ore.lowDays)),
                    h('td', { class: 'num' }, ore.dailyVolume > 0 ? fmtQty(ore.dailyVolume) : ore.dailyVolume === 0 ? '0' : '—'),
                    h('td', { class: 'num', style: daysLong ? { color: 'var(--warning)' } : null }, daysText(ore)),
                  );
                }),
              [h('tr', null,
                h('td', null, `合计 ${fmtInt(plan.ores.length)} 种提炼原料`),
                h('td', null),
                h('td', null),
                h('td', null),
                h('td', null),
                h('td', { class: 'num' }, fmtIsk(plan.oreCost, { compact: false })),
                h('td', null),
                h('td', null),
                h('td', null),
                h('td', null),
                h('td', null),
              )],
            )
          : null,
        manualPinBlock,
      );

      // 余料盈余明细：这条提炼路线多出来的产物（没有需求、超出抵消原料成本的部分）
      const canCredit = state.settings.creditByproducts !== false;
      const surplusItems = plan.materials.filter((m) => m.surplus > 0.005);
      if (surplusItems.length) {
        const rows = surplusItems
          .map((m) => {
            const unitValue = canCredit ? result.helpers.sellValue(m.id, m.surplus) : null;
            return { m, unitValue, value: unitValue == null ? null : m.surplus * unitValue };
          })
          .sort((a, b) => (b.value ?? -1) - (a.value ?? -1) || b.m.surplus - a.m.surplus);
        const totalValue = rows.reduce((sum, row) => sum + (row.value ?? 0), 0);
        body.push(
          h('h3', { style: { margin: '12px 4px 6px', fontSize: '13px' } }, '余料盈余明细'),
          h(
            'p',
            { class: 'hint' },
            `盈余产物按买一价估值合计 ${fmtIsk(totalValue, { compact: false })} ISK`,
            ` · 抵扣原料成本 ${fmtIsk(plan.surplusCredit ?? 0, { compact: false })}`,
            ` · 计入余料盈余 ${fmtIsk(plan.surplusExcess ?? 0, { compact: false })}`,
            plan.informational ? ' · 当前该类产物按市价购买，以下仅为参考方案，不计入实际成本与利润' : '',
            canCredit ? '' : ' · 当前未开启「提炼盈余与副产品抵扣」，以下估值仅作参考，不计入成本与利润',
          ),
          table(
            [['盈余产物'], ['盈余数量', true], ['估值单价', true], ['估值金额', true], ['说明']],
            rows.map(({ m, unitValue, value }) =>
              h(
                'tr',
                null,
                h('td', null, h('span', { class: 'zh' }, nameOf(m.id)), enOf(m.id) && enOf(m.id) !== nameOf(m.id) ? h('span', { class: 'en' }, enOf(m.id)) : null),
                h('td', { class: 'num' }, fmtQty(m.surplus)),
                h('td', { class: 'num' }, unitValue == null ? '—' : fmtUnit(unitValue)),
                h('td', { class: 'num' }, value == null ? '—' : fmtIsk(value, { compact: false })),
                h('td', null, h('span', { class: 'muted' }, !canCredit ? '未计入' : unitValue == null ? '缺少市场价格' : '按买一价抵扣')),
              ),
            ),
          ),
        );
      }
    }
    nodes.push(h('div', { class: 'group' }, h('h3', null, info.label, modeButtons), ...body));
  }

  // ---- 余料消化推荐 -------------------------------------------------------------------
  const rec = state.surplusRecommend ?? { loading: false, error: null, data: null };
  const hasSurplus = Object.values(result.refinePlans ?? {}).some((plan) => !plan.informational && plan.materials?.some((m) => m.surplus > 0.005));
  const recommendParts = [
    h('h3', null, '余料消化推荐'),
    h(
      'p',
      { class: 'hint' },
      '从蓝图库中筛选直接使用上述实际盈余产物作为原料的可制造成品，按当前设置估算单次运行的增量利润；盈余产物按买一价（扣交易税）作为机会成本，只列出比直接出售余料更赚钱的方案。',
    ),
    h(
      'div',
      { class: 'hot-head-actions' },
      h(
        'button',
        { type: 'button', class: 'btn btn-sm', disabled: rec.loading || !hasSurplus, onclick: () => actions.recommendSurplus?.() },
        rec.loading ? '分析中…' : '分析可消耗余料的成品',
      ),
    ),
  ];
  if (!hasSurplus) recommendParts.push(h('p', { class: 'hint' }, '当前实际提炼方案没有盈余产物可用于分析。'));
  if (rec.loading) recommendParts.push(h('p', { class: 'hint' }, '正在分析可消耗余料的成品……首次可能需要补充大量市场行情，会稍慢一些。'));
  if (rec.error) recommendParts.push(h('p', { class: 'hint neg' }, `分析失败：${rec.error}`));
  if (rec.data) {
    if (!rec.data.items?.length) {
      recommendParts.push(h('p', { class: 'hint' }, `已扫描 ${fmtInt(rec.data.scanned)} 个直接消耗盈余产物的配方，没有找到比直接出售余料更赚钱的方案。`));
    } else {
      const PAGE_SIZE = 10;
      const allItems = rec.data.items;
      const categories = new Map();
      for (const item of allItems) if (item.category) categories.set(String(item.category.id), item.category.zh || item.category.en || `#${item.category.id}`);
      const activeCategory = categories.has(String(rec.category ?? '')) ? String(rec.category) : '';
      const activeTech = ['0', '1', '2', '3'].includes(String(rec.tech ?? '')) ? String(rec.tech) : '';
      const sortKey = ['totalProfit', 'profitPerRun', 'runs'].includes(rec.sort) ? rec.sort : 'totalProfit';
      const filtered = allItems.filter(
        (item) => (!activeCategory || String(item.category?.id) === activeCategory) && (!activeTech || String(item.tech ?? 0) === activeTech),
      );
      const sorted = [...filtered].sort((a, b) => {
        if (sortKey === 'profitPerRun') return b.profitPerRun - a.profitPerRun || b.totalProfit - a.totalProfit || a.productId - b.productId;
        if (sortKey === 'runs') return b.runs - a.runs || b.totalProfit - a.totalProfit || a.productId - b.productId;
        return b.totalProfit - a.totalProfit || b.profitPerRun - a.profitPerRun || a.productId - b.productId;
      });
      const totalPages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
      const page = Math.min(totalPages - 1, Math.max(0, Number(rec.page) || 0));
      const pageItems = sorted.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
      const categorySelect = h(
        'select',
        { id: 'surplus-category', 'aria-label': '按成品类别筛选', onchange: () => actions.surplusCategory?.(categorySelect.value) },
        h('option', { value: '' }, '全部类别'),
        ...[...categories].sort((a, b) => a[1].localeCompare(b[1])).map(([id, label]) => h('option', { value: id }, label)),
      );
      categorySelect.value = activeCategory;
      const techSelect = h(
        'select',
        { id: 'surplus-tech', 'aria-label': '按科技等级筛选', onchange: () => actions.surplusTech?.(techSelect.value) },
        h('option', { value: '' }, '全部等级'),
        h('option', { value: '1' }, 'T1'),
        h('option', { value: '2' }, 'T2'),
        h('option', { value: '3' }, 'T3'),
        h('option', { value: '0' }, '其他 / 反应'),
      );
      techSelect.value = activeTech;
      const pill = (active, label, onclick) =>
        h('button', { type: 'button', class: `pill${active ? ' is-on' : ''}`, 'aria-pressed': active ? 'true' : 'false', onclick }, label);
      const controls = h(
        'div',
        { class: 'hot-controls' },
        categorySelect,
        techSelect,
        h(
          'div',
          { class: 'hot-sort', role: 'group', 'aria-label': '排序方式' },
          h('span', { class: 'muted' }, '排序：'),
          pill(sortKey === 'totalProfit', '按总增量利润', () => actions.surplusSort?.('totalProfit')),
          pill(sortKey === 'profitPerRun', '按单次利润', () => actions.surplusSort?.('profitPerRun')),
          pill(sortKey === 'runs', '按可做次数', () => actions.surplusSort?.('runs')),
        ),
      );
      const pageInput = h('input', {
        type: 'number',
        min: '1',
        max: String(totalPages),
        value: String(page + 1),
        'aria-label': '跳转页码',
        onkeydown: (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            actions.surplusPage?.(Number(pageInput.value) - 1);
          }
        },
      });
      const pager = h(
        'div',
        { class: 'pager' },
        h('button', { type: 'button', class: 'btn btn-sm', disabled: page <= 0, onclick: () => actions.surplusPage?.(0) }, '首页'),
        h('button', { type: 'button', class: 'btn btn-sm', disabled: page <= 0, onclick: () => actions.surplusPage?.(page - 1) }, '上一页'),
        h('span', { class: 'muted' }, '第'),
        pageInput,
        h('span', { class: 'muted' }, `/ ${fmtInt(totalPages)} 页`),
        h('button', { type: 'button', class: 'btn btn-sm', onclick: () => actions.surplusPage?.(Number(pageInput.value) - 1) }, '跳转'),
        h('button', { type: 'button', class: 'btn btn-sm', disabled: page >= totalPages - 1, onclick: () => actions.surplusPage?.(page + 1) }, '下一页'),
        h('button', { type: 'button', class: 'btn btn-sm', disabled: page >= totalPages - 1, onclick: () => actions.surplusPage?.(totalPages - 1) }, '末页'),
        h(
          'span',
          { class: 'muted' },
          sorted.length
            ? `第 ${fmtInt(page * PAGE_SIZE + 1)}–${fmtInt(Math.min(sorted.length, (page + 1) * PAGE_SIZE))} 项 / 共 ${fmtInt(sorted.length)} 个方案${sorted.length !== allItems.length ? `（全部 ${fmtInt(allItems.length)} 个）` : ''}`
            : '没有符合筛选条件的方案',
        ),
      );
      recommendParts.push(
        h('p', { class: 'hint' }, `扫描 ${fmtInt(rec.data.scanned)} 个配方，找到 ${fmtInt(rec.data.total)} 个可盈利方案`),
        controls,
        sorted.length
          ? table(
              [['成品'], ['消耗余料（每 run）'], ['单次产出', true], ['单次增量利润', true], ['最多可做次数', true], ['预计总增量利润', true], ['']],
              pageItems.map((item) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('span', { class: 'zh' }, item.zh || item.en || `#${item.productId}`), item.en && item.en !== item.zh ? h('span', { class: 'en' }, item.en) : null),
                  h('td', null, item.consumed.map((c) => `${c.zh || c.en} ×${fmtQty(c.qty)}`).join('、')),
                  h('td', { class: 'num' }, fmtQty(item.outPerRun)),
                  h('td', { class: 'num' }, fmtIsk(item.profitPerRun, { compact: false })),
                  h('td', { class: 'num' }, fmtInt(item.runs)),
                  h('td', { class: 'num' }, fmtIsk(item.totalProfit, { compact: false })),
                  h('td', null, h('button', { type: 'button', class: 'btn btn-sm', onclick: () => actions.addSurplusProduct?.(item) }, '加入清单')),
                ),
              ),
            )
          : null,
      );
      recommendParts.push(pager);
    }
  }
  nodes.push(h('div', { class: 'surplus-recommend' }, ...recommendParts));
  setContent(container, ...nodes);
}

// ---- 成本构成 ---------------------------------------------------------------------
export function renderCost(container, result, name) {
  const s = result.summary;
  const b = s.breakdown;
  const parts = [
    ['外购物料', b.purchases],
    ['提炼用原料', b.refine],
    ['安装费（成本指数 + 设施税 + SCC）', b.fees],
    ['发明（T2 蓝图）', b.bpc],
    ['行星关税', b.piTax],
  ].filter(([, value]) => value > 0.005);
  const largest = Math.max(...parts.map(([, value]) => value), 0);
  const grossCost = parts.reduce((sum, [, value]) => sum + value, 0);
  const maxBar = Math.max(s.totalCost, s.sale.net, 0);
  // 实际采用的提炼方案里，缺口直接购买的金额（仅供参考的方案不算，它们的产物本来就是整类购买）
  const shortfallPurchase = Object.values(result.refinePlans ?? {})
    .filter((plan) => !plan.informational)
    .reduce((sum, plan) => sum + (plan.purchaseCost ?? 0), 0);
  // 矿物类产物按“买单价格比例”购买时（只在按买一价采购时生效），说明哪部分不含挂单费用
  const mineralRatio = result.settings?.buySide === 'buy' ? mineralBuyRatio(result.settings) : 100;
  const mineralNote =
    mineralRatio !== 100
      ? mineralRatio < 100
        ? `矿物类产物（矿物 / 冰矿产物 / 卫星原材料）按买一价的 ${mineralRatio}% 场外直接收购，不含经纪人费用。`
        : `矿物类产物（矿物 / 冰矿产物 / 卫星原材料）按买一价的 ${mineralRatio}% 挂单收购，含经纪人费用。`
      : '';

  setContent(container, 
    h('div', { class: 'pane-head' }, h('h2', null, '成本构成'), h('span', { class: 'muted' }, s.qty != null ? `共 ${fmtQty(s.qty)} 件` : `${result.products.length} 种成品`)),
    h('div', { class: 'bars' }, ...parts.map(([label, value]) => barRow({ name: label, value, max: largest, share: grossCost > 0 ? value / grossCost : 0 }))),
    b.credits > 0.005
      ? h('p', { class: 'hint', style: { margin: '-6px 6px 14px' } }, `另有抵扣 ${fmtIsk(b.credits, { compact: false })} ISK（未精炼中间物的副产品、多生产出的产物，按买一价卖出）`)
      : null,
    b.excess > 0.005
      ? h('p', { class: 'hint', style: { margin: '-6px 6px 14px' } }, `余料盈余 ${fmtIsk(b.excess, { compact: false })} ISK：多生产产物 / 副产品卖出后超出成本的部分，单独计入收益，不把成本抵成负数`)
      : null,
    shortfallPurchase > 0.005
      ? h('p', { class: 'hint', style: { margin: '-6px 6px 14px' } }, `外购物料中有 ${fmtIsk(shortfallPurchase, { compact: false })} ISK 是提炼缺口的直接购买：成交量上限内可买的矿石不够提炼，按采购单价补足（见提炼方案页）`)
      : null,
    s.purchaseBrokerRate > 0.00005
      ? h(
          'p',
          { class: 'hint', style: { margin: '-6px 6px 14px' } },
          `采购按买一价（挂单收购）计价，外购物料成本已包含经纪人费用 ${fmtPct(s.purchaseBrokerRate, 2)}（下购买订单时收取，费率随“经纪人关系学”等技能变化）。${mineralNote}`,
        )
      : mineralNote
        ? h('p', { class: 'hint', style: { margin: '-6px 6px 14px' } }, mineralNote)
        : null,
    h('div', { class: 'group' },
      h('h3', null, '成本与售价', h('span', { class: 'muted' }, '同一比例尺')),
      h('div', { class: 'bars' },
        barRow({ name: '总成本', value: Math.max(0, s.totalCost), max: maxBar, share: null, tip: name ? `${name} × ${fmtQty(s.qty)} 的总成本` : '本批成品的总成本' }),
        h('div', { class: 'bar-row', tabindex: '0', role: 'img', 'aria-label': `净售价 ${fmtIsk(s.sale.net, { compact: false })}` },
          h('span', { class: 'bar-name' }, '净售价'),
          h('span', { class: 'bar-track' }, h('i', { class: 'bar-fill', style: { width: `${maxBar > 0 ? clamp(s.sale.net / maxBar, 0, 1) * 100 : 0}%`, background: 'var(--baseline)' } })),
          h('span', { class: 'bar-value' }, fmtIsk(s.sale.net, { compact: false })),
          h('span', { class: 'bar-share' }),
        ),
      ),
    ),
    table(
      [['项目'], ['金额', true]],
      [
        h('tr', null, h('td', null, '成品销售额'), h('td', { class: 'num' }, fmtIsk(s.sale.gross, { compact: false }))),
        h('tr', null, h('td', { class: 'muted' }, '经纪人费用'), h('td', { class: 'num muted' }, fmtIsk(-s.sale.broker, { compact: false }))),
        h('tr', null, h('td', { class: 'muted' }, '交易税'), h('td', { class: 'num muted' }, fmtIsk(-s.sale.tax, { compact: false }))),
        h('tr', null, h('td', null, '净售价'), h('td', { class: 'num' }, fmtIsk(s.sale.net, { compact: false }))),
        h('tr', null, h('td', null, ...parts.map(([label]) => label).join(' + ')), h('td', { class: 'num' }, fmtIsk(grossCost, { compact: false }))),
        ...(b.credits > 0.005 ? [h('tr', null, h('td', { class: 'muted' }, '抵扣'), h('td', { class: 'num muted' }, fmtIsk(-b.credits, { compact: false })))] : []),
        h('tr', null, h('td', null, '总成本'), h('td', { class: 'num' }, fmtIsk(s.totalCost, { compact: false }))),
        ...(b.excess > 0.005 ? [h('tr', null, h('td', { class: 'muted' }, '余料盈余（单独计入利润）'), h('td', { class: 'num muted' }, `+${fmtIsk(b.excess, { compact: false })}`))] : []),
      ],
      [h('tr', null, h('td', null, '利润'), h('td', { class: 'num' }, fmtSigned(s.profit, (value) => fmtIsk(value, { compact: false }))))],
    ),
    ...(result.invention?.length
      ? [h('p', { class: 'hint' }, '发明用的数据核心、解码器已按物料汇总在“原材料汇总”页；蓝图拷贝费与发明作业费已计入上方的“发明（T2 蓝图）”。')]
      : []),
    ...(result.planetary?.tiers?.length || result.planetary?.direct?.length
      ? [h('p', { class: 'hint' }, '行星产物、直接使用的行星材料、各级成本与产线排布见“行星产物”页。')]
      : []),
  );
}
