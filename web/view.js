/** 各标签页的渲染。只把计算结果画到页面上，不保存状态；用户的操作通过 actions 回调交给 app.js。 */
import { clamp, fmtDuration, fmtInt, fmtIsk, fmtPct, fmtQty, fmtSigned, fmtUnit, fmtVol, h } from './format.js';
import { REFINE_FAMILIES } from './rules.js';
import { sourceCandidates } from './refine.js';

const KIND_LABEL = { manufacture: '制造', reaction: '反应', pi: '行星' };
const ACTIVITY_LABEL = { manufacturing: '蓝图制造', reaction: '反应', pi: '行星开发', unrefined: '未精炼路线' };
/** 原材料汇总中各类别的显示顺序。 */
const RAW_ORDER = ['ore', 'ice_ore', 'moon_ore', 'gas', 'pi0', 'salvage', 'datacore', 'decryptor', 'relic', 'mineral', 'ice_product', 'moon_raw', 'moon_processed', 'moon_advanced'];
const buySideLabel = (side) => (side === 'buy' ? '买一价' : '卖一价');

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
export function renderSummary(container, result, nameOf = () => '') {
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
          h('div', { class: 'tile-label' }, '各成品'),
          table(
            [['成品'], ['数量', true], ['单件成本', true], ['单件净售价', true], ['体积', true], ['单位体积利润', true], ['利润', true], ['利润率', true]],
            list.map((p) =>
              h(
                'tr',
                null,
                h('td', null, h('span', { class: 'zh' }, nameOf(p.id))),
                h('td', { class: 'num' }, fmtQty(p.qty)),
                h('td', { class: 'num' }, fmtIsk(p.unitCost)),
                h('td', { class: 'num' }, p.sale.net > 0 ? fmtIsk(p.sale.net / p.qty) : '—'),
                h('td', { class: 'num', title: `单件 ${fmtVol(p.unitVolume)}` }, fmtVol(p.totalVolume)),
                h('td', { class: 'num' }, p.profitPerVolume == null ? '—' : `${fmtIsk(p.profitPerVolume)}/m³`),
                h('td', { class: `num ${p.profit >= 0 ? 'pos' : 'neg'}` }, fmtSigned(p.profit, fmtIsk)),
                h('td', { class: 'num' }, fmtPct(p.margin)),
              ),
            ),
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

function detailText(node, buySide) {
  const d = node.detail;
  if (node.kind === 'none') return '没有市场价格，也没有可用的配方';
  if (node.kind === 'buy') {
    if (d?.source === 'pi0') return '本星球开采的行星原料，按设定单价计入';
    return `按${buySideLabel(buySide)}采购${buySide === 'buy' ? '（挂单收购，含经纪费）' : ''}`;
  }
  if (node.kind === 'refine') {
    if (node.family) return '由原料提炼，用量见“提炼方案”';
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
    if (d.activity === 'manufacture') parts.push(`ME ${d.me}% · TE ${d.te}%`);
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
 * @param {{expanded:Set<string>, buySide:string, isPinned:Function, toggle:Function, choose:Function, reset:Function}} args
 */
export function renderTree(container, result, { expanded, buySide, isPinned, toggle, choose, reset }) {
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
      h('td', { class: 'detail' }, detailText(node, buySide)),
    );
  });
  setContent(container, table(
    [['物品'], ['需求', true], ['获取方式（点击切换）'], ['单价', true], ['小计', true], ['占比'], ['工序说明']],
    body,
  ));
}

// ---- 行星开发各级产物 --------------------------------------------------------------
/** 自产行星产物（四级→一级）按层级的表格；没有自产行星产物时返回空数组。 */
function planetaryBlocks(result, { showOwn = false } = {}) {
  const tiers = result.planetary?.tiers ?? [];
  if (!tiers.length) return [];
  const head = showOwn
    ? [['产物'], ['需求数量', true], ['周期', true], ['单件成本', true], ['成本小计（含下级）', true], ['本级新增', true]]
    : [['产物'], ['需求数量', true], ['周期', true], ['单件成本', true], ['成本小计（含下级）', true]];
  return tiers.map((tier) =>
    h('div', { class: 'group' },
      h('h3', null, tier.label, h('span', { class: 'muted' }, `${tier.items.length} 种 · 含下级成本 ${fmtIsk(tier.cost, { compact: false })}${tier.ownCost > 0.005 ? ` · 本级新增 ${fmtIsk(tier.ownCost, { compact: false })}` : ''}`)),
      table(
        head,
        tier.items.map((item) =>
          h('tr', null,
            h('td', null, h('span', { class: 'zh' }, item.zh || item.en), item.zh && item.zh !== item.en ? h('span', { class: 'en' }, item.en) : null),
            h('td', { class: 'num' }, fmtQty(item.qty)),
            h('td', { class: 'num' }, fmtQty(item.cycles)),
            h('td', { class: 'num' }, item.qty > 0 ? fmtUnit(item.unitCost) : '—'),
            h('td', { class: 'num' }, fmtIsk(item.cost, { compact: false })),
            showOwn ? h('td', { class: 'num' }, fmtIsk(item.own, { compact: false })) : null,
          ),
        ),
      ),
      h('p', { class: 'hint' }, '成本小计含下级产物与 P0 行星原料采购，各层不重复相加；P0 行星原料列在外购清单里。'),
    ));
}

// ---- 原材料汇总 -------------------------------------------------------------------
export function renderRaw(container, result) {
  if (!result.rawGroups.length) {
    setContent(container, h('div', { class: 'empty' }, '没有需要外购的物料。'));
    return;
  }
  const total = result.purchases.reduce((sum, p) => sum + p.cost, 0);
  const totalVolume = result.purchases.reduce((sum, p) => sum + (p.volume ?? 0), 0);
  const largest = Math.max(...result.rawGroups.map((g) => g.cost), 0);
  const rank = new Map(RAW_ORDER.map((cls, i) => [cls, i]));
  const groups = [...result.rawGroups].sort((a, b) => (rank.get(a.cls) ?? 99) - (rank.get(b.cls) ?? 99) || b.cost - a.cost);
  setContent(container,
    h('div', { class: 'pane-head' }, h('h2', null, '外购物料按类别'), h('span', { class: 'muted' }, `合计 ${fmtIsk(total, { compact: false })} ISK · ${result.purchases.length} 种 · 总体积 ${fmtVol(totalVolume)}。其中发明用的数据核心在成本构成里计入“发明（T2 蓝图）”`),
    h('div', { class: 'bars' }, ...result.rawGroups.map((g) => barRow({ name: g.label, value: g.cost, max: largest, share: total > 0 ? g.cost / total : 0 }))),
    ...groups.map((g) =>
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
      ))),
    ...(result.planetary?.tiers?.length
      ? [
          h('div', { class: 'pane-head' }, h('h2', null, '自产行星产物（行星开发各级）'), h('span', { class: 'muted' }, '由行星开发自制，数量为各级产物的总需求')),
          ...planetaryBlocks(result),
        ]
      : []),
  );
}

