// npm run db:migrate — 명시된 target DB 에 schema migration 적용 (docs/SPEC_V2.md 2.2)
//   Local : DATABASE_URL=file:data/usage.db (기본)          → 파일 DB 업그레이드
//   Cloud : DATABASE_URL=libsql://<db>.turso.io + DATABASE_AUTH_TOKEN → 배포 전 원격 DB 준비
// 앱 요청/빌드는 Cloud DDL 을 자동 실행하지 않는다. 출력에는 대상 종류·host·버전만 남기고 토큰·경로는 쓰지 않는다.

import fs from 'node:fs';
import path from 'node:path';
import { createClient, type Client, type InValue } from '@libsql/client';
import { runMigrations, SCHEMA_VERSION, type MigrationDb, type MigrationExec } from '../src/server/db/migrator';

function toNum(v: unknown): unknown {
  return typeof v === 'bigint' ? Number(v) : v;
}

function wrap(target: { execute(stmt: { sql: string; args: InValue[] }): Promise<{ columns: string[]; rows: ArrayLike<unknown>[] }>; executeMultiple(sql: string): Promise<void> }): MigrationExec {
  const all = async (sql: string) => {
    const rs = await target.execute({ sql, args: [] });
    return Array.from(rs.rows, (r) =>
      Object.fromEntries(
        rs.columns.map((c, i) => [c, toNum((r as unknown as Record<string, unknown>)[c] ?? (r as ArrayLike<unknown>)[i])]),
      ),
    );
  };
  return {
    all,
    get: async (sql) => (await all(sql))[0],
    run: async (sql) => target.execute({ sql, args: [] }),
    executeMultiple: (sql) => target.executeMultiple(sql),
  };
}

function migrationDb(client: Client): MigrationDb {
  return {
    ...wrap(client),
    async writeTx(fn) {
      const tx = await client.transaction('write');
      try {
        const r = await fn(wrap(tx));
        await tx.commit();
        return r;
      } catch (e) {
        await tx.rollback().catch(() => undefined);
        throw e;
      } finally {
        tx.close();
      }
    },
  };
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL?.trim() || 'file:data/usage.db';
  let client: Client;
  let label: string;
  if (url.startsWith('file:')) {
    const raw = url.slice('file:'.length);
    const filePath = path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    client = createClient({ url: `file:${filePath}`, intMode: 'bigint', timeout: 5000 });
    await client.execute('PRAGMA journal_mode = WAL');
    label = 'local file';
  } else {
    const u = new URL(url);
    const token = process.env.DATABASE_AUTH_TOKEN?.trim();
    if ((u.protocol !== 'libsql:' && u.protocol !== 'https:') || u.username || u.password || u.search || !u.hostname.endsWith('.turso.io') || !token) {
      throw new Error('remote target must be libsql://<db>.turso.io with DATABASE_AUTH_TOKEN (no credentials or options in URL)');
    }
    client = createClient({ url: `${u.protocol}//${u.hostname}`, authToken: token, intMode: 'bigint' });
    label = `remote ${u.hostname}`;
  }
  try {
    const r = await runMigrations(migrationDb(client), { dir: path.join(process.cwd(), 'db', 'migrations') });
    console.log(`[db:migrate] ${label}: user_version ${r.from} -> ${r.to} (required ${SCHEMA_VERSION})`);
  } finally {
    client.close();
  }
}

main().catch((e: unknown) => {
  // 연결 URL·토큰·SQL 원문은 출력하지 않는다
  console.error(`[db:migrate] failed: ${(e as Error)?.message?.split('\n')[0]?.slice(0, 200) ?? 'unknown error'}`);
  process.exitCode = 1;
});
