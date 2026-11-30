import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

if (!process.argv[2]) throw new Error('用法：node scripts/inspect-vault.mjs <Obsidian 仓库绝对路径>');
const root = resolve(process.argv[2]);
let requested;
if (process.argv.includes('--refresh')) {
  if (process.platform !== 'win32') throw new Error('自动唤起目前支持 Windows；其他平台请执行插件的只读核对命令');
  const manifest = JSON.parse(await readFile(join(root, '.obsidian/plugins/cos-cloud-console/manifest.json'), 'utf8'));
  const version = /^(\d+)\.(\d+)\.(\d+)$/u.exec(manifest.version)?.slice(1).map(Number);
  if (!version || !(version[0] > 0 || version[1] > 1 || (version[1] === 1 && version[2] >= 4))) throw new Error('请先将仓库中的 COS 云仓库更新到 0.1.4 或更高版本，再使用直接查询');
  const registry = JSON.parse(await readFile(join(process.env.APPDATA, 'obsidian/obsidian.json'), 'utf8'));
  const vaultId = Object.entries(registry.vaults).find(([, vault]) => resolve(vault.path).toLowerCase() === root.toLowerCase())?.[0];
  if (!vaultId || !/^[a-f0-9]{16}$/u.test(vaultId)) throw new Error('未在 Obsidian 登记中找到此仓库，请先打开该仓库');
  requested = randomUUID();
  const uri = `obsidian://cos-cloud-console-inspect?vault=${vaultId}&request=${requested}`;
  const launched = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Start-Process -FilePath '${uri}' -WindowStyle Hidden`], { windowsHide: true, encoding: 'utf8' });
  if (launched.error || launched.status !== 0) throw new Error('未能唤起 Obsidian 的只读查询入口，请确认已启用插件');
}
const digest = value => createHash('sha256').update(value).digest('hex');
const excluded = new Set(['.obsidian', '.git', '.trash', '.cos-local', 'COS 本地导出']);
const local = [];
async function walk(directory, parent = '') {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (excluded.has(entry.name) || entry.name.startsWith('.cos-case-')) continue;
    const path = parent ? parent + '/' + entry.name : entry.name;
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) {
      local.push({ pathId: digest(path), kind: 'folder', hash: null, size: 0 });
      await walk(absolute, path);
    } else if (entry.isFile()) {
      const before = await stat(absolute); const hasher = createHash('sha256');
      for await (const chunk of createReadStream(absolute)) hasher.update(chunk);
      const after = await stat(absolute); const hash = hasher.digest('hex');
      local.push({ pathId: digest(path), kind: 'file', hash, size: after.size, stable: before.mtimeMs === after.mtimeMs && before.size === after.size, requestObjectId: digest('blobs/' + hash).slice(0, 12) });
    }
  }
}
const exportFolder = join(root, 'COS 本地导出');
const reports = [];
if (requested) {
  let received = false;
  for (let attempt = 0; attempt < 120 && !received; attempt++) {
    let candidates = [];
    try { candidates = (await readdir(exportFolder)).filter(name => name.endsWith('-Agent自检报告.json')).sort().reverse().slice(0, 8); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const name of candidates) {
      try { if (JSON.parse(await readFile(join(exportFolder, name), 'utf8')).请求标识 === requested) { received = true; break; } }
      catch (error) { if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error; }
    }
    if (!received) await new Promise(resolve => setTimeout(resolve, 500));
  }
  if (!received) throw new Error('一分钟内未收到本次只读报告；请确认仓库和插件已打开，已有报告与待传操作保留');
}
try {
  for (const name of await readdir(exportFolder)) if (/-(?:Agent自检报告|同步诊断)\.json$/u.test(name)) reports.push({ name, mtime: (await stat(join(exportFolder, name))).mtimeMs });
} catch (error) { if (error.code !== 'ENOENT') throw error; }
reports.sort((a, b) => b.mtime - a.mtime);
let selected = reports[0];
if (requested) for (const candidate of reports) {
  const data = JSON.parse(await readFile(join(exportFolder, candidate.name), 'utf8'));
  if (data.请求标识 === requested) { selected = candidate; break; }
}
const report = selected ? JSON.parse(await readFile(join(exportFolder, selected.name), 'utf8')) : {};
await walk(root);
const error = report.诊断?.操作错误 ?? report.操作错误 ?? report.诊断?.状态?.error ?? report.状态?.error ?? '';
const objectId = /对象标识：([a-f0-9]{12})/u.exec(error)?.[1];
const captured = new Map((report.本地文件 ?? []).map(entry => [entry.pathId, entry]));
const changed = local.filter(entry => captured.size && (!captured.has(entry.pathId) || captured.get(entry.pathId).hash !== entry.hash));
const localIds = new Set(local.map(entry => entry.pathId));
const missing = [...captured.keys()].filter(id => !localIds.has(id));
const complete = report.判定?.完整冲突核对完成 === true && changed.length === 0 && missing.length === 0 && local.every(entry => entry.stable !== false);
console.log(JSON.stringify({
  检查时间: new Date().toISOString(), 本地文件数: local.filter(entry => entry.kind === 'file').length,
  本地目录数: local.filter(entry => entry.kind === 'folder').length, 总字节数: local.reduce((sum, entry) => sum + entry.size, 0),
  读取的报告: selected?.name ?? null, 插件版本: report.诊断?.插件版本 ?? report.插件版本 ?? null,
  报告生成时间: report.生成时间 ?? null, 云端观测时间: report.云端核对?.finishedAt ?? null,
  待传操作: report.待传队列?.length ?? report.状态?.pendingUploads ?? null,
  云端完整核对: complete, 结论: complete ? '已对照报告中的云端观察结果；仍需留意其他设备在报告之后的新修改' : '证据不足以判断两端无冲突；需要完整且有效的云端只读核对报告',
  错误: error, 失败对象匹配: objectId ? local.filter(entry => entry.requestObjectId === objectId) : [],
  报告之后的本地差异: captured.size ? changed : null, 报告之后缺失的路径标识: captured.size ? missing : null,
  本地版本关系判定: report.判定 ?? null,
}, null, 2));
