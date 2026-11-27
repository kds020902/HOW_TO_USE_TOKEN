import 'server-only';

import type { StreamState } from '@/domain/aggregate';
import { DAY_SEC, HOUR_SEC, floorToHour, kstParts, startOfKstDay } from '@/domain/kst';
import type { NormalizedRow, Provider, QuotaMetric, QuotaPeriod, QuotaSourceScope } from '@/domain/types';
import { MODEL_UNATTRIBUTED, PROVIDERS } from '@/domain/types';
import { sha256Json } from '../hash';

// Demo 모드 synthetic 데이터 (SPEC 2.6). 요청 시계 기준 최근 35개 KST 날짜 + 오늘 경과 시간대의
// 시간 단위 mock 행을 메모리에서 결정론적으로 만든다. 실데이터 repository 에는 절대 기록하지 않는다.

export const DEMO_DAYS = 35;
export const DEMO_SCOPE_KEY = sha256Json([1, 'mock', 'demo-scope']);
export const DEMO_USAGE_STREAM = 'demo_usage';
export const DEMO_COST_STREAM = 'demo_cost';

type ModelSpec = { model: string; tokensPerHour: number; usdPerMTok: number };

const MODELS: Record<Provider, ModelSpec[]> = {
  gemini: [
    { model: 'gemini-demo-pro', tokensPerHour: 26_000, usdPerMTok: 0 },
    { model: 'gemini-demo-flash', tokensPerHour: 18_000, usdPerMTok: 0 },
  ],
  claude: [
    { model: 'claude-demo-sonnet', tokensPerHour: 38_000, usdPerMTok: 6 },
    { model: 'claude-demo-haiku', tokensPerHour: 16_000, usdPerMTok: 1.5 },
  ],
  gpt: [
    { model: 'gpt-demo-large', tokensPerHour: 24_000, usdPerMTok: 5 },
    { model: 'gpt-demo-mini', tokensPerHour: 20_000, usdPerMTok: 0.8 },
  ],
};

/** 고정 데모 목표 (토큰: all 범위, USD: official_api 범위) */
const DEMO_TOKEN_LIMITS: Record<Provider, Record<QuotaPeriod, number>> = {
  gemini: { day: 700_000, week: 4_000_000, month: 16_000_000 },
  claude: { day: 1_000_000, week: 6_000_000, month: 24_000_000 },
  gpt: { day: 800_000, week: 4_500_000, month: 18_000_000 },
};
const DEMO_USD_LIMITS_MICROS: Record<'claude' | 'gpt', Record<QuotaPeriod, number>> = {
  claude: { day: 5_000_000, week: 30_000_000, month: 120_000_000 },
  gpt: { day: 3_000_000, week: 18_000_000, month: 70_000_000 },
};

export function demoQuotaLimit(
  provider: Provider,
  scope: QuotaSourceScope,
  period: QuotaPeriod,
  metric: QuotaMetric,
): bigint | null {
  if (metric === 'tokens') return scope === 'all' ? BigInt(DEMO_TOKEN_LIMITS[provider][period]) : null;
  if (scope !== 'official_api' || provider === 'gemini') return null;
  return BigInt(DEMO_USD_LIMITS_MICROS[provider][period]);
}

/** KST 시간대별 활동 가중치 (업무 시간 피크) */
function hourFactor(hour: number): number {
  if (hour < 7) return 0.05;
  if (hour < 9) return 0.4;
  if (hour < 12) return 1.0;
  if (hour < 13) return 0.55;
  if (hour < 19) return 1.1;
  if (hour < 23) return 0.6;
  return 0.2;
}

function weekdayFactor(isoWeekday: number): number {
  return isoWeekday >= 6 ? 0.35 : 1;
}

/** sha256 hex 의 앞 8자리로 [0,1) 난수 */
function unit(hex: string, offset = 0): number {
  return parseInt(hex.slice(offset, offset + 8), 16) / 0x1_0000_0000;
}

function mockId(provider: Provider, metric: 'usage' | 'cost', start: number, width: number, model: string): string {
  return sha256Json([1, 'mock', provider, metric, start, width, model]);
}

