import { describe, expect, it } from 'vitest';
import { computeBreakdown, computeModelShares, costValue, goalObservation, tokenRowsInWindow } from '@/domain/aggregate';
import { allocateUtcDailyCost, sumAllocatedInRange } from '@/domain/cost-allocation';
import { kstDateToUtc, periodRange } from '@/domain/kst';
import { centsToMicros, microsToUsd, usdToMicros } from '@/domain/money';
import type { Value } from '@/domain/types';
import { costRow, ms, stream, usageRow, utc } from '../fixtures/factory';

const D10 = utc('2026-11-10T00:00:00Z');

describe('OpenAI UTC 일 비용 15h/9h 배분', () => {
  it('UTC 일 24 USD → KST 첫 날짜 15 USD · 다음 날짜 9 USD', () => {
    expect(allocateUtcDailyCost(D10, 24_000_000n)).toEqual([
      { dateKst: '2026-11-10', micros: 15_000_000n },
      { dateKst: '2026-11-11', micros: 9_000_000n },
    ]);
  });

  it('UTC 15:00 경계: KST 날짜 하루에는 전날 UTC 일의 9h 몫 + 당일 UTC 일의 15h 몫', () => {
    const rows = [
      { bucketStartUtc: D10, costUsdMicros: 24_000_000 },
      { bucketStartUtc: D10 + 86400, costUsdMicros: 48_000_000 },
    ];
    const kst11 = { startUtc: kstDateToUtc('2026-11-11'), endUtc: kstDateToUtc('2026-11-12') };
    expect(kst11.startUtc).toBe(utc('2026-11-10T15:00:00Z'));
    expect(sumAllocatedInRange(rows, kst11)).toBe(9_000_000n + 30_000_000n);
    // now 이전에 시작한 KST 날짜만 포함
    expect(sumAllocatedInRange(rows, kst11, kst11.startUtc)).toBe(0n);
  });

  it('KST 월 경계: UTC 11-30 일 비용은 11월 15h 몫, 12월 9h 몫으로 나뉜다', () => {
    const rows = [{ bucketStartUtc: utc('2026-11-30T00:00:00Z'), costUsdMicros: 24_000_000 }];
    const nov = periodRange('month', ms('2026-11-15T00:00:00Z'));
    const dec = periodRange('month', ms('2026-12-15T00:00:00Z'));
    expect(sumAllocatedInRange(rows, nov)).toBe(15_000_000n);
    expect(sumAllocatedInRange(rows, dec)).toBe(9_000_000n);
  });

  it('-1 micro 와 +1 micro 는 원본 합이 보존된다 (half-away-from-zero)', () => {
    const neg = allocateUtcDailyCost(D10, -1n);
    expect(neg.map((s) => s.micros)).toEqual([-1n, 0n]);
    expect(neg[0].micros + neg[1].micros).toBe(-1n);
    const pos = allocateUtcDailyCost(D10, 1n);
    expect(pos.map((s) => s.micros)).toEqual([1n, 0n]);
    for (const m of [5n, 7n, -7n, 999_999n, -1_234_567n]) {
      const [a, b] = allocateUtcDailyCost(D10, m);
      expect(a.micros + b.micros).toBe(m);
    }
    expect(allocateUtcDailyCost(D10, 5n)[0].micros).toBe(3n); // 3.125 → 3
    expect(allocateUtcDailyCost(D10, 4n)[0].micros).toBe(3n); // 2.5 → 3 (away)
    expect(allocateUtcDailyCost(D10, -4n)[0].micros).toBe(-3n);
  });

  it('UTC 자정에 시작하지 않는 버킷은 거부', () => {
    expect(() => allocateUtcDailyCost(D10 + 3600, 1n)).toThrow();
  });

  it('추정 비용은 basis=estimated_utc_daily 이고 주간 burn 관측에서 제외된다', () => {
    const now = ms('2026-11-12T03:00:00Z');
    const api = stream({
      provider: 'gpt',
      source: 'official_api',
      stream: 'openai_costs',
      provides: { tokens: false, cost: true, requests: false },
      costKind: 'utc_daily',
      coverageStartUtc: utc('2026-10-01T00:00:00Z'),
      asOfUtc: utc('2026-11-12T00:00:00Z'),
      completeUntilUtc: utc('2026-11-12T00:00:00Z'),
    });
    const rows = [costRow(api, D10, 24_000_000, 86400), costRow(api, D10 + 86400, 48_000_000, 86400)];
    const today = periodRange('today', now); // KST 11-12
    const c = costValue(rows, [api], today, now, false);
    expect(c).toMatchObject({ costUsd: '18.000000', basis: 'estimated_utc_daily', coverage: 'partial' });
    const week = periodRange('week', now);
    expect(goalObservation('usd', rows, [api], week, now, { forBurn: true })).toBeNull();
    expect(goalObservation('usd', rows, [api], week, now)).not.toBeNull();
  });
});

