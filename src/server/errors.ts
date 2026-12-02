import 'server-only';

import { ZodError } from 'zod';
import { DataIntegrityError } from '@/domain/aggregate';
import { RangeExceededError } from '@/domain/money';
import type { ErrorCode, Provider, PublicError } from '@/domain/types';

// 코드별 고정 한국어 문구 (SPEC 2.6). 원격 메시지·응답 원문·절대경로·키를 절대 포함하지 않는다.
export const ERROR_MESSAGES: Record<ErrorCode, string> = {
  INVALID_INPUT: '요청 값이 올바르지 않습니다.',
  PROVIDER_NOT_FOUND: '등록되지 않은 제공사입니다.',
  ORIGIN_FORBIDDEN: '허용되지 않은 요청 출처입니다.',
  UNSUPPORTED_MEDIA_TYPE: 'JSON 형식의 요청만 지원합니다.',
  PAYLOAD_TOO_LARGE: '요청 본문이 허용 크기를 초과했습니다.',
  SYNC_IN_PROGRESS: '다른 동기화 또는 설정 변경이 진행 중입니다.',
  DB_BUSY: '데이터베이스가 사용 중입니다. 잠시 후 다시 시도하세요.',
  DATA_RANGE_EXCEEDED: '집계 값이 안전한 숫자 범위를 초과했습니다.',
  INTERNAL: '내부 오류가 발생했습니다.',
  UNAUTHORIZED: '인증이 필요하거나 인증 정보가 올바르지 않습니다.',
  LOGIN_RATE_LIMITED: '로그인 시도가 너무 많습니다. 잠시 후 다시 시도하세요.',
  MODE_UNSUPPORTED: '현재 배포 모드에서는 지원하지 않는 요청입니다.',
  SERVICE_UNAVAILABLE: '서비스를 일시적으로 사용할 수 없습니다.',
  UPSTREAM_DATA_NOT_READY: '제공사 집계 데이터가 아직 준비되지 않았습니다. 잠시 후 다시 시도하세요.',
  NOT_CONFIGURED: '자격증명 또는 설정이 필요합니다.',
  INVALID_CREDENTIALS: '자격증명이 올바르지 않습니다.',
  PERMISSION_DENIED: '권한이 부족합니다.',
  API_VERSION_UNSUPPORTED: 'API 버전 또는 베타 헤더가 거절되었습니다.',
  METRIC_UNAVAILABLE: '구성한 지표를 사용할 수 없습니다.',
  RATE_LIMITED: '요청 한도를 초과했습니다. 잠시 후 다시 시도하세요.',
  UPSTREAM_TIMEOUT: '제공사 응답 시간이 초과되었습니다.',
  UPSTREAM_UNAVAILABLE: '제공사 서비스에 연결할 수 없습니다.',
  UPSTREAM_BAD_REQUEST: '제공사가 요청을 거절했습니다.',
  UPSTREAM_SCHEMA: '제공사 응답 형식이 예상과 다릅니다.',
  UPSTREAM_LIMIT: '제공사 응답이 처리 상한을 초과했습니다.',
  LOG_ROOT_MISSING: '로그 폴더를 찾을 수 없습니다.',
  LOG_ACCESS_DENIED: '로그 폴더에 접근할 수 없습니다.',
  INVALID_LOG_RECORD: '손상된 로그 레코드를 건너뛰었습니다.',
  UNSUPPORTED_LOG_SCHEMA: '지원하지 않는 로그 형식입니다.',
  FILE_PENDING_TAIL: '기록 중인 로그 줄은 다음 동기화에서 읽습니다.',
  FILE_CHANGED: '읽는 중 파일이 변경되어 다음 동기화에서 다시 읽습니다.',
  LOCAL_SCAN_LIMIT: '로컬 스캔 상한에 도달해 일부만 수집했습니다.',
  DUPLICATE_EVENT_CONFLICT: '중복 이벤트 충돌이 감지되어 일부만 반영했습니다.',
  COUNTER_DISCONTINUITY: '누적 카운터가 불연속이어서 일부 구간을 건너뛰었습니다.',
};

const HTTP_STATUS: Partial<Record<ErrorCode, number>> = {
  INVALID_INPUT: 400,
  PROVIDER_NOT_FOUND: 404,
  ORIGIN_FORBIDDEN: 403,
  UNSUPPORTED_MEDIA_TYPE: 415,
  PAYLOAD_TOO_LARGE: 413,
  SYNC_IN_PROGRESS: 409,
  DB_BUSY: 503,
  DATA_RANGE_EXCEEDED: 500,
  INTERNAL: 500,
  UNAUTHORIZED: 401,
  LOGIN_RATE_LIMITED: 429,
  MODE_UNSUPPORTED: 400,
  SERVICE_UNAVAILABLE: 503,
};

const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'SERVICE_UNAVAILABLE',
  'UPSTREAM_DATA_NOT_READY',
  'LOGIN_RATE_LIMITED',
  'RATE_LIMITED',
  'UPSTREAM_TIMEOUT',
  'UPSTREAM_UNAVAILABLE',
  'DB_BUSY',
  'FILE_CHANGED',
  'FILE_PENDING_TAIL',
  'LOCAL_SCAN_LIMIT',
]);

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly provider?: Provider;
  readonly stream?: string;
  readonly retryAfterSec?: number;

  constructor(code: ErrorCode, opts: { provider?: Provider; stream?: string; retryAfterSec?: number } = {}) {
    super(code);
    this.name = 'AppError';
    this.code = code;
    this.provider = opts.provider;
    this.stream = opts.stream;
    this.retryAfterSec = opts.retryAfterSec;
  }

  get status(): number {
    return HTTP_STATUS[this.code] ?? 500;
  }
}

export function publicError(
  code: ErrorCode,
  opts: { provider?: Provider; stream?: string; retryAfterSec?: number } = {},
): PublicError {
  const e: PublicError = { code, message: ERROR_MESSAGES[code], retryable: RETRYABLE.has(code) };
  if (opts.provider) e.provider = opts.provider;
  if (opts.stream) e.stream = opts.stream;
  if (opts.retryAfterSec !== undefined && opts.retryAfterSec > 0) e.retryAfterSec = opts.retryAfterSec;
  return e;
}

function errCode(e: unknown): string {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' ? c : '';
}

function isSqliteBusy(e: unknown): boolean {
  const code = errCode(e);
  return code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED');
}

/** 원격 libSQL 연결·서버 오류 (URL·토큰·SQL 은 노출하지 않음) */
function isDbUnavailable(e: unknown): boolean {
  const code = errCode(e);
  return /^(HRANA_|SERVER_ERROR|HTTP_|WEBSOCKETS_|STREAM_|CONNECTION_)/.test(code) || code === 'SQLITE_CANTOPEN';
}

/** 알 수 없는 예외를 공개 가능한 AppError 로 변환한다. 원문은 노출하지 않는다. */
export function toAppError(e: unknown): AppError {
  if (e instanceof AppError) return e;
  if (e instanceof ZodError) return new AppError('INVALID_INPUT');
  if (e instanceof RangeExceededError) return new AppError('DATA_RANGE_EXCEEDED');
  if (e instanceof DataIntegrityError) return new AppError('INTERNAL');
  if (isSqliteBusy(e)) return new AppError('DB_BUSY');
  if (isDbUnavailable(e)) return new AppError('SERVICE_UNAVAILABLE');
  return new AppError('INTERNAL');
}

export function toPublic(e: AppError): PublicError {
  return publicError(e.code, { provider: e.provider, stream: e.stream, retryAfterSec: e.retryAfterSec });
}
