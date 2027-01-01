/** 热门成品排行榜面板（顶部「热门成品」按钮打开）。只渲染，操作通过 actions 回调交给 app.js。 */
import { fmtInt, fmtIsk, h } from './format.js';

const count = (value) => (value == null ? '—' : fmtIsk(value));
const money = (value) => (value == null ? '—' : fmtIsk(value));
const COLUMNS = 10;
const PER_CATEGORY = 10;

const itemName = (item) => item.zh || item.en || `#${item.id}`;

/** 设置「加入清单」按钮的状态：已在本方案生产清单里的成品显示为「已加入」，不能重复添加。 */
function setAddedState(button, added) {
  if (button.disabled === added) return; // 状态没变就不动 DOM
  button.textContent = added ? '✓ 已加入' : '加入清单';
  button.classList.toggle('is-added', added);
  button.disabled = added;
  button.title = added ? '已在本方案的生产清单里' : '';
}

/** 生产清单变化后，只刷新各行按钮的「加入清单 / 已加入」状态，不整块重绘（保住滚动位置）。 */
export function syncHotAdded(container, productIds) {
  const added = new Set([...productIds].map(String));
  for (const button of container.querySelectorAll('button[data-hot-id]')) setAddedState(button, added.has(button.dataset.hotId));
}

/** 面板里列表上方的提示行（加入结果等）：notice 为 { message, kind: 'ok' | 'error' | 'info' } 或 null。只换文字，不整块重绘。 */
export function setHotNotice(container, notice) {
  const el = container.querySelector('.hot-notice');
  if (!el) return;
  el.textContent = notice?.message ?? '';
  el.className = `hot-notice${notice?.kind ? ` is-${notice.kind}` : ''}`;
}

/** 表格的一行物品。addedIds：已在本方案生产清单里的成品 id（字符串）。 */
function itemRow(item, rank, actions, addedIds) {
  const addButton = h(
    'button',
    {
      type: 'button',
      class: 'btn btn-sm hot-add',
      'data-hot-id': String(item.id),
      onclick: () => actions.add(item.id, itemName(item)),
    },
    '加入清单',
  );
  setAddedState(addButton, addedIds.has(String(item.id)));
  return h(
    'tr',
    null,
    h('td', { class: 'num' }, fmtInt(rank)),
    h(
      'td',
      { class: 'hot-name' },
      h('strong', null, itemName(item)),
      item.en && item.en !== item.zh ? h('span', { class: 'en' }, item.en) : null,
    ),
    h('td', null, item.category?.zh || item.category?.en || '—'),
    h('td', { class: 'num' }, count(item.avg7)),
    h('td', { class: 'num' }, count(item.avg30)),
    h('td', { class: 'num' }, money(item.avgPrice30)),
    h('td', { class: 'num' }, money(item.sell)),
    h('td', { class: 'num' }, count(item.sellVol)),
    h('td', { class: 'num', title: `剔除异常价后的买单数 ${fmtInt(item.buyCount)}` }, count(item.buyVol)),
    h('td', null, addButton),
  );
}

/**
 * keepScroll：重绘时保留列表的滚动位置。后台同步期间每 2 秒重绘一次，同步状态变化、读完数据也会重绘，
 * 这些时候列表内容没变，不该跳回顶部；切换视图 / 排序 / 筛选时传 false，回到顶部看新列表。
 */
