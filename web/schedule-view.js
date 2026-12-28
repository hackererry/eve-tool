/** 「任务安排」标签页：角色及其技能、按角色能力算出的整体收益、时间轴、每个角色的任务清单。 */
import { fmtDuration, fmtIsk, fmtQty, h } from './format.js';
import { CHARACTER_SKILLS, applySkillPrerequisites, characterSlots, defaultCharacter } from './rules.js';
import { setContent, withTip } from './view.js';

/** 任务类型 -> [名称, 样式类]。制造、反应、科学各用一种颜色，靠图例和提示区分。 */
const ACTIVITY = { manufacturing: ['制造', 'gbar-manufacturing'], reaction: ['反应', 'gbar-reaction'], copying: ['蓝图拷贝', 'gbar-science'], invention: ['发明', 'gbar-science'] };
const POOLS = [['manufacturing', '制造'], ['reaction', '反应'], ['science', '科学']];
const POOL_NAME = Object.fromEntries(POOLS);

/** 时间轴刻度步长（秒）：在几个整齐的步长里选一个，让刻度不超过 10 个。 */
function tickStep(total) {
  const steps = [300, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400, 2 * 86400, 7 * 86400];
  return steps.find((step) => total / step <= 10) ?? steps.at(-1);
}

/** 刻度文字：不到 1 小时用分钟，不到 1 天用小时，再往上用天。 */
function tickLabel(seconds) {
  if (seconds >= 86400) return `${Math.round((seconds / 86400) * 10) / 10} 天`;
  if (seconds >= 3600) return `${Math.round((seconds / 3600) * 10) / 10} 小时`;
  return `${Math.round(seconds / 60)} 分`;
}

/** 文字大概多宽（像素）：汉字按 13、其它按 7 估算，用来判断时间轴的一小段里放不放得下标签。 */
function textWidth(text) {
  return [...text].reduce((width, ch) => width + (ch.charCodeAt(0) > 255 ? 13 : 7), 0);
}

function characterCard(char, index, characters, setCharacters) {
  const update = (patch) => setCharacters(characters.map((c, i) => (i === index ? { ...c, ...patch } : c)));
  const nameInput = h('input', { type: 'text', class: 'char-name', 'aria-label': '角色名称', maxlength: 24 });
  nameInput.value = char.name ?? '';
  nameInput.addEventListener('change', () => update({ name: nameInput.value }));
  const skillLabel = Object.fromEntries(CHARACTER_SKILLS.map((s) => [s.key, s.label]));
  const skills = CHARACTER_SKILLS.map((s) => {
    const req = s.requires;
    const locked = !!req && (char.skills[req.key] ?? 0) < req.level;
    const title = locked ? `${s.effect}（需要${skillLabel[req.key] ?? req.key} ${req.level} 级才能使用）` : s.effect;
    const select = h(
      'select',
      {
        'aria-label': s.label,
        disabled: locked,
        title: locked ? title : null,
        onchange: () => update({ skills: applySkillPrerequisites({ ...char.skills, [s.key]: Number(select.value) }) }),
      },
      ...[0, 1, 2, 3, 4, 5].map((n) => h('option', { value: n, selected: (locked ? 0 : char.skills[s.key]) === n ? true : null }, `${n} 级`)),
    );
    if (locked) select.value = '0';
    return h('label', { class: `char-skill${locked ? ' is-locked' : ''}`, title }, h('span', null, s.label), select);
  });
  const slots = characterSlots(char);
  return h(
    'div',
    { class: 'char-card' },
    h('div', { class: 'char-head' }, nameInput, h('span', { class: 'muted' }, POOLS.map(([key, label]) => `${label}槽 ${slots[key]}`).join(' · '))),
    h('div', { class: 'char-skills' }, ...skills),
    h('div', { class: 'char-actions' },
      h('button', { type: 'button', class: 'btn btn-sm', onclick: () => update({ skills: applySkillPrerequisites(Object.fromEntries(CHARACTER_SKILLS.map((s) => [s.key, 5]))) }) }, '全部 5 级'),
      h('button', { type: 'button', class: 'btn btn-sm', onclick: () => update({ skills: Object.fromEntries(CHARACTER_SKILLS.map((s) => [s.key, 0])) }) }, '全部 0 级'),
      h('button', { type: 'button', class: 'btn btn-sm', onclick: () => setCharacters([...characters, { ...char, id: undefined, name: `${char.name || `角色 ${index + 1}`} 副本` }]) }, '复制'),
      h('button', { type: 'button', class: 'btn btn-sm', disabled: characters.length > 1 ? null : true, onclick: () => setCharacters(characters.filter((c, i) => i !== index)) }, '删除'),
    ),
  );
}

