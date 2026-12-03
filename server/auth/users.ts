// Login próprio do escritório: os usuários, as sessões e os eventos de login, no banco (db/database.ts).
//
// Liga com HABBLAUD_LOGIN=1 (desligado por padrão): a porta da rede (http/remote.ts) passa a aceitar os usuários
// do banco no lugar do usuário único do HABBLAUD_REMOTE_USER. Os usuários se cuidam pelo terminal do servidor
// (`npm run usuarios`, scripts/usuarios.ts); o banco é o mesmo, então vale na hora, sem reiniciar.
//
// - Senha só como hash scrypt (remote/password.ts), nunca em texto puro.
// - O scrypt roda sempre no login, mesmo com usuário que não existe: a resposta não denuncia quem existe.
// - Sessão: cookie `u1.<usuário>.<validade>.<assinatura>`, assinado com HMAC. A chave de cada usuário mistura o
//   segredo do servidor com o hash da senha do usuário: trocar a senha, ou remover o usuário, derruba as sessões.
//   "Sair" encerra o token na hora (tabela sessoes_encerradas).
// - Eventos (tabela eventos_login): entrou, errou, saiu, criado, senha trocada, papel trocado, removido. Nunca a
//   senha. Ficam EVENT_KEEP_DAYS dias.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { tr } from '../../shared/i18n';
import type { Database } from '../db/database';
import type { RemoteAuth } from '../http/remote';
import { hashPassword, parsePasswordHash, verifyPassword } from '../remote/password';

export type Papel = 'admin' | 'operador';
export const PAPEIS: readonly Papel[] = ['admin', 'operador'];

export interface Usuario {
  usuario: string;
  nome: string;
  papel: Papel;
  /** Hash scrypt (remote/password.ts). */
  senha: string;
  criadoEm: string;
  ultimoLoginEm?: string;
}

/** O que dá para mostrar de um usuário (sem o hash). */
export type UsuarioPublico = Omit<Usuario, 'senha'>;

export type EventoLogin = 'login_ok' | 'login_falhou' | 'logout' | 'usuario_criado' | 'senha_trocada' | 'papel_trocado' | 'usuario_removido';

export interface RegistroEvento {
  quando: string;
  evento: EventoLogin;
  usuario?: string;
  ip?: string;
  detalhe?: string;
}

export const USER_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
export const SENHA_MIN = 8;
export const SENHA_MAX = 200;
export const NOME_MAX = 60;
export const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
export const EVENT_KEEP_DAYS = 180;

export class UsuarioInvalido extends Error {}

/** Nome de usuário como fica guardado (minúsculo, sem espaços nas pontas). */
export function normalizeUser(raw: string): string {
  return raw.trim().toLowerCase();
}

export function checkSenha(senha: string): void {
  if (senha.length < SENHA_MIN) throw new UsuarioInvalido(tr('a senha precisa de pelo menos {0} caracteres', [SENHA_MIN]));
  if (senha.length > SENHA_MAX) throw new UsuarioInvalido(tr('a senha passa de {0} caracteres', [SENHA_MAX]));
}

interface Row {
  usuario: string;
  nome: string;
  papel: Papel;
  senha_hash: string;
  criado_em: string;
  ultimo_login_em: string | null;
}

function fromRow(r: Row): Usuario {
  return { usuario: r.usuario, nome: r.nome, papel: r.papel, senha: r.senha_hash, criadoEm: r.criado_em, ...(r.ultimo_login_em ? { ultimoLoginEm: r.ultimo_login_em } : {}) };
}

function publico(u: Usuario): UsuarioPublico {
  const { senha: _senha, ...rest } = u;
  return rest;
}

/** Texto que vai para o registro: curto e sem caracteres de controle. */
function clip(v: string | undefined, max = 64): string | null {
  if (!v) return null;
  const t = v.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max);
  return t || null;
}

export class UserStore {
  /** Hash de mentira para conferir a senha de quem não existe (o mesmo custo do scrypt de verdade). */
  private dummy?: Promise<string>;

  constructor(
    private readonly database: Database,
    private readonly now: () => number = Date.now,
  ) {}

  /** O arquivo do banco (para as mensagens). */
  get path(): string {
    return this.database.path;
  }

