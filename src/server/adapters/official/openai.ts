import 'server-only';

import { DAY_SEC, HOUR_SEC } from '@/domain/kst';
import { MODEL_UNATTRIBUTED, type OfficialStream, type Range } from '@/domain/types';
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
import { UpstreamError, assertFreshCursor, chunkRange, countRows, getJson, newCounter, type CollectCtx } from './http';
import type { OfficialAdapter, Snapshot } from './index';

// OpenAI Admin API (SPEC 2.4)
// - usage: GET /v1/organization/usage/completions, bucket_width=1h, group_by=model, limit=168, 7일 이하 chunk
// - costs: GET /v1/organization/costs, bucket_width=1d, limit=31, 그룹화 없음 → UTC 일 합계 1행 (__unattributed__)
// - 사용량은 요청 종료보다 2시간 앞까지를 coverage 로, 비용은 닫힌 UTC 날짜까지만

const ORIGIN = 'https://api.openai.com';
export const OPENAI_USAGE_DELAY_SEC = 2 * 3600;

type Cfg = { key: string; scopeKey: string };

function authHeaders(cfg: Cfg): Record<string, string> {
  return { authorization: `Bearer ${cfg.key}` };
}

function validateBucket(b: Record<string, unknown>, width: number, range: Range): number {
  const start = b.start_time;
  const end = b.end_time;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) throw new UpstreamError('UPSTREAM_SCHEMA');
  const s = start as number;
  // epoch 초 단위·span·정시/자정 경계·범위 검증
  if ((end as number) - s !== width || s % width !== 0 || s < range.startUtc || s >= range.endUtc)
    throw new UpstreamError('UPSTREAM_SCHEMA');
  return s;
}

async function collectUsage(cfg: Cfg, range: Range, ctx: CollectCtx): Promise<Snapshot> {
  const counter = newCounter();
  const rows = new SnapshotRows();
  for (const chunk of chunkRange(range.startUtc, range.endUtc, 7 * DAY_SEC)) {
    const seen = new Set<string>();
    let page: string | null = null;
    do {
      const url = new URL(`${ORIGIN}/v1/organization/usage/completions`);
      url.searchParams.set('start_time', String(chunk.startUtc));
      url.searchParams.set('end_time', String(chunk.endUtc));
      url.searchParams.set('bucket_width', '1h');
      url.searchParams.set('group_by', 'model');
      url.searchParams.set('limit', '168');
      if (page) url.searchParams.set('page', page);
      const body = asObject(await getJson(ctx, counter, url, authHeaders(cfg)));
      for (const bRaw of asArray(body.data)) {
        const b = asObject(bRaw);
        const start = validateBucket(b, HOUR_SEC, chunk);
        const results = asArray(b.results);
        countRows(counter, results.length);
        for (const rRaw of results) {
          const r = asObject(rRaw);
          const input = requireCount(r.input_tokens);
          const output = requireCount(r.output_tokens);
          const cached = optionalCount(r.input_cached_tokens) ?? 0;
          const write = optionalCount(r.input_cache_write_tokens);
          const reportedUncached = optionalCount(r.input_uncached_tokens);
          const uncached = reportedUncached ?? input - cached - (write ?? 0);
          if (uncached < 0 || cached + (write ?? 0) > input) throw new UpstreamError('UPSTREAM_SCHEMA');
          const model = normalizeModel(r.model);
          rows.add({
            ...baseOfficialRow({
              id: officialRowId('gpt', cfg.scopeKey, 'openai_completions', start, HOUR_SEC, model),
              provider: 'gpt',
              stream: 'openai_completions',
              scopeKey: cfg.scopeKey,
              metric: 'usage',
              model,
              bucketStartUtc: start,
              bucketWidthSec: HOUR_SEC,
              observedAtUtc: ctx.nowUtc,
            }),
            tokenCoverage: 'full',
            inputUncached: uncached,
            inputCached: cached,
            inputCacheWrite: write,
            outputUnclassified: output,
            tokensTotal: input + output,
            requestCount: requireCount(r.num_model_requests),
          });
        }
      }
      page = nextPageOf(body);
      if (page) assertFreshCursor(seen, page);
    } while (page);
  }
  const coverageEnd = Math.min(range.endUtc, Math.floor((range.endUtc - OPENAI_USAGE_DELAY_SEC) / HOUR_SEC) * HOUR_SEC);
  return {
    rows: rows.rows(),
    range,
    coverage: coverageEnd > range.startUtc ? { startUtc: range.startUtc, endUtc: coverageEnd } : null,
    upstreamWatermarkUtc: null,
    completeUntilUtc: coverageEnd,
  };
}