/** 时间轴上的一段任务。 */
function bar(task, chunk, total) {
  const left = (chunk.start / total) * 100;
  const width = ((chunk.end - chunk.start) / total) * 100;
  const [label, className] = ACTIVITY[task.activity] ?? ACTIVITY.manufacturing;
  const name = task.label ? `${task.label}：${task.zh || task.en}` : task.zh || task.en;
  const text = `${name} × ${fmtQty(chunk.runs)} run`;
  const duration = fmtDuration(chunk.end - chunk.start);
  const fits = ((width / 100) * 1000 > textWidth(text) + 18) && chunk.end - chunk.start > 0;
  const element = h(
    'span',
    { class: `gbar ${className}`, style: { left: `${left}%`, width: `${Math.max(width, 0.25)}%` }, tabindex: '0', role: 'img', 'aria-label': `${label}：${text}，${duration}` },
    fits ? text : null,
  );
  return withTip(element, () => [h('strong', null, duration), `${label} · ${text}`, h('span', { class: 'muted' }, `　${fmtDuration(chunk.start)} 开始，${fmtDuration(chunk.end)} 结束`)]);
}

function gantt(schedule) {
  const step = tickStep(schedule.makespan || 1);
  const total = Math.max(schedule.makespan, step);
  const ticks = [];
  for (let t = 0; t <= total + 1e-6; t += step) ticks.push(t);
  const axis = h(
    'div',
    { class: 'gantt-row gantt-axis', 'aria-hidden': 'true' },
    h('div', { class: 'gantt-label' }),
    h('div', { class: 'gantt-track' }, ...ticks.map((t) => h('span', { class: 'gantt-tick', style: { left: `${(t / total) * 100}%` } }, h('i', null, tickLabel(t))))),
  );
  const rows = [axis];
  for (const stat of schedule.characters) {
    const mine = schedule.scheduled.filter((task) => task.chunks.some((chunk) => chunk.character === stat.index));
    if (!mine.length) continue;
    const name = stat.char.name || `角色 ${stat.index + 1}`;
    rows.push(
      h(
        'div',
        { class: 'gantt-row gantt-char' },
        h('div', { class: 'gantt-label' }, h('b', null, name), h('span', { class: 'muted' }, `忙碌 ${fmtDuration(stat.busyTotal)} · 利用率 ${(stat.utilization * 100).toFixed(0)}%`)),
        h('div', { class: 'gantt-track gantt-util' }, h('i', { style: { width: `${stat.utilization * 100}%` } })),
      ),
    );
    // 每个用到的任务槽一行
    const slots = new Map();
    for (const task of mine) {
      for (const chunk of task.chunks) {
        if (chunk.character !== stat.index) continue;
        const key = `${chunk.pool}:${chunk.slot}`;
        if (!slots.has(key)) slots.set(key, []);
        slots.get(key).push({ task, chunk });
      }
    }
    for (const [key, list] of [...slots].sort()) {
      const [pool, slot] = key.split(':');
      list.sort((a, b) => a.chunk.start - b.chunk.start);
      rows.push(h('div', { class: 'gantt-row' }, h('div', { class: 'gantt-label muted' }, `${POOL_NAME[pool]}槽 ${Number(slot) + 1}`), h('div', { class: 'gantt-track' }, ...list.map(({ task, chunk }) => bar(task, chunk, total)))));
    }
  }
  return h('div', { class: 'gantt' }, ...rows);
}

