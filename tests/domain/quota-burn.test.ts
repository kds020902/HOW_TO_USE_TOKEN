import { describe, expect, it } from 'vitest';
import { burnFor, costValue, quotaFor, tokenValue } from '@/domain/aggregate';
import { periodRange } from '@/domain/kst';
import { buildBurn, combinedRemaining, quotaMath } from '@/domain/quota';
import type { Quota } from '@/domain/types';
import { costRow, ms, stream, usageRow, utc } from '../fixtures/factory';

// 기준: 월요일 00:00 KST = 2026-11-29T15:00Z, 수요일 00:00 KST = 2026-12-01T15:00Z
const WEEK_START = utc('2026-11-29T15:00:00Z');
const WED_MS = ms('2026-12-01T15:00:00Z');
const WEEK = periodRange('week', WED_MS);

const local = stream({ provider: 'claude', asOfUtc: WED_MS / 1000 });

function rowsOf(total: number, count = 4) {
  return Array.from({ length: count }, (_, i) => usageRow(local, WEEK_START + 3600 * (i + 1), total / count));
}

describe('목표 잔여 / 주간 burn-rate', () => {
  it('SPEC 2.2 기준 예시: 400/1000 → 잔여 60%, 일 200, 주 1400, 예상 140%, at_risk', () => {
    expect(WEEK.startUtc).toBe(WEEK_START);
    const rows = rowsOf(400);
    const q = quotaFor('tokens', 'week', WEEK, 1000n, rows, [local], WED_MS, false);
    expect(q).toMatchObject({ status: 'within_limit', used: 400, limit: 1000, remaining: 600, remainingPct: 60, usedPct: 40 });
    expect(q.asOfUtc).toBe(WED_MS / 1000);
    const b = burnFor('tokens', WEEK, 1000n, rows, [local], WED_MS);
    expect(b).toMatchObject({ status: 'at_risk', perDay: 200, projected: 1400, projectedPct: 140, pace: 1.4 });
  });

  it('U = L 은 잔여 0% 이지만 초과가 아니다', () => {
    const rows = rowsOf(1000);
    const q = quotaFor('tokens', 'week', WEEK, 1000n, rows, [local], WED_MS, false);
    expect(q).toMatchObject({ status: 'within_limit', remainingPct: 0, remaining: 0, usedPct: 100 });
    expect(burnFor('tokens', WEEK, 1000n, rows, [local], WED_MS).status).toBe('at_risk');
  });

  it('초과: 현재 관측 U > L 이면 즉시 exceeded', () => {
    const rows = rowsOf(1200);
    const q = quotaFor('tokens', 'week', WEEK, 1000n, rows, [local], WED_MS, false);
    expect(q).toMatchObject({ status: 'exceeded', remainingPct: 0, remaining: 0, used: 1200 });
    expect(burnFor('tokens', WEEK, 1000n, rows, [local], WED_MS).status).toBe('exceeded');
  });

  it('목표 없음 → no_limit', () => {
    const rows = rowsOf(400);
    expect(quotaFor('tokens', 'week', WEEK, null, rows, [local], WED_MS, false)).toMatchObject({
      status: 'no_limit',
      usedPct: null,
      remainingPct: null,
    });
    expect(burnFor('tokens', WEEK, null, rows, [local], WED_MS)).toMatchObject({ status: 'no_limit', projected: null });
  });

  it('경과 6시간 미만은 insufficient_data, 정확히 6시간이면 계산', () => {
    const early = stream({ provider: 'claude', asOfUtc: WEEK_START + 21599 });
    const rows = [usageRow(early, WEEK_START + 60, 100)];
    expect(burnFor('tokens', WEEK, 1000n, rows, [early], (WEEK_START + 21599) * 1000)).toMatchObject({
      status: 'insufficient_data',
      perDay: null,
    });
    const six = stream({ provider: 'claude', asOfUtc: WEEK_START + 21600 });
    const b = burnFor('tokens', WEEK, 1000n, rows.map((r) => ({ ...r })), [six], (WEEK_START + 21600) * 1000);
    // 100 토큰 / 6시간 → 일 400, 주 예상 2800 > 1000
    expect(b).toMatchObject({ status: 'at_risk', perDay: 400, projected: 2800 });
    const slow = burnFor('tokens', WEEK, 10_000n, rows, [six], (WEEK_START + 21600) * 1000);
    expect(slow.status).toBe('on_track');
  });

  it('동일 as-of 로 재집계: A 이후 행은 U 에서 제외하고 E = A − weekStart', () => {
    const A = WEEK_START + 86400; // 화요일 00:00 KST
    const s = stream({ provider: 'claude', asOfUtc: A });
    const rows = [usageRow(s, WEEK_START + 3600, 300), usageRow(s, A + 3600, 500)];
    const q = quotaFor('tokens', 'week', WEEK, 1000n, rows, [s], WED_MS, false);
    expect(q).toMatchObject({ used: 300, asOfUtc: A });
    const b = burnFor('tokens', WEEK, 1000n, rows, [s], WED_MS);
    expect(b).toMatchObject({ asOfUtc: A, perDay: 300, projected: 2100, status: 'at_risk' });
  });

  it('비용 음수 조정: KPI 는 net 음수 유지, 목표 비교 U 만 max(0, net)', () => {
    const api = stream({
      provider: 'claude',
      source: 'official_api',
      stream: 'anthropic_cost',
      provides: { tokens: false, cost: true, requests: false },
      costKind: 'hourly',
      asOfUtc: WED_MS / 1000,
      coverageStartUtc: WEEK_START - 86400,
      completeUntilUtc: WED_MS / 1000,
    });
    const rows = [costRow(api, WEEK_START + 3600, 5_000_000), costRow(api, WEEK_START + 7200, -7_000_000)];
    const cost = costValue(rows, [api], WEEK, WED_MS, false);
    expect(cost).toMatchObject({ costUsd: '-2.000000', basis: 'reported_hourly', coveredProviders: ['claude'] });
    const q = quotaFor('usd', 'week', WEEK, 10_000_000n, rows, [api], WED_MS, false);
    expect(q).toMatchObject({ status: 'within_limit', used: '0.000000', remaining: '10.000000', remainingPct: 100, costBasis: 'reported_hourly' });
  });

  it('일부 소스 실패: KPI 는 partial, 목표·예측은 insufficient_data', () => {
    const ok = stream({ provider: 'gpt', stream: 'codex_rollout', asOfUtc: WED_MS / 1000 });
    const failed = stream({ provider: 'gpt', source: 'official_api', stream: 'openai_completions', state: 'error', asOfUtc: null });
    const rows = [usageRow(ok, WEEK_START + 3600, 250)];
    const v = tokenValue(rows, [ok, failed], WEEK, WED_MS);
    expect(v).toMatchObject({ value: 250, coverage: 'partial' });
    expect(quotaFor('tokens', 'week', WEEK, 1000n, rows, [ok, failed], WED_MS, false).status).toBe('insufficient_data');
    expect(burnFor('tokens', WEEK, 1000n, rows, [ok, failed], WED_MS).status).toBe('insufficient_data');
    // 이전 성공이 있는 stale 도 실패로 취급
    const stale = { ...failed, state: 'stale' as const, asOfUtc: WED_MS / 1000 };
    expect(quotaFor('tokens', 'week', WEEK, 1000n, rows, [ok, stale], WED_MS, false).status).toBe('insufficient_data');
    // 미설정 스트림은 제외된다
    const notConfigured = { ...failed, enabled: false, state: 'not_configured' as const };
    expect(quotaFor('tokens', 'week', WEEK, 1000n, rows, [ok, notConfigured], WED_MS, false).status).toBe('within_limit');
    expect(tokenValue(rows, [ok, notConfigured], WEEK, WED_MS).coverage).toBe('complete');
  });

  it('관측이 전혀 없으면 null / unavailable', () => {
    const nc = stream({ provider: 'gemini', enabled: false, state: 'not_configured' });
    expect(tokenValue([], [nc], WEEK, WED_MS)).toEqual({ value: null, coverage: 'unavailable', asOfUtc: null });
    expect(quotaFor('tokens', 'week', WEEK, 500n, [], [nc], WED_MS, false).status).toBe('insufficient_data');
  });

  it('완전히 스캔한 빈 결과는 0 으로 표시된다', () => {
    const empty = stream({ provider: 'claude', state: 'empty', asOfUtc: WED_MS / 1000 });
    expect(tokenValue([], [empty], WEEK, WED_MS)).toMatchObject({ value: 0, coverage: 'complete' });
  });

  it('quotaMath / buildBurn 단위 계산', () => {
    expect(quotaMath(400n, 1000n)).toEqual({ used: 400n, remaining: 600n, usedPct: 40, remainingPct: 60, exceeded: false });
    expect(quotaMath(-5n, 10n).used).toBe(0n);
    const usd = buildBurn({ metric: 'usd', window: WEEK, limit: 10_000_000n, observation: { used: 4_000_000n, asOfUtc: WEEK_START + 172800 } });
    expect(usd).toMatchObject({ perDay: '2.000000', projected: '14.000000', projectedPct: 140, status: 'at_risk' });
  });
});

