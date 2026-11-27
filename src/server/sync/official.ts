import 'server-only';

import { DAY_SEC, floorToHour, floorToUtcDay, startOfKstDay } from '@/domain/kst';
import type { ErrorCode, OfficialStream, Provider, Range, SyncResult } from '@/domain/types';
import { anthropicRangeStart } from '../adapters/official/anthropic';
import { UpstreamError, type CollectCtx } from '../adapters/official/http';
import type { OfficialAdapter } from '../adapters/official';
import type { AppContext } from '../context';
import { getCheckpoint, upsertCheckpoint, upsertUsageRows, type CheckpointKey, type FullCheckpoint } from '../db/repository';
import { publicError } from '../errors';
import { probeItemKey, streamItemKey } from './streams';

// 공식 API 동기화 (SPEC 2.3 / 2.4)
// - 범위: KST 오늘-35일 00:00 ~ floorToBucket(now). OpenAI 비용은 UTC 자정으로 내리고, Anthropic 은 조회 가능 최솟값 적용
// - 스트림별 완전한 조회 범위를 모두 내려받아 검증한 뒤 [start,end) 기존 행 삭제 + 새 스냅샷 + 체크포인트를 한 트랜잭션에 반영
// - 빈 성공 스냅샷도 이전 범위의 행을 제거. 실패한 스트림은 기존 행·coverage 보존, 마지막 시도/오류만 갱신
// - 네트워크 대기는 트랜잭션 밖에서만 수행

export const OFFICIAL_LOOKBACK_DAYS = 35;

export function planOfficialRange(stream: OfficialStream, nowUtc: number): Range {
  const start = startOfKstDay(nowUtc) - OFFICIAL_LOOKBACK_DAYS * DAY_SEC;
  if (stream === 'openai_costs') return { startUtc: floorToUtcDay(start), endUtc: floorToUtcDay(nowUtc) }; // 마감된 UTC 일만
  const end = floorToHour(nowUtc);
  if (stream === 'anthropic_usage' || stream === 'anthropic_cost') return { startUtc: anthropicRangeStart(start, nowUtc), endUtc: end };
  return { startUtc: start, endUtc: end };
}

type OfficialState = { v: 1; completeUntilUtc: number | null; rowCount: number; upstreamWatermarkUtc: number | null };

export type OfficialRunDeps = {
  signal: AbortSignal;
  /** clock 기준 제공사 예산 종료 시각(ms) */
  deadlineMs: number;
};

export function collectCtxFor(ctx: AppContext, deps: OfficialRunDeps): CollectCtx {
  return {
    nowUtc: Math.floor(ctx.nowMs() / 1000),
    signal: deps.signal,
    fetch: ctx.fetch ?? globalThis.fetch,
    sleep: ctx.sleep,
    clock: ctx.clock,
    deadlineMs: deps.deadlineMs,
    googleAuth: ctx.googleAuth,
  };
}

function toCode(e: unknown): { code: ErrorCode; retryAfterSec?: number } {
  if (e instanceof UpstreamError) return { code: e.code, retryAfterSec: e.retryAfterSec };
  return { code: 'INTERNAL' };
}

