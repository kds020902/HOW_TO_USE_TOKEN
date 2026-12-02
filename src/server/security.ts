import 'server-only';

import { AppError } from './errors';

// Loopback 전용 접근 제어 (SPEC 3절). proxy forwarded 헤더는 무시하고 외부 CORS 는 허용하지 않는다.

export const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Host 헤더를 scheme 기준으로 정규화한 `hostname[:port]` (기본 포트 생략). 형식 오류면 null */
export function normalizeHost(host: string, protocol: string): { hostname: string; host: string } | null {
  if (!host || host.length > 255 || /[\s/@?#\\]/.test(host)) return null;
  try {
    const u = new URL(`${protocol}//${host}`);
    if (u.username || u.password || u.pathname !== '/') return null;
    return { hostname: u.hostname.toLowerCase(), host: u.host.toLowerCase() };
  } catch {
    return null;
  }
}

function requestProtocol(req: Request): string {
  try {
    return new URL(req.url).protocol;
  } catch {
    return 'http:';
  }
}

/** Host 헤더(없으면 요청 URL host)가 loopback 이름인지 검증 */
export function assertLoopbackHost(req: Request): { host: string; protocol: string } {
  const protocol = requestProtocol(req);
  const raw = req.headers.get('host') ?? new URL(req.url).host;
  const parsed = normalizeHost(raw, protocol);
  if (!parsed || !LOOPBACK_HOSTNAMES.has(parsed.hostname)) throw new AppError('ORIGIN_FORBIDDEN');
  return { host: parsed.host, protocol };
}

/** Cloud: Host 헤더가 APP_ORIGIN 의 host(포트 포함) 와 정확히 일치. forwarded hostname 으로 우회하지 않는다 */
export function assertCloudHost(req: Request, appOrigin: string): void {
  const expected = new URL(appOrigin);
  const raw = req.headers.get('host');
  const parsed = raw ? normalizeHost(raw, 'https:') : null;
  if (!parsed || parsed.host !== expected.host.toLowerCase()) throw new AppError('ORIGIN_FORBIDDEN');
}

/** Cloud 브라우저 변경 요청: Origin === APP_ORIGIN (누락·다른 origin 403) */
export function assertCloudOrigin(req: Request, appOrigin: string): void {
  const origin = req.headers.get('origin');
  if (!origin || origin !== appOrigin) throw new AppError('ORIGIN_FORBIDDEN');
}

/** unsafe method: loopback Host + Origin 이 요청의 scheme+host+port 와 정확히 일치 (Origin 누락도 거절) */
export function assertSameOriginMutation(req: Request): void {
  const { host, protocol } = assertLoopbackHost(req);
  const origin = req.headers.get('origin');
  if (!origin || origin === 'null') throw new AppError('ORIGIN_FORBIDDEN');
  let o: URL;
  try {
    o = new URL(origin);
  } catch {
    throw new AppError('ORIGIN_FORBIDDEN');
  }
  if (o.origin === 'null' || o.protocol !== protocol || o.host.toLowerCase() !== host) {
    throw new AppError('ORIGIN_FORBIDDEN');
  }
}
