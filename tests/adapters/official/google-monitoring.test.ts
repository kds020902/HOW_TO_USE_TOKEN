import { describe, expect, it, vi } from 'vitest';

const authCalls: { scopes?: string[] }[] = [];
vi.mock('google-auth-library', () => ({
  GoogleAuth: class {
    constructor(opts: { scopes?: string[] }) {
      authCalls.push(opts);
    }
    async getAccessToken() {
      return 'adc-synthetic-token';
    }
  },
}));

import {
  DEV_REQUEST_METRIC,
  MONITORING_READ_SCOPE,
  VERTEX_INVOCATION_METRIC,
  VERTEX_TOKEN_METRIC,
  createGoogleMonitoringAdapter,
  type GoogleCfg,
} from '@/server/adapters/official/google-monitoring';
import { utc } from '../../fixtures/factory';
import { collectCtx, gSeries, json, mockFetch } from '../../fixtures/official-mock';

const NOW = utc('2026-11-27T05:30:00Z');
const H = utc('2026-11-26T00:00:00Z');
const range = { startUtc: H, endUtc: H + 4 * 3600 };
const PM = 'aiplatform.googleapis.com/PublisherModel';
const cfg = (over: Partial<GoogleCfg> = {}): GoogleCfg => ({
  projectId: 'synthetic-proj-1',
  mode: 'vertex',
  scopeKey: 'c'.repeat(64),
  developerInputMetric: null,
  developerLimitName: null,
  ...over,
});
const tokenAuth = () => ({ getAccessToken: async () => 'injected-token' });

function vertexFetch(tokenSeries: unknown[], invocationSeries: unknown[]) {
  return mockFetch((url) => {
    const f = url.searchParams.get('filter') ?? '';
    if (f.includes(VERTEX_TOKEN_METRIC)) return json({ timeSeries: tokenSeries });
    if (f.includes(VERTEX_INVOCATION_METRIC)) return json({ timeSeries: invocationSeries });
    return json({}, 400);
  });
}

