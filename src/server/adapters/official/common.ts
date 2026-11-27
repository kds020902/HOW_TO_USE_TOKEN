import 'server-only';

import { decimalToScaledInt } from '@/domain/money';
import type { NormalizedRow, OfficialStream, Provider } from '@/domain/types';
import { hashParts, isCount } from '../local/common';
import { UpstreamError } from './http';

// 공식 어댑터 공통: 행 ID, 버킷 중복 검증, 금액 정규화

/** 공식 행 ID = sha256([1, provider, 'official_api', scopeKey, stream, startUtc, width, model]) */
export function officialRowId(
  provider: Provider,
  scopeKey: string,
  stream: OfficialStream,
  startUtc: number,
  width: 3600 | 86400,
  model: string,
): string {
  return hashParts([1, provider, 'official_api', scopeKey, stream, startUtc, width, model]);
}

export function requireCount(v: unknown): number {
  if (!isCount(v)) throw new UpstreamError('UPSTREAM_SCHEMA');
  return v;
}

export function optionalCount(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  return requireCount(v);
}

/** JSON number 또는 십진 문자열 → 지수 표기 없는 십진 문자열 */
export function toDecimalString(v: unknown): string {
  if (typeof v === 'string' && /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(v.trim())) return v.trim();
  if (typeof v === 'number' && Number.isFinite(v)) {
    const s = String(v);
    if (!/e/i.test(s)) return s;
    return v.toFixed(20).replace(/0+$/, '').replace(/\.$/, '');
  }
  throw new UpstreamError('UPSTREAM_SCHEMA');
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** 금액 → USD micros (한 번 half-away 반올림). unit='cents' 는 미국 센트 분수 */
export function amountToMicros(v: unknown, unit: 'usd' | 'cents'): bigint {
  const micros = decimalToScaledInt(toDecimalString(v), unit === 'usd' ? 6 : 4);
  if (micros > MAX_SAFE || micros < -MAX_SAFE) throw new UpstreamError('UPSTREAM_SCHEMA');
  return micros;
}

export function safeMicros(v: bigint): number {
  if (v > MAX_SAFE || v < -MAX_SAFE) throw new UpstreamError('UPSTREAM_SCHEMA');
  return Number(v);
}

function valueKey(r: NormalizedRow): string {
  return JSON.stringify([
    r.inputUncached,
    r.inputCached,
    r.inputCacheWrite,
    r.outputVisible,
    r.outputUnclassified,
    r.reasoning,
    r.tokensTotal,
    r.requestCount,
    r.costUsdMicros,
    r.tokenCoverage,
  ]);
}

/**
 * 같은 응답 버킷·행이 다시 나오면 정규화 값이 같은 경우만 중복을 무시하고, 충돌하면 UPSTREAM_SCHEMA.
 */
export class SnapshotRows {
  private readonly byId = new Map<string, NormalizedRow>();

  add(row: NormalizedRow): void {
    const prev = this.byId.get(row.id);
    if (prev) {
      if (valueKey(prev) !== valueKey(row)) throw new UpstreamError('UPSTREAM_SCHEMA');
      return;
    }
    this.byId.set(row.id, row);
  }

  get size(): number {
    return this.byId.size;
  }

  rows(): NormalizedRow[] {
    return [...this.byId.values()].sort((a, b) => a.bucketStartUtc - b.bucketStartUtc || (a.model < b.model ? -1 : 1));
  }
}

export function baseOfficialRow(
  p: Pick<NormalizedRow, 'id' | 'provider' | 'stream' | 'scopeKey' | 'metric' | 'model' | 'bucketStartUtc' | 'bucketWidthSec'> & {
    observedAtUtc: number;
  },
): NormalizedRow {
  return {
    ...p,
    source: 'official_api',
    tokenCoverage: 'none',
    inputUncached: null,
    inputCached: null,
    inputCacheWrite: null,
    outputVisible: null,
    outputUnclassified: null,
    reasoning: null,
    tokensTotal: null,
    requestCount: null,
    costUsdMicros: null,
    sessionKey: null,
  };
}

export function asObject(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new UpstreamError('UPSTREAM_SCHEMA');
  return v as Record<string, unknown>;
}

export function asArray(v: unknown): unknown[] {
  if (!Array.isArray(v)) throw new UpstreamError('UPSTREAM_SCHEMA');
  return v;
}

/** has_more / next_page 페이지 형식 검증 */
export function nextPageOf(page: Record<string, unknown>): string | null {
  if (page.has_more === true) {
    if (typeof page.next_page !== 'string' || page.next_page.length === 0 || page.next_page.length > 4096)
      throw new UpstreamError('UPSTREAM_SCHEMA'); // 불완전 cursor
    return page.next_page;
  }
  if (page.has_more !== false && page.has_more !== undefined) throw new UpstreamError('UPSTREAM_SCHEMA');
  return null;
}
