import { describe, expect, it, vi } from 'vitest';
import { MarkdownView, TFile, TFolder, type App } from 'obsidian';
import { ObsidianVault, saveOpenEditors } from '../src/vault';
import { buffer, encode, hash } from '../src/util';

function fixture(disk: string, editor: string) {
  const file = Object.assign(Object.create(TFile.prototype) as TFile, { path: '笔记.md' });
  const view = Object.assign(Object.create(MarkdownView.prototype) as MarkdownView, { file, getMode: () => 'source', editor: { getValue: () => editor } });
  let text = disk; let deleted = false;
  const app = {
    workspace: { getLeavesOfType: () => [{ view }] },
    vault: {
      getAbstractFileByPath: () => file,
      process: async (_file: unknown, callback: (text: string) => string) => { text = callback(text); },
      adapter: { stat: async () => ({ type: 'file', size: encode(text).length, mtime: 1 }), readBinary: async () => buffer(encode(text)) },
      trash: async () => { deleted = true; },
    },
  } as unknown as App;
  return { vault: new ObsidianVault(app), text: () => text, deleted: () => deleted };
}

describe('Obsidian 编辑器协调', () => {
  it('手动同步前等待编辑状态的笔记保存，跳过预览和未打开文件的标签', async () => {
    const save = vi.fn(async () => {});
    const skipped = vi.fn(async () => {});
    const file = { path: '笔记.md' };
    const source = Object.assign(Object.create(MarkdownView.prototype) as MarkdownView, { file, getMode: () => 'source', save });
    const preview = Object.assign(Object.create(MarkdownView.prototype) as MarkdownView, { file, getMode: () => 'preview', save: skipped });
    const empty = Object.assign(Object.create(MarkdownView.prototype) as MarkdownView, { file: null, getMode: () => 'source', save: skipped });
    const app = { workspace: { getLeavesOfType: () => [source, preview, empty].map(view => ({ view })) } } as unknown as App;
    await saveOpenEditors(app); expect(save).toHaveBeenCalledOnce(); expect(skipped).not.toHaveBeenCalled();
  });
  it('仓库根目录不是需要同步的相对目录', async () => {
    const root = Object.assign(Object.create(TFolder.prototype) as TFolder, { path: '/' });
    const file = Object.assign(Object.create(TFile.prototype) as TFile, { path: '笔记.md', stat: { size: 3, mtime: 1 } });
    const app = { vault: { configDir: '.obsidian', getAllLoadedFiles: () => [root, file] } } as unknown as App;
    expect(await new ObsidianVault(app).list()).toEqual([{ path: '笔记.md', kind: 'file', size: 3, mtime: 1 }]);
  });
  it('不覆盖编辑器尚未保存的文字', async () => {
    const f = fixture('已保存内容', '正在输入的新内容');
    await expect(f.vault.write('笔记.md', encode('远端内容'), hash(encode('已保存内容')))).rejects.toThrow('未保存');
    expect(f.text()).toBe('已保存内容');
  });
  it('不删除仍有未保存编辑的文件', async () => {
    const f = fixture('已保存内容', '正在输入的新内容');
    await expect(f.vault.remove('笔记.md', hash(encode('已保存内容')), 'file')).rejects.toThrow('未保存');
    expect(f.deleted()).toBe(false);
  });
  it('已保存的编辑器允许应用远端版本', async () => {
    const f = fixture('已保存内容', '已保存内容');
    await f.vault.write('笔记.md', encode('远端内容'), hash(encode('已保存内容'))); expect(f.text()).toBe('远端内容');
  });
});
