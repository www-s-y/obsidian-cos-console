import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
import { CosStorage, type HttpRequest, type HttpResponse } from '../src/cos';
import { buffer, decode, encode, hash } from '../src/util';
import type { Connection } from '../src/types';
import { cosAuthorization } from '../src/signature';

const connection: Connection = { bucket: 'notes-1250000000', region: 'ap-shanghai', prefix: '测试 前缀', vaultId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', secretId: '测试标识', secretRef: '' };
const secret = '仅用于测试的虚构密钥';
const response = (text = '', status = 200, headers: Record<string, string> = {}): HttpResponse => ({ status, data: buffer(encode(text)), headers });
const escape = (value: string): string => encodeURIComponent(value).replace(/[!'()*]/gu, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('COS 原生 REST 传输', () => {
  it('成功读取返回旧 Date 时不会把下一次签名时间拨回过去', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-30T14:22:00Z'));
    const requests: HttpRequest[] = [];
    const cos = new CosStorage(connection, secret, async request => {
      requests.push(request);
      return response('内容', 200, { date: 'Mon, 30 Nov 2026 10:00:00 GMT', 'content-length': '6' });
    });
    await cos.get('repository.json'); await cos.head('blobs/current');
    const start = Number(new URLSearchParams(requests[1].headers.Authorization).get('q-sign-time')!.split(';')[0]);
    expect(Math.abs(start - Date.now() / 1000)).toBeLessThan(3);
    expect(requests[0].headers['Cache-Control']).toBe('no-cache, no-store');
    expect(requests[1].headers['Cache-Control']).toBe('no-cache, no-store');
  });
  it('大附件读取耗时六分钟时，响应 Date 不会导致后续元数据签名过期', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-30T14:00:00Z'));
    const date = new Date().toUTCString(); let captured!: HttpRequest;
    const cos = new CosStorage(connection, secret, async request => {
      if (request.method === 'GET') return new Promise(resolve => setTimeout(() => resolve(response('内容', 200, { date })), 360_000));
      captured = request; return response('', 200, { 'content-length': '6' });
    });
    const task = cos.get('blobs/slow-clock'); await vi.advanceTimersByTimeAsync(360_000); await task;
    await cos.head('blobs/next');
    const start = Number(new URLSearchParams(captured.headers.Authorization).get('q-sign-time')!.split(';')[0]);
    expect(Math.abs(start - Date.now() / 1000)).toBeLessThan(3);
  });
  it('只对明确的签名过期拒绝校正服务器时间并重试一次', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-30T16:00:00Z'));
    const calls: HttpRequest[] = [];
    const cos = new CosStorage(connection, secret, async request => {
      calls.push(request);
      if (calls.length === 1) return response('<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>', 403, { date: 'Mon, 30 Nov 2026 14:00:00 GMT' });
      return response('成功');
    });
    expect(decode((await cos.get('repository.json'))!)).toBe('成功'); expect(calls).toHaveLength(2);
    const start = Number(new URLSearchParams(calls[1].headers.Authorization).get('q-sign-time')!.split(';')[0]);
    expect(Math.abs(start - Date.parse('2026-11-30T14:00:00Z') / 1000)).toBeLessThan(3);
  });
  it('普通权限拒绝不会被当成时钟问题重试，上传不设置对象缓存属性', async () => {
    const denied = vi.fn(async () => response('<Error><Code>AccessDenied</Code><Message>Access Denied.</Message></Error>', 403, { date: new Date().toUTCString() }));
    await expect(new CosStorage(connection, secret, denied).get('journals/denied')).rejects.toThrow('AccessDenied');
    expect(denied).toHaveBeenCalledOnce();
    const write = new CosStorage(connection, secret, async request => { expect(request.headers['Cache-Control']).toBeUndefined(); return response(); });
    await write.put('probes/no-cache-metadata', encode('内容'));
  });
  it('校时重试仍被拒绝时停止，不重复写入或泄漏错误正文', async () => {
    const transport = vi.fn(async (_request: HttpRequest) => response('<Error><Code>RequestExpired</Code><Message>私人正文</Message></Error>', 403, { date: new Date().toUTCString() }));
    await expect(new CosStorage(connection, secret, transport).put('journals/operation', encode('内容'))).rejects.toThrow('签名时间无效或已过期');
    expect(transport).toHaveBeenCalledTimes(2);
    const first = transport.mock.calls[0][0]; const retry = transport.mock.calls[1][0];
    expect(retry.method).toBe(first.method); expect(retry.url).toBe(first.url); expect(retry.body).toEqual(first.body);
    expect(retry.headers['Content-MD5']).toBe(first.headers['Content-MD5']);
  });
  it('过期响应没有有效 Date 时不盲目重试，也不接受签名不匹配为时钟错误', async () => {
    const invalidDate = vi.fn(async () => response('<Error><Code>RequestExpired</Code></Error>', 403, { date: '无效日期' }));
    await expect(new CosStorage(connection, secret, invalidDate).get('repository.json')).rejects.toThrow('RequestExpired'); expect(invalidDate).toHaveBeenCalledOnce();
    const mismatch = vi.fn(async () => response('<Error><Code>SignatureDoesNotMatch</Code></Error>', 403, { date: new Date().toUTCString() }));
    await expect(new CosStorage(connection, secret, mismatch).get('repository.json')).rejects.toThrow('SignatureDoesNotMatch'); expect(mismatch).toHaveBeenCalledOnce();
  });
  it('重复读取带旧日期的仓库标记后，后续列举仍使用当前签名且没有写入', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-30T18:00:00Z'));
    const calls: string[] = [];
    const cos = new CosStorage(connection, secret, async request => {
      calls.push(request.method);
      if (new URL(request.url).pathname.endsWith('/repository.json')) return response('{}', 200, { date: 'Mon, 30 Nov 2026 10:00:00 GMT' });
      const end = Number(new URLSearchParams(request.headers.Authorization).get('q-sign-time')!.split(';')[1]);
      if (end <= Date.now() / 1000) return response('<Error><Code>AccessDenied</Code></Error>', 403);
      return response('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>', 200, { date: new Date().toUTCString() });
    });
    for (let i = 0; i < 3; i++) { await cos.get('repository.json'); expect((await cos.list('devices/')).entries).toEqual([]); await vi.advanceTimersByTimeAsync(600_000); }
    expect(calls).toHaveLength(6); expect(calls.every(method => method === 'GET')).toBe(true);
  });
  it.each(['GET', 'PUT'] as const)('附件 %s 超过 30 秒仍可完成，签名覆盖等待时间', async method => {
    vi.useFakeTimers();
    let captured!: HttpRequest;
    const cos = new CosStorage(connection, secret, request => {
      captured = request;
      return new Promise(resolve => { setTimeout(() => resolve(response('附件字节')), 90_000); });
    });
    let failure: unknown;
    const task = (method === 'GET' ? cos.get('blobs/slow') : cos.put('blobs/slow', encode('附件字节'))).catch(error => { failure = error; });
    await vi.advanceTimersByTimeAsync(90_000); await task;
    expect(failure).toBeUndefined();
    const [start, end] = new URLSearchParams(captured.headers.Authorization).get('q-sign-time')!.split(';').map(Number);
    expect(end - start).toBeGreaterThanOrEqual(600);
  });
  it('附件请求在十分钟仍未完成时超时，不自动重复发送', async () => {
    vi.useFakeTimers();
    const transport = vi.fn(() => new Promise<HttpResponse>(() => {}));
    const cos = new CosStorage(connection, secret, transport);
    let failure: unknown;
    const task = cos.get('blobs/never-finishes').catch(error => { failure = error; });
    await vi.advanceTimersByTimeAsync(599_999); expect(failure).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1); await task;
    expect(failure).toBeInstanceOf(Error); expect((failure as Error).message).toContain('队列已保留，请手动重试');
    expect(transport).toHaveBeenCalledOnce();
  });
  it('日志与 HEAD 元数据请求仍在三十秒超时', async () => {
    vi.useFakeTimers();
    const cos = new CosStorage(connection, secret, () => new Promise<HttpResponse>(() => {}));
    const log = expect(cos.get('journals/device/0000000000000001.json')).rejects.toThrow('超时');
    const metadata = expect(cos.head('blobs/metadata')).rejects.toThrow('超时');
    await vi.advanceTimersByTimeAsync(30_000); await Promise.all([log, metadata]);
  });
  it.each([
    { method: 'GET', pathname: '/obsidian/中文 +%😀.md', query: {}, signature: 'b42c4720570f66090db419ec53f68a78e5b78623' },
    { method: 'GET', pathname: '/', query: { prefix: 'obsidian/中文/', marker: 'obsidian/上一页+%.json', 'max-keys': '1000', 'encoding-type': 'url' }, signature: '6cbbeb86ac0c738fd715f0b3a6721fd25c27d993' },
    { method: 'HEAD', pathname: '/obsidian/object', query: {}, signature: '9344a42edfb88da82b61bd95a480d1e041409fe6' },
  ])('匹配官方 SDK 固定向量 $method $pathname', vector => {
    const signed = cosAuthorization({ ...vector, query: vector.query as Record<string, string>, secretId: 'AKIDEXAMPLE', secretKey: 'example-secret-not-real', keyTime: '1700000000;1700000300', headers: { host: 'notes-1250000000.cos.ap-shanghai.myqcloud.com' } });
    expect(new URLSearchParams(signed).get('q-signature')).toBe(vector.signature);
  });
  it.each(['GET', 'HEAD', 'PUT'] as const)('%s 方法的签名匹配独立 HMAC 实现', async method => {
    let captured!: HttpRequest;
    const cos = new CosStorage(connection, secret, async request => { captured = request; return response('', 200, { 'content-length': '3' }); });
    if (method === 'GET') await cos.get('中文 空格/100%+😀.md');
    else if (method === 'HEAD') await cos.head('中文 空格/100%+😀.md');
    else await cos.put('中文 空格/100%+😀.md', encode('内容'));
    const url = new URL(captured.url);
    const auth = new URLSearchParams(captured.headers.Authorization);
    const signedHeaders = auth.get('q-header-list')!.split(';');
    const headers = { ...Object.fromEntries(Object.entries(captured.headers).map(([key, value]) => [key.toLowerCase(), value])), host: url.hostname };
    const headerString = signedHeaders.map(key => `${escape(key)}=${escape(headers[key as keyof typeof headers])}`).join('&');
    const httpString = `${method.toLowerCase()}\n${decodeURIComponent(url.pathname)}\n\n${headerString}\n`;
    const stringToSign = `sha1\n${auth.get('q-sign-time')}\n${createHash('sha1').update(httpString).digest('hex')}\n`;
    const signingKey = createHmac('sha1', secret).update(auth.get('q-key-time')!).digest('hex');
    const signature = createHmac('sha1', signingKey).update(stringToSign).digest('hex');
    expect(auth.get('q-signature')).toBe(signature);
    expect(url.hostname).toBe('notes-1250000000.cos.ap-shanghai.myqcloud.com');
  });
  it('上传附带匹配正文的 Content-MD5', async () => {
    const bytes = encode('中文与附件内容');
    const cos = new CosStorage(connection, secret, async request => {
      expect(request.headers['Content-MD5']).toBe(createHash('md5').update(bytes).digest('base64'));
      expect(decode(new Uint8Array(request.body!))).toBe('中文与附件内容'); return response();
    }); await cos.put('blobs/test', bytes);
  });
  it('80 MiB 附件通过 REST 适配器传输，正文与双重校验值保持一致', async () => {
    const bytes = new Uint8Array(80 * 1024 * 1024); bytes[0] = 37; bytes[bytes.length - 1] = 99;
    const expected = createHash('sha256').update(bytes).digest('hex');
    let stored!: ArrayBuffer;
    const cos = new CosStorage(connection, secret, async request => {
      if (request.method === 'PUT') {
        expect(request.headers['Content-MD5']).toBe(createHash('md5').update(bytes).digest('base64'));
        expect(request.headers['x-cos-meta-sha256']).toBe(expected);
        stored = request.body!; expect(stored.byteLength).toBe(bytes.byteLength);
        expect(createHash('sha256').update(new Uint8Array(stored)).digest('hex')).toBe(expected);
        return response();
      }
      return { status: 200, headers: {}, data: stored };
    });
    await cos.put(`blobs/${expected}`, bytes);
    expect(createHash('sha256').update((await cos.get(`blobs/${expected}`))!).digest('hex')).toBe(expected);
  }, 30_000);
  it('列表正确还原中文和特殊字符并保留分页游标', async () => {
    let captured!: HttpRequest;
    const root = `${connection.prefix}/${connection.vaultId}/`;
    const cos = new CosStorage(connection, secret, async request => {
      captured = request;
      return response(`<ListBucketResult><EncodingType>url</EncodingType><IsTruncated>true</IsTruncated><NextMarker>${escape(root + 'devices/设备+%.json')}</NextMarker><Contents><Key>${escape(root + 'devices/设备+%.json')}</Key><Size>12</Size></Contents></ListBucketResult>`);
    });
    const page = await cos.list('devices/', 'devices/前一页.json');
    expect(page.entries).toEqual([{ key: 'devices/设备+%.json', size: 12 }]); expect(page.next).toBe('devices/设备+%.json');
    const url = new URL(captured.url); expect(url.searchParams.get('marker')).toBe(root + 'devices/前一页.json');
  });
  it('404 与权限错误分开处理，错误不泄漏签名或服务响应正文', async () => {
    const notFound = new CosStorage(connection, secret, async () => response('', 404)); expect(await notFound.get('不存在')).toBeNull();
    const denied = new CosStorage(connection, secret, async () => response('<Error><Code>AccessDenied</Code><Message>敏感正文</Message></Error>', 403));
    await expect(denied.get('对象')).rejects.toThrow('403，AccessDenied');
    await expect(denied.get('对象')).rejects.not.toThrow('敏感正文');
  });
  it('HEAD 和单字节读取均被拒绝时保留原失败请求和安全请求编号', async () => {
    const key = 'blobs/私人文件路径';
    const transport = vi.fn(async () => response('', 403, { 'X-Cos-Request-Id': 'NjYxMjM0NTY=', Server: 'tencent-cos' }));
    const cos = new CosStorage(connection, secret, transport);
    let failure = '';
    try { await cos.head(key); } catch (error) { failure = (error as Error).message; }
    expect(failure).toContain('403，RequestFailed'); expect(failure).toContain('HEAD／内容快照');
    expect(failure).toContain(hash(encode(key)).slice(0, 12)); expect(failure).toContain('请求编号：NjYxMjM0NTY=');
    expect(failure).toContain('服务标识：腾讯云 COS'); expect(transport).toHaveBeenCalledTimes(2);
    for (const privateText of [key, connection.bucket, connection.prefix, connection.vaultId, connection.secretId, secret]) expect(failure).not.toContain(privateText);
  });
  it('HEAD 403 时通过签名的单字节 GET 确认 80 MiB 对象大小', async () => {
    const calls: HttpRequest[] = [];
    const cos = new CosStorage(connection, secret, async request => {
      calls.push(request);
      if (request.method === 'HEAD') return response('', 403);
      expect(request.headers.Range).toBe('bytes=0-0');
      expect(new URLSearchParams(request.headers.Authorization).get('q-header-list')).toContain('range');
      return { status: 206, headers: { 'Content-Range': 'bytes 0-0/83886080' }, data: buffer(new Uint8Array([37])) };
    });
    expect(await cos.head('blobs/large')).toEqual({ size: 80 * 1024 * 1024 });
    expect(calls.map(request => request.method)).toEqual(['HEAD', 'GET']);
    expect(calls[1].url).toBe(calls[0].url);
  });
  it('HEAD 403 不能推断不存在，只有后续 GET 明确 404 才返回不存在', async () => {
    const cos = new CosStorage(connection, secret, async request => response('', request.method === 'HEAD' ? 403 : 404));
    expect(await cos.head('blobs/missing')).toBeNull();
  });
  it.each(['bytes 1-1/20', 'bytes 0-0/0', 'bytes 0-0/NaN', 'bytes 0-0/9007199254740992', ''])('拒绝单字节读取的无效范围 %s', async range => {
    const cos = new CosStorage(connection, secret, async request => request.method === 'HEAD' ? response('', 403) : response('x', 206, { 'content-range': range }));
    await expect(cos.head('blobs/invalid')).rejects.toThrow('范围');
  });
  it('单字节读取返回多字节时拒绝元数据，不据此覆盖本地文件', async () => {
    const cos = new CosStorage(connection, secret, async request => request.method === 'HEAD' ? response('', 403) : response('xx', 206, { 'content-range': 'bytes 0-0/20' }));
    await expect(cos.head('blobs/invalid')).rejects.toThrow('范围');
  });
  it('服务端忽略 Range 时仅接受长度与完整响应正文一致的 200', async () => {
    const cos = new CosStorage(connection, secret, async request => request.method === 'HEAD' ? response('', 403) : response('文件', 200, { 'content-length': '6' }));
    expect(await cos.head('blobs/small')).toEqual({ size: 6 });
    const invalid = new CosStorage(connection, secret, async request => request.method === 'HEAD' ? response('', 403) : response('文件', 200, { 'content-length': '20' }));
    await expect(invalid.head('blobs/invalid')).rejects.toThrow('大小');
  });
  it('HEAD 403 后的 GET 错误保留具体拒绝码，且不发起写入', async () => {
    const calls: string[] = [];
    const cos = new CosStorage(connection, secret, async request => {
      calls.push(request.method);
      return request.method === 'HEAD' ? response('', 403) : response('<Error><Code>AccessDenied</Code><RequestId>request-get</RequestId></Error>', 403);
    });
    await expect(cos.head('blobs/denied')).rejects.toThrow('AccessDenied');
    expect(calls).toEqual(['HEAD', 'GET']);
  });
  it('正常 HEAD 不触发额外读取；非 403 错误也不发起兼容查询', async () => {
    const transport = vi.fn(async () => response('', 200, { 'content-length': '12' }));
    expect(await new CosStorage(connection, secret, transport).head('blobs/normal')).toEqual({ size: 12 });
    expect(transport).toHaveBeenCalledOnce();
    const unavailable = vi.fn(async () => response('', 503));
    await expect(new CosStorage(connection, secret, unavailable).head('blobs/normal')).rejects.toThrow('503');
    expect(unavailable).toHaveBeenCalledOnce();
  });
  it('空对象只接受标准的零大小范围响应，其他 416 不能当作空文件', async () => {
    const empty = new CosStorage(connection, secret, async request => request.method === 'HEAD' ? response('', 403) : response('', 416, { 'content-range': 'bytes */0' }));
    expect(await empty.head('blobs/empty')).toEqual({ size: 0 });
    const invalid = new CosStorage(connection, secret, async request => request.method === 'HEAD' ? response('', 403) : response('', 416));
    await expect(invalid.head('blobs/invalid')).rejects.toThrow('416');
  });
  it('日志 403 保留安全的 XML 请求编号，HTML 拒绝页不被推断为权限不足', async () => {
    const cos = new CosStorage(connection, secret, async () => response('<Error><Code>AccessDenied</Code><RequestId>request-123</RequestId><Message>敏感正文</Message></Error>', 403));
    await expect(cos.get('journals/私人设备/0000000000000001.json')).rejects.toThrow('GET／版本日志');
    await expect(cos.get('journals/私人设备/0000000000000001.json')).rejects.toThrow('请求编号：request-123');
    const proxy = new CosStorage(connection, secret, async () => response('<html>敏感正文</html>', 403, { 'x-cos-request-id': '非法 请求编号', server: '私人代理' }));
    let failure = '';
    try { await proxy.get('repository.json'); } catch (error) { failure = (error as Error).message; }
    expect(failure).toContain('GET／仓库标记'); expect(failure).toContain('请求编号：未提供');
    expect(failure).toContain('服务标识：未确认');
    for (const value of ['敏感正文', '私人代理', '非法 请求编号', '权限不足']) expect(failure).not.toContain(value);
  });
  it('拒绝越界的分页内容', async () => {
    const cos = new CosStorage(connection, secret, async () => response('<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>other/对象</Key><Size>1</Size></Contents></ListBucketResult>'));
    await expect(cos.list('devices/')).rejects.toThrow('范围之外');
  });
});
