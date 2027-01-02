/** 角色行星规划区的渲染：角色 → 每个槽位的星系 / 星球 / 产物；按规划估算的生产时间。只调用 actions，不直接改状态。 */
import { fmtDuration, fmtQty, h } from './format.js';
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

// ---- 按当前规划估算生产时间 ---------------------------------------------------------

/** 时长：不到一分钟算立即；两个月以上另给月数 */
function durationText(seconds) {
  if (seconds == null) return '—';
  if (seconds < 60) return '立即';
  const days = seconds / 86_400;
  if (days < 60) return fmtDuration(seconds);
  return `约 ${fmtQty(Math.round((days / 30.44) * 10) / 10)} 个月（${fmtQty(Math.floor(days))} 天）`;
}

/** 相对现在的秒数换成当地的日期时间：1月5日 14:20（跨年时带上年份） */
function clockText(seconds, now) {
  const date = new Date(now + seconds * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const year = date.getFullYear() !== new Date(now).getFullYear() ? `${date.getFullYear()}年` : '';
  return `${year}${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const rateText = (ratePerHour) => (ratePerHour > 0 ? `${fmtQty(Math.round(ratePerHour * 10) / 10)} / 小时` : '—');
const countText = (count) => fmtQty(Math.round(count * 10) / 10);

/** 产线产量的口径：采集限制、没有采集程序数据、旧快照、手动安排 */
const LIMIT_TEXT = {
  extractor: (line) => `采集只够 ${countText(line.count)} 座，共 ${countText(line.factories)} 座工厂`,
  'no-program': () => '没有这种原料的采集程序，按工厂数估',
  'no-extractor-data': () => '没有采集程序数据，按工厂数估',
  assumed: () => '没有设施明细，按 1 座工厂估',
  manual: () => '手动安排，按 1 座工厂计',
};

const simpleTable = (head, body) =>
  h('div', { class: 'table-wrap' }, h('table', null,
    h('thead', null, h('tr', null, ...head.map(([label, numeric]) => h('th', { class: numeric ? 'num' : null, scope: 'col' }, label)))),
    h('tbody', null, ...body),
  ));

/** 一段提示；items 非空时后面跟一个可展开的名单 */
function noteWithList(text, items, summary, detail = null) {
  return h('p', { class: 'hint' },
    text,
    items.length
      ? h('details', { class: 'planetary-forecast-list' },
          h('summary', null, summary),
          h('div', { class: 'planetary-forecast-list-items' }, items.join('；')),
          detail,
        )
      : null,
  );
}

/** 「安排的星球」一格：几颗星球、共几座工厂，展开看每颗的产能 */
function planetsCell(product) {
  if (!product.planets.length) return h('span', { class: 'planetary-warning' }, '没有安排');
  const total = product.planets.reduce((sum, p) => sum + p.count, 0);
  return h('details', { class: 'planetary-forecast-planets' },
    h('summary', null, `${product.planets.length} 颗星球 · 共 ${countText(total)} 座工厂`),
    h('ul', null, ...product.planets.map((p) =>
      h('li', null,
        `${p.charName} · ${p.planetName}${p.planetTypeName ? `（${p.planetTypeName}）` : ''}：${countText(p.count)} 座 · ${rateText(p.ratePerHour)}`,
        p.limitedBy ? h('span', { class: 'muted' }, `（${LIMIT_TEXT[p.limitedBy]?.(p) ?? ''}）`) : null,
      ))),
  );
}

/**
 * 「按当前规划估算生产时间」：结论、每种自产产物的明细、需要留意的问题。
 * @param {object} forecast forecastPlanetary() 的结果（时间是从现在起的秒数）
 * @param {object} args
 * @param {Array} args.uncounted 有已安排的星球、但不在行星规划里的角色
 * @param {object} args.actions 操作回调
 * @returns {Node[]} 清单里没有自产行星产物时为空
 */
export function planetaryForecastNodes(forecast, { uncounted = [], actions } = {}) {
  const products = forecast?.products ?? [];
  if (!products.length) return [];
  const { total, idle = [], legacy = [], unverifiedP1 = [] } = forecast;
  const now = Date.now();
  const missing = products.filter((p) => !p.feasible && p.ratePerHour <= 0);
  const bottleneck = products.find((p) => p.id === total.bottleneckId);
  /** “**约 7 个月（211 天）**做完，8月2日 01:57 完成”：时长加粗，超过一分钟的另给日期 */
  const finish = (seconds) => {
    const duration = durationText(seconds);
    return [h('strong', null, (/^\d/.test(duration) ? ' ' : '') + duration), seconds >= 60 ? `做完，${clockText(seconds, now)} 完成` : '做完'];
  };

  const nodes = [
    h('div', { class: 'pane-head' },
      h('h2', null, '按当前规划估算生产时间'),
      h('span', { class: 'muted' }, '把上面各层的需求量和下方规划里已安排的星球对起来：每种产物要生产多久、什么时候做完'),
    ),
    // 结论：全部能自产时给总时长；有产物产不出来时说明缺什么，并给出外购后的时长
    h('p', { class: 'planetary-forecast-result' + (total.blockedCount ? ' is-blocked' : '') },
      total.blockedCount
        ? h('span', null,
            h('strong', null, `有 ${total.blockedCount} 种产物无法按当前规划自产`),
            `${missing.length ? `，其中 ${missing.map((p) => p.zh).join('、')} 没有星球在生产` : ''}。`,
            total.doneIfBoughtAt != null ? h('span', { class: 'planetary-forecast-after' }, '把这些外购后，其余产物', ...finish(total.doneIfBoughtAt)) : null,
          )
        : h('span', null, '全部自产', ...finish(total.doneAt), bottleneck ? ` · 最晚完成：${bottleneck.zh}` : ''),
    ),
  ];

  const rows = products.map((p) => {
    let note = null;
    if (p.feasible) {
      if (p.startAt > 60) note = `等自制的下级产物，${durationText(p.startAt)}后开工`;
    } else if (p.blocked.length) {
      note = `缺少：${p.blocked.map((b) => `${b.zh}（${b.missing ? '没有星球生产' : '它自己也受阻'}）`).join('、')}`;
    }
    return h('tr', null,
      h('td', null,
        h('span', { class: 'zh' }, p.zh || p.en || `#${p.id}`),
        p.en && p.en !== p.zh ? h('span', { class: 'en' }, p.en) : null,
        h('span', { class: 'planetary-tier-tag' }, TIER_LABELS[p.tier] ?? p.tier),
      ),
      h('td', { class: 'num' }, fmtQty(p.qty)),
      h('td', null, planetsCell(p)),
      h('td', { class: 'num' }, rateText(p.ratePerHour)),
      h('td', { class: 'num' }, p.selfHours != null ? durationText(p.selfHours * 3600) : '—'),
      h('td', { class: 'num planetary-forecast-done' },
        p.feasible
          ? [durationText(p.doneAt), p.doneAt >= 60 ? h('span', { class: 'muted' }, clockText(p.doneAt, now)) : null]
          : [h('span', { class: 'planetary-warning' }, '无法自产'), p.ifBoughtDoneAt != null ? h('span', { class: 'muted' }, `外购所缺后 ${durationText(p.ifBoughtDoneAt)}`) : null],
      ),
      h('td', { class: 'planetary-forecast-note-cell' }, note),
    );
  });
  nodes.push(h('div', { class: 'group planetary-forecast-group' },
    simpleTable(
      [['产物'], ['需求数量', true], ['安排的星球'], ['每小时产量', true], ['自身生产时长', true], ['预计完成', true], ['说明']],
      rows,
    ),
  ));

  const notes = [];
  if (missing.length) {
    notes.push(h('p', { class: 'hint planetary-warning' }, `${missing.map((p) => p.zh).join('、')} 在清单里要自产，但规划里没有星球在生产。在下方规划里安排生产它们的星球，或者到工艺树里把这些产物改成购买。`));
  }
  const purchased = idle.filter((item) => item.purchased);
  if (idle.length) {
    notes.push(noteWithList(
      `${idle.length} 颗星球造的产物不在自产需求里，没有计入`,
      idle.map((item) => `${item.charName} · ${item.planetName} → ${item.zh}${item.purchased ? '（清单里是购买的）' : ''}`),
      purchased.length ? `查看名单（其中 ${purchased.length} 颗的产物清单里是购买的）` : '查看名单',
      purchased.length ? h('p', { class: 'hint' }, '清单里用到了、但获取方式是购买的行星产物，要在工艺树里改成“行星开发”才会算进自产需求。') : null,
    ));
  }
  if (legacy.length) {
    notes.push(noteWithList(
      `${legacy.length} 颗殖民地还没有设施明细，按每种产物 1 座工厂估算`,
      legacy.map((item) => `${item.charName} · ${item.planetName}`),
      '查看名单',
      h('p', { class: 'hint' }, '到顶部“角色与库存”手动同步后，会按游戏里实际的工厂数量和采集程序估算。'),
    ));
  }
  if (unverifiedP1.length) {
    notes.push(noteWithList(
      `${unverifiedP1.length} 条一级产线的产量没有用采集程序核过，只按工厂数估算，可能偏高`,
      unverifiedP1.map((item) => `${item.charName} · ${item.planetName} → ${item.zh}`),
      '查看名单',
      h('p', { class: 'hint' }, '一级星球的产量通常受采集限制。ESI 的殖民地数据只在你游戏内打开过殖民地之后才更新；更新后到顶部“角色与库存”手动同步。'),
    ));
  }
  if (uncounted.length) {
    notes.push(h('p', { class: 'hint planetary-forecast-uncounted' },
      `${uncounted.length} 个角色（${uncounted.map((char) => char.name).join('、')}）有已安排的星球但不在行星规划里，没有计入。`,
      h('button', { type: 'button', class: 'btn btn-sm', onclick: () => actions.addCharacters?.(uncounted.map((char) => char.id)) }, '全部加入行星规划'),
    ));
  }
  notes.push(h('p', { class: 'hint' },
    '估算口径：只算行星规划里的角色。游戏内殖民地按同步到的工厂数量算，一级产物再受采集程序限制（采集衰减按官方公式）；手动安排的星球按每种产物 1 座工厂。',
    forecast.scale > 1 ? `需求量很大，按约 ${fmtQty(Math.round(forecast.scale))} 小时的粒度估算，开工时间可能差几个小时。` : '',
    '二级以上的产物等自制的下级产物凑够一个周期的用量才开工；产物可在星球之间调拨，不计发射和运输时间；不扣除已有库存。',
  ));
  nodes.push(h('div', { class: 'planetary-forecast-notes' }, ...notes));
  return nodes;
}

