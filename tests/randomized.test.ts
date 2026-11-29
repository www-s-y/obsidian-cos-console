import { describe, expect, it } from 'vitest';
import { client, MemoryStorage } from './helpers';
import { encode, hash } from '../src/util';

describe('多设备随机调度', () => {
  for (const seed of [7, 29, 101, 2026, 1129]) it(`种子 ${seed}：重复同步和并发编辑均保留已捕获版本`, async () => {
    let state = seed;
    const random = (): number => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
    const remote = new MemoryStorage(); remote.pageSize = 3;
    const clients = await Promise.all([client(remote), client(remote), client(remote)]);
    for (const c of clients) await c.engine.sync();
    const savedHashes = new Set<string>();
    for (let step = 0; step < 25; step++) {
      const actor = clients[Math.floor(random() * clients.length)];
      const path = `随机${Math.floor(random() * 2)}.md`;
      const content = `种子 ${seed}，修改 ${step}，设备 ${actor.db.device.id}\n`;
      actor.vault.edit(path, content); savedHashes.add(hash(encode(content)));
      await actor.engine.sync();
      for (const observer of clients) if (random() > 0.55) await observer.engine.sync();
    }
    for (const c of clients) await c.engine.sync();
    for (const conflict of clients[0].engine.conflicts()) {
      const selected = conflict.revisions.find(r => !r.deleted)!;
      await clients[0].engine.resolve(conflict.key, conflict.revisions.map(r => r.id), selected.id);
    }
    for (let round = 0; round < 2; round++) for (const c of clients) await c.engine.sync();
    for (const c of clients) expect(c.engine.conflicts()).toHaveLength(0);
    for (const path of ['随机0.md', '随机1.md']) expect(clients.map(c => c.vault.text(path))).toEqual(Array(3).fill(clients[0].vault.text(path)));
    for (const digest of savedHashes) expect(hash(remote.objects.get(`blobs/${digest}`)!)).toBe(digest);
  });
});
