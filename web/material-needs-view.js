/** “物料缺口”页：按全局角色资产逐级抵扣当前方案的中间产物和原始材料。只读，不改变方案计算。 */
import { fmtQty, h } from './format.js';
import { assetBreakdown, groupInventoryRows, totalAssets } from './inventory.js';
import { groupIntermediates } from './intermediates.js';
import { netMaterialNeeds } from './material-needs.js';
import { setContent } from './view.js';

const METHOD_LABEL = {
  buy: '购买',
  refine: '提炼',
  planetary: '行星自产',
  conflict: '获取方式不一致',
  unknown: '未知',
  cycle: '循环配方',
};

const nameCell = (row) =>
  h('td', { class: 'material-name' },
    h('span', { class: 'zh' }, row.zh || row.en || `#${row.id}`),
    row.zh && row.en && row.zh !== row.en ? h('span', { class: 'en' }, row.en) : null,
  );

const detailRow = (snapshots, row, colspan) =>
  h('tr', { class: 'esi-owned-detail-row' },
    h('td', { colspan: String(colspan), 'data-label': '库存位置' },
      h('div', { class: 'esi-owned-detail' },
        ...assetBreakdown(snapshots, row.id).map((char) =>
          h('div', { class: 'esi-owned-char' },
            h('strong', null, char.name),
            ...char.locations.map((loc) => h('span', { class: 'esi-owned-loc' }, `${loc.location}：${fmtQty(loc.qty)}`)),
          ),
        ),
      ),
    ),
  );

function ownedCell(row, open, actions, label) {
  if (!(row.owned > 0)) return h('td', { class: 'num', 'data-label': label }, fmtQty(0));
  return h('td', { class: 'num', 'data-label': label },
    h('button', {
      type: 'button', class: 'link esi-owned-link', title: '点击查看各角色和位置的拥有数量',
      'aria-expanded': open ? 'true' : 'false', onclick: () => actions.toggleOwned?.(row.id),
    }, fmtQty(row.owned)),
  );
}

function groupBox(title, items, pending, body) {
  return h('details', { class: 'esi-inventory-group', open: true },
    h('summary', { class: 'esi-fold-summary' },
      h('strong', null, title),
      h('span', { class: 'muted' }, `${items.length} 种${pending ? ` · ${pending} 种仍有缺口` : ' · 已备齐'}`),
    ),
    body,
  );
}

