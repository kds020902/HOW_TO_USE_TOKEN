// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { render, screen } from '@testing-library/react';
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
import DashboardPage from '@/app/page';
import ProviderPage from '@/app/providers/[provider]/page';
import type { ApiResponse, DashboardDto, ProviderDto, SettingsDto, SourceStatus, SyncResponse } from '@/domain/types';
import { setContextForTests } from '@/server/context';
import { makeContext, type TestContext, ms } from '../fixtures/factory';
import { claudeLine, claudeUserLine, lines, writeLog } from '../fixtures/local-logs';

const ORIGIN = 'http://127.0.0.1:3000';
const NOW = ms('2026-11-27T05:30:00Z'); // 금 14:30 KST
const CANARY_SESSION = 'CANARY-SESSION-ID-7f3a';
const CANARY_PROMPT = 'CANARY-PROMPT-TEXT-비밀';
const CANARY_PROJECT = 'canary-project-dir';

let ctx: TestContext;
let logFile: string;

function get(p: string): Request {
  return new Request(`${ORIGIN}${p}`, { headers: { host: '127.0.0.1:3000' } });
}
function post(p: string, body: unknown, method: 'POST' | 'PATCH' = 'POST'): Request {
  return new Request(`${ORIGIN}${p}`, {
    method,
    headers: { host: '127.0.0.1:3000', origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}
async function data<T>(res: Response): Promise<T> {
  const body = (await res.json()) as ApiResponse<T>;
  if (!body.ok) throw new Error(`api error ${body.error.code}`);
  return body.data;
}

/** 응답·렌더링 결과에 로그 본문/경로/식별자가 없어야 한다 */
function expectNoLeak(text: string) {
  expect(text).not.toContain(CANARY_SESSION);
  expect(text).not.toContain(CANARY_PROMPT);
  expect(text).not.toContain(CANARY_PROJECT);
  expect(text).not.toContain('합성 응답 텍스트');
  expect(text.toLowerCase()).not.toContain(ctx.homeDir.toLowerCase().replace(/\\/g, '\\\\'));
  expect(text.toLowerCase()).not.toContain(ctx.homeDir.toLowerCase());
}

beforeEach(async () => {
  ctx = await makeContext({ nowMs: NOW });
  setContextForTests(ctx);
  // 세 CLI 가운데 Claude Code 만 존재, 공식 키 0개
  logFile = writeLog(
    path.join(ctx.homeDir, '.claude'),
    `projects/${CANARY_PROJECT}/${CANARY_SESSION}.jsonl`,
    lines(
      claudeUserLine(CANARY_SESSION, '2026-11-27T01:00:00Z', CANARY_PROMPT),
      claudeLine({ sessionId: CANARY_SESSION, messageId: 'msg-1', ts: '2026-11-27T01:00:05Z', input: 100, output: 50, cacheRead: 300, cacheWrite: 50, text: CANARY_PROMPT }),
      claudeLine({ sessionId: CANARY_SESSION, messageId: 'msg-1', ts: '2026-11-27T01:00:06Z', input: 100, output: 50, cacheRead: 300, cacheWrite: 50, text: CANARY_PROMPT }),
      claudeLine({ sessionId: CANARY_SESSION, messageId: 'msg-2', ts: '2026-11-26T23:00:00Z', input: 20, output: 10, cacheRead: 0, cacheWrite: 0, model: 'claude-test-small' }),
      // 어제(KST 11-26) 사용
      claudeLine({ sessionId: CANARY_SESSION, messageId: 'msg-0', ts: '2026-11-25T03:00:00Z', input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 }),
    ),
  );
});

afterEach(() => {
  setContextForTests(null);
  ctx.cleanup();
});

describe('로컬 전용 대시보드 (키 0개, Claude Code 만 존재)', () => {
  it('동기화 전: Claude 로컬은 not_synced, 나머지는 not_configured', async () => {
    const d = await data<DashboardDto>(await getUsageRoute(get('/api/usage?source=local_cli')));
    const states = Object.fromEntries(d.cards.flatMap((c) => c.connections.map((s) => [s.stream, s.state])));
    expect(states.claude_transcript).toBe('not_synced');
    expect(states.codex_rollout).toBe('not_configured');
    expect(states.gemini_chat).toBe('not_configured');
    expect(states.anthropic_usage).toBe('not_configured');
    expect(d.tokens.value).toBeNull();
  });

  it('동기화 후 Local KPI·상태·요약, Local→All 동일, 공식 API 보기는 null', async () => {
    const sync = await syncRoute(post('/api/sync', {}));
    const syncText = await sync.text();
    expectNoLeak(syncText);
    const s = (JSON.parse(syncText) as ApiResponse<SyncResponse>);
    if (!s.ok) throw new Error('sync failed');
    expect(s.data.status).toBe('ok');
    expect(s.data.results.find((r) => r.stream === 'claude_transcript')).toMatchObject({ state: 'ready', writtenRows: 3 });
    expect(s.data.results.filter((r) => r.state === 'not_configured').map((r) => r.stream).sort()).toEqual(
      ['anthropic_cost', 'anthropic_usage', 'codex_rollout', 'gemini_chat', 'google_vertex', 'openai_completions', 'openai_costs'].sort(),
    );

    const local = await data<DashboardDto>(await getUsageRoute(get('/api/usage?period=today&source=local_cli')));
    // 오늘(KST 11-27): msg-1(500) + msg-2(30, 11-26 23:00Z = 11-27 08:00 KST)
    expect(local.tokens).toEqual({ value: 530, coverage: 'complete', asOfUtc: NOW / 1000 });
    expect(local.cost.costUsd).toBeNull();
    const claude = local.cards.find((c) => c.provider === 'claude');
    expect(claude?.today.value).toBe(530);
    expect(claude?.week.value).toBe(1530); // 월요일(11-23)부터
    expect(claude?.connections.find((c) => c.stream === 'claude_transcript')?.state).toBe('ready');
    expect(local.cards.find((c) => c.provider === 'gpt')?.today.value).toBeNull();

    const all = await data<DashboardDto>(await getUsageRoute(get('/api/usage?period=today&source=all')));
    expect(all.tokens.value).toBe(530);
    expect(all.tokens.coverage).toBe('complete');
    const official = await data<DashboardDto>(await getUsageRoute(get('/api/usage?period=today&source=official_api')));
    expect(official.tokens.value).toBeNull();

    const last7 = await data<DashboardDto>(await getUsageRoute(get('/api/usage?period=last7&source=local_cli')));
    expect(last7.history.find((h) => h.dateKst === '2026-11-25')?.byProvider.claude.value).toBe(1000);
    expect(last7.history.find((h) => h.dateKst === '2026-11-24')?.byProvider.claude.value).toBe(0); // 완전 스캔된 빈 날
    expect(last7.history.find((h) => h.dateKst === '2026-11-24')?.byProvider.gpt.value).toBeNull(); // 미설정
  });

  it('로컬 목표·burn, 모델 비중·캐시 효율·sessionRef', async () => {
    await syncRoute(post('/api/sync', {}));
    const patch = await patchSettingsRoute(
      post('/api/settings', { quotas: [{ provider: 'claude', sourceScope: 'local_cli', period: 'day', metric: 'tokens', limit: 1000 }] }, 'PATCH'),
    );
    expect(patch.status).toBe(200);
    const d = await data<DashboardDto>(await getUsageRoute(get('/api/usage?period=today&source=local_cli')));
    const goal = d.cards.find((c) => c.provider === 'claude')?.goals[0];
    expect(goal).toMatchObject({ status: 'within_limit', used: 530, remaining: 470, remainingPct: 47 });
    expect(d.combinedRemaining).toEqual({ percent: 47, includedProviders: ['claude'] });
    // all 범위 토큰 목표는 별도 키 → 미설정
    const all = await data<DashboardDto>(await getUsageRoute(get('/api/usage?period=today&source=all')));
    expect(all.cards.find((c) => c.provider === 'claude')?.goals[0]?.status).toBe('no_limit');

    const res = await getProviderRoute(get('/api/usage/claude?period=last7&source=local_cli'), { params: Promise.resolve({ provider: 'claude' }) });
    const text = await res.text();
    expectNoLeak(text);
    const p = (JSON.parse(text) as ApiResponse<ProviderDto>);
    if (!p.ok) throw new Error('provider failed');
    expect(p.data.models.map((m) => m.model)).toEqual(['claude-test-model', 'claude-test-small']);
    expect(p.data.models[0]?.requests.value).toBe(2);
    // cache 효율 = 300 / (1000+100+300+50+20)
    expect(p.data.breakdown.cacheEfficiencyPct).toBeCloseTo((100 * 300) / 1470);
    expect(p.data.rows).toHaveLength(3);
    for (const r of p.data.rows) {
      expect(r).toMatchObject({ source: 'local_cli', granularity: 'event', metric: 'usage', costUsd: null });
      expect(r.sessionRef).toMatch(/^[0-9a-f]{12}$/);
    }
  });

  it('중복 읽기·보존 만료(파일 삭제) 후에도 KPI 유지', async () => {
    await syncRoute(post('/api/sync', {}));
    await syncRoute(post('/api/sync', {}));
    const once = await data<DashboardDto>(await getUsageRoute(get('/api/usage?period=month&source=local_cli')));
    expect(once.tokens.value).toBe(1530);
    fs.rmSync(logFile);
    const after = await data<SyncResponse>(await syncRoute(post('/api/sync', { provider: 'claude', source: 'local_cli' })));
    expect(after.results).toHaveLength(1);
    expect(after.results[0]?.state).toBe('ready');
    const kept = await data<DashboardDto>(await getUsageRoute(get('/api/usage?period=month&source=local_cli')));
    expect(kept.tokens.value).toBe(1530);
    // 로그 폴더 자체가 사라져도 (이력이 있으므로) stale 로 보존
    fs.rmSync(path.join(ctx.homeDir, '.claude'), { recursive: true, force: true });
    const gone = await data<SyncResponse>(await syncRoute(post('/api/sync', { provider: 'claude' })));
    expect(gone.results.find((r) => r.stream === 'claude_transcript')).toMatchObject({ state: 'stale', error: { code: 'LOG_ROOT_MISSING' } });
    const stale = await data<DashboardDto>(await getUsageRoute(get('/api/usage?period=month&source=local_cli')));
    expect(stale.tokens).toMatchObject({ value: 1530, coverage: 'partial' });
    expect(stale.cards.find((c) => c.provider === 'claude')?.goals[0]?.status).toBe('no_limit');
  });

  it('로컬 연결 테스트는 root 탐색만 하고 usage 를 소비하지 않는다 (probe 상태 별도)', async () => {
    const t = await data<{ statuses: SourceStatus[] }>(await testRoute(post('/api/settings/test', { provider: 'claude', source: 'local_cli' })));
    expect(t.statuses).toMatchObject([{ stream: 'claude_transcript', state: 'ready', error: null }]);
    const missing = await data<{ statuses: SourceStatus[] }>(await testRoute(post('/api/settings/test', { provider: 'gemini', source: 'local_cli' })));
    expect(missing.statuses[0]).toMatchObject({ state: 'error', error: { code: 'LOG_ROOT_MISSING' } });
    expect((await ctx.db.get('SELECT COUNT(*) AS n FROM usage_buckets'))).toEqual({ n: 0 });
    const s = await data<SettingsDto>(await getSettingsRoute(get('/api/settings')));
    expect(s.sourceStatuses.find((x) => x.stream === 'claude_transcript')?.state).toBe('not_synced');
    expect(s.probeStatuses.find((x) => x.stream === 'claude_transcript')?.state).toBe('ready');
  });

  it('렌더링된 페이지에 로그 본문·경로·식별자가 노출되지 않는다', async () => {
    await syncRoute(post('/api/sync', {}));
    const { container, unmount } = render(await DashboardPage({ searchParams: Promise.resolve({ source: 'local_cli' }) }));
    expect(screen.getByTestId('kpi-tokens')).toHaveTextContent('530');
    expect(screen.getByText(/CLI 보존 기간 밖의 미수집 사용량은 알 수 없습니다/)).toBeInTheDocument();
    expectNoLeak(container.innerHTML);
    unmount();
    const page = render(await ProviderPage({ params: Promise.resolve({ provider: 'claude' }), searchParams: Promise.resolve({ period: 'last7', source: 'local_cli' }) }));
    expect(screen.getByTestId('provider-tokens')).toHaveTextContent('1,530');
    expectNoLeak(page.container.innerHTML);
  });
});