  private get db() {
    return this.database.db;
  }

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }

  list(): UsuarioPublico[] {
    return (this.db.prepare('SELECT * FROM usuarios ORDER BY usuario').all() as unknown as Row[]).map((r) => publico(fromRow(r)));
  }

  count(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM usuarios').get() as { n: number }).n);
  }

  find(usuario: string): Usuario | undefined {
    const r = this.db.prepare('SELECT * FROM usuarios WHERE usuario = ?').get(normalizeUser(usuario)) as unknown as Row | undefined;
    return r ? fromRow(r) : undefined;
  }

  private admins(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM usuarios WHERE papel = 'admin'").get() as { n: number }).n);
  }

  private mustFind(usuario: string): Usuario {
    const u = this.find(usuario);
    if (!u) throw new UsuarioInvalido(tr('o usuário {0} não existe', [usuario]));
    return u;
  }

  async add(raw: { usuario: string; senha: string; nome?: string; papel?: Papel }): Promise<UsuarioPublico> {
    const usuario = normalizeUser(raw.usuario);
    if (!USER_RE.test(usuario)) throw new UsuarioInvalido(tr('usuário inválido: de 2 a 32 letras minúsculas, números, ponto, hífen ou sublinhado'));
    if (this.find(usuario)) throw new UsuarioInvalido(tr('o usuário {0} já existe', [usuario]));
    checkSenha(raw.senha);
    const papel = raw.papel ?? 'operador';
    if (!PAPEIS.includes(papel)) throw new UsuarioInvalido(tr('papel inválido: admin ou operador'));
    const nome = (raw.nome ?? '').trim().slice(0, NOME_MAX) || usuario;
    const hash = await hashPassword(raw.senha);
    return this.insert({ usuario, nome, papel, senha: hash, criadoEm: this.stamp() });
  }

  /** Grava um usuário pronto (o hash já feito). Usado por add e pela importação do usuarios.json antigo. */
  private insert(u: Usuario): UsuarioPublico {
    const at = this.stamp();
    this.database.tx(() => {
      try {
        this.db.prepare('INSERT INTO usuarios (usuario, nome, papel, senha_hash, criado_em, atualizado_em) VALUES (?, ?, ?, ?, ?, ?)').run(u.usuario, u.nome, u.papel, u.senha, u.criadoEm || at, at);
      } catch (err) {
        if (/UNIQUE/i.test(String((err as Error).message))) throw new UsuarioInvalido(tr('o usuário {0} já existe', [u.usuario]));
        throw err;
      }
      this.event('usuario_criado', u.usuario, undefined, u.papel);
    });
    return publico(this.find(u.usuario)!);
  }

  async setSenha(usuario: string, senha: string): Promise<void> {
    const u = this.mustFind(usuario);
    checkSenha(senha);
    const hash = await hashPassword(senha);
    this.database.tx(() => {
      this.db.prepare('UPDATE usuarios SET senha_hash = ?, atualizado_em = ? WHERE usuario = ?').run(hash, this.stamp(), u.usuario);
      this.event('senha_trocada', u.usuario);
    });
  }

  setPapel(usuario: string, papel: Papel): void {
    const u = this.mustFind(usuario);
    if (!PAPEIS.includes(papel)) throw new UsuarioInvalido(tr('papel inválido: admin ou operador'));
    if (u.papel === 'admin' && papel !== 'admin' && this.admins() === 1) throw new UsuarioInvalido(tr('{0} é o único administrador', [u.usuario]));
    this.database.tx(() => {
      this.db.prepare('UPDATE usuarios SET papel = ?, atualizado_em = ? WHERE usuario = ?').run(papel, this.stamp(), u.usuario);
      this.event('papel_trocado', u.usuario, undefined, papel);
    });
  }

  remove(usuario: string): void {
    const u = this.mustFind(usuario);
    if (u.papel === 'admin' && this.admins() === 1 && this.count() > 1) {
      throw new UsuarioInvalido(tr('{0} é o único administrador: promova outro antes', [u.usuario]));
    }
    this.database.tx(() => {
      this.db.prepare('DELETE FROM usuarios WHERE usuario = ?').run(u.usuario);
      this.event('usuario_removido', u.usuario);
    });
  }

  /**
   * Confere usuário e senha. O scrypt roda sempre (com um hash de mentira quando o usuário não existe): a resposta e
   * o tempo não dizem se foi o usuário ou a senha que errou. Registra o evento (sem a senha).
   */
  async check(usuario: string, senha: string, ip?: string): Promise<Usuario | undefined> {
    const u = this.find(usuario);
    this.dummy ??= hashPassword('nao-existe-este-usuario');
    const hash = parsePasswordHash(u ? u.senha : await this.dummy)!;
    const ok = await verifyPassword(senha.slice(0, SENHA_MAX), hash);
    if (u && ok) {
      const at = this.stamp();
      this.db.prepare('UPDATE usuarios SET ultimo_login_em = ? WHERE usuario = ?').run(at, u.usuario);
      this.event('login_ok', u.usuario, ip);
      return { ...u, ultimoLoginEm: at };
    }
    this.event('login_falhou', normalizeUser(usuario), ip);
    return undefined;
  }

  /** Grava um evento e apaga os mais velhos que EVENT_KEEP_DAYS. */
  event(evento: EventoLogin, usuario?: string, ip?: string, detalhe?: string): void {
    const now = this.now();
    this.db.prepare('INSERT INTO eventos_login (quando, evento, usuario, ip, detalhe) VALUES (?, ?, ?, ?, ?)').run(new Date(now).toISOString(), evento, clip(usuario), clip(ip), clip(detalhe));
    this.db.prepare('DELETE FROM eventos_login WHERE quando < ?').run(new Date(now - EVENT_KEEP_DAYS * 86_400_000).toISOString());
  }

  /** Os eventos mais recentes primeiro. */
  events(limit = 50): RegistroEvento[] {
    const rows = this.db.prepare('SELECT quando, evento, usuario, ip, detalhe FROM eventos_login ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(limit, 1000))) as unknown as Array<Record<string, string | null>>;
    return rows.map((r) => ({
      quando: r.quando!,
      evento: r.evento as EventoLogin,
      ...(r.usuario ? { usuario: r.usuario } : {}),
      ...(r.ip ? { ip: r.ip } : {}),
      ...(r.detalhe ? { detalhe: r.detalhe } : {}),
    }));
  }

  /**
   * Traz os usuários do usuarios.json da versão anterior (sem refazer as senhas: os hashes vêm como estão), só com o
   * banco ainda sem usuários. O arquivo vira usuarios.json.importado. Devolve quantos entraram.
   */
  importLegacy(file: string): number {
    if (!existsSync(file) || this.count() > 0) return 0;
    let list: unknown;
    try {
      list = (JSON.parse(readFileSync(file, 'utf8')) as { usuarios?: unknown }).usuarios;
    } catch {
      return 0;
    }
    if (!Array.isArray(list)) return 0;
    let n = 0;
    for (const raw of list as Array<Record<string, unknown>>) {
      const usuario = typeof raw?.usuario === 'string' ? normalizeUser(raw.usuario) : '';
      if (!USER_RE.test(usuario) || typeof raw.senha !== 'string' || !parsePasswordHash(raw.senha) || this.find(usuario)) continue;
      const nome = typeof raw.nome === 'string' && raw.nome.trim() ? raw.nome.trim().slice(0, NOME_MAX) : usuario;
      const papel: Papel = PAPEIS.includes(raw.papel as Papel) ? (raw.papel as Papel) : 'operador';
      this.insert({ usuario, nome, papel, senha: raw.senha, criadoEm: typeof raw.criadoEm === 'string' ? raw.criadoEm : '' });
      n++;
    }
    if (n) renameSync(file, `${file}.importado`);
    return n;
  }
}

