import 'server-only';

import fs from 'node:fs';
import path from 'node:path';
import { createClient, type Client, type InValue, type Transaction } from '@libsql/client';
import { RangeExceededError } from '@/domain/money';
import { SCHEMA_VERSION, defaultMigrationsDir, readSchemaVersion, runMigrations } from './migrator';

export { SCHEMA_VERSION, defaultMigrationsDir };

// libSQL 비동기 DB 계층 (docs/SPEC_V2.md 2.2)
// - Local: file: SQLite (WAL, foreign_keys=ON, busy timeout 5초) / Cloud: libsql:// Turso (TLS, 인증 토큰 필수)
// - 드라이버 API: all/get/run, batch(read|write), readSnapshot(fn), writeTx(fn) 로 통일하고 위치 매개변수만 사용
// - 정수는 intMode:'bigint' 로 받고 이 경계에서 JS 안전 정수 범위를 검사한다
// - 오류 메시지·SQL·URL·토큰은 호출자 밖으로 노출하지 않는다 (errors.ts 에서 공통 코드로 정규화)

export type SqlArg = string | number | bigint | null | Uint8Array;
export type SqlValue = string | number | null | ArrayBuffer;
export type Row = Record<string, SqlValue>;

export interface Executor {
  all(sql: string, args?: readonly SqlArg[]): Promise<Row[]>;
  get(sql: string, args?: readonly SqlArg[]): Promise<Row | undefined>;
  run(sql: string, args?: readonly SqlArg[]): Promise<{ changes: number }>;
  executeMultiple(sql: string): Promise<void>;
}

export interface DB extends Executor {
  readonly kind: 'file' | 'remote';
  batch(stmts: readonly { sql: string; args?: readonly SqlArg[] }[], mode: 'read' | 'write'): Promise<Row[][]>;
  /** 같은 DB snapshot 에서 읽고 tx 를 닫는다. DTO 계산은 반환 후 외부에서 */
  readSnapshot<T>(fn: (tx: Executor) => Promise<T>): Promise<T>;
  /** BEGIN IMMEDIATE → fn → commit / 실패 시 rollback, 항상 close. commit 실패를 재실행하지 않는다 */
  writeTx<T>(fn: (tx: Executor) => Promise<T>): Promise<T>;
  close(): void;
  readonly closed: boolean;
}

export const BUSY_TIMEOUT_MS = 5000;

function convertValue(v: unknown): SqlValue {
  if (typeof v === 'bigint') {
    if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) throw new RangeExceededError('db integer');
    return Number(v);
  }
  if (v === null || typeof v === 'string' || typeof v === 'number' || v instanceof ArrayBuffer) return v;
  return v === undefined ? null : (v as SqlValue);
}

function toRows(rs: { columns: string[]; rows: ArrayLike<unknown>[] }): Row[] {
  return Array.from(rs.rows, (r) => {
    const out: Row = {};
    const rec = r as unknown as Record<string, unknown>;
    rs.columns.forEach((c, i) => {
      out[c] = convertValue(rec[c] ?? (r as ArrayLike<unknown>)[i]);
    });
    return out;
  });
}

function wrapExec(target: Client | Transaction): Executor {
  return {
    async all(sql, args = []) {
      return toRows(await target.execute({ sql, args: args as InValue[] }));
    },
    async get(sql, args = []) {
      return toRows(await target.execute({ sql, args: args as InValue[] }))[0];
    },
    async run(sql, args = []) {
      const rs = await target.execute({ sql, args: args as InValue[] });
      return { changes: rs.rowsAffected };
    },
    async executeMultiple(sql) {
      await target.executeMultiple(sql);
    },
  };
}

class LibsqlDb implements DB {
  readonly kind: 'file' | 'remote';
  private readonly client: Client;
  private readonly exec: Executor;
  private isClosed = false;

  constructor(client: Client, kind: 'file' | 'remote') {
    this.client = client;
    this.kind = kind;
    this.exec = wrapExec(client);
  }

  get closed(): boolean {
    return this.isClosed || this.client.closed;
  }

  all(sql: string, args?: readonly SqlArg[]) {
    return this.exec.all(sql, args);
  }
  get(sql: string, args?: readonly SqlArg[]) {
    return this.exec.get(sql, args);
  }
  run(sql: string, args?: readonly SqlArg[]) {
    return this.exec.run(sql, args);
  }
  executeMultiple(sql: string) {
    return this.exec.executeMultiple(sql);
  }

