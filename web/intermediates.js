/** 自制中间产物的分类：反应产物按一级 / 二级，制造的按组件、燃料块、T1设备、其他。纯函数，无 DOM。 */

export const MANUFACTURE_GROUPS = [
  { key: 'component', label: '组件' },
  { key: 'fuel', label: '燃料块' },
  { key: 't1', label: 'T1设备' },
  { key: 'other', label: '其他' },
];

export const INTERMEDIATE_GROUPS = [
  { key: 'reaction1', label: '一级反应产物（moon_processed）', short: '一级反应' },
  { key: 'reaction2', label: '二级反应产物（moon_advanced）', short: '二级反应' },
  ...MANUFACTURE_GROUPS.map((group) => ({ ...group, short: group.label })),
];

export function manufactureGroupOf(item) {
  if (item?.cls === 'component') return 'component';
  if (item?.cls === 'fuel_block') return 'fuel';
  if (Number(item?.tech) === 1) return 't1';
  return 'other';
}

export function intermediateGroupOf(item) {
  if (item?.k === 'reaction') return item.cls === 'moon_processed' ? 'reaction1' : 'reaction2';
  if (item?.k === 'manufacture') return manufactureGroupOf(item);
  return null;
}

/** 按固定顺序分组，空组不返回。 */
export function groupIntermediates(items) {
  const list = items ?? [];
  return INTERMEDIATE_GROUPS.map((group) => ({
    ...group,
    items: list.filter((item) => intermediateGroupOf(item) === group.key),
  })).filter((group) => group.items.length);
}