/** Sessões por usuário (cookie assinado), com "Sair" que vale na hora (tabela sessoes_encerradas). */
export class UserSessions {
  constructor(
    private readonly secret: Buffer,
    private readonly users: Pick<UserStore, 'find'>,
    private readonly database: Database,
    private readonly now: () => number = Date.now,
  ) {}

  /** A chave de um usuário muda com a senha dele. */
  private key(u: Usuario): Buffer {
    return createHmac('sha256', this.secret).update(`u1\0${u.usuario}\0${u.senha}`, 'utf8').digest();
  }

  private sign(u: Usuario, payload: string): string {
    return createHmac('sha256', this.key(u)).update(payload, 'utf8').digest('base64url');
  }

  issue(u: Usuario): { token: string; maxAgeS: number } {
    const exp = this.now() + SESSION_MS;
    const payload = `u1.${u.usuario}.${exp}`;
    return { token: `${payload}.${this.sign(u, payload)}`, maxAgeS: Math.floor(SESSION_MS / 1000) };
  }

  /** O usuário dono do token válido, ou undefined. */
  verify(token: string | undefined): Usuario | undefined {
    const p = this.parse(token);
    if (!p) return undefined;
    const closed = this.database.db.prepare('SELECT 1 FROM sessoes_encerradas WHERE assinatura = ?').get(p.sig);
    return closed ? undefined : p.user;
  }

  /** Encerra o token ("Sair"). Devolve o dono, se o token valia. */
  revoke(token: string | undefined): Usuario | undefined {
    const p = this.parse(token);
    if (!p) return undefined;
    const db = this.database.db;
    db.prepare('DELETE FROM sessoes_encerradas WHERE expira_em <= ?').run(this.now());
    db.prepare('INSERT OR IGNORE INTO sessoes_encerradas (assinatura, expira_em) VALUES (?, ?)').run(p.sig, p.exp);
    return p.user;
  }

  private parse(token: string | undefined): { user: Usuario; exp: number; sig: string } | undefined {
    if (!token) return undefined;
    const m = /^u1\.([a-z0-9][a-z0-9._-]{1,31})\.(\d{10,16})\.([A-Za-z0-9_-]{43})$/.exec(token);
    if (!m) return undefined;
    const exp = Number(m[2]);
    if (exp <= this.now()) return undefined;
    const user = this.users.find(m[1]);
    if (!user) return undefined;
    const expected = Buffer.from(this.sign(user, `u1.${m[1]}.${m[2]}`));
    const got = Buffer.from(m[3]);
    return expected.length === got.length && timingSafeEqual(expected, got) ? { user, exp, sig: m[3] } : undefined;
  }
}

/** O login próprio no formato da porta da rede (http/remote.ts, RemoteAuth). */
export function usersAuth(store: UserStore, sessions: UserSessions): RemoteAuth {
  const who = (u: Usuario) => ({ usuario: u.usuario, nome: u.nome, papel: u.papel });
  return {
    async login(user, password, ctx) {
      const u = await store.check(user, password, ctx?.ip);
      return u ? sessions.issue(u) : undefined;
    },
    verify(token) {
      const u = sessions.verify(token);
      return u ? who(u) : undefined;
    },
    logout(token, ctx) {
      const u = sessions.revoke(token);
      if (u) store.event('logout', u.usuario, ctx?.ip);
    },
  };
}
