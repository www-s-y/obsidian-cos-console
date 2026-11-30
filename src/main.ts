import { Notice, Platform, Plugin, TFile, requestUrl, type WorkspaceLeaf } from 'obsidian';
import { CosStorage } from './cos';
import { RepositoryDB } from './database';
import { repositoryMarker, SyncEngine } from './engine';
import { DEFAULT_SETTINGS, EXPORT_FOLDER, type Connection, type Revision, type Settings } from './types';
import { buffer, encode, errorMessage, excluded, hash, uuid, validateConnection } from './util';
import { ObsidianVault, saveOpenEditors } from './vault';
import { ConsoleView, COS_VIEW, CosSettingsTab, TextModal, type ConsoleHost } from './ui';

export default class CosConsolePlugin extends Plugin implements ConsoleHost {
  settings: Settings = { ...DEFAULT_SETTINGS };
  engine?: SyncEngine;
  lastError?: string;
  private readonly listeners = new Set<() => void>();
  private statusEl?: HTMLElement;
  private renderTimer?: number;
  private remote?: CosStorage;
  private manualSync?: Promise<void>;
  private releaseLock?: () => void;
  private lockTask?: Promise<unknown>;
  private connecting = false;
  private unloaded = false;
  private reportTask: Promise<unknown> = Promise.resolve();

