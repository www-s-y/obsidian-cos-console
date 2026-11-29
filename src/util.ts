import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { EXPORT_FOLDER } from './types';

export const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
export const decode = (bytes: Uint8Array): string => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
export const hash = (bytes: Uint8Array): string => bytesToHex(sha256(bytes));
export const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) =>
  item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
export const jsonBytes = (value: unknown): Uint8Array => encode(canonical(value));
export const uuid = (): string => crypto.randomUUID();
export const sequenceKey = (sequence: number): string => String(sequence).padStart(16, '0') + '.json';
export const pathKey = (path: string): string => path.normalize('NFC').toLowerCase();
export const isChild = (path: string, folder: string): boolean => path.startsWith(folder + '/');
export const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);
export const pauseUI = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

export class LocalChangedError extends Error {
  constructor(message = '本地内容已变化，将重新核对并保留修改') { super(message); }
}

export function pathError(path: string): string | undefined {
  if (!path || path.startsWith('/') || path.includes('\\')) return '路径必须是仓库内的相对路径';
  for (const part of path.split('/')) {
    if (!part || part === '.' || part === '..') return '路径包含空目录或越界目录';
    if (/[<>:"|?*\x00-\x1f]/u.test(part) || /[. ]$/u.test(part)) return '路径包含 Windows 不支持的字符或结尾';
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part)) return '路径使用了 Windows 保留名称';
  }
  return undefined;
}

export function excluded(path: string, configDir = '.obsidian'): boolean {
  const parts = path.split('/');
  return path === configDir || isChild(path, configDir) ||
    parts.some(p => ['.git', '.trash', '.cos-local'].includes(p) || p.startsWith('.cos-case-')) ||
    path === EXPORT_FOLDER || isChild(path, EXPORT_FOLDER);
}

export function portablePath(path: string): void {
  const error = pathError(path);
  if (error || excluded(path)) throw new Error(error || '不能操作插件保留目录');
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.name === 'QuotaExceededError') return '设备本地存储空间不足，已保留原文件和待同步操作，请释放空间后重试';
  if (error instanceof Error && error.name === 'VersionError') return '本地数据库版本较新，请升级插件，不能直接清空数据库';
  const value = error instanceof Error ? error.message : String(error);
  return value.replace(/https?:\/\/[^\s]+/giu, '[已隐藏地址]')
    .replace(/(SecretKey|SecretId|Authorization|q-signature|token)\s*[:=]\s*[^\s,;]+/giu, '$1=[已隐藏]')
    .slice(0, 500);
}

export function buffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

export function sizeLabel(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / 1024 / 1024).toFixed(1)} MiB`;
}

export function validateConnection(value: unknown): asserts value is Record<string, string> {
  if (!value || typeof value !== 'object') throw new Error('连接信息必须是 JSON 对象');
  const c = value as Record<string, unknown>;
  if (typeof c.bucket !== 'string' || !/^[a-z0-9][a-z0-9-]*-\d+$/u.test(c.bucket)) throw new Error('存储桶名称须包含 APPID，例如 notes-1250000000');
  if (typeof c.region !== 'string' || !/^[a-z]+-[a-z]+(?:-[a-z]+)?\d?$/u.test(c.region)) throw new Error('请输入有效地域，例如 ap-shanghai');
  if (typeof c.prefix !== 'string' || !c.prefix || pathError(c.prefix)) throw new Error('请输入有效的独立仓库前缀');
  if (typeof c.vaultId !== 'string' || !/^[a-z0-9-]{16,64}$/u.test(c.vaultId)) throw new Error('仓库标识无效，请创建仓库或导入连接信息');
}
