// Usuários do login próprio (server/auth/users.ts), pelo terminal do servidor:
//
//   npm run usuarios                                   lista
//   npm run usuarios -- criar <usuário> [--admin] [--nome "Nome"]
//   npm run usuarios -- senha <usuário>               troca a senha (derruba as sessões desse usuário)
//   npm run usuarios -- papel <usuário> admin|operador
//   npm run usuarios -- remover <usuário>
//   npm run usuarios -- eventos [quantos]             últimos logins, erros de senha e mudanças
//
// A senha é pedida sem aparecer na tela (duas vezes). Sem terminal (senha vinda de um pipe), lê a primeira linha.
// Usa o mesmo banco do servidor (<pasta de dados>/escritorio.db; HABBLAUD_DATA_DIR, ou ~/.habblaud): vale na hora.
// O login próprio liga com HABBLAUD_LOGIN=1 no servidor.
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PAPEIS, UserStore, UsuarioInvalido, type Papel } from '../server/auth/users';
import { DB_NAME, openDatabase } from '../server/db/database';

export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.HABBLAUD_DATA_DIR?.trim() || join(env.HOME || homedir(), '.habblaud'));
}

/** Lê uma senha sem mostrar o que se digita. */
function askHidden(question: string): Promise<string> {
  return new Promise((ok) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
    let asked = false;
    out._writeToOutput = (s: string) => {
      if (!asked) {
        out.output.write(s);
        asked = true;
      } else if (s.includes('\n') || s.includes('\r')) out.output.write('\n');
    };
    rl.question(question, (answer) => {
      rl.close();
      ok(answer);
    });
  });
}

let piped: string[] | undefined;
async function pipedLine(): Promise<string> {
  if (!piped) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    piped = Buffer.concat(chunks).toString('utf8').split(/\r?\n/);
  }
  return piped.shift() ?? '';
}

async function askPassword(): Promise<string> {
  if (!process.stdin.isTTY) return pipedLine();
  const a = await askHidden('Senha: ');
  const b = await askHidden('Repita a senha: ');
  if (a !== b) throw new UsuarioInvalido('as senhas não batem');
  return a;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** Abre o banco do servidor (e traz o usuarios.json antigo, se houver). */
export function openStore(dir = dataDir()): UserStore {
  const store = new UserStore(openDatabase(join(dir, DB_NAME)));
  const n = store.importLegacy(join(dir, 'usuarios.json'));
  if (n) console.log(`${n} usuário(s) trazidos do usuarios.json para o banco.`);
  return store;
}

export async function main(argv: string[], given?: UserStore): Promise<number> {
  const [cmd = 'listar', alvo, ...rest] = argv;
  try {
    const store = given ?? openStore();
    switch (cmd) {
      case 'listar': {
        const list = store.list();
        if (!list.length) console.log(`Nenhum usuário em ${store.path}. Crie o primeiro: npm run usuarios -- criar <usuário> --admin`);
        for (const u of list) console.log(`${u.usuario.padEnd(20)} ${u.papel.padEnd(9)} ${u.nome}`);
        return 0;
      }
      case 'criar': {
        if (!alvo) throw new UsuarioInvalido('falta o usuário: npm run usuarios -- criar <usuário> [--admin] [--nome "Nome"]');
        const first = store.list().length === 0;
        const papel: Papel = rest.includes('--admin') || first ? 'admin' : 'operador';
        const senha = await askPassword();
        const u = await store.add({ usuario: alvo, senha, nome: flag(rest, '--nome'), papel });
        console.log(`Criado: ${u.usuario} (${u.papel})${first && !rest.includes('--admin') ? ' — o primeiro usuário é sempre administrador' : ''}.`);
        return 0;
      }
      case 'senha': {
        if (!alvo) throw new UsuarioInvalido('falta o usuário: npm run usuarios -- senha <usuário>');
        if (!store.find(alvo)) throw new UsuarioInvalido(`o usuário ${alvo} não existe`);
        await store.setSenha(alvo, await askPassword());
        console.log(`Senha de ${alvo} trocada. As sessões abertas desse usuário foram encerradas.`);
        return 0;
      }
      case 'papel': {
        const papel = rest[0] as Papel;
        if (!alvo || !PAPEIS.includes(papel)) throw new UsuarioInvalido('use: npm run usuarios -- papel <usuário> admin|operador');
        store.setPapel(alvo, papel);
        console.log(`${alvo} agora é ${papel}.`);
        return 0;
      }
      case 'remover': {
        if (!alvo) throw new UsuarioInvalido('falta o usuário: npm run usuarios -- remover <usuário>');
        store.remove(alvo);
        console.log(`Removido: ${alvo}. As sessões desse usuário foram encerradas.`);
        return 0;
      }
      case 'eventos': {
        const n = Number.parseInt(alvo ?? '', 10);
        for (const e of store.events(Number.isFinite(n) && n > 0 ? n : 30)) {
          console.log(`${e.quando}  ${e.evento.padEnd(16)} ${(e.usuario ?? '').padEnd(20)} ${e.ip ?? ''}${e.detalhe ? `  (${e.detalhe})` : ''}`);
        }
        return 0;
      }
      default:
        console.error('Comandos: listar, criar, senha, papel, remover, eventos.');
        return 2;
    }
  } catch (err) {
    console.error(err instanceof UsuarioInvalido ? `Erro: ${err.message}` : err);
    return 1;
  }
}

if (process.argv[1]?.endsWith('usuarios.ts')) {
  void main(process.argv.slice(2)).then((code) => process.exit(code));
}
