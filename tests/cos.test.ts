import { describe, expect, it } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
import { CosStorage, type HttpRequest, type HttpResponse } from '../src/cos';
import { buffer, decode, encode } from '../src/util';
import type { Connection } from '../src/types';
import { cosAuthorization } from '../src/signature';

const connection: Connection = { bucket: 'notes-1250000000', region: 'ap-shanghai', prefix: '测试 前缀', vaultId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', secretId: '测试标识', secretRef: '' };
const secret = '仅用于测试的虚构密钥';
const response = (text = '', status = 200, headers: Record<string, string> = {}): HttpResponse => ({ status, data: buffer(encode(text)), headers });
const escape = (value: string): string => encodeURIComponent(value).replace(/[!'()*]/gu, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

describe('COS 原生 REST 传输', () => {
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
  it('拒绝越界的分页内容', async () => {
    const cos = new CosStorage(connection, secret, async () => response('<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>other/对象</Key><Size>1</Size></Contents></ListBucketResult>'));
    await expect(cos.list('devices/')).rejects.toThrow('范围之外');
  });
});