export function renderHotPanel(container, state, actions, { keepScroll = true } = {}) {
  const hot = state.hot;
  if (!hot.open) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  container.hidden = false;
  const addedIds = new Set(state.products.map((p) => String(p.id)));
  const data = hot.data;
  const syncing = hot.sync?.state === 'running';

  const syncButton = h(
    'button',
    {
      type: 'button',
      class: 'btn btn-sm',
      disabled: syncing,
      title: syncing ? '后台正在同步，同一时间只允许一个同步任务' : '在后台重新拉取全部可制造物品的历史成交与 Jita 4-4 买单数据',
      onclick: () => actions.sync(),
    },
    syncing ? '同步中…' : '同步数据',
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
        '按 The Forge 星域（≈ Jita）近 7 / 30 天平均日成交量排序；卖一价与卖单量为 Jita 4-4 当前值，买单量已剔除价格异常（偏离买单价格中位数超过 −20% / +25%）的挂单。本面板只展示服务端已拉取的数据，需要更新时点击「同步数据」。',
      ),
    ),
    h('div', { class: 'hot-head-actions' }, syncButton, closeButton),
  );

  let meta = null;
  if (data) {
    const generated = new Date(data.generatedAt).toLocaleString('zh-CN', { hour12: false });
    meta = h(
      'p',
      { class: 'hot-meta' },
      `拉取时间：${generated} · 共 ${fmtInt(data.scanned)} 种可制造物品`,
      data.failed ? ` · ${fmtInt(data.failed)} 种历史获取失败` : '',
      data.stale ? ' · 接口暂时不可用，显示的是上次缓存的榜单' : '',
    );
  }
  let syncNote = null;
  if (syncing) {
    const started = hot.sync.startedAt ? new Date(hot.sync.startedAt).toLocaleString('zh-CN', { hour12: false }) : '';
    syncNote = h('p', { class: 'hot-meta' }, started ? `后台正在同步（开始于 ${started}）…` : '后台正在同步…');
  } else if (hot.sync?.state === 'error') {
    syncNote = h('p', { class: 'hot-meta hot-error' }, hot.sync.message || '最近一次同步失败');
  } else if (hot.sync?.state === 'done' && hot.sync.finishedAt) {
    const finished = new Date(hot.sync.finishedAt).toLocaleString('zh-CN', { hour12: false });
    syncNote = h('p', { class: 'hot-meta' }, `最近一次同步：${finished}（${hot.sync.message}）`);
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
    body = h('div', { class: 'hot-state' }, '正在读取已拉取的热门成品数据…');
  } else if (hot.error && !data) {
    body = h(
      'div',
      { class: 'hot-state is-error' },
      `读取失败：${hot.error}`,
      h('button', { type: 'button', class: 'btn btn-sm', onclick: () => actions.reload() }, '重试'),
    );
  } else if (!data && syncing) {
    body = h('div', { class: 'hot-state' }, '还没有已拉取的数据，后台正在同步全部可制造物品（首次约需 8 分钟），完成后这里会自动刷新。');
  } else if (!data) {
    body = h('div', { class: 'hot-state' }, '还没有拉取过热门成品数据。点击右上角「同步数据」让后台拉取（首次约需 8 分钟）。');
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
          return [h('tr', { class: 'hot-group' }, h('td', { colspan: String(COLUMNS) }, title)), ...top.map((item, index) => itemRow(item, index + 1, actions, addedIds))];
        });
      } else {
        rows = filtered.map((item, index) => itemRow(item, index + 1, actions, addedIds));
      }
      body = h('div', { class: 'hot-table-wrap' }, h('table', { class: 'hot-table' }, header, h('tbody', null, ...rows)));
    }
  }

  const dialog = h(
    'div',
    { class: 'hot-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Jita 热门成品', onclick: (event) => event.stopPropagation() },
    head,
    meta,
    syncNote,
    hot.error && data ? h('p', { class: 'hot-meta hot-error' }, `读取失败：${hot.error}`) : null,
    controls,
    // 提示行始终占位：出现提示时列表不会上下跳动
    h('p', { class: `hot-notice${hot.notice?.kind ? ` is-${hot.notice.kind}` : ''}` }, hot.notice?.message ?? ''),
    body,
  );
  const previous = keepScroll ? container.querySelector('.hot-table-wrap') : null;
  const scroll = previous ? { top: previous.scrollTop, left: previous.scrollLeft } : null;
  container.replaceChildren(dialog);
  const wrap = dialog.querySelector('.hot-table-wrap');
  if (wrap && scroll) {
    wrap.scrollTop = scroll.top;
    wrap.scrollLeft = scroll.left;
  }
}
