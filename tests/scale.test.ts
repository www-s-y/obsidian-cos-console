import { describe, expect, it } from 'vitest';
import { client, MemoryStorage } from './helpers';
import { MAX_FILE_SIZE } from '../src/types';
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
  }, 120_000);

  it('50 MiB 边界附件保持字节一致', async () => {
    const remote = new MemoryStorage(); const a = await client(remote);
    const bytes = new Uint8Array(MAX_FILE_SIZE); bytes[0] = 7; bytes[bytes.length - 1] = 99;
    a.vault.edit('边界附件.bin', bytes); await a.engine.sync();
    const b = await client(remote); await b.engine.sync();
    expect(hash(await b.vault.read('边界附件.bin'))).toBe(hash(bytes)); expect(b.engine.status.phase).toBe('已同步');
  }, 60_000);
});
