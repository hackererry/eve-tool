/** 「任务安排」标签页：角色及其技能、按角色能力算出的整体收益、时间轴、每个角色的任务清单。 */
import { fmtDuration, fmtIsk, fmtQty, h } from './format.js';
import { CHARACTER_SKILLS, TASK_STAGES, TASK_STAGE_KEYS, applySkillPrerequisites, characterSlots, defaultCharacter } from './rules.js';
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
  const stages = Array.isArray(char.stages) ? char.stages : TASK_STAGE_KEYS;
  const stageChecks = TASK_STAGES.map((stage) => {
    const input = h('input', {
      type: 'checkbox',
      checked: stages.includes(stage.key) ? true : null,
      onchange: () => {
        const next = new Set(stages);
        if (input.checked) next.add(stage.key);
        else next.delete(stage.key);
        update({ stages: TASK_STAGE_KEYS.filter((key) => next.has(key)) });
      },
    });
    return h('label', { class: 'check', title: stage.hint }, input, stage.label);
  });
  return h(
    'div',
    { class: 'char-card' },
    h('div', { class: 'char-head' }, nameInput, h('span', { class: 'muted' }, POOLS.map(([key, label]) => `${label}槽 ${slots[key]}`).join(' · '))),
    h('div', { class: 'char-skills' }, ...skills),
    h('div', { class: 'char-stages', 'aria-label': '负责阶段' }, h('span', { class: 'muted' }, '负责阶段（未勾选的阶段不会派给该角色）'), ...stageChecks),
    h('div', { class: 'char-actions' },
      h('button', { type: 'button', class: 'btn btn-sm', onclick: () => update({ skills: applySkillPrerequisites(Object.fromEntries(CHARACTER_SKILLS.map((s) => [s.key, 5]))) }) }, '全部 5 级'),
      h('button', { type: 'button', class: 'btn btn-sm', onclick: () => update({ skills: Object.fromEntries(CHARACTER_SKILLS.map((s) => [s.key, 0])) }) }, '全部 0 级'),
      h('button', { type: 'button', class: 'btn btn-sm', disabled: characters.length > 1 ? null : true, title: '只从当前方案移除，不删除全局角色', onclick: () => setCharacters(characters.filter((c, i) => i !== index)) }, '移出方案'),
    ),
  );
}

/** 把同一任务槽上连续的同一任务片段合并成一个批次（例如同一槽连续做 18 次发明 → 一条「发明 × 18 run」）。 */
function mergeBatches(items) {
  const batches = [];
  for (const { task, chunk } of items) {
    const last = batches.at(-1);
    if (last && last.task.key === task.key && chunk.start <= last.end + 1e-6) {
      last.end = Math.max(last.end, chunk.end);
      last.runs += chunk.runs;
      last.jobs += 1;
    } else {
      batches.push({ task, pool: chunk.pool, slot: chunk.slot, start: chunk.start, end: chunk.end, runs: chunk.runs, jobs: 1 });
    }
  }
  return batches;
}

/** 一段任务所在的安排周期（如「第 1 周期」或「第 1–2 周期」）。 */
function cycleOf(start, end, cycleSeconds) {
  if (!(cycleSeconds > 0)) return '—';
  const a = Math.floor((start + 1e-6) / cycleSeconds) + 1;
  const b = Math.max(a, Math.ceil((end - 1e-6) / cycleSeconds));
  return a === b ? `第 ${a} 周期` : `第 ${a}–${b} 周期`;
}

/** 任务显示名（流水分批时带「第 k/N 批」）。 */
const taskTitle = (task) => `${task.label ? `${task.label}：` : ''}${task.zh || task.en}${task.batch && task.batch.count > 1 ? `（第 ${task.batch.index + 1}/${task.batch.count} 批）` : ''}`;

/** 时间轴上的一个批次。 */
function bar(batch, total, cycleSeconds) {
  const { task } = batch;
  const left = (batch.start / total) * 100;
  const width = ((batch.end - batch.start) / total) * 100;
  const [label, className] = ACTIVITY[task.activity] ?? ACTIVITY.manufacturing;
  const name = taskTitle(task);
  const text = `${name} × ${fmtQty(batch.runs)} run${batch.jobs > 1 ? `（${batch.jobs} 个任务连续）` : ''}`;
  const duration = fmtDuration(batch.end - batch.start);
  const fits = ((width / 100) * 1000 > textWidth(text) + 18) && batch.end - batch.start > 0;
  const element = h(
    'span',
    { class: `gbar ${className}`, style: { left: `${left}%`, width: `${Math.max(width, 0.25)}%` }, tabindex: '0', role: 'img', 'aria-label': `${label}：${text}，${duration}` },
    fits ? text : null,
  );
  return withTip(element, () => [
    h('strong', null, duration),
    `${label} · ${text}`,
    h('span', { class: 'muted' }, `　${cycleOf(batch.start, batch.end, cycleSeconds)} · ${fmtDuration(batch.start)} 开始，${fmtDuration(batch.end)} 结束`),
  ]);
}

