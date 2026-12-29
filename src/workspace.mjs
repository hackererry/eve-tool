/**
 * 工作区（方案库 + 自动保存的设置/角色状态）的服务端持久化。
 *
 * 所有前端用户的个人数据（方案、设置、生产清单、角色等）统一存成一个 JSON 文件
 * （默认 data/workspace.json），每次保存带递增的 rev，用来发现其他页面 / 设备的并发修改。
 * 写入使用临时文件 + 原子重命名，避免写一半损坏文件。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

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

export class WorkspaceStore {
  /**
   * @param {object} args
   * @param {string} args.file JSON 文件路径
   * @param {() => string} [args.now] 当前时间（ISO 字符串），测试可替换
   */
  constructor({ file, now = () => new Date().toISOString() }) {
    this.file = file;
    this.now = now;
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
    const dir = dirname(this.file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(next), 'utf8');
    renameSync(tmp, this.file);
    return next;
  }
}
