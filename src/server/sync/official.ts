import 'server-only';

import { randomUUID } from 'node:crypto';
import { DAY_SEC, floorToHour, floorToUtcDay, startOfKstDay } from '@/domain/kst';
import type { ErrorCode, NormalizedRow, OfficialStream, Provider, Range, SyncResult } from '@/domain/types';
import { anthropicRangeStart } from '../adapters/official/anthropic';
import { UpstreamError, type CollectCtx } from '../adapters/official/http';
import type { OfficialAdapter } from '../adapters/official';
import { dbNowSec, type AppContext } from '../context';
import type { Executor } from '../db/connection';
import {
  SET_BATCH,
  countStreamRows,
  getCheckpoint,
  upsertCheckpoint,
  upsertUsageRows,
  usageInsertSelect,
  type CheckpointKey,
  type FullCheckpoint,
} from '../db/repository';
import { publicError } from '../errors';
import { LeaseLostError, assertLease, type Lease } from './lease';
import { probeItemKey, streamItemKey } from './streams';

// 공식 API 동기화 (SPEC 2.3 / 2.4 + SPEC_V2 2.2 / 2.8)
// - 범위: KST 오늘-35일 00:00 ~ floorToBucket(now). OpenAI 비용은 UTC 자정으로 내리고, Anthropic 은 조회 가능 최솟값 적용
// - 검증된 전체 스냅샷만 반영. Local: 한 write tx 에서 [start,end) 삭제 + 삽입 + 체크포인트
//   Cloud: staged_usage 에 200행씩 적재 → 같은 publish tx 에서 fence 재검사 → 삭제 → INSERT…SELECT → 체크포인트
// - 실패한 스트림은 기존 행·coverage 보존, 마지막 시도/오류만 갱신 (Cloud 는 lease 소유권이 있을 때만)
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
  /** Cloud: 분산 lease (모든 쓰기 tx 에서 소유권 검사) */
  lease?: Lease;
  /** 테스트 seam: publish tx 안에서 커밋 직전 호출 (throw 하면 rollback) */
  beforePublishCommit?: () => void;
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
    serviceAccountJson: ctx.env().gcp.serviceAccountJson,
  };
}

function toCode(e: unknown): { code: ErrorCode; retryAfterSec?: number } {
  if (e instanceof UpstreamError) return { code: e.code, retryAfterSec: e.retryAfterSec };
  if (e instanceof LeaseLostError) return { code: 'SYNC_IN_PROGRESS' };
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code.startsWith('SQLITE_BUSY')) return { code: 'DB_BUSY' };
  return { code: 'INTERNAL' };
}

const EMPTY_FILE_FIELDS = {
  fileIdentity: null,
  offsetBytes: null,
  fileSizeBytes: null,
  mtimeNs: null,
  prefixSha256: null,
  parserVersion: null,
} as const;

const deleteRangeSql = `DELETE FROM usage_buckets WHERE provider = ? AND source = 'official_api' AND stream = ? AND scope_key = ?
  AND bucket_start_utc >= ? AND bucket_start_utc < ?`;

function successCheckpoint(key: CheckpointKey, nowUtc: number, coverage: Range | null, state: OfficialState): FullCheckpoint {
  return {
    ...key,
    ...EMPTY_FILE_FIELDS,
    status: 'ok',
    errorCode: null,
    lastAttemptUtc: nowUtc,
    lastSuccessUtc: nowUtc,
    coverageStartUtc: coverage?.startUtc ?? null,
    coverageEndUtc: coverage?.endUtc ?? null,
    stateJson: JSON.stringify(state),
  };
}

