import { expect, it } from 'vitest';
import { CosStorage } from '../src/cos';
import { encode, hash, uuid } from '../src/util';

const configured = ['COS_TEST_BUCKET', 'COS_TEST_REGION', 'COS_TEST_SECRET_ID', 'COS_TEST_SECRET_KEY'].every(name => !!process.env[name]);

it.skipIf(!configured)('真实 COS：在独立测试前缀验证列举、写入、读取、HEAD 与中文对象键', async () => {
  const storage = new CosStorage({
    bucket: process.env.COS_TEST_BUCKET!, region: process.env.COS_TEST_REGION!, secretId: process.env.COS_TEST_SECRET_ID!,
    secretRef: '', prefix: 'cos-console-integration-tests', vaultId: uuid(),
  }, process.env.COS_TEST_SECRET_KEY!, async request => {
    const response = await fetch(request.url, { method: request.method, headers: request.headers, body: request.body });
    return { status: response.status, headers: Object.fromEntries(response.headers), data: await response.arrayBuffer() };
  });
  const bytes = encode('真实服务连接验证'); const key = 'probes/中文 +%😀.md';
  await storage.put(key, bytes);
  expect(hash((await storage.get(key))!)).toBe(hash(bytes));
  expect((await storage.head(key))!.size).toBe(bytes.length);
  expect((await storage.list('probes/')).entries.map(e => e.key)).toContain(key);
}, 60_000);
