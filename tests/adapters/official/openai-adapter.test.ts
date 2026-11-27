import { afterEach, describe, expect, it } from 'vitest';
import { GET as getUsageRoute } from '@/app/api/usage/route';
import type { ApiResponse, DashboardDto } from '@/domain/types';
import { createOpenAIAdapter } from '@/server/adapters/official/openai';
import { setContextForTests } from '@/server/context';
import { runSync } from '@/server/sync/run';
import { makeContext, ms, utc } from '../../fixtures/factory';
import { collectCtx, json, mockFetch, oaiCostBucket, oaiUsageBucket, page } from '../../fixtures/official-mock';

const NOW = utc('2026-11-27T05:30:00Z');
const SCOPE = 'a'.repeat(64);
const KEY = 'sk-admin-synthetic-openai';
const adapter = createOpenAIAdapter({ key: KEY, scopeKey: SCOPE });
const H0 = utc('2026-11-26T00:00:00Z');

afterEach(() => setContextForTests(null));

describe('OpenAI usage (completions, 1h)', () => {
  it('URL·인증·group_by·1h·limit·range 경계, 7일 chunk 와 페이지', async () => {
    const range = { startUtc: utc('2026-11-15T00:00:00Z'), endUtc: utc('2026-11-25T00:00:00Z') }; // 10일 → 7d + 3d
    const { fetch, calls } = mockFetch((url) => {
      if (url.searchParams.get('page') === 'cursor-2') return json(page([oaiUsageBucket(range.startUtc + 7200, [{ model: 'gpt-x', input: 5, output: 5 }])]));
      if (url.searchParams.get('start_time') === String(range.startUtc))
        return json(page([oaiUsageBucket(range.startUtc, [{ model: 'gpt-x', input: 100, output: 20, cached: 30, requests: 4 }])], 'cursor-2'));
      return json(page([]));
    });
    const snap = await adapter.collect('openai_completions', range, collectCtx(fetch, NOW));
    expect(calls).toHaveLength(3);
    const first = calls[0];
    expect(first?.url.origin + first!.url.pathname).toBe('https://api.openai.com/v1/organization/usage/completions');
    expect(Object.fromEntries(first!.url.searchParams)).toEqual({
      start_time: String(range.startUtc),
      end_time: String(range.startUtc + 7 * 86400),
      bucket_width: '1h',
      group_by: 'model',
      limit: '168',
    });
    expect(first?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(calls[1]?.url.searchParams.get('page')).toBe('cursor-2');
    expect(calls[2]?.url.searchParams.get('start_time')).toBe(String(range.startUtc + 7 * 86400));
    expect(calls[2]?.url.searchParams.get('end_time')).toBe(String(range.endUtc));
    expect(snap.rows[0]).toMatchObject({
      provider: 'gpt',
      source: 'official_api',
      metric: 'usage',
      model: 'gpt-x',
      bucketWidthSec: 3600,
      inputUncached: 70,
      inputCached: 30,
      inputCacheWrite: null,
      outputUnclassified: 20,
      tokensTotal: 120,
      requestCount: 4,
      tokenCoverage: 'full',
    });
    // 사용량은 요청 종료보다 2시간 앞까지를 coverage 로
    expect(snap.coverage).toEqual({ startUtc: range.startUtc, endUtc: range.endUtc - 7200 });
  });

  it('input_uncached_tokens 우선, cache write 제공 시 복원, 음수면 UPSTREAM_SCHEMA', async () => {
    const range = { startUtc: H0, endUtc: H0 + 3600 };
    const run = (r: Parameters<typeof oaiUsageBucket>[1]) =>
      adapter.collect('openai_completions', range, collectCtx(mockFetch(() => json(page([oaiUsageBucket(H0, r)]))).fetch, NOW));
    expect((await run([{ model: 'm', input: 100, output: 1, cached: 30, uncached: 55, write: 15 }])).rows[0]).toMatchObject({ inputUncached: 55, inputCacheWrite: 15 });
    expect((await run([{ model: 'm', input: 100, output: 1, cached: 30, write: 10 }])).rows[0]).toMatchObject({ inputUncached: 60, inputCacheWrite: 10 });
    await expect(run([{ model: 'm', input: 10, output: 1, cached: 30 }])).rejects.toMatchObject({ code: 'UPSTREAM_SCHEMA' });
    expect((await run([{ model: null, input: 1, output: 1 }])).rows[0]?.model).toBe('__unknown__');
  });

  it('epoch 단위·span·범위·중복 버킷 검증', async () => {
    const range = { startUtc: H0, endUtc: H0 + 7200 };
    const run = (data: unknown[]) => adapter.collect('openai_completions', range, collectCtx(mockFetch(() => json(page(data))).fetch, NOW));
    await expect(run([{ ...oaiUsageBucket(H0, []), start_time: H0 * 1000, end_time: (H0 + 3600) * 1000 }])).rejects.toMatchObject({ code: 'UPSTREAM_SCHEMA' });
    await expect(run([{ ...oaiUsageBucket(H0, []), end_time: H0 + 86400 }])).rejects.toMatchObject({ code: 'UPSTREAM_SCHEMA' });
    await expect(run([oaiUsageBucket(H0 + 7200, [])])).rejects.toMatchObject({ code: 'UPSTREAM_SCHEMA' });
    await expect(run([oaiUsageBucket(H0 + 1800, [])])).rejects.toMatchObject({ code: 'UPSTREAM_SCHEMA' });
    const same = [oaiUsageBucket(H0, [{ model: 'm', input: 1, output: 1 }]), oaiUsageBucket(H0, [{ model: 'm', input: 1, output: 1 }])];
    expect((await run(same)).rows).toHaveLength(1); // 동일 값 중복은 무시
    const conflict = [oaiUsageBucket(H0, [{ model: 'm', input: 1, output: 1 }]), oaiUsageBucket(H0, [{ model: 'm', input: 9, output: 1 }])];
    await expect(run(conflict)).rejects.toMatchObject({ code: 'UPSTREAM_SCHEMA' });
    await expect(adapter.collect('openai_completions', range, collectCtx(mockFetch(() => json({ data: [], has_more: true })).fetch, NOW))).rejects.toMatchObject({ code: 'UPSTREAM_SCHEMA' });
  });
});

describe('OpenAI costs (1d)', () => {
  const D = utc('2026-11-20T00:00:00Z');

  it('$1.25 → 1,250,000 micros, 일 합계 1행·모델 미배정, 빈 날짜는 0', async () => {
    const range = { startUtc: D, endUtc: D + 3 * 86400 };
    const { fetch, calls } = mockFetch(() => json(page([oaiCostBucket(D, [1, 0.25]), oaiCostBucket(D + 86400, [])])));
    const snap = await adapter.collect('openai_costs', range, collectCtx(fetch, NOW));
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({
      start_time: String(D),
      end_time: String(D + 3 * 86400),
      bucket_width: '1d',
      limit: '31',
    });
    expect(calls[0]?.url.searchParams.has('group_by')).toBe(false);
    expect(snap.rows.map((r) => [r.bucketStartUtc, r.costUsdMicros, r.model, r.metric, r.bucketWidthSec])).toEqual([
      [D, 1_250_000, '__unattributed__', 'cost', 86400],
      [D + 86400, 0, '__unattributed__', 'cost', 86400],
      [D + 2 * 86400, 0, '__unattributed__', 'cost', 86400],
    ]);
    expect(snap.rows[0]).toMatchObject({ tokenCoverage: 'none', requestCount: null, tokensTotal: null });
    expect(snap.coverage).toEqual(range);
  });

  it('금액 반올림·지수 표기·통화·누락 검증', async () => {
    const range = { startUtc: D, endUtc: D + 86400 };
    const run = (b: Record<string, unknown>) => adapter.collect('openai_costs', range, collectCtx(mockFetch(() => json(page([b]))).fetch, NOW));
    expect((await run(oaiCostBucket(D, ['0.0000005', 1e-7]))).rows[0]?.costUsdMicros).toBe(1); // 0.5µ → 1, 0.1µ → 0
    expect((await run(oaiCostBucket(D, [-0.5]))).rows[0]?.costUsdMicros).toBe(-500_000);
    await expect(run(oaiCostBucket(D, [1], 'eur'))).rejects.toMatchObject({ code: 'UPSTREAM_SCHEMA' });
    await expect(run({ start_time: D, end_time: D + 86400, results: [{ line_item: 'x' }] })).rejects.toMatchObject({ code: 'UPSTREAM_SCHEMA' });
    await expect(run({ start_time: D + 3600, end_time: D + 90000, results: [] })).rejects.toMatchObject({ code: 'UPSTREAM_SCHEMA' });
  });
});

describe('OpenAI 동기화와 대시보드', () => {
  it('usage 와 비용 키가 충돌하지 않고, 일 비용은 KST 추정 배지·USD burn 은 자료 부족', async () => {
    const ctx = makeContext({ nowMs: ms('2026-11-27T05:30:00Z'), env: { OPENAI_ADMIN_KEY: KEY, OPENAI_ACCOUNT_ALIAS: 'team-a' } });
    try {
      const day = utc('2026-11-26T00:00:00Z');
      const calls: string[] = [];
      const { fetch } = mockFetch((url) => {
        if (url.pathname.endsWith('/costs')) calls.push(url.href);
        const inChunk = Number(url.searchParams.get('start_time')) <= day && day < Number(url.searchParams.get('end_time'));
        if (url.pathname.endsWith('/costs')) {
          // 비용 조회 시작은 KST 오늘-35일 00:00 을 UTC 자정으로 내린 값
          if (calls.length === 1) expect(url.searchParams.get('start_time')).toBe(String(utc('2026-10-22T00:00:00Z')));
          expect(url.searchParams.get('end_time')).toMatch(/^\d+$/);
          return json(page(inChunk ? [oaiCostBucket(day, [24])] : []));
        }
        if (inChunk)
          return json(page([oaiUsageBucket(day, [{ model: 'gpt-x', input: 900, output: 100 }])]));
        return json(page([]));
      });
      ctx.fetch = fetch;
      ctx.sleep = async () => undefined;
      setContextForTests(ctx);
      const res = await runSync(ctx, { provider: 'gpt', source: 'official_api' });
      expect(res.results.map((r) => [r.stream, r.state])).toEqual([
        ['openai_completions', 'ready'],
        ['openai_costs', 'ready'],
      ]);
      // usage/cost 행이 같은 시각에 공존
      const rows = ctx.db.prepare("SELECT stream, metric, bucket_start_utc FROM usage_buckets WHERE bucket_start_utc = ?").all(day);
      expect(rows).toEqual(expect.arrayContaining([
        { stream: 'openai_completions', metric: 'usage', bucket_start_utc: day },
        { stream: 'openai_costs', metric: 'cost', bucket_start_utc: day },
      ]));
      ctx.db
        .prepare("INSERT INTO quota_configs VALUES ('gpt','official_api','week','usd',100000000,0)")
        .run();
      const r = await getUsageRoute(new Request('http://127.0.0.1:3000/api/usage?period=last7&source=official_api', { headers: { host: '127.0.0.1:3000' } }));
      const body = (await r.json()) as ApiResponse<DashboardDto>;
      if (!body.ok) throw new Error('expected ok');
      expect(body.data.tokens.value).toBe(1000);
      // UTC 11-26 의 24 USD → KST 11-26 에 15, 11-27 에 9 (둘 다 last7 안)
      expect(body.data.cost).toMatchObject({ costUsd: '24.000000', basis: 'estimated_utc_daily', coveredProviders: ['gpt'] });
      const gpt = body.data.cards.find((c) => c.provider === 'gpt');
      expect(gpt?.goals.find((g) => g.metric === 'usd')?.costBasis).toBe('estimated_utc_daily');
      expect(gpt?.weeklyBurn.find((b) => b.metric === 'usd')?.status).toBe('insufficient_data');
    } finally {
      ctx.cleanup();
    }
  });
});
