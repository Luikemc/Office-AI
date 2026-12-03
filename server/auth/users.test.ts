// Login próprio no banco: migrações, usuários (regras, senha), eventos, importação do usuarios.json antigo, sessões
// por usuário e a porta da rede com eles.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../../scripts/usuarios';
import { DB_NAME, MIGRATIONS, openDatabase, schemaVersion, type Database } from '../db/database';
import { COOKIE, createRemoteGate, LoginThrottle, parseRemoteConfig, remoteUser } from '../http/remote';
import { hashPassword } from '../remote/password';
import { SESSION_MS, UserSessions, UserStore, UsuarioInvalido, usersAuth } from './users';

let dir: string;
const opened: Database[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'usuarios-'));
});
afterEach(() => {
  while (opened.length) opened.pop()!.close();
  rmSync(dir, { recursive: true, force: true });
});

const SECRET = Buffer.alloc(32, 7);
const open = () => {
  const db = openDatabase(join(dir, DB_NAME));
  opened.push(db);
  return db;
};

describe('banco de dados', () => {
  it('cria as tabelas uma vez, com a versão das migrações, e o arquivo só para o dono', () => {
    const db = open();
    expect(schemaVersion(db.db)).toBe(MIGRATIONS.length);
    const tables = (db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((t) => t.name);
    expect(tables).toEqual(expect.arrayContaining(['eventos_login', 'sessoes_encerradas', 'usuarios']));
    if (process.platform !== 'win32') expect(statSync(db.path).mode & 0o777).toBe(0o600);
    // abrir de novo não roda as migrações outra vez
    expect(schemaVersion(open().db)).toBe(MIGRATIONS.length);
  });

  it('recusa um banco de uma versão mais nova do escritório', () => {
    const db = open();
    db.db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    expect(() => open()).toThrow(/mais nova/);
  });

  it('o papel só aceita admin ou operador, e o usuário é único (no próprio banco)', () => {
    const db = open();
    const ins = db.db.prepare('INSERT INTO usuarios (usuario, nome, papel, senha_hash, criado_em, atualizado_em) VALUES (?, ?, ?, ?, ?, ?)');
    expect(() => ins.run('x1', 'X', 'chefe', 'h', 'a', 'a')).toThrow();
    ins.run('x1', 'X', 'admin', 'h', 'a', 'a');
    expect(() => ins.run('x1', 'X', 'admin', 'h', 'a', 'a')).toThrow();
  });
});

describe('UserStore', () => {
  it('cria, guarda só o hash e confere a senha', async () => {
    const db = open();
    const s = new UserStore(db);
    const u = await s.add({ usuario: ' Ana ', senha: 'senha-forte-1', nome: 'Ana Souza', papel: 'admin' });
    expect(u).toMatchObject({ usuario: 'ana', nome: 'Ana Souza', papel: 'admin' });
    expect(u).not.toHaveProperty('senha');
    const row = db.db.prepare('SELECT senha_hash FROM usuarios WHERE usuario = ?').get('ana') as { senha_hash: string };
    expect(row.senha_hash).toMatch(/^scrypt:/);
    expect(readFileSync(db.path).includes('senha-forte-1')).toBe(false);
    expect(await s.check('ANA', 'senha-forte-1')).toBeDefined();
    expect(s.find('ana')?.ultimoLoginEm).toBeTruthy();
    expect(await s.check('ana', 'errada-123')).toBeUndefined();
    expect(await s.check('ninguem', 'senha-forte-1')).toBeUndefined();
  });

  it('recusa usuário inválido, repetido e senha curta', async () => {
    const s = new UserStore(open());
    await expect(s.add({ usuario: 'a', senha: 'senha-forte-1' })).rejects.toBeInstanceOf(UsuarioInvalido);
    await expect(s.add({ usuario: 'com espaço', senha: 'senha-forte-1' })).rejects.toBeInstanceOf(UsuarioInvalido);
    await expect(s.add({ usuario: 'joao', senha: 'curta' })).rejects.toBeInstanceOf(UsuarioInvalido);
    await s.add({ usuario: 'joao', senha: 'senha-forte-1' });
    await expect(s.add({ usuario: 'JOAO', senha: 'senha-forte-1' })).rejects.toBeInstanceOf(UsuarioInvalido);
  });

  it('não deixa sem administrador', async () => {
    const s = new UserStore(open());
    await s.add({ usuario: 'ana', senha: 'senha-forte-1', papel: 'admin' });
    await s.add({ usuario: 'joao', senha: 'senha-forte-1' });
    expect(() => s.setPapel('ana', 'operador')).toThrow(UsuarioInvalido);
    expect(() => s.remove('ana')).toThrow(UsuarioInvalido);
    s.setPapel('joao', 'admin');
    s.remove('ana');
    expect(s.list().map((u) => u.usuario)).toEqual(['joao']);
  });

  it('duas conexões (o servidor e o comando) veem a mesma coisa na hora', async () => {
    const server = new UserStore(open());
    const cli = new UserStore(open());
    expect(server.count()).toBe(0);
    await cli.add({ usuario: 'ana', senha: 'senha-forte-1' });
    expect(server.find('ana')?.usuario).toBe('ana');
  });

  it('registra os eventos, sem a senha, do mais novo ao mais velho', async () => {
    const s = new UserStore(open());
    await s.add({ usuario: 'ana', senha: 'senha-forte-1', papel: 'admin' });
    await s.check('ana', 'senha-forte-1', '192.168.0.7');
    await s.check('ana', 'senha-errada-9', '192.168.0.8');
    await s.check('ninguem\u0000', 'x', '192.168.0.9');
    const ev = s.events(10);
    expect(ev.map((e) => e.evento)).toEqual(['login_falhou', 'login_falhou', 'login_ok', 'usuario_criado']);
    expect(ev[0]).toMatchObject({ usuario: 'ninguem', ip: '192.168.0.9' });
    expect(ev[2]).toMatchObject({ usuario: 'ana', ip: '192.168.0.7' });
    expect(JSON.stringify(ev)).not.toContain('senha-errada-9');
  });

  it('eventos com mais de 180 dias saem sozinhos', async () => {
    let now = Date.parse('2026-01-01T00:00:00Z');
    const s = new UserStore(open(), () => now);
    s.event('logout', 'ana');
    now += 181 * 86_400_000;
    s.event('logout', 'joao');
    expect(s.events().map((e) => e.usuario)).toEqual(['joao']);
  });

  it('traz o usuarios.json antigo uma vez (com o mesmo hash) e renomeia o arquivo', async () => {
    const legacy = join(dir, 'usuarios.json');
    const hash = await hashPassword('senha-antiga-1');
    writeFileSync(legacy, JSON.stringify({ usuarios: [{ usuario: 'ana', nome: 'Ana', papel: 'admin', senha: hash, criadoEm: '2026-12-01T00:00:00.000Z' }, { usuario: 'x', senha: 'texto' }] }));
    const s = new UserStore(open());
    expect(s.importLegacy(legacy)).toBe(1);
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(`${legacy}.importado`)).toBe(true);
    expect(await s.check('ana', 'senha-antiga-1')).toBeDefined();
    expect(s.find('ana')).toMatchObject({ papel: 'admin', criadoEm: '2026-12-01T00:00:00.000Z' });
    // com usuários no banco, um arquivo novo não entra
    writeFileSync(legacy, JSON.stringify({ usuarios: [{ usuario: 'bia', senha: hash }] }));
    expect(s.importLegacy(legacy)).toBe(0);
    expect(s.find('bia')).toBeUndefined();
  });
});

