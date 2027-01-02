/** 角色行星规划区的渲染：角色 → 每个槽位的星系 / 星球 / 产物。只调用 actions，不直接改状态。 */
import { h } from './format.js';
import {
  PRODUCT_TIERS,
  TIER_LABELS,
  colonyMainProduct,
  displaySlotCount,
  isCharacterCollapsed,
  isInGameColonySlot,
  planetById,
  planForCharacter,
  productWarning,
  productsForTier,
  visibleSlotCount,
} from './planetary-plan.js';

const systemLabel = (system) => {
  if (!system) return '';
  const name = system.zh && system.zh !== system.en ? `${system.zh}（${system.en}）` : system.en || `#${system.id}`;
  return system.security != null ? `${name} · ${system.security.toFixed(2)}` : name;
};

const planetLabel = (planet) => `${planet.name || `#${planet.id}`}（${planet.typeName || '未知类型'}）`;
const productLabel = (product) => `${product.zh || product.en}${product.zh && product.en && product.zh !== product.en ? `（${product.en}）` : ''}`;

/** 槽位下面那行殖民地摘要：等级、更新时间、游戏内产物和采集物；不是殖民地槽位时返回空串。 */
function colonyInfoText(colony, catalog) {
  if (!colony) return '';
  return [
    `殖民地等级 ${colony.upgradeLevel}`,
    colony.lastUpdate ? `更新于 ${colony.lastUpdate}` : '',
    colony.products?.length ? `殖民地产物：${colony.products.map((p) => catalog?.products?.find((x) => x.id === p.id)?.zh || `${TIER_LABELS[p.tier] ?? p.tier}#${p.id}`).join('、')}` : '',
    colony.extractedProducts?.length ? `采集：${colony.extractedProducts.map((p) => p.zh || p.en || `#${p.id}`).join('、')}` : '',
  ].filter(Boolean).join(' · ');
}

/**
 * @param {object} args
 * @param {Array} args.characters 共用角色名单
 * @param {{characters:object}} args.plan 规划数据
 * @param {{products:Array}|null} args.catalog 行星产物目录
 * @param {Map<number,{status:string,planets?:Array,error?:string}>} args.planetsBySystem 已取到的星系行星
 * @param {object} args.actions 操作回调
 * @returns {Node[]}
 */
export function planetaryPlanNodes({ characters, availableCharacters = [], plan, catalog, planetsBySystem, actions }) {
  const nodes = [
    h('div', { class: 'pane-head' },
      h('h2', null, '角色行星规划'),
      h('span', { class: 'muted' }, '记录每个角色各颗星球在哪、造什么。行星统筹管理学等级决定能管几颗星球（等级 + 1）；每个槽位可以属于不同星系；P1 按行星类型筛选，实际资源以游戏内扫描为准；P2–P4 可自行选择'),
    ),
  ];

  const picker = h('select', { class: 'planetary-global-select', 'aria-label': '从全局角色选择' },
    ...availableCharacters.map((char) => h('option', { value: char.id }, `${char.name}${char.esiId ? '（ESI）' : ''}`)));
  const addFromGlobal = () => {
    if (picker.value) actions.addGlobalCharacter?.(picker.value);
  };
  nodes.push(
    h('div', { class: 'planetary-add' },
      availableCharacters.length
        ? [picker, h('button', { type: 'button', class: 'btn', onclick: addFromGlobal }, '＋ 从全局角色添加')]
        : h('span', { class: 'muted' }, '全局角色都已加入行星规划'),
      h('span', { class: 'muted' }, '角色名单全局共用；已关联 ESI 的角色可在顶部“角色与库存”手动同步真实殖民地，游戏内已安排的产线只读'),
    ),
  );

  if (!characters.length) {
    nodes.push(h('p', { class: 'hint' }, '行星规划里还没有角色，可从上面的下拉框选择已维护的全局角色。'));
    return nodes;
  }

  nodes.push(
    h('div', { class: 'char-cards planetary-cards' },
      ...characters.map((char) => characterCard(char, plan, catalog, planetsBySystem, actions)),
    ),
  );
  return nodes;
}