describe('Google Cloud Monitoring', () => {
  it('ADC(google-auth-library) 는 read-only monitoring scope 로 생성, 주입 가능', async () => {
    const { fetch, calls } = vertexFetch([], []);
    await createGoogleMonitoringAdapter(cfg()).collect('google_vertex', range, collectCtx(fetch, NOW));
    expect(authCalls).toEqual([{ scopes: [MONITORING_READ_SCOPE] }]);
    expect(MONITORING_READ_SCOPE).toBe('https://www.googleapis.com/auth/monitoring.read');
    expect(calls[0]?.headers.authorization).toBe('Bearer adc-synthetic-token');
    const injected = vertexFetch([], []);
    await createGoogleMonitoringAdapter(cfg()).collect('google_vertex', range, collectCtx(injected.fetch, NOW, { googleAuth: tokenAuth }));
    expect(injected.calls[0]?.headers.authorization).toBe('Bearer injected-token');
    expect(authCalls).toHaveLength(1);
  });

  it('FULL / ALIGN_SUM / 3600s, 필터 리터럴, endTime−3600 매핑과 int64Value', async () => {
    const { fetch, calls } = vertexFetch(
      [
        gSeries(VERTEX_TOKEN_METRIC, { type: 'input' }, PM, { publisher: 'google', model_user_id: 'gemini-x', location: 'us-central1' }, [
          { end: H + 3600, value: '100', start: H },
          { end: H + 7200, value: 7 },
          { end: H, value: 999 }, // range.start 와 같은 endTime → 제외
          { end: H + 5400, value: 999 }, // 정시 아님 → 제외
          { end: range.endUtc, value: 1 }, // range.end 와 같으면 포함
        ]),
        gSeries(VERTEX_TOKEN_METRIC, { type: 'output' }, PM, { publisher: 'google', model_user_id: 'gemini-x', location: 'us-central1' }, [{ end: H + 3600, value: 40 }]),
      ],
      [gSeries(VERTEX_INVOCATION_METRIC, {}, PM, { publisher: 'google', model_user_id: 'gemini-x' }, [{ end: H + 3600, value: 5 }])],
    );
    const snap = await createGoogleMonitoringAdapter(cfg()).collect('google_vertex', range, collectCtx(fetch, NOW, { googleAuth: tokenAuth }));
    const q = calls[0]!.url.searchParams;
    expect(calls[0]!.url.origin + calls[0]!.url.pathname).toBe('https://monitoring.googleapis.com/v3/projects/synthetic-proj-1/timeSeries');
    expect(q.get('view')).toBe('FULL');
    expect(q.get('aggregation.perSeriesAligner')).toBe('ALIGN_SUM');
    expect(q.get('aggregation.alignmentPeriod')).toBe('3600s');
    expect(q.get('interval.startTime')).toBe('2026-11-26T00:00:00Z');
    expect(q.get('interval.endTime')).toBe('2026-11-26T04:00:00Z');
    expect(q.get('filter')).toBe(
      `metric.type = "${VERTEX_TOKEN_METRIC}" AND resource.type = "${PM}" AND resource.labels.publisher = "google"`,
    );
    expect(calls[1]!.url.searchParams.get('filter')).toContain(VERTEX_INVOCATION_METRIC);
    expect(snap.rows.map((r) => [r.bucketStartUtc - H, r.tokensTotal, r.outputUnclassified, r.requestCount])).toEqual([
      [0, 140, 40, 5],
      [3600, 7, 0, null], // 토큰 포인트가 있으면 비어 있는 출력은 0, 요청 없음은 null
      [3 * 3600, 1, 0, null],
    ]);
    // 캐시·추론·세부 입력·비용은 미제공(null)
    expect(snap.rows[0]).toMatchObject({ inputUncached: null, inputCached: null, inputCacheWrite: null, reasoning: null, outputVisible: null, costUsdMicros: null, tokenCoverage: 'full' });
    expect(snap.coverage).toEqual({ startUtc: H, endUtc: range.endUtc - 3600 });
  });

  it('series 중복 제거, 모델당 두 region 합산, 타 publisher·비 gemini 모델 제외, 요청만 있는 버킷', async () => {
    const inUs = gSeries(VERTEX_TOKEN_METRIC, { type: 'input' }, PM, { publisher: 'google', model_user_id: 'gemini-y', location: 'us' }, [{ end: H + 3600, value: 10 }]);
    const inEu = gSeries(VERTEX_TOKEN_METRIC, { type: 'input' }, PM, { location: 'eu', model_user_id: 'gemini-y', publisher: 'google' }, [{ end: H + 3600, value: 20 }]);
    const other = gSeries(VERTEX_TOKEN_METRIC, { type: 'input' }, PM, { publisher: 'meta', model_user_id: 'gemini-z' }, [{ end: H + 3600, value: 1000 }]);
    const nonGemini = gSeries(VERTEX_TOKEN_METRIC, { type: 'input' }, PM, { publisher: 'google', model_user_id: 'imagen-3' }, [{ end: H + 3600, value: 1000 }]);
    const { fetch } = mockFetch((url) => {
      const f = url.searchParams.get('filter') ?? '';
      if (f.includes(VERTEX_TOKEN_METRIC))
        return url.searchParams.get('pageToken') ? json({ timeSeries: [inUs] }) : json({ timeSeries: [inUs, inEu, other, nonGemini], nextPageToken: 't2' });
      return json({ timeSeries: [gSeries(VERTEX_INVOCATION_METRIC, {}, PM, { publisher: 'google', model_user_id: 'gemini-y' }, [{ end: H + 7200, value: 3 }])] });
    });
    const snap = await createGoogleMonitoringAdapter(cfg()).collect('google_vertex', range, collectCtx(fetch, NOW, { googleAuth: tokenAuth }));
    expect(snap.rows.map((r) => [r.model, r.bucketStartUtc - H, r.tokensTotal, r.requestCount, r.tokenCoverage])).toEqual([
      ['gemini-y', 0, 30, null, 'full'], // 동일 series point 는 한 번, region 은 합산
      ['gemini-y', 3600, null, 3, 'none'], // 요청만 있는 버킷의 토큰은 null
    ]);
  });

  it('두 metric 조회 중 하나라도 실패하면 Vertex 스냅샷 실패, 부분 오류·startTime 불일치·int64 형식 오류', async () => {
    const failing = mockFetch((url) => ((url.searchParams.get('filter') ?? '').includes(VERTEX_INVOCATION_METRIC) ? json({}, 503) : json({ timeSeries: [] })));
    await expect(createGoogleMonitoringAdapter(cfg()).collect('google_vertex', range, collectCtx(failing.fetch, NOW, { googleAuth: tokenAuth }))).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    const partial = mockFetch(() => json({ timeSeries: [], executionErrors: [{ code: 13 }] }));
    await expect(createGoogleMonitoringAdapter(cfg()).collect('google_vertex', range, collectCtx(partial.fetch, NOW, { googleAuth: tokenAuth }))).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    const bad = (pt: { end: number; value: number | string; start?: number }) =>
      vertexFetch([gSeries(VERTEX_TOKEN_METRIC, { type: 'input' }, PM, { publisher: 'google', model_user_id: 'gemini-x' }, [pt])], []);
    await expect(createGoogleMonitoringAdapter(cfg()).collect('google_vertex', range, collectCtx(bad({ end: H + 3600, value: 1, start: H + 60 }).fetch, NOW, { googleAuth: tokenAuth }))).rejects.toMatchObject({ code: 'UPSTREAM_SCHEMA' });
    await expect(createGoogleMonitoringAdapter(cfg()).collect('google_vertex', range, collectCtx(bad({ end: H + 3600, value: '1.5' }).fetch, NOW, { googleAuth: tokenAuth }))).rejects.toMatchObject({ code: 'UPSTREAM_SCHEMA' });
    const noAdc = vertexFetch([], []);
    await expect(
      createGoogleMonitoringAdapter(cfg()).collect('google_vertex', range, collectCtx(noAdc.fetch, NOW, { googleAuth: () => ({ getAccessToken: async () => { throw new Error('Could not load the default credentials RAW'); } }) })),
    ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
  });

  it('Developer: 요청 전용 카운트(모델 unknown), 선택 input quota 는 하나의 limit 만·input_only', async () => {
    const dev = cfg({ mode: 'developer', developerInputMetric: 'generativelanguage.googleapis.com/quota/generate_content_paid_tier_2_input_token_count/usage', developerLimitName: 'GenerateContentPaidTierInputTokensPerModelPerMinute' });
    const adapter = createGoogleMonitoringAdapter(dev);
    expect(adapter.streams()).toEqual(['google_developer_requests', 'google_developer_input']);
    const { fetch, calls } = mockFetch((url) => {
      const f = url.searchParams.get('filter') ?? '';
      if (f.includes(DEV_REQUEST_METRIC))
        return json({
          timeSeries: [
            gSeries(DEV_REQUEST_METRIC, { response_code: '200' }, 'consumed_api', { service: 'generativelanguage.googleapis.com', project_id: 'synthetic-proj-1' }, [{ end: H + 3600, value: 7 }]),
            gSeries(DEV_REQUEST_METRIC, { response_code: '429' }, 'consumed_api', { service: 'generativelanguage.googleapis.com', project_id: 'synthetic-proj-1' }, [{ end: H + 3600, value: 2 }]),
          ],
        });
      return json({
        timeSeries: [
          gSeries(dev.developerInputMetric!, { model: 'gemini-2.5-pro', limit_name: dev.developerLimitName! }, 'generativelanguage.googleapis.com/Location', { location: 'global' }, [{ end: H + 3600, value: 500 }]),
          gSeries(dev.developerInputMetric!, { model: 'gemini-2.5-pro', limit_name: 'OtherLimit' }, 'generativelanguage.googleapis.com/Location', { location: 'global' }, [{ end: H + 3600, value: 500 }]),
        ],
      });
    });
    const ctx = collectCtx(fetch, NOW, { googleAuth: tokenAuth });
    const req = await adapter.collect('google_developer_requests', range, ctx);
    expect(calls[0]!.url.searchParams.get('filter')).toBe(
      `metric.type = "${DEV_REQUEST_METRIC}" AND resource.type = "consumed_api" AND resource.labels.service = "generativelanguage.googleapis.com" AND resource.labels.project_id = "synthetic-proj-1"`,
    );
    expect(req.rows.map((r) => [r.model, r.requestCount, r.tokensTotal, r.tokenCoverage])).toEqual([['__unknown__', 9, null, 'none']]);
    const input = await adapter.collect('google_developer_input', range, ctx);
    expect(calls[1]!.url.searchParams.get('filter')).toContain('metric.labels.limit_name = "GenerateContentPaidTierInputTokensPerModelPerMinute"');
    expect(calls[1]!.url.searchParams.get('filter')).toContain('resource.type = "generativelanguage.googleapis.com/Location"');
    expect(input.rows.map((r) => [r.model, r.tokensTotal, r.tokenCoverage, r.requestCount])).toEqual([['gemini-2.5-pro', 500, 'input_only', null]]);
    // input quota 미설정이면 스트림 비활성
    expect(createGoogleMonitoringAdapter(cfg({ mode: 'developer' })).streams()).toEqual(['google_developer_requests']);
  });

  it('필터 값은 허용 문자만 (주입 방지)', async () => {
    const adapter = createGoogleMonitoringAdapter(cfg({ mode: 'developer', projectId: 'proj" OR metric.type = "x' }));
    await expect(adapter.collect('google_developer_requests', range, collectCtx(mockFetch(() => json({})).fetch, NOW, { googleAuth: tokenAuth }))).rejects.toMatchObject({ code: 'UPSTREAM_BAD_REQUEST' });
  });
});
