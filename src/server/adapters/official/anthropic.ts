import 'server-only';

import { DAY_SEC, HOUR_SEC, floorToHour } from '@/domain/kst';
import { MODEL_UNATTRIBUTED, MODEL_UNKNOWN, type ErrorCode, type OfficialStream, type Range } from '@/domain/types';
import { normalizeModel } from '../local/common';
import {
  SnapshotRows,
  amountToMicros,
  asArray,
  asObject,
  baseOfficialRow,
  nextPageOf,
  officialRowId,
  optionalCount,
  requireCount,
  safeMicros,
} from './common';
import {
  UpstreamError,
  assertFreshCursor,
  chunkRange,
  countRows,
  getJson,
  newCounter,
  parseRfc3339,
  parseRfc3339Floor,
  rfc3339,
  type CollectCtx,
  type PageCounter,
} from './http';
import type { OfficialAdapter, Snapshot } from './index';

// Anthropic Analytics API (SPEC 2.4)
// - GET /v1/organizations/analytics/usage | cost, x-api-key + anthropic-version + anthropic-beta
// - RFC 3339 starting_at/ending_at, time_bucket_width=1h, group_by[]=model, limit=1000, chunk 최대 7일
// - 비용 amount 는 미국 센트 분수 (41280.000000 → 412.800000 USD)
// - asOf = floorHour(min(queryEnd, refreshed ?? queryEnd-1h)), 확정 = floorHour(min(queryEnd, refreshed ?? queryEnd) - 24h)
// - 410 cursor 만료는 해당 chunk 를 첫 페이지부터 한 번 재시작

const ORIGIN = 'https://api.anthropic.com';
export const ANTHROPIC_VERSION = '2026-10-21';
export const ANTHROPIC_BETA = 'analytics-usage-cost-2026-08-24';
/** 조회 가능 최솟값 (now-365일과 비교해 늦은 쪽) */
export const ANTHROPIC_MIN_START = Date.UTC(2026, 0, 1) / 1000;

type Cfg = { key: string; scopeKey: string };

function headers(cfg: Cfg): Record<string, string> {
  return { 'x-api-key': cfg.key, 'anthropic-version': ANTHROPIC_VERSION, 'anthropic-beta': ANTHROPIC_BETA };
}

/** 확인된 beta/version 거절과 일반 400/403 구분 — 제공사 메시지는 분류에만 쓰고 저장하지 않는다 */
export function classifyAnthropic(status: number, body: unknown): ErrorCode | null {
  if (status !== 400 && status !== 403 && status !== 404) return null;
  const err = typeof body === 'object' && body !== null ? (body as { error?: { type?: unknown; message?: unknown } }).error : undefined;
  const msg = typeof err?.message === 'string' ? err.message.slice(0, 500) : '';
  if (/anthropic-(version|beta)/i.test(msg) || /\b(beta|api version)\b.*\b(not|invalid|unsupported)/i.test(msg))
    return 'API_VERSION_UNSUPPORTED';
  return null;
}

export function anthropicRangeStart(start: number, nowUtc: number): number {
  const min = Math.max(ANTHROPIC_MIN_START, Math.ceil((nowUtc - 365 * DAY_SEC) / HOUR_SEC) * HOUR_SEC);
  return Math.max(start, min);
}

type Item = { start: number; group: Record<string, unknown>; body: Record<string, unknown> };

