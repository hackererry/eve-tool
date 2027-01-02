/** 库存与清单外购物料的比较。纯函数，无 DOM / 网络。 */

/** 把所有角色资产快照按物品类型相加。 */
export function totalAssets(snapshots) {
  const totals = new Map();
  let characters = 0;
  for (const snapshot of snapshots ?? []) {
    const data = snapshot?.sections?.assets?.data;
    if (!data?.totals) continue;
    characters++;
    for (const [typeId, qty] of Object.entries(data.totals)) {
      const id = Number(typeId);
      const amount = Number(qty);
      if (!Number.isSafeInteger(id) || !(amount > 0)) continue;
      totals.set(id, (totals.get(id) ?? 0) + amount);
    }
  }
  return { totals, characters };
}

/**
 * 清单外购物料 vs 已有资产。
 * @param {Array<{id:number, zh?:string, en?:string, cls?:string, qty:number, cost?:number}>} purchases
 * @param {Array} snapshots
 * @returns {{rows:Array, ownedCharacters:number, missingCount:number}}
 */
export function compareInventory(purchases, snapshots) {
  const { totals, characters } = totalAssets(snapshots);
  const rows = (purchases ?? []).map((item) => {
    const needed = Math.max(0, Number(item.qty) || 0);
    const owned = totals.get(item.id) ?? 0;
    return {
      ...item,
      needed,
      owned,
      missing: Math.max(0, needed - owned),
      surplus: Math.max(0, owned - needed),
    };
  });
  rows.sort((a, b) => b.missing - a.missing || b.needed - a.needed || a.id - b.id);
  return { rows, ownedCharacters: characters, missingCount: rows.filter((r) => r.missing > 1e-9).length };
}

/** 外购物料分类（按优先级）：行星材料、矿物、月矿、冰矿、发明材料等。 */
export const INVENTORY_GROUPS = [
  { key: 'planetary', label: '行星材料', classes: ['pi0', 'pi1', 'pi2', 'pi3', 'pi4'] },
  { key: 'mineral', label: '矿物', classes: ['mineral', 'ore'] },
  { key: 'moon', label: '月矿', classes: ['moon_ore', 'moon_raw', 'moon_processed', 'moon_advanced'] },
  { key: 'ice', label: '冰矿', classes: ['ice_ore', 'ice_product'] },
  { key: 'invention', label: '发明材料', classes: ['datacore', 'decryptor', 'relic'] },
  { key: 'gas', label: '气云', classes: ['gas'] },
  { key: 'component', label: '组件', classes: ['component'] },
  { key: 'blueprint', label: '蓝图', classes: ['blueprint'] },
  { key: 'other', label: '其他材料', classes: [] },
];

/** 全部库存按物品列出：数量从多到少，名称和类别来自类型资料。 */
export function inventoryOverviewRows(totals, typeInfo) {
  const lookup = (id) => (typeInfo instanceof Map ? typeInfo.get(id) : typeInfo?.[id]);
  const rows = [];
  for (const [typeId, qty] of totals ?? []) {
    const amount = Number(qty);
    if (!(amount > 0)) continue;
    const info = lookup(typeId);
    rows.push({
      id: Number(typeId),
      zh: info?.zh ?? '',
      en: info?.en ?? `#${typeId}`,
      cls: info?.cls ?? 'other',
      qty: amount,
      known: !!info,
    });
  }
  rows.sort((a, b) => b.qty - a.qty || String(a.zh || a.en).localeCompare(String(b.zh || b.en), 'zh') || a.id - b.id);
  return rows;
}

/** 把已排好序的库存对比行分到各材料类别；空类别不返回。 */
export function groupInventoryRows(rows) {
  const classToGroup = new Map();
  for (const group of INVENTORY_GROUPS) for (const cls of group.classes) classToGroup.set(cls, group.key);
  const buckets = new Map(INVENTORY_GROUPS.map((group) => [group.key, { ...group, items: [] }]));
  for (const row of rows ?? []) {
    const key = classToGroup.get(row.cls) ?? 'other';
    buckets.get(key).items.push(row);
  }
  return INVENTORY_GROUPS.map((group) => buckets.get(group.key)).filter((group) => group.items.length);
}

/** 某个物品种类在各角色、各位置的持有数量。旧快照没有位置明细时给出提示。 */
export function assetBreakdown(snapshots, typeId) {
  const id = Number(typeId);
  const groups = [];
  for (const snapshot of snapshots ?? []) {
    const data = snapshot?.sections?.assets?.data;
    if (!data) continue;
    const total = Number(data.totals?.[id] ?? data.totals?.[String(id)] ?? 0);
    if (!(total > 0)) continue;
    const locations = new Map();
    for (const holding of data.holdings ?? []) {
      if (Number(holding?.typeId) !== id || !(Number(holding.qty) > 0)) continue;
      const location = String(holding.location || '未知位置');
      locations.set(location, (locations.get(location) ?? 0) + Number(holding.qty));
    }
    const list = locations.size
      ? [...locations].map(([location, qty]) => ({ location, qty })).sort((a, b) => b.qty - a.qty || a.location.localeCompare(b.location))
      : [{ location: '旧快照没有位置信息，请重新手动同步这个角色', qty: total }];
    groups.push({
      characterId: snapshot.characterId,
      name: snapshot.name || `角色 #${snapshot.characterId}`,
      total,
      locations: list,
    });
  }
  return groups.sort((a, b) => b.total - a.total || String(a.name).localeCompare(String(b.name), 'zh'));
}

/** 当前清单里自制的中间产物 vs 已有资产：给出已有数量、仍待制造数量和多余数量。 */
export function compareIntermediates(items, snapshots) {
  const { totals, characters } = totalAssets(snapshots);
  const rows = (items ?? []).map((item) => {
    const needed = Math.max(0, Number(item.qty) || 0);
    const owned = totals.get(item.id) ?? 0;
    return {
      ...item,
      needed,
      owned,
      toManufacture: Math.max(0, needed - owned),
      surplus: Math.max(0, owned - needed),
    };
  });
  rows.sort((a, b) => b.toManufacture - a.toManufacture || b.needed - a.needed || a.id - b.id);
  return { rows, ownedCharacters: characters, toManufactureCount: rows.filter((r) => r.toManufacture > 1e-9).length };
}