  async batch(stmts: readonly { sql: string; args?: readonly SqlArg[] }[], mode: 'read' | 'write'): Promise<Row[][]> {
    const res = await this.client.batch(
      stmts.map((s) => ({ sql: s.sql, args: (s.args ?? []) as InValue[] })),
      mode,
    );
    return res.map(toRows);
  }

  private async tx<T>(mode: 'read' | 'write', fn: (tx: Executor) => Promise<T>): Promise<T> {
    const tx = await this.client.transaction(mode);
    try {
      const result = await fn(wrapExec(tx));
      await tx.commit();
      return result;
    } catch (e) {
      try {
        await tx.rollback();
      } catch {
        // 이미 닫힌 트랜잭션 — 원래 오류를 우선
      }
      throw e;
    } finally {
      tx.close();
    }
  }

  readSnapshot<T>(fn: (tx: Executor) => Promise<T>): Promise<T> {
    return this.tx('read', fn);
  }

  writeTx<T>(fn: (tx: Executor) => Promise<T>): Promise<T> {
    return this.tx('write', fn);
  }

  close(): void {
    this.isClosed = true;
    this.client.close();
  }
}


export const DEFAULT_DATABASE_URL = 'file:data/usage.db';

/** 로컬 `file:` URL → 저장소 실행 디렉터리 기준 절대 경로 (부모 폴더 생성) */
export function resolveFileUrl(url: string): { url: string; filePath: string } {
  const raw = url.slice('file:'.length);
  if (raw.length === 0 || raw.includes('?') || raw.includes('#')) throw new Error('invalid file url');
  const filePath = path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  return { url: `file:${filePath}`, filePath };
}

/** Cloud libSQL URL 검증: Turso host 와 TLS 만, URL 내 자격증명·경로·옵션 거절 */
export function validateRemoteUrl(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'libsql:' && u.protocol !== 'https:') return null;
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '' && u.pathname !== '/')) return null;
  if (u.port) return null;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(u.hostname)) return null;
  if (!u.hostname.endsWith('.turso.io')) return null;
  return `${u.protocol}//${u.hostname}`;
}

/** 로컬 SQLite 파일 DB 를 연다 (마이그레이션은 별도). 동시성 테스트를 위해 연결 풀 2개 */
export async function openFileDb(url: string = DEFAULT_DATABASE_URL, opts: { busyTimeoutMs?: number } = {}): Promise<DB> {
  const resolved = resolveFileUrl(url);
  const client = createClient({
    url: resolved.url,
    intMode: 'bigint',
    timeout: opts.busyTimeoutMs ?? BUSY_TIMEOUT_MS,
    concurrency: 4,
  });
  const db = new LibsqlDb(client, 'file');
  try {
    await db.run('PRAGMA journal_mode = WAL');
    await db.run('PRAGMA foreign_keys = ON');
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

/** Cloud Turso DB 를 연다. 쓰기 가능한 영속 파일·embedded replica 는 사용하지 않는다 */
export function openRemoteDb(url: string, authToken: string): DB {
  const safe = validateRemoteUrl(url);
  if (!safe || !authToken) throw new Error('invalid remote database config');
  return new LibsqlDb(createClient({ url: safe, authToken, intMode: 'bigint' }), 'remote');
}

export async function schemaVersion(db: Executor): Promise<number> {
  return readSchemaVersion(db);
}

/**
 * 001 → 002 순서로 각 migration DDL 과 `PRAGMA user_version=N` 을 같은 write transaction 에서 적용한다.
 * 실제 로직은 server-only 비의존 코어(migrator.ts)를 앱과 `npm run db:migrate` 가 공유한다.
 */
export async function migrate(db: DB, opts: { dir?: string; target?: number } = {}): Promise<{ from: number; to: number }> {
  return runMigrations(db, opts);
}

/** Local 기본: 파일 DB 를 열고 요구 버전까지 마이그레이션 */
export async function openDatabase(url: string = DEFAULT_DATABASE_URL, migrationsDir?: string): Promise<DB> {
  const db = await openFileDb(url);
  try {
    await migrate(db, { dir: migrationsDir });
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}
