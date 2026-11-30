import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App, PluginManifest } from 'obsidian';
import type { Settings } from '../src/types';
import { DEFAULT_SETTINGS } from '../src/types';
import { encode, hash, jsonBytes, uuid } from '../src/util';
import { MemoryStorage, MemoryVault } from './helpers';

const state = vi.hoisted(() => ({
  remote: undefined as unknown as MemoryStorage,
  vault: undefined as unknown as MemoryVault,
  save: vi.fn<() => Promise<void>>(),
}));
vi.mock('../src/cos', () => ({ CosStorage: class { constructor() { return state.remote; } } }));
vi.mock('../src/vault', () => ({
  ObsidianVault: class { constructor() { return state.vault; } },
  saveOpenEditors: state.save,
}));
import CosConsolePlugin from '../src/main';

type EventCallback = (...args: unknown[]) => void;
const plugins: CosConsolePlugin[] = [];

async function fixture() {
  state.remote = new MemoryStorage(); state.vault = new MemoryVault();
  state.save.mockResolvedValue();
  const calls = ['get', 'put', 'head', 'list'].map(method => vi.spyOn(state.remote, method as 'get'));
  const requestCount = (): number => calls.reduce((sum, call) => sum + call.mock.calls.length, 0);
  const events = new Map<string, EventCallback>();
  let ready = (): void => {};
  const settings: Settings = { ...DEFAULT_SETTINGS, bucket: 'notes-1250000000', region: 'ap-shanghai', prefix: 'obsidian', vaultId: uuid(), secretId: 'fake-id', secretRef: 'fake-ref', enabled: true };
  state.remote.objects.set('repository.json', jsonBytes({ schema: 1, vaultId: settings.vaultId }));
  const localId = uuid();
  const app = {
    vault: {
      configDir: '.obsidian', on: (name: string, callback: EventCallback) => { events.set('vault:' + name, callback); },
      createBinary: async (path: string, bytes: ArrayBuffer) => { state.vault.edit(path, new Uint8Array(bytes)); },
    },
    workspace: {
      on: (name: string, callback: EventCallback) => { events.set('workspace:' + name, callback); },
      onLayoutReady: (callback: () => void) => { ready = callback; },
    },
    secretStorage: { getSecret: () => 'fake-key', setSecret: () => {} },
    loadLocalStorage: () => localId, saveLocalStorage: () => {},
  } as unknown as App;
  const plugin = new CosConsolePlugin(app, { id: 'cos-cloud-console' } as PluginManifest);
  Object.assign(plugin, { storedData: settings }); plugins.push(plugin);
  await plugin.onload(); ready();
  await vi.waitFor(() => expect(plugin.engine).toBeDefined());
  return { plugin, settings, events, calls, requestCount, remote: state.remote, vault: state.vault };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval });
  vi.stubGlobal('document', { hidden: false });
  vi.stubGlobal('navigator', { onLine: true, locks: { request: async (_name: string, _options: unknown, callback: (lock: object) => Promise<void>) => callback({}) } });
});
afterEach(async () => {
  vi.clearAllTimers();
  for (const plugin of plugins.splice(0)) await (plugin as unknown as { stop(): Promise<void> }).stop();
  state.save.mockReset(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});

describe('仅手动同步的网络边界', () => {
  it('启动和空闲一分钟均不访问 COS', async () => {
    const f = await fixture();
    expect(f.requestCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    await f.plugin.engine!.idle(); expect(f.requestCount()).toBe(0);
  });
  it('启动不访问云端，手动同步失败后自动只读核对并保存完整 Agent 报告', async () => {
    const f = await fixture();
    await vi.waitFor(() => expect([...f.vault.files.keys()].some(path => path.endsWith('-Agent自检报告.json'))).toBe(true));
    expect(f.requestCount()).toBe(0);
    f.vault.edit('笔记.md', '受保护的笔记正文');
    f.remote.failAfterPut = key => key.startsWith('blobs/');
    await expect(f.plugin.syncNow()).rejects.toThrow('超时');
    const paths = [...f.vault.files.keys()].filter(path => path.endsWith('-Agent自检报告.json'));
    expect(paths).toHaveLength(2);
    const reports = paths.map(path => JSON.parse(f.vault.text(path)));
    const failure = reports.find(report => report.待传队列.length === 1);
    expect(failure).toBeDefined(); expect(failure.云端核对.requested).toBe(true);
    const serialized = JSON.stringify(failure);
    expect(serialized).not.toContain('受保护的笔记正文'); expect(serialized).not.toContain('笔记.md');
  });
  it('Agent 协议入口只读查询并回传请求标识，不上传或推进游标', async () => {
    const f = await fixture(); f.vault.edit('待传.md', '不应上传');
    const before = await f.plugin.engine!.db.inspect(); const writes = f.calls[1].mock.calls.length;
    const request = uuid();
    await (f.plugin as unknown as { protocolHandlers: Map<string, (params: Record<string, string>) => unknown> }).protocolHandlers.get('cos-cloud-console-inspect')!({ request });
    const reports = [...f.vault.files.keys()].filter(path => path.endsWith('-Agent自检报告.json')).map(path => JSON.parse(f.vault.text(path)));
    expect(reports.some(report => report.请求标识 === request && report.云端核对.requested === true)).toBe(true);
    expect(f.calls[1].mock.calls.length).toBe(writes); expect(await f.plugin.engine!.db.inspect()).toEqual(before);
    expect([...f.remote.objects.keys()].some(key => key.startsWith('blobs/'))).toBe(false);
  });

  it('编辑、重命名、回到前台和联网均不自动访问 COS', async () => {
    const f = await fixture(); f.calls.forEach(call => call.mockClear());
    f.vault.edit('笔记.md', '本地修改');
    f.events.get('vault:modify')!({ path: '笔记.md' });
    f.events.get('workspace:editor-change')!({}, { file: { path: '笔记.md' } });
    f.vault.rename('笔记.md', '新名.md'); f.events.get('vault:rename')!({ path: '新名.md' }, '笔记.md');
    const handlers = (f.plugin as unknown as { domEvents: { event: string; callback: () => void }[] }).domEvents;
    for (const handler of handlers) if (['online', 'visibilitychange'].includes(handler.event)) handler.callback();
    await vi.advanceTimersByTimeAsync(60_000);
    await f.plugin.engine!.idle(); expect(f.requestCount()).toBe(0);
  });

  it('按键时先保存编辑器，再传输最新文件', async () => {
    const f = await fixture();
    f.vault.edit('笔记.md', '旧内容'); state.save.mockImplementation(async () => { f.vault.edit('笔记.md', '最新内容'); });
    await f.plugin.syncNow();
    expect(state.save).toHaveBeenCalledOnce();
    expect(f.remote.objects.has('blobs/' + hash(encode('最新内容')))).toBe(true);
    expect(f.remote.objects.has('blobs/' + hash(encode('旧内容')))).toBe(false);
  });

  it('保存失败时不向云端提交旧内容', async () => {
    const f = await fixture(); state.save.mockRejectedValue(new Error('笔记保存失败'));
    await expect(f.plugin.syncNow()).rejects.toThrow('保存失败'); expect(f.requestCount()).toBe(0);
  });

  it('保存期间重复按键只执行同一轮同步', async () => {
    const f = await fixture(); f.vault.edit('笔记.md', '只传一次');
    let release!: () => void;
    state.save.mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
    const first = f.plugin.syncNow(); const second = f.plugin.syncNow();
    expect(f.requestCount()).toBe(0); release(); await Promise.all([first, second]);
    expect(state.save).toHaveBeenCalledOnce();
    expect([...f.remote.objects.keys()].filter(key => key.startsWith('journals/'))).toHaveLength(1);
  });

  it('失败后保持队列，只有再次按键才重试', async () => {
    const f = await fixture(); f.vault.edit('笔记.md', '待传输内容');
    let once = true;
    f.remote.failAfterPut = key => key.startsWith('journals/') && once ? (once = false, true) : false;
    await expect(f.plugin.syncNow()).rejects.toThrow('超时');
    const before = f.requestCount(); await vi.advanceTimersByTimeAsync(60_000);
    expect(f.requestCount()).toBe(before);
    await f.plugin.syncNow(); expect(await f.plugin.engine!.db.outbox()).toHaveLength(0);
  });

  it('连接已有仓库、断开与重新连接均不自动同步笔记', async () => {
    const f = await fixture(); f.vault.edit('笔记.md', '本地待发送');
    await f.plugin.connect(f.settings, 'fake-key', false);
    expect(f.remote.objects.has('blobs/' + hash(encode('本地待发送')))).toBe(false);
    expect(f.plugin.engine!.graph.revisions.size).toBe(0);
    const before = f.requestCount(); await f.plugin.toggleSync(); await f.plugin.toggleSync(); await f.plugin.reconnect();
    expect(f.requestCount()).toBe(before);
  });

  it('连接检查包含元数据权限，缺失 HeadObject 时明确失败', async () => {
    const f = await fixture(); vi.spyOn(f.remote, 'head').mockRejectedValue(new Error('COS 请求失败（403，AccessDenied）'));
    await expect(f.plugin.testConnection(f.settings, 'fake-key')).rejects.toThrow('403');
  });
  it.each(['head', 'get'] as const)('连接检查覆盖不存在对象的 %s，拒绝时不误报连接正常', async method => {
    const f = await fixture();
    const denied = vi.spyOn(f.remote, method).mockRejectedValueOnce(new Error('COS 请求失败（403，RequestFailed）'));
    await expect(f.plugin.testConnection(f.settings, 'fake-key')).rejects.toThrow('403');
    expect(f.remote.objects.has(denied.mock.calls[0][0])).toBe(false);
    expect([...f.remote.objects.keys()].filter(key => key.startsWith('probes/'))).toHaveLength(0);
  });
});