// ---- 提炼方案 ---------------------------------------------------------------------
export function renderRefine(container, result, state, actions) {
  const { reprocess } = state;
  const nodes = [];
  const nodeOf = (id) => state.nodes?.[id];
  const names = reprocess.names ?? {};
  const nameOf = (id) => nodeOf(id)?.zh || nodeOf(id)?.en || names[id]?.[1] || names[id]?.[0] || reprocess.entries[id]?.z || reprocess.entries[id]?.n || `#${id}`;
  const enOf = (id) => nodeOf(id)?.en || names[id]?.[0] || reprocess.entries[id]?.n || '';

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
      const comparable = plan.totalCost != null && plan.buyCost != null && plan.buyCost > 0;
      const compare = comparable
        ? `自行提炼总成本 ${fmtIsk(plan.totalCost)}，直接购买 ${fmtIsk(plan.buyCost)}，提炼比购买${plan.cheaper ? '便宜' : '贵'} ${fmtPct(Math.abs(1 - plan.totalCost / plan.buyCost))}`
        : '部分产物没有市场价格，无法与直接购买比较';
      body.push(
        h('p', { class: 'hint' },
          plan.informational ? '当前按市价购买，以下是若改为自行提炼的参考方案。' : '',
          plan.scaled ? '批数按比例折算，实际提炼时需取整到整批。' : '',
          `提炼率 ${fmtPct(result.refineYield, 1)} · 原料成本 ${fmtIsk(plan.oreCost, { compact: false })}`,
          plan.surplusCredit ? ` · 盈余产物抵扣 ${fmtIsk(plan.surplusCredit, { compact: false })}` : '',
          ` · 净成本 ${fmtIsk(plan.netCost, { compact: false })} ISK · ${compare}`,
          plan.solver === 'global' ? ' · 自动选矿：全局最优（满足需求的最低矿石采购成本）' : plan.converged ? '' : ' · （迭代未完全收敛，采用已找到的最佳可行方案）',
        ),
        table(
          [['产物'], ['需求', true], ['产量', true], ['提炼用原料（每批产出）', true], ['批数', true], ['提炼单位成本', true], ['市场价', true]],
          plan.materials.map((m) => {
            const candidates = sourceCandidates({
              family,
              materialId: m.id,
              demand: m.demand,
              sourcesOf: reprocess.sources,
              entries: reprocess.entries,
              yieldFraction: result.refineYield,
              batchCost: result.helpers.batchCost,
              sellValue: result.helpers.sellValue,
              supply: result.helpers.supply,
            });
            // 下拉框显示当前使用的原料；未手动指定时就是自动选出的那种（标有“自动”）
            const pinnedSrc = state.settings.oreChoice?.[m.id];
            const effectivePinned = pinnedSrc != null && candidates.some((c) => c.srcId === pinnedSrc) ? pinnedSrc : null;
            const oreLabel = (c) => {
              const entry = reprocess.entries[c.srcId];
              return `${entry.z && entry.z !== entry.n ? `${entry.z} ${entry.n}` : entry.n} · ${entry.b} 单位一批 → ${c.per} 个${c.thin ? '（挂单量不足）' : ''}`;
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
            const market = result.helpers.buyUnit(m.id);
            return h('tr', null,
              h('td', null, h('span', { class: 'zh' }, nameOf(m.id)), h('span', { class: 'en' }, enOf(m.id))),
              h('td', { class: 'num' }, fmtQty(m.demand)),
              h('td', { class: 'num' }, fmtQty(m.produced), m.surplus > 0 ? h('span', { class: 'muted' }, ` (+${fmtQty(m.surplus)})`) : null),
              h('td', null, candidates.length ? select : h('span', { class: 'muted' }, '没有可购买的原料')),
              h('td', { class: 'num' }, fmtQty(m.batches)),
              h('td', { class: 'num' }, fmtUnit(m.unit)),
              h('td', { class: 'num muted' }, fmtUnit(market)),
            );
          }),
        ),
        plan.ores.length
          ? h('h3', { style: { margin: '12px 4px 6px', fontSize: '13px' } }, '原料合计')
          : null,
        plan.ores.length
          ? table(
              [['原料'], ['批数', true], ['数量', true], ['单价', true], ['成本', true]],
              plan.ores.map((ore) => {
                const entry = reprocess.entries[ore.srcId] ?? {};
                return h('tr', null,
                  h('td', null, h('span', { class: 'zh' }, entry.z || entry.n || `#${ore.srcId}`), entry.z && entry.z !== entry.n ? h('span', { class: 'en' }, entry.n) : null),
                  h('td', { class: 'num' }, fmtQty(ore.batches)),
                  h('td', { class: 'num' }, fmtQty(ore.units)),
                  h('td', { class: 'num' }, fmtUnit(result.helpers.buyUnit(ore.srcId))),
                  h('td', { class: 'num' }, fmtIsk(ore.batches * (result.helpers.batchCost(ore.srcId) ?? 0), { compact: false })),
                );
              }),
            )
          : null,
      );

      // 余料盈余明细：这条提炼路线多出来的产物（没有需求、超出抵消原料成本的部分）
      const canCredit = state.settings.creditByproducts !== false;
      const surplusItems = plan.materials.filter((m) => m.surplus > 0.005);
      if (surplusItems.length) {
        const thinIds = new Set((result.summary.thinMarket ?? []).map((t) => t.id));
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
                h(
                  'td',
                  null,
                  thinIds.has(m.id)
                    ? h('span', { class: 'neg' }, '超过买一价挂单量')
                    : h('span', { class: 'muted' }, !canCredit ? '未计入' : unitValue == null ? '缺少市场价格' : '按买一价抵扣'),
                ),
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

  setContent(container, 
    h('div', { class: 'pane-head' }, h('h2', null, '成本构成'), h('span', { class: 'muted' }, s.qty != null ? `共 ${fmtQty(s.qty)} 件` : `${result.products.length} 种成品`)),
    h('div', { class: 'bars' }, ...parts.map(([label, value]) => barRow({ name: label, value, max: largest, share: grossCost > 0 ? value / grossCost : 0 }))),
    b.credits > 0.005
      ? h('p', { class: 'hint', style: { margin: '-6px 6px 14px' } }, `另有抵扣 ${fmtIsk(b.credits, { compact: false })} ISK（未精炼中间物的副产品、多生产出的产物，按买一价卖出）`)
      : null,
    b.excess > 0.005
      ? h('p', { class: 'hint', style: { margin: '-6px 6px 14px' } }, `余料盈余 ${fmtIsk(b.excess, { compact: false })} ISK：多生产产物 / 副产品卖出后超出成本的部分，单独计入收益，不把成本抵成负数`)
      : null,
    s.purchaseBrokerRate > 0.00005
      ? h('p', { class: 'hint', style: { margin: '-6px 6px 14px' } }, `采购按买一价（挂单收购）计价，外购物料成本已包含经纪人费用 ${fmtPct(s.purchaseBrokerRate, 2)}（下购买订单时收取，费率随“经纪人关系学”等技能变化）。`)
      : null,
    h('div', { class: 'group' },
      h('h3', null, '成本与售价', h('span', { class: 'muted' }, '同一比例尺')),
      h('div', { class: 'bars' },
        barRow({ name: '总成本', value: Math.max(0, s.totalCost), max: maxBar, share: null, tip: `${name} × ${fmtQty(s.qty)} 的总成本` }),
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
    ...(result.planetary?.tiers?.length
      ? [
          h('div', { class: 'pane-head' }, h('h2', null, '行星开发各级成本'), h('span', { class: 'muted' }, '各级行星产物由行星开发自制时的数量与成本分解')),
          ...planetaryBlocks(result, { showOwn: true }),
        ]
      : []),
  );
}
