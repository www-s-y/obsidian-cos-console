import type { Baseline, Conflict, Device, FileEntry, Issue, LocalVault, ObjectStorage, Revision, StageItem, SyncStatus, Trace } from './types';
import { MAX_FILE_SIZE, PROTOCOL } from './types';
import { RepositoryDB } from './database';
import { parseJSON, parseJournal, RevisionGraph, validateRevision } from './protocol';
import { safeMerge } from './merge';
import { inspectRepository } from './audit';
import { decode, encode, errorMessage, excluded, hash, isChild, jsonBytes, LocalChangedError, pathError, pathKey, pauseUI, same, sequenceKey, uuid } from './util';

export class SyncEngine {
  readonly graph = new RevisionGraph();
  readonly devices = new Map<string, Device>();
  readonly baselines = new Map<string, Baseline>();
  readonly traces: Trace[] = [];
  readonly status: SyncStatus = { phase: '等待手动同步', pendingUploads: 0, pendingDownloads: 0, conflicts: 0, issues: [], busy: false };
  private readonly dirty = new Map<string, number>();
  private readonly moves: { from: string; to: string }[] = [];
  private readonly issues = new Map<string, Issue>();
  private tail: Promise<unknown> = Promise.resolve();
  private registered = false;
  private stopped = false;

  constructor(
    readonly db: RepositoryDB, private readonly remote: ObjectStorage, private readonly vault: LocalVault,
    private readonly configDir = '.obsidian', private readonly changed: () => void = () => {},
  ) {}

  async load(): Promise<void> {
    for (const revision of await this.db.revisions()) this.graph.add(validateRevision(revision));
    for (const baseline of await this.db.baselines()) {
      if (!this.graph.revisions.has(baseline.revisionId)) throw new Error('本地基线缺少对应版本，请先导出诊断信息');
      this.baselines.set(baseline.entityId, baseline);
    }
    this.status.pendingUploads = (await this.db.outbox()).length;
    this.status.lastSuccess = await this.db.meta<string>('lastSuccess');
    this.moves.push(...(await this.db.meta<{ from: string; to: string }[]>('moves') ?? []));
    this.devices.set(this.db.device.id, this.db.device);
  }

  markDirty(path: string): void {
    this.dirty.set(path, (this.dirty.get(path) ?? 0) + 1);
    if (!this.status.busy && !this.stopped) this.phase('本地有变更，等待手动同步');
  }
  recordMove(from: string, to: string): void {
    this.moves.push({ from, to }); this.markDirty(to);
    void this.db.setMeta('moves', [...this.moves]).catch(error => { this.status.error = errorMessage(error); this.log('移动记录保存失败', this.status.error); this.changed(); });
  }
  async idle(): Promise<void> { await this.tail; }
  inspect(inspectCloud = false): Promise<Record<string, unknown>> {
    const task = this.tail.then(() => {
      if (this.stopped) throw new Error('同步引擎已停止');
      return inspectRepository(this, this.vault, this.remote, this.configDir, inspectCloud);
    });
    this.tail = task.catch(() => {});
    return task;
  }
  async close(): Promise<void> { this.stopped = true; await this.tail; this.db.close(); }

