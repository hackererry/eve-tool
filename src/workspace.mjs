/**
 * 工作区（方案库 + 自动保存的设置/角色状态）的服务端持久化。
 *
 * 所有前端用户的个人数据（方案、设置、生产清单、角色等）统一存成一个 JSON 文件
 * （默认 data/workspace.json），每次保存带递增的 rev，用来发现其他页面 / 设备的并发修改。
 * 写入使用临时文件 + 原子重命名，避免写一半损坏文件。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const WORKSPACE_VERSION = 1;

const isPlainObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

export class WorkspaceValidationError extends Error {}

export class WorkspaceConflictError extends Error {
  constructor(current) {
    super('数据已被其他页面或设备更新');
    this.current = current;
  }
}

/** 校验 state：允许为空，非空时必须是对象，且只保留已知字段。 */
export function normalizeWorkspaceState(value) {
  if (value == null) return null;
  if (!isPlainObject(value)) throw new WorkspaceValidationError('state 必须是对象');
  const out = {};
  if (isPlainObject(value.settings)) out.settings = value.settings;
  if (typeof value.hubId === 'string') out.hubId = value.hubId;
  if (Array.isArray(value.products)) out.products = value.products.filter(isPlainObject);
  if (isPlainObject(value.decisions)) out.decisions = value.decisions;
  out.system = isPlainObject(value.system) ? value.system : null;
  if (Array.isArray(value.characters)) out.characters = value.characters.filter(isPlainObject);
  if (isPlainObject(value.planetaryPlan)) out.planetaryPlan = value.planetaryPlan;
  return out;
}

/** 校验方案库：允许为空，非空时必须是带 plans 数组的对象。 */
export function normalizeWorkspacePlans(value) {
  if (value == null) return null;
  if (!isPlainObject(value) || !Array.isArray(value.plans)) throw new WorkspaceValidationError('plans 必须是带 plans 数组的对象');
  const plans = value.plans.filter((plan) => isPlainObject(plan) && typeof plan.id === 'string' && plan.id && isPlainObject(plan.data));
  const activeId = plans.some((plan) => plan.id === value.activeId) ? value.activeId : null;
  return {
    version: Number.isInteger(value.version) && value.version > 0 ? value.version : 1,
    activeId,
    plans: plans.map((plan) => ({
      id: plan.id,
      name: String(plan.name ?? ''),
      updatedAt: Number(plan.updatedAt) || 0,
      data: plan.data,
    })),
  };
}

/** 历史快照：距上次快照超过这个间隔、或方案集合变化（新增 / 删除方案）时保存当前版本。 */
const HISTORY_INTERVAL_MS = 10 * 60_000;
/** 历史快照最多保留这么多份。 */
const HISTORY_MAX = 60;

export class WorkspaceStore {
  /**
   * @param {object} args
   * @param {string} args.file JSON 文件路径
   * @param {() => string} [args.now] 当前时间（ISO 字符串），测试可替换
   * @param {string} [args.historyDir] 历史快照目录，默认与工作区文件同级的 workspace-history
   */
  constructor({ file, now = () => new Date().toISOString(), historyDir = null }) {
    this.file = file;
    this.now = now;
    this.historyDir = historyDir ?? join(dirname(file), 'workspace-history');
    this.lastSnapshotMs = 0;
  }

  /** 原样读取工作区文件文本；文件不存在返回 null。保存前用作历史快照的来源（即使内容损坏也保留）。 */
  readRaw() {
    if (!existsSync(this.file)) return null;
    try {
      return readFileSync(this.file, 'utf8');
    } catch {
      return null;
    }
  }

  /** 生成一份当前文件的历史快照，并清理过旧的多余快照。 */
  writeSnapshot(nowIso, rev, raw) {
    if (raw == null) return null;
    if (!existsSync(this.historyDir)) mkdirSync(this.historyDir, { recursive: true });
    const stamp = String(nowIso).replace(/[:.]/g, '-');
    let name = `${stamp}-r${rev}.json`;
    for (let i = 2; existsSync(join(this.historyDir, name)); i++) name = `${stamp}-r${rev}-${i}.json`;
    const target = join(this.historyDir, name);
    writeFileSync(target, raw, 'utf8');
    this.lastSnapshotMs = Date.parse(nowIso) || Date.now();
    this.pruneHistory();
    return name;
  }

  pruneHistory() {
    if (!existsSync(this.historyDir)) return;
    const files = readdirSync(this.historyDir)
      .filter((name) => name.endsWith('.json'))
      .sort();
    for (const name of files.slice(0, Math.max(0, files.length - HISTORY_MAX))) {
      try {
        unlinkSync(join(this.historyDir, name));
      } catch {
        /* 清理失败不影响保存 */
      }
    }
  }

