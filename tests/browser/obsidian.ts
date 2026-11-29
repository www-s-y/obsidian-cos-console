// 仅用于浏览器界面测试，不进入插件发布包。
interface Options { cls?: string | string[]; text?: string; attr?: Record<string, string>; type?: string; value?: string; placeholder?: string }
function element(this: HTMLElement, tag: string, value: Options | string = {}): HTMLElement {
  const options = typeof value === 'string' ? { cls: value } : value;
  const node = document.createElement(tag);
  if (options.cls) node.className = Array.isArray(options.cls) ? options.cls.join(' ') : options.cls;
  if (options.text !== undefined) node.textContent = options.text;
  for (const [key, content] of Object.entries(options.attr ?? {})) node.setAttribute(key, content);
  for (const key of ['type', 'value', 'placeholder'] as const) if (options[key] !== undefined) node.setAttribute(key, options[key]!);
  this.append(node); return node;
}
Object.defineProperties(HTMLElement.prototype, {
  createEl: { value: element },
  createDiv: { value: function(this: HTMLElement, options?: Options | string) { return element.call(this, 'div', options); } },
  createSpan: { value: function(this: HTMLElement, options?: Options | string) { return element.call(this, 'span', options); } },
  empty: { value: function(this: HTMLElement) { this.replaceChildren(); } },
  setText: { value: function(this: HTMLElement, text: string) { this.textContent = text; } },
  addClass: { value: function(this: HTMLElement, ...classes: string[]) { this.classList.add(...classes); } },
});

export class ItemView { contentEl = document.getElementById('app')!; constructor(_leaf: unknown) {} }
export class Modal {
  readonly containerEl = document.createElement('div');
  readonly titleEl: HTMLElement;
  readonly contentEl: HTMLElement;
  constructor(_app: unknown) {
    this.containerEl.className = 'modal-overlay';
    const pane = this.containerEl.createDiv('modal-pane');
    const header = pane.createDiv('modal-header'); this.titleEl = header.createEl('h2');
    const close = header.createEl('button', { text: '关闭' }); close.addEventListener('click', () => this.close());
    this.contentEl = pane.createDiv();
  }
  open(): void { document.body.append(this.containerEl); this.onOpen(); }
  close(): void { this.onClose(); this.containerEl.remove(); }
  onOpen(): void {}
  onClose(): void {}
}
export class Notice {
  constructor(message: string) {
    const notice = document.body.createDiv({ cls: 'test-notice', text: message }); setTimeout(() => notice.remove(), 5000);
  }
}
class Input {
  constructor(readonly inputEl: HTMLInputElement | HTMLTextAreaElement) {}
  setValue(value: string): this { this.inputEl.value = value; return this; }
  setPlaceholder(value: string): this { this.inputEl.placeholder = value; return this; }
  onChange(callback: (value: string) => void): this { this.inputEl.addEventListener('input', () => callback(this.inputEl.value)); return this; }
}
class Button {
  constructor(readonly buttonEl: HTMLButtonElement) {}
  setButtonText(text: string): this { this.buttonEl.textContent = text; return this; }
  onClick(callback: () => void): this { this.buttonEl.addEventListener('click', callback); return this; }
}
export class Setting {
  private readonly root: HTMLElement;
  private readonly info: HTMLElement;
  private readonly controls: HTMLElement;
  constructor(parent: HTMLElement) {
    this.root = parent.createDiv('setting-item'); this.info = this.root.createDiv(); this.controls = this.root.createDiv('setting-item-control');
  }
  setName(text: string): this { this.info.createEl('strong', { text }); return this; }
  setDesc(text: string): this { this.info.createDiv({ text, cls: 'cos-muted cos-small' }); return this; }
  addText(callback: (input: Input) => void): this { callback(new Input(this.controls.createEl('input'))); return this; }
  addTextArea(callback: (input: Input) => void): this { callback(new Input(this.controls.createEl('textarea'))); return this; }
  addButton(callback: (button: Button) => void): this { callback(new Button(this.controls.createEl('button'))); return this; }
}
export class PluginSettingTab {
  containerEl: HTMLElement;
  constructor(app: unknown, _host: unknown) { const modal = new Modal(app); modal.titleEl.setText('连接设置 · 界面测试'); this.containerEl = modal.contentEl; modal.open(); }
}
