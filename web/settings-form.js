/** 左侧设置面板。每个控件直接修改传入的 settings 对象，然后调用 onChange() 触发重新计算。 */
import { h } from './format.js';
import { FACILITY_PRESETS, REFINE_FAMILIES, buildFacilities } from './rules.js';

const LEVELS = [0, 1, 2, 3, 4, 5];
const RIG_OPTIONS = [
  [0, '无改装件', '不安装改装件'],
  [1, 'T1', '安装对应类型的 T1 改装件'],
  [2, 'T2', '安装对应类型的 T2 改装件'],
];
const SECURITY_OPTIONS = [
  ['hs', '高安'],
  ['ls', '低安'],
  ['ns', '00 / 虫洞'],
];
const getIn = (obj, path) => path.split('.').reduce((o, key) => o?.[key], obj);
/** 按 a.b.c 这样的路径给嵌套对象的属性赋值。 */
const setIn = (obj, path, value) => {
  const keys = path.split('.');
  const last = keys.pop();
  keys.reduce((o, key) => o[key], obj)[last] = value;
};

/**
 * @param {HTMLElement} container
 * @param {{settings:object, meta:object, onChange:Function, onDecision:Function, onSystemInput:Function, onSystemPick:Function, currentDecision:Function}} args
 */
export function createSettingsForm(container, { settings, meta, onChange, onDecision, onSystemInput, onSystemPick, currentDecision }) {
  const controls = [];

  const sync = () => {
    for (const control of controls) control.update?.();
  };
  const changed = () => {
    sync();
    onChange();
  };

  /** 分段按钮。enabled(value) 返回 false 的选项不可选；当前值不可选时自动切到第一个可选值。 */
  function segmented(options, path, { onPick, enabled } = {}) {
    const buttons = options.map(([value, label, title]) =>
      h('button', {
        type: 'button',
        title,
        onclick: () => {
          setIn(settings, path, value);
          onPick?.(value);
          changed();
        },
      }, label),
    );
    controls.push({
      update() {
        let current = getIn(settings, path);
        const selectable = options.map(([value]) => !enabled || enabled(value));
        if (!selectable[options.findIndex(([value]) => String(value) === String(current))]) {
          current = options[selectable.indexOf(true)][0];
          setIn(settings, path, current);
        }
        buttons.forEach((button, i) => {
          button.disabled = !selectable[i];
          button.classList.toggle('is-active', String(options[i][0]) === String(current));
        });
      },
    });
    return h('div', { class: 'segmented', role: 'group' }, buttons);
  }

  function numberInput(path, { min = 0, max = 1e12, step = 1, scale = 1 } = {}) {
    const input = h('input', {
      type: 'number',
      min,
      max,
      step,
      'aria-label': path,
      oninput: () => {
        if (input.value === '') return;
        const value = Number(input.value) * scale;
        if (!Number.isFinite(value)) return;
        setIn(settings, path, Math.min(max * scale, Math.max(min * scale, value)));
        onChange();
      },
      // 失焦时回写实际生效的值（越界的输入已被截到边界，显示要跟计算一致）
      onchange: () => {
        if (input.value === '') return;
        input.value = Number((getIn(settings, path) / scale).toFixed(6));
      },
    });
    controls.push({
      update: () => {
        if (document.activeElement !== input) input.value = Number((getIn(settings, path) / scale).toFixed(6));
      },
    });
    return input;
  }

  /** 以百分数显示、以小数保存的输入框。 */
  const percentInput = (path, { min = 0, max = 100, step = 0.01 } = {}) => numberInput(path, { min, max, step, scale: 0.01 });

  function select(options, path, { onPick } = {}) {
    const values = options.map(([value]) => value);
    const el = h(
      'select',
      {
        onchange: () => {
          const value = values[el.selectedIndex];
          setIn(settings, path, value);
          onPick?.(value);
          onChange();
        },
      },
      ...options.map(([, label]) => h('option', { value: String(label) }, label)),
    );
    controls.push({ update: () => void (el.selectedIndex = Math.max(0, values.findIndex((v) => String(v) === String(getIn(settings, path))))) });
    return el;
  }

  function checkbox(label, path) {
    const input = h('input', { type: 'checkbox', onchange: () => void (setIn(settings, path, input.checked), onChange()) });
    controls.push({ update: () => void (input.checked = !!getIn(settings, path)) });
    return h('label', { class: 'check' }, input, label);
  }

  const field = (label, control) => h('div', { class: 'field' }, h('span', null, label), control);
  const section = (title, open, ...body) => h('details', { open: open ? true : null }, h('summary', null, title), h('div', { class: 'section-body' }, ...body));

  // ---- 成品与默认获取方式 -----------------------------------------------------------
  const mode = segmented(
    [
      ['buy', '购买中间品', '中间产物直接按市场价购买，只有成品本身制造'],
      ['make', '全流程自制', '能自制的中间产物都自制；矿物、卫星原材料、冰矿产物按市价采购，来源可在下方切换为提炼'],
      ['auto', '自动择优', '每个中间产物分别比较购买与自制的成本，取便宜者'],
    ],
    'mode',
  );

  // ---- 价格与出售 -------------------------------------------------------------------
  const pricing = [
    field('采购计价', segmented([['sell', '卖一价（立即买到）'], ['buy', '买一价（挂单收购）']], 'buySide')),
    field('成品出售', segmented([['order', '挂单出售'], ['instant', '立即出售']], 'saleMode')),
    field(
      '中间产物的任务',
      segmented(
        [
          ['scaled', '按比例折算', '需要多少算多少，不产生余量；单件成本与产量无关'],
          ['exact', '按整批计算', '每道工序至少跑满一个 run，多出来的产物按下面的设置抵扣'],
        ],
        'batchMode',
      ),
    ),
    checkbox('多生产出的产物抵扣成本（按买一价卖出）', 'creditSurplus'),
    checkbox('提炼盈余与副产品抵扣成本', 'creditByproducts'),
    h('p', { class: 'hint' }, '“按比例折算”时中间产物不产生余量，只有成品本身的余量（例如 1 run 产出 100 发弹药）会抵扣。'),
  ];

  // ---- 原料来源 ---------------------------------------------------------------------
  const refineSource = Object.entries(REFINE_FAMILIES).map(([family, info]) =>
    field(info.label, segmented([['buy', '购买'], ['refine', '提炼'], ['auto', '自动']], `refineSource.${family}`)),
  );
  /** 矿物类产物直接购买时的买单价格比例：100% 是在市场挂买单收购，不到 100% 是场外直接收购（见 rules.js 的 mineralBuyRatio）。 */
  const mineralPurchase = [
    field('购买时按买单价格的比例（%）', numberInput('mineralPurchase.ratio', { min: 10, max: 200 })),
    h('p', { class: 'hint' }, '三类产物直接购买时（来源选“购买”、自动模式选了购买，或提炼方案里的缺口），单价 = 买一价 × 这个比例。100%：在市场挂买单收购，含挂单的经纪人费用；低于 100%：视为场外直接收购（例如直接从矿工手里收，不经过市场），不付挂单费用；高于 100%：仍按挂单收购计。只在“采购计价”选“买一价（挂单收购）”时生效。'),
  ];
  /** 提炼选矿的成交量约束。成交历史来自 ESI，每天更新一次，所以这里是按天的阈值。 */
  const volumeConstraint = [
    h('div', { class: 'field-row' },
      field('矿石采购天数必须小于（天）', numberInput('volumeConstraint.strictDays', { min: 1, max: 60 })),
      field('采购超过几天剔除（天）', numberInput('volumeConstraint.maxDays', { min: 1, max: 60 })),
    ),
    h('div', { class: 'field-row' },
      field('日成交量低于均值多少算低成交（%）', numberInput('volumeConstraint.lowPercent', { min: 1, max: 100 })),
      field('近 30 天低成交达到几天剔除（天）', numberInput('volumeConstraint.lowDays', { min: 1, max: 30 })),
    ),
    h('p', { class: 'hint' }, '成交量约束只对有成交历史的提炼方案生效。日均可采购量 = min(7 日均量, 30 日均量)：每种矿石的用量先限制在“必须小于”的天数内能买到的数量，买不齐再放宽到“剔除”的天数；按它也买不到一批的矿石不参与。近 30 天里日成交量低于 30 日均值一定比例的天数太多的矿石同样不参与——成交断断续续，均值被个别几天拉高，实际买不到。'),
  ];

  // ---- 蓝图 -------------------------------------------------------------------------
  const decryptorOptions = [
    [null, '不使用解码器'],
    ...(meta.industry?.decryptors ?? []).map((d) => [
      d.id,
      `${d.zh || d.en} · 成功率×${d.probMult} ME${d.me >= 0 ? '+' : ''}${d.me} TE${d.te >= 0 ? '+' : ''}${d.te} run${d.runs >= 0 ? '+' : ''}${d.runs}`,
    ]),
  ];
  const meTe = (key, label) => h('div', { class: 'field-row' }, field(`${label} ME%`, numberInput(`blueprint.${key}.me`, { max: 10 })), field(`${label} TE%`, numberInput(`blueprint.${key}.te`, { max: 20 })));
  const overrideMe = h('input', { type: 'number', min: 0, max: 10, 'aria-label': '当前蓝图 ME' });
  const overrideTe = h('input', { type: 'number', min: 0, max: 20, 'aria-label': '当前蓝图 TE' });
  const applyOverride = () => onDecision({ me: overrideMe.value === '' ? undefined : Number(overrideMe.value), te: overrideTe.value === '' ? undefined : Number(overrideTe.value) });
  overrideMe.addEventListener('input', applyOverride);
  overrideTe.addEventListener('input', applyOverride);
  // 失焦时把显示值改成实际生效的值（越界的已被截到边界）
  overrideMe.addEventListener('change', () => {
    overrideMe.value = currentDecision()?.me ?? '';
  });
  overrideTe.addEventListener('change', () => {
    overrideTe.value = currentDecision()?.te ?? '';
  });
  controls.push({
    update: () => {
      const decision = currentDecision();
      if (document.activeElement !== overrideMe) overrideMe.value = decision?.me ?? '';
      if (document.activeElement !== overrideTe) overrideTe.value = decision?.te ?? '';
    },
  });
  const blueprint = [
    meTe('t1', 'T1 原图'),
    meTe('t2', 'T2 发明蓝图'),
    meTe('other', '其它蓝图副本'),
    h('p', { class: 'hint' }, 'ME 为材料效率（10 表示少用 10% 材料），TE 为时间效率（20 表示快 20%）。反应配方固定为 ME 0 / TE 0。'),
    field('T2 蓝图来源', segmented([['invent', '发明摊销'], ['free', '已有蓝图']], 'bpcSource')),
    field('发明解码器', select(decryptorOptions, 'decryptor')),
    field('当前成品的蓝图 ME / TE（留空用默认值）', h('div', { class: 'field-row' }, overrideMe, overrideTe)),
  ];

  // ---- 设施 -------------------------------------------------------------------------
  const facilities = buildFacilities(meta.industry?.structures ?? []);
  const facilityOptions = (kind) =>
    FACILITY_PRESETS[kind].map((id) => {
      const f = facilities.get(id);
      return [id, f.zh === f.en ? f.en : `${f.zh} · ${f.en}`];
    });
  const facilityBlock = (prefix, kind, label, taxLabel, besideTax = null) => {
    const rigSupported = (value) => value === 0 || facilities.get(getIn(settings, `${prefix}.id`))?.rigSize != null;
    return [
      field(label, select(facilityOptions(kind), `${prefix}.id`)),
      field('改装件（按成品类型自动匹配）', segmented(RIG_OPTIONS, `${prefix}.rig`, { enabled: rigSupported })),
      field('星系安等（低安 ×1.9，00 与虫洞 ×2.1）', segmented(SECURITY_OPTIONS, `${prefix}.security`)),
      besideTax ? h('div', { class: 'field-row' }, field(taxLabel, percentInput(`${prefix}.tax`)), field('', besideTax)) : field(taxLabel, percentInput(`${prefix}.tax`)),
    ];
  };

  const facility = [
    h('p', { class: 'hint' }, '制造、发明与拷贝共用第一组设施。安装费 = EIV ×（星系成本指数 × 建筑加成 + 设施税 + SCC 附加费 4%）。'),
    ...facilityBlock('facility', 'manufacturing', '制造 / 发明设施', '设施税 %', h('div', { style: { height: '30px', display: 'flex', alignItems: 'center' } }, checkbox('Alpha 克隆', 'facility.alpha'))),
    ...facilityBlock('reaction', 'reaction', '反应设施', '设施税 %'),
    ...facilityBlock('refine', 'refine', '提炼设施', '提炼税 %'),
  ];

  // ---- 技能 -------------------------------------------------------------------------
  const skillSelect = (label, path) => {
    const el = h(
      'select',
      { 'aria-label': label, onchange: () => void (setIn(settings, path, LEVELS[el.selectedIndex]), onChange()) },
      ...LEVELS.map((n) => h('option', { value: n }, n === 5 ? '5 级' : `${n} 级`)),
    );
    controls.push({ update: () => void (el.selectedIndex = LEVELS.indexOf(getIn(settings, path))) });
    return h('div', { class: 'field' }, h('span', null, label), el);
  };
  const skills = [
    h('div', { class: 'field-grid' },
      skillSelect('提炼学概论', 'skills.reprocessing'),
      skillSelect('提炼效率理论', 'skills.reprocessingEfficiency'),
      skillSelect('各类矿石处理技术', 'skills.oreProcessing'),
      skillSelect('碎铁处理技术', 'skills.scrapmetal'),
      skillSelect('会计学', 'skills.accounting'),
      skillSelect('经纪人关系学', 'skills.brokerRelations'),
    ),
    field('提炼植入体', select([[0, '无'], [0.01, 'RX-801（+1%）'], [0.02, 'RX-802（+2%）'], [0.04, 'RX-804（+4%）']], 'skills.implant')),
    h('div', { class: 'field-row' },
      field('势力声望（影响经纪人费用）', numberInput('skills.factionStanding', { max: 10, step: 0.01 })),
      field('军团声望（影响经纪人费用）', numberInput('skills.corpStanding', { max: 10, step: 0.01 })),
    ),
  ];

  // ---- 星系成本指数 -----------------------------------------------------------------
  const systemResults = h('div', { class: 'search-results', role: 'listbox', hidden: true });
  const systemInput = h('input', { type: 'text', placeholder: '输入星系名，留空则跟随贸易枢纽', autocomplete: 'off', 'aria-label': '星系成本指数所在星系' });
  systemInput.addEventListener('input', () =>
    onSystemInput(systemInput.value, (list) => {
      systemResults.replaceChildren(
        ...list.map((s) =>
          h('button', { type: 'button', role: 'option', onclick: () => onSystemPick(s) },
            h('span', null, s.zh && s.zh !== s.en ? `${s.zh} ${s.en}` : s.en),
            h('small', null, `安等 ${Math.round(Number(s.security) * 10) / 10}`), // 与游戏内一致，保留一位小数
          ),
        ),
      );
      systemResults.hidden = list.length === 0;
    }),
  );
  systemInput.addEventListener('blur', () => setTimeout(() => void (systemResults.hidden = true), 150));
  // 快捷选择：高安里制造安装费最便宜的星系。贸易枢纽本身的成本指数通常很高。
  const lowIndexSelect = h('select', {
    'aria-label': '高安里制造成本指数较低的星系',
    onchange: () => {
      const pick = lowIndexSelect.options[lowIndexSelect.selectedIndex]?._system;
      lowIndexSelect.selectedIndex = 0;
      if (pick) onSystemPick(pick);
    },
  });
  const indicesEl = h('dl', { class: 'indices' });
  const costIndex = [
    field('星系', h('div', { class: 'system-picker' }, systemInput, systemResults)),
    field('高安里制造成本指数较低的星系', lowIndexSelect),
    indicesEl,
    h('p', { class: 'hint' }, '安装费 = 基数 × 星系成本指数。贸易枢纽（尤其吉他）的制造指数通常很高，换到指数低的星系安装能省下不少。'),
  ];

  // ---- 行星 -------------------------------------------------------------------------
  const pi = [
    field('行星原料（P0）计价', segmented([['market', '按一级行星产物市价折算'], ['fixed', '固定单价']], 'pi.p0Mode')),
    field('固定单价（ISK / 单位）', numberInput('pi.p0Price', { max: 1e6, step: 0.01 })),
    field('进出口关税 %（按各类产物的计税单价估算）', percentInput('pi.taxRate', { min: 0, max: 100, step: 0.5 })),
  ];

  container.replaceChildren(
    section('中间产物默认获取方式', true, field('中间产物默认获取方式', mode), h('p', { class: 'hint' }, '工艺树里每一行都可以单独切换获取方式。')),
    section('价格与出售', true, ...pricing),
    section('矿物类产物的来源', true, ...refineSource, h('p', { class: 'hint' }, '决定矿物、卫星原材料、冰矿产物是按市价购买，还是购买原料自行提炼（整类统一切换）。用量方案与成本对比见“提炼方案”。'), ...mineralPurchase, ...volumeConstraint),
    section('星系成本指数', true, ...costIndex),
    section('蓝图 ME / TE 与发明', false, ...blueprint),
    section('设施与改装件', false, ...facility),
    section('提炼与市场技能', false, h('p', { class: 'hint' }, '制造、反应、发明相关的时间加成和任务槽按角色计算，在“任务安排”标签页里设置。'), ...skills),
    section('行星开发', false, ...pi),
  );
  sync();

  return {
    refresh: sync,
    setSystem(name) {
      systemInput.value = name ?? '';
    },
    /** 填充“高安里制造成本指数较低的星系”下拉框。 */
    setLowIndex(systems) {
      lowIndexSelect.replaceChildren(
        h('option', null, systems.length ? `共 ${systems.length} 个候选，点击选择` : '暂无数据'),
        ...systems.map((s) => {
          const option = h('option', null, `${s.zh && s.zh !== s.en ? `${s.zh} ${s.en}` : s.en} · ${(s.index * 100).toFixed(2)}%`);
          option._system = s;
          return option;
        }),
      );
      lowIndexSelect.selectedIndex = 0;
    },
    setIndices(indices) {
      const rows = [
        ['制造', indices.manufacturing],
        ['反应', indices.reaction],
        ['发明', indices.invention],
        ['拷贝', indices.copying],
      ].flatMap(([name, value]) => [h('dt', null, `${name}成本指数`), h('dd', null, typeof value === 'number' ? `${(value * 100).toFixed(2)}%` : '—')]);
      indicesEl.replaceChildren(...rows);
    },
  };
}