  async onload(): Promise<void> {
    const saved = await this.loadData() as Partial<Settings> | null;
    for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
      if (saved && typeof saved[key] === typeof DEFAULT_SETTINGS[key]) Object.assign(this.settings, { [key]: saved[key] });
    }
    this.registerView(COS_VIEW, (leaf: WorkspaceLeaf) => new ConsoleView(leaf, this));
    this.addSettingTab(new CosSettingsTab(this.app, this));
    this.addRibbonIcon('cloud', '打开 COS 云仓库', () => void this.openConsole());
    this.addCommand({ id: 'open-console', name: '打开云仓库控制台', callback: () => void this.openConsole() });
    this.addCommand({ id: 'sync-now', name: '立即同步', callback: () => void this.syncNow().catch(error => this.report(error)) });
    this.addCommand({ id: 'export-diagnostics', name: '导出脱敏诊断', callback: () => void this.exportDiagnostics().catch(error => this.report(error)) });
    this.addCommand({ id: 'inspect-repository', name: '只读核对云端并导出 Agent 自检', callback: () => void this.exportDiagnostics().catch(error => this.report(error)) });
    this.addCommand({ id: 'connection-info', name: '显示另一设备的连接信息', callback: () => this.connectionInfo() });
    this.registerObsidianProtocolHandler('cos-cloud-console-inspect', params => {
      const requestId = /^[a-f0-9-]{36}$/u.test(params.request ?? '') ? params.request : undefined;
      return this.writeAgentReport(true, requestId).catch(error => this.report(error));
    });
    this.statusEl = this.addStatusBarItem();
    const dirty = (path: string): void => {
      if (excluded(path, this.app.vault.configDir)) return;
      this.engine?.markDirty(path);
    };
    this.registerEvent(this.app.vault.on('create', file => dirty(file.path)));
    this.registerEvent(this.app.vault.on('modify', file => dirty(file.path)));
    this.registerEvent(this.app.workspace.on('editor-change', (_editor, info) => { if (info.file) dirty(info.file.path); }));
    this.registerEvent(this.app.vault.on('delete', file => dirty(file.path)));
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
      if (excluded(oldPath, this.app.vault.configDir) || excluded(file.path, this.app.vault.configDir)) return;
      this.engine?.recordMove(oldPath, file.path);
    }));
    this.app.workspace.onLayoutReady(() => {
      if (this.settings.enabled) void this.start().catch(error => this.report(error));
      this.emit();
    });
  }

  onunload(): void {
    this.unloaded = true;
    window.clearTimeout(this.renderTimer);
    void this.stop();
  }
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private emit = (): void => {
    if (this.unloaded) return;
    this.statusEl?.setText(`COS · ${this.engine?.status.phase ?? (this.lastError ? '连接失败' : '未连接')}`);
    if (this.renderTimer) return;
    this.renderTimer = window.setTimeout(() => { this.renderTimer = undefined; for (const listener of this.listeners) listener(); }, 200);
  };
  private report(error: unknown): void { this.lastError = errorMessage(error); new Notice(this.lastError, 8000); this.emit(); }
  async syncNow(): Promise<void> {
    if (this.manualSync) return this.manualSync;
    const engine = this.engine;
    const remote = this.remote;
    const vaultId = this.settings.vaultId;
    if (!engine || !remote) throw new Error('请先在插件设置中连接 COS 仓库');
    if (engine.status.busy) return engine.idle();
    let contactedCloud = false;
    const task = (async () => {
      await saveOpenEditors(this.app);
      contactedCloud = true;
      await repositoryMarker(remote, vaultId, false);
      await engine.sync();
    })();
    this.manualSync = task;
    try {
      await task; this.lastError = undefined;
    } catch (error) {
      this.lastError = errorMessage(error); this.emit();
      await this.saveAutomaticReport(contactedCloud);
      throw error;
    } finally {
      this.manualSync = undefined; this.emit();
    }
  }
  private storage(connection: Connection, secret: string): CosStorage {
    return new CosStorage(connection, secret, async request => {
      const response = await requestUrl({ ...request, throw: false });
      return { status: response.status, headers: response.headers, data: response.arrayBuffer };
    });
  }
  private localId(): string {
    const key = 'cos-cloud-console-local-id';
    let id = this.app.loadLocalStorage(key) as string | null;
    if (!id) { id = uuid(); this.app.saveLocalStorage(key, id); }
    return id;
  }
  private async lock(name: string): Promise<void> {
    if (!navigator.locks) throw new Error('当前环境缺少安全写入锁，请更新 Obsidian 和系统后再试');
    let acquired!: () => void;
    let rejected!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { acquired = resolve; rejected = reject; });
    this.lockTask = navigator.locks.request(name, { ifAvailable: true }, async lock => {
      if (!lock) { rejected(new Error('另一个窗口正在同步此仓库，请保留一个同步窗口')); return; }
      await new Promise<void>(resolve => { this.releaseLock = resolve; acquired(); });
    }).catch(error => rejected(new Error(`无法取得安全写入锁：${errorMessage(error)}`)));
    await ready;
  }
  private async start(): Promise<void> {
    await this.stop();
    if (this.unloaded) return;
    validateConnection(this.settings);
    if (!this.app.secretStorage) throw new Error('请更新至 Obsidian 1.11.4 或更高版本');
    const secret = this.app.secretStorage.getSecret(this.settings.secretRef);
    if (!secret) throw new Error('本设备没有 COS 密钥，请在设置中重新输入 SecretKey');
    const remote = this.storage(this.settings, secret);
    if (this.unloaded) return;
    const databaseName = `cos-cloud-console-${this.localId()}-${hash(encode(`${this.settings.bucket}/${this.settings.region}/${this.settings.prefix}/${this.settings.vaultId}`))}`;
    await this.lock(databaseName);
    try {
      const db = await RepositoryDB.open(databaseName, Platform.isMobile ? 'iPad／移动设备' : 'Windows／桌面设备');
      this.remote = remote;
      this.engine = new SyncEngine(db, remote, new ObsidianVault(this.app), this.app.vault.configDir, this.emit);
      await this.engine.load(); this.lastError = undefined; this.emit();
      if (this.unloaded) await this.stop();
      else void this.saveAutomaticReport();
    } catch (error) { await this.stop(); throw error; }
  }
  private async stop(): Promise<void> {
    await this.manualSync?.catch(() => {});
    await this.reportTask;
    const engine = this.engine; this.engine = undefined; this.remote = undefined;
    try { await engine?.close(); }
    finally { this.releaseLock?.(); this.releaseLock = undefined; await this.lockTask; this.lockTask = undefined; }
    this.emit();
  }
  async connect(draft: Settings, enteredSecret: string, create: boolean): Promise<void> {
    if (this.connecting) throw new Error('正在连接，请稍候');
    this.connecting = true;
    try {
      const candidate = { ...draft, vaultId: create ? uuid() : draft.vaultId, enabled: true };
      validateConnection(candidate);
      if (!this.app.secretStorage) throw new Error('请先更新至 Obsidian 1.11.4 或更高版本');
      const secret = enteredSecret || (candidate.secretRef ? this.app.secretStorage.getSecret(candidate.secretRef) : null);
      if (!secret) throw new Error('请输入本设备的 SecretKey');
      await this.stop();
      const remote = this.storage(candidate, secret);
      await repositoryMarker(remote, candidate.vaultId, create);
      candidate.secretRef = 'cos-' + this.localId();
      this.app.secretStorage.setSecret(candidate.secretRef, secret);
      this.settings = candidate; await this.saveData(this.settings); await this.start();
      this.emit();
    } finally { this.connecting = false; }
  }
  async testConnection(draft: Settings, enteredSecret: string): Promise<void> {
    const candidate = { ...draft, vaultId: draft.vaultId || uuid() };
    validateConnection(candidate);
    const secret = enteredSecret || this.app.secretStorage?.getSecret(candidate.secretRef);
    if (!secret) throw new Error('请输入 SecretKey');
    const remote = this.storage(candidate, secret);
    await remote.list('probes/');
    const bytes = encode('COS 云仓库连接检查');
    const key = 'probes/' + uuid();
    if (await remote.head(key) !== null || await remote.get(key) !== null) throw new Error('连接检查的随机对象已存在，请重新检查');
    await remote.put(key, bytes);
    if (hash(await remote.get(key) ?? new Uint8Array()) !== hash(bytes)) throw new Error('连接检查内容校验失败');
    if ((await remote.head(key))?.size !== bytes.byteLength) throw new Error('连接检查元数据校验失败');
    new Notice('列举、不存在对象查询、写入、读取和元数据检查通过；同步仍需验证实际对象');
  }
  async toggleSync(): Promise<void> {
    if (this.connecting) throw new Error('连接正在更新，请稍候');
    this.settings.enabled = !this.settings.enabled; await this.saveData(this.settings);
    if (this.settings.enabled) await this.start();
    else { await this.stop(); this.lastError = undefined; }
  }
  async reconnect(): Promise<void> { await this.start(); }
  openSettings(): void {
    const setting = (this.app as unknown as { setting: { open(): void; openTabById(id: string): void } }).setting;
    setting.open(); setting.openTabById(this.manifest.id);
  }
  async openConsole(): Promise<void> {
    let leaf = this.app.workspace.getLeavesOfType(COS_VIEW)[0];
    if (!leaf) { leaf = this.app.workspace.getLeaf('tab'); await leaf.setViewState({ type: COS_VIEW, active: true }); }
    await this.app.workspace.revealLeaf(leaf);
  }
  async openLocal(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) throw new Error('此文件尚未落盘，请同步或处理冲突后再打开');
    await this.app.workspace.getLeaf(false).openFile(file);
  }
  connectionInfo(): void {
    if (!this.settings.vaultId) { new Notice('请先建立或连接仓库'); return; }
    const { bucket, region, prefix, vaultId } = this.settings;
    new TextModal(this.app, '另一设备的连接信息', JSON.stringify({ schema: 1, bucket, region, prefix, vaultId }, null, 2), '复制此信息到 iPad 的插件设置，再单独输入该设备的 COS 密钥。').open();
  }
  private async exportFile(name: string, bytes: Uint8Array): Promise<string> {
    const adapter = new ObsidianVault(this.app); await adapter.mkdir(EXPORT_FOLDER);
    const safeName = name.replace(/[<>:"/\\|?*\x00-\x1f]/gu, '_');
    const path = `${EXPORT_FOLDER}/${Date.now()}-${uuid().slice(0, 6)}-${safeName}`;
    await this.app.vault.createBinary(path, buffer(bytes)); return path;
  }
  async exportRevision(revision: Revision): Promise<void> {
    if (!this.engine || revision.kind !== 'file' || revision.deleted) throw new Error('此版本没有可下载的文件内容');
    const bytes = await this.engine.content(revision);
    const path = await this.exportFile(revision.path.split('/').pop()!, bytes); new Notice(`历史文件已导出至 ${path}`, 8000);
  }
  async exportDiagnostics(): Promise<void> {
    const path = await this.writeAgentReport(true);
    new Notice(`只读自检已导出至 ${path}，包含版本关系、队列与文件哈希；不含密钥或笔记正文`, 8000);
  }
  async inspectRepository(inspectCloud = false): Promise<Record<string, unknown>> {
    if (!this.engine) throw new Error('请连接仓库后再导出诊断');
    const engine = this.engine;
    const report = await engine.inspect(inspectCloud);
    report.诊断 = engine.diagnostics(this.lastError);
    return report;
  }
  private async writeAgentReport(inspectCloud: boolean, requestId?: string): Promise<string> {
    const report = await this.inspectRepository(inspectCloud);
    if (requestId) report.请求标识 = requestId;
    return this.exportFile('Agent自检报告.json', encode(JSON.stringify(report, null, 2)));
  }
  private saveAutomaticReport(inspectCloud = false): Promise<unknown> {
    const task = this.reportTask.then(() => this.writeAgentReport(inspectCloud)).catch(error => {
      new Notice(`Agent 自检报告保存失败：${errorMessage(error)}；请保留原同步错误和队列`, 8000);
    });
    this.reportTask = task;
    return task;
  }
}
