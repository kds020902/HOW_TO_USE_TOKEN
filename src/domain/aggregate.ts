// 스트림 상태를 고려한 KPI / 목표 / burn / 비용 집계 — SPEC 2.2, 2.3, 2.6
// 순수 함수: DB·네트워크 의존 없음. Live(DB) 와 Demo(메모리) 서비스가 같은 함수를 사용한다.

import { sumAllocatedInRange } from './cost-allocation';
import { DAY_SEC, kstParts, readEnd } from './kst';
import { microsToUsd, toSafeNumber } from './money';
import { buildBurn, buildQuota } from './quota';
import type {
  Burn,
  Cost,
  CostBasis,
  CountBreakdown,
  Coverage,
  ModelShare,
  NormalizedRow,
  Provider,
  Quota,
  QuotaMetric,
  QuotaPeriod,
  Range,
  RowSource,
  SourceState,
  Value,
} from './types';
import { PROVIDERS } from './types';

/** 집계 관점의 스트림 상태 */
export type StreamState = {
  provider: Provider;
  source: RowSource;
  stream: string;
  scopeKey: string;
  provides: { tokens: boolean; cost: boolean; requests: boolean };
  /** 비용 스트림의 원천 단위 */
  costKind: 'hourly' | 'utc_daily' | null;
  /** 토큰 관측이 입력 일부뿐인지 (Gemini Developer 입력 quota) */
  inputOnly: boolean;
  /** 설정되어 활성화된 스트림인지 (미설정은 집계·coverage 에서 제외) */
  enabled: boolean;
  state: SourceState;
  /** 일관된 관측이 시작되는 시각. null 은 시간 하한 없음(로컬/데모) */
  coverageStartUtc: number | null;
  /** 관측 기준 시각 (배타). null 이면 아직 관측 없음 */
  asOfUtc: number | null;
  /** 확정 워터마크. null 은 시간 기준 확정 개념 없음(로컬/데모: 스캔 성공 여부로 판단) */
  completeUntilUtc: number | null;
  /** 파서 경고·부분 스캔 등 */
  partial: boolean;
};

const USABLE_STATES: readonly SourceState[] = ['ready', 'empty', 'partial', 'stale'];

export function isUsable(s: StreamState): boolean {
  return s.enabled && USABLE_STATES.includes(s.state) && s.asOfUtc !== null;
}

export function isFailed(s: StreamState): boolean {
  return s.enabled && (s.state === 'error' || s.state === 'stale');
}

function streamKey(s: { provider: string; source: string; stream: string; scopeKey: string }): string {
  return `${s.provider}|${s.source}|${s.stream}|${s.scopeKey}`;
}

export type AggRow = Pick<
  NormalizedRow,
  | 'id'
  | 'provider'
  | 'source'
  | 'stream'
  | 'scopeKey'
  | 'metric'
  | 'model'
  | 'bucketStartUtc'
  | 'bucketWidthSec'
  | 'tokenCoverage'
  | 'inputUncached'
  | 'inputCached'
  | 'inputCacheWrite'
  | 'outputVisible'
  | 'outputUnclassified'
  | 'reasoning'
  | 'tokensTotal'
  | 'requestCount'
  | 'costUsdMicros'
  | 'sessionKey'
>;

/** 사용 가능한 스트림에 속한 행만 남긴다 (다른 계정 scope·미설정 스트림 행 제외) */
export function rowsOfStreams<T extends AggRow>(rows: readonly T[], streams: readonly StreamState[]): T[] {
  const keys = new Set(streams.filter(isUsable).map(streamKey));
  return rows.filter((r) => keys.has(streamKey(r)));
}

function nowSecFloor(nowMs: number): number {
  return Math.floor(nowMs / 1000);
}

function minAsOf(streams: readonly StreamState[], nowMs: number): number | null {
  let a: number | null = null;
  for (const s of streams) {
    if (s.asOfUtc === null) return null;
    a = a === null ? s.asOfUtc : Math.min(a, s.asOfUtc);
  }
  return a === null ? null : Math.min(a, nowSecFloor(nowMs));
}

function sumSafe(values: Iterable<number>): number {
  let total = 0n;
  for (const v of values) total += BigInt(v);
  return toSafeNumber(total, 'tokens');
}

