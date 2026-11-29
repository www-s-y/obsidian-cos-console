import { merge } from 'node-diff3';
import type { Revision } from './types';
import { equivalent, mergeRevision, type RevisionGraph } from './protocol';
import { decode, encode, hash } from './util';

export async function safeMerge(
  graph: RevisionGraph, a: Revision, b: Revision, read: (revision: Revision) => Promise<Uint8Array>,
): Promise<{ revision: Revision; bytes?: Uint8Array } | undefined> {
  if (a.entityId !== b.entityId || a.kind !== b.kind) return undefined;
  if (equivalent(a, b)) return { revision: mergeRevision(a, b, { path: a.path, hash: a.hash, size: a.size, deleted: a.deleted }) };
  const base = graph.commonBase(a, b);
  if (!base || a.deleted || b.deleted || base.deleted) return undefined;
  const path = a.path === b.path ? a.path : a.path === base.path ? b.path : b.path === base.path ? a.path : undefined;
  if (!path) return undefined;
  if (a.hash === b.hash) return { revision: mergeRevision(a, b, { path, hash: a.hash, size: a.size, deleted: false }) };
  if (a.hash === base.hash) return { revision: mergeRevision(a, b, { path, hash: b.hash, size: b.size, deleted: false }) };
  if (b.hash === base.hash) return { revision: mergeRevision(a, b, { path, hash: a.hash, size: a.size, deleted: false }) };
  if (a.kind !== 'file' || !/\.md$/iu.test(path) || /\.excalidraw\.md$/iu.test(path) || Math.max(a.size, b.size, base.size) > 2 * 1024 * 1024) return undefined;
  let texts: string[];
  try { texts = await Promise.all([a, base, b].map(async r => decode(await read(r)))); }
  catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  }
  // 保留原始换行符和末尾换行，不把合并标记写入笔记。
  const lines: string[][] = texts.map(text => [...(text.match(/[^\n]*\n|[^\n]+$/gu) ?? [])]);
  const result = merge(lines[0], lines[1], lines[2]);
  if (result.conflict) return undefined;
  const bytes = encode(result.result.join(''));
  return { revision: mergeRevision(a, b, { path, hash: hash(bytes), size: bytes.byteLength, deleted: false }), bytes };
}