/** 한 공식 스트림 동기화. 실패해도 예외를 던지지 않고 SyncResult 로 보고한다. */
export async function syncOfficialStream(
  ctx: AppContext,
  adapter: OfficialAdapter,
  stream: OfficialStream,
  scopeKey: string,
  deps: OfficialRunDeps,
): Promise<SyncResult> {
  const provider: Provider = adapter.provider;
  const nowUtc = Math.floor(ctx.nowMs() / 1000);
  const key: CheckpointKey = {
    provider,
    source: 'official_api',
    stream,
    scopeKey,
    itemKey: streamItemKey({ provider, source: 'official_api', stream }),
  };
  const prev = getCheckpoint(ctx.db, key);
  const range = planOfficialRange(stream, nowUtc);
  const base = {
    fileIdentity: null,
    offsetBytes: null,
    fileSizeBytes: null,
    mtimeNs: null,
    prefixSha256: null,
    parserVersion: null,
  } as const;

  if (range.endUtc <= range.startUtc) {
    return { provider, source: 'official_api', stream, state: 'empty', lastAttemptUtc: nowUtc, lastSuccessUtc: prev?.lastSuccessUtc ?? null, coverage: null, error: null, writtenRows: 0, skippedRecords: 0 };
  }

  try {
    const snap = await adapter.collect(stream, range, collectCtxFor(ctx, deps));
    for (const r of snap.rows) {
      if (r.bucketStartUtc < range.startUtc || r.bucketStartUtc >= range.endUtc || r.scopeKey !== scopeKey || r.stream !== stream)
        throw new UpstreamError('UPSTREAM_SCHEMA');
    }
    // 이전 coverage 가 새 범위 앞에서 이어지면 시작을 확장 (35일 밖 과거 행은 보존되므로)
    let coverage = snap.coverage;
    if (coverage && prev?.coverageStartUtc != null && prev.coverageEndUtc != null && prev.coverageStartUtc < coverage.startUtc && prev.coverageEndUtc >= coverage.startUtc)
      coverage = { startUtc: prev.coverageStartUtc, endUtc: coverage.endUtc };
    const rowCount = ctx.db.transaction(() => {
      ctx.db
        .prepare(
          `DELETE FROM usage_buckets WHERE provider = ? AND source = 'official_api' AND stream = ? AND scope_key = ?
             AND bucket_start_utc >= ? AND bucket_start_utc < ?`,
        )
        .run(provider, stream, scopeKey, range.startUtc, range.endUtc);
      upsertUsageRows(ctx.db, snap.rows);
      const count = (
        ctx.db
          .prepare("SELECT COUNT(*) AS n FROM usage_buckets WHERE provider = ? AND source = 'official_api' AND stream = ? AND scope_key = ?")
          .get(provider, stream, scopeKey) as { n: number }
      ).n;
      const state: OfficialState = {
        v: 1,
        completeUntilUtc: snap.completeUntilUtc,
        rowCount: count,
        upstreamWatermarkUtc: snap.upstreamWatermarkUtc,
      };
      upsertCheckpoint(ctx.db, {
        ...key,
        ...base,
        status: 'ok',
        errorCode: null,
        lastAttemptUtc: nowUtc,
        lastSuccessUtc: nowUtc,
        coverageStartUtc: coverage?.startUtc ?? null,
        coverageEndUtc: coverage?.endUtc ?? null,
        stateJson: JSON.stringify(state),
      });
      return count;
    })();
    return {
      provider,
      source: 'official_api',
      stream,
      state: rowCount === 0 ? 'empty' : 'ready',
      lastAttemptUtc: nowUtc,
      lastSuccessUtc: nowUtc,
      coverage,
      error: null,
      writtenRows: snap.rows.length,
      skippedRecords: 0,
    };
  } catch (e) {
    const { code, retryAfterSec } = toCode(e);
    // 실패: 기존 행·coverage·마지막 성공 보존, 마지막 시도/오류만 갱신
    const failed: FullCheckpoint = {
      ...key,
      ...base,
      status: 'error',
      errorCode: code,
      lastAttemptUtc: nowUtc,
      lastSuccessUtc: prev?.lastSuccessUtc ?? null,
      coverageStartUtc: prev?.coverageStartUtc ?? null,
      coverageEndUtc: prev?.coverageEndUtc ?? null,
      stateJson: prev?.stateJson ?? JSON.stringify({ v: 1, completeUntilUtc: null, rowCount: 0, upstreamWatermarkUtc: null }),
    };
    upsertCheckpoint(ctx.db, failed);
    const coverage =
      failed.coverageStartUtc !== null && failed.coverageEndUtc !== null
        ? { startUtc: failed.coverageStartUtc, endUtc: failed.coverageEndUtc }
        : null;
    return {
      provider,
      source: 'official_api',
      stream,
      state: failed.lastSuccessUtc !== null ? 'stale' : 'error',
      lastAttemptUtc: nowUtc,
      lastSuccessUtc: failed.lastSuccessUtc,
      coverage,
      error: publicError(code, { provider, stream, retryAfterSec }),
      writtenRows: 0,
      skippedRecords: 0,
    };
  }
}

/** 공식 연결 검증: 최근 완결 1개 버킷 목록 쿼리. usage·watermark 에 영향 없음 (probe 체크포인트만 갱신) */
export async function probeOfficialStream(
  ctx: AppContext,
  adapter: OfficialAdapter,
  stream: OfficialStream,
  scopeKey: string,
  deps: OfficialRunDeps,
): Promise<{ result: 'available' | 'empty' | null; code: ErrorCode | null; retryAfterSec?: number }> {
  const nowUtc = Math.floor(ctx.nowMs() / 1000);
  let outcome: { result: 'available' | 'empty' | null; code: ErrorCode | null; retryAfterSec?: number };
  try {
    outcome = { result: await adapter.probe(stream, collectCtxFor(ctx, deps)), code: null };
  } catch (e) {
    const c = toCode(e);
    outcome = { result: null, code: c.code, retryAfterSec: c.retryAfterSec };
  }
  upsertCheckpoint(ctx.db, {
    provider: adapter.provider,
    source: 'official_api',
    stream,
    scopeKey,
    itemKey: probeItemKey({ provider: adapter.provider, source: 'official_api', stream }),
    status: outcome.code ? 'error' : 'ok',
    errorCode: outcome.code,
    lastAttemptUtc: nowUtc,
    lastSuccessUtc: outcome.code ? null : nowUtc,
    coverageStartUtc: null,
    coverageEndUtc: null,
    fileIdentity: null,
    offsetBytes: null,
    fileSizeBytes: null,
    mtimeNs: null,
    prefixSha256: null,
    parserVersion: null,
    stateJson: JSON.stringify({ v: 1, result: outcome.result }),
  });
  return outcome;
}
