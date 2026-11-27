'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { ApiResponse } from '@/domain/types';
import { apiRequest } from '../api-client';

export type MutationState = { status: 'idle' | 'pending' | 'success' | 'error'; message: string | null };

/** 설정 화면 공통 변경 훅: 진행/실패/성공 상태를 보관하고 성공 시 서버 데이터를 새로 고친다. */
export function useMutation<T>() {
  const router = useRouter();
  const [state, setState] = useState<MutationState>({ status: 'idle', message: null });

  async function mutate(
    path: string,
    method: 'PATCH' | 'POST',
    body: unknown,
    successMessage: (data: T) => string,
  ): Promise<ApiResponse<T>> {
    setState({ status: 'pending', message: null });
    const res = await apiRequest<T>(path, { method, body });
    if (res.ok) {
      setState({ status: 'success', message: successMessage(res.data) });
      router.refresh();
    } else {
      setState({ status: 'error', message: res.error.message });
    }
    return res;
  }

  return { state, mutate };
}

export function MutationMessage({ state }: { state: MutationState }) {
  if (state.status === 'pending')
    return (
      <p role="status" className="text-xs text-slate-500">
        처리 중…
      </p>
    );
  if (!state.message) return null;
  return (
    <p role={state.status === 'error' ? 'alert' : 'status'} className={`text-xs ${state.status === 'error' ? 'text-rose-600' : 'text-emerald-700'}`}>
      {state.message}
    </p>
  );
}
