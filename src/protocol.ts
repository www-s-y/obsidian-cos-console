import type { Journal, Revision } from './types';
import { MAX_FILE_SIZE, PROTOCOL } from './types';
import { decode, hash, jsonBytes, pathKey } from './util';

const identifier = /^[a-z0-9-]{1,100}$/u;
const contentHash = /^[a-f0-9]{64}$/u;

export function parseJSON(bytes: Uint8Array, limit = 1024 * 1024): Record<string, unknown> {
  try {
    if (bytes.byteLength > limit) throw new Error();
    const value: unknown = JSON.parse(decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch { throw new Error('云端元数据无效、编码损坏或超过大小限制'); }
}

export function validateRevision(value: unknown): Revision {
  if (!value || typeof value !== 'object') throw new Error('日志缺少版本信息');
  const r = value as Record<string, unknown>;
  if (typeof r.id !== 'string' || !identifier.test(r.id) ||
      typeof r.entityId !== 'string' || !identifier.test(r.entityId) ||
      !Array.isArray(r.parents) || r.parents.length > 256 ||
      r.parents.some(p => typeof p !== 'string' || !identifier.test(p) || p === r.id) ||
      new Set(r.parents).size !== r.parents.length ||
      (r.kind !== 'file' && r.kind !== 'folder') || typeof r.path !== 'string' || r.path.length > 4096 ||
      typeof r.deleted !== 'boolean' || typeof r.size !== 'number' || !Number.isSafeInteger(r.size) || r.size < 0 || r.size > MAX_FILE_SIZE ||
      typeof r.author !== 'string' || !identifier.test(r.author) ||
      typeof r.createdAt !== 'string' || r.createdAt.length > 40 || !Number.isFinite(Date.parse(r.createdAt))) {
    throw new Error('版本元数据不符合协议 v1，已停止应用');
  }
  if (r.kind === 'folder' || r.deleted) {
    if (r.hash !== null || r.size !== 0) throw new Error('目录或删除版本包含无效的内容引用');
  } else if (typeof r.hash !== 'string' || !contentHash.test(r.hash)) throw new Error('文件版本缺少有效的 SHA-256');
  if (r.supersedes !== undefined && (!Array.isArray(r.supersedes) || r.supersedes.length > 256 || r.supersedes.some(id => typeof id !== 'string' || !identifier.test(id) || id === r.id))) throw new Error('冲突处理的来源记录无效');
  return {
    id: r.id, entityId: r.entityId, parents: [...r.parents] as string[], kind: r.kind,
    path: r.path, deleted: r.deleted, hash: r.hash as string | null, size: r.size,
    author: r.author, createdAt: r.createdAt,
    ...(r.supersedes ? { supersedes: [...r.supersedes] as string[] } : {}),
  };
}

export function parseJournal(bytes: Uint8Array, deviceId: string, sequence: number): Journal {
  const value = parseJSON(bytes);
  if (value.schema !== PROTOCOL) throw new Error('云端同步协议版本不受支持，请升级插件');
  if (value.deviceId !== deviceId || value.sequence !== sequence) throw new Error('日志内容与设备或序号不一致');
  return { schema: PROTOCOL, deviceId, sequence, revision: validateRevision(value.revision) };
}

export function equivalent(a: Revision, b: Revision): boolean {
  return a.path === b.path && a.kind === b.kind && a.deleted === b.deleted && a.hash === b.hash && a.size === b.size;
}

export function mergeRevision(a: Revision, b: Revision, result: Pick<Revision, 'path' | 'hash' | 'size' | 'deleted'>): Revision {
  const parents = [a.id, b.id].sort();
  const supersedes = [...new Set([...(a.supersedes ?? []), ...(b.supersedes ?? [])])].sort();
  const body = { entityId: a.entityId, parents, kind: a.kind, ...result, ...(supersedes.length ? { supersedes } : {}) };
  return {
    id: 'm-' + hash(jsonBytes(body)), ...body, author: 'auto',
    createdAt: [a.createdAt, b.createdAt].sort()[1],
  };
}

export class RevisionGraph {
  readonly revisions = new Map<string, Revision>();
  private readonly entities = new Map<string, Set<string>>();
  private readonly heads = new Map<string, Set<string>>();
  private readonly referenced = new Set<string>();

  add(revision: Revision): void {
    if (this.revisions.has(revision.id)) return;
    this.revisions.set(revision.id, revision);
    if (!this.entities.has(revision.entityId)) this.entities.set(revision.entityId, new Set());
    if (!this.heads.has(revision.entityId)) this.heads.set(revision.entityId, new Set());
    this.entities.get(revision.entityId)!.add(revision.id);
    for (const parent of revision.parents) { this.referenced.add(parent); this.heads.get(revision.entityId)!.delete(parent); }
    if (!this.referenced.has(revision.id)) this.heads.get(revision.entityId)!.add(revision.id);
  }

  entityIds(): string[] { return [...this.entities.keys()]; }
  tips(entityId: string): Revision[] {
    return [...(this.heads.get(entityId) ?? [])].sort().map(id => this.revisions.get(id)!);
  }
  history(entityId: string): Revision[] {
    return [...(this.entities.get(entityId) ?? [])].map(id => this.revisions.get(id)!)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  }
  byPath(): Map<string, Revision[]> {
    const result = new Map<string, Revision[]>();
    for (const entity of this.entityIds()) for (const revision of this.tips(entity)) {
      const key = pathKey(revision.path);
      const entries = result.get(key) ?? [];
      entries.push(revision); result.set(key, entries);
    }
    return result;
  }

  validate(): void {
    for (const revision of this.revisions.values()) for (const parentId of revision.parents) {
      const parent = this.revisions.get(parentId);
      if (!parent) throw new Error('版本依赖尚未收齐，保留本地文件，稍后重试');
      if (parent.entityId !== revision.entityId || parent.kind !== revision.kind) throw new Error('版本父子关系无效，已停止应用');
    }
    for (const revision of this.revisions.values()) for (const source of revision.supersedes ?? []) if (!this.revisions.has(source)) throw new Error('冲突解决的来源尚未收齐，暂不应用文件');
    // 迭代拓扑检查避免深层历史触发调用栈溢出。
    const pending = new Map<string, number>();
    const children = new Map<string, string[]>();
    for (const r of this.revisions.values()) {
      pending.set(r.id, r.parents.length);
      for (const parent of r.parents) {
        const list = children.get(parent) ?? []; list.push(r.id); children.set(parent, list);
      }
    }
    const queue = [...pending].filter(([, count]) => count === 0).map(([id]) => id);
    for (let index = 0; index < queue.length; index++) for (const child of children.get(queue[index]) ?? []) {
      const left = pending.get(child)! - 1; pending.set(child, left); if (!left) queue.push(child);
    }
    if (queue.length !== this.revisions.size) throw new Error('版本历史存在循环，已停止应用');
  }

  ancestors(id: string): Set<string> {
    const found = new Set<string>();
    const queue = [id];
    while (queue.length) {
      const current = queue.pop()!;
      if (found.has(current)) continue;
      found.add(current); queue.push(...(this.revisions.get(current)?.parents ?? []));
    }
    return found;
  }

  commonBase(a: Revision, b: Revision): Revision | undefined {
    const right = this.ancestors(b.id);
    const common = [...this.ancestors(a.id)].filter(id => right.has(id));
    const ancestors = new Set(common.flatMap(id => this.revisions.get(id)!.parents));
    const nearest = common.filter(id => !ancestors.has(id));
    return nearest.length === 1 ? this.revisions.get(nearest[0]) : undefined;
  }
}