  private log(event: string, detail?: string): void {
    this.traces.push({ time: new Date().toISOString(), event, detail });
    if (this.traces.length > 500) this.traces.shift();
  }
  private phase(phase: string): void { this.status.phase = phase; this.status.progress = undefined; this.changed(); }
  private pendingApplications(): number {
    return this.graph.entityIds().filter(id => this.graph.tips(id).length === 1 && this.baselines.get(id)?.revisionId !== this.graph.tips(id)[0].id).length;
  }
  private issue(key: string, message: string, path?: string): void { this.issues.set(key, { key, message, path }); }
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(async () => {
      if (this.stopped) throw new Error('同步引擎已停止');
      this.status.busy = true; this.status.error = undefined; this.changed();
      try { return await work(); }
      catch (error) {
        const phase = this.status.phase;
        this.status.error = errorMessage(error); this.status.phase = '同步失败，内容已保留';
        this.log('错误', `阶段：${phase}；${this.status.error}`); throw error;
      }
      finally {
        this.status.busy = false; this.status.conflicts = this.conflicts().length;
        this.status.pendingDownloads = this.pendingApplications();
        this.status.issues = [...this.issues.values()]; this.changed();
      }
    });
    this.tail = result.catch(() => {});
    return result;
  }

  sync(): Promise<void> { return this.exclusive(() => this.cycle()); }

  private async cycle(): Promise<void> {
    this.issues.clear();
    await this.register();
    if (!await this.db.meta<boolean>('ready')) await this.pull();
    await this.recoverJobs();
    this.phase('核对本地变更');
    await this.capture(true);
    await this.flush();
    await this.pull();
    this.graph.validate();
    this.status.pendingDownloads = this.pendingApplications();
    // 网络请求期间用户仍可编辑，应用远端内容前再次收集变化。
    await this.capture(false);
    await this.flush();
    await this.merge();
    await this.flush();
    await this.reflect();
    await this.db.setMeta('ready', true);
    const pending = this.conflicts().length > 0 || this.issues.size > 0;
    this.status.phase = pending ? '有待处理项目' : '已同步';
    this.status.progress = undefined;
    if (!pending) {
      this.status.lastSuccess = new Date().toISOString();
      await this.db.setMeta('lastSuccess', this.status.lastSuccess);
    }
    this.changed();
  }

  private async immutable(key: string, bytes: Uint8Array): Promise<void> {
    const existing = await this.remote.get(key);
    if (existing) {
      if (hash(existing) !== hash(bytes)) throw new Error('云端不可变对象发生变化，已停止写入');
      return;
    }
    await this.remote.put(key, bytes);
    const confirmed = await this.remote.get(key);
    if (!confirmed || hash(confirmed) !== hash(bytes)) throw new Error('云端写入结果校验失败，将保留队列');
  }

  private async register(): Promise<void> {
    if (this.registered) return;
    await this.immutable(`devices/${this.db.device.id}.json`, jsonBytes(this.db.device));
    this.registered = true;
  }

  private async pull(): Promise<void> {
    this.phase('接收云端日志');
    let marker: string | undefined;
    do {
      const page = await this.remote.list('devices/', marker);
      for (const entry of page.entries) {
        const match = /^devices\/([a-z0-9-]{1,100})\.json$/u.exec(entry.key);
        if (!match || this.devices.has(match[1])) continue;
        if (entry.size > 8192) throw new Error('云端设备信息超过大小限制');
        const bytes = await this.remote.get(entry.key);
        if (!bytes) throw new Error('云端设备信息暂时不可用');
        const device = parseJSON(bytes, 8192);
        if (device.schema !== PROTOCOL) throw new Error('云端设备使用了不兼容的协议');
        if (device.id !== match[1] || typeof device.name !== 'string' || device.name.length > 100 || typeof device.createdAt !== 'string') throw new Error('云端设备信息无效');
        this.devices.set(match[1], device as unknown as Device);
      }
      if (page.next && page.next === marker) throw new Error('设备列表分页没有前进');
      marker = page.next;
    } while (marker);
    const cursors = (await this.db.meta<Record<string, number>>('cursors')) ?? {};
    for (const device of this.devices.values()) {
      let sequence = cursors[device.id] ?? 0;
      let next = sequence ? `journals/${device.id}/${sequenceKey(sequence)}` : undefined;
      do {
        const page = await this.remote.list(`journals/${device.id}/`, next);
        for (const entry of page.entries) {
          const filename = entry.key.slice(`journals/${device.id}/`.length);
          if (!/^\d{16}\.json$/u.test(filename)) throw new Error('发现无法识别的设备日志名称');
          const receivedSequence = Number(filename.slice(0, 16));
          if (receivedSequence !== sequence + 1 || entry.size > 1024 * 1024) throw new Error('云端日志缺失、乱序或过大，未跳过任何记录');
          const bytes = await this.remote.get(entry.key);
          if (!bytes) throw new Error('云端日志暂时不可读取，未推进游标');
          const journal = parseJournal(bytes, device.id, receivedSequence);
          if (journal.revision.hash) {
            const content = await this.remote.head(`blobs/${journal.revision.hash}`);
            if (!content || content.size !== journal.revision.size) throw new Error('日志引用的内容缺失或大小不符，未推进游标');
          }
          await this.db.receive(journal);
          this.graph.add(journal.revision);
          sequence = receivedSequence;
          if (sequence % 50 === 0) await pauseUI();
        }
        if (page.next && page.next === next) throw new Error('日志分页没有前进');
        next = page.next;
      } while (next);
    }
  }

  private baseline(revision: Revision, entry?: FileEntry | null): Baseline {
    return {
      entityId: revision.entityId, revisionId: revision.id, path: revision.path,
      kind: revision.kind, hash: revision.hash, size: revision.size, mtime: entry?.mtime ?? 0,
    };
  }
  private revision(entityId: string, parents: string[], entry: FileEntry, bytes?: Uint8Array, deleted = false): Revision {
    const supersedes = [...new Set(parents.flatMap(id => this.graph.revisions.get(id)?.supersedes ?? []))].sort();
    return {
      id: uuid(), entityId, parents: [...parents].sort(), path: entry.path, kind: entry.kind,
      hash: entry.kind === 'file' && !deleted ? hash(bytes!) : null,
      size: entry.kind === 'file' && !deleted ? bytes!.byteLength : 0,
      deleted, author: this.db.device.id, createdAt: new Date().toISOString(),
      ...(supersedes.length ? { supersedes } : {}),
    };
  }
  private async stage(items: StageItem[]): Promise<void> {
    for (const item of items) validateRevision(item.revision);
    const added = await this.db.stage(items);
    for (const journal of added) this.graph.add(journal.revision);
    for (const item of items) if (item.baseline) this.baselines.set(item.baseline.entityId, item.baseline);
    this.status.pendingUploads += added.length;
  }

  private async capture(forceHash: boolean): Promise<void> {
    this.phase('核对本地变更');
    const entries = (await this.vault.list()).filter(entry => !excluded(entry.path, this.configDir))
      .sort((a, b) => Number(a.kind === 'file') - Number(b.kind === 'file') || a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path));
    const paths = new Map(entries.map(e => [e.path, e]));
    const previous = [...this.baselines.values()];
    const baselinePaths = new Map<string, Baseline>();
    for (const baseline of previous) {
      const current = baselinePaths.get(baseline.path);
      const priority = (b: Baseline): number => Number(!this.graph.revisions.get(b.revisionId)!.deleted) + Number(this.graph.tips(b.entityId).some(r => !r.deleted)) * 2;
      if (!current || priority(baseline) > priority(current)) baselinePaths.set(baseline.path, baseline);
    }
    const remotePaths = this.graph.byPath();
    const seen = new Set<string>();
    let staged = 0;
    let scanned = 0;
    let uncertainMissing = false;
    const moves = [...this.moves];
    if (moves.length) await this.db.setMeta('moves', moves);
    for (const entry of entries) {
      if (++scanned % 100 === 0) { this.status.progress = { current: scanned, total: entries.length }; this.changed(); await pauseUI(); }
      let baseline = baselinePaths.get(entry.path);
      if (!baseline) {
        let source = entry.path;
        for (const move of [...moves].reverse()) if (source === move.to || isChild(source, move.to)) source = move.from + source.slice(move.to.length);
        baseline = baselinePaths.get(source);
      }
      if (baseline) seen.add(baseline.entityId);
      const invalid = pathError(entry.path);
      if (invalid) { this.issue(entry.path, invalid, entry.path); if (!baseline) uncertainMissing = true; continue; }
      if (entry.size > MAX_FILE_SIZE) { this.issue(entry.path, '文件超过 100 MiB，尚未同步', entry.path); if (!baseline) uncertainMissing = true; continue; }
      if (baseline && !forceHash && !this.dirty.has(entry.path) && baseline.path === entry.path &&
          baseline.kind === entry.kind && baseline.size === entry.size && baseline.mtime === entry.mtime &&
          !this.graph.revisions.get(baseline.revisionId)!.deleted) continue;
      const dirtyVersion = this.dirty.get(entry.path);
      const bytes = entry.kind === 'file' ? await this.vault.read(entry.path) : undefined;
      const digest = bytes ? hash(bytes) : null;
      if (bytes && bytes.byteLength > MAX_FILE_SIZE) { this.issue(entry.path, '读取时文件已超过 100 MiB，尚未同步', entry.path); continue; }
      if (!baseline) {
        const candidates = (remotePaths.get(pathKey(entry.path)) ?? []).filter(r => r.kind === entry.kind);
        const matching = candidates.filter(r => !r.deleted && r.path === entry.path && r.hash === digest);
        const available = matching.filter(r => !seen.has(r.entityId) && (!this.baselines.has(r.entityId) || this.graph.revisions.get(this.baselines.get(r.entityId)!.revisionId)!.deleted));
        if (available.length === 1) {
          const adopted = this.baseline(available[0], entry);
          await this.db.setBaseline(adopted); this.baselines.set(adopted.entityId, adopted); seen.add(adopted.entityId);
          if (this.dirty.get(entry.path) === dirtyVersion) this.dirty.delete(entry.path);
          continue;
        }
        const missing = previous.filter(b => !seen.has(b.entityId) && !paths.has(b.path) && b.kind === entry.kind && b.hash === digest && entry.kind === 'file' && !this.graph.revisions.get(b.revisionId)!.deleted);
        if (missing.length === 1) { baseline = missing[0]; seen.add(baseline.entityId); }
        else {
          const ids = [...new Set(candidates.map(r => r.entityId))];
          const entityId = ids.length === 1 && !seen.has(ids[0]) && !this.baselines.has(ids[0]) ? ids[0] : uuid();
          const revision = this.revision(entityId, [], entry, bytes);
          await this.stage([{ revision, bytes, baseline: this.baseline(revision, entry) }]);
          seen.add(entityId); staged++;
          if (this.dirty.get(entry.path) === dirtyVersion) this.dirty.delete(entry.path);
          if (staged % 25 === 0 || (bytes?.byteLength ?? 0) > 4 * 1024 * 1024) await this.flush();
          continue;
        }
      }
      const baseRevision = this.graph.revisions.get(baseline.revisionId)!;
      if (baseline.kind !== entry.kind) { this.issue(entry.path, '本地文件与目录类型发生替换，请先移动其中一项后重试', entry.path); continue; }
      if (baseline.path !== entry.path || baseRevision.deleted || digest !== baseline.hash) {
        const revision = this.revision(baseline.entityId, [baseline.revisionId], entry, bytes);
        await this.stage([{ revision, bytes, baseline: this.baseline(revision, entry) }]); staged++;
      } else {
        const updated = { ...baseline, mtime: entry.mtime, size: entry.size };
        await this.db.setBaseline(updated); this.baselines.set(updated.entityId, updated);
      }
      if (this.dirty.get(entry.path) === dirtyVersion) this.dirty.delete(entry.path);
      if (staged && (staged % 25 === 0 || (bytes?.byteLength ?? 0) > 4 * 1024 * 1024)) await this.flush();
    }
    for (const baseline of previous) {
      if (seen.has(baseline.entityId) || this.graph.revisions.get(baseline.revisionId)!.deleted) continue;
      if (paths.has(baseline.path)) continue;
      if (uncertainMissing) { this.issue(baseline.entityId, '存在未识别的超限或不兼容文件，暂缓传播此删除', baseline.path); continue; }
      const revision = this.revision(baseline.entityId, [baseline.revisionId], { ...baseline, size: 0, mtime: 0 }, undefined, true);
      await this.stage([{ revision, baseline: this.baseline(revision) }]);
    }
    if (moves.length || this.moves.length) {
      const remaining = this.moves.filter(move => [...this.baselines.values()].some(b => !this.graph.revisions.get(b.revisionId)!.deleted && (b.path === move.from || isChild(b.path, move.from))));
      this.moves.splice(0, this.moves.length, ...remaining);
      await this.db.setMeta('moves', remaining);
    }
  }

  private async flush(): Promise<void> {
    const pending = await this.db.outbox();
    if (!pending.length) return;
    this.phase('上传本地版本');
    let uploaded = 0;
    for (const journal of pending) {
      const revision = journal.revision;
      if (revision.hash) {
        const key = `blobs/${revision.hash}`;
        const existing = await this.remote.head(key);
        if (existing && existing.size !== revision.size) throw new Error('云端内容寻址对象大小不符');
        if (!existing) {
          const bytes = await this.db.payload(revision.hash);
          if (!bytes || hash(bytes) !== revision.hash || bytes.byteLength !== revision.size) throw new Error('待上传快照缺失或校验失败，未丢弃操作');
          await this.remote.put(key, bytes);
        }
      }
      await this.immutable(`journals/${this.db.device.id}/${sequenceKey(journal.sequence)}`, jsonBytes(journal));
      await this.db.acknowledge(journal);
      this.status.pendingUploads--; this.status.progress = { current: ++uploaded, total: pending.length }; this.log('发布版本', revision.id); this.changed();
    }
  }

  async content(revision: Revision): Promise<Uint8Array> {
    if (!revision.hash) return new Uint8Array();
    const pending = await this.db.payload(revision.hash);
    if (pending) {
      if (hash(pending) !== revision.hash) throw new Error('本地快照校验失败');
      return pending;
    }
    const key = `blobs/${revision.hash}`;
    const metadata = await this.remote.head(key);
    if (!metadata || metadata.size !== revision.size || metadata.size > MAX_FILE_SIZE) throw new Error('历史内容缺失或大小不符');
    const bytes = await this.remote.get(key);
    if (!bytes || bytes.byteLength !== revision.size || hash(bytes) !== revision.hash) throw new Error('下载内容 SHA-256 校验失败，未写入笔记');
    return bytes;
  }

  private async merge(): Promise<void> {
    this.phase('检查并发修改');
    for (const entity of this.graph.entityIds()) {
      let tips = this.graph.tips(entity);
      while (tips.length > 1) {
        let merged = false;
        for (let i = 0; i < tips.length && !merged; i++) for (let j = i + 1; j < tips.length && !merged; j++) {
          const result = await safeMerge(this.graph, tips[i], tips[j], revision => this.content(revision));
          if (result) { await this.stage([result]); tips = this.graph.tips(entity); merged = true; }
        }
        if (!merged) break;
      }
    }
  }

  conflicts(): Conflict[] {
    const all = this.graph.entityIds();
    const root = new Map(all.map(id => [id, id]));
    const find = (id: string): string => { let key = id; while (root.get(key) !== key) key = root.get(key)!; return key; };
    const activeByPath = new Map<string, string[]>();
    for (const id of all) for (const tip of this.graph.tips(id)) if (!tip.deleted) {
      const key = pathKey(tip.path);
      const ids = activeByPath.get(key) ?? []; ids.push(id); activeByPath.set(key, ids);
    }
    for (const ids of activeByPath.values()) for (const id of ids.slice(1)) root.set(find(id), find(ids[0]));
    const groups = new Map<string, string[]>();
    for (const id of all) { const key = find(id); const ids = groups.get(key) ?? []; ids.push(id); groups.set(key, ids); }
    const result: Conflict[] = [];
    for (const ids of groups.values()) {
      const revisions = ids.flatMap(id => this.graph.tips(id)).sort((a, b) => a.id.localeCompare(b.id));
      if (ids.length > 1 || revisions.length > 1) result.push({
        key: ids.sort()[0], entityIds: ids, revisions,
        reason: ids.length > 1 ? '同名或大小写路径冲突' : revisions.some(r => r.deleted) ? '删除与修改并发' : '存在无法安全自动合并的修改',
      });
    }
    return result;
  }

  private async recoverJobs(): Promise<void> {
    for (const job of await this.db.jobs()) {
      const revision = this.graph.revisions.get(job.revisionId);
      if (!revision) throw new Error('未完成的文件操作缺少版本记录');
      try { await this.apply(revision, job.previous); }
      catch (error) {
        if (!(error instanceof LocalChangedError)) throw error;
        await this.db.finishApply(job.entityId, this.baselines.get(job.entityId) ?? null);
        this.markDirty(job.previous?.path ?? revision.path);
      }
    }
  }

  private async apply(revision: Revision, previous: Baseline | null): Promise<void> {
    const oldDeleted = !previous || this.graph.revisions.get(previous.revisionId)!.deleted;
    if (revision.deleted) {
      const occupied = this.graph.entityIds().some(id => id !== revision.entityId && this.graph.tips(id).some(r => !r.deleted && pathKey(r.path) === pathKey(previous?.path ?? revision.path)));
      if (occupied && previous && !oldDeleted) {
        const adopted = [...this.baselines.values()].some(b => b.entityId !== revision.entityId && pathKey(b.path) === pathKey(previous.path) && !this.graph.revisions.get(b.revisionId)!.deleted && this.graph.tips(b.entityId).some(t => t.id === b.revisionId));
        if (!adopted) throw new LocalChangedError();
      }
      if (previous && !oldDeleted && !occupied) await this.vault.remove(previous.path, previous.hash, previous.kind);
    } else {
      if (pathError(revision.path) || excluded(revision.path, this.configDir)) throw new Error('远端路径不适用于此设备或属于保留目录');
      const target = await this.vault.stat(revision.path);
      const old = previous && !oldDeleted ? await this.vault.stat(previous.path) : null;
      if (previous && !oldDeleted && previous.path !== revision.path && pathKey(previous.path) === pathKey(revision.path)) {
        await this.vault.move(previous.path, revision.path, previous.hash, previous.kind);
      }
      if (revision.kind === 'folder') {
        if (target && target.kind !== 'folder') throw new LocalChangedError();
        await this.vault.mkdir(revision.path);
      } else {
        const current = await this.vault.stat(revision.path);
        if (current?.kind === 'folder') throw new LocalChangedError();
        const currentHash = current ? hash(await this.vault.read(revision.path)) : null;
        if (currentHash !== revision.hash) {
          const samePath = previous && !oldDeleted && pathKey(previous.path) === pathKey(revision.path);
          if (samePath ? currentHash !== previous.hash : currentHash !== null) throw new LocalChangedError();
          if (!oldDeleted && previous && previous.path !== revision.path && !old) throw new LocalChangedError();
          await this.vault.write(revision.path, await this.content(revision), samePath ? previous.hash : null);
        }
      }
      if (previous && !oldDeleted && previous.path !== revision.path && pathKey(previous.path) !== pathKey(revision.path)) {
        await this.vault.remove(previous.path, previous.hash, previous.kind);
      }
    }
    const baseline = this.baseline(revision, revision.deleted ? null : await this.vault.stat(revision.path));
    await this.db.finishApply(revision.entityId, baseline);
    this.baselines.set(revision.entityId, baseline);
  }

  private async reflect(): Promise<void> {
    this.phase('应用已校验的版本');
    const blocked = new Set(this.conflicts().flatMap(c => c.entityIds));
    let pending = this.graph.entityIds().filter(id => !blocked.has(id)).map(id => this.graph.tips(id)[0])
      .filter((r): r is Revision => !!r && this.baselines.get(r.entityId)?.revisionId !== r.id)
      .sort((a, b) => Number(a.deleted) - Number(b.deleted) || Number(a.kind === 'folder') - Number(b.kind === 'folder') || b.path.length - a.path.length);
    const total = pending.length;
    let applied = 0;
    while (pending.length) {
      let progress = false;
      const remaining: Revision[] = [];
      for (const revision of pending) {
        const invalid = pathError(revision.path);
        if (invalid || excluded(revision.path, this.configDir)) { this.issue(revision.id, invalid ?? '远端对象属于保留目录，未应用', revision.path); continue; }
        let previous = this.baselines.get(revision.entityId) ?? null;
        if (!revision.deleted && revision.supersedes?.length) {
          const authorized = new Set(revision.supersedes.flatMap(id => [...this.graph.ancestors(id)]));
          const owner = [...this.baselines.values()].find(b => b.entityId !== revision.entityId && b.kind === revision.kind && pathKey(b.path) === pathKey(revision.path) && authorized.has(b.revisionId) && !this.graph.revisions.get(b.revisionId)!.deleted && this.graph.tips(b.entityId).every(r => r.deleted));
          if (owner) previous = owner;
        }
        await this.db.beginApply({ entityId: revision.entityId, revisionId: revision.id, previous });
        try { await this.apply(revision, previous); progress = true; this.status.pendingDownloads = Math.max(0, this.status.pendingDownloads - 1); this.status.progress = { current: ++applied, total }; this.changed(); }
        catch (error) {
          if (!(error instanceof LocalChangedError)) throw error;
          remaining.push(revision); this.markDirty(previous?.path ?? revision.path);
        }
      }
      if (!progress) {
        for (const revision of remaining) this.issue(revision.id, '本地内容或目标路径发生变化，已保留，等待重新核对', revision.path);
        break;
      }
      pending = remaining;
    }
  }

  resolve(key: string, expectedIds: string[], selectedId: string, editedText?: string, newPath?: string): Promise<void> {
    return this.exclusive(async () => {
      await this.cycle();
      const conflict = this.conflicts().find(c => c.key === key);
      if (!conflict || !same(conflict.revisions.map(r => r.id).sort(), [...expectedIds].sort())) throw new Error('冲突版本已经变化，请重新打开比较后再处理');
      const chosen = conflict.revisions.find(r => r.id === selectedId);
      if (!chosen) throw new Error('所选版本不属于当前冲突');
      if (editedText !== undefined && (chosen.kind !== 'file' || chosen.deleted || !/\.md$/iu.test(chosen.path))) throw new Error('仅支持编辑普通 Markdown 的合并结果');
      const path = newPath ?? chosen.path;
      if (pathError(path) || excluded(path, this.configDir)) throw new Error('请选择可在两端使用的目标路径');
      const bytes = chosen.kind === 'file' && !chosen.deleted ? editedText === undefined ? await this.content(chosen) : encode(editedText) : undefined;
      const items: StageItem[] = conflict.entityIds.map(entityId => {
        const tips = this.graph.tips(entityId);
        const source = tips.find(r => r.id === chosen.id) ?? tips[0];
        const deleted = entityId !== chosen.entityId || chosen.deleted;
        return { revision: this.revision(entityId, tips.map(r => r.id), { path: entityId === chosen.entityId ? path : source.path, kind: source.kind, size: 0, mtime: 0 }, entityId === chosen.entityId ? bytes : undefined, deleted), bytes: entityId === chosen.entityId ? bytes : undefined };
      });
      const winner = items.find(item => item.revision.entityId === chosen.entityId)!;
      winner.revision.supersedes = conflict.revisions.map(r => r.id).sort();
      if (!chosen.deleted) {
        const entry = await this.vault.stat(path);
        const currentHash = entry?.kind === 'file' ? hash(await this.vault.read(path)) : null;
        const owner = [...this.baselines.values()].find(b => b.entityId !== chosen.entityId && pathKey(b.path) === pathKey(path) && b.kind === entry?.kind && b.hash === currentHash && !this.graph.revisions.get(b.revisionId)!.deleted);
        if (owner) items.find(item => item.revision.entityId === chosen.entityId)!.applyPrevious = owner;
      }
      await this.stage(items); await this.flush(); await this.recoverJobs(); await this.reflect(); this.phase('冲突处理已发布');
    });
  }

  restore(revisionId: string, expectedIds: string[], newPath?: string): Promise<void> {
    return this.exclusive(async () => {
      await this.cycle();
      const source = this.graph.revisions.get(revisionId);
      if (!source || source.deleted) throw new Error('请选择一个有内容的历史版本');
      const tips = this.graph.tips(source.entityId);
      if (this.conflicts().some(c => c.entityIds.includes(source.entityId))) throw new Error('请先解决此文件的冲突，再恢复历史版本');
      if (!same(tips.map(r => r.id).sort(), [...expectedIds].sort())) throw new Error('文件版本已经变化，请重新预览后恢复');
      const path = newPath ?? source.path;
      if (pathError(path) || excluded(path, this.configDir)) throw new Error('请选择可在两端使用的恢复路径');
      const bytes = source.kind === 'file' ? await this.content(source) : undefined;
      const revision = this.revision(source.entityId, tips.map(r => r.id), { path, kind: source.kind, size: source.size, mtime: 0 }, bytes);
      await this.stage([{ revision, bytes }]); await this.flush(); await this.reflect(); this.phase('历史恢复已发布');
    });
  }

  diagnostics(operationError?: string): unknown {
    const report = {
      插件版本: '0.1.5', 协议版本: PROTOCOL, 生成时间: new Date().toISOString(),
      操作错误: operationError ? errorMessage(operationError) : undefined,
      本地设备: this.db.device.id, 版本数量: this.graph.revisions.size,
      状态: { ...this.status, issues: this.status.issues.map(i => ({ 标识: hash(encode(i.path ?? i.key)), 信息: i.message })) },
      冲突: this.conflicts().map(c => ({ 标识: c.key, 原因: c.reason, 版本: c.revisions.map(r => ({ id: r.id, parents: r.parents, hash: r.hash, deleted: r.deleted })) })),
      日志: this.traces,
    };
    const paths = new Set([...this.graph.revisions.values()].map(r => r.path));
    for (const issue of this.status.issues) if (issue.path) paths.add(issue.path);
    const redact = (value?: string): string | undefined => {
      if (!value) return value;
      for (const path of [...paths].sort((a, b) => b.length - a.length)) if (path) value = value.split(path).join(`[路径:${hash(encode(path)).slice(0, 12)}]`);
      return value;
    };
    return {
      ...report, 操作错误: redact(report.操作错误),
      状态: { ...report.状态, error: redact(report.状态.error), issues: report.状态.issues.map(i => ({ ...i, 信息: redact(i.信息) })) },
      日志: report.日志.map(t => ({ ...t, detail: ['错误', '移动记录保存失败'].includes(t.event) ? redact(t.detail) : t.detail })),
    };
  }
}

export async function repositoryMarker(remote: ObjectStorage, vaultId: string, create: boolean): Promise<void> {
  let bytes = await remote.get('repository.json');
  if (!bytes && create) {
    await remote.put('repository.json', jsonBytes({ schema: PROTOCOL, vaultId }));
    bytes = await remote.get('repository.json');
  }
  if (!bytes) throw new Error('未找到云端仓库，请从 PC 创建后导入连接信息');
  const marker = parseJSON(bytes, 8192);
  if (marker.schema !== PROTOCOL || marker.vaultId !== vaultId) throw new Error('仓库标识或协议版本不匹配，已停止连接');
}

export function textContent(bytes: Uint8Array): string { return decode(bytes); }
