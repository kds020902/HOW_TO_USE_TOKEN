// KST(Asia/Seoul, UTC+9, DST 없음) 기간 계산 — SPEC 2.2
// 규칙: tK = tUtc + 9h 로 이동한 뒤 UTC 달력 연산(getUTC*)만 사용한다. 호스트 시스템 시간대와 무관하다.
// 모든 구간은 Unix 초 단위 반열린 구간 [start, end) 이다.

import type { Period, QuotaPeriod, Range } from './types';

export const KST_OFFSET_SEC = 9 * 3600;
export const DAY_SEC = 86400;
export const HOUR_SEC = 3600;
export const WEEK_SEC = 7 * DAY_SEC;

export type KstParts = {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number;
  second: number;
  /** ISO 요일: 월=1 … 일=7 */
  isoWeekday: number;
};

export function kstParts(utcSec: number): KstParts {
  const d = new Date((utcSec + KST_OFFSET_SEC) * 1000);
  const dow = d.getUTCDay(); // 일=0
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    isoWeekday: dow === 0 ? 7 : dow,
  };
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** KST 날짜 문자열 `YYYY-MM-DD` (SQLite 생성열 date_kst 와 동일 규칙) */
export function kstDateString(utcSec: number): string {
  const p = kstParts(utcSec);
  return `${String(p.year).padStart(4, '0')}-${pad2(p.month)}-${pad2(p.day)}`;
}

/** KST 달력 날짜(연·월·일)의 00:00 KST 를 UTC 초로 변환. month 는 1-12, 범위 밖 값은 Date.UTC 규칙으로 정규화 */
export function kstMidnightUtc(year: number, month: number, day: number): number {
  return Date.UTC(year, month - 1, day) / 1000 - KST_OFFSET_SEC;
}

/** `YYYY-MM-DD` KST 날짜의 00:00 KST → UTC 초 */
export function kstDateToUtc(dateKst: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKst);
  if (!m) throw new Error(`invalid KST date: ${dateKst}`);
  return kstMidnightUtc(Number(m[1]), Number(m[2]), Number(m[3]));
}

export function startOfKstDay(utcSec: number): number {
  const p = kstParts(utcSec);
  return kstMidnightUtc(p.year, p.month, p.day);
}

export function addKstDays(dateKst: string, days: number): string {
  return kstDateString(kstDateToUtc(dateKst) + days * DAY_SEC);
}

/** 요청 시점 nowMs 로부터 기간 구간을 계산한다. */
export function periodRange(period: Period | QuotaPeriod | 'week', nowMs: number): Range {
  const nowSec = Math.floor(nowMs / 1000);
  const p = kstParts(nowSec);
  const todayStart = kstMidnightUtc(p.year, p.month, p.day);
  switch (period) {
    case 'today':
    case 'day':
      return { startUtc: todayStart, endUtc: todayStart + DAY_SEC };
    case 'last7':
      return { startUtc: todayStart - 6 * DAY_SEC, endUtc: todayStart + DAY_SEC };
    case 'month':
      return { startUtc: kstMidnightUtc(p.year, p.month, 1), endUtc: kstMidnightUtc(p.year, p.month + 1, 1) };
    case 'week': {
      const weekStart = todayStart - (p.isoWeekday - 1) * DAY_SEC;
      return { startUtc: weekStart, endUtc: weekStart + WEEK_SEC };
    }
  }
}

/** 필터 기간 → 선택 목표 기간 (SPEC 2.6: today→day, last7→week, month→month) */
export function quotaPeriodFor(period: Period): QuotaPeriod {
  return period === 'today' ? 'day' : period === 'last7' ? 'week' : 'month';
}

/**
 * 읽기 종료 경계(배타). `min(end, now)` 이며, 버킷 시작이 now 와 정확히 같은 순간이면 제외되도록
 * 정수 초 버킷 시작 s 에 대해 `s < readEnd ⇔ s*1000 < nowMs` 가 성립하게 올림한다.
 */
export function readEnd(range: Range, nowMs: number): number {
  return Math.min(range.endUtc, Math.ceil(nowMs / 1000));
}

/** 이벤트/시간 버킷 시작 시각이 [range.start, min(range.end, now)) 에 포함되는지 */
export function isStartInRange(startUtc: number, range: Range, nowMs: number): boolean {
  return startUtc >= range.startUtc && startUtc < readEnd(range, nowMs);
}

/** 구간 안의 KST 날짜 목록 (now 이후의 미래 날짜는 제외) */
export function kstDatesInRange(range: Range, nowMs: number): string[] {
  const end = readEnd(range, nowMs);
  const out: string[] = [];
  for (let t = startOfKstDay(range.startUtc); t < end; t += DAY_SEC) {
    if (t + DAY_SEC <= range.startUtc) continue;
    out.push(kstDateString(t));
  }
  return out;
}

export function floorToHour(utcSec: number): number {
  return Math.floor(utcSec / HOUR_SEC) * HOUR_SEC;
}

export function floorToUtcDay(utcSec: number): number {
  return Math.floor(utcSec / DAY_SEC) * DAY_SEC;
}
