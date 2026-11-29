import { ConsoleView, CosSettingsTab, TextModal, type ConsoleHost } from '../../src/ui';
import { RepositoryDB } from '../../src/database';
import { SyncEngine } from '../../src/engine';
import { DEFAULT_SETTINGS } from '../../src/types';
import { decode, uuid } from '../../src/util';
import { MemoryStorage, MemoryVault } from '../helpers';
import { Notice } from 'obsidian';

const remote = new MemoryStorage();
const pc = new MemoryVault();
const ipad = new MemoryVault();
const listeners = new Set<() => void>();
const pcEngine = new SyncEngine(await RepositoryDB.open('preview-pc-' + uuid(), 'Windows PC'), remote, pc, '.obsidian', () => listeners.forEach(fn => fn()));
const ipadEngine = new SyncEngine(await RepositoryDB.open('preview-ipad-' + uuid(), 'iPad Pro 2018'), remote, ipad);
await pcEngine.load(); await ipadEngine.load();
pc.edit('欢迎使用.md', '# 欢迎使用 COS 云仓库\n\n笔记属于你，历史也属于你。\n');
pc.edit('项目/周计划.md', '# 本周计划\n\n周一：整理资料\n周二：完成初稿\n');
pc.edit('项目/阅读清单.md', '# 阅读清单\n\n- 分布式系统\n- 设计心理学\n');
pc.edit('归档/旅行想法.md', '# 旅行想法\n\n这是一份可以从回收站恢复的示例笔记。\n');
for (let i = 1; i <= 12; i++) pc.edit(`随记/灵感 ${String(i).padStart(2, '0')}.md`, `# 灵感 ${i}\n\n在日常里留下一点思考。\n`);
await pcEngine.sync(); await ipadEngine.sync();
pc.edit('项目/周计划.md', '# 本周计划\n\n周一：PC 修改的计划\n周二：完成初稿\n');
ipad.edit('项目/周计划.md', '# 本周计划\n\n周一：iPad 修改的计划\n周二：完成初稿\n');
pc.delete('归档/旅行想法.md');
await pcEngine.sync(); await ipadEngine.sync(); await pcEngine.sync();

const host: ConsoleHost = {
  app: {} as ConsoleHost['app'],
  settings: { ...DEFAULT_SETTINGS, bucket: 'notes-1250000000', region: 'ap-shanghai', prefix: 'obsidian', vaultId: 'preview-vault-000000000000', enabled: true },
  engine: pcEngine,
  subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  openSettings() { new CosSettingsTab(host.app, host).display(); },
  async syncNow() { await pcEngine.sync(); },
  async toggleSync() { host.settings.enabled = !host.settings.enabled; host.engine = host.settings.enabled ? pcEngine : undefined; listeners.forEach(fn => fn()); },
  async reconnect() { host.engine = pcEngine; await pcEngine.sync(); },
  async openLocal(path) { new TextModal(host.app, path, pc.text(path), '示例笔记，仅用于界面测试。').open(); },
  connectionInfo() { new TextModal(host.app, '连接信息示例', JSON.stringify({ schema: 1, bucket: host.settings.bucket, region: host.settings.region, prefix: 'obsidian', vaultId: host.settings.vaultId }, null, 2)).open(); },
  async exportDiagnostics() { new TextModal(host.app, '脱敏诊断示例', JSON.stringify(pcEngine.diagnostics(), null, 2)).open(); },
  async exportRevision(revision) { new TextModal(host.app, revision.path, decode(await pcEngine.content(revision))).open(); },
  async connect() { new Notice('界面测试不会连接真实 COS'); },
  async testConnection() { new Notice('界面测试不会连接真实 COS'); },
};
const view = new ConsoleView({} as never, host); await view.onOpen();
document.getElementById('theme')!.addEventListener('click', () => document.body.classList.toggle('dark'));
