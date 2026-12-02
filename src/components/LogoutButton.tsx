'use client';

import { LogOut } from 'lucide-react';
import { useState } from 'react';
import { apiRequest } from './api-client';

/** Cloud 로그아웃: DB 세션 폐기가 성공한 경우에만 로그인 화면으로 이동 */
export function LogoutButton() {
  const [error, setError] = useState<string | null>(null);
  async function logout() {
    const res = await apiRequest<{ authenticated: boolean }>('/api/logout', { method: 'POST', body: {} });
    if (res.ok) window.location.assign('/login');
    else setError(res.error.message);
  }
  return (
    <span className="flex items-center gap-2">
      <button type="button" onClick={() => void logout()} className="flex items-center gap-1 text-sm hover:underline">
        <LogOut className="h-4 w-4" aria-hidden="true" /> 로그아웃
      </button>
      {error && (
        <span role="alert" className="text-xs text-rose-600">
          {error}
        </span>
      )}
    </span>
  );
}
