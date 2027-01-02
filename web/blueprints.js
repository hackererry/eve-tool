/** 当前方案所需蓝图（原图 / 拷贝图），以及全局角色实际持有的位置与 ME / TE。纯函数，无 DOM。 */

const nameOf = (route) => route?.zh || route?.en || `#${route?.id ?? ''}`;

/** 旧版同步把 quantity=-2 的拷贝图误当成原图，只有 format >= 2 的数据才可用。 */
const isCurrentBlueprintData = (data) => Number(data?.format) >= 2;

/** 所需蓝图的类别：普通制造原图、反应公式原图、发明产生的无原图拷贝图。 */
export const BLUEPRINT_GROUPS = [
  { key: 'manufacture', label: '制造蓝图（原图）', note: '普通 T1 / 势力等可研究或可购买的蓝图原图。' },
  { key: 'reaction', label: '反应公式（原图）', note: '反应配方需要持有反应公式原图。' },
  { key: 'invention', label: '发明蓝图（拷贝图，无原图）', note: '由发明产出，只需要蓝图拷贝图，没有可持有的原图；历史上极少数遗留原图不纳入统计。' },
  { key: 'copy', label: '其他拷贝图（无原图）', note: '只能使用蓝图拷贝图，没有可持有的原图。' },
];

/**
 * 从当前方案选中的制造 / 反应路线中找出需要的蓝图，并标出原图或拷贝图。
 * 拷贝图的份数取当前方案发明得到（或已有）的蓝图副本数量；没有发明信息时只标类型。
 * @param {Map<number, object>} routes 引擎返回的 materialRoutes
 * @param {Array<{productId:number, recipeBp:number, copies:number}>} [invention] 引擎的发明明细
 */
export function requiredBlueprints(routes, invention = []) {
  const seen = new Set();
  const rows = [];
  const invented = new Map((invention ?? []).map((item) => [`${item.productId}:${item.recipeBp}`, item]));
  for (const route of routes?.values?.() ?? []) {
    if (!route?.expandable || !route.bp) continue;
    const kind = route.bpo ? 'original' : 'copy';
    const blueprintId = Number(route.bp);
    const key = `${blueprintId}:${kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const reaction = route.method === 'reaction';
    const product = nameOf(route);
    const made = kind === 'copy' ? invented.get(`${route.id}:${route.bp}`) : null;
    const category = kind === 'original' ? (reaction ? 'reaction' : 'manufacture') : route.tech === 2 ? 'invention' : 'copy';
    rows.push({
      blueprintId,
      productId: route.id,
      product,
      en: route.en ?? '',
      method: route.method,
      kind,
      category,
      label: reaction ? `${product} 反应公式` : `${product} 蓝图`,
      copiesNeeded: made?.copies ?? null,
    });
  }
  rows.sort((a, b) => a.label.localeCompare(b.label, 'zh') || a.kind.localeCompare(b.kind) || a.blueprintId - b.blueprintId);
  return rows;
}

/** 按蓝图类别分组，空组不返回。 */
export function groupBlueprints(rows) {
  const list = rows ?? [];
  return BLUEPRINT_GROUPS.map((group) => ({
    ...group,
    items: list.filter((row) => row.category === group.key),
  })).filter((group) => group.items.length);
}

/** 只要需要原图的蓝图（保留旧调用方式）。 */
export const requiredBlueprintOriginals = (routes) => requiredBlueprints(routes).filter((bp) => bp.kind === 'original');

/**
 * 哪些角色持有某张蓝图：按角色和位置合并，同一位置下属性相同的只记数量。
 * 原图按 ME / TE 区分，拷贝图还要按剩余 run 数区分。
 * 旧快照没有对应数据时不返回；没有位置名称的旧数据用位置编号兜底。
 */
export function blueprintOwners(blueprintId, snapshots, kind = 'original') {
  const id = Number(blueprintId);
  const field = kind === 'copy' ? 'copies' : 'originals';
  const owners = [];
  for (const snapshot of snapshots ?? []) {
    const data = snapshot?.sections?.blueprints?.data;
    if (!isCurrentBlueprintData(data)) continue;
    const list = data[field];
    if (!Array.isArray(list)) continue;
    const found = list.filter((bp) => Number(bp?.typeId) === id);
    if (!found.length) continue;

    const byLocation = new Map();
    for (const bp of found) {
      const locationId = Number(bp.locationId) || null;
      const key = locationId ? `id:${locationId}` : `name:${bp.location || '未知位置'}`;
      const location = bp.location || (locationId ? `位置 #${locationId}` : '未知位置');
      const entry = byLocation.get(key) ?? { location, total: 0, variants: new Map() };
      const me = Math.max(0, Number(bp.materialEfficiency) || 0);
      const te = Math.max(0, Number(bp.timeEfficiency) || 0);
      const runs = kind === 'copy' ? Math.max(0, Number(bp.runs) || 0) : null;
      const variantKey = kind === 'copy' ? `${me}:${te}:${runs}` : `${me}:${te}`;
      const variant = entry.variants.get(variantKey) ?? { me, te, ...(kind === 'copy' ? { runs } : {}), count: 0 };
      variant.count++;
      entry.variants.set(variantKey, variant);
      entry.total++;
      byLocation.set(key, entry);
    }
    owners.push({
      characterId: snapshot.characterId,
      name: snapshot.name || `角色 #${snapshot.characterId}`,
      locations: [...byLocation.values()]
        .map((entry) => ({
          location: entry.location,
          total: entry.total,
          variants: [...entry.variants.values()].sort((a, b) => b.me - a.me || b.te - a.te || (b.runs ?? 0) - (a.runs ?? 0)),
        }))
        .sort((a, b) => b.total - a.total || a.location.localeCompare(b.location, 'zh')),
    });
  }
  return owners;
}

/** 已同步对应蓝图数据的角色快照数量。 */
export function blueprintSyncCount(snapshots, kind = 'original') {
  const field = kind === 'copy' ? 'copies' : 'originals';
  return (snapshots ?? []).filter((snapshot) => {
    const data = snapshot?.sections?.blueprints?.data;
    return isCurrentBlueprintData(data) && Array.isArray(data[field]);
  }).length;
}

/** 有蓝图快照但仍使用旧分类格式、需要重新同步的角色数量。 */
export function blueprintStaleCount(snapshots) {
  return (snapshots ?? []).filter((snapshot) => {
    const data = snapshot?.sections?.blueprints?.data;
    return data && !isCurrentBlueprintData(data);
  }).length;
}

/** 某张蓝图在各角色处的原图 / 拷贝图总数，用于库存总览区分两者。 */
export function blueprintOwnedCounts(blueprintId, snapshots) {
  const id = Number(blueprintId);
  let originals = 0;
  let copies = 0;
  let originalData = false;
  let copyData = false;
  for (const snapshot of snapshots ?? []) {
    const data = snapshot?.sections?.blueprints?.data;
    if (!isCurrentBlueprintData(data)) continue;
    if (Array.isArray(data.originals)) {
      originalData = true;
      originals += data.originals.filter((bp) => Number(bp?.typeId) === id).length;
    }
    if (Array.isArray(data?.copies)) {
      copyData = true;
      copies += data.copies.filter((bp) => Number(bp?.typeId) === id).length;
    }
  }
  return { originals, copies, originalData, copyData };
}
