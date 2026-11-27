import { describe, expect, it } from 'vitest';
import { ANTHROPIC_BETA, ANTHROPIC_VERSION, createAnthropicAdapter } from '@/server/adapters/official/anthropic';
import { runSync } from '@/server/sync/run';
import { makeContext, ms, utc } from '../../fixtures/factory';
import { antCostItem, antPage, antUsageItem, collectCtx, iso, json, mockFetch } from '../../fixtures/official-mock';

const NOW = utc('2026-11-27T05:30:00Z');
const KEY = 'sk-ant-admin-synthetic';
const adapter = createAnthropicAdapter({ key: KEY, scopeKey: 'b'.repeat(64) });
const H = utc('2026-11-26T00:00:00Z');
const range = { startUtc: H, endUtc: H + 4 * 3600 };

describe('Anthropic Analytics usage', () => {
  it('날짜형 헤더 두 개·x-api-key·RFC 3339·group_by[]=model·flat schema', async () => {
    const { fetch, calls } = mockFetch(() => json(antPage([antUsageItem(H, { model: 'claude-x', uncached: 10, cacheRead: 200, w1h: 30, w5m: 20, output: 40, requests: 3 })])));
    const snap = await adapter.collect('anthropic_usage', range, collectCtx(fetch, NOW));
    const c = calls[0]!;
    expect(c.url.origin + c.url.pathname).toBe('https://api.anthropic.com/v1/organizations/analytics/usage');
    expect(c.headers['x-api-key']).toBe(KEY);
    expect(c.headers['anthropic-version']).toBe(ANTHROPIC_VERSION);
    expect(c.headers['anthropic-beta']).toBe(ANTHROPIC_BETA);
    expect(ANTHROPIC_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(ANTHROPIC_BETA).toMatch(/\d{4}-\d{2}-\d{2}$/);
    expect(c.headers.authorization).toBeUndefined();
    expect([...c.url.searchParams.entries()]).toEqual([
      ['starting_at', '2026-11-26T00:00:00Z'],
      ['ending_at', '2026-11-26T04:00:00Z'],
      ['time_bucket_width', '1h'],
      ['group_by[]', 'model'],
      ['limit', '1000'],
    ]);
    // 두 TTL 합 = cache write, cache read·uncached 입력 분리
    expect(snap.rows[0]).toMatchObject({
      model: 'claude-x',
      inputUncached: 10,
      inputCached: 200,
      inputCacheWrite: 50,
      outputUnclassified: 40,
      tokensTotal: 300,
      requestCount: 3,
    });
  });

  it('보고 total 이 더 크면 차이 보존, 작으면 UPSTREAM_SCHEMA, 모델 null 은 unknown', async () => {
    const run = (item: Record<string, unknown>) => adapter.collect('anthropic_usage', range, collectCtx(mockFetch(() => json(antPage([item]))).fetch, NOW));
    expect((await run(antUsageItem(H, { model: null, uncached: 1, cacheRead: 1, output: 1, total: 10 }))).rows[0]).toMatchObject({ model: '__unknown__', tokensTotal: 10 });
    await expect(run(antUsageItem(H, { model: 'm', uncached: 5, cacheRead: 5, output: 5, total: 3 }))).rejects.toMatchObject({ code: 'UPSTREAM_SCHEMA' });
    await expect(run({ ...antUsageItem(H, { model: 'm', uncached: 1, cacheRead: 0, output: 1 }), ending_at: iso(H + 86400) })).rejects.toMatchObject({ code: 'UPSTREAM_SCHEMA' });
  });

  it('24h 지연: asOf 와 확정 워터마크 분리, refresh 는 모든 페이지 중 가장 이른 값', async () => {
    const without = await adapter.collect('anthropic_usage', range, collectCtx(mockFetch(() => json(antPage([]))).fetch, NOW));
    expect(without.coverage).toEqual({ startUtc: H, endUtc: range.endUtc - 3600 });
    expect(without.completeUntilUtc).toBe(range.endUtc - 86400);
    const { fetch } = mockFetch((url) =>
      url.searchParams.get('page')
        ? json(antPage([], null, '2026-11-26T02:10:00Z'))
        : json(antPage([], 'p2', '2026-11-26T03:30:00Z')),
    );
    const snap = await adapter.collect('anthropic_usage', range, collectCtx(fetch, NOW));
    expect(snap.upstreamWatermarkUtc).toBe(utc('2026-11-26T02:10:00Z'));
    expect(snap.coverage?.endUtc).toBe(utc('2026-11-26T02:00:00Z'));
    expect(snap.completeUntilUtc).toBe(utc('2026-11-25T02:00:00Z'));
  });

  it('cursor 410 은 chunk 를 첫 페이지부터 한 번 재시작, 두 번째 410 이면 스냅샷 폐기', async () => {
    let expired = 0;
    const { fetch, calls } = mockFetch((url) => {
      if (url.searchParams.get('page') === 'p2') {
        if (expired++ === 0) return json({ type: 'error', error: { type: 'cursor_expired' } }, 410);
        return json(antPage([antUsageItem(H + 3600, { model: 'm', uncached: 1, cacheRead: 0, output: 1 })]));
      }
      return json(antPage([antUsageItem(H, { model: 'm', uncached: 2, cacheRead: 0, output: 2 })], 'p2'));
    });
    const snap = await adapter.collect('anthropic_usage', range, collectCtx(fetch, NOW));
    expect(calls.map((c) => c.url.searchParams.get('page'))).toEqual([null, 'p2', null, 'p2']);
    expect(snap.rows.map((r) => r.tokensTotal)).toEqual([4, 2]);
    const always410 = mockFetch((url) => (url.searchParams.get('page') ? json({}, 410) : json(antPage([], 'p2'))));
    await expect(adapter.collect('anthropic_usage', range, collectCtx(always410.fetch, NOW))).rejects.toMatchObject({ code: 'UPSTREAM_SCHEMA' });
    expect(always410.calls).toHaveLength(4);
  });
});

describe('Anthropic Analytics cost', () => {
  it('fractional cents 41280 → 412.800000 USD, 반올림, 모델 미배정, list_amount 미사용', async () => {
    const { fetch, calls } = mockFetch(() =>
      json(
        antPage([
          antCostItem(H, 'claude-x', '41280.000000'),
          antCostItem(H, null, '0.00005'), // 0.5 micro → 1 (half-away)
          antCostItem(H + 3600, 'claude-x', '-0.00005'),
        ]),
      ),
    );
    const snap = await adapter.collect('anthropic_cost', range, collectCtx(fetch, NOW));
    expect(calls[0]!.url.pathname).toBe('/v1/organizations/analytics/cost');
    expect(calls[0]!.url.searchParams.getAll('group_by[]')).toEqual(['model']);
    expect(snap.rows.map((r) => [r.bucketStartUtc, r.model, r.costUsdMicros])).toEqual([
      [H, '__unattributed__', 1],
      [H, 'claude-x', 412_800_000],
      [H + 3600, 'claude-x', -1],
    ]);
    const usd = mockFetch(() => json(antPage([antCostItem(H, 'm', '1.0', 'usd')])));
    await expect(adapter.collect('anthropic_cost', range, collectCtx(usd.fetch, NOW))).rejects.toMatchObject({ code: 'UPSTREAM_SCHEMA' });
  });
});

describe('Beta/version 거절', () => {
  it('API_VERSION_UNSUPPORTED 로 분류하고 기존 cache(행·coverage)를 보존', async () => {
    const ctx = makeContext({ nowMs: ms('2026-11-27T05:30:00Z'), env: { ANTHROPIC_ADMIN_KEY: KEY, ANTHROPIC_ACCOUNT_ALIAS: 'org-1' } });
    try {
      ctx.sleep = async () => undefined;
      const item = (start: number) => antUsageItem(start, { model: 'claude-x', uncached: 100, cacheRead: 0, output: 50 });
      ctx.fetch = mockFetch((url) => {
        const s = Date.parse(url.searchParams.get('starting_at') ?? '') / 1000;
        return json(url.pathname.endsWith('/usage') && s <= H && H < s + 7 * 86400 ? antPage([item(H)]) : antPage([]));
      }).fetch;
      const ok = await runSync(ctx, { provider: 'claude', source: 'official_api' });
      expect(ok.results.find((r) => r.stream === 'anthropic_usage')?.state).toBe('ready');
      const before = ctx.db.prepare("SELECT id, tokens_total FROM usage_buckets WHERE stream = 'anthropic_usage'").all();
      const cpBefore = ctx.db.prepare("SELECT coverage_start_utc, coverage_end_utc, last_success_utc FROM sync_checkpoints WHERE stream = 'anthropic_usage' AND status <> 'error'").get();

      ctx.fetch = mockFetch(() =>
        json({ type: 'error', error: { type: 'invalid_request_error', message: 'Unsupported anthropic-beta header value: RAW-UPSTREAM-TEXT' } }, 400),
      ).fetch;
      const bad = await runSync(ctx, { provider: 'claude', source: 'official_api' });
      const r = bad.results.find((x) => x.stream === 'anthropic_usage');
      expect(r).toMatchObject({ state: 'stale', error: { code: 'API_VERSION_UNSUPPORTED', retryable: false } });
      expect(JSON.stringify(bad)).not.toContain('RAW-UPSTREAM-TEXT');
      expect(ctx.db.prepare("SELECT id, tokens_total FROM usage_buckets WHERE stream = 'anthropic_usage'").all()).toEqual(before);
      expect(ctx.db.prepare("SELECT coverage_start_utc, coverage_end_utc, last_success_utc FROM sync_checkpoints WHERE stream = 'anthropic_usage' AND status = 'error'").get()).toEqual(cpBefore);

      // 일반 400 은 UPSTREAM_BAD_REQUEST
      ctx.fetch = mockFetch(() => json({ type: 'error', error: { type: 'invalid_request_error', message: 'limit too large' } }, 400)).fetch;
      const generic = await runSync(ctx, { provider: 'claude', source: 'official_api' });
      expect(generic.results.find((x) => x.stream === 'anthropic_usage')?.error?.code).toBe('UPSTREAM_BAD_REQUEST');
    } finally {
      ctx.cleanup();
    }
  });
});
