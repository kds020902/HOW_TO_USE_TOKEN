// @vitest-environment jsdom
import fs from 'node:fs';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { createClient } from '@libsql/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/navigation')>();
  return { ...actual, useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }) };
});

import { GET as getSettingsRoute, PATCH as patchSettingsRoute } from '@/app/api/settings/route';
import { POST as testRoute } from '@/app/api/settings/test/route';
import { POST as syncRoute } from '@/app/api/sync/route';
import { GET as getProviderRoute } from '@/app/api/usage/[provider]/route';
import { GET as getUsageRoute } from '@/app/api/usage/route';
import ErrorPage from '@/app/error';
import DashboardPage from '@/app/page';
import ProviderPage from '@/app/providers/[provider]/page';
import SettingsPage from '@/app/settings/page';
import type { ApiResponse, DashboardDto, ProviderDto, SettingsDto, SourceStatus, SyncResponse } from '@/domain/types';
import { setContextForTests } from '@/server/context';
import { openFileDb } from '@/server/db/connection';
import { tryAcquire } from '@/server/sync/mutex';
import { makeContext, type TestContext, ms } from '../fixtures/factory';

const ORIGIN = 'http://127.0.0.1:3000';
// 2026-11-27(금) 14:30 KST
const NOW = ms('2026-11-27T05:30:00Z');

let ctx: TestContext;

beforeEach(async () => {
  ctx = await makeContext({ nowMs: NOW });
  setContextForTests(ctx);
});

afterEach(() => {
  setContextForTests(null);
  ctx.cleanup();
});

