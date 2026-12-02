import 'server-only';

import type { LiveSource, LocalStream, OfficialStream, Provider, SourceStatus, SyncResponse, SyncResult } from '@/domain/types';
import { DEFAULT_SCAN_LIMITS } from '../adapters/local/scanner';
import { createOfficialAdapter, type OfficialAdapter } from '../adapters/official';
import { OFFICIAL_LIMITS } from '../adapters/official/http';
import type { AppContext } from '../context';
import { getAppSettings, upsertCheckpoint } from '../db/repository';
import { localScopeKey } from '../env';
import { AppError, publicError } from '../errors';
import { acquireLease, releaseLease, type Lease } from './lease';
import { probeLocalStream, syncLocalStream, type LocalSyncOptions } from './local';
import { tryAcquire } from './mutex';
import { probeOfficialStream, syncOfficialStream, type OfficialRunDeps } from './official';
import { demoStatuses, probeItemKey, resolveLiveStreams } from './streams';

export type SyncRequest = { provider?: Provider; source?: LiveSource };

/** Local 전체 동기화 상한 5분 (SPEC 2.4) */
export const SYNC_TIMEOUT_MS = 5 * 60 * 1000;
/** Cloud 내부 동기화 최대 225초, 제공사당 최대 65초 (SPEC_V2 2.2, route maxDuration=300) */
export const CLOUD_SYNC_TIMEOUT_MS = 225_000;
export const CLOUD_PROVIDER_BUDGET_MS = 65_000;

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
  if (executed.length === 0) return 'skipped';
  if (bad.length === executed.length) return 'failed';
  if (bad.length > 0 || executed.some((r) => r.state === 'partial')) return 'partial';
  return 'ok';
}

/** 실행 소유권: Local 은 프로세스 mutex, Cloud 는 DB 분산 lease */
async function acquireRun(ctx: AppContext): Promise<{ release: () => Promise<void>; lease?: Lease }> {
  if (ctx.env().deployment.mode === 'cloud') {
    const lease = await acquireLease(ctx);
    if (!lease) throw new AppError('SYNC_IN_PROGRESS');
    return { lease, release: () => releaseLease(ctx, lease).catch(() => undefined) };
  }
  const release = tryAcquire();
  if (!release) throw new AppError('SYNC_IN_PROGRESS');
  return { release: async () => release() };
}

/**
 * POST /api/sync 실행기.
 * - Local: 활성 로컬 스트림(스트림 단위)과 설정된 공식 스트림을 수집. Demo 표시 모드에서는 실동기화를 하지 않음
 * - Cloud: 공식 스트림만 수집 (로컬 파일 스캔 없음, local_cli 지정은 MODE_UNSUPPORTED). 표시 모드(Demo)와 독립
 */
