// O banco de dados do escritório: um arquivo SQLite na pasta de dados (<dataDir>/escritorio.db), pelo SQLite que já
// vem no Node (node:sqlite, Node 22.13+): sem servidor de banco para instalar e sem dependência nova. Backup é copiar o
// arquivo (com o servidor parado, ou junto dos arquivos -wal e -shm).
//
// - Modo WAL e espera de até 5 s por um lock: o servidor e o comando `npm run usuarios` podem usar o banco ao mesmo
//   tempo.
// - Migrações numeradas (MIGRATIONS): cada uma roda uma vez, dentro de uma transação, e a versão fica em
//   `PRAGMA user_version`. Nunca mude uma migração que já existe: acrescente a próxima.
// - Arquivo com modo 600 (só o dono lê): tem os hashes das senhas.
//
// O node:sqlite é carregado só aqui dentro (createRequire), não no import: num Node sem ele, quem importa este arquivo
// continua funcionando e só openDatabase falha (o servidor segue sem o banco).
import { chmodSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

function loadSqlite(): typeof import('node:sqlite') {
  try {
    return createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  } catch {
    throw new Error(`este Node (${process.version}) não tem o SQLite embutido; use o Node 22.13 ou mais novo (o projeto usa o 24)`);
  }
}

export const DB_NAME = 'escritorio.db';

/** Cada item é uma migração; a posição + 1 é a versão do banco depois dela. */
export const MIGRATIONS: readonly string[] = [
  // 1: autenticação e login
  `
  CREATE TABLE usuarios (
    id              INTEGER PRIMARY KEY,
    usuario         TEXT NOT NULL UNIQUE,
    nome            TEXT NOT NULL,
    papel           TEXT NOT NULL CHECK (papel IN ('admin', 'operador')),
    senha_hash      TEXT NOT NULL,
    criado_em       TEXT NOT NULL,
    atualizado_em   TEXT NOT NULL,
    ultimo_login_em TEXT
  );
  CREATE TABLE sessoes_encerradas (
    assinatura TEXT PRIMARY KEY,
    expira_em  INTEGER NOT NULL
  );
  CREATE TABLE eventos_login (
    id      INTEGER PRIMARY KEY,
    quando  TEXT NOT NULL,
    evento  TEXT NOT NULL,
    usuario TEXT,
    ip      TEXT,
    detalhe TEXT
  );
  CREATE INDEX eventos_login_quando ON eventos_login (quando);
  `,
];

export interface Database {
  readonly path: string;
  readonly db: DatabaseSync;
  /** Roda `fn` numa transação (desfaz tudo se lançar). */
  tx<T>(fn: () => T): T;
  close(): void;
}

export function openDatabase(path: string): Database {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  if (path !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL');
    try {
      chmodSync(path, 0o600);
    } catch {
      // sistema sem permissões POSIX
    }
  }
  const tx = <T>(fn: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };
  migrate(db, tx);
  return { path, db, tx, close: () => db.close() };
}

export function schemaVersion(db: DatabaseSync): number {
  return Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
}

function migrate(db: DatabaseSync, tx: <T>(fn: () => T) => T): void {
  const current = schemaVersion(db);
  if (current > MIGRATIONS.length) {
    throw new Error(`o banco ${DB_NAME} é de uma versão mais nova do escritório (versão ${current}); atualize o escritório`);
  }
  for (let v = current; v < MIGRATIONS.length; v++) {
    tx(() => {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
}
