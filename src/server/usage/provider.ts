import 'server-only';

import {
  computeBreakdown,
  computeHourly,
  computeModelShares,
  computeWeekdays,
  isUsable,
  requestValue,
  rowsOfStreams,
  tokenRowsInWindow,
  tokenValue,
  type AggRow,
} from '@/domain/aggregate';
import { periodRange, quotaPeriodFor, readEnd } from '@/domain/kst';
import { microsToUsd } from '@/domain/money';
import type { Period, Provider, ProviderDto, ProviderRow, Range, SourceFilter } from '@/domain/types';
import { PERIODS, SOURCE_FILTERS, isProvider } from '@/domain/types';
import type { AppContext } from '../context';
import { AppError } from '../errors';
import { connectionsFor, loadUsageData, streamsFor } from './data';
import { costFor, goalsFor, weeklyBurnFor } from './dashboard';

export type ProviderQuery = { period: Period; source: SourceFilter; limit: number; cursor?: string };

type CursorTuple = [1, Provider, Period, SourceFilter, 0 | 1, number, number, string];

function toBase64Url(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64url');
}

export function encodeCursor(t: CursorTuple): string {
  return toBase64Url(JSON.stringify(t));
}

/** cursor 검증: 형식·제공사·기간·소스·모드·범위가 현재 요청과 같아야 한다 (아니면 400) */
export function decodeCursor(
  raw: string,
  expect: { provider: Provider; period: Period; source: SourceFilter; demo: boolean; rangeStart: number },
): { lastStart: number; lastId: string } {
  if (raw.length === 0 || raw.length > 512 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new AppError('INVALID_INPUT');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new AppError('INVALID_INPUT');
  }
  if (!Array.isArray(parsed) || parsed.length !== 8) throw new AppError('INVALID_INPUT');
  const [v, provider, period, source, demo, rangeStart, lastStart, lastId] = parsed as unknown[];
  const valid =
    v === 1 &&
    isProvider(provider) &&
    (PERIODS as readonly unknown[]).includes(period) &&
    (SOURCE_FILTERS as readonly unknown[]).includes(source) &&
    (demo === 0 || demo === 1) &&
    Number.isSafeInteger(rangeStart) &&
    Number.isSafeInteger(lastStart) &&
    typeof lastId === 'string' &&
    /^[0-9a-f]{64}$/.test(lastId);
  if (!valid) throw new AppError('INVALID_INPUT');
  if (
    provider !== expect.provider ||
    period !== expect.period ||
    source !== expect.source ||
    (demo === 1) !== expect.demo ||
    rangeStart !== expect.rangeStart
  )
    throw new AppError('INVALID_INPUT');
  return { lastStart: lastStart as number, lastId: lastId as string };
}

/** 기간·소스가 실제로 겹치는 원본 행 (UTC 일 비용은 원본 버킷이 겹치면 포함) */
function overlaps(r: AggRow, window: Range, end: number): boolean {
  if (r.bucketWidthSec === 0) return r.bucketStartUtc >= window.startUtc && r.bucketStartUtc < end;
  return r.bucketStartUtc < end && r.bucketStartUtc + r.bucketWidthSec > window.startUtc;
}

function toProviderRow(r: AggRow): ProviderRow {
  return {
    id: r.id,
    source: r.source,
    granularity: r.bucketWidthSec === 0 ? 'event' : r.bucketWidthSec === 3600 ? 'hour' : 'utc_day',
    startUtc: r.bucketStartUtc,
    model: r.model,
    metric: r.metric,
    tokens: r.metric === 'usage' ? r.tokensTotal : null,
    costUsd: r.metric === 'cost' && r.costUsdMicros !== null ? microsToUsd(r.costUsdMicros) : null,
    requests: r.metric === 'usage' ? r.requestCount : null,
    sessionRef: r.source === 'local_cli' && r.sessionKey ? r.sessionKey.slice(0, 12) : null,
  };
}

export async function getProviderDetail(ctx: AppContext, provider: Provider, query: ProviderQuery): Promise<ProviderDto> {
  const nowMs = ctx.nowMs();
  return (async (): Promise<ProviderDto> => {
    const window = periodRange(query.period, nowMs);
    const qPeriod = quotaPeriodFor(query.period);
    const quotaWindow = periodRange(qPeriod, nowMs);
    const week = periodRange('week', nowMs);
    const data = await loadUsageData(ctx, nowMs, [window, quotaWindow, week]);
    const source: SourceFilter = data.demo ? 'all' : query.source;
    const streams = streamsFor(data, provider, source);

    const tokens = tokenValue(data.rows, streams, window, nowMs);
    const requests = requestValue(data.rows, streams, window, nowMs);
    const tokenRows = tokenRowsInWindow(data.rows, streams, window, nowMs);

    // 최근 행 (bucket_start DESC, id DESC) — cursor 키셋 페이지
    const end = readEnd(window, nowMs);
    const rowStreams = source === 'local_cli' ? streams.filter((s) => !s.provides.cost) : streams;
    let candidates = rowsOfStreams(data.rows, rowStreams.filter(isUsable)).filter((r) => overlaps(r, window, end));
    if (query.cursor) {
      const c = decodeCursor(query.cursor, {
        provider,
        period: query.period,
        source,
        demo: data.demo,
        rangeStart: window.startUtc,
      });
      candidates = candidates.filter(
        (r) => r.bucketStartUtc < c.lastStart || (r.bucketStartUtc === c.lastStart && r.id < c.lastId),
      );
    }
    const page = candidates.slice(0, query.limit);
    const last = page[page.length - 1];
    const nextCursor =
      candidates.length > query.limit && last
        ? encodeCursor([1, provider, query.period, source, data.demo ? 1 : 0, window.startUtc, last.bucketStartUtc, last.id])
        : null;

    return {
      provider,
      filter: { period: query.period, source, demo: data.demo },
      window,
      tokens,
      // Gemini 는 비용 스트림이 없으므로 null 로 귀결된다
      cost: costFor(data, provider, source, window),
      goals: goalsFor(data, provider, source, qPeriod, quotaWindow),
      weeklyBurn: weeklyBurnFor(data, provider, source, week),
      connections: connectionsFor(data, provider),
      models: computeModelShares(tokenRows, tokens, requests),
      breakdown: computeBreakdown(tokenRows, tokens),
      hourly: computeHourly(tokenRows, tokens),
      weekdays: computeWeekdays(tokenRows, tokens),
      rows: page.map(toProviderRow),
      nextCursor,
    };
  })();
}
