import 'server-only';

import type { ErrorCode } from '@/domain/types';

// 공식 API 공통 HTTP 계층 (SPEC 2.4)
// - 고정 HTTPS origin 만 허용, redirect 거절, 페이지당 15초, 본문 16 MiB 상한
// - HTTP 429/5xx·일시 네트워크 실패만 최초 1회 + 최대 2회 재시도 (500ms, 1000ms 또는 Retry-After)
// - 남은 예산(제공사 90초 / 전체 5분)을 넘기면 즉시 실패
// - 응답 본문·원격 메시지는 분류에만 쓰고 오류·로그에 담지 않는다

export const OFFICIAL_LIMITS = {
  maxPages: 200,
  maxRows: 100_000,
  maxBodyBytes: 16 * 1024 * 1024,
  pageTimeoutMs: 15_000,
  retryDelaysMs: [500, 1000] as const,
  providerBudgetMs: 90_000,
};

export const ALLOWED_ORIGINS: ReadonlySet<string> = new Set([
  'https://api.openai.com',
  'https://api.anthropic.com',
  'https://monitoring.googleapis.com',
]);

export class UpstreamError extends Error {
  readonly code: ErrorCode;
  readonly retryAfterSec?: number;
  readonly cursorExpired: boolean;

  constructor(code: ErrorCode, opts: { retryAfterSec?: number; cursorExpired?: boolean } = {}) {
    super(code);
    this.name = 'UpstreamError';
    this.code = code;
    this.retryAfterSec = opts.retryAfterSec;
    this.cursorExpired = opts.cursorExpired ?? false;
  }
}

export type GoogleAuthLike = { getAccessToken(): Promise<string | null | undefined | { token?: string | null }> };

/** 어댑터 수집 컨텍스트 (SPEC 2.4 CollectCtx + 테스트 주입용 선택 필드) */
export type CollectCtx = {
  nowUtc: number;
  signal: AbortSignal;
  fetch: typeof fetch;
  /** 재시도 대기 (테스트에서 즉시 반환으로 주입) */
  sleep?: (ms: number) => Promise<void>;
  /** 예산 계산용 단조 시계(ms) */
  clock?: () => number;
  /** 이 시각(ms, clock 기준) 이후에는 새 요청·재시도를 시작하지 않음 */
  deadlineMs?: number;
  /** Google ADC 토큰 공급자 */
  googleAuth?: () => GoogleAuthLike;
  /** GCP_SERVICE_ACCOUNT_JSON 원문 (검증 후 이메일·키만 GoogleAuth 에 전달) */
  serviceAccountJson?: string | null;
};

/** 스트림 스냅샷 단위 카운터: 페이지 수는 중복·재시도를 포함해 센다 */
export type PageCounter = { pages: number; rows: number };

export function newCounter(): PageCounter {
  return { pages: 0, rows: 0 };
}

export function countRows(counter: PageCounter, n: number): void {
  counter.rows += n;
  if (counter.rows > OFFICIAL_LIMITS.maxRows) throw new UpstreamError('UPSTREAM_LIMIT');
}

/** Retry-After: 초 또는 HTTP-date → 남은 양의 초 (검증 실패 시 undefined) */
export function parseRetryAfter(raw: string | null, nowMs: number): number | undefined {
  if (!raw) return undefined;
  const t = raw.trim();
  if (/^\d{1,6}$/.test(t)) {
    const s = Number(t);
    return s > 0 ? s : undefined;
  }
  const at = Date.parse(t);
  if (!Number.isFinite(at)) return undefined;
  const s = Math.ceil((at - nowMs) / 1000);
  return s > 0 && s < 86400 * 7 ? s : undefined;
}

async function readCapped(res: Response, cap: number): Promise<Uint8Array> {
  const declared = res.headers.get('content-length');
  if (declared !== null && Number(declared) > cap) {
    await res.body?.cancel().catch(() => undefined);
    throw new UpstreamError('UPSTREAM_LIMIT');
  }
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel().catch(() => undefined);
      throw new UpstreamError('UPSTREAM_LIMIT');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function parseJsonBytes(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new UpstreamError('UPSTREAM_SCHEMA');
  }
}

export type StatusClassifier = (status: number, body: unknown) => ErrorCode | null;

function defaultClassify(status: number): ErrorCode {
  if (status === 401) return 'INVALID_CREDENTIALS';
  if (status === 403) return 'PERMISSION_DENIED';
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 500) return 'UPSTREAM_UNAVAILABLE';
  return 'UPSTREAM_BAD_REQUEST';
}

const RETRYABLE_STATUS = (s: number) => s === 429 || s >= 500;

/**
 * 고정 origin 으로 GET 하고 JSON 을 반환한다. 실패는 UpstreamError(code) 로만 던진다.
 * 410 은 cursorExpired=true 로 표시해 호출자가 chunk 를 한 번 재시작할 수 있게 한다.
 */
