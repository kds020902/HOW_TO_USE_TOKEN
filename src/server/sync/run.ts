import 'server-only';

import type { LiveSource, Provider, SourceStatus, SyncResponse, SyncResult } from '@/domain/types';
import type { AppContext } from '../context';
import { getAppSettings, upsertCheckpoint } from '../db/repository';
import { localScopeKey } from '../env';
import { AppError, publicError } from '../errors';
import { DEFAULT_SCAN_LIMITS } from '../adapters/local/scanner';
import { probeLocalRoot, syncLocalProvider, type LocalSyncOptions } from './local';
import { tryAcquire } from './mutex';
import { demoStatuses, probeItemKey, resolveLiveStreams } from './streams';

export type SyncRequest = { provider?: Provider; source?: LiveSource };

/** 전체 동기화 상한 5분 (SPEC 2.4) */
export const SYNC_TIMEOUT_MS = 5 * 60 * 1000;

function matches(s: SourceStatus, req: SyncRequest): boolean {
  return (!req.provider || s.provider === req.provider) && (!req.source || s.source === req.source);
}

function notConfiguredResult(s: SourceStatus): SyncResult {
  return {
    ...s,
    error:
      s.state === 'not_configured' ? publicError('NOT_CONFIGURED', { provider: s.provider, stream: s.stream }) : s.error,
    writtenRows: 0,
    skippedRecords: 0,
  };
}

function overallStatus(results: SyncResult[], ran: number): SyncResponse['status'] {
  if (ran === 0) return 'skipped';
  const executed = results.filter((r) => r.state !== 'not_configured' && r.state !== 'disabled_demo');
  const bad = executed.filter((r) => r.state === 'error' || r.state === 'stale');
  if (bad.length === executed.length) return 'failed';
  if (bad.length > 0 || executed.some((r) => r.state === 'partial')) return 'partial';
  return 'ok';
}

/**
 * POST /api/sync 실행기. 프로세스 수준 mutex 를 획득하지 못하면 SYNC_IN_PROGRESS(409).
 * - Phase 2: 활성화된 로컬 CLI 스트림을 제공사별로 격리해 수집 (sync 당 읽기 예산 공유)
 * - 공식 API 수집기는 Phase 3 → not_configured
 * - Demo 모드에서는 실동기화를 하지 않고 disabled_demo 결과로 'skipped'
 */
export async function runSync(
  ctx: AppContext,
  req: SyncRequest,
  signal?: AbortSignal,
  localOpts: LocalSyncOptions = {},
): Promise<SyncResponse> {
  const release = tryAcquire();
  if (!release) throw new AppError('SYNC_IN_PROGRESS');
  try {
    const startedAtUtc = Math.floor(ctx.nowMs() / 1000);
    const env = ctx.env();
    if (getAppSettings(ctx.db).demoEnabled) {
      const results = demoStatuses(env).filter((s) => matches(s, req)).map(notConfiguredResult);
      return { status: 'skipped', startedAtUtc, finishedAtUtc: Math.floor(ctx.nowMs() / 1000), results };
    }
    const timeout = AbortSignal.timeout(SYNC_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const budget = { remaining: localOpts.limits?.budgetBytes ?? DEFAULT_SCAN_LIMITS.budgetBytes };
    const results: SyncResult[] = [];
    let ran = 0;
    for (const { def, status } of resolveLiveStreams(ctx)) {
      if (!matches(status, req)) continue;
      if (status.state === 'not_configured') {
        results.push(notConfiguredResult(status));
        continue;
      }
      if (def.source === 'local_cli') {
        ran++;
        // 제공사별 격리: 한 제공사의 실패가 다른 제공사의 수집을 막지 않는다
        try {
          results.push(await syncLocalProvider(ctx, def.provider, budget, { ...localOpts, signal: combined }));
        } catch {
          results.push({ ...status, state: 'error', error: publicError('INTERNAL', { provider: def.provider, stream: def.stream }), writtenRows: 0, skippedRecords: 0 });
        }
        continue;
      }
      results.push(notConfiguredResult(status));
    }
    return { status: overallStatus(results, ran), startedAtUtc, finishedAtUtc: Math.floor(ctx.nowMs() / 1000), results };
  } finally {
    release();
  }
}

/**
 * POST /api/settings/test — 연결 검증.
 * 로컬: root 탐색 가능 여부만 확인하고 파일 usage 는 소비하지 않는다(결과는 probe 체크포인트에 별도 저장).
 * 공식: Phase 3 전까지 not_configured.
 */
export async function runConnectionTest(
  ctx: AppContext,
  req: { provider: Provider; source: LiveSource },
): Promise<{ statuses: SourceStatus[] }> {
  const release = tryAcquire();
  if (!release) throw new AppError('SYNC_IN_PROGRESS');
  try {
    const env = ctx.env();
    if (getAppSettings(ctx.db).demoEnabled) {
      return { statuses: demoStatuses(env).filter((s) => matches(s, req)) };
    }
    const nowSec = Math.floor(ctx.nowMs() / 1000);
    const statuses: SourceStatus[] = [];
    for (const { def, status } of resolveLiveStreams(ctx)) {
      if (!matches(status, req)) continue;
      if (def.source === 'local_cli') {
        const r = await probeLocalRoot(ctx, def.provider);
        upsertCheckpoint(ctx.db, {
          provider: def.provider,
          source: 'local_cli',
          stream: def.stream,
          scopeKey: localScopeKey(def.provider),
          itemKey: probeItemKey(def),
          status: r.ok ? 'ok' : 'error',
          errorCode: r.code,
          lastAttemptUtc: nowSec,
          lastSuccessUtc: r.ok ? nowSec : null,
          coverageStartUtc: null,
          coverageEndUtc: null,
          fileIdentity: null,
          offsetBytes: null,
          fileSizeBytes: null,
          mtimeNs: null,
          prefixSha256: null,
          parserVersion: null,
          stateJson: '{}',
        });
        statuses.push({
          provider: def.provider,
          source: 'local_cli',
          stream: def.stream,
          state: r.ok ? 'ready' : 'error',
          lastAttemptUtc: nowSec,
          lastSuccessUtc: r.ok ? nowSec : null,
          coverage: null,
          error: r.code ? publicError(r.code, { provider: def.provider, stream: def.stream }) : null,
        });
        continue;
      }
      statuses.push({
        ...status,
        error:
          status.state === 'not_configured'
            ? publicError('NOT_CONFIGURED', { provider: status.provider, stream: status.stream })
            : status.error,
      });
    }
    return { statuses };
  } finally {
    release();
  }
}