function characterCard(char, plan, catalog, planetsBySystem, actions) {
  const record = planForCharacter(plan, char.id);
  const slotCount = displaySlotCount(record);
  const collapsed = isCharacterCollapsed(plan, char.id);

  const levelSelect = h(
    'select',
    {
      class: 'planetary-level',
      'aria-label': `${char.name} 的行星统筹管理学等级`,
      onchange: () => actions.setLevel?.(char.id, Number(levelSelect.value)),
    },
    ...Array.from({ length: 6 }, (_, level) =>
      h('option', { value: String(level), selected: level === record.level || null }, `等级 ${level}（${level + 1} 个星球）`),
    ),
  );
  levelSelect.value = String(record.level);

  // 标题行始终可见：等级和“移出行星规划”折叠时也能用；下面的说明、统一选星系和各颗星球收进可隐藏的容器
  const bodyId = char.id ? `planetary-body-${char.id}` : null;
  const foldButton = h(
    'button',
    {
      type: 'button',
      class: 'btn btn-sm planetary-fold',
      title: collapsed ? `展开 ${char.name} 的星球安排` : `折叠 ${char.name} 的星球安排`,
      'aria-expanded': collapsed ? 'false' : 'true',
      'aria-controls': bodyId,
      dataset: char.id ? { charId: char.id } : null,
      onclick: () => actions.toggleCollapsed?.(char.id),
    },
    collapsed ? '展开' : '收起',
  );
  // 折叠时在标题行留一句摘要，不用展开也能看到这个角色安排了几颗星球
  const shown = record.slots.slice(0, slotCount);
  const arranged = shown.filter((slot) => slot.planetId).length;
  const inGame = shown.filter((slot) => isInGameColonySlot(char, slot)).length;
  const foldNote = collapsed
    ? `已折叠 · ${arranged ? `${arranged} 颗星球${inGame ? `（${inGame} 个游戏内已安排）` : ''}` : '还没安排星球'}`
    : null;

  const emptyCount = shown.filter((slot) => !slot.planetId).length;
  const hasInGame = inGame > 0;
  const bulk = emptyCount
    ? systemPicker({
        label: '给空槽位统一选星系',
        ariaLabel: `${char.name} 空槽位统一选星系`,
        system: null,
        placeholder: '输入星系名搜索',
        searchSystems: actions.searchSystems,
        onPick: (picked) => actions.applySystemToEmptySlots?.(char.id, picked),
      })
    : null;

  const body = [];
  for (let i = 0; i < slotCount; i++) body.push(slotRow(char, record, i, planetsBySystem, catalog, actions));
  if (slotCount < record.slots.length && record.slots.slice(slotCount).some((s) => s.planetId)) {
    body.push(h('p', { class: 'hint' }, '调低等级后多出的星球安排已隐藏但保留，再升回来会显示。'));
  }

  return h(
    'div',
    { class: 'char-card planetary-card' + (collapsed ? ' is-collapsed' : '') },
    h('div', { class: 'char-head' },
      h('span', { class: 'char-name planetary-char-name' }, char.name),
      foldNote ? h('span', { class: 'muted planetary-fold-note' }, foldNote) : null,
      h('label', { class: 'inline-field planetary-level-field' }, '行星统筹管理学', levelSelect),
      h('span', { class: 'planetary-card-actions' },
        h('button', { type: 'button', class: 'btn btn-sm', title: '只从行星规划隐藏，不删除全局角色', onclick: () => actions.removeCharacter?.(char.id) }, '移出行星规划'),
        foldButton,
      ),
    ),
    h('div', { class: 'planetary-card-body', id: bodyId, hidden: collapsed },
      hasInGame
        ? h('p', { class: 'hint planetary-locked-hint' }, '标“游戏内已安排”的星球是 ESI 同步到的真实殖民地，产线以游戏内为准，不能在这里调整；要改请在游戏内调整后到顶部“角色与库存”手动同步。')
        : null,
      bulk,
      ...body,
    ),
  );
}

