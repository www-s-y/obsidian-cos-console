import { md5 } from '@noble/hashes/legacy.js';
import { XMLParser } from 'fast-xml-parser';
import type { Connection, ObjectPage, ObjectStorage } from './types';
import { buffer, encode, errorMessage, hash, validateConnection } from './util';
import { cosAuthorization, cosEncode } from './signature';

export interface HttpRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: ArrayBuffer;
}
export interface HttpResponse { status: number; headers: Record<string, string>; data: ArrayBuffer }
export type Transport = (request: HttpRequest) => Promise<HttpResponse>;

const parser = new XMLParser({ ignoreAttributes: true, parseTagValue: false, isArray: name => name === 'Contents' });

class CosHttpError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export class CosStorage implements ObjectStorage {
  readonly root: string;
  private clockOffset = 0;

  constructor(private readonly connection: Connection, private readonly secretKey: string, private readonly transport: Transport) {
    validateConnection(connection);
    if (!connection.secretId || !secretKey) throw new Error('请填写 SecretId 和 SecretKey');
    this.root = `${connection.prefix}/${connection.vaultId}/`;
  }

  private async request(method: 'GET' | 'HEAD' | 'PUT', key: string | null, query: Record<string, string> = {}, data?: Uint8Array, retryClock = true, range?: string): Promise<HttpResponse> {
    const pathname = key === null ? '/' : '/' + this.root + key;
    const hostname = `${this.connection.bucket}.cos.${this.connection.region}.myqcloud.com`;
    const timeoutMs = key?.startsWith('blobs/') && method !== 'HEAD' && !range ? 600_000 : 30_000;
    const category = key === null ? '对象列表' : key === 'repository.json' ? '仓库标记' : key.startsWith('blobs/') ? '内容快照' : key.startsWith('journals/') ? '版本日志' : key.startsWith('devices/') ? '设备信息' : key.startsWith('probes/') ? '连接探测' : '其他对象';
    const context = `${method}／${category}；对象标识：${hash(encode(key ?? query.prefix ?? '')).slice(0, 12)}`;
    const headers: Record<string, string> = { host: hostname };
    if (method !== 'PUT') headers['Cache-Control'] = 'no-cache, no-store';
    if (range) headers.Range = range;
    if (data) {
      headers['Content-Type'] = 'application/octet-stream';
      headers['Content-MD5'] = btoa(String.fromCharCode(...md5(data)));
      headers['x-cos-meta-sha256'] = hash(data);
    }
    const now = Math.round((Date.now() + this.clockOffset) / 1000) - 1;
    const authorization = cosAuthorization({
      secretId: this.connection.secretId, secretKey: this.secretKey, method,
      pathname, headers, query, keyTime: `${now};${now + Math.max(300, timeoutMs / 1000)}`,
    });
    const queryString = Object.entries(query).map(([k, v]) => `${cosEncode(k)}=${cosEncode(v)}`).join('&');
    const url = `https://${hostname}${pathname.split('/').map(cosEncode).join('/')}${queryString ? '?' + queryString : ''}`;
    delete headers.host;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let response: HttpResponse;
    try {
      response = await Promise.race([
        this.transport({ url, method, headers: { ...headers, Authorization: authorization }, body: data ? buffer(data) : undefined }),
        new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error(`COS 请求超时，队列已保留，请手动重试；${context}`)), timeoutMs); }),
      ]);
    } finally { clearTimeout(timeout); }
    const serverDate = Object.entries(response.headers).find(([key]) => key.toLowerCase() === 'date')?.[1];
    if (response.status === 404) return response;
    if (range && response.status === 416 && Object.entries(response.headers).some(([key, value]) => key.toLowerCase() === 'content-range' && value === 'bytes */0')) return response;
    if (response.status < 200 || response.status >= 300) {
      let code = '';
      let xmlRequestId: unknown;
      let expiredMessage = false;
      try {
        const detail = parser.parse(new TextDecoder().decode(response.data.slice(0, 65_536))).Error;
        code = String(detail?.Code ?? ''); xmlRequestId = detail?.RequestId;
        expiredMessage = typeof detail?.Message === 'string' && /^request (?:has )?expired[.!]?$/iu.test(detail.Message.trim());
      } catch { /* HEAD 或代理拒绝响应可能没有 XML 正文。 */ }
      const clockError = ['RequestTimeTooSkewed', 'RequestExpired', 'Request has expired'].includes(code) || (code === 'AccessDenied' && expiredMessage);
      // 成功响应可能来自缓存，或在大文件传输数分钟前生成，不能据此校时。
      if (retryClock && response.status === 403 && clockError && serverDate && Number.isFinite(Date.parse(serverDate))) {
        this.clockOffset = Date.parse(serverDate) - Date.now();
        return this.request(method, key, query, data, false, range);
      }
      const safeCode = /^[a-z0-9_-]{1,80}$/iu.test(code) ? code : 'RequestFailed';
      const requestId = Object.entries(response.headers).find(([key]) => key.toLowerCase() === 'x-cos-request-id')?.[1] ?? xmlRequestId;
      const safeRequestId = typeof requestId === 'string' && /^[a-z0-9+/=_-]{1,160}$/iu.test(requestId) ? requestId : '未提供';
      const server = Object.entries(response.headers).find(([key]) => key.toLowerCase() === 'server')?.[1];
      throw new CosHttpError(`COS 请求失败（${response.status}，${safeCode}）；${context}；请求编号：${safeRequestId}；服务标识：${server?.toLowerCase() === 'tencent-cos' ? '腾讯云 COS' : '未确认'}${clockError ? '；拒绝原因：签名时间无效或已过期' : ''}`, response.status);
    }
    return response;
  }

  async get(key: string): Promise<Uint8Array | null> {
    const response = await this.request('GET', key);
    return response.status === 404 ? null : new Uint8Array(response.data);
  }
  async put(key: string, data: Uint8Array): Promise<void> {
    const response = await this.request('PUT', key, {}, data);
    if (response.status === 404) throw new Error('存储桶不存在或地域不匹配');
  }
  async head(key: string): Promise<{ size: number } | null> {
    let response: HttpResponse;
    let ranged = false;
    try { response = await this.request('HEAD', key); }
    catch (error) {
      if (!(error instanceof CosHttpError) || error.status !== 403) throw error;
      // HEAD 没有错误正文；通过独立授权的单字节读取确认元数据，不能把 403 当成不存在。
      try { response = await this.request('GET', key, {}, undefined, true, 'bytes=0-0'); ranged = true; }
      catch (readError) { throw new Error(`单字节查询失败：${errorMessage(readError)}；原 HEAD 错误：${error.message}`); }
    }
    if (response.status === 404) return null;
    if (ranged) {
      const range = Object.entries(response.headers).find(([key]) => key.toLowerCase() === 'content-range')?.[1];
      if (response.status === 416 && range === 'bytes */0') return { size: 0 };
      if (response.status === 206) {
        const match = /^bytes 0-0\/([1-9]\d*)$/u.exec(range ?? '');
        const size = Number(match?.[1]);
        if (!match || !Number.isSafeInteger(size) || response.data.byteLength !== 1) throw new Error('COS 单字节查询返回的范围或大小无效，未继续同步');
        return { size };
      }
      if (response.status !== 200) throw new Error('COS 单字节查询返回了无效状态，未继续同步');
    }
    const raw = Object.entries(response.headers).find(([key]) => key.toLowerCase() === 'content-length')?.[1];
    const size = Number(raw);
    if (raw === undefined || !Number.isSafeInteger(size) || size < 0) throw new Error('COS 未返回有效的对象大小');
    if (ranged && response.data.byteLength !== size) throw new Error('COS 完整响应的大小与正文不符，未继续同步');
    return { size };
  }
  async list(prefix: string, marker?: string): Promise<ObjectPage> {
    const query: Record<string, string> = { prefix: this.root + prefix, 'max-keys': '1000', 'encoding-type': 'url' };
    if (marker) query.marker = this.root + marker;
    const response = await this.request('GET', null, query);
    if (response.status === 404) throw new Error('存储桶不存在或地域不匹配');
    let result: Record<string, unknown>;
    try {
      result = parser.parse(new TextDecoder().decode(response.data)).ListBucketResult;
      if (!result || typeof result !== 'object') throw new Error();
    } catch { throw new Error('COS 对象列表响应无效'); }
    const encoded = result.EncodingType === 'url';
    const contents = (result.Contents ?? []) as { Key: string; Size: string }[];
    const entries = contents.map(item => {
      const fullKey = encoded ? decodeURIComponent(item.Key) : item.Key;
      if (!fullKey.startsWith(this.root + prefix)) throw new Error('COS 返回了仓库范围之外的对象');
      const size = Number(item.Size);
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('COS 对象大小无效');
      return { key: fullKey.slice(this.root.length), size };
    });
    let next: string | undefined;
    if (result.IsTruncated === 'true') {
      const raw = result.NextMarker as string | undefined;
      if (raw) {
        const fullMarker = encoded ? decodeURIComponent(raw) : raw;
        if (!fullMarker.startsWith(this.root + prefix)) throw new Error('COS 分页游标超出仓库范围');
        next = fullMarker.slice(this.root.length);
      } else next = entries[entries.length - 1]?.key;
      if (!next || (marker && next <= marker)) throw new Error('COS 分页游标没有前进，已停止列表读取');
    }
    return { entries, next };
  }
}
