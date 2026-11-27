'use client';

import { useState } from 'react';
import { formatInt, formatKstDateTime, formatUsd, formatUtcDateTime, modelLabel } from '@/domain/format';
import type { DashboardFilter, Provider, ProviderDto, ProviderRow } from '@/domain/types';
import { apiRequest } from './api-client';

const GRANULARITY: Record<ProviderRow['granularity'], string> = { event: '이벤트', hour: '1시간', utc_day: 'UTC 1일' };
const SOURCE: Record<ProviderRow['source'], string> = { official_api: '공식 API', local_cli: '로컬 CLI', mock: '데모' };

/** 최근 원본 행. `더 보기`는 cursor 로 이어서 조회하고 실패 시 기존 목록을 유지한다. */
export function RecentUsageTable({
  provider,
  filter,
  rows: initialRows,
  nextCursor: initialCursor,
}: {
  provider: Provider;
  filter: DashboardFilter;
  rows: ProviderRow[];
  nextCursor: string | null;
}) {
  const [rows, setRows] = useState(initialRows);
  const [cursor, setCursor] = useState(initialCursor);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function loadMore() {
    if (!cursor) return;
    setLoading(true);
    setError(null);
    const q = new URLSearchParams({ period: filter.period, source: filter.source, limit: '20', cursor });
    const res = await apiRequest<ProviderDto>(`/api/usage/${provider}?${q.toString()}`);
    if (res.ok) {
      setRows((prev) => [...prev, ...res.data.rows]);
      setCursor(res.data.nextCursor);
    } else {
      setError(res.error.message);
    }
    setLoading(false);
  }

  return (
    <div>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm tabular-nums" data-testid="recent-rows">
          <thead className="text-xs text-slate-500">
            <tr>
              <th scope="col">시작</th>
              <th scope="col">단위</th>
              <th scope="col">소스</th>
              <th scope="col">모델</th>
              <th scope="col">토큰</th>
              <th scope="col">요청</th>
              <th scope="col">비용</th>
              <th scope="col">세션</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-slate-100">
                <td className="py-1">
                  {r.granularity === 'utc_day' ? formatUtcDateTime(r.startUtc) : formatKstDateTime(r.startUtc)}
                </td>
                <td>{GRANULARITY[r.granularity]}</td>
                <td>{SOURCE[r.source]}</td>
                <td>{modelLabel(r.model)}</td>
                <td>{r.metric === 'usage' ? formatInt(r.tokens) : '—'}</td>
                <td>{r.metric === 'usage' ? formatInt(r.requests) : '—'}</td>
                <td>{r.metric === 'cost' ? formatUsd(r.costUsd) : '—'}</td>
                <td className="font-mono text-xs">{r.sessionRef ?? '—'}</td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={8} className="py-3 text-center text-slate-400">
                  표시할 행이 없습니다
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {error && (
        <p role="alert" className="mt-2 text-sm text-rose-600">
          {error}
        </p>
      )}
      {cursor && (
        <button
          type="button"
          onClick={loadMore}
          disabled={loading}
          className="mt-3 rounded-md border border-slate-300 px-3 py-1.5 text-sm hover:bg-slate-50 disabled:opacity-50"
        >
          {loading ? '불러오는 중…' : '더 보기'}
        </button>
      )}
    </div>
  );
}
