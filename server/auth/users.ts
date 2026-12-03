// Login próprio do escritório: os usuários (<dataDir>/usuarios.json) e as sessões de cada um.
//
// Liga com HABBLAUD_LOGIN=1 (desligado por padrão): a porta da rede (http/remote.ts) passa a aceitar os usuários
// deste arquivo no lugar do usuário único do HABBLAUD_REMOTE_USER. Os usuários se cuidam pelo terminal do servidor
// (`npm run usuarios`, scripts/usuarios.ts); o servidor relê o arquivo quando ele muda, sem reiniciar.
//
// - Senha só como hash scrypt (remote/password.ts), nunca em texto puro. Arquivo com modo 600, gravado de uma vez.
// - O scrypt roda sempre no login, mesmo com usuário que não existe: a resposta não denuncia quem existe.
// - Sessão: cookie `u1.<usuário>.<validade>.<assinatura>`, assinado com HMAC. A chave de cada usuário mistura o
//   segredo do servidor com o hash da senha do usuário: trocar a senha, ou remover o usuário, derruba as sessões.
//   "Sair" encerra o token na hora (lista de encerrados, que sobrevive a reinícios).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { tr } from '../../shared/i18n';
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
}

/** O que dá para mostrar de um usuário (sem o hash). */
export type UsuarioPublico = Omit<Usuario, 'senha'>;

export const USER_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
export const SENHA_MIN = 8;
export const SENHA_MAX = 200;
export const NOME_MAX = 60;
export const SESSION_MS = 30 * 24 * 60 * 60 * 1000;

export class UsuarioInvalido extends Error {}

/** Nome de usuário como fica guardado (minúsculo, sem espaços nas pontas). */
export function normalizeUser(raw: string): string {
  return raw.trim().toLowerCase();
}

export function checkSenha(senha: string): void {
  if (senha.length < SENHA_MIN) throw new UsuarioInvalido(tr('a senha precisa de pelo menos {0} caracteres', [SENHA_MIN]));
  if (senha.length > SENHA_MAX) throw new UsuarioInvalido(tr('a senha passa de {0} caracteres', [SENHA_MAX]));
}

function publico(u: Usuario): UsuarioPublico {
  return { usuario: u.usuario, nome: u.nome, papel: u.papel, criadoEm: u.criadoEm };
}

/** Lê o arquivo; ausente = sem usuários. Entradas fora do formato ficam de fora. */
function parseFile(raw: unknown): Usuario[] {
  const list = (raw as { usuarios?: unknown })?.usuarios;
  if (!Array.isArray(list)) return [];
  const out: Usuario[] = [];
  for (const u of list as Array<Record<string, unknown>>) {
    if (!u || typeof u.usuario !== 'string' || !USER_RE.test(u.usuario)) continue;
    if (typeof u.senha !== 'string' || !parsePasswordHash(u.senha)) continue;
    if (out.some((o) => o.usuario === u.usuario)) continue;
    out.push({
      usuario: u.usuario,
      nome: typeof u.nome === 'string' && u.nome.trim() ? u.nome.trim().slice(0, NOME_MAX) : u.usuario,
      papel: PAPEIS.includes(u.papel as Papel) ? (u.papel as Papel) : 'operador',
      senha: u.senha,
      criadoEm: typeof u.criadoEm === 'string' ? u.criadoEm : '',
    });
  }
  return out;
}

export class UserStore {
  private users: Usuario[] = [];
  private mtime = -1;
  /** Hash de mentira para conferir a senha de quem não existe (o mesmo custo do scrypt de verdade). */
  private dummy?: Promise<string>;

  constructor(
    readonly file: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** Relê o arquivo se ele mudou (o comando `npm run usuarios` grava com o servidor rodando). */
  private refresh(): void {
    let m: number;
    try {
      m = statSync(this.file).mtimeMs;
    } catch {
      this.users = [];
      this.mtime = -1;
      return;
    }
    if (m === this.mtime) return;
    this.mtime = m;
    try {
      this.users = parseFile(JSON.parse(readFileSync(this.file, 'utf8')));
    } catch {
      this.users = [];
    }
  }

  list(): UsuarioPublico[] {
    this.refresh();
    return this.users.map(publico);
  }

  find(usuario: string): Usuario | undefined {
    this.refresh();
    const key = normalizeUser(usuario);
    return this.users.find((u) => u.usuario === key);
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ usuarios: this.users }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
    this.mtime = -1;
  }