function systemPicker({ label, ariaLabel, system, placeholder, onPick, searchSystems }) {
  const input = h('input', {
    type: 'text',
    class: 'planetary-system-input',
    value: system ? systemLabel(system) : '',
    placeholder: placeholder ?? '输入星系名搜索',
    'aria-label': ariaLabel,
    autocomplete: 'off',
    maxlength: '80',
  });
  const results = h('div', { class: 'planetary-system-results' });
  let timer = null;
  let seq = 0;
  const search = async () => {
    const query = input.value.trim();
    const mySeq = ++seq;
    if (!query || (system && query === systemLabel(system))) {
      results.replaceChildren();
      return;
    }
    let found = [];
    try {
      found = (await searchSystems?.(query)) ?? [];
    } catch {
      found = [];
    }
    if (mySeq !== seq) return;
    results.replaceChildren(
      ...(found.length
        ? found.map((s) =>
            h('button', {
              type: 'button',
              class: 'planetary-system-option',
              onclick: () => {
                results.replaceChildren();
                onPick(s);
              },
            }, systemLabel(s)),
          )
        : [h('span', { class: 'muted' }, '没有匹配的星系')]),
    );
  };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => void search(), 250);
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      clearTimeout(timer);
      void search();
    }
  });
  return h('div', { class: 'planetary-system' }, h('label', { class: 'inline-field' }, label, input), results);
}

function slotRow(char, record, index, planetsBySystem, catalog, actions) {
  const slot = record.slots[index];
  // ESI 角色游戏内已安排的殖民地：只显示同步结果，不给任何调整控件
  const inGame = isInGameColonySlot(char, slot);
  const planetState = slot.system ? planetsBySystem?.get(slot.system.id) ?? { status: 'loading' } : null;
  const slotHead = h('div', { class: 'planetary-slot-head' }, h('span', { class: 'planetary-slot-label' }, `星球 ${index + 1}`));
  if (inGame) {
    slotHead.append(
      h('span', { class: 'planetary-colony-tag', title: 'ESI 同步到的真实殖民地，产线以游戏内为准' }, '游戏内已安排'),
      h('span', { class: 'inline-field planetary-colony-system' }, '星系', h('span', { class: 'planetary-readonly' }, systemLabel(slot.system))),
    );
  } else {
    slotHead.append(systemPicker({
      label: '星系',
      ariaLabel: `${char.name} 星球 ${index + 1} 的星系`,
      system: slot.system,
      searchSystems: actions.searchSystems,
      onPick: (picked) => {
        if (slot.system?.id === picked.id) return;
        if (slot.planetId && !window.confirm('更换星系会清空这个槽位的星球和产物，确定更换吗？')) return;
        actions.setSlotSystem?.(char.id, index, picked);
      },
    }));
  }

  const row = [slotHead];
  if (!slot.system) {
    row.push(h('span', { class: 'muted planetary-product-empty' }, '先选星系，再选星球和产物'));
    return h('div', { class: 'planetary-slot' }, ...row);
  }
  if (planetState.status === 'loading') {
    row.push(h('span', { class: 'muted' }, `正在读取 ${systemLabel(slot.system)} 的行星…`));
    return h('div', { class: 'planetary-slot' }, ...row);
  }
  if (planetState.status === 'error') {
    row.push(h('span', { class: 'hint planetary-error' }, `读取行星失败：${planetState.error || '请稍后重试'}`,
      h('button', { type: 'button', onclick: () => actions.retryPlanets?.(slot.system) }, '重试')));
    return h('div', { class: 'planetary-slot' }, ...row);
  }
  const planets = planetState.planets ?? [];
  if (!planets.length) {
    row.push(h('span', { class: 'muted' }, '这个星系没有行星'));
    return h('div', { class: 'planetary-slot' }, ...row);
  }
  if (inGame) return colonySlot(slot, planets, catalog, row);

  const usedByOthers = new Set(
    record.slots
      .filter((s, i) => i !== index && s.system?.id === slot.system.id)
      .map((s) => s.planetId)
      .filter(Boolean),
  );
  const planet = planetById(planets, slot.planetId);
  const planetSelect = h(
    'select',
    {
      class: 'planetary-planet-select',
      'aria-label': `${char.name} 星球 ${index + 1} 的行星`,
      onchange: () => actions.setSlotPlanet?.(char.id, index, planetSelect.value === '' ? null : Number(planetSelect.value)),
    },
    h('option', { value: '' }, '选择星球'),
    ...planets.map((p) => {
      const taken = usedByOthers.has(p.id);
      return h('option', { value: String(p.id), disabled: taken || null, selected: p.id === slot.planetId || null }, `${planetLabel(p)}${taken ? ' · 已安排' : ''}`);
    }),
  );
  planetSelect.value = planet ? String(planet.id) : '';
  row.push(planetSelect);
  if (!planet) {
    row.push(h('span', { class: 'muted planetary-product-empty' }, '选星球后可安排产物'));
    return h('div', { class: 'planetary-slot' }, ...row);
  }

  const tierSelect = h(
    'select',
    {
      class: 'planetary-tier-select',
      'aria-label': `${char.name} 星球 ${index + 1} 的产物层级`,
      onchange: () => actions.setSlotTier?.(char.id, index, tierSelect.value),
    },
    ...PRODUCT_TIERS.map((tier) => h('option', { value: tier, selected: tier === slot.tier || null }, TIER_LABELS[tier])),
  );
  tierSelect.value = slot.tier;

  const products = productsForTier(catalog, slot.tier, planet.typeName);
  const product = slot.productId ? catalog?.products?.find((p) => p.id === slot.productId) ?? null : null;
  let productSelect;
  if (!catalog) {
    productSelect = h('select', { class: 'planetary-product-select', disabled: true, 'aria-label': `${char.name} 星球 ${index + 1} 的产物` },
      h('option', { value: '' }, '正在读取产物目录…'));
  } else if (slot.tier === 'pi1' && !products.length) {
    productSelect = h('select', { class: 'planetary-product-select', disabled: true, 'aria-label': `${char.name} 星球 ${index + 1} 的产物` },
      h('option', { value: '' }, planet.typeName ? `${planet.typeName}没有可产的 P1` : '未知行星类型，无法按类型筛选 P1'));
  } else {
    productSelect = h(
      'select',
      {
        class: 'planetary-product-select',
        'aria-label': `${char.name} 星球 ${index + 1} 的产物`,
        onchange: () => actions.setSlotProduct?.(char.id, index, productSelect.value === '' ? null : Number(productSelect.value)),
      },
      h('option', { value: '' }, '选择产物'),
      ...products.map((p) => h('option', { value: String(p.id), selected: p.id === slot.productId || null }, productLabel(p))),
    );
    productSelect.value = product && products.some((p) => p.id === product.id) ? String(product.id) : '';
  }
  row.push(tierSelect, productSelect);

  const warning = product ? productWarning(product, planet.typeName) : null;
  const colonyInfo = colonyInfoText(slot.colony, catalog);
  return h(
    'div',
    { class: 'planetary-slot' },
    ...row,
    h('div', { class: 'planetary-slot-note' },
      h('span', { class: 'muted' }, product ? `已选择：${product.zh || product.en} · ${TIER_LABELS[product.tier]}` : '未选择产物'),
      warning ? h('span', { class: 'planetary-warning' }, warning) : null,
      colonyInfo ? h('span', { class: 'muted planetary-colony-info' }, colonyInfo) : null,
    ),
  );
}

