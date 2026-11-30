import { describe, expect, it, vi } from 'vitest';
import { client, MemoryStorage, pair } from './helpers';
import { encode, hash } from '../src/util';

describe('Agent 只读仓库自检', () => {
  it('离线报告包含完整索引、基线、队列和本地哈希，不读取云端也不修改同步状态', async () => {
    const { remote, a } = await pair('私人笔记正文');
    a.vault.edit('笔记.md', '新内容'); remote.failAfterPut = key => key.startsWith('blobs/');
    await expect(a.engine.sync()).rejects.toThrow();
    const before = await a.db.inspect(); const status = JSON.stringify(a.engine.status);
    const calls = ['get', 'head', 'list', 'put'].map(method => vi.spyOn(remote, method as 'get'));
    const report = await a.engine.inspect();
    expect(await a.db.inspect()).toEqual(before); expect(JSON.stringify(a.engine.status)).toBe(status);
    for (const call of calls) expect(call).not.toHaveBeenCalled();
    expect(report.版本索引).toHaveLength(before.revisions.length); expect(report.待传队列).toHaveLength(1);
    const files = report.本地文件 as { hash: string; pathId: string; requestObjectId: string }[];
    expect(files[0].hash).toBe(hash(encode('新内容'))); expect(files[0].pathId).toBe(hash(encode('笔记.md')));
    expect(files[0].requestObjectId).toBe(hash(encode('blobs/' + files[0].hash)).slice(0, 12));
    const text = JSON.stringify(report); expect(text).not.toContain('笔记.md'); expect(text).not.toContain('私人笔记正文'); expect(text).not.toContain('新内容');
    expect((report.判定 as Record<string, unknown>).完整冲突核对完成).toBe(false);
  });
  it('只读云端核对发现尚未接收的真实并发分支，接收游标和文件保持不变', async () => {
    const { a, b } = await pair('基础');
    a.vault.edit('笔记.md', 'A'); await a.engine.sync();
    b.vault.edit('笔记.md', 'B'); await b.engine.sync();
    const before = await a.db.inspect(); const report = await a.engine.inspect(true);
    expect((report.云端核对 as Record<string, unknown>).complete).toBe(true);
    expect((report.判定 as Record<string, unknown>).已观察到的多分支数).toBe(1);
    expect(await a.db.inspect()).toEqual(before); expect(a.vault.text('笔记.md')).toBe('A');
  });
  it('云端分页或权限失败保留部分观察，不能报告两端没有冲突', async () => {
    const { remote, a } = await pair('内容'); remote.pageSize = 1;
    const original = remote.list.bind(remote); let pages = 0;
    remote.list = async (prefix, marker) => { if (prefix === 'journals/' && ++pages === 2) throw new Error('COS 请求失败（403，AccessDenied）'); return original(prefix, marker); };
    a.vault.edit('二.md', '二'); await a.engine.sync();
    const report = await a.engine.inspect(true);
    expect((report.云端核对 as Record<string, unknown>).complete).toBe(false);
    expect((report.云端核对 as Record<string, unknown>).error).toContain('403');
    expect((report.判定 as Record<string, unknown>).完整冲突核对完成).toBe(false);
  });
  it('本地未捕获编辑和缺失文件不会被误报为已完成完整核对', async () => {
    const { a } = await pair('基线'); a.vault.edit('笔记.md', '编辑但未同步');
    const report = await a.engine.inspect(true);
    expect(report.本地与基线差异).toHaveLength(1); expect((report.判定 as Record<string, unknown>).完整冲突核对完成).toBe(false);
    a.vault.delete('笔记.md'); const missing = await a.engine.inspect(true);
    expect(missing.本地与基线差异).toHaveLength(1); expect(await a.vault.stat('笔记.md')).toBeNull();
  });
  it('本地路径是普通英文字母时不会破坏哈希、版本或元数据字段', async () => {
    const remote = new MemoryStorage(); const a = await client(remote); a.vault.edit('a', '正文'); await a.engine.sync();
    const report = await a.engine.inspect(true);
    expect((report.判定 as Record<string, unknown>).完整冲突核对完成).toBe(true);
    expect((report.本地文件 as { hash: string }[])[0].hash).toBe(hash(encode('正文')));
    expect((report.版本索引 as { hash: string }[])[0].hash).toBe(hash(encode('正文')));
  });
});
