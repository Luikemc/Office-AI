// Nível 1 da linha de documentos: opções novas do Ollama (formato, temperatura, semente, imagens), ollamaJson, e as
// opções do agente (proteção contra loop, ferramentas permitidas, visão). Tudo desligado por padrão: sem as opções, o
// pedido e o agente ficam como antes.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalAgent, LoopGuard, LOOP_ERRORS_MAX, LOOP_REPEAT_MAX, stableJson, type LocalAgentOptions } from './agent';
import { DEFAULT_CONFIG, InvalidLocalConfig, mergeLocalConfig } from './config';
import type { McpClient } from './mcp';
import { OllamaError, ollamaChat, ollamaJson, type ChatRequest, type ChatResult } from './ollama';

function reply(p: Partial<ChatResult>): ChatResult {
  return { content: '', thinking: '', toolCalls: [], promptTokens: 10, outputTokens: 5, ...p };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'local-reliab-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

/** Servidor MCP falso: duas ferramentas, uma delas devolve foto. */
function fakeMcp(): McpClient {
  return {
    spec: { name: 'navegador' },
    tools: async () => [
      { name: 'ler', description: 'Lê a página.', inputSchema: { type: 'object', properties: {} } },
      { name: 'ver_tela', description: 'Foto da tela.', inputSchema: { type: 'object', properties: {} } },
      { name: 'clicar', description: 'Clica.', inputSchema: { type: 'object', properties: {} } },
    ],
    call: async (name: string) =>
      name === 'ver_tela'
        ? { content: [{ type: 'image', data: 'QUJD', mimeType: 'image/jpeg' }, { type: 'text', text: 'foto' }], isError: false }
        : { content: [{ type: 'text', text: `ok ${name}` }], isError: false },
    close: () => {},
    kill: () => {},
  } as unknown as McpClient;
}

function make(script: Array<(req: ChatRequest) => ChatResult>, extra: Partial<LocalAgentOptions> = {}) {
  const lines: Record<string, unknown>[] = [];
  const requests: ChatRequest[] = [];
  let i = 0;
  let done!: () => void;
  const idle = new Promise<void>((r) => (done = r));
  const agent = new LocalAgent({
    sessionId: 's-1',
    folder: dir,
    model: 'qwen3:4b',
    groups: ['arquivos'],
    mcp: {},
    settings: () => ({ url: 'http://127.0.0.1:11434', contextTokens: 16384, think: false }),
    approve: async () => ({ ok: true }),
    emit: (r) => lines.push(r),
    onBusy: (b) => {
      if (!b) done();
    },
    chat: async (_url, req) => {
      requests.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
      return script[Math.min(i++, script.length - 1)](req);
    },
    ...extra,
  });
  return { agent, lines, requests, idle };
}

const texts = (lines: Record<string, unknown>[]) =>
  lines
    .filter((l) => l.type === 'assistant')
    .flatMap((l) => (l.message as { content: Array<{ type: string; text?: string }> }).content)
    .filter((c) => c.type === 'text')
    .map((c) => c.text ?? '');

/** Responde ao fetch do Ollama com NDJSON e guarda o corpo enviado. */
function stubOllama(lines: unknown[]): { bodies: Record<string, unknown>[] } {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(lines.map((l) => JSON.stringify(l)).join('\n'), { status: 200 });
  });
  return { bodies };
}

describe('ollamaChat: opções novas', () => {
  it('sem as opções novas, o corpo é o de antes', async () => {
    const { bodies } = stubOllama([{ message: { content: 'oi' } }, { done: true }]);
    await ollamaChat('http://127.0.0.1:11434', { model: 'm', messages: [{ role: 'user', content: 'x' }], contextTokens: 8192, think: false });
    expect(bodies[0]).not.toHaveProperty('format');
    expect(bodies[0].options).toEqual({ num_ctx: 8192 });
  });

  it('formato, temperatura e semente vão no corpo', async () => {
    const { bodies } = stubOllama([{ message: { content: '{}' } }, { done: true }]);
    const schema = { type: 'object', properties: { a: { type: 'string' } } };
    await ollamaChat('http://127.0.0.1:11434', { model: 'm', messages: [{ role: 'user', content: 'x', images: ['QUJD'] }], contextTokens: 4096, think: false, format: schema, temperature: 0, seed: 7 });
    expect(bodies[0].format).toEqual(schema);
    expect(bodies[0].options).toEqual({ num_ctx: 4096, temperature: 0, seed: 7 });
    expect((bodies[0].messages as Array<{ images?: string[] }>)[0].images).toEqual(['QUJD']);
  });
});