/** 스트림이 구간 [window.start, end) 을 완전히 덮는지 */
function coversWindow(s: StreamState, window: Range, end: number): boolean {
  if (s.partial || s.state === 'stale' || s.state === 'partial') return false;
  if (s.coverageStartUtc !== null && s.coverageStartUtc > window.startUtc) return false;
  if (s.completeUntilUtc !== null && s.completeUntilUtc < end) return false;
  return true;
}

/** 확인된 coverage 가 선택 구간 [window.start, end) 와 겹치는 스트림만 (SPEC_V2 2.8: 겹치지 않으면 null) */
function overlapping(streams: readonly StreamState[], window: Range, end: number): StreamState[] {
  return streams.filter(
    (s) => (s.coverageStartUtc === null || s.coverageStartUtc < end) && (s.asOfUtc === null || s.asOfUtc > window.startUtc || s.coverageStartUtc === null),
  );
}

function tokenStreams(streams: readonly StreamState[]): StreamState[] {
  return streams.filter((s) => s.enabled && s.provides.tokens);
}

function costStreams(streams: readonly StreamState[]): StreamState[] {
  return streams.filter((s) => s.enabled && s.provides.cost);
}

function usageRowsInRange(rows: readonly AggRow[], startUtc: number, endExclusive: number): AggRow[] {
  return rows.filter(
    (r) => r.metric === 'usage' && r.bucketStartUtc >= startUtc && r.bucketStartUtc < endExclusive,
  );
}

/** 토큰 KPI Value (관측 합 또는 null) */
export function tokenValue(
  rows: readonly AggRow[],
  streams: readonly StreamState[],
  window: Range,
  nowMs: number,
): Value {
  const relevant = tokenStreams(streams);
  const usable = relevant.filter(isUsable);
  if (usable.length === 0) return { value: null, coverage: 'unavailable', asOfUtc: null };
  const end = readEnd(window, nowMs);
  const live = overlapping(usable, window, end);
  if (live.length === 0) return { value: null, coverage: 'unavailable', asOfUtc: minAsOf(usable, nowMs) };
  const inRange = usageRowsInRange(rowsOfStreams(rows, live), window.startUtc, end).filter(
    (r) => r.tokensTotal !== null,
  );
  const value = sumSafe(inRange.map((r) => r.tokensTotal as number));
  const complete =
    live.length === relevant.length &&
    live.every((s) => !s.inputOnly && coversWindow(s, window, end)) &&
    inRange.every((r) => r.tokenCoverage === 'full');
  return { value, coverage: complete ? 'complete' : 'partial', asOfUtc: minAsOf(live, nowMs) };
}

/** 요청 수 Value */
export function requestValue(
  rows: readonly AggRow[],
  streams: readonly StreamState[],
  window: Range,
  nowMs: number,
): Value {
  const relevant = streams.filter((s) => s.enabled && s.provides.requests);
  const usable = relevant.filter(isUsable);
  if (usable.length === 0) return { value: null, coverage: 'unavailable', asOfUtc: null };
  const end = readEnd(window, nowMs);
  const live = overlapping(usable, window, end);
  if (live.length === 0) return { value: null, coverage: 'unavailable', asOfUtc: minAsOf(usable, nowMs) };
  const inRange = usageRowsInRange(rowsOfStreams(rows, live), window.startUtc, end).filter(
    (r) => r.requestCount !== null,
  );
  const complete = live.length === relevant.length && live.every((s) => coversWindow(s, window, end));
  return {
    value: sumSafe(inRange.map((r) => r.requestCount as number)),
    coverage: complete ? 'complete' : 'partial',
    asOfUtc: minAsOf(live, nowMs),
  };
}

/** 비용 합 (micros) — hourly 행은 시작 시각, UTC 일 행은 15/9 KST 배분 몫 */
function costMicrosIn(
  rows: readonly AggRow[],
  streams: readonly StreamState[],
  window: Range,
  endExclusive: number,
): bigint {
  let total = 0n;
  for (const s of streams) {
    const mine = rowsOfStreams(rows, [s]).filter((r) => r.metric === 'cost' && r.costUsdMicros !== null);
    if (s.costKind === 'utc_daily') {
      total += sumAllocatedInRange(
        mine.map((r) => ({ bucketStartUtc: r.bucketStartUtc, costUsdMicros: r.costUsdMicros as number })),
        window,
        endExclusive,
      );
    } else {
      for (const r of mine) {
        if (r.bucketStartUtc >= window.startUtc && r.bucketStartUtc < endExclusive)
          total += BigInt(r.costUsdMicros as number);
      }
    }
  }
  return total;
}

