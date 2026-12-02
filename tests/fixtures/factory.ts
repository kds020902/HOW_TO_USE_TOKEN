// 코드로 만든 synthetic fixture 만 사용한다 (실제 로그·원격 응답 본문 없음).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AggRow, StreamState } from '@/domain/aggregate';
import type { NormalizedRow, Provider, RowSource } from '@/domain/types';
import type { AppContext } from '@/server/context';
import { openDatabase, type DB, type SqlArg } from '@/server/db/connection';
import { readEnv } from '@/server/env';
import { sha256Json } from '@/server/hash';

export const utc = (iso: string): number => Date.parse(iso) / 1000;
export const ms = (iso: string): number => Date.parse(iso);

export function tempDir(prefix = 'aud-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

/** 테스트용 DB 조회 헬퍼 (정수는 안전 범위 검사 후 number) */
export async function dbAll(db: DB, sql: string, args: SqlArg[] = []): Promise<Record<string, unknown>[]> {
  return db.all(sql, args);
}

export async function dbGet(db: DB, sql: string, args: SqlArg[] = []): Promise<Record<string, unknown> | undefined> {
  return db.get(sql, args);
}

export async function dbRun(db: DB, sql: string, args: SqlArg[] = []): Promise<void> {
  await db.run(sql, args);
}

/** 임시 파일 DB · 고정 시계 · 주입 홈 디렉터리 · 빈 환경의 테스트 컨텍스트 */
export async function makeContext(opts: { nowMs: number; env?: Record<string, string>; dir?: string }): Promise<AppContext & {
  dir: string;
  dbFile: string;
  setNow(ms: number): void;
  cleanup(): void;
}> {
  const dir = opts.dir ?? tempDir();
  const dbFile = path.join(dir, 'usage.db');
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const db = await openDatabase(`file:${dbFile}`);
  let now = opts.nowMs;
  return {
    db,
    nowMs: () => now,
    env: () => readEnv(opts.env ?? {}),
    homeDir: home,
    platform: process.platform,
    dir,
    dbFile,
    setNow(v: number) {
      now = v;
    },
    cleanup() {
      if (!db.closed) db.close();
      removeDir(dir);
    },
  };
}

export function stream(partial: Partial<StreamState> & Pick<StreamState, 'provider'>): StreamState {
  return {
    source: 'local_cli',
    stream: 'test_stream',
    scopeKey: 's'.repeat(64),
    provides: { tokens: true, cost: false, requests: true },
    costKind: null,
    inputOnly: false,
    enabled: true,
    state: 'ready',
    coverageStartUtc: null,
    asOfUtc: null,
    completeUntilUtc: null,
    partial: false,
    ...partial,
  };
}

let seq = 0;

/** 집계용 usage 행 (스트림 키를 맞춰서 생성) */
export function usageRow(
  s: Pick<StreamState, 'provider' | 'source' | 'stream' | 'scopeKey'>,
  startUtc: number,
  tokens: number | null,
  extra: Partial<AggRow> = {},
): AggRow {
  seq += 1;
  return {
    id: sha256Json([1, 'fixture', seq]),
    provider: s.provider,
    source: s.source,
    stream: s.stream,
    scopeKey: s.scopeKey,
    metric: 'usage',
    model: 'model-a',
    bucketStartUtc: startUtc,
    bucketWidthSec: s.source === 'local_cli' ? 0 : 3600,
    tokenCoverage: tokens === null ? 'none' : 'full',
    inputUncached: null,
    inputCached: null,
    inputCacheWrite: null,
    outputVisible: null,
    outputUnclassified: null,
    reasoning: null,
    tokensTotal: tokens,
    requestCount: 1,
    costUsdMicros: null,
    sessionKey: null,
    ...extra,
  };
}

export function costRow(
  s: Pick<StreamState, 'provider' | 'source' | 'stream' | 'scopeKey'>,
  startUtc: number,
  micros: number,
  width: 3600 | 86400 = 3600,
): AggRow {
  seq += 1;
  return {
    id: sha256Json([1, 'fixture-cost', seq]),
    provider: s.provider,
    source: s.source,
    stream: s.stream,
    scopeKey: s.scopeKey,
    metric: 'cost',
    model: '__unattributed__',
    bucketStartUtc: startUtc,
    bucketWidthSec: width,
    tokenCoverage: 'none',
    inputUncached: null,
    inputCached: null,
    inputCacheWrite: null,
    outputVisible: null,
    outputUnclassified: null,
    reasoning: null,
    tokensTotal: null,
    requestCount: null,
    costUsdMicros: micros,
    sessionKey: null,
  };
}

/** DB 저장용 정규화 행 */
export function dbRow(partial: Partial<NormalizedRow> & { provider: Provider; source: RowSource }): NormalizedRow {
  const isLocal = partial.source === 'local_cli';
  const base: NormalizedRow = {
    id: '',
    provider: partial.provider,
    source: partial.source,
    stream: isLocal ? 'claude_transcript' : 'anthropic_usage',
    scopeKey: 'a'.repeat(64),
    metric: 'usage',
    model: 'model-a',
    bucketStartUtc: utc('2026-11-27T00:00:00Z'),
    bucketWidthSec: isLocal ? 0 : 3600,
    tokenCoverage: 'full',
    inputUncached: 60,
    inputCached: 20,
    inputCacheWrite: null,
    outputVisible: null,
    outputUnclassified: 20,
    reasoning: null,
    tokensTotal: 100,
    requestCount: 1,
    costUsdMicros: null,
    sessionKey: isLocal ? 'b'.repeat(64) : null,
    observedAtUtc: utc('2026-11-27T01:00:00Z'),
  };
  const row = { ...base, ...partial };
  if (!row.id) row.id = sha256Json([1, row.provider, row.source, row.scopeKey, row.stream, row.bucketStartUtc, row.bucketWidthSec, row.model, row.metric]);
  return row;
}

export type TestContext = Awaited<ReturnType<typeof makeContext>>;
