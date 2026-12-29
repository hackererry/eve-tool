import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WorkspaceConflictError, WorkspaceStore, WorkspaceValidationError, normalizeWorkspacePlans, normalizeWorkspaceState } from '../src/workspace.mjs';

const withTmpStore = (fn, initialContent = null) => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-workspace-'));
  const file = join(dir, 'workspace.json');
  if (initialContent != null) writeFileSync(file, initialContent, 'utf8');
  const store = new WorkspaceStore({ file, now: () => '2026-12-29T00:00:00.000Z' });
  try {
    return fn(store, file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const sampleState = () => ({
  settings: { mode: 'make' },
  hubId: 'jita',
  products: [{ id: 2456, qty: 3 }],
  decisions: { 2456: { kind: 'make' } },
  system: null,
  characters: [{ id: 'c1', name: '角色 1', skills: {} }],
  junk: 'ignored',
});

const samplePlans = () => ({
  version: 1,
  activeId: 'p1',
  plans: [{ id: 'p1', name: '方案 A', updatedAt: 123, data: { products: [{ id: 2456, qty: 3 }] } }],
});

test('工作区文件不存在或损坏时返回空工作区', () => {
  withTmpStore((store) => {
    assert.deepEqual(store.read(), { version: 1, rev: 0, updatedAt: null, state: null, plans: null });
  });
  withTmpStore(
    (store) => {
      assert.equal(store.read().rev, 0);
      assert.equal(store.read().state, null);
    },
    '{not json',
  );
});

test('保存后 rev 递增并落盘，读取能拿回同样的数据', () => {
  withTmpStore((store, file) => {
    const saved = store.save({ baseRev: 0, state: sampleState(), plans: samplePlans() });
    assert.equal(saved.rev, 1);
    assert.equal(saved.updatedAt, '2026-12-29T00:00:00.000Z');
    assert.equal(saved.state.junk, undefined, '未知字段会被忽略');
    assert.ok(existsSync(file));
    const disk = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(disk.rev, 1);

    const read = store.read();
    assert.equal(read.rev, 1);
    assert.deepEqual(read.state, {
      settings: { mode: 'make' },
      hubId: 'jita',
      products: [{ id: 2456, qty: 3 }],
      decisions: { 2456: { kind: 'make' } },
      system: null,
      characters: [{ id: 'c1', name: '角色 1', skills: {} }],
    });
    assert.deepEqual(read.plans, samplePlans());

    const second = store.save({ baseRev: 1, state: sampleState(), plans: { version: 1, activeId: null, plans: [] } });
    assert.equal(second.rev, 2);
    assert.equal(store.read().plans.activeId, null);
  });
});

test('baseRev 与当前版本不一致时抛出冲突并附带当前数据', () => {
  withTmpStore((store) => {
    store.save({ baseRev: 0, state: sampleState(), plans: samplePlans() });
    assert.throws(
      () => store.save({ baseRev: 0, state: null, plans: null }),
      (err) => err instanceof WorkspaceConflictError && err.current.rev === 1 && err.current.plans.activeId === 'p1',
    );
    assert.equal(store.read().rev, 1, '冲突时不应覆盖文件');
  });
});

test('校验 state、plans 与 baseRev', () => {
  assert.equal(normalizeWorkspaceState(null), null);
  assert.throws(() => normalizeWorkspaceState('bad'), WorkspaceValidationError);
  assert.throws(() => normalizeWorkspacePlans({ plans: 'bad' }), WorkspaceValidationError);
  // 无效方案和不存在的 activeId 会被丢弃 / 置空
  assert.deepEqual(normalizeWorkspacePlans({ version: 2, activeId: 'missing', plans: [{ id: '', data: {} }, { id: 'ok', data: {}, name: 'x', extra: 1 }, 'bad'] }), {
    version: 2,
    activeId: null,
    plans: [{ id: 'ok', name: 'x', updatedAt: 0, data: {} }],
  });
  withTmpStore((store) => {
    assert.throws(() => store.save({ baseRev: -1, state: null, plans: null }), WorkspaceValidationError);
    assert.throws(() => store.save({ baseRev: '0', state: null, plans: null }), WorkspaceValidationError);
  });
});