/** 一个角色的任务清单：按开始时间排序，可复制成纯文本。 */
function taskList(stat, schedule) {
  const jobs = schedule.scheduled.flatMap((task) => task.chunks.filter((chunk) => chunk.character === stat.index).map((chunk) => ({ task, chunk }))).sort((a, b) => a.chunk.start - b.chunk.start || a.chunk.end - b.chunk.end);
  const name = stat.char.name || `角色 ${stat.index + 1}`;
  const text = jobs.map(({ task, chunk }, i) => {
    const label = ACTIVITY[task.activity]?.[0] ?? '';
    const what = task.label ? `${task.label} ${task.zh || task.en}` : task.zh || task.en;
    return `${i + 1}. ${fmtDuration(chunk.start)} 开始（${fmtDuration(chunk.end - chunk.start)}）\t${label}\t${what} × ${fmtQty(chunk.runs)} run\t${POOL_NAME[chunk.pool]}槽 ${chunk.slot + 1}`;
  }).join('\n');
  const copy = h('button', { type: 'button', class: 'btn btn-sm' }, '复制清单');
  copy.addEventListener('click', () => {
    const done = () => copy.replaceChildren('已复制');
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(`${name} 的任务安排\n${text}`).then(done, () => copy.replaceChildren('复制失败'));
    else copy.replaceChildren('浏览器不支持复制');
  });
  return h(
    'details',
    { class: 'task-list' },
    h('summary', null, `${name} 的任务安排（${jobs.length} 项，忙碌 ${fmtDuration(stat.busyTotal)}）`),
    h('div', { class: 'task-list-actions' }, copy),
    jobs.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            null,
            h('thead', null, h('tr', null, ...['开始', '结束', '时长', '任务', 'run 数', '任务槽'].map((label, i) => h('th', { class: i < 5 ? 'num' : null, scope: 'col' }, label)))),
            h('tbody', null, ...jobs.map(({ task, chunk }) => h(
              'tr',
              null,
              h('td', { class: 'num' }, fmtDuration(chunk.start)),
              h('td', { class: 'num' }, fmtDuration(chunk.end)),
              h('td', { class: 'num' }, fmtDuration(chunk.end - chunk.start)),
              h('td', null, task.label ? `${ACTIVITY[task.activity][0]}：` : '', task.zh || task.en, task.zh && task.zh !== task.en ? h('span', { class: 'en' }, task.en) : null),
              h('td', { class: 'num' }, fmtQty(chunk.runs)),
              h('td', null, `${POOL_NAME[chunk.pool]}槽 ${chunk.slot + 1}`),
            ))),
          ),
        )
      : h('p', { class: 'hint' }, '没有可执行的任务。'),
  );
}

/** 草稿提示与确认 / 放弃按钮。 */
function makeApplyBar({ draftDirty, applyCharacters, discardCharacters }) {
  return h(
    'div',
    { class: `char-apply-bar${draftDirty ? ' is-dirty' : ''}` },
    h(
      'span',
      { class: 'hint' },
      draftDirty ? '角色设置有未应用的修改，下方完成用时 / 时间轴 / 任务清单仍是上次确认的结果。' : '修改角色或技能后，点击“确认并生成任务安排”重新排程。',
    ),
    h('button', { type: 'button', class: 'btn', disabled: !draftDirty, onclick: () => applyCharacters?.() }, '确认并生成任务安排'),
    h('button', { type: 'button', class: 'btn btn-sm', disabled: !draftDirty, onclick: () => discardCharacters?.() }, '放弃修改'),
  );
}

/** 角色卡片与“添加角色”按钮。 */
function makeCharacterEditor({ characters, setCharacters }) {
  return h(
    'div',
    { id: 'schedule-character-editor' },
    h('div', { class: 'char-cards' }, ...characters.map((char, index) => characterCard(char, index, characters, setCharacters))),
    h('button', { type: 'button', class: 'btn', onclick: () => setCharacters([...characters, defaultCharacter(`角色 ${characters.length + 1}`)]) }, '＋ 添加角色'),
  );
}

/**
 * 只更新任务安排页里的角色编辑区（卡片 + 草稿提示 / 按钮），不重建完成用时、时间轴与任务清单，
 * 避免每次改技能 / 增删角色都重绘整页造成卡顿。
 * @returns {boolean} 是否找到了任务安排页的编辑区（不在该标签页时返回 false）
 */
export function renderScheduleDraft(container, args) {
  const bar = container.querySelector('.char-apply-bar');
  const editor = container.querySelector('#schedule-character-editor');
  if (!bar || !editor) return false;
  bar.replaceWith(makeApplyBar(args));
  editor.replaceWith(makeCharacterEditor(args));
  return true;
}

/**
 * @param {HTMLElement} container
 * @param {{result:object, schedule:object, characters:object[], draftDirty:boolean, setCharacters:Function, applyCharacters:Function, discardCharacters:Function, setSplitJobs:Function, showProduct:Function}} args
 */