export function costValue(
  rows: readonly AggRow[],
  streams: readonly StreamState[],
  window: Range,
  nowMs: number,
  demo: boolean,
): Cost {
  const relevant = costStreams(streams);
  const usable = relevant.filter(isUsable);
  if (usable.length === 0)
    return { costUsd: null, coverage: 'unavailable', asOfUtc: null, basis: null, coveredProviders: [] };
  const end = readEnd(window, nowMs);
  if (overlapping(usable, window, end).length === 0)
    return { costUsd: null, coverage: 'unavailable', asOfUtc: minAsOf(usable, nowMs), basis: null, coveredProviders: [] };
  const micros = costMicrosIn(rows, usable, window, end);
  const complete = usable.length === relevant.length && usable.every((s) => coversWindow(s, window, end));
  const basis: CostBasis = demo
    ? 'demo'
    : usable.some((s) => s.costKind === 'utc_daily')
      ? 'estimated_utc_daily'
      : 'reported_hourly';
  const covered = PROVIDERS.filter((p) => usable.some((s) => s.provider === p));
  return {
    costUsd: microsToUsd(micros),
    coverage: complete ? 'complete' : 'partial',
    asOfUtc: minAsOf(usable, nowMs),
    basis,
    coveredProviders: covered,
  };
}

/**
 * 목표/burn 용 관측: 필요한 모든 연결 스트림이 실패 없이 유효하고 window 시작부터 덮을 때만
 * 공통 관측 종료 시각 A(최솟값, now 상한)와 [window.start, min(A, window.end)) 재집계 값을 반환한다.
 */
export function goalObservation(
  metric: QuotaMetric,
  rows: readonly AggRow[],
  streams: readonly StreamState[],
  window: Range,
  nowMs: number,
  opts: { forBurn?: boolean } = {},
): { used: bigint; asOfUtc: number } | null {
  const required = metric === 'tokens' ? tokenStreams(streams) : costStreams(streams);
  if (required.length === 0) return null;
  if (required.some((s) => isFailed(s) || !isUsable(s) || s.inputOnly)) return null;
  if (required.some((s) => s.coverageStartUtc !== null && s.coverageStartUtc > window.startUtc)) return null;
  // OpenAI UTC 일 비용 추정은 주간 burn-rate 에서 제외 (SPEC 2.3)
  if (opts.forBurn && required.some((s) => s.costKind === 'utc_daily')) return null;
  const A = minAsOf(required, nowMs);
  if (A === null || A <= window.startUtc) return null;
  const end = Math.min(A, window.endUtc);
  if (metric === 'tokens') {
    const inRange = usageRowsInRange(rowsOfStreams(rows, required), window.startUtc, end);
    let used = 0n;
    for (const r of inRange) if (r.tokensTotal !== null) used += BigInt(r.tokensTotal);
    return { used, asOfUtc: Math.min(A, window.endUtc) };
  }
  return { used: costMicrosIn(rows, required, window, end), asOfUtc: Math.min(A, window.endUtc) };
}

export function costBasisOf(streams: readonly StreamState[], demo: boolean): CostBasis {
  const cs = costStreams(streams);
  if (cs.length === 0) return null;
  if (demo) return 'demo';
  return cs.some((s) => s.costKind === 'utc_daily') ? 'estimated_utc_daily' : 'reported_hourly';
}

export function quotaFor(
  metric: QuotaMetric,
  period: QuotaPeriod,
  window: Range,
  limit: bigint | null,
  rows: readonly AggRow[],
  streams: readonly StreamState[],
  nowMs: number,
  demo: boolean,
): Quota {
  return buildQuota({
    metric,
    period,
    window,
    limit,
    costBasis: metric === 'usd' ? costBasisOf(streams, demo) : null,
    observation: limit === null ? null : goalObservation(metric, rows, streams, window, nowMs),
  });
}

