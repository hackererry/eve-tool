/** 生产清单（左侧）与工艺树标签页里的成品切换条。只渲染，不改状态；操作通过 actions 回调交给 app.js。 */
import { fmtIsk, h } from './format.js';

/** 左侧的生产清单：每个成品一行，可以改数量、移除，点名称在工艺树里查看它。 */
export function renderPlan(state, actions) {
  const box = document.getElementById('plan');
  const rows = state.products.map((p) => {
    const active = p.id === state.currentProductId;
    const input = h('input', { type: 'number', min: 1, step: 1, 'aria-label': '生产数量' });
    input.value = p.qty;
    input.addEventListener('input', () => actions.setQty(p.id, Number(input.value)));
    return h(
      'div',
      { class: `plan-row${active ? ' is-active' : ''}` },
      h('button', { type: 'button', class: 'plan-name', title: '点击在工艺树里查看这个成品', onclick: () => actions.show(p.id, true) }, state.nodes[p.id]?.zh || state.nodes[p.id]?.en || `#${p.id}`),
      input,
      h('span', { class: 'plan-unit' }, '×'),
      h('button', { type: 'button', class: 'plan-remove', title: '从清单里移除', 'aria-label': '从清单里移除', onclick: () => actions.remove(p.id) }, '×'),
    );
  });
  const names = state.result?.products ?? [];
  box.replaceChildren(
    h('div', { class: 'plan-head' }, h('strong', null, '生产清单'), h('span', { class: 'muted' }, '用顶部搜索框添加成品')),
    ...rows,
    names.length > 1
      ? h('div', { class: 'plan-total' }, '合计利润 ', h('b', { class: state.result.summary.profit >= 0 ? 'pos' : 'neg' }, fmtIsk(state.result.summary.profit)))
      : null,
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