export function renderMaterialNeeds(container, { result, snapshots, state, actions }) {
  container.classList.add('material-needs');
  const { totals, characters } = totalAssets(snapshots);
  const { rows, warnings } = netMaterialNeeds(result.materialRoutes, result.products, totals);
  const onlyMissing = !!state.materialsOnlyMissing;
  const visible = onlyMissing ? rows.filter((row) => row.needed > 1e-9) : rows;
  const intermediates = visible.filter((row) => row.kind === 'intermediate');
  const raw = visible.filter((row) => row.kind === 'raw');
  const missingIntermediates = rows.filter((row) => row.kind === 'intermediate' && row.needed > 1e-9).length;
  const missingRaw = rows.filter((row) => row.kind === 'raw' && row.needed > 1e-9).length;

  const productText = result.products.map((p) => `${p.root?.zh || p.root?.en || `#${p.id}`} × ${fmtQty(p.qty)}`).join('、');
  const assetTimes = snapshots
    .map((snapshot) => snapshot?.sections?.assets?.at)
    .filter(Boolean)
    .map((at) => new Date(at).getTime())
    .filter(Number.isFinite);
  const latest = assetTimes.length ? new Date(Math.max(...assetTimes)).toLocaleString() : null;

  const head = h('div', { class: 'pane-head' },
    h('h2', null, '物料缺口'),
    h('span', { class: 'muted' }, `${productText || '当前没有成品'}。按全局角色资产抵扣后，${missingIntermediates} 种中间产物仍待制造，${missingRaw} 种原始材料仍需获取`),
  );

  const bars = h('div', { class: 'esi-inventory-bar' },
    h('label', { class: 'check' },
      h('input', {
        type: 'checkbox', checked: onlyMissing || null,
        onchange: (event) => actions.setOnlyMissing?.(event.target.checked),
      }),
      '只看仍有缺口',
    ),
    h('span', { class: 'muted' }, characters
      ? `已汇总 ${characters} 个角色的资产快照${latest ? `（最近同步 ${latest}）` : ''}；成品库存不参与抵扣`
      : '还没有可用的资产快照，以下按库存 0 显示；请先到“角色与库存”手动同步'),
  );

  const notes = [];
  if (characters === 0) notes.push('没有资产快照时不会抵扣已有物品，下面的需求等于按原方案生产所需的全部物料。');
  for (const warning of warnings) notes.push(warning);

  if (!rows.length) {
    setContent(container, head, bars,
      ...notes.map((text) => h('p', { class: 'hint' }, text)),
      h('div', { class: 'empty' }, '当前方案的成品没有需要追踪的物料：成品可能都直接购买，或没有可用配方。'),
    );
    return;
  }

  const sections = [];
  for (const group of groupIntermediates(intermediates)) {
    const pending = group.items.filter((row) => row.needed > 1e-9).length;
    const cols = 7;
    sections.push(groupBox(group.label, group.items, pending,
      h('div', { class: 'table-wrap' },
        h('table', null,
          h('thead', null, h('tr', null,
            ...['物品', '需求', '已有', '库存抵扣', '仍需制造', '本次生产', '余量'].map((label, i) => h('th', { class: i >= 1 ? 'num' : null, title: i === 1 ? '上级库存抵扣后传下来的需求数量' : null }, label)),
          )),
          h('tbody', null, ...group.items.flatMap((row) => {
            const open = state.materialsOwnedDetailId === row.id;
            const trs = [
              h('tr', null,
                nameCell(row),
                h('td', { class: 'num', 'data-label': '需求' }, fmtQty(row.demand)),
                ownedCell(row, open, actions, '已有'),
                h('td', { class: 'num', 'data-label': '库存抵扣', title: row.stockSurplus > 0 ? `未使用的库存 ${fmtQty(row.stockSurplus)}` : null }, fmtQty(row.fromStock)),
                h('td', { class: 'num', 'data-label': '仍需制造', style: row.needed > 1e-9 ? { color: 'var(--warning)' } : null }, fmtQty(row.needed)),
                h('td', { class: 'num', 'data-label': '本次生产', title: '按补造缺口得出的 run 数的实际产量，整批计算时可能多于缺口' }, fmtQty(row.produced)),
                h('td', { class: 'num', 'data-label': '余量' }, fmtQty(row.surplus)),
              ),
            ];
            if (open) trs.push(detailRow(snapshots, row, cols));
            return trs;
          })),
        ),
      ),
    ));
  }
  for (const group of groupInventoryRows(raw)) {
    const pending = group.items.filter((row) => row.needed > 1e-9).length;
    const cols = 6;
    sections.push(groupBox(group.label, group.items, pending,
      h('div', { class: 'table-wrap' },
        h('table', null,
          h('thead', null, h('tr', null,
            ...['物品', '需求', '已有', '库存抵扣', '仍需获取', '获取方式'].map((label, i) => h('th', { class: i >= 1 && i <= 4 ? 'num' : null, title: i === 1 ? '上级库存抵扣后传下来的需求数量' : null }, label)),
          )),
          h('tbody', null, ...group.items.flatMap((row) => {
            const open = state.materialsOwnedDetailId === row.id;
            const trs = [
              h('tr', null,
                nameCell(row),
                h('td', { class: 'num', 'data-label': '需求' }, fmtQty(row.demand)),
                ownedCell(row, open, actions, '已有'),
                h('td', { class: 'num', 'data-label': '库存抵扣', title: row.stockSurplus > 0 ? `未使用的库存 ${fmtQty(row.stockSurplus)}` : null }, fmtQty(row.fromStock)),
                h('td', { class: 'num', 'data-label': '仍需获取', style: row.needed > 1e-9 ? { color: 'var(--warning)' } : null }, fmtQty(row.needed)),
                h('td', { 'data-label': '获取方式' }, METHOD_LABEL[row.method] ?? row.method),
              ),
            ];
            if (open) trs.push(detailRow(snapshots, row, cols));
            return trs;
          })),
        ),
      ),
    ));
  }

  const body = visible.length
    ? sections
    : [h('div', { class: 'empty' }, '所有物料都已备齐，没有缺口。')];

  setContent(container, head, bars,
    ...notes.map((text) => h('p', { class: 'hint' }, text)),
    ...body,
    h('p', { class: 'hint' }, '口径：成品始终按清单数量生产，成品库存不参与抵扣。中间产物先扣库存，只补造缺口，下级材料按补造数量重算；需求先按物品汇总再统一抵扣。提炼产物和行星产物只扣整项库存，不展开到矿石或 P0。这里只用于查看物料缺口，不改变成本、采购和任务安排。'),
  );
}