function get(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}${path}`, { headers: { host: '127.0.0.1:3000', ...headers } });
}

function send(path: string, method: 'PATCH' | 'POST', body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: { host: '127.0.0.1:3000', origin: ORIGIN, 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function json<T>(res: Response): Promise<ApiResponse<T>> {
  return (await res.json()) as ApiResponse<T>;
}

const providerParams = (provider: string) => ({ params: Promise.resolve({ provider }) });

async function enableDemo() {
  const res = await patchSettingsRoute(send('/api/settings', 'PATCH', { demoEnabled: true }));
  expect(res.status).toBe(200);
}

describe('API: 빈 상태와 DTO shape', () => {
  it('GET /api/usage 초기 빈 상태도 200, no-store, 모든 어댑터 소스 not_configured', async () => {
    const res = await getUsageRoute(get('/api/usage'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await json<DashboardDto>(res);
    if (!body.ok) throw new Error('expected ok');
    const d = body.data;
    expect(d.filter).toEqual({ period: 'today', source: 'all', demo: false });
    expect(d.timezone).toBe('Asia/Seoul');
    expect(d.tokens).toEqual({ value: null, coverage: 'unavailable', asOfUtc: null });
    expect(d.cost.costUsd).toBeNull();
    expect(d.combinedRemaining).toEqual({ percent: null, includedProviders: [] });
    expect(d.cards.map((c) => c.provider)).toEqual(['gemini', 'claude', 'gpt']);
    const states = d.cards.flatMap((c) => c.connections.map((s) => s.state));
    expect(states.length).toBeGreaterThanOrEqual(8);
    expect(new Set(states)).toEqual(new Set(['not_configured']));
    expect(d.cards[1]?.goals.map((g) => [g.metric, g.status])).toEqual([
      ['tokens', 'no_limit'],
      ['usd', 'no_limit'],
    ]);
    expect(d.cards[0]?.goals.map((g) => g.metric)).toEqual(['tokens']); // Gemini USD 목표 없음
    expect(d.history.map((h) => h.dateKst)).toEqual(['2026-11-27']);
  });

  it('local_cli 필터에서는 USD 목표와 비용이 숨겨진다', async () => {
    const body = await json<DashboardDto>(await getUsageRoute(get('/api/usage?period=month&source=local_cli')));
    if (!body.ok) throw new Error('expected ok');
    expect(body.data.cards.every((c) => c.goals.every((g) => g.metric === 'tokens'))).toBe(true);
    expect(body.data.cost.basis).toBeNull();
    expect(body.data.history).toHaveLength(27);
  });

  it.each([
    ['/api/usage?period=year'],
    ['/api/usage?source=web'],
    ['/api/usage?period=today&period=month'],
    ['/api/usage?unknown=1'],
  ])('입력 검증 %s → 400 INVALID_INPUT', async (path) => {
    const res = await getUsageRoute(get(path));
    expect(res.status).toBe(400);
    const body = await json<never>(res);
    expect(body).toEqual({ ok: false, error: { code: 'INVALID_INPUT', message: '요청 값이 올바르지 않습니다.', retryable: false } });
  });

  it('unknown provider → 404, limit·cursor 검증 → 400', async () => {
    const nf = await getProviderRoute(get('/api/usage/mistral'), providerParams('mistral'));
    expect(nf.status).toBe(404);
    expect((await json<never>(nf)).ok).toBe(false);
    for (const q of ['limit=0', 'limit=101', 'limit=abc', 'cursor=@@@', 'cursor=' + 'a'.repeat(513)]) {
      const res = await getProviderRoute(get(`/api/usage/claude?${q}`), providerParams('claude'));
      expect(res.status, q).toBe(400);
    }
    const ok = await getProviderRoute(get('/api/usage/claude?limit=100'), providerParams('claude'));
    expect(ok.status).toBe(200);
    const body = await json<ProviderDto>(ok);
    if (!body.ok) throw new Error('expected ok');
    expect(body.data.hourly).toHaveLength(24);
    expect(body.data.weekdays.map((w) => w.isoWeekday)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(body.data.rows).toEqual([]);
    expect(body.data.nextCursor).toBeNull();
    expect(body.data.breakdown.cacheEfficiencyPct).toBeNull();
  });
});

describe('API: Host / Origin 검증', () => {
  it('GET 도 loopback Host 만 허용', async () => {
    expect((await getUsageRoute(get('/api/usage', { host: 'evil.example' }))).status).toBe(403);
    expect((await getUsageRoute(get('/api/usage', { host: 'localhost:3000' }))).status).toBe(200);
    expect((await getUsageRoute(get('/api/usage', { host: '[::1]:3000' }))).status).toBe(200);
    // forwarded 헤더는 무시
    expect((await getUsageRoute(get('/api/usage', { host: 'evil.example', 'x-forwarded-host': '127.0.0.1:3000' }))).status).toBe(403);
  });

  it.each([
    ['Origin 누락', { origin: '' }],
    ['다른 포트', { origin: 'http://127.0.0.1:4000' }],
    ['다른 호스트', { origin: 'http://localhost:3000' }],
    ['외부 출처', { origin: 'https://evil.example' }],
    ['다른 scheme', { origin: 'https://127.0.0.1:3000' }],
    ['null origin', { origin: 'null' }],
    ['비 loopback Host', { host: 'evil.example:3000', origin: 'http://evil.example:3000' }],
  ])('unsafe method: %s → 403', async (_label, headers) => {
    const h: Record<string, string> = { ...headers };
    const req = send('/api/settings', 'PATCH', { demoEnabled: true }, h);
    if (h.origin === '') {
      const stripped = new Headers(req.headers);
      stripped.delete('origin');
      const res = await patchSettingsRoute(new Request(req.url, { method: 'PATCH', headers: stripped, body: '{"demoEnabled":true}' }));
      expect(res.status).toBe(403);
    } else {
      expect((await patchSettingsRoute(req)).status).toBe(403);
    }
    for (const route of [syncRoute, testRoute]) {
      const r = await route(send('/api/sync', 'POST', { provider: 'claude', source: 'local_cli' }, { origin: 'https://evil.example' }));
      expect(r.status).toBe(403);
    }
  });

  it('미디어 타입·크기·JSON 형식 오류', async () => {
    expect((await patchSettingsRoute(send('/api/settings', 'PATCH', { demoEnabled: true }, { 'content-type': 'text/plain' }))).status).toBe(415);
    const big = JSON.stringify({ demoEnabled: true, pad: 'x'.repeat(40 * 1024) });
    expect((await patchSettingsRoute(send('/api/settings', 'PATCH', big))).status).toBe(413);
    expect((await patchSettingsRoute(send('/api/settings', 'PATCH', '{not json'))).status).toBe(400);
    expect((await syncRoute(send('/api/sync', 'POST', '[]'))).status).toBe(400);
  });
});

describe('API: settings PATCH 검증', () => {
  it.each([
    ['빈 patch', {}],
    ['빈 quotas', { quotas: [] }],
    ['관계없는 필드', { demoEnabled: true, extra: 1 }],
    ['중복 quota 키', { quotas: [
      { provider: 'gpt', sourceScope: 'all', period: 'day', metric: 'tokens', limit: 10 },
      { provider: 'gpt', sourceScope: 'all', period: 'day', metric: 'tokens', limit: 20 },
    ] }],
    ['Gemini USD', { quotas: [{ provider: 'gemini', sourceScope: 'official_api', period: 'day', metric: 'usd', limit: '1' }] }],
    ['USD all 범위', { quotas: [{ provider: 'gpt', sourceScope: 'all', period: 'day', metric: 'usd', limit: '1' }] }],
    ['USD 7자리 소수', { quotas: [{ provider: 'gpt', sourceScope: 'official_api', period: 'day', metric: 'usd', limit: '1.0000001' }] }],
    ['USD 숫자 타입', { quotas: [{ provider: 'gpt', sourceScope: 'official_api', period: 'day', metric: 'usd', limit: 1 }] }],
    ['USD 0', { quotas: [{ provider: 'gpt', sourceScope: 'official_api', period: 'day', metric: 'usd', limit: '0' }] }],
    ['토큰 소수', { quotas: [{ provider: 'gpt', sourceScope: 'all', period: 'day', metric: 'tokens', limit: 1.5 }] }],
    ['토큰 문자열', { quotas: [{ provider: 'gpt', sourceScope: 'all', period: 'day', metric: 'tokens', limit: '10' }] }],
    ['상대경로', { localRoots: { claude: 'logs\\claude' } }],
    ['UNC 경로', { localRoots: { claude: '\\\\server\\share\\logs' } }],
    ['장치 경로', { localRoots: { claude: '\\\\?\\C:\\logs' } }],
    ['환경변수 표현', { localRoots: { claude: '%USERPROFILE%\\.claude' } }],
    ['NUL 포함', { localRoots: { claude: 'C:\\logs\u0000x' } }],
    ['미등록 provider 키', { localRoots: { mistral: 'C:\\x' } }],
  ])('%s → 400', async (_label, body) => {
    const res = await patchSettingsRoute(send('/api/settings', 'PATCH', body));
    expect(res.status).toBe(400);
  });

  it('유효한 patch 는 한 트랜잭션으로 저장되고 SettingsDto 반환 (없는 절대경로도 저장 가능)', async () => {
    const missing = process.platform === 'win32' ? 'C:\\definitely-missing-aud-root' : '/definitely-missing-aud-root';
    const res = await patchSettingsRoute(
      send('/api/settings', 'PATCH', {
        localRoots: { claude: missing },
        quotas: [
          { provider: 'claude', sourceScope: 'official_api', period: 'week', metric: 'usd', limit: '25.5' },
          { provider: 'gemini', sourceScope: 'local_cli', period: 'day', metric: 'tokens', limit: 5000 },
        ],
      }),
    );
    expect(res.status).toBe(200);
    const body = await json<SettingsDto>(res);
    if (!body.ok) throw new Error('expected ok');
    expect(body.data.localRoots!.claude).toEqual({ configured: missing, effective: missing, detected: false });
    expect(body.data.quotas.map((q) => q.limit)).toEqual(['25.500000', 5000]);
    // 자동 root 복원
    const restore = await json<SettingsDto>(await patchSettingsRoute(send('/api/settings', 'PATCH', { localRoots: { claude: null } })));
    if (!restore.ok) throw new Error('expected ok');
    expect(restore.data.localRoots!.claude.configured).toBeNull();
  });

  it('GET /api/settings: 키 원문은 응답에 포함되지 않고 설정 여부만', async () => {
    setContextForTests(null);
    ctx.cleanup();
    ctx = await makeContext({
      nowMs: NOW,
      env: { OPENAI_ADMIN_KEY: 'sk-admin-CANARY-123', OPENAI_ACCOUNT_ALIAS: 'team-canary', ANTHROPIC_ADMIN_KEY: 'sk-ant-admin-CANARY' },
    });
    setContextForTests(ctx);
    const res = await getSettingsRoute(get('/api/settings'));
    const text = await res.text();
    expect(text).not.toContain('CANARY');
    expect(text).not.toContain('team-canary');
    const body = JSON.parse(text) as ApiResponse<SettingsDto>;
    if (!body.ok) throw new Error('expected ok');
    expect(body.data.officialConfigured).toEqual({ gemini: false, claude: false, gpt: true });
    expect(body.data.localRoots!.claude.detected).toBe(false);
    expect(body.data.localRoots!.claude.effective.startsWith(ctx.homeDir)).toBe(true);
    // Phase 3: 키 + alias 가 있는 OpenAI 공식 스트림만 활성(not_synced), alias 없는 Anthropic 은 미설정
    const byStream = Object.fromEntries(body.data.sourceStatuses.map((s) => [s.stream, s.state]));
    expect(byStream).toMatchObject({
      openai_completions: 'not_synced',
      openai_costs: 'not_synced',
      anthropic_usage: 'not_configured',
      anthropic_cost: 'not_configured',
      google_vertex: 'not_configured',
    });
    expect((await getSettingsRoute(get('/api/settings?x=1'))).status).toBe(400);
  });
});

describe('API: Demo 모드', () => {
  it('Demo 는 요청 시계 기준 합성 데이터이며 실데이터 DB 에 기록하지 않는다', async () => {
    await enableDemo();
    const body = await json<DashboardDto>(await getUsageRoute(get('/api/usage?period=last7&source=local_cli')));
    if (!body.ok) throw new Error('expected ok');
    const d = body.data;
    expect(d.filter).toEqual({ period: 'last7', source: 'all', demo: true }); // source 정규화
    expect(d.tokens.value).toBeGreaterThan(0);
    expect(d.cost.basis).toBe('demo');
    expect(d.history.map((h) => h.dateKst)).toEqual([
      '2026-11-21', '2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27',
    ]);
    expect(d.cards.flatMap((c) => c.connections).every((s) => s.state === 'disabled_demo')).toBe(true);
    expect(d.combinedRemaining.includedProviders).toEqual(['gemini', 'claude', 'gpt']);
    expect(d.cards.every((c) => c.weeklyBurn[0]?.status !== 'no_limit')).toBe(true);
    expect((await ctx.db.get('SELECT COUNT(*) AS n FROM usage_buckets'))).toEqual({ n: 0 });

    // 시계를 하루 옮기면 데모 날짜도 함께 이동하며 같은 시각에는 같은 결과
    const again = await json<DashboardDto>(await getUsageRoute(get('/api/usage?period=last7')));
    if (!again.ok) throw new Error('expected ok');
    expect(again.data.tokens).toEqual(d.tokens);
    ctx.setNow(NOW + 86400_000);
    const moved = await json<DashboardDto>(await getUsageRoute(get('/api/usage?period=last7')));
    if (!moved.ok) throw new Error('expected ok');
    expect(moved.data.history.at(-1)?.dateKst).toBe('2026-11-28');
  });

  it('Demo 제공사 상세: 모델 2개 이상, cursor 페이지, 다른 필터의 cursor 는 400', async () => {
    await enableDemo();
    const first = await json<ProviderDto>(await getProviderRoute(get('/api/usage/claude?period=last7&limit=5'), providerParams('claude')));
    if (!first.ok) throw new Error('expected ok');
    const p = first.data;
    expect(p.models.length).toBeGreaterThanOrEqual(2);
    expect(p.rows).toHaveLength(5);
    expect(p.nextCursor).not.toBeNull();
    expect(p.breakdown.cacheEfficiencyPct).not.toBeNull();
    expect(p.cost.basis).toBe('demo');
    const sorted = [...p.rows].sort((a, b) => b.startUtc - a.startUtc || (a.id < b.id ? 1 : -1));
    expect(p.rows).toEqual(sorted);
    const cursor = p.nextCursor as string;
    const second = await json<ProviderDto>(
      await getProviderRoute(get(`/api/usage/claude?period=last7&limit=5&cursor=${cursor}`), providerParams('claude')),
    );
    if (!second.ok) throw new Error('expected ok');
    expect(second.data.rows).toHaveLength(5);
    const ids = new Set(p.rows.map((r) => r.id));
    expect(second.data.rows.some((r) => ids.has(r.id))).toBe(false);
    expect((second.data.rows[0]?.startUtc ?? 0) <= (p.rows.at(-1)?.startUtc ?? 0)).toBe(true);
    const mismatch = await getProviderRoute(get(`/api/usage/claude?period=month&cursor=${cursor}`), providerParams('claude'));
    expect(mismatch.status).toBe(400);
    const otherProvider = await getProviderRoute(get(`/api/usage/gpt?period=last7&cursor=${cursor}`), providerParams('gpt'));
    expect(otherProvider.status).toBe(400);
    const gemini = await json<ProviderDto>(await getProviderRoute(get('/api/usage/gemini?period=today'), providerParams('gemini')));
    if (!gemini.ok) throw new Error('expected ok');
    expect(gemini.data.cost.costUsd).toBeNull();
    expect(gemini.data.breakdown.reasoning.value).toBeGreaterThan(0);
  });
});

describe('API: sync / 연결 test / 상태 코드', () => {
  it('Live: 미설정 소스만 있으면 skipped + NOT_CONFIGURED, Demo: disabled_demo', async () => {
    const res = await syncRoute(send('/api/sync', 'POST', {}));
    expect(res.status).toBe(200);
    const body = await json<SyncResponse>(res);
    if (!body.ok) throw new Error('expected ok');
    expect(body.data.status).toBe('skipped');
    expect(body.data.results.length).toBeGreaterThanOrEqual(8);
    expect(body.data.results.every((r) => r.state === 'not_configured' && r.error?.code === 'NOT_CONFIGURED')).toBe(true);
    const one = await json<SyncResponse>(await syncRoute(send('/api/sync', 'POST', { provider: 'gpt', source: 'local_cli' })));
    if (!one.ok) throw new Error('expected ok');
    expect(one.data.results.map((r) => r.stream)).toEqual(['codex_rollout']);
    expect((await syncRoute(send('/api/sync', 'POST', { provider: 'mistral' }))).status).toBe(400);

    const t = await json<{ statuses: SourceStatus[] }>(await testRoute(send('/api/settings/test', 'POST', { provider: 'claude', source: 'official_api' })));
    if (!t.ok) throw new Error('expected ok');
    expect(t.data.statuses.map((s) => [s.stream, s.state])).toEqual([
      ['anthropic_usage', 'not_configured'],
      ['anthropic_cost', 'not_configured'],
    ]);
    expect((await testRoute(send('/api/settings/test', 'POST', { provider: 'claude' }))).status).toBe(400);

    await enableDemo();
    const demo = await json<SyncResponse>(await syncRoute(send('/api/sync', 'POST', {})));
    if (!demo.ok) throw new Error('expected ok');
    expect(demo.data.status).toBe('skipped');
    expect(demo.data.results.every((r) => r.state === 'disabled_demo')).toBe(true);
    const demoTest = await json<{ statuses: SourceStatus[] }>(await testRoute(send('/api/settings/test', 'POST', { provider: 'gpt', source: 'local_cli' })));
    if (!demoTest.ok) throw new Error('expected ok');
    expect(demoTest.data.statuses.map((s) => s.state)).toEqual(['disabled_demo']);
  });

  it('중복 동기화·설정 쓰기는 409 SYNC_IN_PROGRESS', async () => {
    const release = tryAcquire();
    expect(release).not.toBeNull();
    try {
      const res = await syncRoute(send('/api/sync', 'POST', {}));
      expect(res.status).toBe(409);
      expect((await json<never>(res)).ok).toBe(false);
      expect((await patchSettingsRoute(send('/api/settings', 'PATCH', { demoEnabled: true }))).status).toBe(409);
      expect((await testRoute(send('/api/settings/test', 'POST', { provider: 'gpt', source: 'local_cli' }))).status).toBe(409);
    } finally {
      release?.();
    }
    expect((await syncRoute(send('/api/sync', 'POST', {}))).status).toBe(200);
  });

  it('DB 잠금은 503 DB_BUSY(retryable), DB 오류는 500 INTERNAL (원문 비노출)', async () => {
    const original = ctx.db;
    ctx.db = await openFileDb(`file:${ctx.dbFile}`, { busyTimeoutMs: 0 });
    const locker = createClient({ url: `file:${ctx.dbFile}` });
    const lockTx = await locker.transaction('write');
    try {
      const res = await patchSettingsRoute(send('/api/settings', 'PATCH', { demoEnabled: true }));
      expect(res.status).toBe(503);
      expect(await json<never>(res)).toEqual({
        ok: false,
        error: { code: 'DB_BUSY', message: '데이터베이스가 사용 중입니다. 잠시 후 다시 시도하세요.', retryable: true },
      });
    } finally {
      await lockTx.rollback();
      lockTx.close();
      locker.close();
      ctx.db.close();
      ctx.db = original;
    }
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    ctx.db.close();
    const res = await getUsageRoute(get('/api/usage'));
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: false, error: { code: 'INTERNAL', message: '내부 오류가 발생했습니다.', retryable: false } });
    expect(text).not.toContain(ctx.dir.replace(/\\/g, '\\\\'));
    expect(errSpy).toHaveBeenCalled();
  });
});

describe('UI: 세 페이지', () => {
  it('대시보드 빈 상태: 설정 링크와 미설정 연결 표시', async () => {
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByText(/아직 연결된 사용량 데이터가 없습니다/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '설정으로 이동' })).toHaveAttribute('href', '/settings');
    expect(screen.getByTestId('kpi-tokens')).toHaveTextContent('—');
    const claude = screen.getByTestId('provider-card-claude');
    expect(within(claude).getAllByText('미설정').length).toBeGreaterThan(0);
    expect(within(claude).getByRole('link', { name: /상세/ })).toHaveAttribute('href', '/providers/claude?period=today&source=all');
  });

  it('필터: 잘못된 쿼리는 기본값, last7 은 주간 목표 라벨', async () => {
    const { unmount } = render(await DashboardPage({ searchParams: Promise.resolve({ period: 'bogus', source: ['a', 'b'] }) }));
    expect(screen.getByRole('link', { name: '오늘' })).toHaveAttribute('aria-current', 'page');
    unmount();
    render(await DashboardPage({ searchParams: Promise.resolve({ period: 'last7', source: 'official_api' }) }));
    expect(screen.getByRole('link', { name: '최근 7일' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: '공식 API' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: '이번 달' })).toHaveAttribute('href', '/?period=month&source=official_api');
    expect(screen.getAllByText(/이번 주 \(월–일\)/).length).toBeGreaterThan(0);
  });

  it('대시보드 Demo: 데모 배지, 하위 소스 필터 비활성, 데이터 표', async () => {
    await enableDemo();
    render(await DashboardPage({ searchParams: Promise.resolve({ period: 'last7', source: 'local_cli' }) }));
    expect(screen.getByText('데모 데이터')).toBeInTheDocument();
    expect(screen.queryByText(/아직 연결된 사용량 데이터가 없습니다/)).not.toBeInTheDocument();
    const sourceNav = screen.getByRole('navigation', { name: '소스' });
    expect(within(sourceNav).getByText('로컬 CLI')).toHaveAttribute('aria-disabled', 'true');
    expect(within(sourceNav).getByRole('link', { name: '전체' })).toHaveAttribute('aria-current', 'page');
    const table = screen.getByTestId('history-table');
    expect(within(table).getAllByRole('row')).toHaveLength(8);
    expect(screen.getByTestId('kpi-cost').textContent).toMatch(/^\$/);
  });

  it('제공사 상세: unknown provider 는 notFound, Demo 렌더링', async () => {
    await expect(
      ProviderPage({ params: Promise.resolve({ provider: 'mistral' }), searchParams: Promise.resolve({}) }),
    ).rejects.toMatchObject({ digest: expect.stringContaining('404') });
    await enableDemo();
    render(await ProviderPage({ params: Promise.resolve({ provider: 'gpt' }), searchParams: Promise.resolve({ period: 'month' }) }));
    expect(screen.getByRole('heading', { name: 'OpenAI GPT' })).toBeInTheDocument();
    expect(within(screen.getByTestId('model-table')).getAllByRole('row').length).toBeGreaterThanOrEqual(3);
    expect(screen.getByTestId('recent-rows')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '더 보기' })).toBeInTheDocument();
    expect(screen.getByTestId('cache-efficiency').textContent).toMatch(/%$/);
  });

  it('제공사 상세 빈 상태', async () => {
    render(await ProviderPage({ params: Promise.resolve({ provider: 'claude' }), searchParams: Promise.resolve({}) }));
    expect(screen.getByText('이 제공사의 연결된 사용량 데이터가 없습니다.')).toBeInTheDocument();
    expect(screen.getByText('표시할 행이 없습니다')).toBeInTheDocument();
  });

  it('설정: 로그 경로 오류(LOG_ROOT_MISSING)·미설정 키·데모 토글', async () => {
    fs.mkdirSync(`${ctx.homeDir}/.claude`, { recursive: true });
    render(await SettingsPage());
    expect(screen.getByRole('switch')).not.toBeChecked();
    expect(screen.getAllByText('LOG_ROOT_MISSING')).toHaveLength(2); // codex, gemini 없음
    expect(screen.getAllByText('감지됨')).toHaveLength(1); // .claude 존재
    expect(within(screen.getByTestId('connection-gpt')).getByText(/공식 키: 미설정/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /전체 동기화/ })).toBeEnabled();
    expect(screen.getByLabelText('Google Gemini 일 USD · 공식 API')).toBeDisabled();
  });

  it('설정 Demo: 동기화·연결 테스트 비활성', async () => {
    await enableDemo();
    render(await SettingsPage());
    expect(screen.getByRole('switch')).toBeChecked();
    expect(screen.getByRole('button', { name: /전체 동기화/ })).toBeDisabled();
    expect(screen.getAllByRole('button', { name: '공식 API 연결 테스트' }).every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
  });

  it('DB 전체 실패: 페이지는 오류를 던지고 오류 화면은 재시도 버튼 제공', async () => {
    ctx.db.close();
    await expect(DashboardPage({ searchParams: Promise.resolve({}) })).rejects.toThrow();
    await expect(SettingsPage()).rejects.toThrow();
    const reset = vi.fn();
    render(<ErrorPage error={new Error('x')} reset={reset} />);
    expect(screen.getByRole('alert')).toHaveTextContent('데이터를 불러오지 못했습니다');
    fireEvent.click(screen.getByRole('button', { name: /다시 시도/ }));
    expect(reset).toHaveBeenCalledTimes(1);
  });
});
