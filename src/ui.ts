import { ItemView, Modal, Notice, PluginSettingTab, Setting, type App, type WorkspaceLeaf } from 'obsidian';
import { diffLines } from 'diff';
import type { SyncEngine } from './engine';
import type { Conflict, Revision, Settings } from './types';
import { decode, errorMessage, sizeLabel, validateConnection } from './util';

export const COS_VIEW = 'cos-cloud-console-view';

export interface ConsoleHost {
  app: App;
  settings: Settings;
  engine?: SyncEngine;
  lastError?: string;
  subscribe(listener: () => void): () => void;
  openSettings(): void;
  syncNow(): Promise<void>;
  toggleSync(): Promise<void>;
  reconnect(): Promise<void>;
  openLocal(path: string): Promise<void>;
  connectionInfo(): void;
  exportDiagnostics(): Promise<void>;
  exportRevision(revision: Revision): Promise<void>;
  connect(draft: Settings, secret: string, create: boolean): Promise<void>;
  testConnection(draft: Settings, secret: string): Promise<void>;
}

function action(parent: HTMLElement, label: string, work: () => void | Promise<void>, primary = false): HTMLButtonElement {
  const element = parent.createEl('button', { text: label, cls: primary ? 'mod-cta' : '' });
  element.type = 'button';
  element.addEventListener('click', () => {
    element.disabled = true;
    void Promise.resolve().then(work).catch(error => new Notice(errorMessage(error), 8000)).finally(() => { element.disabled = false; });
  });
  return element;
}
const time = (iso?: string): string => iso ? new Date(iso).toLocaleString('zh-CN') : '尚未完成';
const author = (engine: SyncEngine, revision: Revision): string => revision.author === 'auto' ? '自动合并' : engine.devices.get(revision.author)?.name ?? '未知设备';

export class TextModal extends Modal {
  constructor(app: App, private readonly title: string, private readonly value: string, private readonly description = '') { super(app); }
  onOpen(): void {
    this.titleEl.setText(this.title); this.contentEl.addClass('cos-modal');
    this.contentEl.createEl('p', { text: this.description, cls: 'cos-muted' });
    const area = this.contentEl.createEl('textarea', { cls: 'cos-code-area' }); area.value = this.value; area.readOnly = true;
    action(this.contentEl, '全选', () => { area.focus(); area.select(); });
    action(this.contentEl, '复制', async () => {
      try { await navigator.clipboard.writeText(this.value); new Notice('已复制'); }
      catch { area.focus(); area.select(); new Notice('请使用系统复制操作'); }
    });
  }
  onClose(): void { this.contentEl.empty(); }
}

export class ConsoleView extends ItemView {
  private tab = '总览';
  private search = '';
  private folder = '';
  private entity?: string;
  private limit = 100;
  private unsubscribe?: () => void;

  constructor(leaf: WorkspaceLeaf, private readonly host: ConsoleHost) { super(leaf); }
  getViewType(): string { return COS_VIEW; }
  getDisplayText(): string { return 'COS 云仓库'; }
  getIcon(): string { return 'cloud'; }
  async onOpen(): Promise<void> {
    this.contentEl.addClass('cos-console');
    this.unsubscribe = this.host.subscribe(() => {
      const active = this.contentEl.ownerDocument.activeElement;
      if (active instanceof HTMLElement && this.contentEl.contains(active) && ['INPUT', 'TEXTAREA'].includes(active.tagName)) return;
      this.render();
    });
    this.render();
  }
  async onClose(): Promise<void> { this.unsubscribe?.(); this.contentEl.empty(); }