function buildUsageRow(provider: Provider, spec: ModelSpec, start: number, observedAt: number): NormalizedRow | null {
  const id = mockId(provider, 'usage', start, HOUR_SEC, spec.model);
  const p = kstParts(start);
  const noise = 0.45 + unit(id) * 1.1;
  const total = Math.round(spec.tokensPerHour * hourFactor(p.hour) * weekdayFactor(p.isoWeekday) * noise);
  if (total < 200) return null; // 사용이 거의 없는 시간대는 행 없음
  const input = Math.round(total * (0.55 + unit(id, 8) * 0.2));
  const output = total - input;
  const cached = Math.round(input * (0.3 + unit(id, 16) * 0.45));
  const base: Omit<
    NormalizedRow,
    'inputUncached' | 'inputCached' | 'inputCacheWrite' | 'outputVisible' | 'outputUnclassified' | 'reasoning'
  > = {
    id,
    provider,
    source: 'mock',
    stream: DEMO_USAGE_STREAM,
    scopeKey: DEMO_SCOPE_KEY,
    metric: 'usage',
    model: spec.model,
    bucketStartUtc: start,
    bucketWidthSec: HOUR_SEC,
    tokenCoverage: 'full',
    tokensTotal: total,
    requestCount: Math.max(1, Math.round(total / 3_500)),
    costUsdMicros: null,
    sessionKey: null,
    observedAtUtc: observedAt,
  };
  if (provider === 'claude') {
    const write = Math.round(input * 0.06);
    return {
      ...base,
      inputUncached: input - cached - write,
      inputCached: cached,
      inputCacheWrite: write,
      outputVisible: null,
      outputUnclassified: output,
      reasoning: null,
    };
  }
  if (provider === 'gpt') {
    return {
      ...base,
      inputUncached: input - cached,
      inputCached: cached,
      inputCacheWrite: null,
      outputVisible: null,
      outputUnclassified: output,
      reasoning: null,
    };
  }
  const reasoning = Math.round(output * 0.35);
  return {
    ...base,
    inputUncached: input - cached,
    inputCached: cached,
    inputCacheWrite: null,
    outputVisible: output - reasoning,
    outputUnclassified: null,
    reasoning,
  };
}

function buildCostRow(provider: Provider, model: string, start: number, micros: number, observedAt: number): NormalizedRow {
  return {
    id: mockId(provider, 'cost', start, HOUR_SEC, model),
    provider,
    source: 'mock',
    stream: DEMO_COST_STREAM,
    scopeKey: DEMO_SCOPE_KEY,
    metric: 'cost',
    model,
    bucketStartUtc: start,
    bucketWidthSec: HOUR_SEC,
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
    observedAtUtc: observedAt,
  };
}

let cache: { key: number; rows: NormalizedRow[] } | null = null;

/** 데모 공통 관측 종료 시각: 요청 시각의 정시 내림 */
export function demoAsOf(nowMs: number): number {
  return floorToHour(Math.floor(nowMs / 1000));
}

/** 요청 시계 기준 데모 행 (bucket_start DESC, id DESC 정렬). 같은 시각 입력에 같은 행·ID 를 반환한다. */
export function demoRows(nowMs: number): NormalizedRow[] {
  const asOf = demoAsOf(nowMs);
  if (cache && cache.key === asOf) return cache.rows;
  const first = startOfKstDay(asOf) - (DEMO_DAYS - 1) * DAY_SEC;
  const rows: NormalizedRow[] = [];
  for (let t = first; t < asOf; t += HOUR_SEC) {
    for (const provider of PROVIDERS) {
      let costTotal = 0;
      for (const spec of MODELS[provider]) {
        const row = buildUsageRow(provider, spec, t, asOf);
        if (!row) continue;
        rows.push(row);
        if (spec.usdPerMTok > 0) {
          // tokens × (USD / 1M tokens) × 1,000,000 micros/USD = tokens × usdPerMTok micros
          const micros = Math.round((row.tokensTotal as number) * spec.usdPerMTok);
          if (provider === 'claude') rows.push(buildCostRow(provider, spec.model, t, micros, asOf));
          else costTotal += micros;
        }
      }
      // OpenAI 는 실제 API 처럼 모델 미배정 비용으로 보고
      if (provider === 'gpt' && costTotal > 0) rows.push(buildCostRow(provider, MODEL_UNATTRIBUTED, t, costTotal, asOf));
    }
  }
  rows.sort((a, b) => b.bucketStartUtc - a.bucketStartUtc || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  cache = { key: asOf, rows };
  return rows;
}

/** 데모 스트림 상태: 고정된 공통 관측 종료 시각으로 항상 재현 가능 */
export function demoStreams(nowMs: number): StreamState[] {
  const asOf = demoAsOf(nowMs);
  const out: StreamState[] = [];
  for (const provider of PROVIDERS) {
    out.push({
      provider,
      source: 'mock',
      stream: DEMO_USAGE_STREAM,
      scopeKey: DEMO_SCOPE_KEY,
      provides: { tokens: true, cost: false, requests: true },
      costKind: null,
      inputOnly: false,
      enabled: true,
      state: 'ready',
      coverageStartUtc: null,
      asOfUtc: asOf,
      completeUntilUtc: null,
      partial: false,
    });
    if (provider !== 'gemini') {
      out.push({
        provider,
        source: 'mock',
        stream: DEMO_COST_STREAM,
        scopeKey: DEMO_SCOPE_KEY,
        provides: { tokens: false, cost: true, requests: false },
        costKind: 'hourly',
        inputOnly: false,
        enabled: true,
        state: 'ready',
        coverageStartUtc: null,
        asOfUtc: asOf,
        completeUntilUtc: null,
        partial: false,
      });
    }
  }
  return out;
}
