'use client';

import type { ApiResponse } from '@/domain/types';

/** 같은 origin API 호출. 실패 응답도 공통 스키마로 반환한다. */
export async function apiRequest<T>(path: string, init?: { method?: string; body?: unknown }): Promise<ApiResponse<T>> {
  try {
    const res = await fetch(path, {
      method: init?.method ?? 'GET',
      headers: init?.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      cache: 'no-store',
    });
    return (await res.json()) as ApiResponse<T>;
  } catch {
    return {
      ok: false,
      error: { code: 'INTERNAL', message: '서버와 통신할 수 없습니다.', retryable: true },
    };
  }
}