  private render(): void {
    const root = this.contentEl; root.empty();
    const top = root.createDiv('cos-top');
    const heading = top.createDiv(); heading.createDiv({ text: '你的笔记，始终有迹可循', cls: 'cos-eyebrow' });
    heading.createEl('h1', { text: 'COS 云仓库' });
    const tools = top.createDiv('cos-actions');
    action(tools, '连接设置', () => this.host.openSettings());
    action(tools, '立即同步', () => this.host.syncNow(), true).disabled = !this.host.engine || !!this.host.engine?.status.busy;
    const status = this.host.engine?.status;
    const strip = root.createDiv('cos-status');
    strip.createSpan({ cls: status?.error || this.host.lastError ? 'cos-dot is-error' : status?.busy ? 'cos-dot is-busy' : 'cos-dot' });
    strip.createSpan({ text: status?.phase ?? (this.host.lastError ? '连接失败' : this.host.settings.enabled ? '正在连接' : '尚未连接仓库') });
    if (status?.progress) strip.createSpan({ cls: 'cos-small', text: `${status.progress.current} / ${status.progress.total}` });
    strip.createSpan({ cls: 'cos-muted', text: this.host.settings.bucket ? `${this.host.settings.bucket} · ${this.host.settings.region}` : '先在 PC 建立仓库，再让 iPad 加入' });
    const tabs = root.createDiv('cos-tabs'); tabs.setAttribute('role', 'tablist');
    for (const label of ['总览', '云端文件', '历史版本', '回收站', '冲突中心', '诊断']) {
      const tab = action(tabs, label, () => { this.tab = label; this.limit = 100; this.render(); });
      tab.setAttribute('role', 'tab'); tab.setAttribute('aria-selected', String(this.tab === label));
    }
    const body = root.createDiv('cos-body');
    const error = status?.error ?? this.host.lastError;
    if (error) body.createDiv({ cls: 'cos-alert', text: error });
    const engine = this.host.engine;
    if (!engine) {
      const empty = body.createDiv('cos-empty'); empty.createEl('h2', { text: this.host.settings.enabled ? '连接尚未就绪' : this.host.settings.vaultId ? '仓库连接已断开' : '连接属于你的云仓库' });
      empty.createEl('p', { text: '使用腾讯云 COS 私有存储桶，在 Windows 与 iPad 之间同步笔记和附件。' });
      if (this.host.settings.vaultId) action(empty, '连接仓库', () => this.host.settings.enabled ? this.host.reconnect() : this.host.toggleSync(), true);
      action(empty, '设置 COS 连接', () => this.host.openSettings()); return;
    }
    if (this.tab === '总览') this.overview(body, engine);
    else if (this.tab === '云端文件') this.files(body, engine, false);
    else if (this.tab === '回收站') this.files(body, engine, true);
    else if (this.tab === '历史版本') this.history(body, engine);
    else if (this.tab === '冲突中心') this.conflicts(body, engine);
    else this.diagnostics(body, engine);
  }

  private overview(body: HTMLElement, engine: SyncEngine): void {
    const metrics = body.createDiv('cos-metrics');
    const files = engine.graph.entityIds().filter(id => engine.graph.tips(id).some(r => !r.deleted && r.kind === 'file')).length;
    for (const [label, value] of [['云端文件', String(files)], ['待上传版本', String(engine.status.pendingUploads)], ['待应用版本', String(engine.status.pendingDownloads)], ['待处理冲突', String(engine.conflicts().length)]]) {
      const card = metrics.createDiv('cos-metric'); card.createSpan({ text: label, cls: 'cos-muted' }); card.createDiv({ text: value, cls: 'cos-number' });
    }
    const panel = body.createDiv('cos-panel'); panel.createEl('h2', { text: '同步状态' });
    panel.createEl('p', { text: `上次全部同步完成：${time(engine.status.lastSuccess)}` });
    panel.createEl('p', { text: '仅点击“立即同步”或执行同步命令时双向传输。空闲、保存笔记及回到前台均不自动访问云端；冲突文件保留各方版本，等待你处理。', cls: 'cos-muted' });
    const controls = panel.createDiv('cos-actions');
    action(controls, this.host.settings.enabled ? '断开连接' : '连接仓库', () => this.host.toggleSync());
    action(controls, '连接另一台设备', () => this.host.connectionInfo());
    const devicePanel = body.createDiv('cos-panel'); devicePanel.createEl('h2', { text: '已加入设备' });
    for (const device of engine.devices.values()) {
      const row = devicePanel.createDiv('cos-list-row'); row.createSpan({ text: device.name });
      row.createSpan({ cls: 'cos-muted', text: `${device.id.slice(0, 8)}${device.id === engine.db.device.id ? ' · 本设备' : ''}` });
    }
    if (engine.status.issues.length) {
      const issues = body.createDiv('cos-panel'); issues.createEl('h2', { text: '需要处理' });
      for (const issue of engine.status.issues.slice(0, 100)) issues.createDiv({ cls: 'cos-issue', text: `${issue.path ?? ''} ${issue.message}` });
    }
  }