/** Cloud: staged_usage 에 파트별로 적재한 뒤 publish tx 에서 원자 교체. 실패 시 공개 행은 기존 버전 유지 */
async function publishViaStaging(
  ctx: AppContext,
  lease: Lease,
  key: CheckpointKey,
  replace: Range,
  rows: readonly NormalizedRow[],
  buildCheckpoint: (rowCount: number) => FullCheckpoint,
  beforeCommit?: () => void,
): Promise<number> {
  const stageId = randomUUID();
  const parts: NormalizedRow[][] = [];
  for (let i = 0; i < rows.length; i += SET_BATCH) parts.push(rows.slice(i, i + SET_BATCH));
  await ctx.db.writeTx(async (tx) => {
    await assertLease(ctx, tx, lease);
    await tx.run(
      `INSERT INTO staged_usage_jobs(stage_id, kind, writer_id, provider, stream, scope_key, session_key,
         range_start_utc, range_end_utc, expected_rows, expected_parts, next_part, actual_rows, state, touched_at_utc)
       VALUES (?, 'official', ?, ?, ?, ?, NULL, ?, ?, ?, ?, 0, 0, 'active', ?)`,
      [stageId, lease.owner, key.provider, key.stream, key.scopeKey, replace.startUtc, replace.endUtc, rows.length, parts.length, await dbNowSec(ctx, tx)],
    );
  });
  try {
    for (const [index, part] of parts.entries()) {
      await ctx.db.writeTx(async (tx) => {
        await assertLease(ctx, tx, lease);
        await tx.run(
          `INSERT INTO staged_usage_rows(stage_id, row_id, row_json)
           SELECT ?, json_extract(value, '$.id'), value FROM json_each(?)`,
          [stageId, JSON.stringify(part.map((r) => ({ ...r, eventVersion: null })))],
        );
        const upd = await tx.run(
          `UPDATE staged_usage_jobs SET next_part = next_part + 1, actual_rows = actual_rows + ?, touched_at_utc = ?
            WHERE stage_id = ? AND state = 'active' AND next_part = ?`,
          [part.length, await dbNowSec(ctx, tx), stageId, index],
        );
        if (upd.changes !== 1) throw new UpstreamError('UPSTREAM_SCHEMA');
      });
    }
    return await ctx.db.writeTx(async (tx) => {
      await assertLease(ctx, tx, lease); // fence 재검사
      const job = await tx.get(
        `SELECT expected_rows, expected_parts, next_part, actual_rows, state,
                (SELECT COUNT(*) FROM staged_usage_rows WHERE stage_id = ?) AS staged
           FROM staged_usage_jobs WHERE stage_id = ?`,
        [stageId, stageId],
      );
      if (
        !job ||
        job.state !== 'active' ||
        job.next_part !== job.expected_parts ||
        job.actual_rows !== job.expected_rows ||
        job.staged !== job.expected_rows
      )
        throw new UpstreamError('UPSTREAM_SCHEMA');
      await tx.run(deleteRangeSql, [key.provider, key.stream, key.scopeKey, replace.startUtc, replace.endUtc]);
      await tx.run(usageInsertSelect('row_json', 'staged_usage_rows WHERE stage_id = ?'), [stageId]);
      const count = await countStreamRows(tx, key.provider, 'official_api', key.stream, key.scopeKey);
      await upsertCheckpoint(tx, buildCheckpoint(count));
      await tx.run("UPDATE staged_usage_jobs SET state = 'published' WHERE stage_id = ?", [stageId]);
      beforeCommit?.();
      return count;
    });
  } catch (e) {
    // 미완료 stage 폐기 (공개 행은 그대로)
    await ctx.db
      .writeTx((tx) => tx.run("UPDATE staged_usage_jobs SET state = 'aborted' WHERE stage_id = ? AND state = 'active'", [stageId]))
      .catch(() => undefined);
    throw e;
  } finally {
    // 완료·폐기된 stage 행 정리는 공개 행 교체와 분리
    await ctx.db.run('DELETE FROM staged_usage_rows WHERE stage_id = ?', [stageId]).catch(() => undefined);
  }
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
  const prev = await getCheckpoint(ctx.db, key);
  const range = planOfficialRange(stream, nowUtc);

  if (range.endUtc <= range.startUtc) {
    return { provider, source: 'official_api', stream, state: 'empty', lastAttemptUtc: nowUtc, lastSuccessUtc: prev?.lastSuccessUtc ?? null, coverage: null, error: null, writtenRows: 0, skippedRecords: 0 };
  }

  try {
    const snap = await adapter.collect(stream, range, collectCtxFor(ctx, deps));
    // Anthropic 부분 null watermark: 확인된 유효 watermark 까지만 교체
    const replace = snap.replaceRange ?? range;
    for (const r of snap.rows) {
      if (r.bucketStartUtc < replace.startUtc || r.bucketStartUtc >= replace.endUtc || r.scopeKey !== scopeKey || r.stream !== stream)
        throw new UpstreamError('UPSTREAM_SCHEMA');
    }
    // 이전 coverage 가 새 범위 앞에서 이어지면 시작을 확장 (35일 밖 과거 행은 보존되므로)
    let coverage = snap.coverage;
    if (coverage && prev?.coverageStartUtc != null && prev.coverageEndUtc != null && prev.coverageStartUtc < coverage.startUtc && prev.coverageEndUtc >= coverage.startUtc)
      coverage = { startUtc: prev.coverageStartUtc, endUtc: coverage.endUtc };
    const buildCheckpoint = (count: number) =>
      successCheckpoint(key, nowUtc, coverage, { v: 1, completeUntilUtc: snap.completeUntilUtc, rowCount: count, upstreamWatermarkUtc: snap.upstreamWatermarkUtc });
    let rowCount: number;
    if (deps.lease) {
      rowCount = await publishViaStaging(ctx, deps.lease, key, replace, snap.rows, buildCheckpoint, deps.beforePublishCommit);
    } else {
      rowCount = await ctx.db.writeTx(async (tx: Executor) => {
        await tx.run(deleteRangeSql, [provider, stream, scopeKey, replace.startUtc, replace.endUtc]);
        await upsertUsageRows(tx, snap.rows);
        const count = await countStreamRows(tx, provider, 'official_api', stream, scopeKey);
        await upsertCheckpoint(tx, buildCheckpoint(count));
        deps.beforePublishCommit?.();
        return count;
      });
    }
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
      ...EMPTY_FILE_FIELDS,
      status: 'error',
      errorCode: code,
      lastAttemptUtc: nowUtc,
      lastSuccessUtc: prev?.lastSuccessUtc ?? null,
      coverageStartUtc: prev?.coverageStartUtc ?? null,
      coverageEndUtc: prev?.coverageEndUtc ?? null,
      stateJson: prev?.stateJson ?? JSON.stringify({ v: 1, completeUntilUtc: null, rowCount: 0, upstreamWatermarkUtc: null }),
    };
    if (!(e instanceof LeaseLostError)) {
      // 소유권을 잃은 인스턴스는 기록을 중단한다
      await ctx.db
        .writeTx(async (tx) => {
          if (deps.lease) await assertLease(ctx, tx, deps.lease);
          await upsertCheckpoint(tx, failed);
        })
        .catch(() => undefined);
    }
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
  await ctx.db.writeTx((tx) =>
    upsertCheckpoint(tx, {
      provider: adapter.provider,
      source: 'official_api',
      stream,
      scopeKey,
      itemKey: probeItemKey({ provider: adapter.provider, source: 'official_api', stream }),
      ...EMPTY_FILE_FIELDS,
      status: outcome.code ? 'error' : 'ok',
      errorCode: outcome.code,
      lastAttemptUtc: nowUtc,
      lastSuccessUtc: outcome.code ? null : nowUtc,
      coverageStartUtc: null,
      coverageEndUtc: null,
      stateJson: JSON.stringify({ v: 1, result: outcome.result }),
    }),
  );
  return outcome;
}
