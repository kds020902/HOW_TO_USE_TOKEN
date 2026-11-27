import 'server-only';

import type { ApiFailure, ApiSuccess } from '@/domain/types';
import { AppError, toAppError, toPublic } from './errors';
import { assertLoopbackHost, assertSameOriginMutation } from './security';

export const MAX_BODY_BYTES = 32 * 1024;

const BASE_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
} as const;

export function jsonOk<T>(data: T, status = 200): Response {
  const body: ApiSuccess<T> = { ok: true, data };
  return new Response(JSON.stringify(body), { status, headers: BASE_HEADERS });
}

export function jsonError(e: unknown): Response {
  const err = toAppError(e);
  if (err.code === 'INTERNAL' && !(e instanceof AppError)) {
    // 원문 메시지·스택은 공개하지 않고 서버 로그에도 이름만 남긴다.
    console.error(`[api] internal error: ${(e as { name?: string } | null)?.name ?? 'unknown'}`);
  }
  const body: ApiFailure = { ok: false, error: toPublic(err) };
  const headers: Record<string, string> = { ...BASE_HEADERS };
  if (err.retryAfterSec) headers['Retry-After'] = String(err.retryAfterSec);
  return new Response(JSON.stringify(body), { status: err.status, headers });
}

/** GET 핸들러 래퍼: loopback Host 검증 + 오류 매핑 */
export async function handleGet(req: Request, fn: () => Promise<unknown> | unknown): Promise<Response> {
  try {
    assertLoopbackHost(req);
    return jsonOk(await fn());
  } catch (e) {
    return jsonError(e);
  }
}

/** unsafe method 래퍼: loopback Host + Origin 일치 + JSON body 파싱 + 오류 매핑 */
export async function handleMutation(
  req: Request,
  fn: (body: Record<string, unknown>, req: Request) => Promise<unknown> | unknown,
): Promise<Response> {
  try {
    assertSameOriginMutation(req);
    const body = await readJsonObject(req);
    return jsonOk(await fn(body, req));
  } catch (e) {
    return jsonError(e);
  }
}

/** JSON 객체 body 를 32 KiB 상한으로 읽는다. */
export async function readJsonObject(req: Request): Promise<Record<string, unknown>> {
  const type = (req.headers.get('content-type') ?? '').toLowerCase();
  const mime = type.split(';')[0]?.trim();
  if (mime !== 'application/json') throw new AppError('UNSUPPORTED_MEDIA_TYPE');
  const declared = req.headers.get('content-length');
  if (declared !== null && Number(declared) > MAX_BODY_BYTES) throw new AppError('PAYLOAD_TOO_LARGE');
  const buf = await readLimited(req, MAX_BODY_BYTES);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf));
  } catch {
    throw new AppError('INVALID_INPUT');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new AppError('INVALID_INPUT');
  return parsed as Record<string, unknown>;
}

async function readLimited(req: Request, limit: number): Promise<Uint8Array> {
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new AppError('PAYLOAD_TOO_LARGE');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** URLSearchParams → 평범한 객체. 같은 키가 반복되면 INVALID_INPUT */
export function searchParamsObject(url: string): Record<string, string> {
  const params = new URL(url).searchParams;
  const out: Record<string, string> = {};
  for (const [k, v] of params) {
    if (Object.prototype.hasOwnProperty.call(out, k)) throw new AppError('INVALID_INPUT');
    out[k] = v;
  }
  return out;
}
