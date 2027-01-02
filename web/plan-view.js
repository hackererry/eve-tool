/** 生产清单（左侧）与工艺树标签页里的成品切换条。只渲染，不改状态；操作通过 actions 回调交给 app.js。 */
import { fmtIsk, fmtQty, fmtVol, h } from './format.js';
import { activePlan } from './plans.js';

/**
 * 左侧的方案栏：选择、保存、另存为、重命名、删除、导入、导出本地保存的方案。
 * state.planEdit 为 { mode: 'saveAs' | 'rename', value } 时在栏内展开名称输入框。
 */
export function renderPlanBar(container, state, actions) {
  const store = state.plans;
  const active = activePlan(store);
  const select = h(
    'select',
    { id: 'plan-select', 'aria-label': '当前方案', title: '切换方案', onchange: () => actions.select(select.value || null) },
    h('option', { value: '' }, '未保存的方案'),
    ...store.plans.map((plan) => h('option', { value: plan.id }, plan.name)),
  );
  select.value = store.activeId ?? '';
  if (!store.activeId) select.selectedIndex = 0;

  const button = (label, title, onclick, disabled = false) =>
    h('button', { type: 'button', class: 'btn btn-sm', title, disabled, onclick }, label);

  const fileInput = h('input', {
    type: 'file',
    accept: '.json,application/json',
    hidden: true,
    'aria-hidden': 'true',
    onchange: () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (file) actions.import(file);
    },
  });

  let editRow = null;
  if (state.planEdit) {
    const mode = state.planEdit.mode;
    const input = h('input', {
      id: 'plan-name-input',
      type: 'text',
      maxlength: '60',
      placeholder: '方案名称',
      'aria-label': '方案名称',
      onkeydown: (event) => {
        if (event.key === 'Enter') confirm();
        else if (event.key === 'Escape') actions.cancelEdit();
      },
      // 重算会把方案栏整块重绘：把正在输入的文字写回状态，重绘后不丢
      oninput: () => {
        state.planEdit.value = input.value;
      },
    });
    input.value = state.planEdit.value ?? '';
    const confirm = () => {
      const name = input.value.trim();
      if (!name) {
        input.focus();
        return;
      }
      if (mode === 'rename') actions.rename(name);
      else actions.saveAs(name);
    };
    editRow = h(
      'div',
      { class: 'plan-edit' },
      input,
      h('button', { type: 'button', class: 'btn btn-sm', onclick: confirm }, '确定'),
      h('button', { type: 'button', class: 'btn btn-sm', onclick: () => actions.cancelEdit() }, '取消'),
    );
  }

  // 注意 replaceChildren 会把 null 渲染成文字，先过滤掉
  container.replaceChildren(...[
    h(
      'div',
      { class: 'plan-head' },
      h('strong', null, '方案'),
      h(
        'div',
        { class: 'plan-head-actions' },
        h('span', { class: 'muted' }, active ? '改动自动保存' : '未保存到方案库'),
        h('span', { id: 'plan-sync', class: 'muted sync-badge' }, ''),
      ),
    ),
    select,
    editRow,
    h(
      'div',
      { class: 'plan-bar-actions' },
      button(active ? '另存为' : '保存为方案', active ? '把当前状态另存为一个新方案' : '把当前状态保存为一个命名方案', () => actions.edit('saveAs')),
      button('重命名', '重命名当前方案', () => actions.edit('rename'), !active),
      button('删除', '删除当前方案（当前页面内容保留，变为未保存状态）', () => actions.remove(), !active),
      button('导出', '把当前方案导出为 JSON 文件', () => actions.export(), !active),
      button('导入', '从 JSON 文件导入方案', () => fileInput.click()),
      button('历史', '查看工作区的历史快照，可恢复到历史版本', () => actions.openHistory()),
      fileInput,
    ),
    historyBlock(state, actions),
  ].filter(Boolean));
}

/** 工作区历史快照面板。每份快照可以整体恢复，也可以把其中某个方案恢复成一个新方案。 */
function historyBlock(state, actions) {
  const hist = state.planHistory;
  if (!hist?.open) return null;
  const timeText = (iso) => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN', { hour12: false });
  };
  const body = hist.loading
    ? h('p', { class: 'hint' }, '正在读取历史记录…')
    : hist.error
      ? h('p', { class: 'hint neg' }, `读取失败：${hist.error}`)
      : !hist.items?.length
        ? h('p', { class: 'hint' }, '还没有历史快照。')
        : hist.items.map((item) =>
            h(
              'div',
              { class: 'plan-history-item' },
              h(
                'div',
                { class: 'plan-history-head' },
                h('span', null, `${timeText(item.createdAt)} · 版本 ${item.rev ?? '—'}`),
                h('button', { type: 'button', class: 'btn btn-sm', title: '用这份快照整体覆盖当前工作区（当前版本会先自动存一份快照）', onclick: () => actions.restoreHistoryWorkspace(item.id) }, '整体恢复'),
              ),
              ...(item.plans ?? []).map((plan) =>
                h(
                  'div',
                  { class: 'plan-history-row' },
                  h('span', null, `${plan.name}（${fmtQty(plan.products)} 个成品）`),
                  h('button', { type: 'button', class: 'btn btn-sm', onclick: () => actions.restoreHistoryPlan(item.id, plan.id) }, '恢复为新方案'),
                ),
              ),
            ),
          );
  return h(
    'div',
    { class: 'plan-history' },
    h('div', { class: 'plan-head' }, h('strong', null, '历史记录'), h('button', { type: 'button', class: 'btn btn-sm', onclick: () => actions.closeHistory() }, '关闭')),
    body,
  );
}