const TIER_NAMES = { pi2: '二级', pi3: '三级', pi4: '四级' };
/** 小时数的时长：无穷大（一点产能都没有）显示“产不出来” */
const hoursText = (hours) => (hours == null ? '—' : Number.isFinite(hours) ? durationText(hours * 3600) : '产不出来');
const countOf = (planets, capacity) => `${planets} 颗 · ${fmtQty(Math.round(capacity * 10) / 10)} 座`;

/**
 * 「合理安排与当前规划的差异」：结论、逐颗差异、调整建议；对照表默认折叠。
 * @param {object} advice advisePlanetaryPlan() 的结果
 * @param {object} forecast 估算结果（“现在”的完成时间从这里取）
 * @returns {Node[]}
 */
export function planetaryAdviceNodes(advice, forecast) {
  if (!advice) return [];
  const { changes, newColonies, gaps, crossTier, after, higher } = advice;
  const relocations = advice.relocations ?? [];
  const idlePlanets = advice.keptIdle ?? [];
  const idleCapacity = idlePlanets.reduce((sum, planet) => sum + planet.capacity, 0);
  const settled = !changes.length && !newColonies.length && !relocations.length && !gaps.length && !crossTier && !higher.some((row) => row.missing || row.suggested !== row.current);
  const nowText = forecast.total.blockedCount ? `现在有 ${forecast.total.blockedCount} 种产物无法自产` : `现在 ${durationText(forecast.total.doneAt)}`;
  const afterText = after.doneAt != null
    ? `全部自产 ${durationText(after.doneAt)} 做完`
    : after.doneIfBoughtAt != null ? `把仍没有产线的产物外购后 ${durationText(after.doneIfBoughtAt)} 做完` : null;

  const nodes = [
    h('div', { class: 'pane-head' },
      h('h2', null, '合理安排与当前规划的差异'),
      h('span', { class: 'muted' }, '按需求量把产能分匀、按技能可管的星球数算出一个合理安排，再和现在的安排逐颗对比'),
    ),
    h('p', { class: 'planetary-forecast-result' + (gaps.length ? ' is-blocked' : '') },
      settled
        ? h('span', null, `按需求量平衡后的安排和现在一致，不需要调整${idlePlanets.length ? `；另有 ${idlePlanets.length} 颗星球在造清单不需要的产物，见下方建议` : ''}。`)
        : h('span', null,
            '照此调整后',
            afterText ? [h('strong', null, afterText), '；'] : '仍无法全部自产；',
            `${nowText}。要改产 ${changes.length} 颗星球、新建 ${newColonies.length} 颗殖民地${relocations.length ? `、搬迁 ${relocations.length} 颗殖民地` : ''}${gaps.length ? `，还有 ${gaps.length} 种产物补不齐` : ''}。`,
          ),
    ),
  ];

  // 调整建议：按改动的代价从小到大
  const suggestions = [];
  const byCharacter = new Map();
  for (const colony of newColonies) byCharacter.set(colony.charId, [...(byCharacter.get(colony.charId) ?? []), colony]);
  for (const [charId, list] of byCharacter) {
    const slot = advice.slots.find((s) => s.charId === charId);
    suggestions.push(`${slot?.name ?? ''} 还有空槽位（可管 ${slot?.allowed ?? '?'} 颗，已安排 ${slot?.used ?? '?'} 颗）：新建 ${list.length} 颗殖民地——${list.map((c) => `${c.relation === 'adjacent' ? `相邻星系 ${c.systemName} 的 ` : ''}${c.planetName}（${c.typeName}）造${c.productName}`).join('、')}`);
  }
  if (relocations.length) {
    suggestions.push(`搬迁殖民地：${relocations.map((r) => `${r.charName} · ${r.from.planetName}（${r.from.typeName}${r.from.productName ? `，${r.from.productName}` : ''}）停掉，在${r.relation === 'same' ? `同星系 ${r.systemName}` : `相邻星系 ${r.systemName}`}的 ${r.planetName}（${r.typeName}）新建造${r.productName}`).join('；')}`);
  }
  const idleChanges = changes.filter((change) => change.wasIdle);
  if (idleChanges.length) {
    suggestions.push(`产物不在需求里的星球改产：${idleChanges.map((c) => `${c.charName} · ${c.planetName}（${c.typeName}）从${c.fromName}改为${c.toName}`).join('；')}`);
  }
  const converted = new Map();
  for (const change of changes.filter((c) => !c.wasIdle)) converted.set(change.to, [...(converted.get(change.to) ?? []), change]);
  for (const [productId, list] of converted) {
    const row = advice.p1.find((item) => item.id === productId);
    suggestions.push(`${list[0].toName}现在只有 ${row?.currentPlanets ?? 0} 颗星球、要 ${hoursText(row?.currentHours)}：把 ${list.map((c) => `${c.charName} · ${c.planetName}（${c.typeName}）`).join('、')}从${[...new Set(list.map((c) => c.fromName))].join('、')}改产过来`);
  }
  if (idlePlanets.length) {
    const names = idlePlanets.map((p) => `${p.charName} · ${p.planetName}（${p.typeName}，${p.productName}）`).join('、');
    const compatible = [...new Set(idlePlanets.flatMap((p) => advice.p1.filter((row) => row.types.includes(p.typeName)).map((row) => row.zh)))];
    const why = compatible.length
      ? `它们的行星类型能采的清单产物只有${compatible.join('、')}，都已经产能富余，改产不会缩短总时间`
      : '它们的行星类型采不了清单需要的任何一级产物';
    const factoryOption = crossTier?.direction === 'toFactory' ? '，或改成工厂星（见下方跨级建议）' : '，或改成工厂星备用';
    suggestions.push(`造清单不需要产物的星球：${names}——${why}；可以停掉${factoryOption}`);
  }
  for (const gap of gaps) {
    const candidates = gap.candidates.slice(0, 3).map((c) => `${c.charName} · ${c.planetName}（${c.typeName}，现在造${c.products}）`).join('、');
    suggestions.push(`${gap.zh}还差约 ${gap.gapPlanets} 颗（要${gap.types.join('、')}）${gap.slotsLeft > 0 ? '，但规划里的星系没有合适的行星' : '，空槽位已经用完'}${candidates ? `；可以考虑把工厂星 ${candidates}${gap.candidates.length > 3 ? ' 等' : ''}改成一级星` : ''}`);
  }
  if (crossTier?.direction === 'toFactory') {
    const idleNote = idlePlanets.length
      ? `；也可以把 ${idlePlanets.length} 颗造${[...new Set(idlePlanets.map((p) => p.productName))].join('、')}的闲置星球改成${TIER_NAMES[crossTier.tier]}工厂星（约 ${fmtQty(Math.round(idleCapacity))} 座设施）${idleCapacity >= crossTier.factories ? '，足够补上缺口' : ''}`
      : '';
    suggestions.push(`一级调整后约 ${hoursText(crossTier.hours[0])} 做完，但${TIER_NAMES[crossTier.tier]}产物要 ${hoursText(crossTier.hours[1])}：在工厂星上再建约 ${crossTier.factories} 座${TIER_NAMES[crossTier.tier]}工厂${idleNote}`);
  } else if (crossTier?.direction === 'toP1') {
    suggestions.push(`${TIER_NAMES[crossTier.tier]}产物约 ${hoursText(crossTier.hours[1])} 做完，一级要 ${hoursText(crossTier.hours[0])}：把约 ${crossTier.planets} 颗工厂星改成一级星`);
  }
  for (const row of higher.filter((item) => item.missing)) suggestions.push(`${row.zh}需要自产，但一座工厂都没有：至少建 1 座`);
  const rebalanced = higher.filter((row) => !row.missing && row.suggested !== row.current);
  if (rebalanced.length) suggestions.push(`二到四级的工厂按需求量分匀：${rebalanced.map((row) => `${row.zh} ${row.current} → ${row.suggested} 座`).join('、')}`);
  for (const slot of advice.slots.filter((s) => s.over > 0)) suggestions.push(`${slot.name}安排了 ${slot.used} 颗星球，超过行星统筹管理学等级允许的 ${slot.allowed} 颗`);

  if (changes.length || newColonies.length || relocations.length) {
    nodes.push(h('div', { class: 'group planetary-advice-group' },
      simpleTable(
        [['角色'], ['星球（行星类型）'], ['现在'], ['建议']],
        [
          ...changes.map((c) => h('tr', null,
            h('td', null, c.charName),
            h('td', null, `${c.planetName}${c.typeName ? `（${c.typeName}）` : ''}`),
            h('td', null, c.fromName || '闲置'),
            h('td', null, h('span', { class: 'zh' }, c.toName), h('span', { class: 'muted' }, ` · 改产${c.wasIdle ? '（原产物不在需求里）' : ''}`)),
          )),
          ...relocations.map((r) => h('tr', null,
            h('td', null, r.charName),
            h('td', null, `${r.from.planetName}${r.from.typeName ? `（${r.from.typeName}）` : ''}`),
            h('td', null, r.from.productName || '闲置', h('span', { class: 'muted' }, ' · 停掉')),
            h('td', null, h('span', { class: 'zh' }, `${r.planetName}（${r.typeName}）造${r.productName}`), h('span', { class: 'muted' }, ` · ${r.relation === 'same' ? '同星系' : '相邻星系'} ${r.systemName} 新建`)),
          )),
          ...newColonies.map((c) => h('tr', null,
            h('td', null, c.charName),
            h('td', null, `${c.planetName}${c.typeName ? `（${c.typeName}）` : ''}`),
            h('td', { class: 'muted' }, '空槽位'),
            h('td', null, h('span', { class: 'zh' }, c.productName), h('span', { class: 'muted' }, ` · 新建殖民地${c.relation === 'adjacent' ? `（相邻星系 ${c.systemName}）` : ''}`)),
          )),
        ],
      ),
      suggestions.length ? h('ul', { class: 'planetary-advice-suggestions' }, ...suggestions.map((text) => h('li', null, text))) : null,
    ));
  } else if (suggestions.length) {
    nodes.push(h('ul', { class: 'planetary-advice-suggestions' }, ...suggestions.map((text) => h('li', null, text))));
  }
  if (advice.surplus.length) {
    const slow = advice.p1.filter((row) => row.hours != null).reduce((worst, row) => (!worst || row.hours > worst.hours ? row : worst), null);
    nodes.push(h('p', { class: 'hint' }, `${advice.surplus.length} 颗星球在造清单需要的产物但产能富余；最慢的是${slow ? `${slow.zh}（${hoursText(slow.hours)}）` : '瓶颈产物'}，改产也缩短不了总时间，保持不变。`));
  }

  // 对照表（折叠）
  const p1Rows = advice.p1.map((row) => h('tr', null,
    h('td', null, h('span', { class: 'zh' }, row.zh)),
    h('td', { class: 'num' }, fmtQty(row.qty)),
    h('td', null, row.currentPlanets ? `${countOf(row.currentPlanets, row.currentCapacity)} · ${hoursText(row.currentHours)}` : '没有安排'),
    h('td', null, `${countOf(row.planets, row.capacity)} · ${hoursText(row.hours)}`),
    h('td', null, row.types.map((type) => type.replace('行星', '')).join('、') || '—'),
    h('td', { class: 'muted' }, row.gap > 0 ? `还差约 ${row.gapPlanets} 颗` : row.surplusPlanets ? `${row.surplusPlanets} 颗是多余产能` : ''),
  ));
  const higherRows = higher.map((row) => h('tr', null,
    h('td', null, h('span', { class: 'zh' }, row.zh), h('span', { class: 'muted' }, ` ${TIER_NAMES[row.tier]}`)),
    h('td', { class: 'num' }, fmtQty(row.qty)),
    h('td', { class: 'num' }, row.current),
    h('td', { class: 'num' }, row.suggested),
  ));
  const slotRows = advice.slots.map((slot) => h('tr', null,
    h('td', null, slot.name),
    h('td', { class: 'num' }, slot.level),
    h('td', { class: 'num' }, slot.allowed),
    h('td', { class: 'num' }, slot.used),
    h('td', { class: 'num' }, slot.over ? h('span', { class: 'planetary-warning' }, `超出 ${slot.over}`) : slot.free),
  ));
  nodes.push(h('details', { class: 'planetary-forecast-list planetary-advice-tables' },
    h('summary', null, '对照表：一级产物、二到四级产物、角色槽位'),
    h('h3', { class: 'muted' }, `一级产物（新殖民地按现有一级星的平均工厂数 ${countOf(0, advice.average).replace('0 颗 · ', '')} 算）`),
    simpleTable([['产物'], ['需求', true], ['现在（星球 · 工厂 · 用时）'], ['建议（星球 · 工厂 · 用时）'], ['可采行星类型'], ['说明']], p1Rows),
    h('h3', { class: 'muted' }, `二到四级产物（工厂数）${advice.tierHours.length ? `；按建议分匀后：${advice.tierHours.map((row) => `${TIER_NAMES[row.tier]} ${hoursText(row.hours)}`).join('，')}` : ''}`),
    higherRows.length ? simpleTable([['产物'], ['需求', true], ['现在工厂', true], ['建议工厂', true]], higherRows) : null,
    simpleTable([['角色'], ['行星统筹管理学等级', true], ['可管星球', true], ['已安排', true], ['空余', true]], slotRows),
    h('p', { class: 'hint' }, '合理安排 = 把全部产能按需求量平衡，让同一级的产物大约同时做完；可行的分法里优先保留现有安排。一级星整颗改产一种产物，受行星类型限制，有二级以上产线的工厂星不参与改产；新殖民地先在角色已有星系的未建行星里找，没有再找星门直达的相邻星系，产能按现有一级星的平均工厂数算；用不到的殖民地可以停掉，占用同一个槽位在别处新建（搬迁）。'),
  ));
  return nodes;
}