export async function runSync(
  ctx: AppContext,
  req: SyncRequest,
  signal?: AbortSignal,
  localOpts: LocalSyncOptions = {},
  officialHooks: Pick<OfficialRunDeps, 'beforePublishCommit'> = {},
): Promise<SyncResponse> {
  const env = ctx.env();
  const cloud = env.deployment.mode === 'cloud';
  if (cloud && req.source === 'local_cli') throw new AppError('MODE_UNSUPPORTED');
  const run = await acquireRun(ctx);
  try {
    const startedAtUtc = Math.floor(ctx.nowMs() / 1000);
    if (!cloud && (await getAppSettings(ctx.db)).demoEnabled) {
      const results = demoStatuses(env).filter((s) => matches(s, req)).map(notConfiguredResult);
      return { status: 'skipped', startedAtUtc, finishedAtUtc: Math.floor(ctx.nowMs() / 1000), results };
    }
    const timeout = AbortSignal.timeout(cloud ? CLOUD_SYNC_TIMEOUT_MS : SYNC_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const budget = { remaining: localOpts.limits?.budgetBytes ?? DEFAULT_SCAN_LIMITS.budgetBytes };
    const clock = ctx.clock ?? (() => Date.now());
    const providerBudget = cloud ? CLOUD_PROVIDER_BUDGET_MS : OFFICIAL_LIMITS.providerBudgetMs;
    const results: SyncResult[] = [];
    let ran = 0;
    const providerRun = new Map<Provider, { adapter: OfficialAdapter | null; deps: OfficialRunDeps }>();
    for (const { def, status, state } of await resolveLiveStreams(ctx)) {
      if (!matches(status, req)) continue;
      if (def.source === 'local_cli') {
        if (cloud) continue; // Cloud 는 로컬 파일을 스캔하지 않는다
        ran++;
        // 스트림별 격리: 한 스트림의 실패가 다른 스트림의 수집을 막지 않는다
        try {
          results.push(await syncLocalStream(ctx, def.stream as LocalStream, budget, { ...localOpts, signal: combined }));
        } catch {
          results.push({ ...status, state: 'error', error: publicError('INTERNAL', { provider: def.provider, stream: def.stream }), writtenRows: 0, skippedRecords: 0 });
        }
        continue;
      }
      if (status.state === 'not_configured') {
        results.push(notConfiguredResult(status));
        continue;
      }
      // 제공사별 예산 (여러 스트림 공유), 한 스트림 실패가 다른 스트림 성공을 막지 않음
      let pr = providerRun.get(def.provider);
      if (!pr) {
        pr = {
          adapter: createOfficialAdapter(def.provider, env),
          deps: {
            signal: AbortSignal.any([combined, AbortSignal.timeout(providerBudget)]),
            deadlineMs: clock() + providerBudget,
            lease: run.lease,
            ...officialHooks,
          },
        };
        providerRun.set(def.provider, pr);
      }
      if (!pr.adapter) {
        results.push(notConfiguredResult({ ...status, state: 'not_configured' }));
        continue;
      }
      ran++;
      results.push(await syncOfficialStream(ctx, pr.adapter, def.stream as OfficialStream, state.scopeKey, pr.deps));
    }
    return { status: overallStatus(results, ran), startedAtUtc, finishedAtUtc: Math.floor(ctx.nowMs() / 1000), results };
  } finally {
    await run.release();
  }
}

/**
 * POST /api/settings/test — 연결 검증.
 * 로컬: root 탐색 가능 여부와 스트림별 대상 파일 발견만 확인 (usage 미소비, probe 체크포인트에 별도 저장). Cloud 는 MODE_UNSUPPORTED
 * 공식: 최근 완결 1개 버킷을 목록 쿼리로 검증 (usage·watermark 영향 없음).
 */
export async function runConnectionTest(
  ctx: AppContext,
  req: { provider: Provider; source: LiveSource },
): Promise<{ statuses: SourceStatus[] }> {
  const env = ctx.env();
  const cloud = env.deployment.mode === 'cloud';
  if (cloud && req.source === 'local_cli') throw new AppError('MODE_UNSUPPORTED');
  const run = await acquireRun(ctx);
  try {
    if (!cloud && (await getAppSettings(ctx.db)).demoEnabled) {
      return { statuses: demoStatuses(env).filter((s) => matches(s, req)) };
    }
    const nowSec = Math.floor(ctx.nowMs() / 1000);
    const clock = ctx.clock ?? (() => Date.now());
    const statuses: SourceStatus[] = [];
    for (const { def, status, state } of await resolveLiveStreams(ctx)) {
      if (!matches(status, req)) continue;
      if (def.source === 'local_cli') {
        const r = await probeLocalStream(ctx, def.stream as LocalStream);
        await ctx.db.writeTx((tx) =>
          upsertCheckpoint(tx, {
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
            stateJson: JSON.stringify({ v: 1, result: r.ok ? (r.found > 0 ? 'available' : 'empty') : null }),
          }),
        );
        statuses.push({
          provider: def.provider,
          source: 'local_cli',
          stream: def.stream,
          state: r.ok ? (r.found > 0 ? 'ready' : 'empty') : 'error',
          lastAttemptUtc: nowSec,
          lastSuccessUtc: r.ok ? nowSec : null,
          coverage: null,
          error: r.code ? publicError(r.code, { provider: def.provider, stream: def.stream }) : null,
        });
        continue;
      }
      const adapter = status.state === 'not_configured' ? null : createOfficialAdapter(def.provider, env);
      if (!adapter) {
        statuses.push({ ...status, state: 'not_configured', error: publicError('NOT_CONFIGURED', { provider: status.provider, stream: status.stream }) });
        continue;
      }
      const budgetMs = cloud ? CLOUD_PROVIDER_BUDGET_MS : OFFICIAL_LIMITS.providerBudgetMs;
      const r = await probeOfficialStream(ctx, adapter, def.stream as OfficialStream, state.scopeKey, {
        signal: AbortSignal.timeout(budgetMs),
        deadlineMs: clock() + budgetMs,
      });
      statuses.push({
        provider: def.provider,
        source: 'official_api',
        stream: def.stream,
        state: r.code ? 'error' : r.result === 'empty' ? 'empty' : 'ready',
        lastAttemptUtc: nowSec,
        lastSuccessUtc: r.code ? null : nowSec,
        coverage: null,
        error: r.code ? publicError(r.code, { provider: def.provider, stream: def.stream, retryAfterSec: r.retryAfterSec }) : null,
      });
    }
    return { statuses };
  } finally {
    await run.release();
  }
}
