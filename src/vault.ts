import { MarkdownView, TFile, TFolder, type App } from 'obsidian';
import type { FileEntry, LocalVault } from './types';
import { buffer, decode, encode, excluded, hash, LocalChangedError, pathKey } from './util';

export async function saveOpenEditors(app: App): Promise<void> {
  for (const leaf of app.workspace.getLeavesOfType('markdown')) {
    const view = leaf.view;
    if (view instanceof MarkdownView && view.file && view.getMode() === 'source') await view.save();
  }
}

export class ObsidianVault implements LocalVault {
  constructor(private readonly app: App) {}

  private checkEditor(path: string, diskText: string): void {
    const normalized = (value: string): string => value.replace(/\r\n/gu, '\n').replace(/^\uFEFF/u, '');
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file?.path === path && view.getMode() === 'source' && normalized(view.editor.getValue()) !== normalized(diskText)) {
        throw new LocalChangedError('编辑器中仍有未保存内容，等待保存后重新核对');
      }
    }
  }

  async list(): Promise<FileEntry[]> {
    return this.app.vault.getAllLoadedFiles().filter(file => file.path && file.path !== '/' && !excluded(file.path, this.app.vault.configDir)).map(file => ({
      path: file.path, kind: file instanceof TFile ? 'file' : 'folder',
      size: file instanceof TFile ? file.stat.size : 0, mtime: file instanceof TFile ? file.stat.mtime : 0,
    }));
  }
  async stat(path: string): Promise<FileEntry | null> {
    const stat = await this.app.vault.adapter.stat(path);
    return stat ? { path, kind: stat.type === 'folder' ? 'folder' : 'file', size: stat.type === 'folder' ? 0 : stat.size, mtime: stat.type === 'folder' ? 0 : stat.mtime } : null;
  }
  async read(path: string): Promise<Uint8Array> { return new Uint8Array(await this.app.vault.adapter.readBinary(path)); }
  async mkdir(path: string): Promise<void> {
    const parts = path.split('/');
    for (let length = 1; length <= parts.length; length++) {
      const part = parts.slice(0, length).join('/');
      const existing = await this.stat(part);
      if (existing && existing.kind !== 'folder') throw new LocalChangedError();
      if (!existing) {
        try { await this.app.vault.createFolder(part); }
        catch (error) { if ((await this.stat(part))?.kind !== 'folder') throw error; }
      }
    }
  }
  async write(path: string, bytes: Uint8Array, expectedHash: string | null): Promise<void> {
    const parent = path.slice(0, path.lastIndexOf('/'));
    if (path.includes('/')) await this.mkdir(parent);
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFolder) throw new LocalChangedError();
    if (!file) {
      if (expectedHash !== null || await this.stat(path)) throw new LocalChangedError();
      await this.app.vault.createBinary(path, buffer(bytes));
      return;
    }
    if (!(file instanceof TFile)) throw new LocalChangedError();
    if (/\.md$/iu.test(path)) {
      const text = decode(bytes);
      await this.app.vault.process(file, current => {
        this.checkEditor(path, current);
        if (hash(encode(current)) !== expectedHash) throw new LocalChangedError();
        return text;
      });
    } else {
      if (hash(await this.read(path)) !== expectedHash) throw new LocalChangedError();
      await this.app.vault.modifyBinary(file, buffer(bytes));
    }
  }
  async remove(path: string, expectedHash: string | null, kind: 'file' | 'folder'): Promise<void> {
    const existing = await this.stat(path);
    if (!existing) return;
    if (existing.kind !== kind) throw new LocalChangedError();
    if (kind === 'folder') {
      const contents = await this.app.vault.adapter.list(path);
      if (contents.files.length || contents.folders.length) throw new LocalChangedError();
    } else {
      const bytes = await this.read(path);
      if (hash(bytes) !== expectedHash) throw new LocalChangedError();
      if (/\.md$/iu.test(path)) this.checkEditor(path, decode(bytes));
    }
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!file) throw new LocalChangedError();
    await this.app.vault.trash(file, false);
  }
  async move(from: string, to: string, expectedHash: string | null, kind: 'file' | 'folder'): Promise<void> {
    if (pathKey(from) !== pathKey(to)) throw new Error('内部大小写移动的路径不匹配');
    const parent = from.includes('/') ? from.slice(0, from.lastIndexOf('/') + 1) : '';
    const temporary = parent + '.cos-case-' + hash(encode(from + '\n' + to)).slice(0, 24);
    let source = this.app.vault.getAbstractFileByPath(from) ?? this.app.vault.getAbstractFileByPath(temporary);
    const finished = this.app.vault.getAbstractFileByPath(to);
    if (!source && finished) return;
    if (!source || (source instanceof TFile ? 'file' : 'folder') !== kind) throw new LocalChangedError();
    if (kind === 'file') {
      const bytes = await this.read(source.path);
      if (hash(bytes) !== expectedHash) throw new LocalChangedError();
      if (/\.md$/iu.test(from)) this.checkEditor(from, decode(bytes));
    }
    if (source.path !== temporary) {
      if (await this.stat(temporary)) throw new LocalChangedError();
      await this.app.vault.rename(source, temporary);
      source = this.app.vault.getAbstractFileByPath(temporary) ?? source;
    }
    await this.app.vault.rename(source, to);
  }
}