/** 한 chunk 의 모든 페이지를 내려받는다. 410 은 첫 페이지부터 한 번 재시작 */
async function fetchChunk(
  cfg: Cfg,
  kind: 'usage' | 'cost',
  chunk: Range,
  ctx: CollectCtx,
  counter: PageCounter,
): Promise<{ items: Item[]; refreshed: number | null; explicitNull: boolean; dataWithNull: boolean }> {
  for (let restart = 0; ; restart++) {
    try {
      const items: Item[] = [];
      let refreshed: number | null = null;
      let explicitNull = false;
      let dataWithNull = false;
      const seen = new Set<string>();
      let page: string | null = null;
      do {
        const url = new URL(`${ORIGIN}/v1/organizations/analytics/${kind}`);
        url.searchParams.set('starting_at', rfc3339(chunk.startUtc));
        url.searchParams.set('ending_at', rfc3339(chunk.endUtc));
        url.searchParams.set('time_bucket_width', '1h');
        url.searchParams.append('group_by[]', 'model');
        url.searchParams.set('limit', '1000');
        if (page) url.searchParams.set('page', page);
        const body = asObject(await getJson(ctx, counter, url, headers(cfg), classifyAnthropic));
        const data = asArray(body.data);
        if (body.data_refreshed_at === null) {
          // 명시적 null: 집계본 없음/활동 0건 과거 구간일 수 있음 (SPEC_V2 2.8)
          explicitNull = true;
          if (data.length > 0) dataWithNull = true;
        } else if (body.data_refreshed_at !== undefined) {
          const r = parseRfc3339Floor(body.data_refreshed_at); // ms 는 초 단위로 내림
          if (r === null) throw new UpstreamError('UPSTREAM_SCHEMA');
          refreshed = refreshed === null ? r : Math.min(refreshed, r); // 모든 페이지 중 가장 이른 값
        }
        countRows(counter, data.length);
        for (const raw of data) {
          const d = asObject(raw);
          const s = parseRfc3339(d.starting_at);
          const e = parseRfc3339(d.ending_at);
          if (s === null || e === null || e - s !== HOUR_SEC || s % HOUR_SEC !== 0 || s < chunk.startUtc || s >= chunk.endUtc)
            throw new UpstreamError('UPSTREAM_SCHEMA');
          const group = d.group === undefined || d.group === null ? {} : asObject(d.group);
          items.push({ start: s, group, body: d });
        }
        page = nextPageOf(body);
        if (page) assertFreshCursor(seen, page);
      } while (page);
      return { items, refreshed, explicitNull, dataWithNull };
    } catch (e) {
      if (e instanceof UpstreamError && e.cursorExpired && restart === 0) continue;
      if (e instanceof UpstreamError && e.cursorExpired) throw new UpstreamError('UPSTREAM_SCHEMA'); // 재시작 후에도 실패 → 전체 폐기
      throw e;
    }
  }
}

function modelOf(group: Record<string, unknown>, fallback: string): string {
  if (group.model === null || group.model === undefined) return fallback;
  return normalizeModel(group.model);
}

