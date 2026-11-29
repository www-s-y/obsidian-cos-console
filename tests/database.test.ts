import { expect, it } from 'vitest';
import { client, MemoryStorage } from './helpers';
import { uuid } from '../src/util';
import type { Revision } from '../src/types';

it('批次中途发现不一致时完整回滚序号、版本和待上传记录', async () => {
  const c = await client(new MemoryStorage());
  const original: Revision = { id: uuid(), entityId: uuid(), parents: [], kind: 'folder', path: '目录', deleted: false, hash: null, size: 0, author: c.db.device.id, createdAt: new Date().toISOString() };
  await c.db.stage([{ revision: original }]);
  const next = { ...original, id: uuid(), entityId: uuid(), path: '新目录' };
  await expect(c.db.stage([{ revision: next }, { revision: { ...original, path: '不一致的路径' } }])).rejects.toThrow('不同');
  expect(await c.db.meta('sequence')).toBe(1); expect(await c.db.revisions()).toHaveLength(1); expect(await c.db.outbox()).toHaveLength(1);
  const staged = await c.db.stage([{ revision: next }]); expect(staged[0].sequence).toBe(2);
});
