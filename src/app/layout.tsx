import type { Metadata } from 'next';
import Link from 'next/link';
import { BarChart3, Settings } from 'lucide-react';
import type { ReactNode } from 'react';
import { LogoutButton } from '@/components/LogoutButton';
import { readEnv } from '@/server/env';
import './globals.css';

export const metadata: Metadata = {
  title: 'AI Usage Dashboard',
  description: 'Gemini · Claude · GPT 사용량을 KST 기준으로 보는 대시보드',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  // 표시용 모드만 읽는다 (비밀값 없음). 인증 검사는 각 페이지·API 가 서버에서 수행한다
  const cloud = readEnv().deployment.mode === 'cloud';
  return (
    <html lang="ko">
      <body className="min-h-screen antialiased">
        <header className="border-b border-slate-200 bg-white">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2 px-4 py-3">
            <Link href="/" className="flex items-center gap-2 font-semibold">
              <BarChart3 className="h-5 w-5 text-sky-600" aria-hidden="true" />
              AI Usage Dashboard
            </Link>
            <nav aria-label="주 메뉴" className="flex items-center gap-4 text-sm">
              <Link href="/" className="hover:underline">
                대시보드
              </Link>
              <Link href="/settings" className="flex items-center gap-1 hover:underline">
                <Settings className="h-4 w-4" aria-hidden="true" /> 설정
              </Link>
              {cloud && <LogoutButton />}
            </nav>
          </div>
        </header>
        <main className="mx-auto max-w-6xl px-4 py-6">{children}</main>
        <footer className="mx-auto max-w-6xl px-4 pb-8 text-xs text-slate-400">
          모든 집계는 Asia/Seoul(KST) 기준 · {cloud ? 'Cloud 모드 (로그인 필요)' : '로컬 전용(127.0.0.1)'}
        </footer>
      </body>
    </html>
  );
}
