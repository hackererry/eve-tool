/** 热门成品排行榜面板（顶部「热门成品」按钮打开）。只渲染，操作通过 actions 回调交给 app.js。 */
import { fmtInt, fmtIsk, h } from './format.js';

const count = (value) => (value == null ? '—' : fmtIsk(value));
const money = (value) => (value == null ? '—' : fmtIsk(value));
const COLUMNS = 10;
const PER_CATEGORY = 10;

/** 表格的一行物品。 */
function itemRow(item, rank, actions) {
  return h(
    'tr',
    null,
    h('td', { class: 'num' }, fmtInt(rank)),
    h(
      'td',
      { class: 'hot-name' },
      h('strong', null, item.zh || item.en || `#${item.id}`),
      item.en && item.en !== item.zh ? h('span', { class: 'en' }, item.en) : null,
    ),
    h('td', null, item.category?.zh || item.category?.en || '—'),
    h('td', { class: 'num' }, count(item.avg7)),
    h('td', { class: 'num' }, count(item.avg30)),
    h('td', { class: 'num' }, money(item.avgPrice30)),
    h('td', { class: 'num' }, money(item.sell)),
    h('td', { class: 'num' }, count(item.sellVol)),
    h('td', { class: 'num', title: `剔除异常价后的买单数 ${fmtInt(item.buyCount)}` }, count(item.buyVol)),
    h('td', null, h('button', { type: 'button', class: 'btn btn-sm', onclick: () => actions.add(item.id) }, '加入清单')),
  );
}

