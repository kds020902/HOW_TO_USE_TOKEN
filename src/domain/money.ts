// 금액·정수 안전 연산 — SPEC 2.1
// 비용은 부호 있는 USD micros(1 USD = 1,000,000) 정수. 집계는 BigInt 로 누적하고,
// DTO 로 내보낼 때만 안전 정수/6자리 십진 문자열로 변환한다.

export const MICROS_PER_USD = 1_000_000n;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

export class RangeExceededError extends Error {
  constructor(what: string) {
    super(`DATA_RANGE_EXCEEDED: ${what}`);
    this.name = 'RangeExceededError';
  }
}

/** 0 에서 먼 쪽으로 반올림하는 정수 나눗셈 (half-away-from-zero) */
export function divRoundHalfAway(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new Error('division by zero');
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  let q = n / d;
  const r = n % d;
  if (r * 2n >= d) q += 1n;
  return negative ? -q : q;
}

/** 실수 곱셈 결과를 half-away 로 반올림 (Number 범위 내 표시용 계산) */
export function roundHalfAway(x: number): number {
  return x < 0 ? -Math.round(-x) : Math.round(x);
}

/**
 * 십진수 문자열을 지정한 소수 자릿수 단위의 정수로 변환한다(한 번만 half-away 반올림).
 * 예: decimalToScaledInt('1.25', 6) === 1250000n
 */
export function decimalToScaledInt(input: string, scale: number): bigint {
  const s = input.trim();
  const m = /^([+-])?(\d+)(?:\.(\d+))?$/.exec(s) ?? /^([+-])?()\.(\d+)$/.exec(s);
  if (!m) throw new Error('invalid decimal');
  const sign = m[1] === '-' ? -1n : 1n;
  const intPart = m[2] && m[2].length > 0 ? m[2] : '0';
  const frac = m[3] ?? '';
  const kept = frac.slice(0, scale).padEnd(scale, '0');
  const rest = frac.slice(scale);
  let magnitude = BigInt(intPart) * 10n ** BigInt(scale) + BigInt(kept === '' ? '0' : kept);
  if (rest.length > 0 && rest.charCodeAt(0) >= 53 /* '5' */) magnitude += 1n;
  return sign * magnitude;
}

/** USD 십진 문자열 → micros */
export function usdToMicros(usd: string): bigint {
  return decimalToScaledInt(usd, 6);
}

/** USD 의 fractional cents 문자열 → micros (1 cent = 10,000 micros) */
export function centsToMicros(cents: string): bigint {
  // cents 를 소수 4자리 스케일로 읽으면 곧바로 micros 가 된다.
  return decimalToScaledInt(cents, 4);
}

/** micros → 정확히 6자리 소수의 USD 문자열 */
export function microsToUsd(micros: bigint | number): string {
  const v = typeof micros === 'bigint' ? micros : BigInt(micros);
  const negative = v < 0n;
  const abs = negative ? -v : v;
  const whole = abs / MICROS_PER_USD;
  const frac = (abs % MICROS_PER_USD).toString().padStart(6, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${frac}`;
}

/** BigInt → JS 안전 정수 (초과 시 DATA_RANGE_EXCEEDED) */
export function toSafeNumber(v: bigint, what = 'count'): number {
  if (v > MAX_SAFE || v < -MAX_SAFE) throw new RangeExceededError(what);
  return Number(v);
}

export function isSafeNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** 양수 USD 한도 문자열 검증: 정수 또는 소수 1~6자리 */
export const USD_LIMIT_PATTERN = /^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/;
