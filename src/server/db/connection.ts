import 'server-only';

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type DB = Database.Database;

export const SCHEMA_VERSION = 1;

export function defaultMigrationsDir(): string {
  return path.join(process.cwd(), 'db', 'migrations');
}

export function defaultDbPath(): string {
  return path.join(process.cwd(), 'data', 'usage.db');
}

/**
 * 마이그레이션 001 을 BEGIN IMMEDIATE 트랜잭션에서 적용하고 user_version=1 을 설정한다.
 * 이미 적용된 DB 는 user_version 검사로 건너뛴다(반복 실행 안전).
 */
export function migrate(db: DB, migrationsDir: string = defaultMigrationsDir()): void {
  if ((db.pragma('user_version', { simple: true }) as number) >= SCHEMA_VERSION) return;
  const sql = fs.readFileSync(path.join(migrationsDir, '001_init.sql'), 'utf8');
  db.exec('BEGIN IMMEDIATE');
  try {
    // 다른 연결이 먼저 적용했을 수 있으므로 쓰기 잠금 획득 후 다시 확인한다.
    if ((db.pragma('user_version', { simple: true }) as number) < SCHEMA_VERSION) {
      db.exec(sql);
      db.pragma(`user_version = ${SCHEMA_VERSION}`);
    }
    db.exec('COMMIT');
  } catch (e) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw e;
  }
}

/** SQLite 연결을 열고 WAL / foreign_keys / busy_timeout 을 설정한 뒤 마이그레이션한다. */
export function openDatabase(file: string = defaultDbPath(), migrationsDir?: string): DB {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    migrate(db, migrationsDir);
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}