/** 当前正在拖拽的指针操作，重新开始拖拽或松手时清理监听 */
let planDrag = null;

/** 拖拽手柄按下：跟随指针移动，高亮目标位置，松手时调用 actions.move 调整生产清单顺序。 */
function startPlanDrag(event, sourceId, actions) {
  if (event.button != null && event.button !== 0) return;
  event.preventDefault();
  const handle = event.currentTarget;
  const row = handle?.closest?.('.plan-row');
  if (!row) return;
  planDrag?.cleanup();
  let drop = null;
  let marked = null;
  const clearMark = () => {
    marked?.classList.remove('is-drop-before', 'is-drop-after');
    marked = null;
  };
  const cleanup = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    row.classList.remove('is-dragging');
    clearMark();
    if (planDrag === current) planDrag = null;
  };
  const onMove = (moveEvent) => {
    const el = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY);
    const target = el?.closest?.('.plan-row');
    if (!target) return;
    if (target === row || target.dataset.productId === String(sourceId)) {
      clearMark();
      drop = null;
      return;
    }
    clearMark();
    const rect = target.getBoundingClientRect();
    const position = moveEvent.clientY >= rect.top + rect.height / 2 ? 'after' : 'before';
    target.classList.add(position === 'after' ? 'is-drop-after' : 'is-drop-before');
    marked = target;
    drop = { id: Number(target.dataset.productId), position };
  };
  const finish = (commit) => {
    const next = drop;
    cleanup();
    if (commit && next) actions.move?.(sourceId, next.id, next.position);
  };
  const onUp = () => finish(true);
  const onCancel = () => finish(false);
  const current = { cleanup };
  planDrag = current;
  row.classList.add('is-dragging');
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
}

/** 生产清单「批量调整数量」的快捷倍数：÷2 与 ×2、×5、×10 互为逆操作，点错了可以调回来。 */
const PLAN_SCALE_PRESETS = [
  { label: '÷2', factor: 0.5 },
  { label: '×2', factor: 2 },
  { label: '×5', factor: 5 },
  { label: '×10', factor: 10 },
];

