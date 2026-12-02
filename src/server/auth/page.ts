import 'server-only';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { getContext, type AppContext } from '../context';
import { deploymentOf, hasPageSession } from './guard';
import { SESSION_COOKIE } from './session';

/**
 * 보호 페이지·자식 서버 컴포넌트가 민감 데이터 조회 직전에 호출한다 (layout 검사 하나에 의존하지 않음).
 * Cloud 에서 유효 세션이 없으면 /login 으로 redirect (초기 페이지·직접 URL·RSC 요청 모두 동일).
 */
export async function requirePageContext(): Promise<AppContext> {
  const ctx = await getContext();
  const d = deploymentOf(ctx);
  if (d.mode === 'cloud') {
    const token = (await cookies()).get(SESSION_COOKIE)?.value;
    if (!(await hasPageSession(ctx, token))) redirect('/login');
  }
  return ctx;
}

/** /login 페이지: Local 은 /, Cloud 에서 이미 로그인됐으면 / */
export async function loginPageMode(): Promise<'show'> {
  const ctx = await getContext();
  const d = deploymentOf(ctx);
  if (d.mode === 'local') redirect('/');
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (await hasPageSession(ctx, token)) redirect('/');
  return 'show';
}
