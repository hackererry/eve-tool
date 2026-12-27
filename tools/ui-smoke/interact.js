// Interaction smoke test for the real frontend (app.js with a mocked fetch).
// Waits for the app to boot, performs a sequence of real DOM interactions, and writes the results
// into <pre id="test-out"> so the runner can read them from `chrome --dump-dom`.
(async () => {
  const log = [];
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const $ = (id) => document.getElementById(id);
  const text = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : null);
  const check = (name, ok, detail = '') => log.push({ name, ok: !!ok, detail: String(detail).slice(0, 200) });
  const clickTab = async (name) => {
    [...document.querySelectorAll('.tab')].find((tab) => tab.textContent === name).click();
    await sleep(250);
  };

  // 等待应用启动完成：贸易枢纽下拉框有选项，并且已经算出第一个成品
  for (let i = 0; i < 400 && (!($('hub')?.options.length > 1) || !document.querySelector('#summary .tile')); i++) await sleep(50);
  await sleep(300);
  const errors = [];
  window.addEventListener('error', (event) => errors.push(event.message));
  window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)));

  try {
    const heroLabel = () => text(document.querySelector('.tile-hero .tile-label'));
    check('页面启动并显示默认成品', /地精灵 II/.test($('search').value) && heroLabel() !== null, `${$('search').value} / ${heroLabel()}`);
    check('状态栏没有报错', $('status').hidden || !$('status').classList.contains('is-error'), text($('status')));
    check('默认展开到前几层', document.querySelectorAll('#pane-tree tbody tr').length > 6, document.querySelectorAll('#pane-tree tbody tr').length);
    check('成本指数已生效（安装费不为 0）', /安装费 [1-9]/.test(text(document.querySelector('#pane-tree tr.is-root .detail'))), text(document.querySelector('#pane-tree tr.is-root .detail')));
    check('页脚显示数据版本与价格来源', /SDE .+ · .+ · 价格 /.test(text($('data-note'))), text($('data-note')));
    check('地址栏记录了当前视图', /p=\d+/.test(location.hash), location.hash);

    // 1) 搜索：输入后出现下拉结果，回车选中第一个会切换成品
    $('search').value = 'hobgoblin i';
    $('search').dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(500);
    const results = [...document.querySelectorAll('#search-results button')];
    check('搜索下拉有结果', results.length >= 2 && !$('search-results').hidden, results.map((b) => text(b)).join(' | '));
    $('search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await sleep(600);
    check('回车把搜索结果加进生产清单', /p=[^#]*\b2454\b/.test(location.hash), location.hash);
    check('生产清单里有两个成品', document.querySelectorAll('#plan .plan-row').length === 2, [...document.querySelectorAll('#plan .plan-name')].map((b) => text(b)).join(' | '));
    check('汇总标题改为合计，并出现各成品明细', /2 种成品的合计利润/.test(heroLabel()) && document.querySelectorAll('#summary .tile-wide tbody tr').length === 2, heroLabel());

    // 2) 切回地精灵 II，修改生产数量
    $('search').value = 'hobgoblin ii';
    $('search').dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(500);
    $('search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await sleep(600);
    const qtyInput = document.querySelector('#plan input[type="number"]');
    qtyInput.value = '1000';
    qtyInput.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(400);
    const rootQty = () => text(document.querySelector('#pane-tree tr.is-root td:nth-child(2)'));
    check('修改生产数量后工艺树的成品数量跟着变', rootQty() === '1,000', rootQty());
    check('修改数量后各成品的明细跟着变', document.querySelector('#summary .tile-wide')?.textContent.includes('1,000'), text(document.querySelector('#summary .tile-wide'))?.slice(0, 80));

    // 3) 标签页切换
    const tabIds = { 工艺树: 'tree', 原材料汇总: 'raw', 提炼方案: 'refine', 成本构成: 'cost', 任务安排: 'schedule' };
    for (const [name, id] of Object.entries(tabIds)) {
      await clickTab(name);
      const pane = document.querySelector('.pane:not([hidden])');
      check(`切换到“${name}”`, pane?.id === `pane-${id}` && pane.textContent.trim().length > 50 && location.hash.includes(`tab=${id}`), `${pane?.children.length} 个子元素`);
    }
    check('各标签页都没有把空值渲染成文字', !/\bnull\b|\bundefined\b/.test(text($('pane-cost')) + text($('pane-raw')) + text($('pane-refine'))), '');
    check('提炼方案页列出三类矿物类产物', document.querySelectorAll('#pane-refine .group').length === 3, document.querySelectorAll('#pane-refine .group').length);
    const oreSelects = [...document.querySelectorAll('#pane-refine .ore-select')];
    check('提炼方案的矿石下拉框显示了当前选用的矿石', oreSelects.length > 0 && oreSelects.every((s) => s.selectedOptions[0]?.textContent.trim().length > 3), oreSelects.slice(0, 3).map((s) => s.selectedOptions[0]?.textContent.slice(0, 24)).join(' | '));

    // 4) 把“卫星矿石 → 卫星原材料”切换为提炼。隐藏的标签页不会重新渲染，所以先切到这一页再操作
    await clickTab('提炼方案');
    const findMoonGroup = () => [...document.querySelectorAll('#pane-refine .group')].find((g) => /卫星矿石/.test(g.querySelector('h3').textContent));
    check('提炼方案默认只是参考（当前按市价购买）', /当前按市价购买/.test(text(findMoonGroup())), '');
    ;[...findMoonGroup().querySelectorAll('.segmented button')].find((b) => b.textContent === '提炼').click();
    await sleep(500);
    // 点击后整个面板会重新渲染，需要重新查找元素
    const moonAfter = findMoonGroup();
    check('切换为提炼后按钮高亮', moonAfter.querySelector('.segmented button.is-active')?.textContent === '提炼', text(moonAfter.querySelector('.segmented button.is-active')));
    check('提炼方案不再只是参考', !/当前按市价购买/.test(text(moonAfter)), text(moonAfter.querySelector('.hint'))?.slice(0, 80));
    check('设置面板里的对应开关同步为提炼', [...document.querySelectorAll('#settings .segmented')].some((s) => /卫星矿石/.test(s.closest('.field')?.textContent ?? '') && s.querySelector('.is-active')?.textContent === '提炼'), '');
    await clickTab('原材料汇总');
    const groupNames = [...document.querySelectorAll('#pane-raw .group h3')].map((h) => text(h));
    check('原材料汇总里出现采购的卫星矿石', groupNames.some((name) => /^卫星矿石/.test(name)), groupNames.join(' | '));

    // 5) 工艺树：全部展开后，卫星原材料一行显示为“提炼”（先切回地精灵 II 的树）
    await clickTab('工艺树');
    for (let round = 0; round < 8; round++) {
      for (const twist of [...document.querySelectorAll('#pane-tree .twist[aria-expanded="false"]')]) twist.click();
      await sleep(150);
    }
    const chosenLabels = [...document.querySelectorAll('#pane-tree .opt.is-on')].map((b) => b.textContent.split(' ')[0]);
    check('全部展开后工艺树里出现“提炼”获取方式', chosenLabels.some((label) => label === '提炼'), [...new Set(chosenLabels)].join('/'));
    check('全部展开后没有无法获取的物品', document.querySelectorAll('#pane-tree tr.is-none').length === 0, document.querySelectorAll('#pane-tree tr.is-none').length);

    // 6) 把一个“自动”制造的中间产物改成购买，再恢复
    const autoMake = [...document.querySelectorAll('#pane-tree .opt.is-on.is-auto')].find((b) => /^(制造|反应|行星)/.test(b.textContent));
    const rowOf = (name) => [...document.querySelectorAll('#pane-tree tbody tr')].find((tr) => tr.querySelector('.zh')?.textContent === name && tr.querySelector('.opt.is-on'));
    const itemName = text(autoMake?.closest('tr')?.querySelector('.zh'));
    const costBefore = text(autoMake?.closest('tr')?.querySelector('td:nth-child(5)'));
    ;[...autoMake.closest('tr').querySelectorAll('.opt')].find((b) => b.textContent.startsWith('购买')).click();
    await sleep(500);
    const bought = rowOf(itemName);
    check('点击“购买”后该行改为购买', bought?.querySelector('.opt.is-on')?.textContent.startsWith('购买'), `${itemName}: ${costBefore} → ${text(bought?.querySelector('td:nth-child(5)'))}`);
    check('手动指定的行出现恢复按钮', !!bought?.querySelector('.reset'), '');
    bought?.querySelector('.reset')?.click();
    await sleep(500);
    check('点击恢复按钮后回到自动选择', rowOf(itemName)?.querySelector('.opt.is-on')?.classList.contains('is-auto'), text(rowOf(itemName)?.querySelector('.opt.is-on')));

    // 6b) 多个成品：工艺树可以在各成品之间切换
    await clickTab('工艺树');
    const pills = [...document.querySelectorAll('#product-picker .pill')];
    check('多个成品时工艺树上方出现切换条', pills.length === 2 && !$('product-picker').hidden, pills.map((b) => text(b)).join(' | '));
    pills[1].click();
    await sleep(300);
    const rootName = () => text(document.querySelector('#pane-tree tr.is-root .zh'));
    check('切换后工艺树显示另一个成品', rootName() === '地精灵 I', rootName());
    check('地址栏记录了正在查看的成品', /view=2454/.test(location.hash), location.hash);

    // 6c) 任务安排：角色技能、完成用时、时间轴、每个角色的任务清单
    await clickTab('任务安排');
    const toMinutes = (value) => {
      let minutes = 0;
      const days = /([\d.]+) 天/.exec(value ?? '');
      const hours = /([\d.]+) 小时/.exec(value ?? '');
      const mins = /(\d+) 分/.exec(value ?? '');
      if (days) minutes += Number(days[1]) * 1440;
      if (hours) minutes += Number(hours[1]) * 60;
      if (mins) minutes += Number(mins[1]);
      return minutes;
    };
    const makespan = () => text(document.querySelector('#pane-schedule .tile-hero .tile-value'));
    const oneCharacter = makespan();
    check('任务安排页显示完成用时与整体每小时利润', toMinutes(oneCharacter) > 0 && /整体每小时利润/.test(text($('pane-schedule'))), oneCharacter);
    check('默认有一个满技能角色：制造、反应、科学各 11 个任务槽', document.querySelectorAll('#pane-schedule .char-card').length === 1 && /制造槽 11 · 反应槽 11 · 科学槽 11/.test(text(document.querySelector('#pane-schedule .char-head'))), text(document.querySelector('#pane-schedule .char-head')));
    check('时间轴有任务条和刻度', document.querySelectorAll('#pane-schedule .gbar').length > 3 && document.querySelectorAll('#pane-schedule .gantt-tick').length >= 2, `${document.querySelectorAll('#pane-schedule .gbar').length} 个任务条`);
    check('图例列出三类任务', document.querySelectorAll('#pane-schedule .legend-item').length === 3, '');
    check('有每个角色的任务清单', /任务安排（\d+ 项/.test(text(document.querySelector('#pane-schedule .task-list summary'))), text(document.querySelector('#pane-schedule .task-list summary')));
    // 再加一个角色：完成用时应当变短
    ;[...document.querySelectorAll('#pane-schedule button')].find((b) => b.textContent.includes('添加角色')).click();
    await sleep(600);
    check('添加角色后出现第二张角色卡', document.querySelectorAll('#pane-schedule .char-card').length === 2, '');
    check('多一个角色后完成用时变短', toMinutes(makespan()) < toMinutes(oneCharacter), `${oneCharacter} → ${makespan()}`);
    // 改技能：把第一个角色的“批量生产学”降到 0 级，制造任务槽变成 1
    const production = document.querySelector('#pane-schedule .char-skill select[aria-label="批量生产学"]');
    production.value = '0';
    production.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(600);
    check('降低技能后任务槽随之减少', /制造槽 1 ·/.test(text(document.querySelector('#pane-schedule .char-head'))), text(document.querySelector('#pane-schedule .char-head')));
    check('角色设置已保存到本地', (JSON.parse(localStorage.getItem('eve-indy.characters.v1') ?? '[]').length) === 2, '');
    production.value = '5';
    production.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(400);
    ;[...document.querySelectorAll('#pane-schedule .char-card')][1].querySelector('.char-actions button:last-child').click();
    await sleep(400);
    check('可以删除角色', document.querySelectorAll('#pane-schedule .char-card').length === 1, '');

    // 6d) 从生产清单移除成品
    document.querySelectorAll('#plan .plan-remove')[1].click();
    await sleep(600);
    check('移除后清单里只剩一个成品', document.querySelectorAll('#plan .plan-row').length === 1 && !/2454/.test(location.hash), location.hash);

    // 7) 切换默认获取方式
    ;[...document.querySelectorAll('#settings .segmented button')].find((b) => b.textContent === '自动择优').click();
    await sleep(600);
    check('切换为自动择优后地址栏同步', /mode=auto/.test(location.hash), location.hash);
    check('自动择优后仍然正常显示汇总', !!document.querySelector('.summary .tile-hero .tile-value'), text(document.querySelector('.tile-hero .tile-value')));
    check('设置已保存到本地', /"mode":"auto"/.test(localStorage.getItem('eve-indy.settings.v1') ?? ''), (localStorage.getItem('eve-indy.settings.v1') ?? '').slice(0, 60));
  } catch (err) {
    log.push({ name: '交互过程抛出异常', ok: false, detail: `${err?.stack ?? err}`.slice(0, 400) });
  }
  check('运行期间没有脚本错误', errors.length === 0, errors.join(' | '));
  const failed = log.filter((entry) => !entry.ok);
  const pre = document.createElement('pre');
  pre.id = 'test-out';
  pre.textContent = `UI_SMOKE ${failed.length === 0 ? 'PASS' : 'FAIL'} ${log.length - failed.length}/${log.length}\n` + log.map((entry) => `${entry.ok ? 'ok  ' : 'FAIL'} ${entry.name}${entry.detail ? `  →  ${entry.detail}` : ''}`).join('\n');
  document.body.append(pre);
})();