/** 左侧的生产清单：每个成品一行，可以拖拽调整顺序、改数量、移除，点名称在工艺树里查看它；全部数量可以按倍数批量调整。 */
export function renderPlan(state, actions) {
  const box = document.getElementById('plan');
  const rows = state.products.map((p) => {
    const active = p.id === state.currentProductId;
    const input = h('input', { type: 'number', min: 1, step: 1, 'aria-label': '生产数量' });
    input.value = p.qty;
    // 输入过程中只改输入框本身，按回车或点 ✓ 才提交并重算，避免每输入一个数字就重建列表、丢焦点
    const apply = () => {
      const value = Math.floor(Number(input.value));
      if (Number.isFinite(value) && value >= 1) actions.setQty(p.id, value);
      else input.value = p.qty;
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        apply();
      }
    });
    input.addEventListener('blur', () => {
      input.value = p.qty; // 没提交的输入直接还原，不影响计算
    });
    const unitVolume = Number(state.nodes[p.id]?.vol) || 0;
    return h(
      'div',
      { class: `plan-row${active ? ' is-active' : ''}`, dataset: { productId: String(p.id) } },
      h(
        'span',
        {
          class: 'plan-drag-handle',
          title: '拖拽调整生产清单顺序',
          'aria-label': '拖拽调整生产清单顺序',
          role: 'button',
          onpointerdown: (event) => startPlanDrag(event, p.id, actions),
        },
        '⋮⋮',
      ),
      h(
        'div',
        { class: 'plan-info' },
        h('button', { type: 'button', class: 'plan-name', title: '点击在工艺树里查看这个成品', onclick: () => actions.show(p.id, true) }, state.nodes[p.id]?.zh || state.nodes[p.id]?.en || `#${p.id}`),
        h('span', { class: 'plan-vol muted', title: '单件体积与这批成品的总体积（按 SDE 体积）' }, `${fmtVol(unitVolume)}/件 · 本批 ${fmtVol(unitVolume * (Number(input.value) || p.qty))}`),
      ),
      input,
      h('button', { type: 'button', class: 'plan-apply', title: '应用数量（回车）', 'aria-label': '应用数量（回车）', onmousedown: (event) => event.preventDefault(), onclick: apply }, '✓'),
      h('span', { class: 'plan-unit' }, '×'),
      h('button', { type: 'button', class: 'plan-remove', title: '从清单里移除', 'aria-label': '从清单里移除', onclick: () => actions.remove(p.id) }, '×'),
    );
  });
  const names = state.result?.products ?? [];
  const totalVolume = state.products.reduce((sum, p) => sum + (Number(state.nodes[p.id]?.vol) || 0) * p.qty, 0);
  const collapsed = !!state.collapsed?.plan;
  // 批量按比例调整数量：快捷倍数点一下即生效；自定义倍数输入后按回车或点「应用」。折叠时不显示（折叠后不改数量）
  const scaleInput = h('input', {
    type: 'number',
    min: '0.01',
    max: '1000',
    step: 'any',
    id: 'plan-scale-input',
    'aria-label': '批量调整的倍数',
    title: '清单里每种成品的数量都乘以这个倍数（四舍五入，最少 1），按回车或点「应用」生效',
  });
  const applyScale = () => {
    const raw = scaleInput.value.trim();
    if (raw === '') return;
    const value = Number(raw);
    // 不是大于 0 的数：清空输入框，交给 app.js 提示错误（不会改动任何数量）
    if (!(Number.isFinite(value) && value > 0)) scaleInput.value = '';
    actions.scaleQty?.(value);
  };
  scaleInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      applyScale();
    }
  });
  const scaleTools =
    collapsed || !state.products.length
      ? null
      : h(
          'div',
          { class: 'plan-scale', role: 'group', 'aria-label': '批量调整生产数量' },
          h('label', { class: 'plan-scale-field' }, '数量 ×', scaleInput, '倍'),
          h('button', { type: 'button', class: 'btn btn-sm', onmousedown: (event) => event.preventDefault(), onclick: applyScale }, '应用'),
          h(
            'span',
            { class: 'plan-scale-presets' },
            ...PLAN_SCALE_PRESETS.map(({ label, factor }) =>
              h('button', { type: 'button', class: 'pill', title: `清单里全部成品的数量变为 ${factor} 倍（四舍五入，最少 1）`, onclick: () => actions.scaleQty?.(factor) }, label),
            ),
          ),
        );
  const bodyNodes = collapsed
    ? [h('p', { class: 'hint plan-empty' }, `已折叠 ${state.products.length} 个成品（仍参与计算，点“展开”修改数量或移除）。`)]
    : [
        rows.length ? null : h('p', { class: 'hint plan-empty' }, '生产清单为空，用顶部搜索框添加成品。'),
        ...rows,
        state.products.length
          ? h(
              'div',
              { class: 'plan-total' },
              '本批总体积 ',
              h('b', { class: 'plan-total-vol' }, fmtVol(totalVolume)),
              names.length > 1 ? [' · 合计利润 ', h('b', { class: state.result.summary.profit >= 0 ? 'pos' : 'neg' }, fmtIsk(state.result.summary.profit))] : null,
            )
          : null,
      ];
  // 注意 replaceChildren 会把 null 渲染成文字，先过滤掉
  box.replaceChildren(
    ...[
      h(
        'div',
        { class: 'plan-head' },
        h('strong', null, '生产清单'),
        h(
          'span',
          { class: 'plan-head-actions' },
          h('span', { class: 'muted' }, collapsed ? `已折叠 · ${state.products.length} 个成品` : '用顶部搜索框添加成品'),
          h('button', { type: 'button', class: 'btn btn-sm plan-clear', title: '移除生产清单里的全部成品', disabled: state.products.length === 0, onclick: () => actions.clear() }, '清空'),
          h(
            'button',
            { type: 'button', class: 'btn btn-sm', title: collapsed ? '展开生产清单' : '折叠生产清单', 'aria-expanded': collapsed ? 'false' : 'true', onclick: () => actions.toggleCollapse?.() },
            collapsed ? '展开' : '收起',
          ),
        ),
      ),
      scaleTools,
      ...bodyNodes,
    ].filter((node) => node != null),
  );
}

/** 工艺树标签页上方的成品切换条；只有一个成品时不显示。 */
export function renderProductPicker(container, state, actions) {
  if (state.products.length < 2) {
    container.replaceChildren();
    container.hidden = true;
    return;
  }
  container.hidden = false;
  container.replaceChildren(
    h('span', { class: 'muted' }, '工艺树：'),
    ...state.products.map((p) => h('button', { type: 'button', class: `pill${p.id === state.currentProductId ? ' is-on' : ''}`, onclick: () => actions.show(p.id) }, state.nodes[p.id]?.zh || state.nodes[p.id]?.en || `#${p.id}`)),
  );
}
