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
    check('方案栏不显示 null 或 undefined 文字', !/\bnull\b|\bundefined\b/.test(text($('plan-bar'))), text($('plan-bar')).slice(0, 160));
    check(
      '生产清单与汇总显示成品体积及清单总体积',
      /m³\/件/.test(text($('plan'))) &&
        /本批总体积 [\d.,]+( 万| 亿)? m³/.test(text(document.querySelector('#plan .plan-total'))) &&
        /成品总体积/.test(text($('summary'))) &&
        /单位体积利润/.test(text($('summary'))) &&
        /\/m³/.test(text($('summary'))),
      `${text(document.querySelector('#plan .plan-vol'))} / ${text(document.querySelector('#plan .plan-total'))} / ${text(document.querySelector('#summary'))?.slice(0, 90)}`,
      `${text(document.querySelector('#plan .plan-vol'))} / ${text(document.querySelector('#plan .plan-total'))} / ${text(document.querySelector('#summary'))?.slice(0, 60)}`,
    );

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
    const qtyInput = document.querySelector('#plan .plan-row input[type="number"]');
    qtyInput.focus();
    // 连续输入过程中只改输入框，不重算、不重建、不丢焦点
    for (const typed of ['10', '100', '1000']) {
      qtyInput.value = typed;
      qtyInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    await sleep(400);
    check(
      '连续输入数量时不触发重算且不丢焦点',
      document.activeElement === qtyInput && document.querySelector('#plan .plan-row input[type="number"]') === qtyInput && qtyInput.value === '1000' && !/x1000/.test(location.hash),
      `${location.hash} / focused=${document.activeElement === qtyInput} / value=${qtyInput.value}`,
    );
    // 非法值回车恢复原数量
    qtyInput.value = '0';
    qtyInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await sleep(150);
    check('非法数量按回车恢复原值', document.querySelector('#plan .plan-row input[type="number"]')?.value === '1' && !/x1000/.test(location.hash), document.querySelector('#plan .plan-row input[type="number"]')?.value);
    // 按回车才提交并重算
    const qtyAgain = document.querySelector('#plan .plan-row input[type="number"]');
    qtyAgain.value = '1000';
    qtyAgain.dispatchEvent(new Event('input', { bubbles: true }));
    qtyAgain.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await sleep(500);
    const rootQty = () => text(document.querySelector('#pane-tree tr.is-root td:nth-child(2)'));
    check('按回车提交后工艺树的成品数量跟着变', rootQty() === '1,000' && /x1000/.test(location.hash), `${rootQty()} / ${location.hash}`);
    check('修改数量后各成品的明细跟着变', document.querySelector('#summary .tile-wide')?.textContent.includes('1,000'), text(document.querySelector('#summary .tile-wide'))?.slice(0, 80));

    // 2b) 批量按比例调整生产数量：快捷倍数点一下生效，也可以输入任意倍数（回车或点「应用」）
    {
      const planScale = () => document.querySelector('#plan .plan-scale');
      const scaleInput = () => $('plan-scale-input');
      const scaleButton = (label) => [...planScale().querySelectorAll('button')].find((b) => b.textContent === label);
      const qtys = () => [...document.querySelectorAll('#plan .plan-row input[type="number"]')].map((input) => Number(input.value));
      const toastText = () => text($('toast'));
      check(
        '生产清单有批量调整区域：倍数输入、应用按钮与 ÷2 / ×2 / ×5 / ×10 快捷按钮',
        !!planScale() && !!scaleInput() && [...planScale().querySelectorAll('button')].map((b) => b.textContent).join(',') === '应用,÷2,×2,×5,×10' && qtys().join(',') === '1000,1',
        `${text(planScale())} / 数量 ${qtys().join(',')}`,
      );
      scaleButton('×2').click();
      await sleep(500);
      check(
        '点 ×2 后全部成品数量翻倍，地址栏同步，并提示调整了哪些',
        qtys().join(',') === '2000,2' && /2456x2000/.test(location.hash) && /2454x2/.test(location.hash) && /2 个成品的数量已调整为原来的 2 倍/.test(toastText()),
        `${qtys().join(',')} / ${location.hash} / ${toastText()}`,
      );
      scaleButton('÷2').click();
      await sleep(500);
      check('点 ÷2 调回原数量（1 × 0.5 四舍五入且最少保留 1）', qtys().join(',') === '1000,1' && /2456x1000/.test(location.hash) && /2454x1\b/.test(location.hash.replace('%2C', ',')), `${qtys().join(',')} / ${location.hash}`);
      scaleInput().value = '1.5';
      scaleButton('应用').click();
      await sleep(500);
      check('输入 1.5 倍点「应用」：1000→1500，1→2（四舍五入）', qtys().join(',') === '1500,2' && /2 个成品的数量已调整为原来的 1\.5 倍/.test(toastText()), `${qtys().join(',')} / ${toastText()}`);
      scaleInput().value = '0.1';
      scaleInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await sleep(500);
      check('输入 0.1 倍按回车生效：1500→150，2→1', qtys().join(',') === '150,1', qtys().join(','));
      scaleInput().value = '0.001';
      scaleInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await sleep(500);
      check('输入 0.001 倍：每种最少保留 1', qtys().join(',') === '1,1', qtys().join(','));
      scaleInput().value = '0';
      scaleInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await sleep(300);
      check('输入 0 倍不生效并提示错误，数量保持不变', qtys().join(',') === '1,1' && $('toast').classList.contains('is-error') && /倍数需要大于 0/.test(toastText()), `${qtys().join(',')} / ${toastText()}`);
      // 折叠时批量调整区域隐藏（折叠状态不改数量）
      document.querySelector('#plan .plan-head-actions button:last-child').click();
      await sleep(200);
      check('折叠生产清单时批量调整区域隐藏', document.querySelectorAll('#plan .plan-row').length === 0 && !planScale() && !!document.querySelector('#plan .plan-empty'), text($('plan'))?.slice(0, 80));
      document.querySelector('#plan .plan-head-actions button:last-child').click();
      await sleep(200);
      check('展开后批量调整区域回来，数量未变', !!planScale() && qtys().join(',') === '1,1', qtys().join(','));
      // 恢复到后面步骤需要的数量：地精灵 II 1000，地精灵 I 1
      scaleInput().value = '1000';
      scaleInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await sleep(500);
      const firstRowInput = document.querySelector('#plan .plan-row input[type="number"]');
      const secondRowInput = document.querySelectorAll('#plan .plan-row input[type="number"]')[1];
      secondRowInput.value = '1';
      secondRowInput.dispatchEvent(new Event('input', { bubbles: true }));
      secondRowInput.closest('.plan-row').querySelector('.plan-apply').click();
      await sleep(500);
      check('批量调整后的结果可以再单独改回（1000 与 1）', qtys().join(',') === '1000,1' && /2456x1000/.test(location.hash), `${qtys().join(',')} / ${location.hash} / 第一行 ${firstRowInput.value}`);
    }

    // 3) 标签页切换
    const tabIds = { 工艺树: 'tree', 原材料汇总: 'raw', 中间产物: 'intermediates', 物料缺口: 'materials', 行星产物: 'planetary', 提炼方案: 'refine', 成本构成: 'cost', 任务安排: 'schedule' };
    for (const [name, id] of Object.entries(tabIds)) {
      await clickTab(name);
      const pane = document.querySelector('.pane:not([hidden])');
      check(`切换到“${name}”`, pane?.id === `pane-${id}` && pane.textContent.trim().length > 50 && location.hash.includes(`tab=${id}`), `${pane?.children.length} 个子元素`);
    }
    check('各标签页都没有把空值渲染成文字', !/\bnull\b|\bundefined\b/.test(text($('pane-cost')) + text($('pane-raw')) + text($('pane-intermediates')) + text($('pane-materials')) + text($('pane-planetary')) + text($('pane-refine'))), '');
    // 全流程自制的地精灵 II 有反应产物和组件两类中间产物
    const intermediateGroups = [...document.querySelectorAll('#pane-intermediates .group h3')].map((h) => text(h));
    check(
      '中间产物清单分一级反应、二级反应，制造类再分组件、燃料块和 T1设备，并列出蓝图参数、成本和下游用途',
      intermediateGroups.some((name) => /^一级反应产物/.test(name)) &&
        intermediateGroups.some((name) => /^二级反应产物/.test(name)) &&
        intermediateGroups.some((name) => /^组件/.test(name)) &&
        intermediateGroups.some((name) => /^燃料块/.test(name)) &&
        intermediateGroups.some((name) => /^T1设备/.test(name)) &&
        ['蓝图参数', '单位成本', '下游用途'].every((label) => [...document.querySelectorAll('#pane-intermediates thead th')].some((th) => text(th) === label)),
      intermediateGroups.map((name) => name.slice(0, 30)).join(' | '),
    );
    const planetText = text($('pane-planetary'));
    check(
      '行星产物页列出直接行星材料、层级需求、P0 资源与角色行星规划，不再显示产线排布和设施配比',
      /成品直接使用的行星材料/.test(planetText) &&
        /自产行星产物（按层级）/.test(planetText) &&
        /所需行星原料（P0）/.test(planetText) &&
        /可生产的星球类型/.test(planetText) &&
        /(温和行星|贫瘠行星|冰体行星|海洋行星|气体行星|风暴行星|熔岩行星|等离子行星)/.test(planetText) &&
        /角色行星规划/.test(planetText) &&
        !/产线排布/.test(planetText) &&
        !/上下游设施配比/.test(planetText) &&
        !['1 天', '3 天', '7 天', '30 天'].some((label) => [...document.querySelectorAll('#pane-planetary button')].some((b) => text(b) === label)),
      planetText.slice(-160),
    );
    // 一级产物表：按占一级产物需求总量的比例分配星球数，总数可配置（未填时只显示占比）
    const p1Group = () => [...document.querySelectorAll('#pane-planetary .group')].find((g) => /^一级行星产物/.test(text(g.querySelector('h3')) ?? ''));
    const p1Column = (label) => {
      const group = p1Group();
      const index = [...group.querySelectorAll('thead th')].findIndex((th) => text(th) === label);
      return [...group.querySelectorAll('tbody tr')].map((tr) => text(tr.children[index]));
    };
    const p1TotalInput = () => document.querySelector('#pane-planetary #pi1-planet-total');
    const p1Shares = p1Column('一级占比');
    check(
      '一级产物表有「一级占比」「所需星球数」两列和「一级产物星球总数」输入框，未填时星球数为「—」',
      p1Shares.length > 0 &&
        Math.abs(p1Shares.reduce((sum, value) => sum + Number.parseFloat(value), 0) - 100) < 0.2 &&
        p1Column('所需星球数').every((value) => value === '—') &&
        !!p1TotalInput() &&
        p1TotalInput().value === '',
      `${p1Shares.join('+')} / ${p1Column('所需星球数').join(' | ')}`,
    );
    check(
      '二～四级产物表没有「所需星球数」这一列',
      [...document.querySelectorAll('#pane-planetary .group')].filter((g) => g !== p1Group()).every((g) => ![...g.querySelectorAll('thead th')].some((th) => text(th) === '所需星球数')),
    );
    // 输入框改变后只会重绘当前页签（renderPane），所以先切到行星产物页再操作，测完切回原来的页签
    await clickTab('行星产物');
    p1TotalInput().value = '10';
    p1TotalInput().dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(200);
    check(
      '填一级产物星球总数 10 后：各行相加等于 10，合计行也是 10，输入框保持 10',
      p1Column('所需星球数').reduce((sum, value) => sum + (Number.parseInt(value.replaceAll(',', ''), 10) || 0), 0) === 10 && p1TotalInput().value === '10' && text(p1Group().querySelector('tfoot'))?.endsWith('10'),
      p1Column('所需星球数').join('+'),
    );
    p1TotalInput().value = '';
    p1TotalInput().dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(200);
    check('清空一级产物星球总数后回到「—」', p1Column('所需星球数').every((value) => value === '—') && p1TotalInput().value === '');
    // 角色行星规划：选星系后按等级显示槽位，选星球后按类型筛选 P1，P2–P4 自由选择
    const planCard = () => document.querySelector('#pane-planetary .planetary-card');
    check('行星规划区有角色卡片和星系搜索框', !!planCard()?.querySelector('.planetary-system-input') && /角色名单全局共用/.test(text($('pane-planetary'))), text(planCard()?.querySelector('.char-name')));
    const sysInput = planCard().querySelector('.planetary-system-input');
    sysInput.value = 'jita';
    sysInput.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(400);
    const systemOption = document.querySelector('#pane-planetary .planetary-system-option');
    check('输入星系名可以搜到并选择星系', !!systemOption, text(systemOption));
    systemOption.click();
    await sleep(400);
    check('选星系后自动列出槽位和行星下拉框', planCard().querySelectorAll('.planetary-slot').length === 1 && planCard().querySelector('.planetary-planet-select')?.options.length === 3, planCard().querySelectorAll('.planetary-slot').length);
    const levelSelect = planCard().querySelector('.planetary-level');
    levelSelect.value = '1';
    levelSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(200);
    check('行星统筹管理学 1 级显示 2 个星球槽位', planCard().querySelectorAll('.planetary-slot').length === 2, planCard().querySelectorAll('.planetary-slot').length);
    let planetSelect = planCard().querySelectorAll('.planetary-planet-select')[0];
    planetSelect.value = '40000101';
    planetSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(200);
    const firstSlot = planCard().querySelectorAll('.planetary-slot')[0];
    check('温和行星的 P1 下拉框列出可产的 P1', /P1/.test(text(firstSlot.querySelector('.planetary-tier-select'))) && firstSlot.querySelector('.planetary-product-select')?.options.length > 1, firstSlot.querySelector('.planetary-product-select')?.options.length);
    const productSelect = firstSlot.querySelector('.planetary-product-select');
    productSelect.value = productSelect.options[1].value;
    productSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(200);
    check('选定星球和 P1 后显示已选择', /已选择：/.test(text(planCard().querySelectorAll('.planetary-slot')[0].querySelector('.planetary-slot-note'))), text(planCard().querySelectorAll('.planetary-slot')[0].querySelector('.planetary-slot-note')));
    planetSelect = planCard().querySelectorAll('.planetary-planet-select')[1];
    planetSelect.value = '40000102';
    planetSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(200);
    const lavaSlot = planCard().querySelectorAll('.planetary-slot')[1];
    const lavaP1 = [...(lavaSlot.querySelector('.planetary-product-select')?.options ?? [])].map((o) => text(o));
    check('熔岩行星的 P1 下拉框只列该类型可产的产物（不含温和行星的水）', lavaP1.length > 1 && lavaP1.some((name) => /等离子体团/.test(name)) && !lavaP1.some((name) => /^水/.test(name)), lavaP1.join(' | '));
    const tierSelect = lavaSlot.querySelector('.planetary-tier-select');
    tierSelect.value = 'pi4';
    tierSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(200);
    const p4Product = planCard().querySelectorAll('.planetary-slot')[1].querySelector('.planetary-product-select');
    p4Product.value = p4Product.options[1].value;
    p4Product.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(200);
    check('P4 可自由选择，在熔岩行星上给出类型提示', /四级产物通常只能建在/.test(text(planCard().querySelectorAll('.planetary-slot')[1])), text(planCard().querySelectorAll('.planetary-slot')[1]));
    // 角色卡片可以折叠：只留标题行，标题行里显示已折叠的星球数；折叠状态记在行星规划里
    const foldButton = () => planCard().querySelector('.planetary-fold');
    const savedFold = () => JSON.parse(localStorage.getItem('eve-indy.planetary-plan.v1') ?? '{}').collapsedIds;
    // 页面滚到卡片处再折叠（卡片下面垫一段空白，模拟后面还有别的角色卡片）：标题行的位置和页面滚动位置都不动
    const spacer = document.createElement('div');
    spacer.style.height = '1200px';
    $('pane-planetary').after(spacer);
    window.scrollTo(0, planCard().getBoundingClientRect().top + window.scrollY - 300);
    await sleep(100);
    const cardScroll = [window.scrollY, planCard().getBoundingClientRect().top];
    const staysPut = () => Math.abs(window.scrollY - cardScroll[0]) <= 2 && Math.abs(planCard().getBoundingClientRect().top - cardScroll[1]) <= 2;
    foldButton().click();
    await sleep(250);
    check(
      '点“收起”折叠角色卡片：星球槽位隐藏，标题行显示已折叠的星球数，按钮变成“展开”，标题行和页面滚动位置不跳',
      !!planCard().querySelector('.planetary-card-body')?.hidden && planCard().querySelectorAll('.planetary-slot').length === 2 && !planCard().querySelector('.planetary-slot-head').getClientRects().length &&
        /已折叠 · 2 颗星球/.test(text(planCard().querySelector('.char-head'))) && text(foldButton()) === '展开' && foldButton().getAttribute('aria-expanded') === 'false' && staysPut(),
      `${text(planCard().querySelector('.char-head'))} / 滚动 ${cardScroll.join('/')} → ${window.scrollY}/${planCard().getBoundingClientRect().top}`,
    );
    check(
      '折叠后等级下拉框仍在标题行可以操作，焦点留在折叠按钮上，折叠状态记进行星规划',
      !planCard().querySelector('.planetary-level').closest('[hidden]') && document.activeElement === foldButton() && savedFold()?.length === 1 && savedFold()[0] === planCard().querySelector('.planetary-fold').dataset.charId,
      `${document.activeElement?.className} / ${JSON.stringify(savedFold())}`,
    );
    foldButton().click();
    await sleep(250);
    check(
      '点“展开”恢复显示，标题行和页面滚动位置同样不跳，折叠状态清除',
      planCard().querySelector('.planetary-card-body')?.hidden === false && planCard().querySelectorAll('.planetary-slot-head')[0].getClientRects().length > 0 && !/已折叠/.test(text(planCard().querySelector('.char-head'))) && text(foldButton()) === '收起' && savedFold()?.length === 0 && staysPut(),
      `${text(planCard().querySelector('.char-head'))} / 滚动 ${cardScroll.join('/')} → ${window.scrollY}/${planCard().getBoundingClientRect().top}`,
    );
    spacer.remove();
    window.scrollTo(0, 0);
    const planetText2 = text($('pane-planetary'));
    check('行星规划不显示产线排布、设施数或缺口表', !/产线排布|所需设施数|设施·小时|缺口/.test(planetText2), planetText2.slice(-100));
    await clickTab('任务安排');
    const rawDedupeText = text($('pane-raw'));
    check(
      '原材料汇总列出发明材料，行星原料和行星产物改为指向行星产物页',
      /数据核心/.test(rawDedupeText) &&
        /发明用的数据核心、解码器已按物料汇总列入/.test(rawDedupeText) &&
        ![...document.querySelectorAll('#pane-raw .group h3')].some((h) => /^行星原料/.test(text(h))) &&
        /行星原料（P0）.*不在此列出.*详见“行星产物”页/.test(rawDedupeText) &&
        /行星产物（直接使用的行星材料、各级需求与 P0 原料）见“行星产物”页/.test(rawDedupeText) &&
        !/发明材料与费用（T2 蓝图）/.test(rawDedupeText),
      rawDedupeText.slice(0, 160),
    );
    const costDedupeText = text($('pane-cost'));
    check(
      '成本构成不再显示行星成本表与产物发明表，改为提示在对应页',
      !/行星开发各级成本/.test(costDedupeText) &&
        /行星产物、直接使用的行星材料、各级成本与 P0 原料见“行星产物”页/.test(costDedupeText) &&
        !/发明材料与费用（T2 蓝图）/.test(costDedupeText) &&
        /发明用的数据核心、解码器已按物料汇总在“原材料汇总”页/.test(costDedupeText),
      costDedupeText.slice(0, 120),
    );
    const rawVolumeText = text($('pane-raw'));
    check(
      '原材料汇总列出外购物料体积与总体积',
      /总体积 .+m³/.test(rawVolumeText) && /体积 .+m³/.test(rawVolumeText) && /物品数量单价成本体积/.test(rawVolumeText),
      rawVolumeText.slice(0, 100),
    );
    check('提炼方案页列出三类矿物类产物', document.querySelectorAll('#pane-refine .group').length === 3, document.querySelectorAll('#pane-refine .group').length);
    const oreSelects = [...document.querySelectorAll('#pane-refine .ore-select')];
    check('提炼方案的矿石下拉框显示了当前选用的矿石', oreSelects.length > 0 && oreSelects.every((s) => s.selectedOptions[0]?.textContent.trim().length > 3), oreSelects.slice(0, 3).map((s) => s.selectedOptions[0]?.textContent.slice(0, 24)).join(' | '));
    const refineText = text($('pane-refine'));
    check(
      '提炼方案页的产物显示具体名称并列出余料盈余明细',
      /三钛合金|类晶体胶矿|Tritanium/.test(refineText) &&
        /余料盈余明细/.test(refineText) &&
        /盈余产物/.test(refineText) &&
        /估值单价/.test(refineText) &&
        /7日均成交量/.test(refineText) &&
        /低于均值70%的天数/.test(refineText) &&
        /采购天数/.test(refineText) &&
        /成交历史截至/.test(refineText),
      refineText.slice(refineText.indexOf('余料盈余明细'), refineText.indexOf('余料盈余明细') + 120),
    );
    check(
      '提炼方案页有余料消化推荐入口',
      /余料消化推荐/.test(refineText) && [...document.querySelectorAll('#pane-refine .surplus-recommend button')].some((b) => /分析可消耗余料的成品/.test(text(b))),
      text(document.querySelector('#pane-refine .surplus-recommend'))?.slice(0, 100),
    );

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

    // 5b) 折叠 / 展开时表格滚动位置保持，不跳回顶部
    document.querySelector('#pane-tree .table-wrap').scrollTop = 300;
    const foldRow = [...document.querySelectorAll('#pane-tree tbody tr:not(.is-root)')].find((tr) => tr.querySelector('.twist[aria-expanded="true"]'));
    const foldName = text(foldRow?.querySelector('.zh'));
    const rowsBeforeFold = document.querySelectorAll('#pane-tree tbody tr').length;
    foldRow?.querySelector('.twist').click();
    await sleep(300);
    check('折叠后表格不跳回顶部', Math.abs(document.querySelector('#pane-tree .table-wrap').scrollTop - 300) <= 2 && document.querySelectorAll('#pane-tree tbody tr').length < rowsBeforeFold, `scrollTop=${document.querySelector('#pane-tree .table-wrap').scrollTop}`);
    const foldedRow = [...document.querySelectorAll('#pane-tree tbody tr')].find((tr) => text(tr.querySelector('.zh')) === foldName);
    foldedRow?.querySelector('.twist').click();
    await sleep(300);
    check('展开后表格仍不跳回顶部', Math.abs(document.querySelector('#pane-tree .table-wrap').scrollTop - 300) <= 2 && document.querySelectorAll('#pane-tree tbody tr').length === rowsBeforeFold, `scrollTop=${document.querySelector('#pane-tree .table-wrap').scrollTop}`);

    // 5c) 整页滚动（模拟窄屏布局：.table-wrap 不限高）时折叠 / 展开同样不漂移
    const narrowStyle = document.createElement('style');
    narrowStyle.textContent = '.table-wrap { max-height: none !important; }';
    document.head.append(narrowStyle);
    window.scrollTo(0, 1600);
    await sleep(100);
    const pageRows = () => [...document.querySelectorAll('#pane-tree tbody tr')];
    const pageFoldRow = pageRows().find((tr) => {
      const top = tr.getBoundingClientRect().top;
      return tr.querySelector('.twist[aria-expanded="true"]') && top > 40 && top < window.innerHeight - 80;
    });
    const pageFoldIndex = pageRows().indexOf(pageFoldRow);
    const pageFoldName = text(pageFoldRow?.querySelector('.zh'));
    const pageFoldTop = pageFoldRow?.getBoundingClientRect().top;
    const pageFoldY = window.scrollY;
    pageFoldRow?.querySelector('.twist')?.click();
    await sleep(300);
    const pageFolded = pageRows()[pageFoldIndex];
    check(
      '整页滚动时折叠后不漂移',
      pageFoldRow != null && Math.abs(window.scrollY - pageFoldY) <= 2 && text(pageFolded?.querySelector('.zh')) === pageFoldName && Math.abs(pageFolded.getBoundingClientRect().top - pageFoldTop) <= 2,
      `y ${pageFoldY}→${window.scrollY}, top ${pageFoldTop}→${pageFolded?.getBoundingClientRect().top}`,
    );
    pageFolded?.querySelector('.twist')?.click();
    await sleep(300);
    const pageExpanded = pageRows()[pageFoldIndex];
    check(
      '整页滚动时展开后不漂移',
      Math.abs(window.scrollY - pageFoldY) <= 2 && text(pageExpanded?.querySelector('.zh')) === pageFoldName && Math.abs(pageExpanded.getBoundingClientRect().top - pageFoldTop) <= 2,
      `y ${pageFoldY}→${window.scrollY}, top ${pageFoldTop}→${pageExpanded?.getBoundingClientRect().top}`,
    );
    narrowStyle.remove();
    window.scrollTo(0, 0);
    await sleep(100);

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
    const stageBoxes = [...document.querySelectorAll('#pane-schedule .char-stages input[type="checkbox"]')];
    check(
      '角色卡可以勾选负责的制造阶段（默认全选 6 个阶段）',
      stageBoxes.length === 6 && stageBoxes.every((box) => box.checked) && /负责阶段（未勾选的阶段不会派给该角色）/.test(text(document.querySelector('#pane-schedule .char-stages'))),
      `${stageBoxes.length} 个复选框，勾选 ${stageBoxes.filter((box) => box.checked).length} 个`,
    );
    check('时间轴有任务条和刻度', document.querySelectorAll('#pane-schedule .gbar').length > 3 && document.querySelectorAll('#pane-schedule .gantt-tick').length >= 2, `${document.querySelectorAll('#pane-schedule .gbar').length} 个任务条`);
    check('图例列出三类任务', document.querySelectorAll('#pane-schedule .legend-item').length === 3, '');
    check('有每个角色的任务清单', /任务安排（\d+ 项/.test(text(document.querySelector('#pane-schedule .task-list summary'))), text(document.querySelector('#pane-schedule .task-list summary')));
    const splitButton = (label) => [...document.querySelectorAll('#pane-schedule .segmented button')].find((b) => b.textContent === label);
    const bars = () => document.querySelectorAll('#pane-schedule .gbar').length;
    const defaultBars = bars();
    const t1Runs = [...document.querySelectorAll('#pane-schedule .task-list tbody tr')]
      .filter((row) => /地精灵 I/.test(text(row)) && !/地精灵 II/.test(text(row)) && /制造/.test(text(row)) && !/蓝图拷贝|发明/.test(text(row)))
      .map((row) => text(row.querySelector('td:nth-child(6)')).replace(/,/g, ''));
    check(
      '默认“不拆分”模式下制造任务按批次拆成整数 run（订单超过一个周期会自动分批）',
      splitButton('不拆分（默认）')?.classList.contains('is-active') &&
        t1Runs.length >= 1 &&
        t1Runs.every((runs) => Number.isInteger(Number(runs)) && Number(runs) > 0) &&
        t1Runs.reduce((sum, runs) => sum + Number(runs), 0) === 1001 &&
        /第 \d+\/\d+ 批/.test(text(document.querySelector('#pane-schedule .task-list'))),
      `${t1Runs.join(' + ')} = ${t1Runs.reduce((sum, runs) => sum + Number(runs), 0)}`,
    );
    const inventionRuns = [...document.querySelectorAll('#pane-schedule .task-list tbody tr')]
      .filter((row) => /发明/.test(text(row)))
      .map((row) => text(row.querySelector('td:nth-child(6)')));
    check(
      '发明按整数 run 成批显示，不再拆成一次一个碎片',
      inventionRuns.length > 0 && inventionRuns.length <= 40 && inventionRuns.every((runs) => Number(runs) > 1),
      inventionRuns.join(', '),
    );
    const cycleButton = (label) => [...document.querySelectorAll('#pane-schedule .cycle-controls .segmented button')].find((b) => b.textContent === label);
    check('有安排周期控制（1 / 3 / 7 天，默认 1 天）', cycleButton('1 天')?.classList.contains('is-active') && !!document.querySelector('#pane-schedule .cycle-controls input'), '');
    cycleButton('3 天').click();
    await sleep(700);
    check(
      '切换为 3 天周期后重新排程并显示周期带',
      /当前：3 天/.test(text($('pane-schedule'))) && document.querySelectorAll('#pane-schedule .gantt-cycle').length > 0 && /第 1 周期/.test(text(document.querySelector('#pane-schedule .gantt-cycles'))),
      `${makespan()} / ${document.querySelectorAll('#pane-schedule .gantt-cycle').length} 个周期块`,
    );
    cycleButton('1 天').click();
    await sleep(700);
    check('切回 1 天周期后完成用时恢复', makespan() === oneCharacter, `${makespan()} / ${oneCharacter}`);
    splitButton('允许并行拆分').click();
    await sleep(700);
    check(
      '允许并行拆分开关可切换，周期批次下排程正常',
      splitButton('允许并行拆分')?.classList.contains('is-active') && bars() > 0 && toMinutes(makespan()) > 0,
      `${defaultBars} → ${bars()} 条, ${makespan()}`,
    );
    splitButton('不拆分（默认）').click();
    await sleep(700);
    check('切回不拆分后排程正常', splitButton('不拆分（默认）')?.classList.contains('is-active') && bars() > 0, `${bars()} 条`);

    // 6c-2) 角色编辑先成为草稿，点“确认并生成任务安排”后才重算
    const applyBtn = () => [...document.querySelectorAll('#pane-schedule button')].find((b) => b.textContent === '确认并生成任务安排');
    const discardBtn = () => [...document.querySelectorAll('#pane-schedule button')].find((b) => b.textContent === '放弃修改');
    const localChars = () => JSON.parse(localStorage.getItem('eve-indy.characters.v1') ?? '[]');
    check('没有修改时确认按钮不可用', applyBtn()?.disabled === true && discardBtn()?.disabled === true, '');

    // 添加角色：卡片立即出现，但排程与本地保存都要等确认
    const globalCharsBeforeAdd = localChars().length;
    ;[...document.querySelectorAll('#pane-schedule button')].find((b) => b.textContent.includes('添加角色')).click();
    await sleep(300);
    check(
      '添加角色先进入草稿：出现第二张角色卡、提示未应用、但不重算',
      document.querySelectorAll('#pane-schedule .char-card').length === 2 &&
        /未应用的修改/.test(text(document.querySelector('#pane-schedule .char-apply-bar'))) &&
        applyBtn()?.disabled === false &&
        makespan() === oneCharacter &&
        localChars().length === globalCharsBeforeAdd,
      `cards=2? ${document.querySelectorAll('#pane-schedule .char-card').length}, makespan=${makespan()}, saved=${localChars().length}`,
    );
    // 草稿未确认时切并行拆分也不会用上草稿里的第二个角色
    splitButton('允许并行拆分').click();
    await sleep(500);
    splitButton('不拆分（默认）').click();
    await sleep(500);

    // 点确认后才保存并重新生成终版安排
    applyBtn().click();
    await sleep(700);
    check(
      '点击“确认并生成任务安排”后保存角色并清掉草稿提示',
      !/未应用的修改/.test(text(document.querySelector('#pane-schedule .char-apply-bar'))) &&
        applyBtn()?.disabled === true &&
        localChars().length === globalCharsBeforeAdd + 1,
      `saved=${localChars().length}, btnDisabled=${applyBtn()?.disabled}`,
    );
    // 走“放弃修改”：把第一个角色的“批量生产学”降到 0 级后放弃，卡片恢复原值
    const draftBaseMakespan = makespan();
    const gbarBefore = document.querySelector('#pane-schedule .gbar');
    const taskRowBefore = document.querySelector('#pane-schedule .task-list tbody tr');
    const production = document.querySelector('#pane-schedule .char-skill select[aria-label="批量生产学"]');
    production.value = '0';
    production.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(300);
    check(
      '改技能先进入草稿：卡片立即显示任务槽减少，但不重算也不保存',
      /制造槽 1 ·/.test(text(document.querySelector('#pane-schedule .char-head'))) &&
        /未应用的修改/.test(text(document.querySelector('#pane-schedule .char-apply-bar'))) &&
        makespan() === draftBaseMakespan &&
        localChars()[0].skills.massProduction === 5,
      text(document.querySelector('#pane-schedule .char-head')),
    );
    check(
      '改技能只更新角色编辑区，不重建时间轴与任务清单（不卡顿）',
      gbarBefore?.isConnected && document.querySelector('#pane-schedule .gbar') === gbarBefore && taskRowBefore?.isConnected && document.querySelector('#pane-schedule .task-list tbody tr') === taskRowBefore,
      `gbar connected=${gbarBefore?.isConnected}, taskRow connected=${taskRowBefore?.isConnected}`,
    );
    const advSelect = document.querySelector('#pane-schedule .char-skill select[aria-label="高级量产技术"]');
    check(
      '降低基础技能后，依附的高级技能自动归零并禁用',
      advSelect?.disabled === true && advSelect.value === '0' && document.querySelector('#pane-schedule .char-skill.is-locked') != null,
      `disabled=${advSelect?.disabled}, value=${advSelect?.value}`,
    );
    discardBtn().click();
    await sleep(300);
    check(
      '放弃修改后恢复已确认的技能与任务槽',
      document.querySelector('#pane-schedule .char-skill select[aria-label="批量生产学"]')?.value === '5' &&
        /制造槽 11 ·/.test(text(document.querySelector('#pane-schedule .char-head'))) &&
        document.querySelector('#pane-schedule .char-skill select[aria-label="高级量产技术"]')?.disabled === false &&
        document.querySelector('#pane-schedule .char-skill select[aria-label="高级量产技术"]')?.value === '5' &&
        applyBtn()?.disabled === true,
      text(document.querySelector('#pane-schedule .char-head')),
    );

    // 再改技能并确认，然后确认后开启并行拆分：两个角色参与并行，用时变短
    const production2 = document.querySelector('#pane-schedule .char-skill select[aria-label="批量生产学"]');
    production2.value = '0';
    production2.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(200);
    applyBtn().click();
    await sleep(800);
    check(
      '确认技能修改后保存任务槽并重算',
      /制造槽 1 ·/.test(text(document.querySelector('#pane-schedule .char-head'))) && localChars()[0].skills.massProduction === 0,
      text(document.querySelector('#pane-schedule .char-head')),
    );
    // 恢复技能为 5 并确认
    const production3 = document.querySelector('#pane-schedule .char-skill select[aria-label="批量生产学"]');
    production3.value = '5';
    production3.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(200);
    applyBtn().click();
    await sleep(800);
    splitButton('允许并行拆分').click();
    await sleep(700);
    check('两个角色 + 允许并行拆分后重新排程正常', toMinutes(makespan()) > 0 && document.querySelectorAll('#pane-schedule .gbar').length > 0, `${oneCharacter} → ${makespan()}`);
    splitButton('不拆分（默认）').click();
    await sleep(700);

    // 删除第二个角色也要确认后才生效
    ;[...document.querySelectorAll('#pane-schedule .char-card')][1].querySelector('.char-actions button:last-child').click();
    await sleep(300);
    check('删除角色先进入草稿', document.querySelectorAll('#pane-schedule .char-card').length === 1 && localChars().length === globalCharsBeforeAdd + 1 && applyBtn()?.disabled === false, `cards=${document.querySelectorAll('#pane-schedule .char-card').length}, saved=${localChars().length}`);
    applyBtn().click();
    await sleep(700);
    check('确认后角色只移出方案，全局角色名单仍保留', document.querySelectorAll('#pane-schedule .char-card').length === 1 && localChars().length === globalCharsBeforeAdd + 1, `saved=${localChars().length}`);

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
  // 8) 方案管理：保存、另存为、切换、重命名、导出、导入、删除
  try {
    const planBar = () => $('plan-bar');
    const planButton = (label) => [...planBar().querySelectorAll('button')].find((b) => b.textContent === label);
    const confirmPlanEdit = async (value) => {
      const input = $('plan-name-input');
      input.value = value;
      [...planBar().querySelectorAll('button')].find((b) => b.textContent === '确定').click();
      await sleep(250);
    };
    const readPlans = () => JSON.parse(localStorage.getItem('eve-indy.plans.v1') ?? 'null');

    planButton('保存为方案').click();
    await sleep(120);
    check('保存为方案时出现名称输入框', !!$('plan-name-input') && $('plan-name-input').value.length > 0, $('plan-name-input')?.value);
    await confirmPlanEdit('方案 A');
    const storeA = readPlans();
    const planA = storeA?.plans?.find((p) => p.name === '方案 A');
    check('方案已保存到本地', !!planA && storeA.activeId === planA.id && planA.data.products[0]?.qty === 1000 && planA.data.settings.mode === 'auto', `${storeA?.plans?.map((p) => p.name).join(' | ')} / active=${storeA?.activeId}`);
    check('方案下拉框选中新方案', $('plan-select').value === planA?.id && $('plan-select').selectedOptions[0]?.textContent === '方案 A', $('plan-select').selectedOptions[0]?.textContent);

    // 另存为方案 B（当前状态是方案 A 的一份拷贝），再在方案 B 上改数量与设置：只影响 B，A 保持原样
    planButton('另存为').click();
    await sleep(120);
    await confirmPlanEdit('方案 B');
    const storeB = readPlans();
    const planB = storeB?.plans?.find((p) => p.name === '方案 B');
    check('另存为第二个方案', storeB?.plans?.length === 2 && planB?.data.products[0]?.qty === 1000 && storeB.activeId === planB.id, storeB?.plans?.map((p) => `${p.name}:${p.data.products[0]?.qty}`).join(' | '));

    const qtyInput2 = document.querySelector('#plan .plan-row input[type="number"]');
    qtyInput2.value = '5';
    qtyInput2.dispatchEvent(new Event('input', { bubbles: true }));
    qtyInput2.closest('.plan-row').querySelector('.plan-apply').click();
    [...document.querySelectorAll('#settings .segmented button')].find((b) => b.textContent === '购买中间品').click();
    await sleep(700);
    const storeEdited = readPlans();
    const editedA = storeEdited.plans.find((p) => p.id === planA.id);
    const editedB = storeEdited.plans.find((p) => p.id === planB.id);
    check('改动自动保存到当前方案 B，不影响方案 A', editedB.data.products[0]?.qty === 5 && editedB.data.settings.mode === 'buy' && editedA.data.products[0]?.qty === 1000 && editedA.data.settings.mode === 'auto', `A:${editedA.data.products[0]?.qty}/${editedA.data.settings.mode} B:${editedB.data.products[0]?.qty}/${editedB.data.settings.mode}`);

    // 切回方案 A
    $('plan-select').value = planA.id;
    $('plan-select').dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(1000);
    check('切换方案后恢复数量与设置', document.querySelector('#plan .plan-row input[type="number"]')?.value === '1000' && /mode=auto/.test(location.hash) && $('plan-select').value === planA.id, `${document.querySelector('#plan .plan-row input[type="number"]')?.value} / ${location.hash}`);
    check('切换方案后重算结果正常', /地精灵 II/.test($('search').value) && !!document.querySelector('#summary .tile-hero .tile-value'), $('search').value);

    // 重命名
    planButton('重命名').click();
    await sleep(120);
    check('重命名时输入框预填当前名称', $('plan-name-input')?.value === '方案 A', $('plan-name-input')?.value);
    await confirmPlanEdit('方案 A 改名');
    check('重命名方案', [...$('plan-select').options].some((o) => o.textContent === '方案 A 改名'), [...$('plan-select').options].map((o) => o.textContent).join(' | '));

    // 导出（拦截下载）
    const originalCreate = URL.createObjectURL;
    const originalClick = HTMLAnchorElement.prototype.click;
    let exportedBlob = null;
    let exportedName = '';
    URL.createObjectURL = (blob) => {
      exportedBlob = blob;
      return 'blob:mock';
    };
    HTMLAnchorElement.prototype.click = function () {
      exportedName = this.download;
    };
    planButton('导出').click();
    await sleep(120);
    URL.createObjectURL = originalCreate;
    HTMLAnchorElement.prototype.click = originalClick;
    const exportedText = exportedBlob ? await exportedBlob.text() : '';
    check('导出方案为 JSON 文件', /"format": "eve-indy-plan"/.test(exportedText) && /方案 A 改名/.test(exportedText) && /\.json$/.test(exportedName), `${exportedName} / ${exportedText.slice(0, 50)}`);

    // 导入：把方案 B 的数据作为文件导入
    const latestB = readPlans().plans.find((p) => p.id === planB.id);
    const importText = JSON.stringify({ format: 'eve-indy-plan', version: 1, name: '导入方案', data: latestB.data });
    const fileInput = planBar().querySelector('input[type="file"]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([importText], 'plan.json', { type: 'application/json' }));
    fileInput.files = transfer.files;
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(1200);
    const storeC = readPlans();
    const imported = storeC?.plans?.find((p) => p.name === '导入方案');
    check('导入方案并切换到它', !!imported && storeC.activeId === imported.id && $('plan-select').selectedOptions[0]?.textContent === '导入方案', storeC?.plans?.map((p) => p.name).join(' | '));
    check('导入的方案内容生效', document.querySelector('#plan .plan-row input[type="number"]')?.value === '5', document.querySelector('#plan .plan-row input[type="number"]')?.value);

    // 删除活动方案
    planButton('删除').click();
    await sleep(250);
    const storeD = readPlans();
    check('删除方案后回到未保存状态', storeD.activeId === null && !storeD.plans.some((p) => p.name === '导入方案') && $('plan-select').value === '' && planButton('删除').disabled, `${storeD.plans.map((p) => p.name).join(' | ')} / active=${storeD.activeId}`);
  } catch (err) {
    log.push({ name: '方案管理操作抛出异常', ok: false, detail: `${err?.stack ?? err}`.slice(0, 400) });
  }
  // 9) 热门成品排行榜面板
  try {
    const hotRows = () => [...document.querySelectorAll('#hot-panel .hot-table tbody tr:not(.hot-group)')];
    const hotGroups = () => [...document.querySelectorAll('#hot-panel .hot-table tbody tr.hot-group')].map((row) => text(row));
    const hotRowTexts = () => hotRows().map((row) => text(row));
    $('hot-btn').click();
    await sleep(300);
    check('点“热门成品”打开面板，默认“每类前 10”视图', !$('hot-panel').hidden && hotRows().length === 4 && hotGroups().length === 3, `${hotRows().length} 行 / ${hotGroups().length} 组`);
    check('默认分组按组内第 1 名排序：装备在前、舰船在后', /装备 · 前 \d+ 名/.test(hotGroups()[0] ?? '') && /舰船 · 前 \d+ 名/.test(hotGroups().at(-1) ?? ''), hotGroups().join(' | '));
    check('舰船类出现在榜单里', hotRowTexts().some((t) => /Rifter/.test(t ?? '')), hotRowTexts().filter((t) => /Rifter/.test(t ?? ''))[0]?.slice(0, 80));
    check('默认按近 7 天日均销量排序', /Abatis/.test(text(hotRows()[0])), hotRowTexts()[0]?.slice(0, 60));
    check('面板显示口径说明与买单量列', /The Forge.*Jita.*买单量已剔除价格异常/.test(text(document.querySelector('#hot-panel .hot-head'))) && /站内买单量/.test(text(document.querySelector('#hot-panel thead'))), text(document.querySelector('#hot-panel thead'))?.slice(0, 100));
    check(
      '面板显示拉取时间与“同步数据”按钮',
      /拉取时间：\d{4}\/\d{1,2}\/\d{1,2}/.test(text(document.querySelector('#hot-panel'))) &&
        [...document.querySelectorAll('#hot-panel .hot-head-actions button')].some((b) => b.textContent === '同步数据' && !b.disabled),
      text(document.querySelector('#hot-panel .hot-meta')),
    );
    // 面板宽度跟着列表走：整张表不该出现横向滚动条。测试数据里的名称都不长，所以把「物品」列人为撑宽来验证面板会跟着变宽
    {
      const dialogWidth = () => Math.round(document.querySelector('#hot-panel .hot-dialog').getBoundingClientRect().width);
      const wrap = () => document.querySelector('#hot-panel .hot-table-wrap');
      const fits = () => wrap().scrollWidth <= wrap().clientWidth + 1;
      const nameHeader = document.querySelector('#hot-panel thead th:nth-child(2)');
      const before = dialogWidth();
      check('列表不比面板宽时没有横向滚动条', fits(), `列表可视 ${wrap().clientWidth} / 实际 ${wrap().scrollWidth}`);
      nameHeader.style.minWidth = '700px';
      await sleep(150);
      check(
        '列表比面板宽时面板跟着变宽，仍然没有横向滚动条',
        dialogWidth() > before + 200 && fits(),
        `面板 ${before} → ${dialogWidth()}px，列表可视 ${wrap().clientWidth} / 实际 ${wrap().scrollWidth}`,
      );
      nameHeader.style.minWidth = '';
      await sleep(150);
      check('列表变窄后面板回到最窄 960px', dialogWidth() === before && fits(), `面板 ${dialogWidth()}px`);
    }

    [...document.querySelectorAll('#hot-panel .hot-sort button')].find((b) => b.textContent === '总榜').click();
    await sleep(150);
    check('切到“总榜”后不再分组', hotGroups().length === 0 && hotRows().length === 4, `${hotRows().length} 行 / ${hotGroups().length} 组`);
    check('总榜第一仍是 7 日均最高的物品', /Abatis/.test(text(hotRows()[0])), hotRowTexts()[0]?.slice(0, 60));

    [...document.querySelectorAll('#hot-panel .hot-sort button')].find((b) => b.textContent === '按 30 日均').click();
    await sleep(150);
    check('切换为按 30 日均排序', /Hobgoblin I/.test(text(hotRows()[0])), hotRowTexts()[0]?.slice(0, 60));

    const categorySelect = $('hot-category');
    categorySelect.value = '18';
    categorySelect.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(150);
    check('按类别筛选后只剩无人机', hotRows().length === 2 && hotRows().every((row) => /无人机/.test(text(row))), hotRowTexts().map((t) => t?.slice(0, 20)).join(' | '));

    const techSelect = $('hot-tech');
    techSelect.value = '2';
    techSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(150);
    check('按科技等级筛选只剩 T2', hotRows().length === 1 && /Hobgoblin II/.test(text(hotRows()[0])), hotRowTexts()[0]?.slice(0, 60));

    // 切回“每类前 10”并清空筛选，确认筛选生效于分组视图，再从面板加入成品：
    // 面板保持打开、可以连续添加；已在生产清单里的成品显示为「已加入」
    [...document.querySelectorAll('#hot-panel .hot-sort button')].find((b) => b.textContent === '每类前 10').click();
    await sleep(150);
    check('每类前 10 视图中筛选条件保持生效', hotRows().length === 1 && hotGroups().length === 1 && /无人机/.test(hotGroups()[0] ?? ''), hotRowTexts()[0]?.slice(0, 60));
    $('hot-category').value = '';
    $('hot-category').dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(100);
    $('hot-tech').value = '';
    $('hot-tech').dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(100);
    const addButton = (row) => row?.querySelector('button');
    const addedIds = () => hotRows().filter((row) => addButton(row)?.disabled === true).map((row) => addButton(row)?.dataset.hotId);
    const planIds = () => [...document.querySelectorAll('#plan .plan-row')].map((row) => String(row.dataset.productId));
    const idsInPlan = () => hotRows().map((row) => addButton(row)?.dataset.hotId).filter((id) => planIds().includes(id));
    const droneRow = (zh) => hotRows().find((row) => new RegExp(`${zh}(?!I)`).test(text(row)));
    const droneI = () => droneRow('地精灵 I');
    const droneII = () => droneRow('地精灵 II');
    const notice = () => text(document.querySelector('#hot-panel .hot-notice'));
    check('已在生产清单里的成品（地精灵 II）显示为「已加入」且不可重复添加', /已加入/.test(text(addButton(droneII()))) && addButton(droneII())?.disabled === true, text(addButton(droneII())));
    check('面板里标为「已加入」的成品与生产清单一致', addedIds().join() === idsInPlan().join(), `面板 ${addedIds().join()} / 清单 ${planIds().join()}`);

    addButton(droneI())?.click();
    await sleep(900);
    check(
      '点“加入清单”把物品加进生产清单，面板保持打开',
      !$('hot-panel').hidden && /2454/.test(location.hash) && [...document.querySelectorAll('#plan .plan-name')].some((b) => /地精灵 I/.test(text(b))) && notice() === '已加入 地精灵 I（本次共 1 个）',
      `${location.hash} / ${[...document.querySelectorAll('#plan .plan-name')].map((b) => text(b)).join(' | ')} / 提示：${notice()}`,
    );
    check('加入后这一行的按钮变为「已加入」', /已加入/.test(text(addButton(droneI()))) && addButton(droneI())?.disabled === true, text(addButton(droneI())));

    // 面板开着时清单在别处变了（这里模拟移除地精灵 II）：对应行要恢复成「加入清单」
    ;[...document.querySelectorAll('#plan .plan-row')].find((row) => row.dataset.productId === '2456')?.querySelector('.plan-remove')?.click();
    await sleep(600);
    check('清单在面板打开期间变化后，按钮状态跟着更新', !planIds().includes('2456') && addButton(droneII())?.disabled === false && /加入清单/.test(text(addButton(droneII()))), `清单 ${planIds().join()} / ${text(addButton(droneII()))}`);
    addButton(droneII())?.click();
    await sleep(900);
    check('不关闭面板继续加入第二个成品', !$('hot-panel').hidden && planIds().includes('2454') && planIds().includes('2456') && addedIds().join() === idsInPlan().join() && notice() === '已加入 地精灵 II（本次共 2 个）', `${location.hash} / 清单 ${planIds().join()} / 面板 ${addedIds().join()} / 提示：${notice()}`);

    ;[...document.querySelectorAll('#hot-panel .hot-head-actions button')].find((b) => b.textContent === '关闭')?.click();
    await sleep(150);
    check('点“关闭”收起面板', $('hot-panel').hidden, '');

    $('hot-btn').click();
    await sleep(200);
    check('再次打开面板直接使用已加载的数据', !$('hot-panel').hidden && hotRows().length === 4 && hotGroups().length === 3, `${hotRows().length} 行 / ${hotGroups().length} 组`);
    check('重新打开后仍标出已在清单里的两个成品，上一次的提示已清空', addedIds().join() === '2454,2456' && notice() === '', `${addedIds().join()} / 提示：${notice()}`);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(150);
    check('按 Esc 关闭面板', $('hot-panel').hidden, '');
  } catch (err) {
    log.push({ name: '热门成品操作抛出异常', ok: false, detail: `${err?.stack ?? err}`.slice(0, 400) });
  }
  // 10) 清空生产清单
  try {
    const clearBtn = document.querySelector('#plan .plan-clear');
    check('生产清单有清空按钮', !!clearBtn && clearBtn.disabled === false, text(clearBtn));
    clearBtn.click();
    await sleep(400);
    check(
      '清空后生产清单为空并提示、按钮禁用、地址栏清空',
      document.querySelectorAll('#plan .plan-row').length === 0 &&
        /生产清单为空/.test(text($('plan'))) &&
        document.querySelector('#plan .plan-clear')?.disabled === true &&
        !/#p=/.test(location.hash),
      `${document.querySelectorAll('#plan .plan-row').length} 行 / ${location.hash} / ${text($('plan'))?.slice(0, 60)}`,
    );
    check(
      '清空后汇总清空、当前面板显示空提示',
      $('summary').children.length === 0 && /生产清单为空/.test(text(document.querySelector('.pane:not([hidden])'))),
      `summary children=${$('summary').children.length} / ${text(document.querySelector('.pane:not([hidden])'))?.slice(0, 40)}`,
    );
    // 清空后还能继续搜索添加成品并恢复计算
    $('search').value = 'hobgoblin ii';
    $('search').dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(500);
    $('search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await sleep(800);
    check(
      '清空后可重新添加成品并恢复计算',
      document.querySelectorAll('#plan .plan-row').length === 1 && /2456/.test(location.hash) && !!document.querySelector('#summary .tile-hero .tile-value'),
      `${location.hash} / ${text(document.querySelector('#plan .plan-name'))}`,
    );
  } catch (err) {
    log.push({ name: '清空生产清单操作抛出异常', ok: false, detail: `${err?.stack ?? err}`.slice(0, 400) });
  }
  // 行星规划从全局角色名单选择添加，不再要求手动输入新角色
  try {
    await clickTab('行星产物');
    check('行星规划提供从全局角色添加的选择框和移出按钮', !!document.querySelector('#pane-planetary .planetary-global-select') && [...document.querySelectorAll('#pane-planetary button')].some((b) => text(b) === '移出行星规划'), text(document.querySelector('#pane-planetary .planetary-add')));
    check('超过 12 个全局角色时，12 个 ESI 角色仍全部可选', document.querySelectorAll('#pane-planetary .planetary-global-select option').length >= 12, document.querySelectorAll('#pane-planetary .planetary-global-select option').length);
  } catch (err) {
    log.push({ name: '检查行星规划全局角色选择抛出异常', ok: false, detail: `${err?.stack ?? err}`.slice(0, 400) });
  }
  // ESI 角色与库存：不自动同步，点按钮才请求
  try {
    $('esi-btn').click();
    await sleep(400);
    check('角色与库存从顶部按钮打开面板，不占任务安排等页签', ![...document.querySelectorAll('.tab')].some((tab) => text(tab) === '角色与库存') && !$('esi-panel').hidden && /角色与库存/.test(text($('esi-panel'))) && !!document.querySelector('#esi-panel .esi-character') && window.__esiSyncCalls === 0, `syncCalls=${window.__esiSyncCalls}`);
    let releaseSync;
    window.__esiSyncGate = new Promise((resolve) => { releaseSync = resolve; });
    [...document.querySelectorAll('#esi-panel button')].find((b) => text(b) === '手动同步').click();
    await sleep(80);
    const syncButtons = [...document.querySelectorAll('#esi-panel .esi-character-head button')].filter((b) => /手动同步|同步中/.test(text(b)));
    check('同步一个角色时只禁用该角色的按钮，其他角色仍可点击', syncButtons.length > 1 && syncButtons[0].disabled && text(syncButtons[0]) === '同步中…' && !syncButtons[1].disabled, syncButtons.slice(0, 2).map((b) => `${text(b)}:${b.disabled}`).join(' | '));
    window.__esiSyncGate = null;
    releaseSync();
    await sleep(600);
    const invText = text($('esi-panel'));
    check('手动同步后才请求，并显示技能、资产、上次同步时间和已同步状态', window.__esiSyncCalls === 1 && /已同步技能/.test(invText) && /1 种物品类型/.test(invText) && /上次同步：/.test(invText), `syncCalls=${window.__esiSyncCalls}`);
    check('库存表按清单外购物料显示已有、缺少和多余数量', [...document.querySelectorAll('#esi-panel th')].some((th) => text(th) === '缺少数量') && /不改变成本与利润计算/.test(invText), invText.slice(-120));
    check('角色与库存显示全部库存总览和所需蓝图', /全部库存总览/.test(invText) && !!document.querySelector('#esi-inventory-search') && /所需蓝图/.test(invText), invText.slice(0, 160));
    const bpSection = [...document.querySelectorAll('#esi-panel .group')].find((group) => [...group.querySelectorAll('h3')].some((h) => /^所需蓝图/.test(text(h))));
    check('所需蓝图按类别分组，发明蓝图标明无原图并合并同位置拷贝图数量', /发明蓝图（拷贝图，无原图）/.test(invText) && /地精灵 II 蓝图/.test(invText) && /剩余 10 runs × 2/.test(invText) && /吉他 IV - 海军集会所/.test(invText), text(bpSection).slice(-160));
    check('方案栏不再放所需蓝图', !/所需蓝图/.test(text($('plan-bar'))), text($('plan-bar')).slice(-120));
    check('所需蓝图与中间产物区块同级，且不再整体折叠', !!bpSection && !/中间产物与已有资产/.test(text(bpSection)) && !bpSection.querySelector('.esi-blueprint-fold') && !!bpSection.querySelector('h3'), text(bpSection)?.slice(0, 80));
    const bpGroup = [...document.querySelectorAll('#esi-panel .esi-inventory-group')].find((group) => /发明蓝图/.test(text(group.querySelector('summary'))));
    const bpGroupSummary = bpGroup?.querySelector('summary');
    if (bpGroup && bpGroupSummary && bpGroup.open) {
      bpGroupSummary.click();
      await sleep(60);
      const closed = !bpGroup.open;
      bpGroupSummary.click();
      await sleep(60);
      check('蓝图类别与其它二级分类一样是带框可折叠卡片', closed && bpGroup.open && bpGroup.classList.contains('esi-inventory-group'), `closed=${closed} open=${bpGroup.open}`);
    } else {
      check('蓝图类别与其它二级分类一样是带框可折叠卡片', false, '未找到带框的蓝图类别');
    }
    check('角色与库存新增中间产物区块（有自制中间产物时显示已有和待制造列）', /中间产物与已有资产/.test(text($('esi-panel'))) && (/当前生产清单没有自制的中间产物/.test(text($('esi-panel'))) || [...document.querySelectorAll('#esi-panel th')].some((th) => text(th) === '待制造')), text($('esi-panel')).slice(-200));
    const foldSummaries = [...document.querySelectorAll('#esi-panel .esi-fold-summary')].map((el) => text(el));
    check('已关联角色整体可折叠，外购物料按矿物 / 月矿 / 冰矿 / 发明材料等分类且各自可折叠，不显示行星材料', !!document.querySelector('#esi-panel .esi-role-fold') && document.querySelectorAll('#esi-panel .esi-inventory-group').length > 0 && foldSummaries.some((name) => /^(矿物|月矿|冰矿|发明材料)/.test(name)) && !foldSummaries.some((name) => /^行星材料/.test(name)), foldSummaries.join(' | '));
    const allSummaries = [...document.querySelectorAll('#esi-panel details > summary')];
    check('角色与库存里各级折叠使用统一样式', allSummaries.length > 0 && allSummaries.every((summary) => summary.classList.contains('esi-fold-summary')), `${allSummaries.length} 个折叠标题`);
    const ownedLink = document.querySelector('#esi-panel .esi-owned-link');
    ownedLink.click();
    await sleep(200);
    const ownedDetail = text(document.querySelector('#esi-panel .esi-owned-detail'));
    check('点击已有数量显示角色和位置明细', !!ownedDetail && /ESI角色/.test(ownedDetail) && /吉他 IV - 海军集会所/.test(ownedDetail), ownedDetail);
    [...document.querySelectorAll('#esi-panel button')].find((b) => text(b) === '关闭').click();
    await sleep(200);
    await clickTab('物料缺口');
    const needsText = text($('pane-materials'));
    check('物料缺口汇总已同步角色的资产并显示仍需数量', /已汇总 [1-9]\d* 个角色的资产快照/.test(needsText) && /仍需(制造|获取)/.test(needsText), needsText.slice(0, 120));
    await clickTab('行星产物');
    await sleep(400);
    const globalSelect = document.querySelector('#pane-planetary .planetary-global-select');
    globalSelect.value = [...globalSelect.options].find((o) => /ESI角色/.test(text(o))).value;
    [...document.querySelectorAll('#pane-planetary .planetary-add button')].find((b) => text(b) === '＋ 从全局角色添加').click();
    await sleep(400);
    const esiCard = [...document.querySelectorAll('#pane-planetary .planetary-card')].find((card) => /ESI角色/.test(text(card.querySelector('.char-name'))));
    const esiSlots = esiCard ? [...esiCard.querySelectorAll('.planetary-slot')] : [];
    const colonySlots = esiSlots.filter((slot) => slot.classList.contains('planetary-slot-colony'));
    const colonySystems = colonySlots.map((slot) => text(slot.querySelector('.planetary-colony-system')));
    check('同步的真实殖民地覆盖行星规划，跨星系的两个槽位分别显示各自星系', colonySystems.length === 2 && /吉他/.test(colonySystems[0]) && /佩里/.test(colonySystems[1]), colonySystems.join(' | '));
    check('行星殖民地产物与等级显示在槽位上', !!esiCard && /殖民地等级 4/.test(text(esiCard)) && /水基液体/.test(text(esiCard)), text(esiCard)?.slice(-160));
    check(
      'ESI 角色游戏内已安排的产线只读：殖民地槽位没有星系 / 星球 / 层级 / 产物控件，只显示同步到的星球和产物',
      colonySlots.length === 2 &&
        colonySlots.every((slot) => slot.querySelectorAll('input, select, button').length === 0 && /游戏内已安排/.test(text(slot))) &&
        /Jita I（温和行星）/.test(text(colonySlots[0])) &&
        /水（Water）/.test(text(colonySlots[0])) &&
        /Perim I（贫瘠行星）/.test(text(colonySlots[1])) &&
        /核能燃料（Enriched Uranium）/.test(text(colonySlots[1])) &&
        /不能在这里调整/.test(text(esiCard)),
      colonySlots.map((slot) => text(slot)).join(' | '),
    );
    check(
      'ESI 角色还没在游戏里安排的槽位仍然可以手动选星系',
      esiSlots.length === 4 && esiSlots.slice(2).every((slot) => !!slot.querySelector('.planetary-system-input') && !slot.classList.contains('planetary-slot-colony')),
      esiSlots.map((slot) => text(slot.querySelector('.planetary-slot-head'))).join(' | '),
    );
    const manualCard = [...document.querySelectorAll('#pane-planetary .planetary-card')].find((card) => !/ESI角色/.test(text(card.querySelector('.char-name'))));
    check(
      '手动角色的行星规划没有只读殖民地，星系 / 星球 / 产物控件照常',
      !!manualCard && !manualCard.querySelector('.planetary-slot-colony') && manualCard.querySelectorAll('.planetary-slot select').length >= 6 && !/游戏内已安排/.test(text(manualCard)),
      manualCard ? `${manualCard.querySelectorAll('.planetary-slot select').length} 个下拉框` : '没有手动角色卡片',
    );
    const cardOf = (name) => [...document.querySelectorAll('#pane-planetary .planetary-card')].find((card) => text(card.querySelector('.char-name')) === name);
    cardOf('ESI角色').querySelector('.planetary-fold').click();
    await sleep(250);
    check('ESI 角色卡片折叠后的摘要带游戏内已安排的数量', cardOf('ESI角色').querySelector('.planetary-card-body').hidden && /已折叠 · 2 颗星球（2 个游戏内已安排）/.test(text(cardOf('ESI角色').querySelector('.char-head'))), text(cardOf('ESI角色').querySelector('.char-head')));
    cardOf('ESI角色').querySelector('.planetary-fold').click();
    await sleep(250);
    check('ESI 角色卡片重新展开后只读殖民地和空槽位都在', cardOf('ESI角色').querySelectorAll('.planetary-slot').length === 4 && cardOf('ESI角色').querySelectorAll('.planetary-slot-colony').length === 2 && cardOf('ESI角色').querySelector('.planetary-card-body').hidden === false, '');

    // 按当前规划估算生产时间：全流程自制时需求才落到行星产物上，再和规划里的星球对起来
    const modeButton = (label) => [...document.querySelectorAll('#settings .segmented button')].find((b) => text(b) === label);
    const forecastResult = () => document.querySelector('#pane-planetary .planetary-forecast-result');
    const forecastRow = (name) => [...document.querySelectorAll('#pane-planetary .planetary-forecast-group tbody tr')].find((tr) => text(tr.querySelector('.zh')) === name);
    const cellsOf = (row) => (row ? [...row.children].map(text).join(' | ') : '没有这一行');
    check('中间产物按购买时没有自产行星产物，不显示估算区', !forecastResult(), text(forecastResult()));
    modeButton('全流程自制').click();
    await sleep(900);
    const resultText = text(forecastResult());
    check(
      '全流程自制后出现估算区：产不出来的产物被指出来，并给出外购后的总时长',
      /^有 15 种产物无法按当前规划自产，其中 [^。]+ 没有星球在生产。把这些外购后，其余产物 20 分钟做完，\d+月\d+日 \d\d:\d\d 完成$/.test(resultText) && document.querySelectorAll('#pane-planetary .planetary-forecast-group tbody tr').length === 16,
      resultText,
    );
    const waterRow = forecastRow('水');
    check(
      '水由 Jita I 的 2 座工厂生产（合并成一条产线，每小时 80）：需求 26.8，一个周期内按比例折算，约 20 分钟做完',
      !!waterRow && text(waterRow.children[1]) === '26.8' && /1 颗星球 · 共 2 座工厂/.test(text(waterRow.children[2])) && text(waterRow.children[3]) === '80 / 小时' && /^20 分钟/.test(text(waterRow.children[5])) && text(waterRow.children[6]) === '',
      cellsOf(waterRow),
    );
    const planetList = waterRow.querySelector('.planetary-forecast-planets');
    check('“安排的星球”可以展开看每颗星球的产能', /ESI角色 · Jita I（温和行星）：2 座 · 80 \/ 小时$/.test(text(planetList)), text(planetList));
    const uraniumRow = forecastRow('核能燃料');
    check(
      '有星球但缺下级产物的二级产物标为无法自产，并说明缺什么',
      !!uraniumRow && /1 颗星球 · 共 1 座工厂/.test(text(uraniumRow.children[2])) && text(uraniumRow.children[3]) === '5 / 小时' && text(uraniumRow.children[5]) === '无法自产外购所缺后 立即' && text(uraniumRow.children[6]) === '缺少：稀有金属（没有星球生产）、有毒金属（没有星球生产）',
      cellsOf(uraniumRow),
    );
    check('没有星球生产的产物在估算区下面单独提示', /^机器人技术、制导系统、机械元件、消费级电器、水冷CPU、传信器、冷却剂、反应金属、手性结构、稀有金属、有毒金属、等离子体团、电解物、氧 在清单里要自产，但规划里没有星球在生产。/.test(text(document.querySelector('#pane-planetary .planetary-forecast-notes .planetary-warning'))), text(document.querySelector('#pane-planetary .planetary-forecast-notes .planetary-warning')));
    const slotRates = [...cardOf('ESI角色').querySelectorAll('.planetary-slot-rate')].map(text);
    check('规划卡片的槽位下显示估算产量和需求', slotRates.length === 2 && slotRates[0] === '水：约 80 / 小时 · 需求 26.8' && slotRates[1] === '核能燃料：约 5 / 小时 · 需求 0.00683', slotRates.join(' | '));
    const adviceHead = [...document.querySelectorAll('#pane-planetary h2')].find((heading) => text(heading) === '合理安排与当前规划的差异');
    const adviceResult = adviceHead?.closest('.pane-head')?.nextElementSibling;
    check(
      '全流程自制后出现“合理安排与当前规划的差异”：给出调整结论和折叠对照表',
      !!adviceHead && /照此调整后|和现在一致/.test(text(adviceResult)) && !!document.querySelector('#pane-planetary .planetary-advice-tables summary') && /^对照表：/.test(text(document.querySelector('#pane-planetary .planetary-advice-tables summary'))),
      text(adviceResult),
    );

    // 把 ESI 角色移出规划：它的星球不再计入，估算区提示可以全部加入
    [...cardOf('ESI角色').querySelectorAll('button')].find((b) => text(b) === '移出行星规划').click();
    await sleep(400);
    const addAll = () => [...document.querySelectorAll('#pane-planetary .planetary-forecast-uncounted button')].find((b) => text(b) === '全部加入行星规划');
    check(
      '有已安排星球的角色被移出规划后不再计入，并提示可以全部加入',
      !cardOf('ESI角色') && !!addAll() && text(document.querySelector('#pane-planetary .planetary-forecast-uncounted')).startsWith('1 个角色（ESI角色）有已安排的星球但不在行星规划里，没有计入。') && text(forecastRow('水').children[2]) === '没有安排' && text(forecastRow('水').children[3]) === '—',
      text(document.querySelector('#pane-planetary .planetary-forecast-uncounted')),
    );
    addAll().click();
    await sleep(600);
    check('“全部加入行星规划”把角色加回来，估算重新计入它的星球', !!cardOf('ESI角色') && !document.querySelector('#pane-planetary .planetary-forecast-uncounted') && text(forecastRow('水').children[3]) === '80 / 小时', cellsOf(forecastRow('水')));
    modeButton('购买中间品').click();
    await sleep(800);
    check('改回购买中间品后估算区和安排建议都消失', !forecastResult() && !text($('pane-planetary')).includes('合理安排与当前规划的差异') && [...(cardOf('ESI角色')?.querySelectorAll('.planetary-slot-rate') ?? [])].every((el) => /不在自产需求里/.test(text(el))), [...(cardOf('ESI角色')?.querySelectorAll('.planetary-slot-rate') ?? [])].map(text).join(' | '));
    $('esi-btn').click();
    await sleep(300);
    check('重新打开面板和切换标签不会再次自动同步', window.__esiSyncCalls === 1 && !$('esi-panel').hidden, `syncCalls=${window.__esiSyncCalls}`);
    [...document.querySelectorAll('#esi-panel button')].find((b) => text(b) === '关闭').click();
    await sleep(150);
    await clickTab('任务安排');
    await sleep(300);
    const taskPicker = document.querySelector('#pane-schedule .global-char-picker');
    check('任务安排从完整全局名单选择角色，超过 12 人时 ESI 角色仍全部可选', !!taskPicker && taskPicker.options.length >= 12, taskPicker?.options.length);

    // ESI 角色还没在游戏里安排的空槽位可以手动安排；再次同步后这些手动安排保留，游戏内殖民地仍然只读
    await clickTab('行星产物');
    await sleep(300);
    const esiCardNow = () => [...document.querySelectorAll('#pane-planetary .planetary-card')].find((card) => /ESI角色/.test(text(card.querySelector('.char-name'))));
    const freeSlot = () => esiCardNow()?.querySelectorAll('.planetary-slot')[2];
    freeSlot().querySelector('.planetary-system-input').value = 'jita';
    freeSlot().querySelector('.planetary-system-input').dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(400);
    const jitaOption = [...esiCardNow().querySelectorAll('.planetary-system-option')].find((option) => /吉他/.test(text(option)));
    jitaOption.click();
    await sleep(400);
    const takenOptions = [...freeSlot().querySelectorAll('.planetary-planet-select option')].filter((option) => option.disabled).map((option) => text(option));
    freeSlot().querySelector('.planetary-planet-select').value = '40000102';
    freeSlot().querySelector('.planetary-planet-select').dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(300);
    check(
      'ESI 角色空槽位可以手动安排星球，游戏内已有殖民地的星球在这个角色名下不能再选',
      takenOptions.length === 1 && /Jita I/.test(takenOptions[0]) && !freeSlot().classList.contains('planetary-slot-colony') && freeSlot().querySelector('.planetary-planet-select')?.value === '40000102',
      `${takenOptions.join(' | ')} / ${text(freeSlot())}`,
    );
    $('esi-btn').click();
    await sleep(300);
    [...document.querySelectorAll('#esi-panel button')].find((b) => text(b) === '手动同步').click();
    await sleep(800);
    [...document.querySelectorAll('#esi-panel button')].find((b) => text(b) === '关闭').click();
    await sleep(200);
    await clickTab('物料缺口');
    const resyncNeedsText = text($('pane-materials'));
    check('再次同步后物料缺口仍按资产快照显示', /已汇总 [1-9]\d* 个角色的资产快照/.test(resyncNeedsText), resyncNeedsText.slice(0, 120));
    await clickTab('行星产物');
    await sleep(400);
    const resynced = esiCardNow() ? [...esiCardNow().querySelectorAll('.planetary-slot')] : [];
    check(
      '再次同步：游戏内殖民地仍然只读，空槽位里手动安排的星球保留',
      window.__esiSyncCalls === 2 &&
        resynced.length === 4 &&
        resynced.slice(0, 2).every((slot) => slot.classList.contains('planetary-slot-colony') && !!slot.querySelector('.planetary-colony-system') && slot.querySelectorAll('input, select').length === 0) &&
        !resynced[2].classList.contains('planetary-slot-colony') &&
        /吉他/.test(resynced[2].querySelector('.planetary-system-input')?.value ?? '') &&
        resynced[2].querySelector('.planetary-planet-select')?.value === '40000102' &&
        !!resynced[3].querySelector('.planetary-system-input'),
      resynced.map((slot) => text(slot.querySelector('.planetary-slot-head'))).join(' | '),
    );
  } catch (err) {
    log.push({ name: '角色与库存操作抛出异常', ok: false, detail: `${err?.stack ?? err}`.slice(0, 400) });
  }
  check('运行期间没有脚本错误', errors.length === 0, errors.join(' | '));
  const failed = log.filter((entry) => !entry.ok);
  const pre = document.createElement('pre');
  pre.id = 'test-out';
  pre.textContent = `UI_SMOKE ${failed.length === 0 ? 'PASS' : 'FAIL'} ${log.length - failed.length}/${log.length}\n` + log.map((entry) => `${entry.ok ? 'ok  ' : 'FAIL'} ${entry.name}${entry.detail ? `  →  ${entry.detail}` : ''}`).join('\n');
  document.body.append(pre);
})();