  /** 保存前判断是否需要给当前版本拍快照：文件损坏、方案集合变化、或距上次快照已超过 10 分钟。 */
  shouldSnapshot(current, raw, nextPlans) {
    if (raw == null) return false;
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return true; // 文件已损坏：覆盖前先保留下来
    }
    if (!isPlainObject(parsed) || !(Number.isInteger(parsed.rev) && parsed.rev > 0)) return true;
    const beforeIds = new Set((parsed.plans?.plans ?? []).map((p) => p?.id).filter(Boolean));
    const afterIds = new Set((nextPlans?.plans ?? []).map((p) => p.id));
    if (beforeIds.size !== afterIds.size || [...beforeIds].some((id) => !afterIds.has(id))) return true;
    if (!this.lastSnapshotMs) {
      // 重启后从历史目录里最新一份快照的时间继续判断
      try {
        const latest = readdirSync(this.historyDir).filter((name) => name.endsWith('.json')).sort().at(-1);
        if (latest) this.lastSnapshotMs = statSync(join(this.historyDir, latest)).mtimeMs;
      } catch {
        this.lastSnapshotMs = 0;
      }
    }
    const nowMs = Date.parse(this.now()) || Date.now();
    return nowMs - this.lastSnapshotMs >= HISTORY_INTERVAL_MS;
  }

  /** 历史快照列表（新的在前）：时间、版本号、各方案的名称与成品数。 */
  history() {
    if (!existsSync(this.historyDir)) return [];
    const items = [];
    for (const name of readdirSync(this.historyDir).filter((f) => f.endsWith('.json')).sort().reverse()) {
      const path = join(this.historyDir, name);
      try {
        const stat = statSync(path);
        const data = JSON.parse(readFileSync(path, 'utf8'));
        if (!isPlainObject(data)) continue;
        items.push({
          id: name,
          createdAt: stat.mtime.toISOString(),
          rev: Number.isInteger(data.rev) ? data.rev : null,
          updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
          plans: (data.plans?.plans ?? []).map((p) => ({ id: p.id, name: String(p.name ?? ''), products: Array.isArray(p.data?.products) ? p.data.products.length : 0 })),
        });
      } catch {
        /* 损坏的快照不列入列表，文件本身保留 */
      }
    }
    return items;
  }

  /** 读取某份历史快照的完整内容；id 只允许历史目录里的文件名。 */
  readHistory(id) {
    if (typeof id !== 'string' || !id || basename(id) !== id || !id.endsWith('.json')) throw new WorkspaceValidationError('历史版本 id 无效');
    const path = join(this.historyDir, id);
    if (!existsSync(path)) throw new WorkspaceValidationError('找不到该历史版本');
    let data;
    try {
      data = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      throw new WorkspaceValidationError('该历史版本文件已损坏');
    }
    if (!isPlainObject(data)) throw new WorkspaceValidationError('该历史版本文件已损坏');
    return data;
  }

  /** 把某份历史快照整体恢复：恢复前先把当前版本也存一份快照，恢复后版本号继续递增。 */
  restore(id) {
    const snapshot = this.readHistory(id);
    const rawCurrent = this.readRaw();
    const current = this.read();
    if (rawCurrent != null) this.writeSnapshot(this.now(), current.rev, rawCurrent);
    const next = {
      version: WORKSPACE_VERSION,
      rev: current.rev + 1,
      updatedAt: this.now(),
      state: normalizeWorkspaceState(snapshot.state ?? null),
      plans: normalizeWorkspacePlans(snapshot.plans ?? null),
    };
    const dir = dirname(this.file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(next), 'utf8');
    renameSync(tmp, this.file);
    return next;
  }

  empty() {
    return { version: WORKSPACE_VERSION, rev: 0, updatedAt: null, state: null, plans: null };
  }

  /** 读取当前工作区；文件不存在或损坏时返回空工作区。 */
  read() {
    if (!existsSync(this.file)) return this.empty();
    let raw;
    try {
      raw = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      return this.empty();
    }
    if (!isPlainObject(raw)) return this.empty();
    const rev = Number.isInteger(raw.rev) && raw.rev >= 0 ? raw.rev : 0;
    if (!rev) return this.empty();
    let state = null;
    let plans = null;
    try {
      state = normalizeWorkspaceState(raw.state ?? null);
      plans = normalizeWorkspacePlans(raw.plans ?? null);
    } catch {
      /* 文件内容不合规范时当作空字段处理，不阻塞读取 */
    }
    return {
      version: WORKSPACE_VERSION,
      rev,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
      state,
      plans,
    };
  }

  /**
   * 保存工作区。baseRev 必须等于当前 rev，否则抛出 WorkspaceConflictError（附带当前数据）。
   * @returns {{version:number, rev:number, updatedAt:string, state:object|null, plans:object|null}}
   */
  save({ baseRev, state, plans }) {
    if (!Number.isInteger(baseRev) || baseRev < 0) throw new WorkspaceValidationError('baseRev 必须是非负整数');
    const current = this.read();
    if (baseRev !== current.rev) throw new WorkspaceConflictError(current);
    const next = {
      version: WORKSPACE_VERSION,
      rev: current.rev + 1,
      updatedAt: this.now(),
      state: normalizeWorkspaceState(state),
      plans: normalizeWorkspacePlans(plans),
    };
    // 覆盖前按规则保留一份当前版本的历史快照（文件损坏时无条件保留）
    const raw = this.readRaw();
    if (this.shouldSnapshot(current, raw, next.plans)) this.writeSnapshot(next.updatedAt, current.rev, raw);
    const dir = dirname(this.file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(next), 'utf8');
    renameSync(tmp, this.file);
    return next;
  }
}