async function collectCosts(cfg: Cfg, range: Range, ctx: CollectCtx): Promise<Snapshot> {
  if (range.startUtc % DAY_SEC !== 0 || range.endUtc % DAY_SEC !== 0) throw new UpstreamError('UPSTREAM_SCHEMA');
  const counter = newCounter();
  // UTC 날짜 안의 결과 합을 만든 뒤 버킷 중복을 비교한다
  const byDay = new Map<number, bigint>();
  for (const chunk of chunkRange(range.startUtc, range.endUtc, 31 * DAY_SEC)) {
    const seen = new Set<string>();
    const chunkDays = new Map<number, bigint>();
    let page: string | null = null;
    do {
      const url = new URL(`${ORIGIN}/v1/organization/costs`);
      url.searchParams.set('start_time', String(chunk.startUtc));
      url.searchParams.set('end_time', String(chunk.endUtc));
      url.searchParams.set('bucket_width', '1d');
      url.searchParams.set('limit', '31');
      if (page) url.searchParams.set('page', page);
      const body = asObject(await getJson(ctx, counter, url, authHeaders(cfg)));
      for (const bRaw of asArray(body.data)) {
        const b = asObject(bRaw);
        const start = validateBucket(b, DAY_SEC, chunk);
        const results = asArray(b.results);
        countRows(counter, results.length + 1);
        let sum = 0n;
        for (const rRaw of results) {
          const r = asObject(rRaw);
          const amount = asObject(r.amount); // 금액 누락은 스키마 오류
          if (typeof amount.currency !== 'string' || amount.currency.toLowerCase() !== 'usd')
            throw new UpstreamError('UPSTREAM_SCHEMA');
          sum += amountToMicros(amount.value, 'usd');
        }
        const prev = chunkDays.get(start);
        // 같은 UTC 날짜 버킷이 다시 오면 정규화 금액이 같을 때 한 번만 저장, 다르면 전체 교체 거부 (SPEC_V2 2.8)
        if (prev !== undefined && prev !== sum) throw new UpstreamError('UPSTREAM_SCHEMA');
        chunkDays.set(start, sum);
      }
      page = nextPageOf(body);
      if (page) assertFreshCursor(seen, page);
    } while (page);
    for (const [day, micros] of chunkDays) {
      const prev = byDay.get(day);
      if (prev !== undefined && prev !== micros) throw new UpstreamError('UPSTREAM_SCHEMA');
      byDay.set(day, micros);
    }
  }
  const rows = new SnapshotRows();
  // 반환 행이 없는 날짜는 성공 범위 내 0
  for (let day = range.startUtc; day < range.endUtc; day += DAY_SEC) {
    const micros = byDay.get(day) ?? 0n;
    rows.add({
      ...baseOfficialRow({
        id: officialRowId('gpt', cfg.scopeKey, 'openai_costs', day, DAY_SEC, MODEL_UNATTRIBUTED),
        provider: 'gpt',
        stream: 'openai_costs',
        scopeKey: cfg.scopeKey,
        metric: 'cost',
        model: MODEL_UNATTRIBUTED,
        bucketStartUtc: day,
        bucketWidthSec: DAY_SEC,
        observedAtUtc: ctx.nowUtc,
      }),
      costUsdMicros: safeMicros(micros),
    });
  }
  return {
    rows: rows.rows(),
    range,
    coverage: range.endUtc > range.startUtc ? { ...range } : null,
    upstreamWatermarkUtc: null,
    completeUntilUtc: range.endUtc,
  };
}

export function createOpenAIAdapter(cfg: Cfg): OfficialAdapter {
  return {
    provider: 'gpt',
    streams: () => ['openai_completions', 'openai_costs'] as const,
    collect(stream: OfficialStream, range: Range, ctx: CollectCtx) {
      if (stream === 'openai_completions') return collectUsage(cfg, range, ctx);
      if (stream === 'openai_costs') return collectCosts(cfg, range, ctx);
      throw new UpstreamError('UPSTREAM_BAD_REQUEST');
    },
    async probe(stream: OfficialStream, ctx: CollectCtx) {
      // 최근 완결 1개 버킷 (일 비용은 직전 UTC 일)
      const range =
        stream === 'openai_costs'
          ? { startUtc: Math.floor(ctx.nowUtc / DAY_SEC) * DAY_SEC - DAY_SEC, endUtc: Math.floor(ctx.nowUtc / DAY_SEC) * DAY_SEC }
          : { startUtc: Math.floor(ctx.nowUtc / HOUR_SEC) * HOUR_SEC - HOUR_SEC, endUtc: Math.floor(ctx.nowUtc / HOUR_SEC) * HOUR_SEC };
      const snap = await this.collect(stream, range, ctx);
      const nonZero = snap.rows.some((r) => (r.tokensTotal ?? 0) > 0 || (r.requestCount ?? 0) > 0 || (r.costUsdMicros ?? 0) !== 0);
      return nonZero ? 'available' : 'empty';
    },
  };
}
