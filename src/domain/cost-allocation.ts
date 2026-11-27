// OpenAI UTC 일 비용의 KST 날짜 배분 — SPEC 2.3
// UTC 일 D 의 첫 15시간 [D 00:00Z, D 15:00Z) = KST D 09:00~24:00 → KST 날짜 D
// 나머지 9시간 [D 15:00Z, D+1 00:00Z) = KST D+1 00:00~09:00 → KST 날짜 D+1
// 첫 몫 = roundHalfAway(micros*15/24), 둘째 몫 = 원본 - 첫 몫 (원본 합 보존)

import { DAY_SEC, kstDateString, kstDateToUtc } from './kst';
import { divRoundHalfAway } from './money';
import type { Range } from './types';

export type KstShare = { dateKst: string; micros: bigint };

export const FIRST_SHARE_HOURS = 15n;
export const DAY_HOURS = 24n;

export function allocateUtcDailyCost(utcDayStart: number, micros: bigint): [KstShare, KstShare] {
  if (utcDayStart % DAY_SEC !== 0) throw new Error('UTC day bucket must start at 00:00Z');
  const first = divRoundHalfAway(micros * FIRST_SHARE_HOURS, DAY_HOURS);
  const second = micros - first;
  // 00:00Z 는 같은 날짜의 09:00 KST, 15:00Z 는 다음 날짜의 00:00 KST
  return [
    { dateKst: kstDateString(utcDayStart), micros: first },
    { dateKst: kstDateString(utcDayStart + 15 * 3600), micros: second },
  ];
}

/**
 * KST 날짜 경계로 정렬된 구간에 대해, UTC 일 비용 행들의 배분 몫 중 그 구간의 KST 날짜에 속하는 몫만 합한다.
 * 분할 기준(15/9)은 원본 전체 금액에서 먼저 고정한다. `endExclusive`보다 늦게 시작하는 KST 날짜(미래)는 제외한다.
 */
export function sumAllocatedInRange(
  rows: readonly { bucketStartUtc: number; costUsdMicros: number | bigint }[],
  range: Range,
  endExclusive: number = range.endUtc,
): bigint {
  let total = 0n;
  for (const row of rows) {
    const micros = typeof row.costUsdMicros === 'bigint' ? row.costUsdMicros : BigInt(row.costUsdMicros);
    for (const share of allocateUtcDailyCost(row.bucketStartUtc, micros)) {
      const dayStart = kstDateToUtc(share.dateKst);
      if (dayStart >= range.startUtc && dayStart < range.endUtc && dayStart < endExclusive) total += share.micros;
    }
  }
  return total;
}

/** 구간과 겹칠 수 있는 UTC 일 비용 행의 원본 시작 범위 (KST 날짜 D 는 UTC 일 D-1, D 에서 몫을 받는다) */
export function utcDailyLookupRange(range: Range): Range {
  const start = Math.floor(range.startUtc / DAY_SEC) * DAY_SEC - DAY_SEC;
  return { startUtc: Math.max(0, start), endUtc: range.endUtc };
}