describe('UserSessions', () => {
  it('o token diz quem é; trocar a senha ou remover o usuário derruba a sessão', async () => {
    const db = open();
    const s = new UserStore(db);
    await s.add({ usuario: 'ana', senha: 'senha-forte-1', papel: 'admin' });
    await s.add({ usuario: 'joao', senha: 'senha-forte-1' });
    const sessions = new UserSessions(SECRET, s, db);
    const ana = sessions.issue(s.find('ana')!).token;
    const joao = sessions.issue(s.find('joao')!).token;
    expect(sessions.verify(ana)?.usuario).toBe('ana');
    expect(sessions.verify(joao)?.usuario).toBe('joao');
    expect(sessions.verify(ana.replace('u1.ana.', 'u1.joao.'))).toBeUndefined();
    await s.setSenha('ana', 'outra-senha-2');
    expect(sessions.verify(ana)).toBeUndefined();
    expect(sessions.verify(joao)?.usuario).toBe('joao');
    s.remove('joao');
    expect(sessions.verify(joao)).toBeUndefined();
  });

  it('vence com o tempo; "Sair" vale na hora e sobrevive a reinício (fica no banco)', async () => {
    const db = open();
    const s = new UserStore(db);
    await s.add({ usuario: 'ana', senha: 'senha-forte-1' });
    let now = Date.now();
    const sessions = new UserSessions(SECRET, s, db, () => now);
    const t1 = sessions.issue(s.find('ana')!).token;
    now += 1;
    const t2 = sessions.issue(s.find('ana')!).token;
    expect(sessions.revoke(t1)?.usuario).toBe('ana');
    expect(sessions.verify(t1)).toBeUndefined();
    expect(sessions.verify(t2)?.usuario).toBe('ana');
    const db2 = open();
    expect(new UserSessions(SECRET, new UserStore(db2), db2, () => now).verify(t1)).toBeUndefined();
    now += SESSION_MS + 1;
    expect(sessions.verify(t2)).toBeUndefined();
  });
});

