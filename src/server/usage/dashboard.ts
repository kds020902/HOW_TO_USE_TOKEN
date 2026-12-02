import 'server-only';

import { burnFor, costValue, quotaFor, tokenValue } from '@/domain/aggregate';
import { DAY_SEC, kstDateToUtc, kstDatesInRange, periodRange, quotaPeriodFor } from '@/domain/kst';
import { combinedRemaining } from '@/domain/quota';
import type {
  Burn,
  Card,
  Cost,
  DashboardDto,
  DayPoint,
  Period,
  Provider,
  Quota,
  QuotaPeriod,
  Range,
  SourceFilter,
  Value,
} from '@/domain/types';
import { PROVIDERS } from '@/domain/types';
import type { AppContext } from '../context';
import { connectionsFor, loadUsageData, streamsFor, usdStreamsFor, type UsageData } from './data';

export type UsageQuery = { period: Period; source: SourceFilter };

export const NO_COST: Cost = { costUsd: null, coverage: 'unavailable', asOfUtc: null, basis: null, coveredProviders: [] };

/** 선택 기간 목표: 토큰 1개 + (local_cli 아님 & 지원 provider) USD 1개 */
export function goalsFor(
  data: UsageData,
  provider: Provider,
  source: SourceFilter,
  period: QuotaPeriod,
  window: Range,
): Quota[] {
  const goals: Quota[] = [
    quotaFor(
      'tokens',
      period,
      window,
      data.limit(provider, source, period, 'tokens'),
      data.rows,
      streamsFor(data, provider, source),
      data.nowMs,
      data.demo,
    ),
  ];
  if (source !== 'local_cli' && provider !== 'gemini') {
    goals.push(
      quotaFor(
        'usd',
        period,
        window,
        data.limit(provider, 'official_api', period, 'usd'),
        data.rows,
        usdStreamsFor(data, provider),
        data.nowMs,
        data.demo,
      ),
    );
  }
  return goals;
}

/** 주간 burn-rate: 기간 필터와 무관하게 week 목표 사용 */
export function weeklyBurnFor(data: UsageData, provider: Provider, source: SourceFilter, week: Range): Burn[] {
  const burns: Burn[] = [
    burnFor('tokens', week, data.limit(provider, source, 'week', 'tokens'), data.rows, streamsFor(data, provider, source), data.nowMs),
  ];
  if (source !== 'local_cli' && provider !== 'gemini') {
    burns.push(
      burnFor('usd', week, data.limit(provider, 'official_api', 'week', 'usd'), data.rows, usdStreamsFor(data, provider), data.nowMs),
    );
  }
  return burns;
}

export function costFor(data: UsageData, provider: Provider | null, source: SourceFilter, window: Range): Cost {
  if (source === 'local_cli' && !data.demo) return NO_COST;
  return costValue(data.rows, streamsFor(data, provider, source), window, data.nowMs, data.demo);
}

export async function getDashboard(ctx: AppContext, query: UsageQuery): Promise<DashboardDto> {
  const nowMs = ctx.nowMs(); // 요청당 한 번 고정
  return (async (): Promise<DashboardDto> => {
    const window = periodRange(query.period, nowMs);
    const qPeriod = quotaPeriodFor(query.period);
    const quotaWindow = periodRange(qPeriod, nowMs);
    const today = periodRange('today', nowMs);
    const week = periodRange('week', nowMs);
    const data = await loadUsageData(ctx, nowMs, [window, quotaWindow, today, week]);
    // Demo 에서는 하위 소스 필터를 all 로 정규화
    const source: SourceFilter = data.demo ? 'all' : query.source;

    const cards: Card[] = PROVIDERS.map((provider) => {
      const streams = streamsFor(data, provider, source);
      return {
        provider,
        today: tokenValue(data.rows, streams, today, nowMs),
        week: tokenValue(data.rows, streams, week, nowMs),
        goals: goalsFor(data, provider, source, qPeriod, quotaWindow),
        weeklyBurn: weeklyBurnFor(data, provider, source, week),
        connections: connectionsFor(data, provider),
      };
    });

    const history: DayPoint[] = kstDatesInRange(window, nowMs).map((dateKst) => {
      const start = kstDateToUtc(dateKst);
      const day: Range = { startUtc: start, endUtc: start + DAY_SEC };
      const byProvider = Object.fromEntries(
        PROVIDERS.map((p) => [p, tokenValue(data.rows, streamsFor(data, p, source), day, nowMs)]),
      ) as Record<Provider, Value>;
      return { dateKst, byProvider };
    });

    return {
      filter: { period: query.period, source, demo: data.demo },
      timezone: 'Asia/Seoul',
      window,
      quotaWindow,
      generatedAtUtc: Math.floor(nowMs / 1000),
      tokens: tokenValue(data.rows, streamsFor(data, null, source), window, nowMs),
      cost: costFor(data, null, source, window),
      combinedRemaining: combinedRemaining(
        cards.map((c) => ({ provider: c.provider, quota: c.goals.find((g) => g.metric === 'tokens') as Quota })),
      ),
      cards,
      history,
    };
  })();
}
