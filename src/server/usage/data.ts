import 'server-only';

import { isUsable, type AggRow, type StreamState } from '@/domain/aggregate';
import { DAY_SEC } from '@/domain/kst';
import type {
  Provider,
  QuotaMetric,
  QuotaPeriod,
  QuotaSourceScope,
  Range,
  RowSource,
  SourceFilter,
  SourceStatus,
} from '@/domain/types';
import { PROVIDERS } from '@/domain/types';
import type { AppContext } from '../context';
import { getAppSettings, loadQuotaLimits, quotaMapKey, selectUsageRows } from '../db/repository';
import { demoQuotaLimit, demoRows, demoStreams } from '../mock/demo';
import { demoStatuses, resolveLiveStreams } from '../sync/streams';

/** 하나의 요청에서 DTO 를 만들기 위한 읽기 스냅샷 (Live: DB / Demo: 메모리) */
export type UsageData = {
  demo: boolean;
  nowMs: number;
  streams: StreamState[];
  connections: SourceStatus[];
  /** bucket_start DESC, id DESC 정렬 */
  rows: AggRow[];
  limit(provider: Provider, scope: QuotaSourceScope, period: QuotaPeriod, metric: QuotaMetric): bigint | null;
};

/**
 * 같은 DB snapshot 에서 settings/checkpoint/rows/quota 를 읽고 tx 를 닫는다 (DTO 계산은 호출자가 외부에서).
 * `ranges` 와 겹칠 수 있는 행을 모두 읽는다 (UTC 일 비용 배분을 위해 하루 앞당겨 조회).
 */
export async function loadUsageData(ctx: AppContext, nowMs: number, ranges: readonly Range[]): Promise<UsageData> {
  const fromUtc = Math.max(0, Math.min(...ranges.map((r) => r.startUtc)) - DAY_SEC);
  const toUtc = Math.min(Math.max(...ranges.map((r) => r.endUtc)), Math.ceil(nowMs / 1000));
  return ctx.db.readSnapshot(async (tx): Promise<UsageData> => {
    const settings = await getAppSettings(tx);
    if (settings.demoEnabled) {
      return {
        demo: true,
        nowMs,
        streams: demoStreams(nowMs),
        connections: demoStatuses(ctx.env()),
        rows: demoRows(nowMs).filter((r) => r.bucketStartUtc >= fromUtc && r.bucketStartUtc < toUtc),
        limit: demoQuotaLimit,
      };
    }
    const resolved = await resolveLiveStreams(ctx, tx);
    const streams = resolved.map((r) => r.state);
    const usableSources = new Set<RowSource>(streams.filter(isUsable).map((s) => s.source));
    const usableProviders = PROVIDERS.filter((p) => streams.some((s) => s.provider === p && isUsable(s)));
    const rows =
      usableSources.size === 0
        ? []
        : await selectUsageRows(tx, { providers: usableProviders, sources: [...usableSources], fromUtc, toUtc });
    const limits = await loadQuotaLimits(tx);
    return {
      demo: false,
      nowMs,
      streams,
      connections: resolved.map((r) => r.status),
      rows,
      limit: (provider, sourceScope, period, metric) => limits.get(quotaMapKey({ provider, sourceScope, period, metric })) ?? null,
    };
  });
}

/** 소스 필터에 해당하는 스트림 (Demo 는 synthetic 스트림만) */
export function streamsFor(data: UsageData, provider: Provider | null, source: SourceFilter): StreamState[] {
  return data.streams.filter((s) => {
    if (provider !== null && s.provider !== provider) return false;
    if (data.demo) return s.source === 'mock';
    if (source === 'all') return s.source === 'official_api' || s.source === 'local_cli';
    return s.source === source;
  });
}

/** USD 목표에 쓰이는 비용 스트림 (공식 API 비용 / Demo 비용) */
export function usdStreamsFor(data: UsageData, provider: Provider): StreamState[] {
  return data.streams.filter(
    (s) => s.provider === provider && s.provides.cost && (data.demo ? s.source === 'mock' : s.source === 'official_api'),
  );
}

export function connectionsFor(data: UsageData, provider: Provider): SourceStatus[] {
  return data.connections.filter((c) => c.provider === provider);
}
