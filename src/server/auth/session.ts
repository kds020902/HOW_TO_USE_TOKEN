import 'server-only';

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { dbNowSec, type AppContext } from '../context';
import type { Executor } from '../db/connection';

// Cloud 브라우저 세션 (docs/SPEC_V2.md 2.3)
// token = base64url(utf8(JSON.stringify([1,sid,iat,exp]))) + "." + base64url(HMAC-SHA256(sessionKey, APP_ORIGIN + "\n" + payloadB64))
// - sid: 32바이트 난수 base64url, 유효기간 12시간 고정, 미래 허용 60초
// - 형식·서명·시간을 먼저 검증한 뒤 sha256(sid) 로 DB 세션 행(동일 만료·미폐기)을 확인
// - AUTH_SECRET 회전 시 기존 쿠키 무효. 비밀번호·비교값·쿠키 원문은 출력하지 않는다

export const SESSION_COOKIE = 'aud_session';
export const SESSION_TTL_SEC = 12 * 3600;
export const CLOCK_SKEW_SEC = 60;

export type DerivedKeys = { login: Buffer; session: Buffer; rateLimit: Buffer };

/** 목적 문자열을 분리해 로그인 비교·세션 서명·rate-limit 식별자 키를 파생 */
export function deriveKeys(authSecret: string): DerivedKeys {
  const secret = Buffer.from(authSecret, 'base64url');
  const k = (purpose: string) => createHmac('sha256', secret).update(`aud:v1:${purpose}`).digest();
  return { login: k('login-compare'), session: k('session-sign'), rateLimit: k('login-rate-limit') };
}

export function hmacHex(key: Buffer, data: string): string {
  return createHmac('sha256', key).update(data, 'utf8').digest('hex');
}

/** 비밀번호: 양쪽을 동일 도메인의 HMAC-SHA256 고정 길이 digest 로 바꿔 상수 시간 비교 (공백·대소문자 보존) */
export function passwordMatches(keys: DerivedKeys, expected: string, given: string): boolean {
  const a = createHmac('sha256', keys.login).update(`password\n${expected}`, 'utf8').digest();
  const b = createHmac('sha256', keys.login).update(`password\n${given}`, 'utf8').digest();
  return timingSafeEqual(a, b);
}

function sign(keys: DerivedKeys, appOrigin: string, payloadB64: string): string {
  return createHmac('sha256', keys.session).update(`${appOrigin}\n${payloadB64}`, 'utf8').digest('base64url');
}

export function sidHash(sid: string): string {
  return createHash('sha256').update(sid, 'utf8').digest('hex');
}

export function encodeToken(keys: DerivedKeys, appOrigin: string, sid: string, iat: number, exp: number): string {
  const payloadB64 = Buffer.from(JSON.stringify([1, sid, iat, exp]), 'utf8').toString('base64url');
  return `${payloadB64}.${sign(keys, appOrigin, payloadB64)}`;
}

const B64URL = /^[A-Za-z0-9_-]+$/;

function canonicalB64url(s: string): Buffer | null {
  if (!B64URL.test(s)) return null;
  const buf = Buffer.from(s, 'base64url');
  return buf.toString('base64url') === s ? buf : null; // 비정규 표기 거부
}

export type TokenClaims = { sid: string; iat: number; exp: number };

/** 형식·버전·길이·서명·시간 검증 (DB 확인 전 단계). 실패하면 null */
export function verifyToken(keys: DerivedKeys, appOrigin: string, token: string | undefined | null, nowSec: number): TokenClaims | null {
  if (!token || token.length > 512) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts as [string, string];
  const payload = canonicalB64url(payloadB64);
  const sig = canonicalB64url(sigB64);
  if (!payload || !sig || sig.length !== 32) return null;
  const expected = Buffer.from(sign(keys, appOrigin, payloadB64), 'base64url');
  if (!timingSafeEqual(sig, expected)) return null;
  let arr: unknown;
  try {
    arr = JSON.parse(payload.toString('utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(arr) || arr.length !== 4) return null;
  const [v, sid, iat, exp] = arr as unknown[];
  if (v !== 1 || typeof sid !== 'string' || !canonicalB64url(sid) || Buffer.from(sid, 'base64url').length !== 32) return null;
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) return null;
  const i = iat as number;
  const e = exp as number;
  if (e - i !== SESSION_TTL_SEC || i > nowSec + CLOCK_SKEW_SEC || e <= nowSec) return null;
  return { sid, iat: i, exp: e };
}

/** 쿠키 헤더에서 aud_session 값 추출 */
export function readSessionCookie(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === SESSION_COOKIE) return part.slice(idx + 1).trim();
  }
  return null;
}

export function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}`;
}

export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

/** 새 세션 발행 (열린 write tx 안에서) */
export async function issueSession(ctx: AppContext, tx: Executor, keys: DerivedKeys, appOrigin: string): Promise<{ token: string; exp: number }> {
  const now = await dbNowSec(ctx, tx);
  const sid = randomBytes(32).toString('base64url');
  const exp = now + SESSION_TTL_SEC;
  await tx.run('INSERT INTO auth_sessions(sid_hash, issued_at_utc, expires_at_utc, revoked_at_utc) VALUES (?, ?, ?, NULL)', [
    sidHash(sid),
    now,
    exp,
  ]);
  return { token: encodeToken(keys, appOrigin, sid, now, exp), exp };
}

/**
 * 유효 서명을 검사한 후에만 세션 상태를 읽는다. DB 불가 시 예외를 그대로 던져(503) 미인증 공개 모드로 전환하지 않는다.
 */
export async function validateSession(
  ctx: AppContext,
  keys: DerivedKeys,
  appOrigin: string,
  token: string | null | undefined,
): Promise<TokenClaims | null> {
  const nowSec = Math.floor(ctx.nowMs() / 1000);
  const claims = verifyToken(keys, appOrigin, token, ctx.dbClock ? ctx.dbClock() : nowSec);
  if (!claims) return null;
  const row = await ctx.db.readSnapshot(async (tx) => {
    const now = await dbNowSec(ctx, tx);
    return tx.get(
      `SELECT 1 AS ok FROM auth_sessions
        WHERE sid_hash = ? AND expires_at_utc = ? AND revoked_at_utc IS NULL AND expires_at_utc > ?`,
      [sidHash(claims.sid), claims.exp, now],
    );
  });
  return row ? claims : null;
}

/** 세션 폐기 (다른 함수 인스턴스에서도 사본 사용 불가) */
export async function revokeSession(ctx: AppContext, claims: TokenClaims): Promise<void> {
  await ctx.db.writeTx(async (tx) => {
    const now = await dbNowSec(ctx, tx);
    await tx.run(
      'UPDATE auth_sessions SET revoked_at_utc = MAX(?, issued_at_utc) WHERE sid_hash = ? AND revoked_at_utc IS NULL',
      [now, sidHash(claims.sid)],
    );
  });
}
