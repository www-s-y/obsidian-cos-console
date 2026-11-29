import 'fake-indexeddb/auto';
import type { FileEntry, LocalVault, ObjectPage, ObjectStorage } from '../src/types';
import { decode, encode, hash, isChild, LocalChangedError, uuid } from '../src/util';
import { RepositoryDB } from '../src/database';
import { SyncEngine } from '../src/engine';

export class MemoryStorage implements ObjectStorage {
  readonly objects = new Map<string, Uint8Array>();
  pageSize = 1000;
  failAfterPut?: (key: string) => boolean;
  failGet?: (key: string) => boolean;
  async get(key: string): Promise<Uint8Array | null> {
    if (this.failGet?.(key)) throw new Error('模拟网络中断');
    return this.objects.get(key)?.slice() ?? null;
  }
  async put(key: string, bytes: Uint8Array): Promise<void> {
    this.objects.set(key, bytes.slice());
    if (this.failAfterPut?.(key)) throw new Error('模拟服务器已提交但响应超时');
  }
  async head(key: string): Promise<{ size: number } | null> {
    const bytes = this.objects.get(key); return bytes ? { size: bytes.length } : null;
  }
  async list(prefix: string, marker?: string): Promise<ObjectPage> {
    const keys = [...this.objects.keys()].filter(key => key.startsWith(prefix) && (!marker || key > marker)).sort();
    const selected = keys.slice(0, this.pageSize);
    return { entries: selected.map(key => ({ key, size: this.objects.get(key)!.length })), next: keys.length > selected.length ? selected[selected.length - 1] : undefined };
  }
}

export class MemoryVault implements LocalVault {
  readonly files = new Map<string, { bytes?: Uint8Array; mtime: number }>();
  private clock = 0;
  beforeWrite?: (path: string) => void;
  failAfterWrite = false;
  async list(): Promise<FileEntry[]> { return [...this.files.keys()].map(path => this.entry(path)!); }
  entry(path: string): FileEntry | null {
    const value = this.files.get(path);
    return value ? { path, kind: value.bytes ? 'file' : 'folder', size: value.bytes?.length ?? 0, mtime: value.mtime } : null;
  }
  async stat(path: string): Promise<FileEntry | null> { return this.entry(path); }
  async read(path: string): Promise<Uint8Array> {
    const bytes = this.files.get(path)?.bytes;
    if (!bytes) throw new Error('文件不存在'); return bytes.slice();
  }
  async mkdir(path: string): Promise<void> {
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const folder = parts.slice(0, i).join('/');
      if (this.files.get(folder)?.bytes) throw new LocalChangedError();
      if (!this.files.has(folder)) this.files.set(folder, { mtime: ++this.clock });
    }
  }
  edit(path: string, text: string | Uint8Array): void {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const folder = parts.slice(0, i).join('/'); if (!this.files.has(folder)) this.files.set(folder, { mtime: ++this.clock });
    }
    this.files.set(path, { bytes: typeof text === 'string' ? encode(text) : text.slice(), mtime: ++this.clock });
  }
  delete(path: string): void { for (const key of this.files.keys()) if (key === path || isChild(key, path)) this.files.delete(key); }
  rename(from: string, to: string): void {
    for (const [path, value] of [...this.files]) if (path === from || isChild(path, from)) {
      this.files.delete(path); this.files.set(to + path.slice(from.length), { ...value, mtime: ++this.clock });
    }
  }
  async move(from: string, to: string, expectedHash: string | null, kind: 'file' | 'folder'): Promise<void> {
    if (kind === 'file' && hash(await this.read(from)) !== expectedHash) throw new LocalChangedError();
    this.rename(from, to);
  }
  async write(path: string, bytes: Uint8Array, expectedHash: string | null): Promise<void> {
    this.beforeWrite?.(path);
    const current = this.files.get(path)?.bytes;
    if ((current ? hash(current) : null) !== expectedHash) throw new LocalChangedError();
    this.edit(path, bytes);
    if (this.failAfterWrite) throw new Error('模拟写入后进程崩溃');
  }
  async remove(path: string, expectedHash: string | null, kind: 'file' | 'folder'): Promise<void> {
    if (!this.files.has(path)) return;
    if (kind === 'folder') {
      if ([...this.files.keys()].some(p => isChild(p, path))) throw new LocalChangedError();
    } else if (hash(await this.read(path)) !== expectedHash) throw new LocalChangedError();
    this.files.delete(path);
  }
  text(path: string): string { return decode(this.files.get(path)!.bytes!); }
}

export async function client(remote: MemoryStorage, vault = new MemoryVault(), name = uuid()): Promise<{ engine: SyncEngine; db: RepositoryDB; vault: MemoryVault; name: string }> {
  const db = await RepositoryDB.open(name, name);
  const engine = new SyncEngine(db, remote, vault);
  await engine.load(); return { engine, db, vault, name };
}

export async function pair(text = '第一行\n中间一\n中间二\n最后一行\n') {
  const remote = new MemoryStorage();
  const a = await client(remote); a.vault.edit('笔记.md', text); await a.engine.sync();
  const b = await client(remote); await b.engine.sync(); await a.engine.sync();
  return { remote, a, b };
}