  private files(body: HTMLElement, engine: SyncEngine, deleted: boolean): void {
    const toolbar = body.createDiv('cos-toolbar');
    const input = toolbar.createEl('input', { type: 'search', placeholder: '搜索文件名或路径', attr: { 'aria-label': '搜索文件名或路径' } }); input.value = this.search;
    const rows = body.createDiv();
    body.createDiv({ cls: 'cos-caption', text: '显示最近一次同步的索引；点击“立即同步”更新云端文件与历史。' });
    if (!deleted) {
      const breadcrumb = toolbar.createDiv('cos-actions');
      action(breadcrumb, '根目录', () => { this.folder = ''; this.render(); });
      if (this.folder) action(breadcrumb, this.folder, () => { this.folder = this.folder.includes('/') ? this.folder.slice(0, this.folder.lastIndexOf('/')) : ''; this.render(); });
    }
    const draw = (): void => {
      rows.empty();
      const conflicts = new Set(engine.conflicts().flatMap(c => c.entityIds));
      let records = engine.graph.entityIds().map(id => engine.graph.tips(id)).filter(tips => deleted ? tips.every(r => r.deleted) : tips.some(r => !r.deleted))
        .map(tips => tips.find(r => r.deleted === deleted) ?? tips[0])
        .filter(r => r.path.toLowerCase().includes(this.search.toLowerCase()))
        .sort((a, b) => Number(a.kind === 'file') - Number(b.kind === 'file') || a.path.localeCompare(b.path, 'zh-CN'));
      if (!deleted && !this.search) records = records.filter(r => {
        const relative = this.folder ? r.path.startsWith(this.folder + '/') ? r.path.slice(this.folder.length + 1) : null : r.path;
        return relative !== null && !relative.includes('/');
      });
      rows.createDiv({ cls: 'cos-caption', text: `${records.length} 项${deleted ? ' · 恢复将创建新版本' : ''}` });
      if (!records.length) rows.createDiv({ cls: 'cos-empty', text: deleted ? '没有已删除的项目' : '当前目录没有匹配的文件' });
      for (const revision of records.slice(0, this.limit)) {
        const row = rows.createDiv('cos-file-row');
        const name = row.createDiv('cos-file-name');
        if (revision.kind === 'folder' && !deleted) action(name, '▸ ' + (this.search ? revision.path : revision.path.split('/').pop()), () => { this.folder = revision.path; this.search = ''; this.render(); });
        else name.createEl('strong', { text: this.search || deleted ? revision.path : revision.path.split('/').pop()! });
        name.createDiv({ text: `${revision.kind === 'folder' ? '文件夹' : sizeLabel(revision.size)} · ${time(revision.createdAt)}`, cls: 'cos-muted cos-small' });
        if (conflicts.has(revision.entityId)) name.createSpan({ text: '待处理', cls: 'cos-badge' });
        const controls = row.createDiv('cos-actions');
        if (!deleted && revision.kind === 'file') action(controls, '打开', () => this.host.openLocal(revision.path));
        action(controls, '历史', () => { this.entity = revision.entityId; this.tab = '历史版本'; this.render(); });
      }
      if (records.length > this.limit) action(rows, '显示更多', () => { this.limit += 100; draw(); });
    };
    input.addEventListener('input', () => { this.search = input.value; this.limit = 100; draw(); }); draw();
  }

  private history(body: HTMLElement, engine: SyncEngine): void {
    if (!this.entity) {
      body.createDiv({ cls: 'cos-empty', text: '在“云端文件”或“回收站”选择一个项目，查看完整的版本与分支。' }); return;
    }
    const revisions = engine.graph.history(this.entity);
    body.createEl('h2', { text: engine.graph.tips(this.entity)[0]?.path ?? '历史版本' });
    body.createEl('p', { text: `${revisions.length} 个版本 · 包含冲突分支 · 记录手动同步捕获的内容`, cls: 'cos-muted' });
    const heads = new Set(engine.graph.tips(this.entity).map(r => r.id));
    for (const revision of revisions.slice(0, this.limit)) {
      const row = body.createDiv('cos-timeline-row'); const details = row.createDiv();
      details.createEl('strong', { text: `${time(revision.createdAt)}${revision.deleted ? ' · 删除' : ''}${heads.has(revision.id) ? ' · 当前分支' : ''}` });
      details.createDiv({ cls: 'cos-muted cos-small', text: `${author(engine, revision)} · ${revision.id.slice(0, 8)} · ${revision.path}` });
      action(row, revision.deleted ? '查看记录' : '预览与恢复', () => new VersionModal(this.host, revision).open());
    }
    if (revisions.length > this.limit) action(body, '显示更多版本', () => { this.limit += 100; this.render(); });
  }