describe('비용 null 규칙', () => {
  it('Gemini 와 로컬 CLI 는 비용 스트림이 없어 비용 null', () => {
    const now = ms('2026-11-12T03:00:00Z');
    const gemini = stream({ provider: 'gemini', source: 'official_api', stream: 'google_vertex', asOfUtc: now / 1000 });
    const cli = stream({ provider: 'claude', stream: 'claude_transcript', asOfUtc: now / 1000 });
    const rows = [usageRow(gemini, utc('2026-11-12T00:00:00Z'), 100), usageRow(cli, utc('2026-11-12T00:30:00Z'), 50)];
    expect(costValue(rows, [gemini, cli], periodRange('today', now), now, false)).toEqual({
      costUsd: null,
      coverage: 'unavailable',
      asOfUtc: null,
      basis: null,
      coveredProviders: [],
    });
  });
});

describe('금액 정규화', () => {
  it('십진 문자열을 한 번 반올림해 micros 로', () => {
    expect(usdToMicros('1.25')).toBe(1_250_000n);
    expect(usdToMicros('0.0000005')).toBe(1n);
    expect(usdToMicros('-0.0000005')).toBe(-1n);
    expect(usdToMicros('0.00000049')).toBe(0n);
    expect(centsToMicros('41280.000000')).toBe(412_800_000n);
    expect(microsToUsd(412_800_000n)).toBe('412.800000');
    expect(microsToUsd(-1n)).toBe('-0.000001');
    expect(() => usdToMicros('1e3')).toThrow();
  });
});

describe('토큰 분해: 분모 0 과 일부 cache breakdown', () => {
  const s = stream({ provider: 'claude', asOfUtc: utc('2026-11-12T00:00:00Z') });
  const window = { startUtc: utc('2026-11-10T15:00:00Z'), endUtc: utc('2026-11-11T15:00:00Z') };
  const now = ms('2026-11-12T00:00:00Z');

  it('분모 0 이면 cache 효율·모델 비중 null', () => {
    const rows = [
      usageRow(s, window.startUtc + 60, 0, { inputUncached: 0, inputCached: 0, outputUnclassified: 0 }),
    ];
    const tokens: Value = { value: 0, coverage: 'complete', asOfUtc: 1 };
    const b = computeBreakdown(rows, tokens);
    expect(b.cacheEfficiencyPct).toBeNull();
    expect(b.cachedInput.value).toBe(0);
    const shares = computeModelShares(rows, tokens, { value: 1, coverage: 'complete', asOfUtc: 1 });
    expect(shares[0]?.sharePct).toBeNull();
  });

  it('일부 행만 cache 세부를 가지면 partial subtotal 과 분류 미제공 조각', () => {
    const rows = tokenRowsInWindow(
      [
        usageRow(s, window.startUtc + 60, 100, { inputUncached: 30, inputCached: 50, inputCacheWrite: 0, outputUnclassified: 20 }),
        usageRow(s, window.startUtc + 120, 40, { model: 'model-b' }), // 구버전: 세부 없음
      ],
      [s],
      window,
      now,
    );
    const tokens: Value = { value: 140, coverage: 'complete', asOfUtc: 1 };
    const b = computeBreakdown(rows, tokens);
    expect(b.cachedInput).toMatchObject({ value: 50, coverage: 'partial' });
    expect(b.unclassifiedTokens).toMatchObject({ value: 40 });
    expect(b.inputTotal).toMatchObject({ value: 80, coverage: 'partial' });
    // 분자·분모는 같은 행 집합(첫 행)에서만
    expect(b.cacheEfficiencyPct).toBeCloseTo(62.5);
    const shares = computeModelShares(rows, tokens, { value: 2, coverage: 'complete', asOfUtc: 1 });
    expect(shares.map((m) => [m.model, m.sharePct])).toEqual([
      ['model-a', (100 * 100) / 140],
      ['model-b', (100 * 40) / 140],
    ]);
  });

  it('Vertex 처럼 입력 세부가 없으면 total − output 으로 입력 복원', () => {
    const v = stream({ provider: 'gemini', source: 'official_api', stream: 'google_vertex', asOfUtc: utc('2026-11-12T00:00:00Z') });
    const rows = [usageRow(v, window.startUtc, 300, { outputUnclassified: 120 })];
    const b = computeBreakdown(rows, { value: 300, coverage: 'complete', asOfUtc: 1 });
    expect(b.inputTotal.value).toBe(180);
    expect(b.cacheEfficiencyPct).toBeNull();
    expect(b.reasoning.value).toBeNull();
  });

  it('음수 분류 잔차는 데이터 무결성 오류', () => {
    const rows = [usageRow(s, window.startUtc, 10, { inputUncached: 30 })];
    expect(() => computeBreakdown(rows, { value: 10, coverage: 'complete', asOfUtc: 1 })).toThrow();
  });
});