describe('ollamaJson', () => {
  it('pede com esquema, temperatura 0 e semente fixa, e devolve o objeto', async () => {
    const seen: ChatRequest[] = [];
    const r = await ollamaJson<{ valor: number }>(
      'http://127.0.0.1:11434',
      { model: 'm', system: 'Extraia.', prompt: 'Valor: 10', schema: { type: 'object' }, images: ['QUJD'], contextTokens: 4096 },
      async (_u, req) => {
        seen.push(req);
        return reply({ content: ' {"valor": 10} ' });
      },
    );
    expect(r.value).toEqual({ valor: 10 });
    expect(seen[0].temperature).toBe(0);
    expect(seen[0].seed).toBeTypeOf('number');
    expect(seen[0].think).toBe(false);
    expect(seen[0].format).toEqual({ type: 'object' });
    expect(seen[0].tools).toBeUndefined();
    expect(seen[0].messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(seen[0].messages[1].images).toEqual(['QUJD']);
  });

  it('resposta que não é JSON vira OllamaError', async () => {
    await expect(ollamaJson('http://x', { model: 'm', system: 's', prompt: 'p', schema: {}, contextTokens: 2048 }, async () => reply({ content: 'não sei' }))).rejects.toBeInstanceOf(OllamaError);
  });
});

describe('LoopGuard', () => {
  it('para na mesma chamada repetida, mesmo com as chaves em outra ordem', () => {
    const g = new LoopGuard();
    for (let i = 1; i < LOOP_REPEAT_MAX; i++) expect(g.call('clicar', { ref: 'r1', b: 2 })).toBeUndefined();
    expect(g.call('clicar', { ref: 'r2' })).toBeUndefined();
    expect(g.call('clicar', { b: 2, ref: 'r1' })).toMatch(/clicar/);
  });

  it('para em erros seguidos; um acerto zera a conta', () => {
    const g = new LoopGuard();
    for (let i = 1; i < LOOP_ERRORS_MAX; i++) expect(g.result(true)).toBeUndefined();
    expect(g.result(false)).toBeUndefined();
    for (let i = 1; i < LOOP_ERRORS_MAX; i++) expect(g.result(true)).toBeUndefined();
    expect(g.result(true)).toBeDefined();
  });

  it('stableJson ordena as chaves', () => {
    expect(stableJson({ b: 1, a: [{ d: 1, c: 2 }] })).toBe('{"a":[{"c":2,"d":1}],"b":1}');
  });
});

describe('LocalAgent: opções novas', () => {
  const sameCall = () => reply({ toolCalls: [{ function: { name: 'listar_arquivos', arguments: { pasta: '.' } } }] });

  it('sem proteção, a mesma chamada segue até o limite de passos (como antes)', async () => {
    const t = make([sameCall]);
    t.agent.send('vai');
    await t.idle;
    expect(t.requests.length).toBeGreaterThan(LOOP_REPEAT_MAX);
  });

  it('com proteção, a mesma chamada repetida para o turno com o motivo', async () => {
    const t = make([sameCall], { loopGuard: true });
    t.agent.send('vai');
    await t.idle;
    expect(t.requests).toHaveLength(LOOP_REPEAT_MAX);
    expect(texts(t.lines).at(-1)).toMatch(/Parei/);
  });

  it('com proteção, erros seguidos param o turno', async () => {
    let n = 0;
    const t = make([() => reply({ toolCalls: [{ function: { name: 'ler_arquivo', arguments: { caminho: `nao-existe-${n++}.txt` } } }] })], { loopGuard: true });
    t.agent.send('vai');
    await t.idle;
    expect(t.requests).toHaveLength(LOOP_ERRORS_MAX);
    expect(texts(t.lines).at(-1)).toMatch(/erros seguidos/);
  });

  it('ferramentas permitidas: o modelo só vê as da lista', async () => {
    const t = make([() => reply({ content: 'ok' })], { allowTools: ['ler_arquivo'] });
    t.agent.send('oi');
    await t.idle;
    expect(t.requests[0].tools?.map((x) => x.function.name)).toEqual(['ler_arquivo']);
  });

  it('sem visão, ver_tela fica de fora (como antes)', async () => {
    const t = make([() => reply({ content: 'ok' })], { groups: ['navegador'], mcp: { navegador: fakeMcp() } });
    t.agent.send('oi');
    await t.idle;
    expect(t.requests[0].tools?.map((x) => x.function.name)).toEqual(['ler', 'clicar']);
  });

  it('com visão, ver_tela entra e a foto chega ao modelo; só a mais recente fica', async () => {
    const t = make(
      [
        () => reply({ toolCalls: [{ function: { name: 'ver_tela', arguments: {} } }] }),
        () => reply({ toolCalls: [{ function: { name: 'ver_tela', arguments: { x: 1 } } }] }),
        () => reply({ content: 'vi a tela' }),
      ],
      { groups: ['navegador'], mcp: { navegador: fakeMcp() }, vision: true },
    );
    t.agent.send('olhe');
    await t.idle;
    expect(t.requests[0].tools?.map((x) => x.function.name)).toContain('ver_tela');
    const withImages = (i: number) => t.requests[i].messages.filter((m) => m.images?.length);
    expect(withImages(1)).toHaveLength(1);
    expect(withImages(1)[0].images).toEqual(['QUJD']);
    expect(withImages(2)).toHaveLength(1);
    expect(texts(t.lines).at(-1)).toBe('vi a tela');
  });
});

describe('config: proteção e visão', () => {
  it('desligadas por padrão; aceitam só verdadeiro ou falso', () => {
    expect(DEFAULT_CONFIG.protecao).toBe(false);
    expect(DEFAULT_CONFIG.visao).toBe(false);
    expect(mergeLocalConfig(DEFAULT_CONFIG, { protecao: true, visao: true })).toEqual({ ...DEFAULT_CONFIG, protecao: true, visao: true });
    expect(() => mergeLocalConfig(DEFAULT_CONFIG, { protecao: 'sim' })).toThrow(InvalidLocalConfig);
    expect(() => mergeLocalConfig(DEFAULT_CONFIG, { visao: 1 })).toThrow(InvalidLocalConfig);
  });

  it('um ia-local.json antigo, sem as chaves, fica com as duas desligadas', () => {
    expect(mergeLocalConfig(DEFAULT_CONFIG, { modelo: 'qwen3:4b', contexto: 8192, pensar: false })).toMatchObject({ protecao: false, visao: false });
  });
});