function gantt(schedule, cycleSeconds, cycleDays) {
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
  const rows = [];
  if (cycleSeconds > 0) {
    const count = Math.min(60, Math.ceil(total / cycleSeconds - 1e-9));
    const cells = [];
    for (let i = 0; i < count; i++) {
      const segStart = i * cycleSeconds;
      const segEnd = Math.min(total, (i + 1) * cycleSeconds);
      const width = ((segEnd - segStart) / total) * 100;
      cells.push(h('span', { class: 'gantt-cycle', style: { width: `${width}%` }, title: `第 ${i + 1} 周期（${fmtQty(cycleDays)} 天）` }, width > 7 ? `第 ${i + 1} 周期` : ''));
    }
    rows.push(h('div', { class: 'gantt-row gantt-cycles' }, h('div', { class: 'gantt-label muted' }, `安排周期 ${fmtQty(cycleDays)} 天`), h('div', { class: 'gantt-cycle-track' }, ...cells)));
  }
  rows.push(axis);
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
      const batches = mergeBatches(list);
      rows.push(h('div', { class: 'gantt-row' }, h('div', { class: 'gantt-label muted' }, `${POOL_NAME[pool]}槽 ${Number(slot) + 1}`), h('div', { class: 'gantt-track' }, ...batches.map((batch) => bar(batch, total, cycleSeconds)))));
    }
  }
  return h('div', { class: 'gantt' }, ...rows);
}

/** 一个角色的任务清单：按开始时间排序，同一槽上连续的同任务合并为批次，可复制成纯文本。 */
function taskList(stat, schedule, cycleSeconds) {
  const bySlot = new Map();
  for (const task of schedule.scheduled) {
    for (const chunk of task.chunks) {
      if (chunk.character !== stat.index) continue;
      const key = `${chunk.pool}:${chunk.slot}`;
      if (!bySlot.has(key)) bySlot.set(key, []);
      bySlot.get(key).push({ task, chunk });
    }
  }
  const jobs = [];
  for (const list of bySlot.values()) {
    list.sort((a, b) => a.chunk.start - b.chunk.start);
    jobs.push(...mergeBatches(list));
  }
  jobs.sort((a, b) => a.start - b.start || a.end - b.end || a.slot - b.slot);
  const name = stat.char.name || `角色 ${stat.index + 1}`;
  const text = jobs.map((batch, i) => {
    const task = batch.task;
    const label = ACTIVITY[task.activity]?.[0] ?? '';
    const what = `${task.label ? `${task.label} ` : ''}${task.zh || task.en}${task.batch && task.batch.count > 1 ? `（第 ${task.batch.index + 1}/${task.batch.count} 批）` : ''}`;
    return `${i + 1}. ${cycleOf(batch.start, batch.end, cycleSeconds)}\t${fmtDuration(batch.start)} 开始（${fmtDuration(batch.end - batch.start)}）\t${label}\t${what} × ${fmtQty(batch.runs)} run${batch.jobs > 1 ? `（${batch.jobs} 个任务连续）` : ''}\t${POOL_NAME[batch.pool]}槽 ${batch.slot + 1}`;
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
    h('summary', null, `${name} 的任务安排（${jobs.length} 项批次，忙碌 ${fmtDuration(stat.busyTotal)}）`),
    h('div', { class: 'task-list-actions' }, copy),
    jobs.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            null,
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ...[['周期'], ['开始', true], ['结束', true], ['时长', true], ['任务'], ['run 数', true], ['任务槽']].map(([label, numeric]) => h('th', { class: numeric ? 'num' : null, scope: 'col' }, label)),
              ),
            ),
            h('tbody', null, ...jobs.map((batch) => {
              const task = batch.task;
              return h(
                'tr',
                null,
                h('td', null, cycleOf(batch.start, batch.end, cycleSeconds)),
                h('td', { class: 'num' }, fmtDuration(batch.start)),
                h('td', { class: 'num' }, fmtDuration(batch.end)),
                h('td', { class: 'num' }, fmtDuration(batch.end - batch.start)),
                h(
                  'td',
                  null,
                  task.label ? `${ACTIVITY[task.activity][0]}：` : '',
                  task.zh || task.en,
                  task.zh && task.zh !== task.en ? h('span', { class: 'en' }, task.en) : null,
                  task.batch && task.batch.count > 1 ? h('span', { class: 'muted' }, `（第 ${task.batch.index + 1}/${task.batch.count} 批）`) : null,
                  batch.jobs > 1 ? h('span', { class: 'muted' }, `（${batch.jobs} 个任务连续）`) : null,
                ),
                h('td', { class: 'num' }, fmtQty(batch.runs)),
                h('td', null, `${POOL_NAME[batch.pool]}槽 ${batch.slot + 1}`),
              );
            })),
          ),
        )
      : h('p', { class: 'hint' }, '没有可执行的任务。'),
  );
}

