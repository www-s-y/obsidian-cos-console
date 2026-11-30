import { describe, expect, it } from 'vitest';
import { client, MemoryStorage, MemoryVault, pair } from './helpers';
import { hash, sequenceKey } from '../src/util';
import { buffer } from '../src/util';
import { CosStorage, type HttpResponse } from '../src/cos';

describe('同步协议与内容保护', () => {
  it('HEAD 持续 403 时，合法单字节读取仍可完成笔记和空文件的双向传输', async () => {
    const remote = new MemoryStorage();
    const cos = new CosStorage({ bucket: 'test-1250000000', region: 'ap-shanghai', prefix: 'obsidian', vaultId: 'test-vault-00000000', secretId: 'fake-id', secretRef: '' }, 'fake-key', async request => {
      const result: HttpResponse = { status: 403, headers: {}, data: new ArrayBuffer(0) };
      if (request.method === 'HEAD') return result;
      const key = decodeURIComponent(new URL(request.url).pathname).slice(cos.root.length + 1);
      const bytes = remote.objects.get(key);
      if (!bytes) return { ...result, status: 404 };
      return bytes.byteLength ? { status: 206, headers: { 'content-range': `bytes 0-0/${bytes.byteLength}` }, data: buffer(bytes.slice(0, 1)) }
        : { ...result, status: 416, headers: { 'content-range': 'bytes */0' } };
    });
    remote.head = key => cos.head(key);
    const a = await client(remote); const b = await client(remote);
    a.vault.edit('笔记.md', '完整内容'); a.vault.edit('空文件.md', ''); await a.engine.sync(); await b.engine.sync();
    expect(b.vault.text('笔记.md')).toBe('完整内容'); expect(b.vault.text('空文件.md')).toBe('');
    b.vault.edit('笔记.md', '接收端追加'); await b.engine.sync(); await a.engine.sync();
    expect(a.vault.text('笔记.md')).toBe('接收端追加'); expect(a.engine.conflicts()).toHaveLength(0);
  });
  it('首次接入按内容匹配，并同步增删改及空文件夹', async () => {
    const { a, b } = await pair();
    expect(b.vault.text('笔记.md')).toBe(a.vault.text('笔记.md'));
    a.vault.edit('附件/图.png', new Uint8Array([1, 2, 3])); await a.vault.mkdir('空目录');
    await a.engine.sync(); await b.engine.sync();
    expect(hash(await b.vault.read('附件/图.png'))).toBe(hash(await a.vault.read('附件/图.png')));
    expect(await b.vault.stat('空目录')).not.toBeNull();
    b.vault.delete('笔记.md'); await b.engine.sync(); await a.engine.sync();
    expect(await a.vault.stat('笔记.md')).toBeNull();
  });

  it('不同段修改自动三方合并并最终一致', async () => {
    const { a, b } = await pair();
    a.vault.edit('笔记.md', 'PC 修改\n中间一\n中间二\n最后一行\n');
    b.vault.edit('笔记.md', '第一行\n中间一\n中间二\niPad 修改\n');
    await a.engine.sync(); await b.engine.sync(); await a.engine.sync();
    expect(a.vault.text('笔记.md')).toBe('PC 修改\n中间一\n中间二\niPad 修改\n');
    expect(b.vault.text('笔记.md')).toBe(a.vault.text('笔记.md'));
    expect(a.engine.conflicts()).toHaveLength(0);
  });

  it('同段冲突保留双方，手动解决后传播', async () => {
    const { a, b } = await pair('基础\n');
    a.vault.edit('笔记.md', 'PC\n'); b.vault.edit('笔记.md', 'iPad\n');
    await a.engine.sync(); await b.engine.sync(); await a.engine.sync();
    expect(a.vault.text('笔记.md')).toBe('PC\n'); expect(b.vault.text('笔记.md')).toBe('iPad\n');
    const conflict = b.engine.conflicts()[0];
    expect(conflict.revisions).toHaveLength(2);
    const selected = conflict.revisions.find(r => r.author === a.db.device.id)!;
    await b.engine.resolve(conflict.key, conflict.revisions.map(r => r.id), selected.id, '双方确认\n');
    await a.engine.sync(); await b.engine.sync();
    expect(a.vault.text('笔记.md')).toBe('双方确认\n'); expect(b.vault.text('笔记.md')).toBe('双方确认\n');
    expect(a.engine.graph.history(selected.entityId).length).toBeGreaterThanOrEqual(4);
  });

  it('删除与离线修改并发时不删除修改内容', async () => {
    const { a, b } = await pair();
    a.vault.delete('笔记.md'); b.vault.edit('笔记.md', '离线重要内容');
    await a.engine.sync(); await b.engine.sync(); await a.engine.sync();
    expect(b.vault.text('笔记.md')).toBe('离线重要内容');
    expect(b.engine.conflicts()[0].reason).toBe('删除与修改并发');
    expect(await a.vault.stat('笔记.md')).toBeNull();
  });

  it('二进制内容冲突不按时间选取胜者', async () => {
    const { a, b } = await pair();
    a.vault.edit('图片.png', new Uint8Array([0])); await a.engine.sync(); await b.engine.sync();
    a.vault.edit('图片.png', new Uint8Array([1])); b.vault.edit('图片.png', new Uint8Array([2]));
    await a.engine.sync(); await b.engine.sync(); await a.engine.sync();
    expect(b.engine.conflicts()).toHaveLength(1);
    expect([...await a.vault.read('图片.png')]).toEqual([1]); expect([...await b.vault.read('图片.png')]).toEqual([2]);
  });

  it('重命名与修改并发时合并路径与内容', async () => {
    const { a, b } = await pair();
    a.vault.rename('笔记.md', '新名称.md'); a.engine.recordMove('笔记.md', '新名称.md');
    b.vault.edit('笔记.md', 'iPad 的新内容');
    await a.engine.sync(); await b.engine.sync(); await a.engine.sync();
    expect(b.vault.text('新名称.md')).toBe('iPad 的新内容');
    expect(await b.vault.stat('笔记.md')).toBeNull(); expect(a.engine.conflicts()).toHaveLength(0);
  });

  it('上传已提交但响应丢失，重启后幂等重试', async () => {
    const { remote, a, b } = await pair();
    a.vault.edit('笔记.md', '持久化修改');
    let once = true;
    remote.failAfterPut = key => key.startsWith('journals/') && once ? (once = false, true) : false;
    await expect(a.engine.sync()).rejects.toThrow('超时');
    expect(await a.db.outbox()).toHaveLength(1);
    const count = remote.objects.size;
    await a.engine.close();
    const restarted = await client(remote, a.vault, a.name);
    await restarted.engine.sync(); await b.engine.sync();
    expect(remote.objects.size).toBe(count); expect(await restarted.db.outbox()).toHaveLength(0);
    expect(b.vault.text('笔记.md')).toBe('持久化修改');
  });

  it('连续三次 HEAD 403 保留同一队列与文件，诊断记录失败阶段且不制造冲突', async () => {
    const { remote, a, b } = await pair('原始内容');
    a.vault.edit('笔记.md', '尚未上传的新内容');
    const head = remote.head.bind(remote);
    let denied = true;
    remote.head = async key => {
      if (denied && key.startsWith('blobs/')) throw new Error('COS 请求失败（403，RequestFailed）；HEAD／内容快照');
      return head(key);
    };
    let pendingId = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(a.engine.sync()).rejects.toThrow('403');
      const queue = await a.db.outbox(); expect(queue).toHaveLength(1);
      if (!attempt) pendingId = queue[0].revision.id;
      expect(queue[0].revision.id).toBe(pendingId); expect(a.engine.conflicts()).toHaveLength(0);
      expect(a.vault.text('笔记.md')).toBe('尚未上传的新内容'); expect(b.vault.text('笔记.md')).toBe('原始内容');
    }
    expect(a.engine.traces[a.engine.traces.length - 1]?.detail).toContain('阶段：上传本地版本');
    denied = false; await a.engine.sync(); await b.engine.sync();
    expect(await a.db.outbox()).toHaveLength(0); expect(b.vault.text('笔记.md')).toBe('尚未上传的新内容');
  });

  it('附件已上传但未发布日志时中断，继续修改后重试仍保留两个版本', async () => {
    const { remote, a, b } = await pair();
    const first = new Uint8Array([1, 2, 3, 4]); const second = new Uint8Array([4, 3, 2, 1]);
    a.vault.edit('附件.pdf', first); const firstHash = hash(first); let once = true;
    remote.failAfterPut = key => key === `blobs/${firstHash}` && once ? (once = false, true) : false;
    await expect(a.engine.sync()).rejects.toThrow('超时');
    expect(await a.db.outbox()).toHaveLength(1); await b.engine.sync(); expect(await b.vault.stat('附件.pdf')).toBeNull();
    await a.engine.close(); a.vault.edit('附件.pdf', second);
    const restarted = await client(remote, a.vault, a.name); await restarted.engine.sync(); await b.engine.sync();
    expect(hash(await b.vault.read('附件.pdf'))).toBe(hash(second));
    const entity = [...restarted.engine.graph.revisions.values()].find(r => r.hash === firstHash)!.entityId;
    const history = restarted.engine.graph.history(entity); expect(history).toHaveLength(2);
    for (const revision of history) expect(hash(await restarted.engine.content(revision))).toBe(revision.hash);
  });

  it('下载失败保留原文件，重启后再次手动同步恢复落盘任务', async () => {
    const { remote, a, b } = await pair('原始版本'); a.vault.edit('笔记.md', '新的版本'); await a.engine.sync();
    const newRevision = [...a.engine.graph.revisions.values()].find(r => r.hash === hash(new TextEncoder().encode('新的版本')))!;
    remote.failGet = key => key === `blobs/${newRevision.hash}`;
    await expect(b.engine.sync()).rejects.toThrow('中断'); expect(b.vault.text('笔记.md')).toBe('原始版本');
    expect(await b.db.jobs()).toHaveLength(1); await b.engine.close(); remote.failGet = undefined;
    const restarted = await client(remote, b.vault, b.name); await restarted.engine.sync();
    expect(b.vault.text('笔记.md')).toBe('新的版本'); expect(await restarted.db.jobs()).toHaveLength(0);
    expect(restarted.engine.conflicts()).toHaveLength(0);
  });

  it('重命名后恢复旧版本会形成后继版本，原有内容均可读取', async () => {
    const { a, b } = await pair('第一版'); const original = [...a.engine.graph.revisions.values()].find(r => r.path === '笔记.md')!;
    a.vault.rename('笔记.md', '新名.md'); a.engine.recordMove('笔记.md', '新名.md'); a.vault.edit('新名.md', '第二版');
    await a.engine.sync(); await b.engine.sync(); const previous = a.engine.graph.tips(original.entityId)[0];
    await a.engine.restore(original.id, [previous.id]); await b.engine.sync();
    expect(b.vault.text('笔记.md')).toBe('第一版'); expect(await b.vault.stat('新名.md')).toBeNull();
    expect(a.engine.graph.tips(original.entityId)[0].parents).toEqual([previous.id]);
    expect(new TextDecoder().decode(await a.engine.content(previous))).toBe('第二版');
  });

  it('文件写入后崩溃，可以恢复落盘任务而不产生伪冲突', async () => {
    const { remote, a, b } = await pair();
    a.vault.edit('笔记.md', '新的版本'); await a.engine.sync();
    b.vault.failAfterWrite = true;
    await expect(b.engine.sync()).rejects.toThrow('崩溃');
    expect(await b.db.jobs()).toHaveLength(1);
    await b.engine.close(); b.vault.failAfterWrite = false;
    const restarted = await client(remote, b.vault, b.name); await restarted.engine.sync();
    expect(await restarted.db.jobs()).toHaveLength(0); expect(restarted.engine.conflicts()).toHaveLength(0);
    expect(restarted.vault.text('笔记.md')).toBe('新的版本');
  });

  it('应用远端时本地再次编辑，保护本地内容', async () => {
    const { a, b } = await pair();
    a.vault.edit('笔记.md', 'PC 的修改'); await a.engine.sync();
    let once = true;
    b.vault.beforeWrite = path => { if (once) { once = false; b.vault.edit(path, '应用期间编辑'); } };
    await b.engine.sync();
    expect(b.vault.text('笔记.md')).toBe('应用期间编辑');
    await b.engine.sync(); await a.engine.sync();
    expect(b.engine.conflicts()).toHaveLength(1);
  });

  it('新设备或索引丢失不会把空仓库解释为删除', async () => {
    const { remote, a } = await pair();
    const fresh = await client(remote); await fresh.engine.sync();
    expect(fresh.vault.text('笔记.md')).toBe(a.vault.text('笔记.md'));
    expect([...fresh.engine.graph.revisions.values()].some(r => r.author === fresh.db.device.id && r.deleted)).toBe(false);
  });

  it('首次加入时同名不同内容进入冲突中心', async () => {
    const { remote } = await pair('PC 内容');
    const vault = new MemoryVault(); vault.edit('笔记.md', 'iPad 原有内容');
    const c = await client(remote, vault); await c.engine.sync();
    expect(c.vault.text('笔记.md')).toBe('iPad 原有内容'); expect(c.engine.conflicts()).toHaveLength(1);
  });

  it('独立创建的同名文件可以安全选择一个版本', async () => {
    const remote = new MemoryStorage(); const a = await client(remote); const b = await client(remote);
    await a.engine.sync(); await b.engine.sync();
    a.vault.edit('同名.md', 'A'); b.vault.edit('同名.md', 'B');
    await a.engine.sync(); await b.engine.sync(); await a.engine.sync();
    const conflict = b.engine.conflicts()[0]; expect(conflict.entityIds).toHaveLength(2);
    const selected = conflict.revisions.find(r => r.author === a.db.device.id)!;
    await b.engine.resolve(conflict.key, conflict.revisions.map(r => r.id), selected.id);
    await a.engine.sync(); await b.engine.sync();
    expect(a.vault.text('同名.md')).toBe('A'); expect(b.vault.text('同名.md')).toBe('A');
    expect(b.engine.conflicts()).toHaveLength(0);
  });

  it('历史恢复创建新版本，删除的笔记也可恢复', async () => {
    const { a, b } = await pair('第一版');
    const old = [...a.engine.graph.revisions.values()].find(r => r.path === '笔记.md')!;
    a.vault.edit('笔记.md', '第二版'); await a.engine.sync();
    a.vault.delete('笔记.md'); await a.engine.sync(); await b.engine.sync();
    await a.engine.restore(old.id, a.engine.graph.tips(old.entityId).map(r => r.id)); await b.engine.sync();
    expect(a.vault.text('笔记.md')).toBe('第一版'); expect(b.vault.text('笔记.md')).toBe('第一版');
    expect(a.engine.graph.tips(old.entityId)[0].id).not.toBe(old.id);
  });

  it('三台设备独立创建同名文件，解决结果传播时不误判为复活', async () => {
    const remote = new MemoryStorage();
    const clients = await Promise.all([client(remote), client(remote), client(remote)]);
    for (const c of clients) await c.engine.sync();
    for (let i = 0; i < clients.length; i++) { clients[i].vault.edit('同名.md', `设备 ${i}`); await clients[i].engine.sync(); }
    for (const c of clients) await c.engine.sync();
    const conflict = clients[0].engine.conflicts()[0];
    const selected = conflict.revisions.find(r => r.author === clients[2].db.device.id)!;
    await clients[0].engine.resolve(conflict.key, conflict.revisions.map(r => r.id), selected.id);
    for (let round = 0; round < 2; round++) for (const c of clients) await c.engine.sync();
    for (const c of clients) { expect(c.engine.conflicts()).toHaveLength(0); expect(c.vault.text('同名.md')).toBe('设备 2'); }
  });

  it('拒绝过期的冲突解决操作', async () => {
    const { a, b } = await pair('基础');
    a.vault.edit('笔记.md', 'A'); b.vault.edit('笔记.md', 'B'); await a.engine.sync(); await b.engine.sync();
    const conflict = b.engine.conflicts()[0];
    b.vault.edit('笔记.md', 'B 的后续修改');
    await expect(b.engine.resolve(conflict.key, conflict.revisions.map(r => r.id), conflict.revisions[0].id)).rejects.toThrow('已经变化');
    expect(b.vault.text('笔记.md')).toBe('B 的后续修改');
  });

  it('同名冲突转移身份时再次编辑，保持原基线并保留新内容', async () => {
    const remote = new MemoryStorage(); const a = await client(remote); const b = await client(remote);
    await a.engine.sync(); await b.engine.sync();
    a.vault.edit('同名.md', 'A'); b.vault.edit('同名.md', 'B'); await a.engine.sync(); await b.engine.sync();
    const conflict = b.engine.conflicts()[0]; const selected = conflict.revisions.find(r => r.author === a.db.device.id)!;
    let once = true; b.vault.beforeWrite = path => { if (once) { once = false; b.vault.edit(path, '最后一刻的新修改'); } };
    await b.engine.resolve(conflict.key, conflict.revisions.map(r => r.id), selected.id); await b.engine.sync();
    expect(b.vault.text('同名.md')).toBe('最后一刻的新修改'); expect(b.engine.conflicts().length).toBeGreaterThan(0);
    for (const [id, baseline] of b.engine.baselines) expect(baseline.entityId).toBe(id);
  });

  it('日志分页失败不推进失败项，重试不会漏记录', async () => {
    const { remote, a, b } = await pair(); remote.pageSize = 1;
    a.vault.edit('一.md', '一'); a.vault.edit('二.md', '二'); await a.engine.sync();
    const out = [...remote.objects.keys()].filter(key => key.startsWith(`journals/${a.db.device.id}/`)).sort();
    const broken = out[out.length - 1]; remote.failGet = key => key === broken;
    await expect(b.engine.sync()).rejects.toThrow('中断');
    const cursor = (await b.db.meta<Record<string, number>>('cursors'))![a.db.device.id];
    expect(broken.endsWith(sequenceKey(cursor + 1))).toBe(true);
    remote.failGet = undefined; await b.engine.sync();
    expect(b.vault.text('一.md')).toBe('一'); expect(b.vault.text('二.md')).toBe('二');
  });
});
