import { afterEach, describe, expect, it } from 'vitest';
import {
  addKstDays,
  isStartInRange,
  kstDateString,
  kstDatesInRange,
  kstParts,
  periodRange,
  quotaPeriodFor,
  readEnd,
} from '@/domain/kst';
import { ms, utc } from '../fixtures/factory';

const ORIGINAL_TZ = process.env.TZ;
afterEach(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

describe('KST 경계', () => {
  it('2026-11-29 14:59:59Z 는 일요일 23:59:59 KST, 15:00:00Z 는 월요일 00:00 KST', () => {
    const before = kstParts(utc('2026-11-29T14:59:59Z'));
    expect(before).toMatchObject({ year: 2026, month: 11, day: 29, hour: 23, minute: 59, second: 59, isoWeekday: 7 });
    const after = kstParts(utc('2026-11-29T15:00:00Z'));
    expect(after).toMatchObject({ year: 2026, month: 11, day: 30, hour: 0, minute: 0, second: 0, isoWeekday: 1 });
    expect(kstDateString(utc('2026-11-29T14:59:59Z'))).toBe('2026-11-29');
    expect(kstDateString(utc('2026-11-29T15:00:00Z'))).toBe('2026-11-30');
  });

  it('경계 양쪽은 서로 다른 day/week 구간이다', () => {
    const a = ms('2026-11-29T14:59:59Z');
    const b = ms('2026-11-29T15:00:00Z');
    expect(periodRange('today', a)).toEqual({ startUtc: utc('2026-11-28T15:00:00Z'), endUtc: utc('2026-11-29T15:00:00Z') });
    expect(periodRange('today', b)).toEqual({ startUtc: utc('2026-11-29T15:00:00Z'), endUtc: utc('2026-11-30T15:00:00Z') });
    // 월요일 시작 달력 주
    expect(periodRange('week', a)).toEqual({ startUtc: utc('2026-11-22T15:00:00Z'), endUtc: utc('2026-11-29T15:00:00Z') });
    expect(periodRange('week', b)).toEqual({ startUtc: utc('2026-11-29T15:00:00Z'), endUtc: utc('2026-12-06T15:00:00Z') });
    expect(periodRange('week', b).endUtc - periodRange('week', b).startUtc).toBe(604800);
  });

  it('11월→12월 월 경계', () => {
    const lastNov = ms('2026-11-30T14:59:59Z'); // KST 11-30 23:59:59
    const firstDec = ms('2026-11-30T15:00:00Z'); // KST 12-01 00:00
    expect(periodRange('month', lastNov)).toEqual({ startUtc: utc('2026-10-31T15:00:00Z'), endUtc: utc('2026-11-30T15:00:00Z') });
    expect(periodRange('month', firstDec)).toEqual({ startUtc: utc('2026-11-30T15:00:00Z'), endUtc: utc('2026-12-31T15:00:00Z') });
  });

  it('해 넘김: 2027-01-01 KST 의 월·주·날짜', () => {
    const now = ms('2026-12-31T15:30:00Z'); // KST 2027-01-01 00:30 (금)
    expect(kstDateString(now / 1000)).toBe('2027-01-01');
    expect(periodRange('month', now)).toEqual({ startUtc: utc('2026-12-31T15:00:00Z'), endUtc: utc('2027-01-31T15:00:00Z') });
    // 주는 2026-12-28(월) KST 시작
    expect(periodRange('week', now).startUtc).toBe(utc('2026-12-27T15:00:00Z'));
    expect(addKstDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('윤일 2028-02-29', () => {
    const now = ms('2028-02-28T15:30:00Z'); // KST 2028-02-29 00:30
    expect(kstDateString(now / 1000)).toBe('2028-02-29');
    expect(periodRange('month', now)).toEqual({ startUtc: utc('2028-01-31T15:00:00Z'), endUtc: utc('2028-02-29T15:00:00Z') });
    expect(addKstDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addKstDays('2028-02-28', 2)).toBe('2028-03-01');
    expect(addKstDays('2027-02-28', 1)).toBe('2027-03-01');
  });

  it('최근 7일(rolling)과 달력 주는 일치하지 않는다', () => {
    const now = ms('2026-12-02T03:00:00Z'); // 수요일 KST 12:00
    const last7 = periodRange('last7', now);
    const week = periodRange('week', now);
    expect(last7).toEqual({ startUtc: utc('2026-11-25T15:00:00Z'), endUtc: utc('2026-12-02T15:00:00Z') });
    expect(week).toEqual({ startUtc: utc('2026-11-29T15:00:00Z'), endUtc: utc('2026-12-06T15:00:00Z') });
    expect(last7).not.toEqual(week);
    expect(kstDatesInRange(last7, now)).toEqual([
      '2026-11-26',
      '2026-11-27',
      '2026-11-28',
      '2026-11-29',
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
    ]);
    // 미래 날짜는 목록에서 제외
    expect(kstDatesInRange(week, now)).toEqual(['2026-11-30', '2026-12-01', '2026-12-02']);
    expect(quotaPeriodFor('last7')).toBe('week');
    expect(quotaPeriodFor('today')).toBe('day');
    expect(quotaPeriodFor('month')).toBe('month');
  });

  it('지금과 정확히 같은 순간에 시작하는 버킷은 제외된다', () => {
    const nowMs = ms('2026-11-29T15:00:00Z');
    const range = periodRange('today', nowMs);
    const now = nowMs / 1000;
    expect(readEnd(range, nowMs)).toBe(now);
    expect(isStartInRange(now, range, nowMs)).toBe(false);
    expect(isStartInRange(now - 1, periodRange('week', nowMs - 1000), nowMs)).toBe(true);
    // 0.5초 지난 시점에는 해당 초에 시작한 버킷이 포함된다
    expect(isStartInRange(now, range, nowMs + 500)).toBe(true);
    // 구간 종료 이후는 제외
    expect(isStartInRange(range.endUtc, range, nowMs + 10 * 86400 * 1000)).toBe(false);
  });

  it.each(['UTC', 'America/New_York', 'America/Los_Angeles', 'Asia/Seoul'])('호스트 TZ=%s 에서도 결과 동일', (tz) => {
    process.env.TZ = tz;
    const now = ms('2026-11-29T14:59:59Z');
    expect(kstParts(now / 1000)).toMatchObject({ day: 29, hour: 23, isoWeekday: 7 });
    expect(periodRange('week', now)).toEqual({ startUtc: utc('2026-11-22T15:00:00Z'), endUtc: utc('2026-11-29T15:00:00Z') });
    expect(periodRange('month', now)).toEqual({ startUtc: utc('2026-10-31T15:00:00Z'), endUtc: utc('2026-11-30T15:00:00Z') });
    expect(kstDatesInRange(periodRange('last7', now), now)[0]).toBe('2026-11-23');
  });

  it('TZ 변경이 실제로 로컬 시간 계산에 반영되는 환경인지 확인 (대조군)', () => {
    process.env.TZ = 'UTC';
    const h1 = new Date(ms('2026-11-29T14:59:59Z')).getHours();
    process.env.TZ = 'Asia/Seoul';
    const h2 = new Date(ms('2026-11-29T14:59:59Z')).getHours();
    expect(h1).toBe(14);
    expect(h2).toBe(23);
  });
});
