// 잔여 목표 · 주간 burn-rate 의 순수 수학 — SPEC 2.2
// 금액(USD)은 micros BigInt, 토큰은 안전 정수로 계산한다.

import { WEEK_SEC, DAY_SEC } from './kst';
import { divRoundHalfAway, microsToUsd, toSafeNumber } from './money';
import type { Burn, CostBasis, Provider, Quota, QuotaMetric, QuotaPeriod, Range } from './types';

export const MIN_BURN_ELAPSED_SEC = 21600; // 6시간

export type QuotaMath = {
  used: bigint;
  remaining: bigint;
  usedPct: number;
  remainingPct: number;
  exceeded: boolean;
};

export function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

/** U(관측 사용량, 음수 조정은 0으로 절사) 와 L(>0) 로 잔여 계산 */
export function quotaMath(usedRaw: bigint, limit: bigint): QuotaMath {
  if (limit <= 0n) throw new Error('limit must be positive');
  const used = usedRaw < 0n ? 0n : usedRaw; // 목표 비교의 U 에만 max(0, net) 적용
  const usedPct = (100 * Number(used)) / Number(limit);
  return {
    used,
    remaining: limit - used > 0n ? limit - used : 0n,
    usedPct,
    remainingPct: clamp(100 - usedPct, 0, 100),
    exceeded: used > limit,
  };
}

export function formatAmount(metric: QuotaMetric, v: bigint): number | string {
  return metric === 'usd' ? microsToUsd(v) : toSafeNumber(v, 'quota');
}

export type QuotaInput = {
  metric: QuotaMetric;
  period: QuotaPeriod;
  window: Range;
  limit: bigint | null;
  costBasis: CostBasis;
  /** null 이면 관측이 불충분(insufficient_data) */
  observation: { used: bigint; asOfUtc: number } | null;
};

export function buildQuota(input: QuotaInput): Quota {
  const base: Quota = {
    metric: input.metric,
    period: input.period,
    window: input.window,
    asOfUtc: null,
    limit: input.limit === null ? null : formatAmount(input.metric, input.limit),
    used: null,
    remaining: null,
    usedPct: null,
    remainingPct: null,
    status: 'no_limit',
    costBasis: input.metric === 'usd' ? input.costBasis : null,
  };
  if (input.limit === null) return base;
  if (input.observation === null) return { ...base, status: 'insufficient_data' };
  const m = quotaMath(input.observation.used, input.limit);
  return {
    ...base,
    asOfUtc: input.observation.asOfUtc,
    used: formatAmount(input.metric, m.used),
    remaining: formatAmount(input.metric, m.remaining),
    usedPct: m.usedPct,
    remainingPct: m.remainingPct,
    status: m.exceeded ? 'exceeded' : 'within_limit',
  };
}

export type BurnInput = {
  metric: QuotaMetric;
  window: Range; // 달력 주 [weekStart, weekStart+7d)
  limit: bigint | null;
  /** [weekStart, A) 에서 재집계한 사용량과 공통 관측 종료 시각 A. null 이면 자료 부족 */
  observation: { used: bigint; asOfUtc: number } | null;
};

export function buildBurn(input: BurnInput): Burn {
  const base: Burn = {
    metric: input.metric,
    status: 'no_limit',
    window: input.window,
    asOfUtc: null,
    perDay: null,
    projected: null,
    projectedPct: null,
    pace: null,
  };
  if (input.limit === null) return base;
  if (input.observation === null) return { ...base, status: 'insufficient_data' };
  const { asOfUtc } = input.observation;
  const elapsed = asOfUtc - input.window.startUtc;
  const used = input.observation.used < 0n ? 0n : input.observation.used;
  const L = input.limit;
  // 유효 관측이 이미 주 목표를 초과했으면 즉시 초과 (예측값 자체는 6시간 이후부터)
  if (elapsed < MIN_BURN_ELAPSED_SEC) return { ...base, status: used > L ? 'exceeded' : 'insufficient_data', asOfUtc };
  const E = BigInt(elapsed);
  let perDay: number | string;
  let projected: number | string;
  let projectedNum: number;
  if (input.metric === 'usd') {
    const projectedMicros = divRoundHalfAway(used * BigInt(WEEK_SEC), E);
    perDay = microsToUsd(divRoundHalfAway(used * BigInt(DAY_SEC), E));
    projected = microsToUsd(projectedMicros);
    projectedNum = (Number(used) * WEEK_SEC) / elapsed;
  } else {
    perDay = (Number(used) * DAY_SEC) / elapsed;
    projectedNum = (Number(used) * WEEK_SEC) / elapsed;
    projected = projectedNum;
  }
  const limitNum = Number(L);
  const status: Burn['status'] = used > L ? 'exceeded' : projectedNum > limitNum ? 'at_risk' : 'on_track';
  return {
    ...base,
    status,
    asOfUtc,
    perDay,
    projected,
    projectedPct: (100 * projectedNum) / limitNum,
    pace: projectedNum / limitNum,
  };
}

/** 통합 토큰 잔여율: 비교 가능한 토큰 목표가 있는 제공사 집합 Q 에 대해 clamp(100*(1-ΣU/ΣL)) */
export function combinedRemaining(
  entries: readonly { provider: Provider; quota: Quota }[],
): { percent: number | null; includedProviders: Provider[] } {
  let sumU = 0n;
  let sumL = 0n;
  const included: Provider[] = [];
  for (const { provider, quota } of entries) {
    if (quota.metric !== 'tokens') continue;
    if (quota.status !== 'within_limit' && quota.status !== 'exceeded') continue;
    if (typeof quota.used !== 'number' || typeof quota.limit !== 'number') continue;
    sumU += BigInt(quota.used);
    sumL += BigInt(quota.limit);
    included.push(provider);
  }
  if (included.length === 0 || sumL === 0n) return { percent: null, includedProviders: [] };
  return { percent: clamp(100 * (1 - Number(sumU) / Number(sumL)), 0, 100), includedProviders: included };
}
