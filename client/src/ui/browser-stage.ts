// Quadro do navegador do escritório: a imagem ao vivo do Chrome.
// Clique, roda, teclado e colar nesta imagem vão para a página. A barra troca o endereço.
// O botão some se o navegador está desligado.
import type { UiContext } from './context';
import { h, iconButton, setHidden, setText } from './dom';
import { ICONS } from './icons';
import { tr } from '../../../shared/i18n';

const POLL_MS = 500;
const HELP_EVENT = 'habblaud-browser';
const PASTE_MAX = 8_000;

const KEYS: Record<string, string> = {
  Enter: 'Enter',
  Backspace: 'Backspace',
  Tab: 'Tab',
  Delete: 'Delete',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
};

const DIALOG_TYPES = new Set(['alert', 'confirm', 'prompt', 'beforeunload']);

export class BrowserStage {
  readonly el: HTMLDialogElement;
  readonly button: HTMLButtonElement;
  private readonly img: HTMLImageElement;
  private readonly empty: HTMLElement;
  private readonly go: HTMLInputElement;
  private readonly tabsEl: HTMLElement;
  private readonly ask: HTMLElement;
  private readonly askMsg: HTMLElement;
  private readonly askInput: HTMLInputElement;
  private readonly askOk: HTMLButtonElement;
  private readonly askCancel: HTMLButtonElement;
  private blob?: string;
  private timer: number | undefined;
  private chain: Promise<void> = Promise.resolve();
  private polling = false;
  private askKey = '';
  private tabsKey = '';

  constructor(private ctx: UiContext) {
    this.button = iconButton(ICONS.browser, tr('Ver o navegador do escritório'), () => this.toggle(), 'ui-btn-browser');
    this.button.hidden = true;
    this.button.setAttribute('aria-haspopup', 'dialog');
    const close = iconButton(ICONS.close, tr('Fechar navegador'), () => this.el.close(), 'ui-icon-btn--sm');
    const barBtn = (icon: string, label: string, tipo: 'voltar' | 'avancar' | 'recarregar') =>
      iconButton(icon, label, () => this.send({ tipo }), 'ui-icon-btn--sm');
    this.go = h('input', {
      class: 'ui-browser__go',
      attrs: { type: 'text', placeholder: tr('Endereço da página'), 'aria-label': tr('Endereço da página'), autocomplete: 'off', spellcheck: 'false' },
    });
    const go = iconButton(ICONS.navGo, tr('Ir para este endereço'), () => this.onGo(new Event('submit')), 'ui-icon-btn--sm');
    const form = h(
      'form',
      { class: 'ui-browser__bar', on: { submit: (e: Event) => this.onGo(e) } },
      barBtn(ICONS.navBack, tr('Voltar'), 'voltar'),
      barBtn(ICONS.navForward, tr('Avançar'), 'avancar'),
      barBtn(ICONS.navReload, tr('Recarregar'), 'recarregar'),
      this.go,
      go,
    );
    this.tabsEl = h('div', { class: 'ui-browser__tabs', hidden: true, attrs: { role: 'tablist', 'aria-label': tr('Abas abertas') } });
    this.img = h('img', {
      class: 'ui-browser__pic',
      attrs: { alt: tr('Página do navegador do escritório'), draggable: 'false', tabindex: '0' },
      hidden: true,
    });
    this.empty = h('p', { class: 'ui-browser__empty', text: tr('O navegador ainda não abriu uma página. Quando um agente abrir, a página aparece aqui e o Chrome fica fora da sua tela.') });
    this.askMsg = h('p', { class: 'ui-browser__ask-msg' });
    this.askInput = h('input', { class: 'ui-browser__go', attrs: { type: 'text', 'aria-label': tr('Resposta') } });
    this.askOk = h('button', { class: 'ui-btn ui-btn--sm ui-btn--primary', type: 'button', text: tr('OK'), on: { click: () => this.answer(true) } });
    this.askCancel = h('button', { class: 'ui-btn ui-btn--sm', type: 'button', text: tr('Cancelar'), on: { click: () => this.answer(false) } });
    this.ask = h(
      'div',
      { class: 'ui-browser__ask', hidden: true, attrs: { role: 'alertdialog', 'aria-label': tr('A página pergunta') } },
      h('p', { class: 'ui-browser__ask-kicker', text: tr('A página pergunta') }),
      this.askMsg,
      this.askInput,
      h('div', { class: 'ui-browser__ask-actions' }, this.askOk, this.askCancel),
    );
    this.img.addEventListener('pointerdown', (e) => this.onPointer(e));
    this.img.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    this.img.addEventListener('keydown', (e) => this.onKey(e));
    this.el = h(
      'dialog',
      { class: 'ui-dialog ui-browser', attrs: { 'aria-labelledby': 'ui-browser-title' } },
      h('div', { class: 'ui-dialog__head' }, h('h2', { attrs: { id: 'ui-browser-title' }, text: tr('Navegador') }), close),
      h(
        'div',
        { class: 'ui-dialog__body' },
        form,
        this.tabsEl,
        h('div', { class: 'ui-browser__stage' }, this.img, this.empty, this.ask),
        h('p', { class: 'ui-browser__hint', text: tr('Clique na imagem para interagir. Digite com ela selecionada. Ctrl+V cola. Voltar, avançar e o endereço ficam na barra.') }),
      ),
    );
    this.el.addEventListener('close', () => this.stop());
    this.el.addEventListener('cancel', (e) => {
      e.preventDefault();
      this.el.close();
    });
    ctx.root.addEventListener(HELP_EVENT, () => this.open());
    void this.probe();
  }

