import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { ApplyJob, Baseline, Device, Journal, Revision, StageItem } from './types';
import { PROTOCOL } from './types';
import { same, uuid } from './util';

interface SyncDatabase extends DBSchema {
  meta: { key: string; value: unknown };
  revisions: { key: string; value: Revision; indexes: { entity: string } };
  baselines: { key: string; value: Baseline };
  outbox: { key: number; value: Journal; indexes: { hash: string } };
  payloads: { key: string; value: Uint8Array };
  jobs: { key: string; value: ApplyJob };
}

export class RepositoryDB {
  private constructor(private readonly db: IDBPDatabase<SyncDatabase>, readonly device: Device) {}

  static async open(name: string, deviceName: string): Promise<RepositoryDB> {
    const db = await openDB<SyncDatabase>(name, 1, {
      upgrade(database) {
        database.createObjectStore('meta');
        database.createObjectStore('revisions', { keyPath: 'id' }).createIndex('entity', 'entityId');
        database.createObjectStore('baselines', { keyPath: 'entityId' });
        database.createObjectStore('outbox', { keyPath: 'sequence' }).createIndex('hash', 'revision.hash');
        database.createObjectStore('payloads');
        database.createObjectStore('jobs', { keyPath: 'entityId' });
      },
      blocking() { db.close(); },
    });
    const tx = db.transaction('meta', 'readwrite');
    let device = await tx.store.get('device') as Device | undefined;
    if (!device) {
      device = { schema: PROTOCOL, id: uuid(), name: deviceName, createdAt: new Date().toISOString() };
      await tx.store.put(device, 'device');
      await tx.store.put(0, 'sequence');
    }
    await tx.done;
    return new RepositoryDB(db, device);
  }

  close(): void { this.db.close(); }
  async meta<T>(key: string): Promise<T | undefined> { return await this.db.get('meta', key) as T | undefined; }
  async setMeta(key: string, value: unknown): Promise<void> { await this.db.put('meta', value, key); }
  revisions(): Promise<Revision[]> { return this.db.getAll('revisions'); }
  baselines(): Promise<Baseline[]> { return this.db.getAll('baselines'); }
  outbox(): Promise<Journal[]> { return this.db.getAll('outbox'); }
  jobs(): Promise<ApplyJob[]> { return this.db.getAll('jobs'); }
  async payload(contentHash: string): Promise<Uint8Array | undefined> { return this.db.get('payloads', contentHash); }

  async inspect() {
    const tx = this.db.transaction(['meta', 'revisions', 'baselines', 'outbox', 'jobs'], 'readonly');
    const [revisions, baselines, outbox, jobs, cursors, sequence] = await Promise.all([
      tx.objectStore('revisions').getAll(), tx.objectStore('baselines').getAll(), tx.objectStore('outbox').getAll(), tx.objectStore('jobs').getAll(),
      tx.objectStore('meta').get('cursors'), tx.objectStore('meta').get('sequence'),
    ]);
    await tx.done;
    return { revisions, baselines, outbox, jobs, cursors, sequence };
  }

  async stage(items: StageItem[]): Promise<Journal[]> {
    const tx = this.db.transaction(['meta', 'revisions', 'outbox', 'payloads', 'baselines', 'jobs'], 'readwrite');
    let sequence = await tx.objectStore('meta').get('sequence') as number;
    const journals: Journal[] = [];
    for (const item of items) {
      const existing = await tx.objectStore('revisions').get(item.revision.id);
      if (existing) {
        if (!same(existing, item.revision)) { tx.abort(); await tx.done.catch(() => {}); throw new Error('版本标识重复且内容不同，已停止写入'); }
        continue;
      }
      if (!Number.isSafeInteger(++sequence)) { tx.abort(); await tx.done.catch(() => {}); throw new Error('设备日志序号已超出支持范围'); }
      const journal: Journal = { schema: PROTOCOL, deviceId: this.device.id, sequence, revision: item.revision };
      await tx.objectStore('revisions').put(item.revision);
      await tx.objectStore('outbox').put(journal);
      if (item.bytes && item.revision.hash) await tx.objectStore('payloads').put(item.bytes, item.revision.hash);
      if (item.baseline) await tx.objectStore('baselines').put(item.baseline);
      if (item.applyPrevious) await tx.objectStore('jobs').put({ entityId: item.revision.entityId, revisionId: item.revision.id, previous: item.applyPrevious });
      journals.push(journal);
    }
    await tx.objectStore('meta').put(sequence, 'sequence');
    await tx.done;
    return journals;
  }

  async acknowledge(journal: Journal): Promise<void> {
    const tx = this.db.transaction(['outbox', 'payloads'], 'readwrite');
    await tx.objectStore('outbox').delete(journal.sequence);
    if (journal.revision.hash && await tx.objectStore('outbox').index('hash').count(journal.revision.hash) === 0) {
      await tx.objectStore('payloads').delete(journal.revision.hash);
    }
    await tx.done;
  }

  async receive(journal: Journal): Promise<void> {
    const tx = this.db.transaction(['meta', 'revisions'], 'readwrite');
    const cursors = (await tx.objectStore('meta').get('cursors') as Record<string, number> | undefined) ?? {};
    if (journal.sequence !== (cursors[journal.deviceId] ?? 0) + 1) {
      tx.abort(); await tx.done.catch(() => {}); throw new Error('远端日志序号不连续，未推进接收位置');
    }
    const existing = await tx.objectStore('revisions').get(journal.revision.id);
    if (existing && !same(existing, journal.revision)) {
      tx.abort(); await tx.done.catch(() => {}); throw new Error('同一版本标识对应不同内容，已停止接收');
    }
    await tx.objectStore('revisions').put(journal.revision);
    cursors[journal.deviceId] = journal.sequence;
    await tx.objectStore('meta').put(cursors, 'cursors');
    await tx.done;
  }

  async setBaseline(baseline: Baseline): Promise<void> { await this.db.put('baselines', baseline); }
  async beginApply(job: ApplyJob): Promise<void> { await this.db.put('jobs', job); }
  async finishApply(entityId: string, baseline: Baseline | null): Promise<void> {
    const tx = this.db.transaction(['baselines', 'jobs'], 'readwrite');
    if (baseline) await tx.objectStore('baselines').put(baseline);
    else await tx.objectStore('baselines').delete(entityId);
    await tx.objectStore('jobs').delete(entityId);
    await tx.done;
  }
}