/** 槽位备注里这条产线的估算产量，以及它的产物在不在自产需求里 */
function slotRateNodes(forecast, charId, index, catalog) {
  const planet = forecast?.planets.find((p) => p.key === `${charId}:${index}`);
  if (!planet) return [];
  return planet.lines.map((line) => {
    const demand = forecast.products.find((p) => p.id === line.productId);
    const name = catalog?.products?.find((p) => p.id === line.productId)?.zh || demand?.zh || `#${line.productId}`;
    return h('span', { class: 'muted planetary-slot-rate' },
      name,
      line.ratePerHour > 0 ? `：约 ${rateText(line.ratePerHour)}` : '',
      line.ratePerHour > 0 && line.limitedBy ? `（${LIMIT_TEXT[line.limitedBy]?.(line) ?? ''}）` : '',
      demand ? ` · 需求 ${fmtQty(demand.qty)}` : ' · 不在自产需求里',
    );
  });
}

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
 * @param {object} [args.forecast] 按规划估算的结果（forecastPlanetary()），有则在槽位下显示估算产量
 * @returns {Node[]}
 */
export function planetaryPlanNodes({ characters, availableCharacters = [], plan, catalog, planetsBySystem, actions, forecast = null }) {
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
      ...characters.map((char) => characterCard(char, plan, catalog, planetsBySystem, actions, forecast)),
    ),
  );
  return nodes;
}

function characterCard(char, plan, catalog, planetsBySystem, actions, forecast) {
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
  for (let i = 0; i < slotCount; i++) body.push(slotRow(char, record, i, planetsBySystem, catalog, actions, forecast));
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

function slotRow(char, record, index, planetsBySystem, catalog, actions, forecast) {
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
  if (inGame) return colonySlot(slot, planets, catalog, row, slotRateNodes(forecast, char.id, index, catalog));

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
      ...slotRateNodes(forecast, char.id, index, catalog),
    ),
  );
}

/** 游戏内已安排的殖民地槽位：星球和「层级 · 产物」都取同步结果，只读显示；下面一行是殖民地摘要和估算产量。 */
function colonySlot(slot, planets, catalog, row, rateNodes = []) {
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
    colonyInfo || rateNodes.length
      ? h('div', { class: 'planetary-slot-note' }, colonyInfo ? h('span', { class: 'muted planetary-colony-info' }, colonyInfo) : null, ...rateNodes)
      : null,
  );
}
