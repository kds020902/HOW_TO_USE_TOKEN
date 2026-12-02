import 'server-only';

import { z } from 'zod';
import { getContext } from '../context';
import { AppError, toAppError } from '../errors';
import { jsonError, jsonOk, readJsonObject } from '../http';
import { assertCloudHost, assertCloudOrigin } from '../security';
import { cloudAuth, deploymentOf } from './guard';
import { clientIp, reserveLoginAttempt } from './rate-limit';
import {
  clearedSessionCookie,
  issueSession,
  passwordMatches,
  readSessionCookie,
  revokeSession,
  sessionCookie,
  verifyToken,
} from './session';

// POST /api/login · /api/logout (docs/SPEC_V2.md 2.3)

export const AUTH_BODY_MAX = 1024;
export const LOGIN_FAILURE_DELAY_MS = 300;

const loginSchema = z.strictObject({ password: z.string().min(1).max(512) });
const logoutSchema = z.strictObject({});

export async function handleLogin(req: Request): Promise<Response> {
  try {
    const ctx = await getContext();
    const d = deploymentOf(ctx);
    if (d.mode !== 'cloud') throw new AppError('MODE_UNSUPPORTED');
    const auth = cloudAuth(ctx);
    assertCloudHost(req, auth.appOrigin);
    assertCloudOrigin(req, auth.appOrigin);
    const parsed = loginSchema.safeParse(await readJsonObject(req, AUTH_BODY_MAX));
    if (!parsed.success) throw new AppError('INVALID_INPUT');
    const ip = clientIp(req);
    // 한도 예약은 성공 여부 판정 이전, 같은 write tx 에서
    const decision = await ctx.db.writeTx(async (tx) => {
      const rate = await reserveLoginAttempt(ctx, tx, auth.keys, ip);
      if (rate.limited) return { kind: 'limited' as const, retryAfterSec: rate.retryAfterSec };
      if (!passwordMatches(auth.keys, auth.password, parsed.data.password)) return { kind: 'denied' as const };
      const s = await issueSession(ctx, tx, auth.keys, auth.appOrigin);
      return { kind: 'ok' as const, ...s };
    });
    if (decision.kind === 'limited') throw new AppError('LOGIN_RATE_LIMITED', { retryAfterSec: decision.retryAfterSec });
    if (decision.kind === 'denied') {
      // 실패 응답은 예약 후 최소 300ms 지연 (트랜잭션 밖), 모든 실패에 동일 코드·문구
      await (ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(LOGIN_FAILURE_DELAY_MS);
      throw new AppError('UNAUTHORIZED');
    }
    return jsonOk({ authenticated: true, expiresAtUtc: decision.exp }, 200, { 'Set-Cookie': sessionCookie(decision.token) });
  } catch (e) {
    return jsonError(e);
  }
}

export async function handleLogout(req: Request): Promise<Response> {
  try {
    const ctx = await getContext();
    const d = deploymentOf(ctx);
    if (d.mode !== 'cloud') throw new AppError('MODE_UNSUPPORTED');
    const auth = cloudAuth(ctx);
    assertCloudHost(req, auth.appOrigin);
    assertCloudOrigin(req, auth.appOrigin);
    if (!logoutSchema.safeParse(await readJsonObject(req, AUTH_BODY_MAX)).success) throw new AppError('INVALID_INPUT');
    const claims = verifyToken(auth.keys, auth.appOrigin, readSessionCookie(req.headers.get('cookie')), Math.floor(ctx.nowMs() / 1000));
    if (claims) {
      try {
        await revokeSession(ctx, claims); // DB 폐기 후에만 쿠키 만료 (사본도 다른 인스턴스에서 무효)
      } catch (e) {
        const err = toAppError(e);
        throw err.code === 'DB_BUSY' ? err : new AppError('SERVICE_UNAVAILABLE');
      }
    }
    // 쿠키가 없거나 만료되었으면 멱등 성공으로 정리
    return jsonOk({ authenticated: false }, 200, { 'Set-Cookie': clearedSessionCookie() });
  } catch (e) {
    return jsonError(e);
  }
}
