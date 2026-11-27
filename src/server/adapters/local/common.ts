import 'server-only';

import { createHash } from 'node:crypto';
import { MODEL_UNATTRIBUTED, MODEL_UNKNOWN } from '@/domain/types';
import type { ErrorCode, NormalizedRow } from '@/domain/types';

// 로컬 파서 공통 유틸 (SPEC 2.1 / 2.5). 프롬프트·응답·도구 입출력은 읽어도 저장하지 않는다.

/** 행 단위 선택 근거. usage_buckets.event_version(JSON object) 에 저장한다. */
export type EventVersion = {
  /** 사전식 최대 비교용 랭크 (숫자는 숫자로, 문자열은 문자열로 비교) */
  candidateRank: (number | string)[];
  /** 같은 ID 에서 확인된 가장 이른 유효 시각 (ms) */
  timestampMs: number;
  /** requestId 존재 시 sha256([1, requestId]) */
  requestKey: string | null;
  /** 행 단위 세부 관측 제약 (구버전 필드 누락 등) */
  partial: boolean;
};

export type LocalRow = NormalizedRow & { eventVersion: EventVersion | null };

export type WarningCounts = Partial<Record<ErrorCode, number>>;

export function addWarning(w: WarningCounts, code: ErrorCode, n = 1): void {
  w[code] = (w[code] ?? 0) + n;
}

export function mergeWarnings(into: WarningCounts, from: WarningCounts): void {
  for (const [k, v] of Object.entries(from) as [ErrorCode, number][]) addWarning(into, k, v);
}

export function warningTotal(w: WarningCounts): number {
  return Object.values(w).reduce<number>((a, b) => a + (b ?? 0), 0);
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** 해시 입력: UTF-8 JSON.stringify 배열 */
export function hashParts(parts: readonly unknown[]): string {
  return sha256Hex(Buffer.from(JSON.stringify(parts), 'utf8'));
}

const MODEL_PATTERN = /^[A-Za-z0-9._:/-]{1,128}$/;

/** 모델 이름 정규화: BOM 없는 1~128자 `[A-Za-z0-9._:/-]` 만 허용, 예약 ID 는 unknown */
export function normalizeModel(raw: unknown): string {
  if (typeof raw !== 'string') return MODEL_UNKNOWN;
  if (raw.charCodeAt(0) === 0xfeff) return MODEL_UNKNOWN;
  if (!MODEL_PATTERN.test(raw)) return MODEL_UNKNOWN;
  if (raw === MODEL_UNKNOWN || raw === MODEL_UNATTRIBUTED) return MODEL_UNKNOWN;
  return raw;
}

const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** offset 포함 ISO timestamp → epoch ms. 형식 오류면 null */
export function parseIsoMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !ISO_WITH_OFFSET.test(raw)) return null;
  const v = Date.parse(raw);
  return Number.isFinite(v) && v >= 0 ? v : null;
}

export function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** 선택 정수 필드: 없으면 null, 형식 오류면 undefined */
export function optCount(v: unknown): number | null | undefined {
  if (v === undefined || v === null) return null;
  return isCount(v) ? v : undefined;
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 세션/메시지 ID: 비어 있지 않은 짧은 문자열 */
export function isIdString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\u0000-\u001f]/.test(v);
}

/** 사전식 랭크 비교: a>b 이면 양수 */
export function compareRank(a: readonly (number | string)[], b: readonly (number | string)[]): number {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1;
    const sx = String(x);
    const sy = String(y);
    if (sx !== sy) return sx < sy ? -1 : 1;
  }
  return 0;
}

export type Candidate = { row: LocalRow; version: EventVersion };

/**
 * 같은 행 ID 의 두 후보(또는 DB 기존 행)를 병합한다: 값은 랭크가 높은 쪽, 집계 시각은 가장 이른 값.
 * 두 후보의 requestKey 가 서로 다르면 DUPLICATE_EVENT_CONFLICT(부분 상태)로 표시하고 중복 합산하지 않는다.
 */
export function mergeCandidate(a: Candidate, b: Candidate, warnings?: WarningCounts): Candidate {
  const conflict =
    a.version.requestKey !== null && b.version.requestKey !== null && a.version.requestKey !== b.version.requestKey;
  if (conflict && warnings) addWarning(warnings, 'DUPLICATE_EVENT_CONFLICT');
  const best = compareRank(b.version.candidateRank, a.version.candidateRank) > 0 ? b : a;
  const earliest = Math.min(a.version.timestampMs, b.version.timestampMs);
  const version: EventVersion = {
    ...best.version,
    timestampMs: earliest,
    requestKey: best.version.requestKey ?? a.version.requestKey ?? b.version.requestKey,
    partial: best.version.partial || conflict,
  };
  return { row: { ...best.row, bucketStartUtc: Math.floor(earliest / 1000), eventVersion: version }, version };
}

export function parseEventVersion(raw: string | null): EventVersion | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<EventVersion>;
    if (!Array.isArray(v.candidateRank) || typeof v.timestampMs !== 'number') return null;
    return {
      candidateRank: v.candidateRank,
      timestampMs: v.timestampMs,
      requestKey: typeof v.requestKey === 'string' ? v.requestKey : null,
      partial: v.partial === true,
    };
  } catch {
    return null;
  }
}

export function localRowBase(
  fields: Pick<NormalizedRow, 'id' | 'provider' | 'stream' | 'scopeKey' | 'model' | 'sessionKey'> & {
    timestampMs: number;
    observedAtUtc: number;
  },
): Omit<
  NormalizedRow,
  | 'inputUncached'
  | 'inputCached'
  | 'inputCacheWrite'
  | 'outputVisible'
  | 'outputUnclassified'
  | 'reasoning'
  | 'tokensTotal'
  | 'requestCount'
> {
  return {
    id: fields.id,
    provider: fields.provider,
    source: 'local_cli',
    stream: fields.stream,
    scopeKey: fields.scopeKey,
    metric: 'usage',
    model: fields.model,
    bucketStartUtc: Math.floor(fields.timestampMs / 1000), // ms → 초 내림
    bucketWidthSec: 0,
    tokenCoverage: 'full',
    costUsdMicros: null,
    sessionKey: fields.sessionKey,
    observedAtUtc: fields.observedAtUtc,
  };
}