/** 游戏内已安排的殖民地槽位：星球和「层级 · 产物」都取同步结果，只读显示；下面一行是殖民地摘要。 */
function colonySlot(slot, planets, catalog, row) {
  const planet = planetById(planets, slot.planetId);
  const main = colonyMainProduct(slot.colony);
  const product = main && catalog?.products ? catalog.products.find((p) => p.id === main.id) ?? null : null;
  const onlyExtracting = !main && !!slot.colony.extractedProducts?.length;
  const productText = !catalog
    ? '正在读取产物目录…'
    : product
      ? `${TIER_LABELS[product.tier]} · ${productLabel(product)}`
      : main
        ? `${TIER_LABELS[main.tier]} · 产物 #${main.id}`
        : onlyExtracting ? '游戏内只采集，未安排生产' : '游戏内未安排生产';
  row.push(
    h('span', { class: 'planetary-readonly' }, planet ? planetLabel(planet) : `星球 #${slot.planetId}`),
    h('span', { class: 'planetary-readonly planetary-colony-product' }, productText),
  );
  const colonyInfo = colonyInfoText(slot.colony, catalog);
  return h(
    'div',
    { class: 'planetary-slot planetary-slot-colony' },
    ...row,
    h('div', { class: 'planetary-slot-note' }, colonyInfo ? h('span', { class: 'muted planetary-colony-info' }, colonyInfo) : null),
  );
}
