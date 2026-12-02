import 'server-only';

import type { AppContext } from '../context';
import type { DeploymentConfig } from '../env';
import { AppError } from '../errors';
import { assertCloudHost, assertCloudOrigin, assertLoopbackHost, assertSameOriginMutation } from '../security';
import { deriveKeys, readSessionCookie, validateSession, type DerivedKeys } from './session';

// 모드별 요청 보호 (docs/SPEC_V2.md 2.3)
// - Local: V1 loopback Host + 변경 요청 same-origin
// - Cloud: Host == APP_ORIGIN, 변경 요청 Origin == APP_ORIGIN, 보호 API 는 유효 세션 없으면 401
// - 설정이 유효하지 않으면(VERCEL=1 인데 Local 등) 503 으로 닫는다

export type CloudAuth = { appOrigin: string; keys: DerivedKeys; password: string };

export function deploymentOf(ctx: AppContext): DeploymentConfig {
  const d = ctx.env().deployment;
  if (d.problem) throw new AppError('SERVICE_UNAVAILABLE');
  return d;
}

export function cloudAuth(ctx: AppContext): CloudAuth {
  const d = deploymentOf(ctx);
  if (d.mode !== 'cloud' || !d.appOrigin || !d.authSecret || !d.dashboardPassword) throw new AppError('SERVICE_UNAVAILABLE');
  return { appOrigin: d.appOrigin, keys: deriveKeys(d.authSecret), password: d.dashboardPassword };
}

/** 보호 Route Handler 공통 가드 (사용량·설정 조회 및 쓰기 전에 호출) */
export async function guardRequest(ctx: AppContext, req: Request, opts: { mutation: boolean }): Promise<void> {
  const d = deploymentOf(ctx);
  if (d.mode === 'local') {
    if (opts.mutation) assertSameOriginMutation(req);
    else assertLoopbackHost(req);
    return;
  }
  const auth = cloudAuth(ctx);
  assertCloudHost(req, auth.appOrigin);
  if (opts.mutation) assertCloudOrigin(req, auth.appOrigin);
  const claims = await validateSession(ctx, auth.keys, auth.appOrigin, readSessionCookie(req.headers.get('cookie')));
  if (!claims) throw new AppError('UNAUTHORIZED');
}

/** 서버 페이지/컴포넌트용: Cloud 에서 세션이 유효한지 (쿠키 값은 호출자가 next/headers 로 전달) */
export async function hasPageSession(ctx: AppContext, token: string | undefined): Promise<boolean> {
  const d = deploymentOf(ctx);
  if (d.mode === 'local') return true;
  const auth = cloudAuth(ctx);
  return (await validateSession(ctx, auth.keys, auth.appOrigin, token)) !== null;
}
