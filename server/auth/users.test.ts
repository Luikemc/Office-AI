// Login próprio: usuários (arquivo, regras, senha), sessões por usuário e a porta da rede com eles.
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../../scripts/usuarios';
import { COOKIE, createRemoteGate, LoginThrottle, parseRemoteConfig, remoteUser } from '../http/remote';
import { SESSION_MS, UserSessions, UserStore, UsuarioInvalido, usersAuth } from './users';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'usuarios-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const SECRET = Buffer.alloc(32, 7);
const store = () => new UserStore(join(dir, 'usuarios.json'));

describe('UserStore', () => {
  it('cria, guarda só o hash (arquivo 600) e confere a senha', async () => {
    const s = store();
    const u = await s.add({ usuario: ' Ana ', senha: 'senha-forte-1', nome: 'Ana Souza', papel: 'admin' });
    expect(u).toMatchObject({ usuario: 'ana', nome: 'Ana Souza', papel: 'admin' });
    expect(u).not.toHaveProperty('senha');
    const raw = readFileSync(s.file, 'utf8');
    expect(raw).not.toContain('senha-forte-1');
    expect(raw).toMatch(/"senha": "scrypt:/);
    if (process.platform !== 'win32') expect(statSync(s.file).mode & 0o777).toBe(0o600);
    expect(await s.check('ANA', 'senha-forte-1')).toBeDefined();
    expect(await s.check('ana', 'errada-123')).toBeUndefined();
    expect(await s.check('ninguem', 'senha-forte-1')).toBeUndefined();
  });

  it('recusa usuário inválido, repetido e senha curta', async () => {
    const s = store();
    await expect(s.add({ usuario: 'a', senha: 'senha-forte-1' })).rejects.toBeInstanceOf(UsuarioInvalido);
    await expect(s.add({ usuario: 'com espaço', senha: 'senha-forte-1' })).rejects.toBeInstanceOf(UsuarioInvalido);
    await expect(s.add({ usuario: 'joao', senha: 'curta' })).rejects.toBeInstanceOf(UsuarioInvalido);
    await s.add({ usuario: 'joao', senha: 'senha-forte-1' });
    await expect(s.add({ usuario: 'JOAO', senha: 'senha-forte-1' })).rejects.toBeInstanceOf(UsuarioInvalido);
  });

  it('não deixa sem administrador', async () => {
    const s = store();
    await s.add({ usuario: 'ana', senha: 'senha-forte-1', papel: 'admin' });
    await s.add({ usuario: 'joao', senha: 'senha-forte-1' });
    expect(() => s.setPapel('ana', 'operador')).toThrow(UsuarioInvalido);
    expect(() => s.remove('ana')).toThrow(UsuarioInvalido);
    s.setPapel('joao', 'admin');
    s.remove('ana');
    expect(s.list().map((u) => u.usuario)).toEqual(['joao']);
  });

  it('relê o arquivo quando outro processo grava (o comando com o servidor rodando)', async () => {
    const a = store();
    const b = store();
    expect(b.list()).toEqual([]);
    await a.add({ usuario: 'ana', senha: 'senha-forte-1' });
    // mtime pode cair no mesmo milissegundo: força uma data diferente
    const t = new Date(Date.now() + 5_000);
    writeFileSync(a.file, readFileSync(a.file));
    (await import('node:fs')).utimesSync(a.file, t, t);
    expect(b.list().map((u) => u.usuario)).toEqual(['ana']);
  });

  it('arquivo estragado ou com entradas ruins não derruba nada', () => {
    writeFileSync(join(dir, 'usuarios.json'), '{"usuarios":[{"usuario":"x"},{"usuario":"ok-1","senha":"texto puro"}]}');
    expect(store().list()).toEqual([]);
    writeFileSync(join(dir, 'usuarios.json'), 'não é json');
    expect(store().list()).toEqual([]);
  });
});

describe('UserSessions', () => {
  it('o token diz quem é; trocar a senha ou remover o usuário derruba a sessão', async () => {
    const s = store();
    await s.add({ usuario: 'ana', senha: 'senha-forte-1', papel: 'admin' });
    await s.add({ usuario: 'joao', senha: 'senha-forte-1' });
    const sessions = new UserSessions(SECRET, s);
    const ana = sessions.issue(s.find('ana')!).token;
    const joao = sessions.issue(s.find('joao')!).token;
    expect(sessions.verify(ana)?.usuario).toBe('ana');
    expect(sessions.verify(joao)?.usuario).toBe('joao');
    // trocar o nome no token não vale (assinatura é de outro usuário)
    expect(sessions.verify(ana.replace('u1.ana.', 'u1.joao.'))).toBeUndefined();
    await s.setSenha('ana', 'outra-senha-2');
    expect(sessions.verify(ana)).toBeUndefined();
    expect(sessions.verify(joao)?.usuario).toBe('joao');
    s.remove('joao');
    expect(sessions.verify(joao)).toBeUndefined();
  });

  it('vence com o tempo; "Sair" vale na hora e sobrevive a reinício', async () => {
    const s = store();
    await s.add({ usuario: 'ana', senha: 'senha-forte-1' });
    let now = Date.now();
    const file = join(dir, 'encerrados.json');
    const sessions = new UserSessions(SECRET, s, () => now, file);
    const t1 = sessions.issue(s.find('ana')!).token;
    const t2 = sessions.issue({ ...s.find('ana')! }).token;
    sessions.revoke(t1);
    expect(sessions.verify(t1)).toBeUndefined();
    expect(new UserSessions(SECRET, s, () => now, file).verify(t1)).toBeUndefined();
    now += 1;
    const t3 = sessions.issue(s.find('ana')!).token;
    expect(sessions.verify(t3)?.usuario).toBe('ana');
    now += SESSION_MS + 1;
    expect(sessions.verify(t2)).toBeUndefined();
    expect(sessions.verify(t3)).toBeUndefined();
  });
});

describe('porta da rede com o login próprio', () => {
  async function serve() {
    const s = store();
    await s.add({ usuario: 'ana', senha: 'senha-forte-1', nome: 'Ana', papel: 'admin' });
    await s.add({ usuario: 'joao', senha: 'senha-forte-2' });
    const gate = createRemoteGate({ auth: usersAuth(s, new UserSessions(SECRET, s)), usuarios: true, secure: false, throttle: new LoginThrottle() });
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (gate(req, res, url)) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ quem: remoteUser(req)?.usuario }));
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { s, base, close: () => new Promise<void>((ok) => server.close(() => ok())) };
  }

  const call = async (base: string, path: string, init: { method?: string; body?: unknown; cookie?: string } = {}) => {
    const r = await fetch(base + path, {
      method: init.method ?? 'GET',
      redirect: 'manual',
      headers: { ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.cookie ? { Cookie: init.cookie } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
    return { status: r.status, text: await r.text(), cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };

  it('sem login: página manda para /login e a API responde 401', async () => {
    const h = await serve();
    try {
      expect((await call(h.base, '/')).status).toBe(302);
      expect((await call(h.base, '/api/snapshot')).status).toBe(401);
      const page = await call(h.base, '/login');
      expect(page.status).toBe(200);
      expect(page.text).toContain('Entre com o seu usuário e a sua senha.');
      expect(page.text).not.toContain('remote:setup');
    } finally {
      await h.close();
    }
  });

  it('cada um entra com a própria senha; a mesma recusa para usuário ou senha errados', async () => {
    const h = await serve();
    try {
      const bad1 = await call(h.base, '/api/remote/login', { method: 'POST', body: { user: 'ana', password: 'senha-forte-2' } });
      const bad2 = await call(h.base, '/api/remote/login', { method: 'POST', body: { user: 'ninguem', password: 'senha-forte-1' } });
      expect(bad1.status).toBe(401);
      expect(bad2.status).toBe(401);
      expect(bad1.text).toBe(bad2.text);
      const ok = await call(h.base, '/api/remote/login', { method: 'POST', body: { user: 'joao', password: 'senha-forte-2' } });
      expect(ok.status).toBe(200);
      expect(ok.cookie).toMatch(new RegExp(`^${COOKIE}=u1\\.joao\\.`));
      expect(JSON.parse((await call(h.base, '/api/remote/me', { cookie: ok.cookie })).text)).toEqual({ usuario: 'joao', nome: 'joao', papel: 'operador' });
      expect(JSON.parse((await call(h.base, '/api/qualquer', { cookie: ok.cookie })).text)).toEqual({ quem: 'joao' });
      expect((await call(h.base, '/api/remote/logout', { method: 'POST', cookie: ok.cookie })).status).toBe(200);
      expect((await call(h.base, '/api/qualquer', { cookie: ok.cookie })).status).toBe(401);
    } finally {
      await h.close();
    }
  });
});

describe('HABBLAUD_LOGIN', () => {
  it('liga a porta da rede no login próprio, com as mesmas regras de HTTPS', () => {
    expect(parseRemoteConfig({}, false).config).toBeUndefined();
    expect(parseRemoteConfig({ HABBLAUD_LOGIN: '1' }, false, () => false).warning).toMatch(/certificado/);
    const r = parseRemoteConfig({ HABBLAUD_LOGIN: '1', HABBLAUD_REMOTE_INSECURE_HTTP: '1' }, false, () => false);
    expect(r.config).toMatchObject({ usuarios: true, user: '', port: 4748 });
    expect(r.config?.passwordHash).toBeUndefined();
  });
});

describe('npm run usuarios', () => {
  it('lista e recusa comandos incompletos sem derrubar o processo', async () => {
    const s = store();
    await s.add({ usuario: 'ana', senha: 'senha-forte-1', papel: 'admin' });
    const logs: string[] = [];
    const orig = { log: console.log, error: console.error };
    console.log = (m: string) => logs.push(m);
    console.error = (m: string) => logs.push(String(m));
    try {
      expect(await main(['listar'], s)).toBe(0);
      expect(await main(['remover'], s)).toBe(1);
      expect(await main(['papel', 'ana', 'chefe'], s)).toBe(1);
      expect(await main(['nada'], s)).toBe(2);
    } finally {
      console.log = orig.log;
      console.error = orig.error;
    }
    expect(logs[0]).toMatch(/^ana\s+admin\s+ana$/);
  });
});
