import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('工作区历史：方案集合变化或间隔够长时保留快照，恢复前先存当前版本', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-workspace-'));
  const file = join(dir, 'workspace.json');
  let clock = Date.parse('2026-12-29T00:00:00Z');
  const store = new WorkspaceStore({ file, now: () => new Date(clock).toISOString() });
  try {
    store.save({ baseRev: 0, state: sampleState(), plans: samplePlans() }); // rev1：文件原本不存在，不需要快照
    assert.equal(store.history().length, 0);
    clock += 11 * 60_000; // 超过 10 分钟，保存前给 rev1 留快照
    store.save({ baseRev: 1, state: sampleState(), plans: samplePlans() });
    let items = store.history();
    assert.equal(items.length, 1);
    assert.equal(items[0].rev, 1);
    assert.equal(items[0].plans[0].name, '方案 A');
    // 方案集合变化（新增方案）立即快照 rev2，不等 10 分钟
    clock += 1000;
    const plans2 = samplePlans();
    plans2.plans.push({ id: 'p2', name: '方案 B', updatedAt: 456, data: { products: [] } });
    store.save({ baseRev: 2, state: sampleState(), plans: plans2 }); // rev3：新增方案，保存前给 rev2 留快照
    items = store.history();
    assert.equal(items.length, 2);
    assert.equal(items[0].rev, 2);
    assert.deepEqual(items[0].plans.map((p) => p.id), ['p1']);
    // 再删掉方案 B：保存前给 rev3（含 A、B）留快照，不等 10 分钟
    clock += 1000;
    store.save({ baseRev: 3, state: sampleState(), plans: samplePlans() }); // rev4
    items = store.history();
    assert.equal(items.length, 3);
    assert.equal(items[0].rev, 3);
    assert.deepEqual(items[0].plans.map((p) => p.id), ['p1', 'p2']);
    // 整体恢复刚才那份含 A、B 的快照：恢复前先给当前 rev4 存一份快照
    const restored = store.restore(items[0].id);
    assert.equal(restored.rev, 5);
    assert.deepEqual(store.read().plans.plans.map((p) => p.id), ['p1', 'p2']);
    assert.equal(store.history().length, 4); // 恢复前又存了一份 rev4
    // 历史 id 不允许路径穿越
    assert.throws(() => store.readHistory('../workspace.json'), WorkspaceValidationError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('工作区文件损坏时覆盖前会保留原始快照', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eve-workspace-'));
  const file = join(dir, 'workspace.json');
  writeFileSync(file, '{broken', 'utf8');
  const store = new WorkspaceStore({ file, now: () => '2026-12-29T00:00:00.000Z' });
  try {
    store.save({ baseRev: 0, state: sampleState(), plans: samplePlans() });
    const items = store.history();
    assert.equal(items.length, 0); // 损坏的快照不列入列表
    const names = readdirSync(join(dir, 'workspace-history'));
    assert.equal(names.length, 1);
    assert.equal(readFileSync(join(dir, 'workspace-history', names[0]), 'utf8'), '{broken');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