export function renderHotPanel(container, state, actions) {
  const hot = state.hot;
  if (!hot.open) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  container.hidden = false;
  const data = hot.data;

  const refreshButton = h(
    'button',
    { type: 'button', class: 'btn btn-sm', disabled: hot.loading, onclick: () => actions.refresh() },
    hot.loading ? '正在获取…' : data ? '刷新榜单' : '获取榜单',
  );
  const closeButton = h('button', { type: 'button', class: 'btn btn-sm', onclick: () => actions.close() }, '关闭');

  const head = h(
    'div',
    { class: 'hot-head' },
    h(
      'div',
      null,
      h('h2', null, 'Jita 热门成品'),
      h(
        'p',
        { class: 'hint' },
        '按 The Forge 星域（≈ Jita）近 7 / 30 天平均日成交量排序；卖一价与卖单量为 Jita 4-4 当前值，买单量已剔除价格异常（偏离买单价格中位数超过 −20% / +25%）的挂单。',
      ),
    ),
    h('div', { class: 'hot-head-actions' }, refreshButton, closeButton),
  );

  let meta = null;
  if (data) {
    const generated = new Date(data.generatedAt).toLocaleString('zh-CN', { hour12: false });
    meta = h(
      'p',
      { class: 'hot-meta' },
      `生成于 ${generated} · 全部 ${fmtInt(data.scanned)} 种可制造物品都查询了成交历史`,
      data.failed ? ` · ${fmtInt(data.failed)} 种历史获取失败` : '',
      data.stale ? ' · 接口暂时不可用，显示的是上次缓存的榜单' : '',
    );
  }

  const pill = (active, label, onclick) =>
    h('button', { type: 'button', class: `pill${active ? ' is-on' : ''}`, 'aria-pressed': active ? 'true' : 'false', onclick }, label);

  let controls = null;
  if (data) {
    const categories = new Map();
    for (const item of data.items) if (item.category) categories.set(String(item.category.id), item.category.zh || item.category.en || `#${item.category.id}`);
    const categorySelect = h(
      'select',
      { id: 'hot-category', 'aria-label': '按类别筛选', onchange: () => actions.category(categorySelect.value) },
      h('option', { value: '' }, '全部类别'),
      ...[...categories].sort((a, b) => a[1].localeCompare(b[1])).map(([id, label]) => h('option', { value: id }, label)),
    );
    categorySelect.value = hot.category;
    const techSelect = h(
      'select',
      { id: 'hot-tech', 'aria-label': '按科技等级筛选', onchange: () => actions.tech(techSelect.value) },
      h('option', { value: '' }, '全部等级'),
      h('option', { value: '1' }, 'T1'),
      h('option', { value: '2' }, 'T2'),
      h('option', { value: '3' }, 'T3'),
    );
    techSelect.value = hot.tech;
    const view = hot.view === 'all' ? 'all' : 'category';
    controls = h(
      'div',
      { class: 'hot-controls' },
      h('div', { class: 'hot-sort', role: 'group', 'aria-label': '视图' }, pill(view === 'category', '每类前 10', () => actions.view('category')), pill(view === 'all', '总榜', () => actions.view('all'))),
      categorySelect,
      techSelect,
      h(
        'div',
        { class: 'hot-sort', role: 'group', 'aria-label': '排序方式' },
        h('span', { class: 'muted' }, '排序：'),
        pill(hot.sort !== 'avg30', '按 7 日均', () => actions.sort('avg7')),
        pill(hot.sort === 'avg30', '按 30 日均', () => actions.sort('avg30')),
      ),
    );
  }

  let body;
  if (hot.loading && !data) {
    body = h('div', { class: 'hot-state' }, '正在获取全部可制造物品的历史成交与 Jita 4-4 买单数据……首次约需 8 分钟（之后使用本地缓存，每天更新一次）。');
  } else if (hot.error && !data) {
    body = h(
      'div',
      { class: 'hot-state is-error' },
      `获取失败：${hot.error}`,
      h('button', { type: 'button', class: 'btn btn-sm', onclick: () => actions.refresh() }, '重试'),
    );
  } else if (!data) {
    body = h('div', { class: 'hot-state' }, '正在获取热销数据…');
  } else {
    const sortKey = hot.sort === 'avg30' ? 'avg30' : 'avg7';
    const otherKey = sortKey === 'avg7' ? 'avg30' : 'avg7';
    const view = hot.view === 'all' ? 'all' : 'category';
    const sortItems = (list) => [...list].sort((a, b) => b[sortKey] - a[sortKey] || b[otherKey] - a[otherKey] || a.id - b.id);
    const filtered = sortItems(
      data.items.filter((item) => (!hot.category || String(item.category?.id) === String(hot.category)) && (!hot.tech || String(item.tech) === String(hot.tech))),
    );
    const windowDays = sortKey === 'avg7' ? 7 : 30;
    if (!filtered.length) {
      body = h('div', { class: 'hot-state' }, '没有符合筛选条件的物品。');
    } else {
      const header = h(
        'thead',
        null,
        h(
          'tr',
          null,
          h('th', null, '#'),
          h('th', null, '物品'),
          h('th', null, '类别'),
          h('th', { class: 'num' }, '7 日均销量'),
          h('th', { class: 'num' }, '30 日均销量'),
          h('th', { class: 'num' }, '30 日均价'),
          h('th', { class: 'num' }, 'Jita 4-4 卖一价'),
          h('th', { class: 'num' }, '站内卖单量'),
          h('th', { class: 'num' }, '站内买单量'),
          h('th', null, ''),
        ),
      );
      let rows;
      if (view === 'category') {
        const groups = new Map();
        for (const item of filtered) {
          const key = item.category ? String(item.category.id) : 'other';
          if (!groups.has(key)) groups.set(key, { label: item.category?.zh || item.category?.en || '其他', items: [] });
          groups.get(key).items.push(item);
        }
        // 组间按各组第 1 名的排序值从高到低（filtered 已排序，组的首次出现顺序即第 1 名顺序）
        rows = [...groups.values()].flatMap((group) => {
          const top = group.items.slice(0, PER_CATEGORY);
          const title = `${group.label} · 前 ${top.length} 名（共 ${fmtInt(group.items.length)} 种，按近 ${windowDays} 天日均成交量）`;
          return [h('tr', { class: 'hot-group' }, h('td', { colspan: String(COLUMNS) }, title)), ...top.map((item, index) => itemRow(item, index + 1, actions))];
        });
      } else {
        rows = filtered.map((item, index) => itemRow(item, index + 1, actions));
      }
      body = h('div', { class: 'hot-table-wrap' }, h('table', { class: 'hot-table' }, header, h('tbody', null, ...rows)));
    }
  }

  const dialog = h(
    'div',
    { class: 'hot-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Jita 热门成品', onclick: (event) => event.stopPropagation() },
    head,
    meta,
    hot.error && data ? h('p', { class: 'hot-meta hot-error' }, `刷新失败：${hot.error}（显示的是上次缓存）`) : null,
    controls,
    body,
  );
  container.replaceChildren(dialog);
}
