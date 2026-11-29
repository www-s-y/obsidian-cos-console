import { hmac } from '@noble/hashes/hmac.js';
import { sha1 } from '@noble/hashes/legacy.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { encode } from './util';

export const cosEncode = (value: string): string => encodeURIComponent(value).replace(/[!'()*]/gu, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

interface SignOptions {
  method: string;
  pathname: string;
  headers: Record<string, string>;
  query: Record<string, string>;
  secretId: string;
  secretKey: string;
  keyTime: string;
}

function normalized(values: Record<string, string>): [string, string][] {
  return Object.entries(values).map(([key, value]): [string, string] => [cosEncode(key.toLowerCase()), cosEncode(value)])
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

// 遵循腾讯云 COS 请求签名规范，固定向量由官方 SDK 1.10.1 生成并独立验证。
// https://cloud.tencent.com/document/product/436/7778
export function cosAuthorization(options: SignOptions): string {
  const headers = normalized(options.headers);
  const query = normalized(options.query);
  const format = (entries: [string, string][]): string => entries.map(([key, value]) => `${key}=${value}`).join('&');
  const httpString = [options.method.toLowerCase(), options.pathname, format(query), format(headers), ''].join('\n');
  const signKey = bytesToHex(hmac(sha1, encode(options.secretKey), encode(options.keyTime)));
  const stringToSign = ['sha1', options.keyTime, bytesToHex(sha1(encode(httpString))), ''].join('\n');
  const signature = bytesToHex(hmac(sha1, encode(signKey), encode(stringToSign)));
  return [
    'q-sign-algorithm=sha1', `q-ak=${options.secretId}`, `q-sign-time=${options.keyTime}`, `q-key-time=${options.keyTime}`,
    `q-header-list=${headers.map(([key]) => key).join(';')}`, `q-url-param-list=${query.map(([key]) => key).join(';')}`, `q-signature=${signature}`,
  ].join('&');
}
