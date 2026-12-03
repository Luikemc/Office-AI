// Instrução fixa de uma pasta (`tarefa.md` na raiz do projeto) e a lista de pastas que já tiveram agente.
//
// Todo agente que o Habblaud abre lê esse arquivo. Com texto, ele entra no primeiro pedido. Sem arquivo, ou vazio,
// e sem um pedido na hora, o primeiro pedido é a pergunta. A primeira resposta da pessoa no escritório grava o arquivo.
// A lista (tarefas.json) lembra a pasta e o motor (ollama ou claude) para a pasta `entrada` abrir alguém quando
// não há sessão. O texto da instrução não vai para o log.
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { tr } from '../../shared/i18n';
import { errMsg, log } from '../log';
import { normalizeCwd } from '../model/rooms';

/** Nome do arquivo de instrução, na raiz da pasta do projeto. */
export const TASK_NAME = 'tarefa.md';
/** Tamanho máximo da instrução (o contexto de um modelo local é curto). */
export const ORDER_MAX = 4_000;
/** Pastas lembradas. */
const MAX_FOLDERS = 500;

export type TaskEngine = 'ollama' | 'claude';

export type Order = { kind: 'text'; text: string } | { kind: 'ask' };

/** Caminho comparável: sem barra final e, se a pasta existe, o caminho real. */
export function canonical(folder: string): string {
  const norm = normalizeCwd(folder);
  try {
    return normalizeCwd(realpathSync(norm));
  } catch {
    return norm;
  }
}

/** A frase que o agente recebe quando a pasta não tem instrução. */
export function askText(): string {
  return tr('Não há instrução nesta pasta. Pergunte, numa frase, o que você deve fazer aqui.');
}

/**
 * Lê `tarefa.md` preso à pasta. Ausente, vazio ou apontando para fora dela: pergunta.
 * Texto maior que ORDER_MAX fica cortado.
 */
export function readOrder(folder: string): Order {
  try {
    const root = realpathSync(folder);
    const dest = join(root, TASK_NAME);
    let real = dest;
    try {
      const st = lstatSync(dest);
      if (st.isSymbolicLink()) real = realpathSync(dest);
      else if (!st.isFile()) return { kind: 'ask' };
    } catch {
      return { kind: 'ask' };
    }
    const rel = relative(root, real);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return { kind: 'ask' };
    const text = readFileSync(real, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!text) return { kind: 'ask' };
    return { kind: 'text', text: text.length > ORDER_MAX ? text.slice(0, ORDER_MAX) : text };
  } catch {
    return { kind: 'ask' };
  }
}

/** Junta a instrução e o pedido da pessoa, cabendo em `max`. Sem instrução e sem pedido: a pergunta. */
export function withOrder(folder: string, prompt: string, max: number): { prompt: string; ask: boolean } {
  const body = prompt.replace(/\s+$/, '');
  const order = readOrder(folder);
  if (order.kind === 'text') return { prompt: joinOrder(order.text, body, max), ask: false };
  if (!body.trim()) return { prompt: askText().slice(0, max), ask: true };
  return { prompt: body.slice(0, max), ask: false };
}

function joinOrder(order: string, body: string, max: number): string {
  const text = body.trim();
  if (!text) return order.slice(0, max);
  const room = max - text.length - 2;
  if (room <= 0) return text.slice(0, max);
  const head = order.length > room ? order.slice(0, room) : order;
  return `${head}\n\n${text}`;
}

/**
 * Pastas que já tiveram um agente, com o motor da última vez. `file` null = só em memória (testes).
 * A espera da pergunta fica só nesta execução: reiniciar o servidor volta a perguntar se o arquivo continuar vazio.
 */
export class TaskFolders {
  private folders = new Map<string, TaskEngine>();
  private awaiting = new Set<string>();

  constructor(private readonly file: string | null) {}

  load(): void {
    if (!this.file) return;
    try {
      const j = JSON.parse(readFileSync(this.file, 'utf8')) as { folders?: Record<string, unknown> };
      for (const [k, v] of Object.entries(j.folders ?? {})) {
        if (v !== 'ollama' && v !== 'claude') continue;
        const path = normalizeCwd(k);
        if (!isAbsolute(path) || path.length > 1024) continue;
        this.folders.set(path, v);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn(tr('tarefas.json ilegível ({0}); sem pastas automáticas.', [errMsg(err)]));
    }
  }

  /** Lembra a pasta e o motor. Caminho igual e mesmo motor não regrava. */
  remember(folder: string, engine: TaskEngine): void {
    const path = canonical(folder);
    if (!isAbsolute(path) || path.length > 1024) return;
    const plain = normalizeCwd(folder);
    if (plain !== path) this.folders.delete(plain);
    if (this.folders.get(path) === engine) return;
    if (!this.folders.has(path) && this.folders.size >= MAX_FOLDERS) return;
    this.folders.set(path, engine);
    this.save();
  }

  list(): string[] {
    return [...this.folders.keys()];
  }

  engine(folder: string): TaskEngine | undefined {
    return this.folders.get(canonical(folder)) ?? this.folders.get(normalizeCwd(folder));
  }

  /** Esta pasta está sem instrução: a próxima resposta da pessoa grava o arquivo. */
  expect(folder: string): void {
    const path = canonical(folder);
    if (isAbsolute(path)) this.awaiting.add(path);
  }

  /**
   * Ainda estamos na pergunta. Se o arquivo já ganhou texto (a pessoa escreveu na mão), solta a espera.
   */
  holding(folder: string): boolean {
    const path = canonical(folder);
    if (!this.awaiting.has(path) && !this.awaiting.has(normalizeCwd(folder))) return false;
    if (readOrder(folder).kind === 'text') {
      this.awaiting.delete(path);
      this.awaiting.delete(normalizeCwd(folder));
      return false;
    }
    return true;
  }

  /**
   * Grava a resposta em `tarefa.md` se a pasta está na pergunta. Não segue atalho para fora dela
   * e não cobre uma instrução que já existe. Devolve true quando gravou.
   */
  takeAnswer(folder: string, text: string): boolean {
    const path = canonical(folder);
    if (!this.awaiting.has(path) && !this.awaiting.has(normalizeCwd(folder))) return false;
    const clean = text.replace(/\0/g, '').trim();
    if (!clean) return false;
    if (readOrder(folder).kind === 'text') {
      this.awaiting.delete(path);
      this.awaiting.delete(normalizeCwd(folder));
      return false;
    }
    let root: string;
    try {
      root = realpathSync(folder);
    } catch {
      return false;
    }
    const dest = join(root, TASK_NAME);
    try {
      const st = lstatSync(dest);
      if (st.isSymbolicLink() || !st.isFile()) return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    try {
      writeFileSync(dest, `${clean.slice(0, ORDER_MAX)}\n`, { mode: 0o644 });
    } catch (err) {
      log.warn(tr('Não consegui gravar {0}: {1}', [dest, errMsg(err)]));
      return false;
    }
    this.awaiting.delete(path);
    this.awaiting.delete(normalizeCwd(folder));
    return true;
  }

  private save(): void {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const body = JSON.stringify({ version: 1, folders: Object.fromEntries(this.folders) }, null, 2);
      writeFileSync(`${this.file}.tmp`, body);
      renameSync(`${this.file}.tmp`, this.file);
    } catch (err) {
      log.warn(tr('Não consegui gravar {0}: {1}', [this.file, errMsg(err)]));
    }
  }
}