/** 没排进安排的工序说明：区分“没有角色能做”和“上游没人做、所以做不了”。 */
function stalledMessage(stalled) {
  const direct = stalled.filter((t) => t.unscheduledReason !== 'prerequisite');
  const downstream = stalled.filter((t) => t.unscheduledReason === 'prerequisite');
  const list = (items) => `${items.slice(0, 5).map((t) => t.zh || t.en).join('、')}${items.length > 5 ? ' 等' : ''}`;
  const parts = [];
  if (direct.length) parts.push(`${direct.length} 道工序没有角色能满足技能或阶段要求：${list(direct)}。补上相应技能，或调整角色负责的阶段即可。`);
  if (downstream.length) parts.push(`另有 ${downstream.length} 道工序因为上游没人做而无法安排：${list(downstream)}。`);
  return `${parts.join('')}这些都未计入完成用时，完成用时与每小时利润偏乐观。`;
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

/** 角色卡片与“从全局角色名单添加”控件。 */
function makeCharacterEditor({ characters, availableCharacters = [], addExistingCharacter, setCharacters }) {
  const picker = h('select', { class: 'global-char-picker', 'aria-label': '选择已维护的全局角色' },
    ...availableCharacters.map((char) => h('option', { value: char.id }, `${char.name}${char.esiId ? '（ESI）' : ''}`)));
  const add = () => {
    if (picker.value) addExistingCharacter?.(picker.value);
  };
  return h(
    'div',
    { id: 'schedule-character-editor' },
    h('div', { class: 'char-cards' }, ...characters.map((char, index) => characterCard(char, index, characters, setCharacters))),
    h('div', { class: 'global-char-add' },
      availableCharacters.length
        ? [picker, h('button', { type: 'button', class: 'btn', onclick: add }, '＋ 从全局角色添加')]
        : null,
      h('button', { type: 'button', class: 'btn', onclick: () => setCharacters([...characters, defaultCharacter(`角色 ${characters.length + 1}`)]) }, '＋ 新建并添加角色'),
      h('span', { class: 'muted' }, availableCharacters.length ? '从全局角色名单选择已登录 / 维护好的角色；技能修改会保存到全局角色' : '全局角色都已加入当前方案；也可以新建一个全局角色'),
    ),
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
 * @param {{result:object, schedule:object, characters:object[], draftDirty:boolean, setCharacters:Function, applyCharacters:Function, discardCharacters:Function, setSplitJobs:Function, setPlanCycleDays:Function, showProduct:Function}} args
 */
export function renderSchedule(container, { result, schedule, characters, availableCharacters = [], draftDirty = false, setCharacters, addExistingCharacter, applyCharacters, discardCharacters, setSplitJobs, setPlanCycleDays }) {
  const s = result.summary;
  const hours = schedule.makespan / 3600;
  const stalled = schedule.unscheduled;
  const optimisticNote = stalled.length ? '（未含未排工序，偏乐观）' : '';
  const splitJobs = !!result.settings?.splitJobs;
  const cycleDays = Number(result.settings?.planCycleDays) || 0;
  const cycleSeconds = cycleDays * 86400;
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
      '默认按人的操作习惯安排：制造 / 反应工序保持一个连续任务，只由一个角色完成，仅在超过蓝图单任务 run 上限时拆成最少的整 run 任务；科学任务（拷贝 / 发明）每个 run 是一次尝试，会按整数 run 成批分到各科学槽（不会拆成一次一个碎片）。开启“允许并行拆分”后，才会把整数 run 的制造 / 反应任务也拆成多份并行到多个任务槽 / 角色以缩短完工时间。',
    ),
  );
  const customCycleInput = h('input', {
    type: 'number',
    min: '0.5',
    max: '60',
    step: '0.5',
    'aria-label': '自定义周期天数',
    onchange: () => setPlanCycleDays?.(Number(customCycleInput.value)),
  });
  customCycleInput.value = String(cycleDays);
  const cycleControl = h(
    'section',
    { class: 'group' },
    h('h3', null, '安排周期', h('span', { class: 'muted' }, `当前：${fmtQty(cycleDays)} 天${cycleDays > 0 ? ` · 共 ${Math.max(1, Math.ceil(schedule.makespan / cycleSeconds - 1e-9))} 个周期` : ''}`)),
    h(
      'div',
      { class: 'cycle-controls' },
      h(
        'div',
        { class: 'segmented', role: 'group', 'aria-label': '安排周期' },
        ...[1, 3, 7].map((days) => h('button', { type: 'button', class: cycleDays === days ? 'is-active' : null, onclick: () => setPlanCycleDays?.(days) }, `${days} 天`)),
      ),
      h('label', { class: 'inline-field' }, '自定义（天）', customCycleInput),
    ),
    h('p', { class: 'hint' }, '按实际操作周期调整产线（例如每 3 天 / 7 天操作一次）：没有前置的独立新任务对齐到周期起点换线，有前置的任务在前置完成、槽空闲时同周期内立刻接着做；订单自然完工超过一个周期时会自动按周期拆成多批流水（第 k 批制造使用第 k 批图纸 / 中间产物，同时继续做第 k+1 批）。时间轴与任务清单按「周期 + 批次」展示。'),
  );
  const applyBar = makeApplyBar({ draftDirty, applyCharacters, discardCharacters });
  setContent(
    container,
    h(
      'div',
      { class: 'summary' },
      h('div', { class: 'tile tile-hero' }, h('div', { class: 'tile-label' }, '全部任务并行完成用时'), h('div', { class: 'tile-value' }, schedule.scheduled.length ? fmtDuration(schedule.makespan) : '—'), h('div', { class: 'tile-note' }, '按下面各角色的任务槽与技能安排')),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, '整体每小时利润'), h('div', { class: 'tile-value' }, hours > 0 ? fmtIsk(s.profit / hours) : '—'), h('div', { class: 'tile-note' }, `这批成品的总利润 ÷ 并行完成用时${optimisticNote}`)),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, '每日利润（连续生产）'), h('div', { class: 'tile-value' }, hours > 0 ? fmtIsk((s.profit * 24) / hours) : '—'), h('div', { class: 'tile-note' }, `同样的安排一批接一批地做${optimisticNote}`)),
      h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, '单线串行用时'), h('div', { class: 'tile-value' }, fmtDuration(schedule.totalWork)), h('div', { class: 'tile-note' }, `并行后快 ${(schedule.totalWork / Math.max(schedule.makespan, 1)).toFixed(1)} 倍`)),
    ),
    stalled.length
      ? h('div', { class: 'status-line' }, stalledMessage(stalled))
      : null,
    splitControl,
    cycleControl,
    applyBar,
    h('section', { class: 'group' },
      h('h3', null, '角色', h('span', { class: 'muted' }, '任务槽由“大规模生产 / 反应 / 实验室运作”几项技能决定；做得快慢和能否执行某道工序看其它技能；每个角色可勾选负责的制造阶段，未勾选的阶段不会派给该角色')),
      makeCharacterEditor({ characters, availableCharacters, addExistingCharacter, setCharacters }),
    ),
    h('section', { class: 'group' },
      h('h3', null, '时间轴', h('span', { class: 'muted' }, schedule.scheduled.length ? '每一行是一个角色的一个任务槽' : '没有可排程的工序')),
      h('div', { class: 'legend', role: 'list', 'aria-label': '任务类型'},
        ...[['制造', 'gbar-manufacturing'], ['反应', 'gbar-reaction'], ['科学（拷贝 / 发明）', 'gbar-science']].map(([label, className]) => h('span', { class: 'legend-item', role: 'listitem' }, h('i', { class: `legend-swatch ${className}` }), label)),
      ),
      schedule.scheduled.length ? gantt(schedule, cycleSeconds, cycleDays) : h('p', { class: 'hint' }, '当前的生产计划里没有需要角色执行的工序（中间产物都是购买的）。把默认获取方式改成“全流程自制”或“自动择优”后这里才会有内容。'),
      h('p', { class: 'hint' }, '行星开发的工序占用的是星球上的设施，不占角色的任务槽，所以不在时间轴里。任务安排与工艺树采用同一口径：按比例折算时，不足 1 个 run 的工序按比例计时。'),
    ),
    h('section', { class: 'group' }, h('h3', null, '每个角色的任务安排'), ...schedule.characters.map((stat) => taskList(stat, schedule, cycleSeconds))),
  );
}
