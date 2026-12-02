// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { render } from '@testing-library/react';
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
import SettingsPage from '@/app/settings/page';
import { setContextForTests } from '@/server/context';
import { makeContext, type TestContext, ms } from '../fixtures/factory';
import { antPage, json, mockFetch } from '../fixtures/official-mock';

// 합성 비밀값 canary (실제 키 아님)
const OPENAI_KEY = 'sk-admin-CANARY-openai-0f9e8d7c';
const ANT_KEY = 'sk-ant-admin01-CANARY-anthropic-1a2b3c';
const ALIAS = 'CANARY-ALIAS-team';
const GCP_PRIVATE = '-----BEGIN PRIVATE KEY-----\nCANARYPRIVATEKEYMATERIAL\n-----END PRIVATE KEY-----';
const UPSTREAM_RAW = 'UPSTREAM-RAW-CANARY-detail';
const CANARIES = [OPENAI_KEY, ANT_KEY, ALIAS, 'CANARY-openai', 'CANARY-anthropic', 'CANARYPRIVATEKEYMATERIAL', 'BEGIN PRIVATE KEY', UPSTREAM_RAW, 'Bearer '];

const ORIGIN = 'http://127.0.0.1:3000';
let ctx: TestContext;
let logs: string[];

function get(p: string) {
  return new Request(`${ORIGIN}${p}`, { headers: { host: '127.0.0.1:3000' } });
}
function mutate(p: string, body: unknown, origin = ORIGIN, method: 'POST' | 'PATCH' = 'POST') {
  return new Request(`${ORIGIN}${p}`, { method, headers: { host: '127.0.0.1:3000', origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
}
/** 비밀값 canary 는 어디에도 없어야 한다. 로컬 전체 경로는 설정 화면/설정 API 에서만 허용 (SPEC 2.1) */
function expectClean(text: string, where: string, opts: { allowLocalPaths?: boolean } = {}) {
  for (const c of CANARIES) expect(text, `${where} contains ${c}`).not.toContain(c);
  if (!opts.allowLocalPaths) {
    expect(text, where).not.toContain(ctx.dir);
    expect(text, where).not.toContain(JSON.stringify(ctx.dir).slice(1, -1)); // JSON 이스케이프 형태
  }
}

beforeEach(async () => {
  ctx = await makeContext({
    nowMs: ms('2026-11-27T05:30:00Z'),
    env: {
      OPENAI_ADMIN_KEY: OPENAI_KEY,
      OPENAI_ACCOUNT_ALIAS: ALIAS,
      ANTHROPIC_ADMIN_KEY: ANT_KEY,
      ANTHROPIC_ACCOUNT_ALIAS: ALIAS,
      GCP_PROJECT_ID: 'synthetic-proj-1',
      GCP_MONITORING_MODE: 'vertex',
    },
  });
  fs.writeFileSync(path.join(ctx.dir, 'sa.json'), JSON.stringify({ type: 'service_account', private_key: GCP_PRIVATE }));
  ctx.sleep = async () => undefined;
  ctx.clock = () => 0;
  // 원격 응답 원문에 canary 를 넣고, 요청 Authorization 헤더가 응답·로그로 새지 않는지 확인
  ctx.fetch = mockFetch((url) => {
    if (url.hostname === 'api.anthropic.com') return json(antPage([]));
    return json({ error: { message: `${UPSTREAM_RAW} ${OPENAI_KEY}`, type: 'invalid_request_error' } }, 400);
  }).fetch;
  ctx.googleAuth = () => ({ getAccessToken: async () => { throw new Error(`ADC failure ${GCP_PRIVATE}`); } });
  setContextForTests(ctx);
  logs = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(args.map((a) => (a instanceof Error ? `${a.name}:${a.message}` : String(a))).join(' '));
    });
});

afterEach(() => {
  setContextForTests(null);
  ctx.cleanup();
});

describe('비밀값 경계 (synthetic canary)', () => {
  it('API JSON (sync·test·settings·usage) 에 키·alias·GCP private key·upstream 원문이 없다', async () => {
    const texts: [string, string][] = [];
    texts.push(['sync', await (await syncRoute(mutate('/api/sync', { source: 'official_api' }))).text()]);
    texts.push(['test-openai', await (await testRoute(mutate('/api/settings/test', { provider: 'gpt', source: 'official_api' }))).text()]);
    texts.push(['test-gemini', await (await testRoute(mutate('/api/settings/test', { provider: 'gemini', source: 'official_api' }))).text()]);
    texts.push(['settings', await (await getSettingsRoute(get('/api/settings'))).text()]);
    texts.push(['usage', await (await getUsageRoute(get('/api/usage?period=last7'))).text()]);
    texts.push(['provider', await (await getProviderRoute(get('/api/usage/gpt'), { params: Promise.resolve({ provider: 'gpt' }) })).text()]);
    for (const [where, text] of texts) expectClean(text, where, { allowLocalPaths: where === 'settings' });
    const sync = JSON.parse(texts[0]![1]) as { data: { results: { stream: string; error: { code: string; message: string } | null }[] } };
    const openai = sync.data.results.find((r) => r.stream === 'openai_completions');
    expect(openai?.error).toMatchObject({ code: 'UPSTREAM_BAD_REQUEST', message: '제공사가 요청을 거절했습니다.' });
    expect(sync.data.results.find((r) => r.stream === 'google_vertex')?.error?.code).toBe('INVALID_CREDENTIALS');
    const settings = JSON.parse(texts[3]![1]) as { data: { officialConfigured: Record<string, boolean> } };
    expect(settings.data.officialConfigured).toEqual({ gemini: true, claude: true, gpt: true });
    // DB 에도 원문·키를 저장하지 않는다
    const dump = JSON.stringify((await ctx.db.all('SELECT * FROM sync_checkpoints'))) + JSON.stringify((await ctx.db.all('SELECT * FROM usage_buckets')));
    expectClean(dump, 'sqlite');
  });

  it('렌더링된 세 페이지 HTML 에 비밀값이 없고, 설정은 고정 마스크만 보여 준다', async () => {
    await syncRoute(mutate('/api/sync', {}));
    const pages = [
      render(await DashboardPage({ searchParams: Promise.resolve({ period: 'last7' }) })),
      render(await ProviderPage({ params: Promise.resolve({ provider: 'claude' }), searchParams: Promise.resolve({}) })),
      render(await SettingsPage()),
    ];
    for (const [i, p] of pages.entries()) expectClean(p.container.innerHTML, `page-${i}`, { allowLocalPaths: i === 2 });
    expect(pages[2]!.container.innerHTML).toContain('••••••••');
  });

  it('서버 공개 로그에 키·Authorization·원문이 남지 않는다', async () => {
    await syncRoute(mutate('/api/sync', {}));
    await testRoute(mutate('/api/settings/test', { provider: 'claude', source: 'official_api' }));
    // 내부 오류 경로 (DB 손상) 에서도 로그는 오류 이름만
    ctx.db.close();
    await getUsageRoute(get('/api/usage'));
    for (const line of logs) expectClean(line, 'console');
  });

  it('mutation 의 교차 origin 요청은 403', async () => {
    for (const [route, p, body, method] of [
      [syncRoute, '/api/sync', {}, 'POST'],
      [testRoute, '/api/settings/test', { provider: 'gpt', source: 'official_api' }, 'POST'],
      [patchSettingsRoute, '/api/settings', { demoEnabled: true }, 'PATCH'],
    ] as const) {
      const res = await (route as (r: Request) => Promise<Response>)(mutate(p, body, 'https://evil.example', method));
      expect(res.status).toBe(403);
      expectClean(await res.text(), 'forbidden');
    }
  });

  it('클라이언트 코드는 서버 비밀에 접근하지 않는다 (NEXT_PUBLIC_·process.env 미사용)', () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f);
        else if (/\.(ts|tsx)$/.test(e.name)) files.push(f);
      }
    };
    walk(path.join(process.cwd(), 'src'));
    for (const f of files) {
      const src = fs.readFileSync(f, 'utf8');
      expect(src, f).not.toMatch(/NEXT_PUBLIC_/);
      if (/^['"]use client['"]/m.test(src)) {
        expect(src, f).not.toMatch(/process\.env/);
        expect(src, f).not.toMatch(/@\/server\//);
      }
    }
    // 서버 전용 모듈은 server-only 를 import
    for (const f of files.filter((x) => x.includes(`${path.sep}server${path.sep}`))) {
      expect(fs.readFileSync(f, 'utf8'), f).toMatch(/import 'server-only';/);
    }
  });

  it('빌드 산출물(.next/static)이 있으면 키 접두사·private key 문구가 없다', () => {
    const dir = path.join(process.cwd(), '.next', 'static');
    if (!fs.existsSync(dir)) return; // 빌드 전 실행: 빌드 후 수동 검사 스크립트로 별도 확인
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f);
        else if (/\.(js|css|json|txt|html)$/.test(e.name)) {
          const s = fs.readFileSync(f, 'utf8');
          if (/sk-admin-[A-Za-z0-9]|sk-ant-admin[0-9A-Za-z-]{4}|BEGIN PRIVATE KEY|CANARY/.test(s)) hits.push(f);
        }
      }
    };
    walk(dir);
    expect(hits).toEqual([]);
  });
});
