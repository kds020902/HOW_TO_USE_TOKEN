import { afterEach, describe, expect, it } from 'vitest';
import type { DashboardDto } from '@/domain/types';
import { setContextForTests } from '@/server/context';
import { readEnv } from '@/server/env';
import { runSync } from '@/server/sync/run';
import { getDashboard } from '@/server/usage/dashboard';
import { makeContext, type TestContext, ms, utc } from '../../fixtures/factory';
import { antCostItem, antPage, antUsageItem, json, mockFetch, oaiUsageBucket, page, type Handler } from '../../fixtures/official-mock';

const NOW_MS = ms('2026-11-27T05:30:00Z');
const H = utc('2026-11-26T00:00:00Z'); // KST 11-26 09:00
const ANT_ENV = { ANTHROPIC_ADMIN_KEY: 'sk-ant-admin-synthetic', ANTHROPIC_ACCOUNT_ALIAS: 'org-a' };

let ctx: TestContext;
afterEach(() => {
  setContextForTests(null);
  ctx?.cleanup();
});

async function setup(env: Record<string, string> = ANT_ENV) {
  ctx = await makeContext({ nowMs: NOW_MS, env });
  ctx.sleep = async () => undefined;
  ctx.clock = () => 0;
  return ctx;
}

/** chunk 범위에 포함되는 항목만 돌려주는 Anthropic mock */
function antRouter(usage: number[], cost: string[] = [], override?: Handler): Handler {
  return (url, call, n) => {
    const o = override?.(url, call, n);
    if (o) return o;
    const s = Date.parse(url.searchParams.get('starting_at') ?? '') / 1000;
    const e = Date.parse(url.searchParams.get('ending_at') ?? '') / 1000;
    const inChunk = (t: number) => s <= t && t < e;
    if (url.pathname.endsWith('/usage'))
      return json(antPage(usage.map((tokens, i) => ({ t: H + i * 3600, tokens })).filter((x) => inChunk(x.t)).map((x) => antUsageItem(x.t, { model: 'claude-x', uncached: x.tokens, cacheRead: 0, output: 0 }))));
    return json(antPage(cost.map((a, i) => ({ t: H + i * 3600, a })).filter((x) => inChunk(x.t)).map((x) => antCostItem(x.t, 'claude-x', x.a))));
  };
}

const usageRows = async () =>
  (await ctx.db.all("SELECT id, bucket_start_utc, tokens_total FROM usage_buckets WHERE stream = 'anthropic_usage' ORDER BY bucket_start_utc"));
const usageCp = async () =>
  (await ctx.db.get("SELECT status, error_code, coverage_start_utc, coverage_end_utc, last_success_utc, state_json FROM sync_checkpoints WHERE stream = 'anthropic_usage' AND state_json LIKE '%completeUntilUtc%'")) as { status: string; error_code: string | null; coverage_start_utc: number; coverage_end_utc: number; last_success_utc: number; state_json: string };

async function syncClaude() {
  return runSync(ctx, { provider: 'claude', source: 'official_api' });
}

async function dash(period: 'last7' | 'today' = 'last7', source: 'official_api' | 'all' = 'official_api'): Promise<DashboardDto> {
  return getDashboard(ctx, { period, source });
}

