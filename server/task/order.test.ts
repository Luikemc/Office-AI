// Instrução da pasta: leitura, pergunta quando falta, e a lista de pastas lembradas.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setQuiet } from '../log';
import { ORDER_MAX, TaskFolders, readOrder, withOrder } from './order';

setQuiet(true);

let dir: string;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function project(): string {
  dir = mkdtempSync(join(tmpdir(), 'task-order-'));
  return dir;
}

describe('readOrder', () => {
  it('sem arquivo ou vazio pede a pergunta; com texto, devolve o texto', () => {
    const folder = project();
    expect(readOrder(folder)).toEqual({ kind: 'ask' });
    writeFileSync(join(folder, 'tarefa.md'), '   \n');
    expect(readOrder(folder)).toEqual({ kind: 'ask' });
    writeFileSync(join(folder, 'tarefa.md'), '  Leia a entrada e grave em saida.  \n');
    expect(readOrder(folder)).toEqual({ kind: 'text', text: 'Leia a entrada e grave em saida.' });
  });

  it('corta o que passa do limite', () => {
    const folder = project();
    writeFileSync(join(folder, 'tarefa.md'), 'a'.repeat(ORDER_MAX + 50));
    const order = readOrder(folder);
    expect(order.kind).toBe('text');
    if (order.kind === 'text') expect(order.text).toHaveLength(ORDER_MAX);
  });

  it('atalho para fora da pasta não vira instrução', () => {
    const folder = project();
    const outside = mkdtempSync(join(tmpdir(), 'task-out-'));
    try {
      writeFileSync(join(outside, 'segredo.txt'), 'não leia');
      symlinkSync(join(outside, 'segredo.txt'), join(folder, 'tarefa.md'));
      expect(readOrder(folder)).toEqual({ kind: 'ask' });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('withOrder', () => {
  it('com instrução, o pedido da pessoa vem depois; sem pedido, fica só a instrução', () => {
    const folder = project();
    writeFileSync(join(folder, 'tarefa.md'), 'Sempre grave em saida.');
    expect(withOrder(folder, 'chegou a.pdf', 8_000).prompt).toBe('Sempre grave em saida.\n\nchegou a.pdf');
    expect(withOrder(folder, '   ', 8_000)).toEqual({ prompt: 'Sempre grave em saida.', ask: false });
  });

  it('sem instrução, um pedido segue igual; sem os dois, pergunta', () => {
    const folder = project();
    expect(withOrder(folder, 'crie oi.txt', 8_000)).toEqual({ prompt: 'crie oi.txt', ask: false });
    const ask = withOrder(folder, '', 8_000);
    expect(ask.ask).toBe(true);
    expect(ask.prompt).toMatch(/Pergunte/);
  });

  it('pedido longo não perde espaço para a instrução', () => {
    const folder = project();
    writeFileSync(join(folder, 'tarefa.md'), 'ordem longa');
    const body = 'b'.repeat(20);
    expect(withOrder(folder, body, 20).prompt).toBe(body);
  });
});

describe('TaskFolders', () => {
  it('lembra o motor, recarrega do disco e grava a primeira resposta', () => {
    const folder = project();
    const file = join(folder, 'tarefas.json');
    const tasks = new TaskFolders(file);
    const work = join(folder, 'proj');
    mkdirSync(work);
    tasks.remember(work, 'ollama');
    expect(tasks.engine(work)).toBe('ollama');
    expect(tasks.list()).toHaveLength(1);

    const again = new TaskFolders(file);
    again.load();
    expect(again.engine(work + '/')).toBe('ollama');

    expect(again.takeAnswer(work, 'faz o resumo')).toBe(false);
    again.expect(work);
    expect(again.holding(work)).toBe(true);
    expect(again.takeAnswer(work, '  faz o resumo  ')).toBe(true);
    expect(readFileSync(join(work, 'tarefa.md'), 'utf8')).toBe('faz o resumo\n');
    expect(again.holding(work)).toBe(false);
    expect(again.takeAnswer(work, 'outra')).toBe(false);
    expect(readFileSync(join(work, 'tarefa.md'), 'utf8')).toBe('faz o resumo\n');
  });

  it('não grava através de um atalho para fora', () => {
    const folder = project();
    const work = join(folder, 'proj');
    mkdirSync(work);
    const outside = mkdtempSync(join(tmpdir(), 'task-link-'));
    try {
      const secret = join(outside, 'segredo.txt');
      writeFileSync(secret, 'original');
      symlinkSync(secret, join(work, 'tarefa.md'));
      const tasks = new TaskFolders(null);
      tasks.expect(work);
      expect(tasks.takeAnswer(work, 'invasão')).toBe(false);
      expect(readFileSync(secret, 'utf8')).toBe('original');
      expect(tasks.holding(work)).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