  private conflicts(body: HTMLElement, engine: SyncEngine): void {
    const conflicts = engine.conflicts();
    body.createEl('h2', { text: conflicts.length ? `${conflicts.length} 项需要你确认` : '没有待处理冲突' });
    body.createEl('p', { cls: 'cos-muted', text: '双方内容都已保留。比较后选择一个版本，或为 Markdown 编辑合并结果。' });
    for (const conflict of conflicts.slice(0, this.limit)) {
      const row = body.createDiv('cos-file-row'); const details = row.createDiv();
      details.createEl('strong', { text: conflict.revisions[0].path });
      details.createDiv({ cls: 'cos-muted', text: `${conflict.reason} · ${conflict.revisions.length} 个版本` });
      action(row, '比较并处理', () => new ConflictModal(this.host, conflict).open(), true);
    }
    if (conflicts.length > this.limit) action(body, '显示更多冲突', () => { this.limit += 100; this.render(); });
  }

  private diagnostics(body: HTMLElement, engine: SyncEngine): void {
    const panel = body.createDiv('cos-panel'); panel.createEl('h2', { text: '同步诊断' });
    panel.createEl('p', { cls: 'cos-muted', text: '导出设备、版本关系、内容哈希和操作日志，供 Agent 排查。默认不含笔记正文、路径、连接密钥，不自动上传。' });
    const controls = panel.createDiv('cos-actions');
    action(controls, '重新检查与同步', () => this.host.syncNow(), true);
    action(controls, '导出诊断 JSON', () => this.host.exportDiagnostics());
    const logs = body.createDiv('cos-panel'); logs.createEl('h2', { text: '最近操作' });
    for (const trace of engine.traces.slice(-80).reverse()) logs.createDiv({ cls: 'cos-log', text: `${time(trace.time)} · ${trace.event}${trace.detail ? ' · ' + trace.detail : ''}` });
  }
}

class VersionModal extends Modal {
  private closed = false;
  constructor(private readonly host: ConsoleHost, private readonly revision: Revision) { super(host.app); }
  onOpen(): void {
    this.titleEl.setText(this.revision.path); this.contentEl.addClass('cos-modal');
    const engine = this.host.engine!;
    const expected = engine.graph.tips(this.revision.entityId).map(r => r.id);
    this.contentEl.createEl('p', { cls: 'cos-muted', text: `${time(this.revision.createdAt)} · ${author(engine, this.revision)} · ${sizeLabel(this.revision.size)}` });
    if (this.revision.deleted) { this.contentEl.createEl('p', { text: '这是删除记录。请选择此前有内容的版本进行恢复。' }); return; }
    const controls = this.contentEl.createDiv('cos-actions');
    const destination = this.contentEl.createEl('input', { type: 'text', cls: 'cos-full-width', attr: { 'aria-label': '恢复路径' } });
    destination.value = this.revision.path;
    action(controls, this.revision.kind === 'folder' ? '恢复此目录' : '恢复为新版本', async () => {
      await engine.restore(this.revision.id, expected, destination.value); new Notice('恢复已发布，另一设备将在前台同步'); this.close();
    }, true);
    if (this.revision.kind === 'file') action(controls, '下载此版本', () => this.host.exportRevision(this.revision));
    if (this.revision.kind === 'folder') { this.contentEl.createEl('p', { cls: 'cos-muted', text: '此操作恢复目录本身。目录中的文件请分别从回收站恢复。' }); return; }
    const preview = this.contentEl.createEl('pre', { cls: 'cos-preview', text: '正在读取已校验的历史内容…' });
    void this.preview(engine, preview).catch(error => { if (!this.closed) preview.setText(errorMessage(error)); });
  }
  private async preview(engine: SyncEngine, preview: HTMLElement): Promise<void> {
    if (this.revision.size > 200_000 || !/\.(md|txt|json|canvas|csv|ya?ml)$/iu.test(this.revision.path)) { preview.setText('此文件为二进制内容或超过预览上限，请下载后查看。'); return; }
    const content = decode(await engine.content(this.revision));
    const current = engine.graph.tips(this.revision.entityId).find(r => !r.deleted);
    const currentText = current && current.size <= 200_000 ? decode(await engine.content(current)) : '';
    if (this.closed) return;
    preview.empty(); let lines = 0;
    for (const change of diffLines(currentText, content)) {
      if ((lines += change.count ?? 0) > 2000) { preview.createSpan({ text: '\n…其余差异请下载查看' }); break; }
      preview.createSpan({ cls: change.added ? 'cos-diff-add' : change.removed ? 'cos-diff-remove' : '', text: change.value });
    }
  }
  onClose(): void { this.closed = true; this.contentEl.empty(); }
}