export function burnFor(
  metric: QuotaMetric,
  weekWindow: Range,
  limit: bigint | null,
  rows: readonly AggRow[],
  streams: readonly StreamState[],
  nowMs: number,
): Burn {
  return buildBurn({
    metric,
    window: weekWindow,
    limit,
    observation:
      limit === null ? null : goalObservation(metric, rows, streams, weekWindow, nowMs, { forBurn: true }),
  });
}

// ---------------------------------------------------------------------------
// 제공사 상세: 모델 비중, 토큰 분해, 시간대/요일 패턴
// ---------------------------------------------------------------------------

/** 행의 전체 입력(캐시 write·Gemini tool 포함). 알 수 없으면 null */
export function rowInputTotal(r: AggRow): number | null {
  if (r.tokensTotal === null) return null;
  if (r.tokenCoverage === 'input_only') return r.tokensTotal;
  if (r.inputUncached !== null && r.inputCached !== null)
    return r.inputUncached + r.inputCached + (r.inputCacheWrite ?? 0);
  const detailInputsNull = r.inputUncached === null && r.inputCached === null && r.inputCacheWrite === null;
  // Vertex 등 입력 세부 미제공: tokens_total − 출력 으로 복원
  if (detailInputsNull && r.outputUnclassified !== null) return r.tokensTotal - r.outputUnclassified;
  if (detailInputsNull && r.outputVisible !== null && r.reasoning !== null)
    return r.tokensTotal - r.outputVisible - r.reasoning;
  return null;
}

function fieldValue(
  rows: readonly AggRow[],
  pick: (r: AggRow) => number | null,
  base: Value,
): Value {
  if (base.value === null) return { value: null, coverage: 'unavailable', asOfUtc: null };
  const known = rows.map(pick).filter((v): v is number => v !== null);
  if (known.length === 0) {
    return rows.length === 0 && base.value === 0
      ? { value: 0, coverage: base.coverage, asOfUtc: base.asOfUtc }
      : { value: null, coverage: 'unavailable', asOfUtc: base.asOfUtc };
  }
  const coverage: Coverage = known.length === rows.length && base.coverage === 'complete' ? 'complete' : 'partial';
  return { value: sumSafe(known), coverage, asOfUtc: base.asOfUtc };
}

export class DataIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DataIntegrityError';
  }
}

export function computeBreakdown(tokenRows: readonly AggRow[], tokens: Value): CountBreakdown {
  const rows = tokenRows.filter((r) => r.metric === 'usage' && r.tokensTotal !== null);
  const classified = (r: AggRow) =>
    (r.inputUncached ?? 0) +
    (r.inputCached ?? 0) +
    (r.inputCacheWrite ?? 0) +
    (r.outputVisible ?? 0) +
    (r.outputUnclassified ?? 0) +
    (r.reasoning ?? 0);
  for (const r of rows) {
    if ((r.tokensTotal as number) - classified(r) < 0) throw new DataIntegrityError('negative residual');
  }
  // 캐시 효율: cached 와 전체 입력이 모두 확인되는 동일 행 집합에서만 계산
  let num = 0n;
  let den = 0n;
  let any = false;
  for (const r of rows) {
    const input = rowInputTotal(r);
    if (r.inputCached === null || input === null) continue;
    any = true;
    num += BigInt(r.inputCached);
    den += BigInt(input);
  }
  return {
    inputTotal: fieldValue(rows, rowInputTotal, tokens),
    uncachedInput: fieldValue(rows, (r) => r.inputUncached, tokens),
    cachedInput: fieldValue(rows, (r) => r.inputCached, tokens),
    cacheWriteInput: fieldValue(rows, (r) => r.inputCacheWrite, tokens),
    visibleOutput: fieldValue(rows, (r) => r.outputVisible, tokens),
    unclassifiedOutput: fieldValue(rows, (r) => r.outputUnclassified, tokens),
    reasoning: fieldValue(rows, (r) => r.reasoning, tokens),
    unclassifiedTokens: fieldValue(rows, (r) => (r.tokensTotal as number) - classified(r), tokens),
    cacheEfficiencyPct: any && den > 0n ? (100 * Number(num)) / Number(den) : null,
  };
}

