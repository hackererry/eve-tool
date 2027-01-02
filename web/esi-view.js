/** “角色与库存”页：ESI 授权、手动同步、技能 / 资产 / 殖民地摘要和缺少物料。 */
import { fmtInt, fmtQty, h } from './format.js';
import { CLASS_LABELS } from './rules.js';
import { assetBreakdown, compareIntermediates, compareInventory, groupInventoryRows } from './inventory.js';
import { groupIntermediates } from './intermediates.js';
import { setContent } from './view.js';

const linkBtn = (label, href, attrs = {}) => h('a', { class: 'btn', href, ...attrs }, label);

const sectionTime = (section) => {
  if (!section) return '从未同步';
  if (!section.at) return section.error ? `失败：${section.error}` : '从未同步';
  return `${new Date(section.at).toLocaleString()}${section.error ? `（最近一次失败：${section.error}）` : ''}`;
};

export function renderEsi(container, { result, state, actions }) {
  const esi = state.esi ?? {};
  const status = esi.status ?? null;
  const snapshots = esi.snapshots ?? new Map();
  const snapList = [...snapshots.values()];
  const nodes = [];
  const paint = (...items) => setContent(container, h('div', { class: 'esi-dialog' }, ...items));

  nodes.push(
    h('div', { class: 'esi-panel-head' },
      h('div', { class: 'pane-head' },
        h('h2', null, '角色与库存'),
        h('span', { class: 'muted' }, '通过 EVE SSO 添加角色。技能、资产和行星殖民地只在点“手动同步”时更新；页面加载和切换标签不会访问 ESI'),
      ),
      h('button', { type: 'button', class: 'btn', onclick: () => actions.close?.() }, '关闭'),
    ),
  );

  if (esi.loading && !status) {
    nodes.push(h('p', { class: 'hint' }, '正在读取本地角色数据…'));
    paint(...nodes);
    return;
  }
  if (esi.error && !status) {
    nodes.push(h('p', { class: 'hint planetary-error' }, `读取角色数据失败：${esi.error}`, h('button', { type: 'button', onclick: () => actions.reloadEsi?.() }, '重试')));
    paint(...nodes);
    return;
  }

  // 1) 授权：凭据由服务端环境变量 / 配置文件提供，页面只发起 EVE 登录
  nodes.push(
    h('div', { class: 'group esi-panel' },
      h('h3', null, 'EVE 账号授权', h('span', { class: 'muted' }, status?.configured ? '服务端已配置' : '服务端未配置')),
      status?.configured
        ? h('div', { class: 'esi-auth-actions' },
            linkBtn('登录 EVE 并添加角色', '/api/esi/login', { onclick: (event) => { event.preventDefault(); actions.startEsiLogin?.(); } }),
            h('span', { class: 'muted' }, '回调地址：', h('code', null, status.redirectUri ?? '')),
          )
        : h('p', { class: 'hint' }, '服务端还没有配置 EVE 应用凭据。请在服务端设置环境变量 EVE_CLIENT_ID / EVE_CLIENT_SECRET，或写入 data/esi/config.json 后重启服务。回调地址：', h('code', null, status?.redirectUri ?? '')),
      status?.requiredScopes?.length ? h('p', { class: 'hint', title: status.requiredScopes.join('\n') }, `登录后申请 ${status.requiredScopes.length} 项 ESI 权限（技能、资产、建筑、工业、钱包、邮件、合同、位置等只读权限，以及行星管理）`) : null,
    ),
  );

  // 2) 已关联角色与手动同步
  const linked = status?.characters ?? [];
  const characterNodes = [];
  if (!linked.length) {
    characterNodes.push(h('p', { class: 'hint' }, '还没有通过 ESI 关联角色。配置好授权后点“通过 EVE SSO 添加角色”；添加时只记录身份，不会自动拉取数据。'));
  } else {
    characterNodes.push(
      h('div', { class: 'esi-sync-bar' },
        h('button', { type: 'button', disabled: esi.syncing || null, onclick: () => actions.syncEsi?.(null) }, esi.syncing ? '正在同步…' : '手动同步全部角色'),
        h('span', { class: 'muted' }, '同步会请求 ESI 更新技能、资产和行星殖民地；真实殖民地写入对应角色的行星规划后只读（游戏内已安排的产线以同步结果为准，不能在规划里调整），其余槽位的手动安排保留'),
      ),
    );
    for (const character of linked) {
      const snapshot = snapshots.get(character.characterId);
      const skills = snapshot?.sections?.skills;
      const assets = snapshot?.sections?.assets;
      const planets = snapshot?.sections?.planets;
      const skillList = skills?.data?.levels
        ? Object.entries(skills.data.levels)
            .map(([id, level]) => ({ id: Number(id), level, name: skills.data.names?.[id] }))
            .sort((a, b) => (b.name?.zh || b.name?.en || '').localeCompare(a.name?.zh || a.name?.en || '') || b.level - a.level || a.id - b.id)
        : [];
      const assetTypes = assets?.data?.totals ? Object.keys(assets.data.totals).length : 0;
      const lastSync = [skills?.at, assets?.at, planets?.at].filter(Boolean).sort().at(-1) ?? null;
      characterNodes.push(
        h('div', { class: 'esi-character' },
          h('div', { class: 'esi-character-head' },
            h('strong', null, character.name || `#${character.characterId}`),
            h('span', { class: 'muted' }, `角色 ID ${character.characterId}`),
            h('span', { class: 'esi-last-sync' }, `上次同步：${lastSync ? new Date(lastSync).toLocaleString() : '从未同步'}`),
            character.needsReauth ? h('span', { class: 'planetary-warning', title: character.missingScopes?.join('\n') ?? null }, `需要重新授权${character.missingScopes?.length ? `（缺少 ${character.missingScopes.length} 项权限${character.missingScopes.length <= 3 ? `：${character.missingScopes.join('、')}` : ''}）` : ''}`) : null,
            h('button', { type: 'button', disabled: esi.syncing || character.needsReauth || null, onclick: () => actions.syncEsi?.([character.characterId]) }, esi.syncing ? '同步中…' : '手动同步'),
            character.needsReauth ? linkBtn('重新授权', '/api/esi/login', { onclick: (event) => { event.preventDefault(); actions.startEsiLogin?.(); } }) : null,
          ),
          h('div', { class: 'esi-sync-times' },
            h('span', null, `技能：${sectionTime(character.sections?.skills)}`),
            h('span', null, `资产：${sectionTime(character.sections?.assets)}${assetTypes ? `（${fmtInt(assetTypes)} 种物品类型）` : ''}`),
            h('span', null, `行星：${sectionTime(character.sections?.planets)}${planets?.data?.colonies ? `（${planets.data.colonies.length} 个殖民地）` : ''}`),
          ),
          character.lastError ? h('p', { class: 'hint planetary-warning' }, character.lastError) : null,
          skillList.length
            ? h('details', { class: 'esi-skill-details' },
                h('summary', null, `已同步技能（${skillList.filter((s) => s.level > 0).length} 项）`),
                h('div', { class: 'esi-skill-list' }, ...skillList.map((skill) => h('span', { class: 'esi-skill' }, `${skill.name?.zh || skill.name?.en || `#${skill.id}`} ${skill.level}`))),
              )
            : null,
        ),
      );
    }
  }
  nodes.push(
    h('div', { class: 'group esi-panel' },
      h('details', {
        class: 'esi-role-fold',
        open: esi.linkedOpen !== false ? true : null,
        ontoggle: (event) => actions.setLinkedOpen?.(event.target.open),
      },
        h('summary', { class: 'esi-fold-summary' },
          h('strong', null, '已关联角色'),
          h('span', { class: 'muted' }, `${linked.length} 个 · 只读上次同步的快照`),
        ),
        ...characterNodes,
      ),
    ),
  );

  // 2b) 全局手动角色（非 ESI）：可删除
  const manualCharacters = (state.characters ?? []).filter((char) => !char.esiId);
  if (manualCharacters.length) {
    nodes.push(
      h('div', { class: 'group esi-panel' },
        h('details', {
          class: 'esi-role-fold',
          open: esi.manualOpen !== false ? true : null,
          ontoggle: (event) => actions.setManualOpen?.(event.target.open),
        },
          h('summary', { class: 'esi-fold-summary' },
            h('strong', null, '全局手动角色'),
            h('span', { class: 'muted' }, `${manualCharacters.length} 个 · 非 ESI 关联，可在这里删除`),
          ),
          h('div', { class: 'esi-manual-list' },
            ...manualCharacters.map((char) =>
              h('div', { class: 'esi-manual-char' },
                h('span', null, char.name),
                h('button', { type: 'button', class: 'btn btn-sm', onclick: () => actions.deleteGlobalCharacter?.(char.id) }, '删除全局角色'),
              ),
            ),
          ),
        ),
      ),
    );
  }

  // 3) 库存对比：清单外购物料（行星材料在行星产物页查看，这里不列）vs 已同步资产
  const PLANETARY_CLASSES = new Set(['pi0', 'pi1', 'pi2', 'pi3', 'pi4']);
  const purchases = (result?.purchases ?? []).filter((item) => !PLANETARY_CLASSES.has(item.cls));
  const comparison = compareInventory(purchases, snapList);
  const rows = state.inventoryOnlyMissing ? comparison.rows.filter((row) => row.missing > 1e-9) : comparison.rows;
  const inventoryNodes = [];
  if (!comparison.ownedCharacters) {
    inventoryNodes.push(h('p', { class: 'hint' }, '还没有可用的资产快照。通过 ESI 添加角色并手动同步后，这里会按全部外购物料显示已有和缺少的数量。'));
  } else if (!purchases.length) {
    inventoryNodes.push(h('p', { class: 'hint' }, '当前生产清单没有需要外购的物料。'));
  } else {
    inventoryNodes.push(
      h('div', { class: 'esi-inventory-bar' },
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: state.inventoryOnlyMissing || null, onchange: (event) => actions.setInventoryOnlyMissing?.(event.target.checked) }), '只看有缺少的'),
        h('span', { class: 'muted' }, `已汇总 ${comparison.ownedCharacters} 个角色的资产 · ${comparison.rows.length} 种外购物料，其中 ${comparison.missingCount} 种有缺少；行星材料见“行星产物”页，不在此列出`),
      ),
    );
    for (const group of groupInventoryRows(rows)) {
      const groupMissing = group.items.filter((row) => row.missing > 1e-9).length;
      inventoryNodes.push(
        h('details', {
          class: 'esi-inventory-group',
          open: esi.groupOpen?.[group.key] !== false ? true : null,
          ontoggle: (event) => actions.setInventoryGroupOpen?.(group.key, event.target.open),
        },
          h('summary', { class: 'esi-fold-summary' },
            h('strong', null, group.label),
            h('span', { class: 'muted' }, `${group.items.length} 种${groupMissing ? ` · ${groupMissing} 种有缺少` : ' · 已备齐'}`),
          ),
          h('div', { class: 'table-wrap' },
            h('table', null,
              h('thead', null, h('tr', null, ...['物品', '需求数量', '已有数量', '缺少数量', '多余数量'].map((label, i) => h('th', { class: i >= 1 ? 'num' : null }, label)))),
              h('tbody', null, ...group.items.flatMap((row) => {
                const open = esi.ownedDetailId === row.id;
                const rows = [
                  h('tr', null,
                    h('td', null, h('span', { class: 'zh' }, row.zh || row.en || `#${row.id}`), row.en && row.en !== row.zh ? h('span', { class: 'en' }, row.en) : null),
                    h('td', { class: 'num' }, fmtQty(row.needed)),
                    h('td', { class: 'num' },
                      row.owned > 0
                        ? h('button', { type: 'button', class: 'link esi-owned-link', title: '点击查看各角色和位置的拥有数量', 'aria-expanded': open ? 'true' : 'false', onclick: () => actions.toggleOwnedDetail?.(row.id) }, fmtQty(row.owned))
                        : fmtQty(0),
                    ),
                    h('td', { class: 'num', style: row.missing > 1e-9 ? { color: 'var(--warning)' } : null }, fmtQty(row.missing)),
                    h('td', { class: 'num' }, fmtQty(row.surplus)),
                  ),
                ];
                if (open) {
                  const breakdown = assetBreakdown(snapList, row.id);
                  rows.push(
                    h('tr', { class: 'esi-owned-detail-row' },
                      h('td', { colspan: '5' },
                        h('div', { class: 'esi-owned-detail' },
                          ...breakdown.map((char) =>
                            h('div', { class: 'esi-owned-char' },
                              h('strong', null, char.name),
                              ...char.locations.map((loc) => h('span', { class: 'esi-owned-loc' }, `${loc.location}：${fmtQty(loc.qty)}`)),
                            ),
                          ),
                        ),
                      ),
                    ),
                  );
                }
                return rows;
              })),
            ),
          ),
        ),
      );
    }
    if (!rows.length) inventoryNodes.push(h('p', { class: 'hint' }, '所有外购物料都已备齐。'));
  }
  nodes.push(
    h('div', { class: 'group esi-panel' },
      h('h3', null, '外购物料与已有资产', h('span', { class: 'muted' }, '按已同步角色的资产数量合计；不改变成本与利润计算')),
      ...inventoryNodes,
    ),
  );

  // 4) 中间产物：当前清单里自制的中间产物 vs 已有资产
  const intermediateItems = result?.intermediates ?? [];
  const midComparison = compareIntermediates(intermediateItems, snapList);
  const midNodes = [];
  if (!midComparison.ownedCharacters) {
    midNodes.push(h('p', { class: 'hint' }, '还没有可用的资产快照。手动同步角色后，这里会显示已有产物和仍待制造的中间产物。'));
  } else if (!intermediateItems.length) {
    midNodes.push(h('p', { class: 'hint' }, '当前生产清单没有自制的中间产物。'));
  } else {
    midNodes.push(
      h('div', { class: 'esi-inventory-bar' },
        h('span', { class: 'muted' }, `${midComparison.rows.length} 种自制中间产物，其中 ${midComparison.toManufactureCount} 种仍待制造；待制造 = 需求数量 − 已有数量（不足部分），只用于查看，不改变生产计划与成本计算`),
      ),
    );
    for (const group of groupIntermediates(midComparison.rows)) {
      const groupKey = `intermediate-${group.key}`;
      const groupPending = group.items.filter((row) => row.toManufacture > 1e-9).length;
      midNodes.push(
        h('details', {
          class: 'esi-inventory-group',
          open: esi.groupOpen?.[groupKey] !== false ? true : null,
          ontoggle: (event) => actions.setInventoryGroupOpen?.(groupKey, event.target.open),
        },
          h('summary', { class: 'esi-fold-summary' },
            h('strong', null, group.label),
            h('span', { class: 'muted' }, `${group.items.length} 种${groupPending ? ` · ${groupPending} 种待制造` : ' · 已备齐'}`),
          ),
          h('div', { class: 'table-wrap' },
            h('table', null,
              h('thead', null, h('tr', null, ...['物品', '需求数量', '已有数量', '待制造', '多余数量'].map((label, i) => h('th', { class: i >= 1 ? 'num' : null }, label)))),
              h('tbody', null, ...group.items.flatMap((row) => {
                const open = esi.ownedDetailId === row.id;
                const trs = [
                  h('tr', null,
                    h('td', null, h('span', { class: 'zh' }, row.zh || row.en || `#${row.id}`), row.en && row.en !== row.zh ? h('span', { class: 'en' }, row.en) : null),
                    h('td', { class: 'num' }, fmtQty(row.needed)),
                    h('td', { class: 'num' },
                      row.owned > 0
                        ? h('button', { type: 'button', class: 'link esi-owned-link', title: '点击查看各角色和位置的拥有数量', 'aria-expanded': open ? 'true' : 'false', onclick: () => actions.toggleOwnedDetail?.(row.id) }, fmtQty(row.owned))
                        : fmtQty(0),
                    ),
                    h('td', { class: 'num', style: row.toManufacture > 1e-9 ? { color: 'var(--warning)' } : null }, fmtQty(row.toManufacture)),
                    h('td', { class: 'num' }, fmtQty(row.surplus)),
                  ),
                ];
                if (open) {
                  const breakdown = assetBreakdown(snapList, row.id);
                  trs.push(
                    h('tr', { class: 'esi-owned-detail-row' },
                      h('td', { colspan: '5' },
                        h('div', { class: 'esi-owned-detail' },
                          ...breakdown.map((char) =>
                            h('div', { class: 'esi-owned-char' },
                              h('strong', null, char.name),
                              ...char.locations.map((loc) => h('span', { class: 'esi-owned-loc' }, `${loc.location}：${fmtQty(loc.qty)}`)),
                            ),
                          ),
                        ),
                      ),
                    ),
                  );
                }
                return trs;
              })),
            ),
          ),
        ),
      );
    }
  }
  nodes.push(
    h('div', { class: 'group esi-panel' },
      h('h3', null, '中间产物与已有资产', h('span', { class: 'muted' }, '按已同步角色的资产数量合计；列出已有产物和仍待制造的中间产物')),
      ...midNodes,
    ),
  );

  paint(...nodes);
}
