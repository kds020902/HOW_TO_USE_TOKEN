'use client';

import { RotateCcw } from 'lucide-react';

/** DB 전체 실패 등 페이지 오류 화면. 원문 오류 메시지는 표시하지 않는다. */
export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-6 text-center">
      <h1 className="text-lg font-semibold text-rose-800">데이터를 불러오지 못했습니다</h1>
      <p className="mt-2 text-sm text-rose-700">로컬 데이터베이스에 접근할 수 없거나 내부 오류가 발생했습니다.</p>
      <button
        type="button"
        onClick={() => reset()}
        className="mt-4 inline-flex items-center gap-1 rounded-md bg-rose-700 px-3 py-1.5 text-sm text-white"
      >
        <RotateCcw className="h-4 w-4" aria-hidden="true" /> 다시 시도
      </button>
    </div>
  );
}