export function computeModelShares(
  tokenRows: readonly AggRow[],
  tokens: Value,
  requests: Value,
): ModelShare[] {
  const usage = tokenRows.filter((r) => r.metric === 'usage');
  const byModel = new Map<string, { tokens: bigint; hasTokens: boolean; requests: bigint; hasRequests: boolean }>();
  for (const r of usage) {
    const e = byModel.get(r.model) ?? { tokens: 0n, hasTokens: false, requests: 0n, hasRequests: false };
    if (r.tokensTotal !== null) {
      e.tokens += BigInt(r.tokensTotal);
      e.hasTokens = true;
    }
    if (r.requestCount !== null) {
      e.requests += BigInt(r.requestCount);
      e.hasRequests = true;
    }
    byModel.set(r.model, e);
  }
  const total = tokens.value;
  const list: ModelShare[] = [...byModel.entries()].map(([model, e]) => {
    const t = e.hasTokens ? toSafeNumber(e.tokens, 'tokens') : null;
    return {
      model,
      tokens: { value: t, coverage: e.hasTokens ? tokens.coverage : 'unavailable', asOfUtc: tokens.asOfUtc },
      requests: {
        value: e.hasRequests ? toSafeNumber(e.requests, 'requests') : null,
        coverage: e.hasRequests ? requests.coverage : 'unavailable',
        asOfUtc: requests.asOfUtc,
      },
      sharePct: t !== null && total !== null && total > 0 ? (100 * t) / total : null,
    };
  });
  // 토큰 내림차순, 동률은 모델 ID 오름차순, 양수 토큰 없는 모델은 마지막(같은 정렬)
  return list.sort((a, b) => {
    const at = a.tokens.value ?? 0;
    const bt = b.tokens.value ?? 0;
    const ap = at > 0 ? 1 : 0;
    const bp = bt > 0 ? 1 : 0;
    if (ap !== bp) return bp - ap;
    if (at !== bt) return bt - at;
    return a.model < b.model ? -1 : a.model > b.model ? 1 : 0;
  });
}

function bucketSeries(
  tokenRows: readonly AggRow[],
  tokens: Value,
  size: number,
  keyOf: (startUtc: number) => number,
): Value[] {
  const out: Value[] = [];
  const sums = new Array<bigint>(size).fill(0n);
  for (const r of tokenRows) {
    if (r.metric !== 'usage' || r.tokensTotal === null) continue;
    // UTC 일 단위 행은 시간대·요일 패턴에서 제외
    if (r.bucketWidthSec === DAY_SEC) continue;
    const idx = keyOf(r.bucketStartUtc);
    sums[idx] = (sums[idx] ?? 0n) + BigInt(r.tokensTotal);
  }
  for (let i = 0; i < size; i++) {
    out.push(
      tokens.value === null
        ? { value: null, coverage: 'unavailable', asOfUtc: null }
        : { value: toSafeNumber(sums[i] ?? 0n, 'tokens'), coverage: tokens.coverage, asOfUtc: tokens.asOfUtc },
    );
  }
  return out;
}

export function computeHourly(tokenRows: readonly AggRow[], tokens: Value): { hourKst: number; tokens: Value }[] {
  return bucketSeries(tokenRows, tokens, 24, (t) => kstParts(t).hour).map((v, hourKst) => ({ hourKst, tokens: v }));
}

export function computeWeekdays(
  tokenRows: readonly AggRow[],
  tokens: Value,
): { isoWeekday: number; tokens: Value }[] {
  return bucketSeries(tokenRows, tokens, 7, (t) => kstParts(t).isoWeekday - 1).map((v, i) => ({
    isoWeekday: i + 1,
    tokens: v,
  }));
}

/** 토큰 상세에 쓰일 행: 사용 가능한 토큰 스트림의 usage 행 중 구간 시작 시각 포함 */
export function tokenRowsInWindow(
  rows: readonly AggRow[],
  streams: readonly StreamState[],
  window: Range,
  nowMs: number,
): AggRow[] {
  const usable = tokenStreams(streams).filter(isUsable);
  return usageRowsInRange(rowsOfStreams(rows, usable), window.startUtc, readEnd(window, nowMs));
}
