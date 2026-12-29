/** 生产清单（左侧）与工艺树标签页里的成品切换条。只渲染，不改状态；操作通过 actions 回调交给 app.js。 */
import { fmtIsk, fmtVol, h } from './format.js';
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

  container.replaceChildren(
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
      fileInput,
    ),
  );
}

/** 左侧的生产清单：每个成品一行，可以改数量、移除，点名称在工艺树里查看它。 */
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
      { class: `plan-row${active ? ' is-active' : ''}` },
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
          h('span', { class: 'muted' }, '用顶部搜索框添加成品'),
          h('button', { type: 'button', class: 'btn btn-sm plan-clear', title: '移除生产清单里的全部成品', disabled: state.products.length === 0, onclick: () => actions.clear() }, '清空'),
        ),
      ),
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