  get isOpen(): boolean {
    return this.el.open;
  }

  toggle(): void {
    if (this.el.open) this.el.close();
    else this.open();
  }

  open(): void {
    if (!this.el.open) this.el.showModal();
    this.button.setAttribute('aria-expanded', 'true');
    this.loop();
  }

  private stop(): void {
    this.button.setAttribute('aria-expanded', 'false');
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.polling = false;
  }

  private loop(): void {
    if (this.polling) return;
    this.polling = true;
    const tick = () => {
      if (!this.el.open) {
        this.polling = false;
        return;
      }
      void this.frame().finally(() => {
        if (!this.el.open) {
          this.polling = false;
          return;
        }
        this.timer = window.setTimeout(tick, POLL_MS);
      });
    };
    tick();
  }

  private async probe(): Promise<void> {
    try {
      const res = await fetch('/api/browser/tela', { cache: 'no-store' });
      this.button.hidden = res.status === 503 || res.status === 403;
    } catch {
      this.button.hidden = true;
    }
  }

  private async frame(): Promise<void> {
    let res: Response;
    try {
      res = await fetch('/api/browser/tela', { cache: 'no-store' });
    } catch {
      this.showEmpty(tr('não deu para mostrar o navegador ({0})', [tr('sem conexão')]));
      return;
    }
    if (!this.el.open) return;
    this.syncTabs(res.headers.get('x-page-tabs'));
    this.syncAsk(res.headers.get('x-page-dialog'), safeDecode(res.headers.get('x-page-dialog-message')));
    if (res.status === 204) {
      this.showEmpty(tr('O navegador ainda não abriu uma página. Quando um agente abrir, a página aparece aqui e o Chrome fica fora da sua tela.'));
      return;
    }
    if (!res.ok) {
      this.showEmpty(tr('não deu para mostrar o navegador ({0})', [String(res.status)]));
      return;
    }
    const blob = await res.blob();
    if (!this.el.open) return;
    const next = URL.createObjectURL(blob);
    if (this.blob) URL.revokeObjectURL(this.blob);
    this.blob = next;
    this.img.src = next;
    setHidden(this.img, false);
    setHidden(this.empty, true);
    const pageUrl = safeDecode(res.headers.get('x-page-url'));
    const title = safeDecode(res.headers.get('x-page-title'));
    if (document.activeElement !== this.go) this.go.value = pageUrl;
    this.img.alt = title || tr('Página do navegador do escritório');
  }

  private syncTabs(raw: string | null): void {
    const list = parseTabs(raw);
    const key = list.map((t) => `${t.id}|${t.ativa ? 1 : 0}|${t.title}|${t.owner}|${t.url}`).join('\n');
    setHidden(this.tabsEl, list.length === 0);
    if (key === this.tabsKey) return;
    this.tabsKey = key;
    this.tabsEl.replaceChildren(
      ...list.map((t) => {
        const who = this.agentName(t.owner);
        const title = t.title || t.url || t.id;
        const open = h('button', {
          class: 'ui-browser__tab-main',
          type: 'button',
          attrs: { 'aria-label': tr('Aba {0}, com {1}', [title, who]) },
          on: { click: () => this.send({ tipo: 'aba', aba: t.id }) },
        });
        open.append(h('span', { class: 'ui-browser__tab-title', text: title }), h('span', { class: 'ui-browser__tab-who', text: who }));
        const close = iconButton(ICONS.close, tr('Fechar a aba {0}', [title]), () => this.send({ tipo: 'fechar', aba: t.id }), 'ui-icon-btn--sm ui-browser__tab-x');
        return h('div', { class: 'ui-browser__tab', attrs: { role: 'tab', 'aria-selected': t.ativa ? 'true' : 'false' } }, open, close);
      }),
    );
  }

