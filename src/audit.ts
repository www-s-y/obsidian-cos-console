import type { SyncEngine } from './engine';
import type { LocalVault, ObjectStorage } from './types';
import { MAX_FILE_SIZE } from './types';
import { parseJSON, parseJournal, RevisionGraph } from './protocol';
import { encode, errorMessage, excluded, hash, pauseUI, same } from './util';

export async function inspectRepository(engine: SyncEngine, vault: LocalVault, remote: ObjectStorage, configDir: string, inspectCloud: boolean) {
  const snapshot = await engine.db.inspect();
  const pathId = (path: string): string => hash(encode(path));
  const local: { pathId: string; kind: string; size: number; hash: string | null; requestObjectId?: string; error?: string }[] = [];
  const paths = new Set(snapshot.revisions.map(r => r.path));
  let localError: string | undefined;
  try {
    const entries = (await vault.list()).filter(e => !excluded(e.path, configDir));
    for (const entry of entries) {
      paths.add(entry.path);
      const row: typeof local[number] = { pathId: pathId(entry.path), kind: entry.kind, size: entry.size, hash: null };
      local.push(row);
      if (entry.kind === 'file') {
        if (entry.size > MAX_FILE_SIZE) row.error = '文件超过 100 MiB，自检不读取内容';
        else {
          try {
            const bytes = await vault.read(entry.path);
            const after = await vault.stat(entry.path);
            row.hash = hash(bytes); row.requestObjectId = hash(encode('blobs/' + row.hash)).slice(0, 12);
            if (!after || after.size !== entry.size || after.mtime !== entry.mtime || bytes.byteLength !== entry.size) row.error = '自检期间文件变化，结果不能作为稳定快照';
          } catch (error) { row.error = errorMessage(error); }
        }
      }
      if (local.length % 25 === 0) await pauseUI();
    }
  } catch (error) { localError = errorMessage(error); }

  const cloudGraph = new RevisionGraph();
  const cloudDevices = new Set<string>();
  const cloud = { requested: inspectCloud, complete: false, startedAt: new Date().toISOString(), finishedAt: '', error: undefined as string | undefined };
  if (inspectCloud) {
    try {
      const sequences = new Map<string, number>();
      let marker: string | undefined;
      do {
        const page = await remote.list('devices/', marker);
        for (const entry of page.entries) {
          const match = /^devices\/([a-z0-9-]{1,100})\.json$/u.exec(entry.key);
          if (!match || entry.size > 8192) throw new Error('云端设备登记无效，不能确认完整版本关系');
          const bytes = await remote.get(entry.key);
          if (!bytes) throw new Error('核对期间设备登记不可读取');
          const device = parseJSON(bytes, 8192);
          if (device.schema !== 1 || device.id !== match[1] || typeof device.name !== 'string' || device.name.length > 100) throw new Error('云端设备登记协议或标识无效');
          cloudDevices.add(match[1]);
        }
        if (page.next && (page.next === marker || (marker && page.next < marker))) throw new Error('云端设备分页没有前进');
        marker = page.next;
      } while (marker);
      marker = undefined;
      do {
        const page = await remote.list('journals/', marker);
        for (const entry of page.entries) {
          const match = /^journals\/([a-z0-9-]{1,100})\/(\d{16})\.json$/u.exec(entry.key);
          if (!match || entry.size > 1024 * 1024) throw new Error('云端日志名称或大小不符合协议，无法完成只读核对');
          if (!cloudDevices.has(match[1])) throw new Error('发现未登记设备的日志，不能确认完整版本关系');
          const sequence = Number(match[2]);
          if (sequence !== (sequences.get(match[1]) ?? 0) + 1) throw new Error('云端日志存在序号空洞，不能确认完整版本关系');
          const bytes = await remote.get(entry.key);
          if (!bytes) throw new Error('核对期间云端日志不可读取，不能确认完整版本关系');
          const journal = parseJournal(bytes, match[1], sequence);
          const existing = cloudGraph.revisions.get(journal.revision.id);
          if (existing && !same(existing, journal.revision)) throw new Error('云端同一版本标识对应不同内容，不能确认完整版本关系');
          cloudGraph.add(journal.revision); paths.add(journal.revision.path); sequences.set(match[1], sequence);
          if (cloudGraph.revisions.size % 25 === 0) await pauseUI();
        }
        if (page.next && (page.next === marker || (marker && page.next < marker))) throw new Error('云端日志分页没有前进');
        marker = page.next;
      } while (marker);
      cloudGraph.validate(); cloud.complete = true;
    } catch (error) { cloud.error = errorMessage(error); }
  }
  cloud.finishedAt = new Date().toISOString();

  const combined = new RevisionGraph();
  let graphError: string | undefined;
  try {
    for (const revision of snapshot.revisions) combined.add(revision);
    combined.validate();
    for (const revision of cloudGraph.revisions.values()) {
      const existing = combined.revisions.get(revision.id);
      if (existing && !same(existing, revision)) throw new Error('本地和云端的同一版本标识内容不同');
      combined.add(revision);
    }
    if (cloud.complete) combined.validate();
  } catch (error) { graphError = errorMessage(error); }
  const branches = combined.entityIds().filter(id => combined.tips(id).length > 1);
  const sameNames = [...combined.byPath()].filter(([, tips]) => new Set(tips.filter(r => !r.deleted).map(r => r.entityId)).size > 1);
  const baselinesByPath = new Map<string, typeof snapshot.baselines>();
  for (const baseline of snapshot.baselines) if (!combined.revisions.get(baseline.revisionId)?.deleted) {
    const id = pathId(baseline.path); const entries = baselinesByPath.get(id) ?? [];
    entries.push(baseline); baselinesByPath.set(id, entries);
  }
  const differences = local.filter(row => {
    return row.error || !(baselinesByPath.get(row.pathId) ?? []).some(b => b.kind === row.kind && b.hash === row.hash);
  }).map(row => ({ pathId: row.pathId, error: row.error, hash: row.hash }));
  const localPaths = new Set(local.map(row => row.pathId));
  for (const baseline of snapshot.baselines) if (!localPaths.has(pathId(baseline.path)) && !combined.revisions.get(baseline.revisionId)?.deleted) {
    differences.push({ pathId: pathId(baseline.path), hash: null, error: '本地项目缺失；只读核对不将其推断为云端删除' });
  }
  const pendingIds = new Set(snapshot.outbox.map(j => j.revision.id));
  const missingPublished = cloud.complete ? snapshot.revisions.filter(r => !pendingIds.has(r.id) && !cloudGraph.revisions.has(r.id)).map(r => r.id) : [];
  const payloads: { hash: string; size?: number; valid: boolean }[] = [];
  for (const digest of new Set(snapshot.outbox.map(j => j.revision.hash).filter((value): value is string => !!value))) {
    const bytes = await engine.db.payload(digest);
    payloads.push({ hash: digest, size: bytes?.byteLength, valid: !!bytes && hash(bytes) === digest && snapshot.outbox.filter(j => j.revision.hash === digest).every(j => j.revision.size === bytes.byteLength) });
  }
  const redactPath = <T extends { path: string }>(value: T): T => ({ ...value, path: `[路径:${pathId(value.path)}]` });
  const cleanError = (message?: string): string | undefined => {
    if (!message) return message;
    for (const path of [...paths].sort((a, b) => b.length - a.length)) if (path) message = message.split(path).join(`[路径:${pathId(path)}]`);
    return message;
  };
  cloud.error = cleanError(cloud.error);
  for (const row of local) row.error = cleanError(row.error);
  for (const row of differences) row.error = cleanError(row.error);
  const report = {
    报告格式: 1, 生成时间: new Date().toISOString(),
    说明: '只读自检，不保存编辑器、不上传笔记、不推进游标、不解决冲突。云端核对只读取版本日志，不验证所有快照正文。',
    诊断: engine.diagnostics(), 云端核对: cloud,
    判定: { 本地文件数: local.filter(e => e.kind === 'file').length, 待上传数: snapshot.outbox.length, 本地扫描错误: cleanError(localError),
      版本关系错误: graphError, 已观察到的多分支数: branches.length, 已观察到的同名身份冲突数: sameNames.length,
      完整冲突核对完成: cloud.complete && !graphError && !localError && differences.length === 0 && missingPublished.length === 0 && local.every(row => !row.error),
      限制: '本地与基线不同不一定是冲突；云端读取不完整时不能判定两端无冲突。扫描期间其他设备仍可能写入。' },
    本地文件: local, 本地与基线差异: differences,
    版本索引: snapshot.revisions.map(redactPath), 本地基线: snapshot.baselines.map(redactPath),
    待传队列: snapshot.outbox.map(j => ({ ...j, revision: redactPath(j.revision), requestObjectId: j.revision.hash ? hash(encode('blobs/' + j.revision.hash)).slice(0, 12) : null })),
    待落盘任务: snapshot.jobs.map(j => ({ ...j, previous: j.previous ? redactPath(j.previous) : null })),
    接收游标: snapshot.cursors, 本地日志序号: snapshot.sequence,
    待传快照检查: payloads, 云端未观察到的已记录版本: missingPublished,
    云端版本: [...cloudGraph.revisions.values()].map(redactPath), 云端设备: [...cloudDevices],
    待传操作中云端已观察到的版本: snapshot.outbox.filter(j => cloudGraph.revisions.has(j.revision.id)).map(j => j.revision.id),
  };
  return report;
}