class ConflictModal extends Modal {
  constructor(private readonly host: ConsoleHost, private readonly conflict: Conflict) { super(host.app); }
  onOpen(): void {
    this.titleEl.setText('比较并处理冲突'); this.contentEl.addClass('cos-modal');
    const engine = this.host.engine!;
    this.contentEl.createEl('p', { text: this.conflict.reason, cls: 'cos-muted' });
    const columns = this.contentEl.createDiv('cos-compare');
    let closed = false;
    for (const revision of this.conflict.revisions.slice(0, 8)) {
      const card = columns.createDiv('cos-panel');
      card.createEl('strong', { text: author(engine, revision) });
      card.createDiv({ cls: 'cos-muted cos-small', text: `${revision.path} · ${time(revision.createdAt)}` });
      const pre = card.createEl('pre', { cls: 'cos-preview', text: revision.deleted ? '此分支已删除' : revision.kind === 'folder' ? '文件夹' : '二进制内容：' + sizeLabel(revision.size) });
      if (!revision.deleted && revision.kind === 'file' && /\.md$/iu.test(revision.path) && revision.size <= 200_000) {
        void engine.content(revision).then(bytes => { if (!closed) pre.setText(decode(bytes)); }).catch(error => { if (!closed) pre.setText(errorMessage(error)); });
      }
    }
    const select = this.contentEl.createEl('select', { cls: 'cos-full-width', attr: { 'aria-label': '选择采用的版本' } });
    for (const revision of this.conflict.revisions) select.createEl('option', { value: revision.id, text: `${author(engine, revision)} · ${revision.deleted ? '删除' : revision.path} · ${revision.id.slice(0, 8)}` });
    select.value = this.conflict.revisions.find(r => r.author === engine.db.device.id)?.id ?? this.conflict.revisions[0].id;
    const destination = this.contentEl.createEl('input', { type: 'text', cls: 'cos-full-width', attr: { 'aria-label': '结果路径' } });
    const label = this.contentEl.createEl('label', { cls: 'cos-check-label' });
    const custom = label.createEl('input', { type: 'checkbox' }); label.createSpan({ text: '手动编辑 Markdown 合并结果' });
    const edited = this.contentEl.createEl('textarea', { cls: 'cos-code-area', attr: { 'aria-label': 'Markdown 合并结果' } }); edited.hidden = true;
    const notice = this.contentEl.createEl('p', { cls: 'cos-muted', text: '采用所选结果会生成新版本；各方旧版本继续保留在历史中。' });
    let selectionToken = 0;
    const confirm = action(this.contentEl, '采用所选结果', async () => {
      const selected = this.conflict.revisions.find(r => r.id === select.value)!;
      if (selected.deleted && custom.checked) throw new Error('删除版本不能编辑合并内容');
      await engine.resolve(this.conflict.key, this.conflict.revisions.map(r => r.id), select.value, custom.checked ? edited.value : undefined, destination.value);
      new Notice('解决结果已发布'); this.close();
    }, true);
    const selectionChanged = async (): Promise<void> => {
      const token = ++selectionToken;
      const selected = this.conflict.revisions.find(r => r.id === select.value)!;
      destination.value = selected.path;
      custom.checked = false; edited.hidden = true; edited.value = '';
      custom.disabled = selected.deleted || selected.kind !== 'file' || !/\.md$/iu.test(selected.path) || /\.excalidraw\.md$/iu.test(selected.path) || selected.size > 200_000;
      confirm.setText(selected.deleted ? '采用删除版本' : '采用所选结果');
      if (!custom.disabled) {
        confirm.disabled = true;
        try { const text = decode(await engine.content(selected)); if (token === selectionToken && !closed) edited.value = text; }
        catch (error) { if (token === selectionToken) { notice.setText(errorMessage(error)); custom.disabled = true; } }
        finally { if (token === selectionToken) confirm.disabled = false; }
      }
    };
    select.addEventListener('change', () => void selectionChanged());
    custom.addEventListener('change', () => { edited.hidden = !custom.checked; });
    this.onClose = (): void => { closed = true; this.contentEl.empty(); };
    void selectionChanged();
  }
}

