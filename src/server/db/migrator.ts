// Node 전용 마이그레이션 코어 (docs/SPEC_V2.md 2.2)
// `server-only` 에 의존하지 않아 `npm run db:migrate`(tsx) 와 앱(connection.ts)이 같은 코드를 사용한다.
// - 새 빈 DB: 001 → 002, 기존 V1 SQLite(user_version=1): 필수 스키마 확인 후 002 만
// - 각 migration DDL 과 `PRAGMA user_version=N` 을 같은 write transaction 에서 적용
// - 잠금 획득 후 version 을 다시 확인하므로 재실행·동시 실행에 안전

import fs from 'node:fs';
import path from 'node:path';

export const SCHEMA_VERSION = 2;

export const MIGRATIONS: readonly { version: number; file: string }[] = [
  { version: 1, file: '001_init.sql' },
  { version: 2, file: '002_auth_leases_staging.sql' },
];

/** 마이그레이션에 필요한 최소 실행기 (앱 DB 래퍼와 스크립트 클라이언트 래퍼가 모두 만족) */
export interface MigrationExec {
  get(sql: string): Promise<Record<string, unknown> | undefined>;
  all(sql: string): Promise<Record<string, unknown>[]>;
  run(sql: string): Promise<unknown>;
  executeMultiple(sql: string): Promise<void>;
}

export interface MigrationDb extends MigrationExec {
  writeTx<T>(fn: (tx: MigrationExec) => Promise<T>): Promise<T>;
}

export function defaultMigrationsDir(): string {
  return path.join(process.cwd(), 'db', 'migrations');
}

export async function readSchemaVersion(db: MigrationExec): Promise<number> {
  const r = await db.get('PRAGMA user_version');
  return Number(r?.user_version ?? 0);
}

async function assertV1Schema(tx: MigrationExec): Promise<void> {
  const tables = new Set((await tx.all("SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => String(r.name)));
  for (const t of ['usage_buckets', 'quota_configs', 'sync_checkpoints', 'app_settings'])
    if (!tables.has(t)) throw new Error('V1 schema incomplete');
  const cols = new Set((await tx.all('PRAGMA table_xinfo(usage_buckets)')).map((r) => String(r.name)));
  if (!cols.has('event_version') || !cols.has('date_kst')) throw new Error('V1 schema incomplete');
}

export async function runMigrations(
  db: MigrationDb,
  opts: { dir?: string; target?: number } = {},
): Promise<{ from: number; to: number }> {
  const dir = opts.dir ?? defaultMigrationsDir();
  const target = opts.target ?? SCHEMA_VERSION;
  const from = await readSchemaVersion(db);
  if (from > SCHEMA_VERSION) throw new Error('database schema is newer than this build');
  for (const m of MIGRATIONS) {
    if (m.version > target) break;
    if (from >= m.version) continue;
    const sql = fs.readFileSync(path.join(dir, m.file), 'utf8');
    await db.writeTx(async (tx) => {
      const cur = await readSchemaVersion(tx);
      if (cur >= m.version) return; // 다른 연결이 먼저 적용
      if (cur !== m.version - 1) throw new Error('schema version gap');
      if (m.version === 2) await assertV1Schema(tx);
      await tx.executeMultiple(sql);
      await tx.run(`PRAGMA user_version = ${m.version}`);
    });
  }
  return { from, to: await readSchemaVersion(db) };
}