  async add(raw: { usuario: string; senha: string; nome?: string; papel?: Papel }): Promise<UsuarioPublico> {
    this.refresh();
    const usuario = normalizeUser(raw.usuario);
    if (!USER_RE.test(usuario)) throw new UsuarioInvalido(tr('usuário inválido: de 2 a 32 letras minúsculas, números, ponto, hífen ou sublinhado'));
    if (this.users.some((u) => u.usuario === usuario)) throw new UsuarioInvalido(tr('o usuário {0} já existe', [usuario]));
    checkSenha(raw.senha);
    const papel = raw.papel ?? 'operador';
    if (!PAPEIS.includes(papel)) throw new UsuarioInvalido(tr('papel inválido: admin ou operador'));
    const nome = (raw.nome ?? '').trim().slice(0, NOME_MAX) || usuario;
    const u: Usuario = { usuario, nome, papel, senha: await hashPassword(raw.senha), criadoEm: new Date(this.now()).toISOString() };
    this.users.push(u);
    this.save();
    return publico(u);
  }

  async setSenha(usuario: string, senha: string): Promise<void> {
    this.refresh();
    const u = this.users.find((x) => x.usuario === normalizeUser(usuario));
    if (!u) throw new UsuarioInvalido(tr('o usuário {0} não existe', [usuario]));
    checkSenha(senha);
    u.senha = await hashPassword(senha);
    this.save();
  }

  setPapel(usuario: string, papel: Papel): void {
    this.refresh();
    const u = this.users.find((x) => x.usuario === normalizeUser(usuario));
    if (!u) throw new UsuarioInvalido(tr('o usuário {0} não existe', [usuario]));
    if (!PAPEIS.includes(papel)) throw new UsuarioInvalido(tr('papel inválido: admin ou operador'));
    if (u.papel === 'admin' && papel !== 'admin' && this.users.filter((x) => x.papel === 'admin').length === 1) {
      throw new UsuarioInvalido(tr('{0} é o único administrador', [u.usuario]));
    }
    u.papel = papel;
    this.save();
  }

  remove(usuario: string): void {
    this.refresh();
    const key = normalizeUser(usuario);
    const u = this.users.find((x) => x.usuario === key);
    if (!u) throw new UsuarioInvalido(tr('o usuário {0} não existe', [usuario]));
    if (u.papel === 'admin' && this.users.filter((x) => x.papel === 'admin').length === 1 && this.users.length > 1) {
      throw new UsuarioInvalido(tr('{0} é o único administrador: promova outro antes', [u.usuario]));
    }
    this.users = this.users.filter((x) => x.usuario !== key);
    this.save();
  }

  /**
   * Confere usuário e senha. O scrypt roda sempre (com um hash de mentira quando o usuário não existe): a resposta e
   * o tempo não dizem se foi o usuário ou a senha que errou.
   */
  async check(usuario: string, senha: string): Promise<Usuario | undefined> {
    const u = this.find(usuario);
    this.dummy ??= hashPassword('nao-existe-este-usuario');
    const hash = parsePasswordHash(u ? u.senha : await this.dummy)!;
    const ok = await verifyPassword(senha.slice(0, SENHA_MAX), hash);
    return u && ok ? u : undefined;
  }
}

/** Sessões por usuário (cookie assinado), com "Sair" que vale na hora. */
export class UserSessions {
  private readonly revoked = new Map<string, number>();

  constructor(
    private readonly secret: Buffer,
    private readonly users: Pick<UserStore, 'find'>,
    private readonly now: () => number = Date.now,
    private readonly revokedFile?: string,
  ) {
    this.loadRevoked();
  }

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
    return p && !this.revoked.has(p.sig) ? p.user : undefined;
  }

  revoke(token: string | undefined): void {
    const p = this.parse(token);
    if (!p) return;
    const now = this.now();
    for (const [sig, exp] of this.revoked) if (exp <= now) this.revoked.delete(sig);
    this.revoked.set(p.sig, p.exp);
    this.saveRevoked();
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

  private loadRevoked(): void {
    if (!this.revokedFile) return;
    try {
      const data: unknown = JSON.parse(readFileSync(this.revokedFile, 'utf8'));
      const now = this.now();
      for (const [sig, exp] of Object.entries(data as Record<string, unknown>)) {
        if (/^[A-Za-z0-9_-]{43}$/.test(sig) && typeof exp === 'number' && exp > now) this.revoked.set(sig, exp);
      }
    } catch {
      // sem arquivo: ninguém encerrado ainda
    }
  }

  private saveRevoked(): void {
    if (!this.revokedFile) return;
    try {
      mkdirSync(dirname(this.revokedFile), { recursive: true });
      const tmp = `${this.revokedFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.revoked)), { mode: 0o600 });
      renameSync(tmp, this.revokedFile);
    } catch {
      // segue valendo em memória até o próximo reinício
    }
  }
}

/** O login próprio no formato da porta da rede (http/remote.ts, RemoteAuth). */
export function usersAuth(store: UserStore, sessions: UserSessions): RemoteAuth {
  const who = (u: Usuario) => ({ usuario: u.usuario, nome: u.nome, papel: u.papel });
  return {
    async login(user, password) {
      const u = await store.check(user, password);
      return u ? sessions.issue(u) : undefined;
    },
    verify(token) {
      const u = sessions.verify(token);
      return u ? who(u) : undefined;
    },
    logout: (token) => sessions.revoke(token),
  };
}