export class CosSettingsTab extends PluginSettingTab {
  private importedDraft?: Partial<Settings>;
  constructor(app: App, private readonly host: ConsoleHost) { super(app, host as never); }
  display(): void {
    const root = this.containerEl; root.empty(); root.addClass('cos-settings');
    root.createEl('h2', { text: 'COS 云仓库连接' });
    root.createEl('p', { cls: 'cos-muted', text: 'PC 首次使用选择“建立新仓库”。iPad 导入 PC 的连接信息后选择“加入现有仓库”。密钥只保存在本设备的 Obsidian 密钥存储中。' });
    const draft = { ...this.host.settings, ...this.importedDraft };
    let secret = '';
    let imported = '';
    new Setting(root).setName('导入另一设备的连接信息').setDesc('仅包含桶、地域、前缀和仓库标识，不包含密钥。').addTextArea(text => text.setPlaceholder('粘贴连接信息 JSON').onChange(value => { imported = value; }))
      .addButton(button => button.setButtonText('导入').onClick(() => {
        try {
          const value = JSON.parse(imported) as unknown; validateConnection(value);
          this.importedDraft = { bucket: value.bucket, region: value.region, prefix: value.prefix, vaultId: value.vaultId };
          this.display(); new Notice('连接信息已填入，请输入本设备密钥后加入仓库');
        } catch (error) { new Notice(errorMessage(error)); }
      }));
    const field = (name: string, key: 'bucket' | 'region' | 'prefix' | 'secretId' | 'vaultId', placeholder: string): void => {
      new Setting(root).setName(name).addText(input => input.setValue(draft[key]).setPlaceholder(placeholder).onChange(value => { draft[key] = value.trim(); }));
    };
    field('存储桶名称', 'bucket', 'notes-1250000000'); field('存储桶地域', 'region', 'ap-shanghai');
    field('独立前缀', 'prefix', 'obsidian'); field('仓库标识', 'vaultId', 'PC 创建后自动生成；iPad 从连接信息导入');
    field('SecretId', 'secretId', 'CAM 子账号 SecretId');
    new Setting(root).setName('SecretKey').setDesc('已连接设备可留空沿用已存密钥。').addText(input => {
      input.inputEl.type = 'password'; input.inputEl.autocomplete = 'off'; input.setPlaceholder('只保存在 SecretStorage').onChange(value => { secret = value.trim(); });
    });
    const status = root.createEl('p', { cls: 'cos-muted', text: '仅手动同步，空闲不访问云端。连接完成后点击“立即同步”传输笔记；单文件上限 100 MiB，传输期间请保持应用在前台。' });
    const controls = root.createDiv('cos-actions');
    action(controls, '检查连接', () => this.host.testConnection(draft, secret));
    action(controls, '建立新仓库（PC）', async () => {
      status.setText('正在建立云端仓库。完成后请点击“立即同步”上传笔记。');
      await this.host.connect(draft, secret, true); secret = ''; this.importedDraft = undefined; this.display(); new Notice('仓库已建立，请点击“立即同步”，并导出连接信息给 iPad');
    }, true);
    action(controls, '加入现有仓库', async () => {
      status.setText('正在加入仓库。完成后点击“立即同步”，同名不同内容会保留双方。');
      await this.host.connect(draft, secret, false); secret = ''; this.importedDraft = undefined; this.display(); new Notice('已加入云仓库，请点击“立即同步”传输笔记');
    });
    action(root, '显示连接信息', () => this.host.connectionInfo());
  }
}
