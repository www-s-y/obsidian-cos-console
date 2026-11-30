// 仅替换测试运行器中的 Obsidian 类型，不进入发布包。
export class TFile {}
export class TFolder {}
export class MarkdownView {}
export const Platform = { isMobile: false };
export class ItemView {}
export class Modal {}
export class PluginSettingTab {}
export class Setting {}
export class Notice { constructor(_message: string) {} }
export class Plugin {
  storedData: unknown = null;
  readonly domEvents: { event: string; callback: () => void }[] = [];
  readonly protocolHandlers = new Map<string, (params: Record<string, string>) => unknown>();
  constructor(readonly app: unknown, readonly manifest: unknown) {}
  async loadData(): Promise<unknown> { return this.storedData; }
  async saveData(data: unknown): Promise<void> { this.storedData = structuredClone(data); }
  registerView(): void {}
  addSettingTab(): void {}
  addRibbonIcon(): void {}
  addCommand(): void {}
  registerObsidianProtocolHandler(action: string, handler: (params: Record<string, string>) => unknown): void { this.protocolHandlers.set(action, handler); }
  addStatusBarItem(): { setText: () => void } { return { setText: () => {} }; }
  registerEvent(): void {}
  registerInterval(): void {}
  registerDomEvent(_target: unknown, event: string, callback: () => void): void { this.domEvents.push({ event, callback }); }
}
export function requestUrl(): never { throw new Error('测试未配置网络请求'); }
