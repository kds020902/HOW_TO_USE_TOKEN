import 'server-only';

import type { LiveSource, Provider, SourceStatus, SyncResponse, SyncResult } from '@/domain/types';
import type { AppContext } from '../context';
import { getAppSettings } from '../db/repository';
import { AppError, publicError } from '../errors';
import { tryAcquire } from './mutex';
import { demoStatuses, resolveLiveStreams } from './streams';

export type SyncRequest = { provider?: Provider; source?: LiveSource };

function matches(s: SourceStatus, req: SyncRequest): boolean {
  return (!req.provider || s.provider === req.provider) && (!req.source || s.source === req.source);
}

function toResult(s: SourceStatus): SyncResult {
  return {
    ...s,
    error:
      s.state === 'not_configured' ? publicError('NOT_CONFIGURED', { provider: s.provider, stream: s.stream }) : s.error,
    writtenRows: 0,
    skippedRecords: 0,
  };
}

/**
 * POST /api/sync 실행기. 프로세스 수준 mutex 를 획득하지 못하면 SYNC_IN_PROGRESS(409).
 * Phase 1: 구현된 수집기가 없으므로 모든 대상이 not_configured → status 'skipped'.
 * Demo 모드에서는 실동기화를 하지 않고 disabled_demo 결과로 'skipped'.
 */
export async function runSync(ctx: AppContext, req: SyncRequest): Promise<SyncResponse> {
  const release = tryAcquire();
  if (!release) throw new AppError('SYNC_IN_PROGRESS');
  try {
    const startedAtUtc = Math.floor(ctx.nowMs() / 1000);
    const settings = getAppSettings(ctx.db);
    const env = ctx.env();
    if (settings.demoEnabled) {
      const results = demoStatuses(env).filter((s) => matches(s, req)).map(toResult);
      return { status: 'skipped', startedAtUtc, finishedAtUtc: Math.floor(ctx.nowMs() / 1000), results };
    }
    const targets = resolveLiveStreams(ctx.db, env)
      .map((r) => r.status)
      .filter((s) => matches(s, req));
    const results = targets.map(toResult);
    const runnable = targets.filter((s) => s.state !== 'not_configured');
    // Phase 2/3 에서 runnable 스트림에 대해 수집기를 실행한다. Phase 1 에는 runnable 이 존재하지 않는다.
    const status: SyncResponse['status'] = runnable.length === 0 ? 'skipped' : 'ok';
    return { status, startedAtUtc, finishedAtUtc: Math.floor(ctx.nowMs() / 1000), results };
  } finally {
    release();
  }
}

/** POST /api/settings/test — 연결 검증. Phase 1 에서는 구현된 어댑터가 없어 not_configured 를 보고한다. */
export async function runConnectionTest(
  ctx: AppContext,
  req: { provider: Provider; source: LiveSource },
): Promise<{ statuses: SourceStatus[] }> {
  const release = tryAcquire();
  if (!release) throw new AppError('SYNC_IN_PROGRESS');
  try {
    const settings = getAppSettings(ctx.db);
    const env = ctx.env();
    const list = settings.demoEnabled
      ? demoStatuses(env)
      : resolveLiveStreams(ctx.db, env).map((r) => r.status);
    return {
      statuses: list
        .filter((s) => matches(s, req))
        .map((s) => ({
          ...s,
          error:
            s.state === 'not_configured'
              ? publicError('NOT_CONFIGURED', { provider: s.provider, stream: s.stream })
              : s.error,
        })),
    };
  } finally {
    release();
  }
}