describe('porta da rede com o login próprio', () => {
  async function serve() {
    const db = open();
    const s = new UserStore(db);
    await s.add({ usuario: 'ana', senha: 'senha-forte-1', nome: 'Ana', papel: 'admin' });
    await s.add({ usuario: 'joao', senha: 'senha-forte-2' });
    const gate = createRemoteGate({ auth: usersAuth(s, new UserSessions(SECRET, s, db)), usuarios: true, secure: false, throttle: new LoginThrottle() });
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

  it('cada um entra com a própria senha; a mesma recusa para usuário ou senha errados; tudo vai para os eventos', async () => {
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
      const ev = h.s.events(10);
      expect(ev.slice(0, 4).map((e) => `${e.evento}:${e.usuario}`)).toEqual(['logout:joao', 'login_ok:joao', 'login_falhou:ninguem', 'login_falhou:ana']);
      expect(ev[0].ip).toBe('127.0.0.1');
    } finally {
      await h.close();
    }
  });
});

describe('HABBLAUD_LOGIN', () => {
  it('desligado por padrão; ligado, a porta da rede usa o login próprio com as mesmas regras de HTTPS', () => {
    expect(parseRemoteConfig({}, false).config).toBeUndefined();
    expect(parseRemoteConfig({ HABBLAUD_LOGIN: '1' }, false, () => false).warning).toMatch(/certificado/);
    const r = parseRemoteConfig({ HABBLAUD_LOGIN: '1', HABBLAUD_REMOTE_INSECURE_HTTP: '1' }, false, () => false);
    expect(r.config).toMatchObject({ usuarios: true, user: '', port: 4748 });
    expect(r.config?.passwordHash).toBeUndefined();
  });
});

describe('npm run usuarios', () => {
  it('lista, mostra os eventos e recusa comandos incompletos sem derrubar o processo', async () => {
    const s = new UserStore(open());
    await s.add({ usuario: 'ana', senha: 'senha-forte-1', papel: 'admin' });
    const logs: string[] = [];
    const orig = { log: console.log, error: console.error };
    console.log = (m: string) => logs.push(m);
    console.error = (m: string) => logs.push(String(m));
    try {
      expect(await main(['listar'], s)).toBe(0);
      expect(await main(['eventos', '5'], s)).toBe(0);
      expect(await main(['remover'], s)).toBe(1);
      expect(await main(['papel', 'ana', 'chefe'], s)).toBe(1);
      expect(await main(['nada'], s)).toBe(2);
    } finally {
      console.log = orig.log;
      console.error = orig.error;
    }
    expect(logs[0]).toMatch(/^ana\s+admin\s+ana$/);
    expect(logs[1]).toMatch(/usuario_criado\s+ana/);
  });
});
