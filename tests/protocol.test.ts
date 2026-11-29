import { describe, expect, it } from 'vitest';
import { client, MemoryStorage, MemoryVault, pair } from './helpers';
import { canonical, encode, hash, pathError, uuid } from '../src/util';
import { parseJournal, RevisionGraph } from '../src/protocol';
import { MAX_FILE_SIZE } from '../src/types';

describe('路径、协议与异常保护', () => {
  it('每次手动同步核对实际字节，修改时间和大小不变也不会漏传', async () => {
    const { a, b } = await pair('甲乙');
    const mtime = a.vault.files.get('笔记.md')!.mtime;
    a.vault.edit('笔记.md', '丙丁'); a.vault.files.get('笔记.md')!.mtime = mtime;
    await a.engine.sync(); await b.engine.sync(); expect(b.vault.text('笔记.md')).toBe('丙丁');
  });
  it('元数据比较不受 JSON 键顺序影响', () => {
    expect(canonical({ b: 2, a: { y: 1, x: 2 } })).toBe(canonical({ a: { x: 2, y: 1 }, b: 2 }));
  });
  it.each(['../越界.md', '/绝对路径', 'a//b', 'a/CON.md', 'a/尾随.', 'a/问号?.md', 'a\\b', 'NUL', 'a/尾随 '])('拒绝不可移植路径 %s', path => {
    expect(pathError(path)).toBeTruthy();
  });
  it('中文、空格、百分号、加号、表情可用于文件名', () => {
    expect(pathError('中文 空格/100% +😀.md')).toBeUndefined();
  });
  it('未知协议不被当作空仓库', () => {
    expect(() => parseJournal(encode('{"schema":2}'), 'device', 1)).toThrow('协议版本');
  });
  it('缺少父版本时停止应用', () => {
    const graph = new RevisionGraph();
    graph.add({ id: uuid(), entityId: uuid(), parents: ['missing'], kind: 'folder', path: '目录', deleted: false, hash: null, size: 0, author: 'device', createdAt: new Date().toISOString() });
    expect(() => graph.validate()).toThrow('依赖');
  });
  it('相同大小的首次笔记仍按哈希区分', async () => {
    const { remote } = await pair('甲乙'); const vault = new MemoryVault(); vault.edit('笔记.md', '丙丁');
    const c = await client(remote, vault); await c.engine.sync();
    expect(c.engine.conflicts()).toHaveLength(1); expect(vault.text('笔记.md')).toBe('丙丁');
  });
  it('首次已有相同笔记不生成重复版本', async () => {
    const { remote, a } = await pair('同一份内容'); const vault = new MemoryVault(); vault.edit('笔记.md', '同一份内容');
    const c = await client(remote, vault); await c.engine.sync();
    expect(c.engine.graph.revisions.size).toBe(a.engine.graph.revisions.size); expect(c.engine.conflicts()).toHaveLength(0);
  });
  it('删除后的旧副本重新加入时保留为冲突而不静默复活', async () => {
    const { remote, a } = await pair('旧内容'); a.vault.delete('笔记.md'); await a.engine.sync();
    const vault = new MemoryVault(); vault.edit('笔记.md', '旧内容'); const c = await client(remote, vault); await c.engine.sync();
    expect(c.engine.conflicts()[0].reason).toBe('删除与修改并发');
  });
  it('校验失败不写入文件，并可在云端修复后重试', async () => {
    const { remote, a, b } = await pair('旧内容'); a.vault.edit('笔记.md', '新内容'); await a.engine.sync();
    const contentHash = hash(encode('新内容')); const original = remote.objects.get(`blobs/${contentHash}`)!;
    remote.objects.set(`blobs/${contentHash}`, encode('坏内容'));
    await expect(b.engine.sync()).rejects.toThrow('校验失败'); expect(b.vault.text('笔记.md')).toBe('旧内容');
    remote.objects.set(`blobs/${contentHash}`, original); await b.engine.sync(); expect(b.vault.text('笔记.md')).toBe('新内容');
  });
  it('大于 100 MiB 的附件明确阻止完成状态且不读取内容', async () => {
    const c = await client(new MemoryStorage());
    c.vault.list = async () => [{ path: '超大.pdf', kind: 'file', size: MAX_FILE_SIZE + 1, mtime: 1 }];
    c.vault.read = async () => { throw new Error('不应读取超限文件'); };
    await c.engine.sync(); expect(c.engine.status.phase).toBe('有待处理项目'); expect(c.engine.status.issues[0].message).toContain('100 MiB');
  });
  it('排除配置、回收站和导出目录', async () => {
    const c = await client(new MemoryStorage());
    for (const path of ['.obsidian/密钥.json', '.git/config', '.trash/旧.md', 'COS 本地导出/诊断.json']) c.vault.edit(path, '不会上传');
    await c.engine.sync(); expect(c.engine.graph.revisions.size).toBe(0);
  });
  it('文件夹重命名传播所有子项并清理旧目录', async () => {
    const { a, b } = await pair(); a.vault.edit('原目录/子目录/文件.md', '内容'); await a.engine.sync(); await b.engine.sync();
    a.vault.rename('原目录', '新目录'); a.engine.recordMove('原目录', '新目录');
    await a.engine.sync(); await b.engine.sync();
    expect(b.vault.text('新目录/子目录/文件.md')).toBe('内容'); expect(await b.vault.stat('原目录')).toBeNull();
    expect(b.engine.conflicts()).toHaveLength(0);
  });
  it('只有大小写变化的重命名可传播', async () => {
    const { a, b } = await pair(); a.vault.rename('笔记.md', '笔记.MD'); a.engine.recordMove('笔记.md', '笔记.MD');
    await a.engine.sync(); await b.engine.sync();
    expect(await b.vault.stat('笔记.MD')).not.toBeNull(); expect(await b.vault.stat('笔记.md')).toBeNull();
  });
  it('并发改成不同名称时保留路径冲突', async () => {
    const { a, b } = await pair(); a.vault.rename('笔记.md', 'A.md'); b.vault.rename('笔记.md', 'B.md');
    a.engine.recordMove('笔记.md', 'A.md'); b.engine.recordMove('笔记.md', 'B.md');
    await a.engine.sync(); await b.engine.sync();
    expect(b.engine.conflicts()).toHaveLength(1); expect(await b.vault.stat('B.md')).not.toBeNull();
  });
  it('恢复操作拒绝覆盖已更新的版本', async () => {
    const { a, b } = await pair(); const old = [...b.engine.graph.revisions.values()][0];
    const expected = b.engine.graph.tips(old.entityId).map(r => r.id);
    a.vault.edit('笔记.md', '更新'); await a.engine.sync();
    await expect(b.engine.restore(old.id, expected)).rejects.toThrow('已经变化'); expect(b.vault.text('笔记.md')).toBe('更新');
  });

  it('不兼容名称的移动不会在后续扫描或重启后误删远端笔记', async () => {
    const { remote, a, b } = await pair('重要内容');
    a.vault.rename('笔记.md', '不兼容?.md'); a.engine.recordMove('笔记.md', '不兼容?.md');
    await a.engine.sync(); await a.engine.sync(); await b.engine.sync(); expect(b.vault.text('笔记.md')).toBe('重要内容');
    await a.engine.close(); const restarted = await client(remote, a.vault, a.name); await restarted.engine.sync();
    expect(restarted.engine.status.phase).toBe('有待处理项目');
    restarted.vault.rename('不兼容?.md', '修正.md'); restarted.engine.recordMove('不兼容?.md', '修正.md');
    await restarted.engine.sync(); await b.engine.sync(); expect(b.vault.text('修正.md')).toBe('重要内容');
    expect(await b.vault.stat('笔记.md')).toBeNull();
  });

  it('连续重命名及同时编辑仍延续原来的身份', async () => {
    const { a, b } = await pair();
    const entity = [...a.engine.graph.revisions.values()][0].entityId;
    a.vault.rename('笔记.md', '中间.md'); a.engine.recordMove('笔记.md', '中间.md');
    a.vault.rename('中间.md', '最终.md'); a.engine.recordMove('中间.md', '最终.md'); a.vault.edit('最终.md', '最终内容');
    await a.engine.sync(); await b.engine.sync();
    expect(a.engine.graph.tips(entity)[0].path).toBe('最终.md'); expect(b.vault.text('最终.md')).toBe('最终内容');
  });
});
