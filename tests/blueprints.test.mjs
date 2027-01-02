import assert from 'node:assert/strict';
import test from 'node:test';
import { blueprintOwnedCounts, blueprintOwners, blueprintStaleCount, blueprintSyncCount, groupBlueprints, requiredBlueprintOriginals, requiredBlueprints } from '../web/blueprints.js';
import { inventoryOverviewRows } from '../web/inventory.js';

test('当前方案列出所需蓝图并标出原图或拷贝图，拷贝图带方案所需份数', () => {
  const routes = new Map([
    [1, { id: 1, zh: '成品', expandable: true, bpo: false, bp: 11, method: 'manufacture', tech: 2 }],
    [2, { id: 2, zh: '组件', expandable: true, bpo: true, bp: 22, method: 'manufacture' }],
    [3, { id: 3, zh: '燃料块', expandable: true, bpo: true, bp: 22, method: 'manufacture' }],
    [4, { id: 4, zh: '反应物', expandable: true, bpo: true, bp: 33, method: 'reaction' }],
    [5, { id: 5, zh: '外购件', expandable: false, bpo: true, bp: 44, method: 'buy' }],
  ]);
  const rows = requiredBlueprints(routes, [{ productId: 1, recipeBp: 11, copies: 3 }]);
  const byId = new Map(rows.map((row) => [row.blueprintId, row]));
  assert.equal(rows.length, 3);
  assert.equal(byId.get(11).kind, 'copy');
  assert.equal(byId.get(11).category, 'invention');
  assert.equal(byId.get(11).copiesNeeded, 3);
  assert.equal(byId.get(22).kind, 'original');
  assert.equal(byId.get(33).label, '反应物 反应公式');
  assert.deepEqual(requiredBlueprintOriginals(routes).map((row) => row.blueprintId), [33, 22]);
  assert.deepEqual(groupBlueprints(rows).map((group) => [group.key, group.items.map((row) => row.blueprintId)]), [
    ['manufacture', [22]],
    ['reaction', [33]],
    ['invention', [11]],
  ]);
});

test('蓝图持有情况按角色和位置合并，原图按 ME / TE、拷贝图按 ME / TE / runs 记数量', () => {
  const snapshots = [
    { characterId: 1, name: '甲', sections: { blueprints: { data: { format: 2,
      originals: [
        { typeId: 22, locationId: 1, location: '吉他 IV', materialEfficiency: 10, timeEfficiency: 20 },
        { typeId: 22, locationId: 1, location: '吉他 IV', materialEfficiency: 10, timeEfficiency: 20 },
        { typeId: 22, locationId: 1, location: '吉他 IV', materialEfficiency: 6, timeEfficiency: 12 },
        { typeId: 22, locationId: 2, location: '佩里', materialEfficiency: 2, timeEfficiency: 4 },
      ],
      copies: [
        { typeId: 22, locationId: 1, location: '吉他 IV', materialEfficiency: 2, timeEfficiency: 4, runs: 10 },
        { typeId: 22, locationId: 1, location: '吉他 IV', materialEfficiency: 2, timeEfficiency: 4, runs: 10 },
        { typeId: 22, locationId: 1, location: '吉他 IV', materialEfficiency: 2, timeEfficiency: 4, runs: 5 },
      ],
    } } } },
    { characterId: 2, name: '乙', sections: { blueprints: { data: { format: 2, originals: [], copies: [] } } } },
    { characterId: 3, name: '丙', sections: { blueprints: { data: null } } },
    { characterId: 4, name: '丁', sections: { blueprints: { data: { format: 1, originals: [{ typeId: 22, locationId: 9, location: '旧位置', materialEfficiency: 2, timeEfficiency: 4 }], copies: [] } } } },
  ];
  assert.equal(blueprintSyncCount(snapshots), 2);
  const owners = blueprintOwners(22, snapshots);
  assert.equal(owners.length, 1);
  assert.equal(owners[0].name, '甲');
  assert.deepEqual(owners[0].locations, [
    { location: '吉他 IV', total: 3, variants: [{ me: 10, te: 20, count: 2 }, { me: 6, te: 12, count: 1 }] },
    { location: '佩里', total: 1, variants: [{ me: 2, te: 4, count: 1 }] },
  ]);
  const copyOwners = blueprintOwners(22, snapshots, 'copy');
  assert.deepEqual(copyOwners[0].locations, [
    { location: '吉他 IV', total: 3, variants: [{ me: 2, te: 4, runs: 10, count: 2 }, { me: 2, te: 4, runs: 5, count: 1 }] },
  ]);
  assert.equal(blueprintStaleCount(snapshots), 1);
  assert.deepEqual(blueprintOwnedCounts(22, snapshots), { originals: 4, copies: 3, originalData: true, copyData: true });
  assert.deepEqual(blueprintOwners(99, snapshots), []);
});

test('全部库存按数量排序并带上物品名称和类别', () => {
  const types = new Map([[34, { zh: '三钛合金', en: 'Tritanium', cls: 'mineral' }]]);
  const rows = inventoryOverviewRows(new Map([[34, 100], [35, 5]]), types);
  assert.deepEqual(rows.map((row) => [row.id, row.zh, row.cls, row.qty, row.known]), [
    [34, '三钛合金', 'mineral', 100, true],
    [35, '', 'other', 5, false],
  ]);
});