describe('통합 잔여율', () => {
  const q = (used: number | null, limit: number | null, status: Quota['status']): Quota => ({
    metric: 'tokens',
    period: 'day',
    window: { startUtc: 0, endUtc: 86400 },
    asOfUtc: 1,
    limit,
    used,
    remaining: null,
    usedPct: null,
    remainingPct: null,
    status,
    costBasis: null,
  });

  it('한도 100/900, 사용량 100/0 → 90%', () => {
    expect(
      combinedRemaining([
        { provider: 'claude', quota: q(100, 100, 'within_limit') },
        { provider: 'gpt', quota: q(0, 900, 'within_limit') },
      ]),
    ).toEqual({ percent: 90, includedProviders: ['claude', 'gpt'] });
  });

  it('설정 없는 / 자료 부족 제공사는 분자·분모에서 제외', () => {
    expect(
      combinedRemaining([
        { provider: 'gemini', quota: q(null, null, 'no_limit') },
        { provider: 'claude', quota: q(null, 500, 'insufficient_data') },
        { provider: 'gpt', quota: q(450, 900, 'within_limit') },
      ]),
    ).toEqual({ percent: 50, includedProviders: ['gpt'] });
    expect(combinedRemaining([{ provider: 'gemini', quota: q(null, null, 'no_limit') }])).toEqual({
      percent: null,
      includedProviders: [],
    });
  });

  it('초과 제공사 포함 시 0% 로 clamp', () => {
    expect(combinedRemaining([{ provider: 'gpt', quota: q(2000, 1000, 'exceeded') }]).percent).toBe(0);
  });
});