export function renderSchedule(container, { result, schedule, characters, draftDirty = false, setCharacters, applyCharacters, discardCharacters, setSplitJobs }) {
  const s = result.summary;
  const hours = schedule.makespan / 3600;
  const stalled = schedule.unscheduled;
  const splitJobs = !!result.settings?.splitJobs;
  const splitControl = h(
    'section',
    { class: 'group' },
    h('h3', null, '任务分配方式'),
    h(
      'div',
      { class: 'segmented', role: 'group', 'aria-label': '任务分配方式' },
      ...[
        [false, '不拆分（默认）'],
        [true, '允许并行拆分'],
      ].map(([value, label]) => h('button', { type: 'button', class: splitJobs === value ? 'is-active' : null, onclick: () => setSplitJobs?.(value) }, label)),
    ),
    h(
      'p',
      { class: 'hint' },
      '默认按人的操作习惯安排：每个工序保持一个连续任务，只由一个角色完成，仅在超过蓝图单任务 run 上限时拆成最少的整 run 任务。开启“允许并行拆分”后，才会把整数 run 的任务拆成多份并行到多个任务槽 / 角色以缩短完工时间（按整数 run 拆）。',
    ),
  );
  const applyBar = makeApplyBar({ draftDirty, applyCharacters, discardCharacters });
  setContent(
    container,
    h(
      'div',
      { class: 'summary' },
      h('div', { class: 'tile tile-hero' }, h('div', { class: 'tile-label' }, '全部任务并行完成用时'), h('div', { class: 'tile-value' }, schedule.scheduled.length ? fmtDuration(schedule.makespan) : '—'), h('div', { class: 'tile-note' }, '按下面各角色的任务槽与技能安排')),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, '整体每小时利润'), h('div', { class: 'tile-value' }, hours > 0 ? fmtIsk(s.profit / hours) : '—'), h('div', { class: 'tile-note' }, '这批成品的总利润 ÷ 并行完成用时')),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, '每日利润（连续生产）'), h('div', { class: 'tile-value' }, hours > 0 ? fmtIsk((s.profit * 24) / hours) : '—'), h('div', { class: 'tile-note' }, '同样的安排一批接一批地做')),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, '单线串行用时'), h('div', { class: 'tile-value' }, fmtDuration(schedule.totalWork)), h('div', { class: 'tile-note' }, `并行后快 ${(schedule.totalWork / Math.max(schedule.makespan, 1)).toFixed(1)} 倍`)),
    ),
    stalled.length
      ? h('div', { class: 'status-line' }, `${stalled.length} 道工序没有角色能满足技能要求，没有排进安排（未计入完成用时）：${stalled.slice(0, 5).map((t) => t.zh || t.en).join('、')}${stalled.length > 5 ? ' 等' : ''}。在下面的角色里补上相应技能即可。`)
      : null,
    splitControl,
    applyBar,
    h('section', { class: 'group' },
      h('h3', null, '角色', h('span', { class: 'muted' }, '任务槽由“大规模生产 / 反应 / 实验室运作”几项技能决定；做得快慢和能否执行某道工序看其它技能')),
      makeCharacterEditor({ characters, setCharacters }),
    ),
    h('section', { class: 'group' },
      h('h3', null, '时间轴', h('span', { class: 'muted' }, schedule.scheduled.length ? '每一行是一个角色的一个任务槽' : '没有可排程的工序')),
      h('div', { class: 'legend', role: 'list', 'aria-label': '任务类型'},
        ...[['制造', 'gbar-manufacturing'], ['反应', 'gbar-reaction'], ['科学（拷贝 / 发明）', 'gbar-science']].map(([label, className]) => h('span', { class: 'legend-item', role: 'listitem' }, h('i', { class: `legend-swatch ${className}` }), label)),
      ),
      schedule.scheduled.length ? gantt(schedule) : h('p', { class: 'hint' }, '当前的生产计划里没有需要角色执行的工序（中间产物都是购买的）。把默认获取方式改成“全流程自制”或“自动择优”后这里才会有内容。'),
      h('p', { class: 'hint' }, '行星开发的工序占用的是星球上的设施，不占角色的任务槽，所以不在时间轴里。任务安排与工艺树采用同一口径：按比例折算时，不足 1 个 run 的工序按比例计时。'),
    ),
    h('section', { class: 'group' }, h('h3', null, '每个角色的任务安排'), ...schedule.characters.map((stat) => taskList(stat, schedule))),
  );
}
