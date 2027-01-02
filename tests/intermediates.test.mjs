import assert from 'node:assert/strict';
import test from 'node:test';
import { MANUFACTURE_GROUPS, manufactureGroupOf } from '../web/intermediates.js';

test('制造的中间产物按组件、燃料块、T1设备、其他分类', () => {
  assert.deepEqual(MANUFACTURE_GROUPS.map((g) => g.label), ['组件', '燃料块', 'T1设备', '其他']);
  assert.equal(manufactureGroupOf({ cls: 'component', tech: 1 }), 'component');
  assert.equal(manufactureGroupOf({ cls: 'component', tech: 0 }), 'component');
  assert.equal(manufactureGroupOf({ cls: 'fuel_block', tech: 0 }), 'fuel');
  assert.equal(manufactureGroupOf({ cls: 'other', tech: 1 }), 't1');
  assert.equal(manufactureGroupOf({ cls: 'other', tech: 2 }), 'other');
  assert.equal(manufactureGroupOf({ cls: 'other', tech: null }), 'other');
  assert.equal(manufactureGroupOf(null), 'other');
});