async function collect(cfg: Cfg, stream: OfficialStream, range: Range, ctx: CollectCtx): Promise<Snapshot> {
  const kind = stream === 'anthropic_usage' ? 'usage' : 'cost';
  const counter = newCounter();
  const rows = new SnapshotRows();
  let refreshed: number | null = null;
  let explicitNull = false;
  for (const chunk of chunkRange(range.startUtc, range.endUtc, 7 * DAY_SEC)) {
    const res = await fetchChunk(cfg, kind, chunk, ctx, counter);
    // (a) 행이 있는데 refresh 가 null 이면 집계 미준비 → 기존 데이터 보존
    if (res.dataWithNull) throw new UpstreamError('UPSTREAM_DATA_NOT_READY');
    explicitNull ||= res.explicitNull;
    if (res.refreshed !== null) refreshed = refreshed === null ? res.refreshed : Math.min(refreshed, res.refreshed);
    for (const it of res.items) {
      if (kind === 'usage') {
        const u = asObject(it.body.usage);
        const uncached = requireCount(u.uncached_input_tokens);
        const cached = requireCount(u.cache_read_input_tokens);
        const cc = u.cache_creation === undefined || u.cache_creation === null ? {} : asObject(u.cache_creation);
        const w1h = optionalCount(cc.ephemeral_1h_input_tokens);
        const w5m = optionalCount(cc.ephemeral_5m_input_tokens);
        const write = w1h === null && w5m === null ? null : (w1h ?? 0) + (w5m ?? 0);
        const output = requireCount(u.output_tokens);
        const total = requireCount(u.total_tokens);
        // 보고 total 이 구성요소보다 작으면 오류, 더 크면 분류되지 않은 차이를 보존
        if (total < uncached + cached + (write ?? 0) + output) throw new UpstreamError('UPSTREAM_SCHEMA');
        const model = modelOf(it.group, MODEL_UNKNOWN);
        rows.add({
          ...baseOfficialRow({
            id: officialRowId('claude', cfg.scopeKey, 'anthropic_usage', it.start, HOUR_SEC, model),
            provider: 'claude',
            stream: 'anthropic_usage',
            scopeKey: cfg.scopeKey,
            metric: 'usage',
            model,
            bucketStartUtc: it.start,
            bucketWidthSec: HOUR_SEC,
            observedAtUtc: ctx.nowUtc,
          }),
          tokenCoverage: 'full',
          inputUncached: uncached,
          inputCached: cached,
          inputCacheWrite: write,
          outputUnclassified: output,
          tokensTotal: total,
          requestCount: requireCount(u.requests),
        });
      } else {
        const c = asObject(it.body.cost);
        if (c.currency !== 'USD') throw new UpstreamError('UPSTREAM_SCHEMA');
        // 할인 후·크레딧 전 비용(amount)만 보존. list_amount / cost.requests 는 쓰지 않음
        const micros = amountToMicros(c.amount, 'cents');
        const model = modelOf(it.group, MODEL_UNATTRIBUTED);
        rows.add({
          ...baseOfficialRow({
            id: officialRowId('claude', cfg.scopeKey, 'anthropic_cost', it.start, HOUR_SEC, model),
            provider: 'claude',
            stream: 'anthropic_cost',
            scopeKey: cfg.scopeKey,
            metric: 'cost',
            model,
            bucketStartUtc: it.start,
            bucketWidthSec: HOUR_SEC,
            observedAtUtc: ctx.nowUtc,
          }),
          costUsdMicros: safeMicros(micros),
        });
      }
    }
  }
  // (b) 전체 범위에서 유효한 refresh 가 하나도 없이 명시적 null 만 관측 → 빈 스냅샷으로 지우지 않음
  if (explicitNull && refreshed === null) throw new UpstreamError('UPSTREAM_DATA_NOT_READY');
  const queryEnd = range.endUtc;
  const asOf = floorToHour(Math.min(queryEnd, refreshed ?? queryEnd - HOUR_SEC));
  const complete = floorToHour(Math.min(queryEnd, refreshed ?? queryEnd) - DAY_SEC);
  // 일부 과거 빈 chunk 만 null 이면 0행으로 허용하되, 확인된 유효 watermark 까지만 기존 행 교체
  const replaceRange = explicitNull && refreshed !== null ? { startUtc: range.startUtc, endUtc: Math.min(queryEnd, floorToHour(refreshed)) } : undefined;
  const allRows = rows.rows();
  return {
    rows: replaceRange ? allRows.filter((r) => r.bucketStartUtc < replaceRange.endUtc) : allRows,
    range,
    coverage: asOf > range.startUtc ? { startUtc: range.startUtc, endUtc: asOf } : null,
    upstreamWatermarkUtc: refreshed,
    completeUntilUtc: complete,
    ...(replaceRange ? { replaceRange } : {}),
  };
}

export function createAnthropicAdapter(cfg: Cfg): OfficialAdapter {
  return {
    provider: 'claude',
    streams: () => ['anthropic_usage', 'anthropic_cost'] as const,
    collect(stream, range, ctx) {
      if (stream !== 'anthropic_usage' && stream !== 'anthropic_cost') throw new UpstreamError('UPSTREAM_BAD_REQUEST');
      return collect(cfg, stream, range, ctx);
    },
    async probe(stream, ctx) {
      const end = floorToHour(ctx.nowUtc);
      const snap = await this.collect(stream, { startUtc: end - HOUR_SEC, endUtc: end }, ctx);
      return snap.rows.length > 0 ? 'available' : 'empty';
    },
  };
}