describe('공식 동기화: 부분 실패 복구', () => {
  const failures: [string, Handler, string][] = [
    ['잘못된 두 번째 페이지', (url) => (url.pathname.endsWith('/usage') ? (url.searchParams.get('page') ? json({ data: 'broken', has_more: false }) : json(antPage([], 'p2'))) : null) as Response, 'UPSTREAM_SCHEMA'],
    ['401', (url) => (url.pathname.endsWith('/usage') ? json({ error: { type: 'authentication_error' } }, 401) : null) as Response, 'INVALID_CREDENTIALS'],
    ['403', (url) => (url.pathname.endsWith('/usage') ? json({ error: { type: 'permission_error', message: 'no access' } }, 403) : null) as Response, 'PERMISSION_DENIED'],
    ['429', (url) => (url.pathname.endsWith('/usage') ? json({}, 429) : null) as Response, 'RATE_LIMITED'],
    ['5xx', (url) => (url.pathname.endsWith('/usage') ? json({}, 502) : null) as Response, 'UPSTREAM_UNAVAILABLE'],
    ['timeout', (url) => { if (url.pathname.endsWith('/usage')) throw new DOMException('timed out', 'TimeoutError'); return null as unknown as Response; }, 'UPSTREAM_TIMEOUT'],
    ['oversize', (url) => (url.pathname.endsWith('/usage') ? new Response('{}', { status: 200, headers: { 'content-length': String(17 * 1024 * 1024) } }) : null) as Response, 'UPSTREAM_LIMIT'],
    ['반복 cursor', (url) => (url.pathname.endsWith('/usage') ? json(antPage([], url.searchParams.get('page') ?? 'loop')) : null) as Response, 'UPSTREAM_SCHEMA'],
  ];

  it.each(failures)('%s → 기존 행·coverage 보존, stale + 오류 코드', async (_label, failure, code) => {
    await setup();
    ctx.fetch = mockFetch(antRouter([100, 50])).fetch;
    const ok = await syncClaude();
    expect(ok.status).toBe('ok');
    const rows = (await usageRows());
    const cp = (await usageCp());
    expect(rows).toHaveLength(2);
    expect(cp.status).toBe('ok');

    const failing = mockFetch(antRouter([999], [], failure));
    ctx.fetch = failing.fetch;
    const res = await syncClaude();
    const usage = res.results.find((r) => r.stream === 'anthropic_usage');
    expect(usage).toMatchObject({ state: 'stale', error: { code } });
    expect(res.results.find((r) => r.stream === 'anthropic_cost')?.state).toBe('empty'); // 다른 스트림은 성공
    expect(res.status).toBe('partial');
    expect((await usageRows())).toEqual(rows);
    const after = (await usageCp());
    expect(after).toMatchObject({ status: 'error', error_code: code, coverage_start_utc: cp.coverage_start_utc, coverage_end_utc: cp.coverage_end_utc, last_success_utc: cp.last_success_utc });
    // 대시보드는 과거 캐시를 보존하되 목표는 자료 부족
    const d = (await dash());
    expect(d.tokens.value).toBe(150);
    expect(d.cards.find((c) => c.provider === 'claude')?.connections.find((c) => c.stream === 'anthropic_usage')?.state).toBe('stale');
  });

  it('성공한 빈 스냅샷은 이전 범위의 행을 교체(제거)한다', async () => {
    await setup();
    ctx.fetch = mockFetch(antRouter([100, 50])).fetch;
    await syncClaude();
    ctx.fetch = mockFetch(antRouter([])).fetch;
    const res = await syncClaude();
    expect(res.results.find((r) => r.stream === 'anthropic_usage')?.state).toBe('empty');
    expect((await usageRows())).toEqual([]);
    expect((await dash()).tokens).toMatchObject({ value: 0 });
  });

  it('최신 정정은 합산이 아닌 교체, 동일 응답 반복 시 합계 동일', async () => {
    await setup();
    ctx.fetch = mockFetch(antRouter([100, 50], ['41280.000000'])).fetch;
    await syncClaude();
    await syncClaude();
    expect((await dash()).tokens.value).toBe(150);
    expect((await dash()).cost.costUsd).toBe('412.800000');
    ctx.fetch = mockFetch(antRouter([120, 50], ['50000.000000'])).fetch;
    await syncClaude();
    expect((await usageRows()).map((r) => (r as { tokens_total: number }).tokens_total)).toEqual([120, 50]);
    expect((await dash()).tokens.value).toBe(170);
    expect((await dash()).cost).toMatchObject({ costUsd: '500.000000', basis: 'reported_hourly' });
  });

  it('부분 실패한 제공사와 성공한 제공사는 격리된다', async () => {
    setup({ ...ANT_ENV, OPENAI_ADMIN_KEY: 'sk-admin-synthetic', OPENAI_ACCOUNT_ALIAS: 'team-a' });
    ctx.fetch = mockFetch((url, call, n) => (url.hostname === 'api.openai.com' ? json({}, 500) : antRouter([100])(url, call, n))).fetch;
    const res = await runSync(ctx, { source: 'official_api' });
    const state = Object.fromEntries(res.results.map((r) => [r.stream, r.state]));
    expect(state).toMatchObject({ openai_completions: 'error', openai_costs: 'error', anthropic_usage: 'ready', anthropic_cost: 'empty', google_vertex: 'not_configured' });
    expect(res.status).toBe('partial');
    expect((await dash('last7', 'official_api')).cards.find((c) => c.provider === 'claude')?.week.value).toBe(100);
  });

  it('재시도 상한(최초 1 + 2회)·Retry-After·남은 예산 초과 시 즉시 실패', async () => {
    await setup();
    const delays: number[] = [];
    ctx.sleep = async (msDelay) => {
      delays.push(msDelay);
    };
    let usageCalls = 0;
    ctx.fetch = mockFetch((url, call, n) => {
      if (url.pathname.endsWith('/usage')) {
        usageCalls++;
        return json({}, 429, { 'retry-after': '2' });
      }
      return antRouter([])(url, call, n);
    }).fetch;
    const res = await syncClaude();
    expect(usageCalls).toBe(3);
    expect(delays).toEqual([2000, 2000]);
    expect(res.results.find((r) => r.stream === 'anthropic_usage')).toMatchObject({ state: 'error', error: { code: 'RATE_LIMITED', retryable: true, retryAfterSec: 2 } });

    // Retry-After 가 제공사 예산(90초)을 넘기면 재시도 없이 즉시 실패
    usageCalls = 0;
    delays.length = 0;
    ctx.fetch = mockFetch((url, call, n) => {
      if (url.pathname.endsWith('/usage')) {
        usageCalls++;
        return json({}, 503, { 'retry-after': '120' });
      }
      return antRouter([])(url, call, n);
    }).fetch;
    const res2 = await syncClaude();
    expect(usageCalls).toBe(1);
    expect(delays).toEqual([]);
    expect(res2.results.find((r) => r.stream === 'anthropic_usage')?.error).toMatchObject({ code: 'UPSTREAM_UNAVAILABLE', retryAfterSec: 120 });

    // 일시 실패 후 성공하면 정상 반영
    let flaky = 0;
    ctx.fetch = mockFetch((url, call, n) => (url.pathname.endsWith('/usage') && flaky++ === 0 ? json({}, 500) : antRouter([7])(url, call, n))).fetch;
    const res3 = await syncClaude();
    expect(res3.results.find((r) => r.stream === 'anthropic_usage')?.state).toBe('ready');
  });

  it('계정 alias 전환 시 과거 scope 를 숨기고, 재전환하면 재사용한다', async () => {
    await setup();
    ctx.fetch = mockFetch(antRouter([100])).fetch;
    await syncClaude();
    expect((await dash()).tokens.value).toBe(100);

    ctx.env = () => readEnv({ ...ANT_ENV, ANTHROPIC_ACCOUNT_ALIAS: 'org-b' });
    const hidden = (await dash());
    expect(hidden.tokens.value).toBeNull();
    expect(hidden.cards.find((c) => c.provider === 'claude')?.connections.find((c) => c.stream === 'anthropic_usage')?.state).toBe('not_synced');
    ctx.fetch = mockFetch(antRouter([7, 7])).fetch;
    await syncClaude();
    expect((await dash()).tokens.value).toBe(14);

    ctx.env = () => readEnv(ANT_ENV); // org-a 로 복귀 → 재동기화 없이 기존 scope 재사용
    const back = (await dash());
    expect(back.tokens.value).toBe(100);
    expect(back.cards.find((c) => c.provider === 'claude')?.connections.find((c) => c.stream === 'anthropic_usage')?.state).toBe('ready');
  });

  it('Anthropic 24h 지연: 오늘 목표는 asOf 까지 계산, 최근 24h 포함 범위는 partial', async () => {
    await setup();
    (await ctx.db.run("INSERT INTO quota_configs VALUES ('claude','official_api','day','tokens',1000,0)"));
    const today = utc('2026-11-26T15:00:00Z'); // KST 11-27 00:00
    ctx.fetch = mockFetch((url, call, n) => {
      if (url.pathname.endsWith('/usage')) {
        const s = Date.parse(url.searchParams.get('starting_at') ?? '') / 1000;
        const e = Date.parse(url.searchParams.get('ending_at') ?? '') / 1000;
        return json(antPage(s <= today && today < e ? [antUsageItem(today, { model: 'm', uncached: 300, cacheRead: 0, output: 0 })] : [], null));
      }
      return antRouter([])(url, call, n);
    }).fetch;
    await syncClaude();
    const d = (await dash('today'));
    const goal = d.cards.find((c) => c.provider === 'claude')?.goals[0];
    expect(goal).toMatchObject({ status: 'within_limit', used: 300, asOfUtc: utc('2026-11-27T04:00:00Z') });
    expect(d.tokens).toMatchObject({ value: 300, coverage: 'partial' });
  });

  it('OpenAI 사용량도 동일하게 성공 후 실패 시 보존', async () => {
    setup({ OPENAI_ADMIN_KEY: 'sk-admin-synthetic', OPENAI_ACCOUNT_ALIAS: 'team-a' });
    ctx.fetch = mockFetch((url) => {
      if (url.pathname.endsWith('/costs')) return json(page([]));
      const s = Number(url.searchParams.get('start_time'));
      const e = Number(url.searchParams.get('end_time'));
      return json(page(s <= H && H < e ? [oaiUsageBucket(H, [{ model: 'gpt-x', input: 10, output: 5 }])] : []));
    }).fetch;
    await runSync(ctx, { provider: 'gpt' });
    expect((await dash()).tokens.value).toBe(15);
    ctx.fetch = mockFetch(() => json({}, 401)).fetch;
    const res = await runSync(ctx, { provider: 'gpt' });
    expect(res.status).toBe('failed');
    expect((await dash()).tokens.value).toBe(15);
  });
});
