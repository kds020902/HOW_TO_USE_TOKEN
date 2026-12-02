import 'server-only';

import { isIP } from 'node:net';
import { dbNowSec, type AppContext } from '../context';
import type { Executor } from '../db/connection';
import { hmacHex, type DerivedKeys } from './session';

// 로그인 브루트포스 제한 (docs/SPEC_V2.md 2.3)
// - 요청마다 같은 write tx 로 IP bucket(15분 5회) 과 공통 bucket(1분 30회) 을 예약 (성공 여부 판정 이전)
// - DB 시각 기준 고정 창, 여러 함수 인스턴스가 같은 테이블 공유
// - IP 는 Vercel 이 삽입한 x-vercel-forwarded-for 의 유효한 단일 IP 만. 확인 불가 시 'unknown-ip' 공통 bucket
// - DB 키는 목적 분리 HMAC — 원본 IP·비밀번호를 저장하지 않는다

export const IP_WINDOW_SEC = 15 * 60;
export const IP_LIMIT = 5;
export const GLOBAL_WINDOW_SEC = 60;
export const GLOBAL_LIMIT = 30;
const CLEANUP_BATCH = 50;

/** x-vercel-forwarded-for 에서 유효한 단일 IP 하나 (일반 x-forwarded-for·여러 IP 는 사용하지 않음) */
export function clientIp(req: Request): string {
  const raw = req.headers.get('x-vercel-forwarded-for');
  if (!raw) return 'unknown-ip';
  const v = raw.trim();
  if (v.includes(',') || v.includes(' ') || isIP(v) === 0) return 'unknown-ip';
  return v.toLowerCase();
}

export type RateDecision = { limited: false } | { limited: true; retryAfterSec: number };

async function bump(tx: Executor, key: string, windowSec: number, now: number): Promise<{ attempts: number; windowEnd: number }> {
  const start = Math.floor(now / windowSec) * windowSec;
  const end = start + windowSec;
  await tx.run(
    `INSERT INTO auth_login_windows(bucket_key, window_start_utc, expires_at_utc, attempts) VALUES (?, ?, ?, 1)
     ON CONFLICT(bucket_key, window_start_utc) DO UPDATE SET attempts = attempts + 1`,
    [key, start, end],
  );
  const r = await tx.get('SELECT attempts FROM auth_login_windows WHERE bucket_key = ? AND window_start_utc = ?', [key, start]);
  return { attempts: Number(r?.attempts ?? 1), windowEnd: end };
}

/** 열린 write tx 안에서 두 bucket 을 예약하고 초과 여부를 판정한다. 만료 행은 소량 batch 로 정리 */
export async function reserveLoginAttempt(ctx: AppContext, tx: Executor, keys: DerivedKeys, ip: string): Promise<RateDecision> {
  const now = await dbNowSec(ctx, tx);
  await tx.run(
    `DELETE FROM auth_login_windows WHERE rowid IN
       (SELECT rowid FROM auth_login_windows WHERE expires_at_utc <= ? LIMIT ${CLEANUP_BATCH})`,
    [now],
  );
  await tx.run(
    `DELETE FROM auth_sessions WHERE rowid IN
       (SELECT rowid FROM auth_sessions WHERE expires_at_utc <= ? LIMIT ${CLEANUP_BATCH})`,
    [now],
  );
  const ipB = await bump(tx, hmacHex(keys.rateLimit, `ip\n${ip}`), IP_WINDOW_SEC, now);
  const globalB = await bump(tx, hmacHex(keys.rateLimit, 'global'), GLOBAL_WINDOW_SEC, now);
  const waits: number[] = [];
  if (ipB.attempts > IP_LIMIT) waits.push(ipB.windowEnd - now);
  if (globalB.attempts > GLOBAL_LIMIT) waits.push(globalB.windowEnd - now);
  if (waits.length === 0) return { limited: false };
  return { limited: true, retryAfterSec: Math.max(1, ...waits) };
}
