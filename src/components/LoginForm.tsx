'use client';

import { useState, type FormEvent } from 'react';
import { apiRequest } from './api-client';

/** Cloud 로그인 폼. 비밀번호는 상태에만 두고 저장·로그 출력하지 않는다 */
export function LoginForm() {
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setPending(true);
    setError(null);
    const res = await apiRequest<{ authenticated: boolean }>('/api/login', { method: 'POST', body: { password } });
    setPending(false);
    if (res.ok) {
      setPassword('');
      window.location.assign('/');
      return;
    }
    setError(res.error.message);
  }

  return (
    <form onSubmit={submit} className="mx-auto mt-12 max-w-sm space-y-4 rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
      <h1 className="text-lg font-semibold">AI Usage Dashboard 로그인</h1>
      <label className="block text-sm">
        <span className="mb-1 block text-slate-600">대시보드 비밀번호</span>
        <input
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="w-full rounded-md border border-slate-300 px-3 py-2"
        />
      </label>
      {error && (
        <p role="alert" className="text-sm text-rose-600">
          {error}
        </p>
      )}
      <button type="submit" disabled={pending} className="w-full rounded-md bg-slate-900 px-3 py-2 text-sm text-white disabled:opacity-50">
        {pending ? '확인 중…' : '로그인'}
      </button>
    </form>
  );
}