export async function getJson(
  ctx: CollectCtx,
  counter: PageCounter,
  url: URL,
  headers: Record<string, string>,
  classify?: StatusClassifier,
): Promise<unknown> {
  if (!ALLOWED_ORIGINS.has(url.origin) || url.protocol !== 'https:') throw new UpstreamError('UPSTREAM_BAD_REQUEST');
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const clock = ctx.clock ?? (() => Date.now());
  for (let attempt = 0; ; attempt++) {
    if (ctx.signal.aborted) throw new UpstreamError('UPSTREAM_TIMEOUT');
    // 남은 제공사 예산이 없으면 새 페이지 요청을 시작하지 않는다
    if (ctx.deadlineMs !== undefined && clock() >= ctx.deadlineMs) throw new UpstreamError('UPSTREAM_TIMEOUT');
    counter.pages += 1;
    if (counter.pages > OFFICIAL_LIMITS.maxPages) throw new UpstreamError('UPSTREAM_LIMIT');
    let res: Response | null = null;
    let failure: UpstreamError | null = null;
    const pageTimeout = AbortSignal.timeout(OFFICIAL_LIMITS.pageTimeoutMs);
    try {
      res = await ctx.fetch(url, {
        method: 'GET',
        headers: { accept: 'application/json', ...headers },
        redirect: 'manual',
        signal: AbortSignal.any([ctx.signal, pageTimeout]),
      });
    } catch (e) {
      const name = (e as { name?: string } | null)?.name;
      failure =
        name === 'TimeoutError' || (name === 'AbortError' && pageTimeout.aborted)
          ? new UpstreamError('UPSTREAM_TIMEOUT')
          : ctx.signal.aborted
            ? new UpstreamError('UPSTREAM_TIMEOUT')
            : new UpstreamError('UPSTREAM_UNAVAILABLE');
    }
    let retryAfterSec: number | undefined;
    if (res) {
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        throw new UpstreamError('UPSTREAM_BAD_REQUEST'); // redirect 거절
      }
      if (res.ok) {
        try {
          return parseJsonBytes(await readCapped(res, OFFICIAL_LIMITS.maxBodyBytes));
        } catch (e) {
          if (e instanceof UpstreamError) throw e;
          const name = (e as { name?: string } | null)?.name;
          throw new UpstreamError(name === 'TimeoutError' || name === 'AbortError' ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE');
        }
      }
      retryAfterSec = parseRetryAfter(res.headers.get('retry-after'), clock());
      let body: unknown = null;
      try {
        body = parseJsonBytes(await readCapped(res, 1024 * 1024));
      } catch {
        body = null; // 오류 본문은 분류용으로만, 실패해도 무시
      }
      if (res.status === 410) throw new UpstreamError('UPSTREAM_BAD_REQUEST', { cursorExpired: true });
      const code = classify?.(res.status, body) ?? defaultClassify(res.status);
      failure = new UpstreamError(code, { retryAfterSec });
      if (!RETRYABLE_STATUS(res.status)) throw failure;
    }
    // 재시도 가능한 실패 (429 / 5xx / 일시 네트워크·timeout)
    if (!failure) throw new UpstreamError('UPSTREAM_UNAVAILABLE');
    if (attempt >= OFFICIAL_LIMITS.retryDelaysMs.length) throw failure;
    const delay = Math.max(OFFICIAL_LIMITS.retryDelaysMs[attempt] ?? 1000, (retryAfterSec ?? 0) * 1000);
    if (ctx.deadlineMs !== undefined && clock() + delay > ctx.deadlineMs) throw failure; // 남은 예산 초과 → 즉시 실패
    await sleep(delay);
  }
}

/** RFC 3339 (초 단위, Z) */
export function rfc3339(utcSec: number): string {
  return new Date(utcSec * 1000).toISOString().replace('.000Z', 'Z');
}

/** RFC 3339 (ms 허용) → 초 단위로 내림. offset 필수 */
export function parseRfc3339Floor(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(raw)) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms / 1000) : null;
}

/** RFC 3339 → Unix 초 (정수 초만 허용) */
export function parseRfc3339(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.0+)?(?:Z|[+-]\d{2}:\d{2})$/.test(raw)) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms % 1000 === 0 ? ms / 1000 : null;
}

/** 범위를 최대 chunkSec 단위로 분할 */
export function chunkRange(start: number, end: number, chunkSec: number): { startUtc: number; endUtc: number }[] {
  const out: { startUtc: number; endUtc: number }[] = [];
  for (let s = start; s < end; s += chunkSec) out.push({ startUtc: s, endUtc: Math.min(end, s + chunkSec) });
  return out;
}

/** 페이지 커서 반복 감지 */
export function assertFreshCursor(seen: Set<string>, cursor: string): void {
  if (seen.has(cursor)) throw new UpstreamError('UPSTREAM_SCHEMA');
  seen.add(cursor);
}
