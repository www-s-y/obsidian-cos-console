import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { client, MemoryStorage } from './helpers';
import { hash } from '../src/util';

describe('规模与附件边界', () => {
  it('一万文件初次同步、分页接收及空闲检查', async () => {
    const remote = new MemoryStorage();
    const a = await client(remote);
    for (let i = 0; i < 10_000; i++) a.vault.edit(`笔记${String(i).padStart(5, '0')}.md`, `第 ${i} 篇笔记`);
    await a.engine.sync();
    const b = await client(remote); await b.engine.sync();
    expect((await b.vault.list()).filter(e => e.kind === 'file')).toHaveLength(10_000);
    expect(b.vault.text('笔记09999.md')).toBe('第 9999 篇笔记');
    const before = remote.objects.size; await a.engine.sync(); await b.engine.sync();
    expect(remote.objects.size).toBe(before); expect(b.engine.status.phase).toBe('已同步');
    const inspection = await a.engine.inspect();
    expect(inspection.本地文件).toHaveLength(10_000); expect(inspection.本地与基线差异).toHaveLength(0);
  }, 120_000);

  it('100 MiB 边界附件保持字节一致', async () => {
    const remote = new MemoryStorage(); const a = await client(remote);
    const bytes = new Uint8Array(100 * 1024 * 1024); bytes[0] = 7; bytes[bytes.length - 1] = 99;
    a.vault.edit('边界附件.bin', bytes); await a.engine.sync();
    const b = await client(remote); await b.engine.sync();
    expect(hash(await b.vault.read('边界附件.bin'))).toBe(hash(bytes)); expect(b.engine.status.phase).toBe('已同步');
  }, 60_000);

  it('80 MiB PDF 上传响应丢失后重启重试，接收端校验与历史内容保持一致', async () => {
    const remote = new MemoryStorage(); const sender = await client(remote);
    const bytes = new Uint8Array(80 * 1024 * 1024);
    for (let offset = 0; offset < bytes.length; offset += 4093) bytes[offset] = offset % 251;
    bytes.set(new TextEncoder().encode('%PDF-1.7\n')); bytes.set(new TextEncoder().encode('\n%%EOF'), bytes.length - 6);
    const expected = createHash('sha256').update(bytes).digest('hex');
    sender.vault.edit('80MiB测试.pdf', bytes);
    let once = true;
    remote.failAfterPut = key => key === `blobs/${expected}` && once ? (once = false, true) : false;
    await expect(sender.engine.sync()).rejects.toThrow('超时');
    expect(await sender.db.outbox()).toHaveLength(1);
    await sender.engine.close();
    const restarted = await client(remote, sender.vault, sender.name); await restarted.engine.sync();
    expect(await restarted.db.outbox()).toHaveLength(0);
    const receiver = await client(remote); await receiver.engine.sync();
    expect(createHash('sha256').update(await receiver.vault.read('80MiB测试.pdf')).digest('hex')).toBe(expected);
    expect(receiver.engine.status.phase).toBe('已同步');
    const revision = [...receiver.engine.graph.revisions.values()].find(r => r.path === '80MiB测试.pdf')!;
    expect(revision.size).toBe(80 * 1024 * 1024);
    expect(createHash('sha256').update(await receiver.engine.content(revision)).digest('hex')).toBe(expected);
    await restarted.engine.close(); await receiver.engine.close();
  }, 60_000);
});
