import 'server-only';

import type { ApiFailure, ApiSuccess } from '@/domain/types';
import { guardRequest } from './auth/guard';
import { getContext, type AppContext } from './context';
import { AppError, toAppError, toPublic } from './errors';

export const MAX_BODY_BYTES = 32 * 1024;

/** 성공·오류 모두 private, no-store (SPEC_V2 2.3) */
export const BASE_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
} as const;

export function jsonOk<T>(data: T, status = 200, extraHeaders: Record<string, string> = {}): Response {
  const body: ApiSuccess<T> = { ok: true, data };
  return new Response(JSON.stringify(body), { status, headers: { ...BASE_HEADERS, ...extraHeaders } });
}

export function jsonError(e: unknown, extraHeaders: Record<string, string> = {}): Response {
  const err = toAppError(e);
  if (err.code === 'INTERNAL' && !(e instanceof AppError)) {
    // 원문 메시지·스택은 공개하지 않고 서버 로그에도 이름만 남긴다.
    console.error(`[api] internal error: ${(e as { name?: string } | null)?.name ?? 'unknown'}`);
  }
  const body: ApiFailure = { ok: false, error: toPublic(err) };
  const headers: Record<string, string> = { ...BASE_HEADERS, ...extraHeaders };
  if (err.retryAfterSec) headers['Retry-After'] = String(err.retryAfterSec);
  return new Response(JSON.stringify(body), { status: err.status, headers });
}

/** 보호 GET 핸들러: 모드별 Host·세션 검증 + 오류 매핑 */
export async function handleGet(req: Request, fn: (ctx: AppContext) => Promise<unknown> | unknown): Promise<Response> {
  try {
    const ctx = await getContext();
    await guardRequest(ctx, req, { mutation: false });
    return jsonOk(await fn(ctx));
  } catch (e) {
    return jsonError(e);
  }
}

/** 보호 unsafe method 핸들러: 모드별 Host/Origin·세션 검증 + JSON body 파싱 + 오류 매핑 */
export async function handleMutation(
  req: Request,
  fn: (ctx: AppContext, body: Record<string, unknown>, req: Request) => Promise<unknown> | unknown,
): Promise<Response> {
  try {
    const ctx = await getContext();
    await guardRequest(ctx, req, { mutation: true });
    const body = await readJsonObject(req);
    return jsonOk(await fn(ctx, body, req));
  } catch (e) {
    return jsonError(e);
  }
}

/** JSON 객체 body 를 상한(기본 32 KiB)으로 읽는다. */
export async function readJsonObject(req: Request, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const type = (req.headers.get('content-type') ?? '').toLowerCase();
  const mime = type.split(';')[0]?.trim();
  if (mime !== 'application/json') throw new AppError('UNSUPPORTED_MEDIA_TYPE');
  if (req.headers.get('content-encoding')) throw new AppError('UNSUPPORTED_MEDIA_TYPE'); // gzip 요청 미지원
  const declared = req.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) throw new AppError('PAYLOAD_TOO_LARGE');
  const buf = await readLimited(req, maxBytes);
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
