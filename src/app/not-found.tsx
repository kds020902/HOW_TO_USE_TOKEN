import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-6 text-center">
      <h1 className="text-lg font-semibold">페이지를 찾을 수 없습니다</h1>
      <p className="mt-2 text-sm text-slate-600">등록되지 않은 제공사이거나 존재하지 않는 경로입니다.</p>
      <Link href="/" className="mt-4 inline-block text-sm font-medium text-sky-700 underline">
        대시보드로 이동
      </Link>
    </div>
  );
}