  /** Nome do agente dono da aba. A sessão do WhatsApp não é um agente. */
  private agentName(owner: string): string {
    if (owner === '#whatsapp') return tr('WhatsApp');
    const agents = this.ctx.store.snapshot?.agents ?? [];
    const hit = agents.find((a) => a.sessionId === owner && a.kind === 'main') ?? agents.find((a) => a.sessionId === owner);
    return hit?.name ?? tr('Sem agente');
  }

  private showEmpty(text: string): void {
    setHidden(this.img, true);
    setHidden(this.empty, false);
    setText(this.empty, text);
  }

  private syncAsk(type: string | null, message: string): void {
    const kind = type && DIALOG_TYPES.has(type) ? type : '';
    const key = kind ? `${kind}\n${message}` : '';
    setHidden(this.ask, !kind);
    if (!kind || key === this.askKey) return;
    this.askKey = key;
    setText(this.askMsg, message);
    setHidden(this.askInput, kind !== 'prompt');
    this.askInput.value = '';
    setText(this.askOk, kind === 'beforeunload' ? tr('Sair da página') : kind === 'confirm' ? tr('Confirmar') : tr('OK'));
    setHidden(this.askCancel, kind === 'alert');
    setText(this.askCancel, kind === 'beforeunload' ? tr('Ficar') : tr('Cancelar'));
  }

  private answer(accept: boolean): void {
    this.send({ tipo: 'dialogo', aceitar: accept, texto: this.askInput.value });
    this.askKey = '';
    setHidden(this.ask, true);
  }

  private onGo(e: Event): void {
    e.preventDefault();
    const url = this.go.value.trim();
    if (url) this.send({ tipo: 'url', url });
    this.img.focus();
  }

  private onPointer(e: PointerEvent): void {
    if (!this.img.naturalWidth || !this.img.naturalHeight) return;
    this.img.focus();
    const r = this.img.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return;
    const x = ((e.clientX - r.left) / r.width) * this.img.naturalWidth;
    const y = ((e.clientY - r.top) / r.height) * this.img.naturalHeight;
    this.send({ tipo: 'click', x, y });
  }

  private onWheel(e: WheelEvent): void {
    e.preventDefault();
    const dy = Math.max(-800, Math.min(800, e.deltaY));
    this.send({ tipo: 'rolar', dy });
  }

  private onKey(e: KeyboardEvent): void {
    if (e.key === 'Escape' || e.altKey) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
      e.preventDefault();
      e.stopPropagation();
      void this.paste();
      return;
    }
    if (e.ctrlKey || e.metaKey) return;
    const name = KEYS[e.key];
    if (name) {
      e.preventDefault();
      e.stopPropagation();
      this.send({ tipo: 'tecla', tecla: e.shiftKey ? `Shift+${name}` : name });
      return;
    }
    if (e.key.length === 1) {
      e.preventDefault();
      e.stopPropagation();
      this.send({ tipo: 'texto', texto: e.key });
    }
  }

  private async paste(): Promise<void> {
    let text = '';
    try {
      text = await navigator.clipboard.readText();
    } catch {
      text = '';
    }
    text = text.slice(0, PASTE_MAX);
    if (text) this.send({ tipo: 'texto', texto: text });
  }

  private send(body: { tipo: string; x?: number; y?: number; tecla?: string; texto?: string; dy?: number; url?: string; aceitar?: boolean; aba?: string }): void {
    this.chain = this.chain
      .then(() => fetch('/api/browser/tela', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }))
      .then(() => undefined)
      .catch(() => undefined);
  }
}

interface QuadroAba {
  id: string;
  title: string;
  url: string;
  owner: string;
  ativa: boolean;
}

function parseTabs(raw: string | null): QuadroAba[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(safeDecode(raw));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: QuadroAba[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const t = item as Partial<QuadroAba>;
    if (typeof t.id !== 'string' || typeof t.owner !== 'string') continue;
    out.push({
      id: t.id,
      title: typeof t.title === 'string' ? t.title : '',
      url: typeof t.url === 'string' ? t.url : '',
      owner: t.owner,
      ativa: t.ativa === true,
    });
  }
  return out;
}

function safeDecode(v: string | null): string {
  if (!v) return '';
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}
