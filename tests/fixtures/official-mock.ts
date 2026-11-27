// 공식 API 합성 응답과 주입 fetch (원격 호출 없음)

import type { CollectCtx } from '@/server/adapters/official/http';

export type Call = { url: URL; headers: Record<string, string> };
export type Handler = (url: URL, call: Call, n: number) => Response | Promise<Response>;

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** URL 경로별 핸들러를 가진 fetch mock. 호출 기록(URL·헤더)을 남긴다 */
export function mockFetch(handler: Handler): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const h = new Headers(init?.headers);
    const headers: Record<string, string> = {};
    h.forEach((v, k) => (headers[k] = v));
    const call = { url, headers };
    calls.push(call);
    return handler(url, call, calls.length);
  }) as typeof fetch;
  return { fetch: f, calls };
}

export function collectCtx(fetchFn: typeof fetch, nowUtc: number, extra: Partial<CollectCtx> = {}): CollectCtx {
  return {
    nowUtc,
    signal: new AbortController().signal,
    fetch: fetchFn,
    sleep: async () => undefined,
    clock: () => 0,
    deadlineMs: Number.MAX_SAFE_INTEGER,
    ...extra,
  };
}

export const iso = (sec: number) => new Date(sec * 1000).toISOString().replace('.000Z', 'Z');

// --- OpenAI ---------------------------------------------------------------

export type OaiUsage = { model: string | null; input: number; output: number; cached?: number; requests?: number; write?: number; uncached?: number };

export function oaiUsageBucket(start: number, results: OaiUsage[]): Record<string, unknown> {
  return {
    object: 'bucket',
    start_time: start,
    end_time: start + 3600,
    results: results.map((r) => ({
      object: 'organization.usage.completions.result',
      model: r.model,
      input_tokens: r.input,
      output_tokens: r.output,
      input_cached_tokens: r.cached ?? 0,
      ...(r.write !== undefined ? { input_cache_write_tokens: r.write } : {}),
      ...(r.uncached !== undefined ? { input_uncached_tokens: r.uncached } : {}),
      input_audio_tokens: 0,
      output_audio_tokens: 0,
      num_model_requests: r.requests ?? 1,
      project_id: null,
    })),
  };
}

export function oaiCostBucket(start: number, values: (number | string)[], currency = 'usd'): Record<string, unknown> {
  return {
    object: 'bucket',
    start_time: start,
    end_time: start + 86400,
    results: values.map((v) => ({ object: 'organization.costs.result', amount: { value: v, currency }, line_item: null, project_id: null })),
  };
}

export function page(data: unknown[], next: string | null = null): Record<string, unknown> {
  return { object: 'page', data, has_more: next !== null, next_page: next };
}

// --- Anthropic ------------------------------------------------------------

export type AntUsage = { model: string | null; uncached: number; cacheRead: number; w1h?: number; w5m?: number; output: number; requests?: number; total?: number };

export function antUsageItem(start: number, u: AntUsage): Record<string, unknown> {
  const write = (u.w1h ?? 0) + (u.w5m ?? 0);
  return {
    starting_at: iso(start),
    ending_at: iso(start + 3600),
    group: { model: u.model },
    usage: {
      uncached_input_tokens: u.uncached,
      cache_read_input_tokens: u.cacheRead,
      cache_creation: { ephemeral_1h_input_tokens: u.w1h ?? 0, ephemeral_5m_input_tokens: u.w5m ?? 0 },
      output_tokens: u.output,
      requests: u.requests ?? 1,
      total_tokens: u.total ?? u.uncached + u.cacheRead + write + u.output,
    },
  };
}

export function antCostItem(start: number, model: string | null, amount: string, currency = 'USD'): Record<string, unknown> {
  return {
    starting_at: iso(start),
    ending_at: iso(start + 3600),
    group: { model },
    cost: { amount, currency, list_amount: '999999.000000', requests: 42 },
  };
}

export function antPage(data: unknown[], next: string | null = null, refreshed?: string): Record<string, unknown> {
  return { data, has_more: next !== null, next_page: next, ...(refreshed ? { data_refreshed_at: refreshed } : {}) };
}

// --- Google Monitoring ----------------------------------------------------

export type GPoint = { end: number; value: number | string; start?: number };

export function gSeries(
  metricType: string,
  metricLabels: Record<string, string>,
  resourceType: string,
  resourceLabels: Record<string, string>,
  points: GPoint[],
): Record<string, unknown> {
  return {
    metric: { type: metricType, labels: metricLabels },
    resource: { type: resourceType, labels: resourceLabels },
    metricKind: 'DELTA',
    valueType: 'INT64',
    points: points.map((p) => ({
      interval: { endTime: iso(p.end), ...(p.start !== undefined ? { startTime: iso(p.start) } : {}) },
      value: { int64Value: String(p.value) },
    })),
  };
}
