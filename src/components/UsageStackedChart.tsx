'use client';

import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { formatCompact, formatInt, PROVIDER_SHORT } from '@/domain/format';
import type { DayPoint } from '@/domain/types';
import { PROVIDERS } from '@/domain/types';
import { PROVIDER_COLORS } from './ui';

/** KST 날짜별 제공사 누적 막대 + 대체 데이터 표 */
export function UsageStackedChart({ history }: { history: DayPoint[] }) {
  const data = history.map((d) => ({
    date: d.dateKst.slice(5),
    ...Object.fromEntries(PROVIDERS.map((p) => [p, d.byProvider[p].value])),
  }));
  return (
    <div>
      <div className="h-64 w-full" role="img" aria-label="KST 날짜별 제공사 토큰 사용량 누적 막대 차트">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
            <CartesianGrid strokeDasharray="3 3" vertical={false} />
            <XAxis dataKey="date" fontSize={12} />
            <YAxis tickFormatter={(v: number) => formatCompact(v)} fontSize={12} width={56} />
            <Tooltip formatter={(v) => formatInt(typeof v === 'number' ? v : null)} />
            <Legend />
            {PROVIDERS.map((p) => (
              <Bar key={p} dataKey={p} name={PROVIDER_SHORT[p]} stackId="tokens" fill={PROVIDER_COLORS[p]} />
            ))}
          </BarChart>
        </ResponsiveContainer>
      </div>
      <details className="mt-2 text-xs">
        <summary className="cursor-pointer text-slate-500">데이터 표 보기</summary>
        <table className="mt-2 w-full text-left tabular-nums" data-testid="history-table">
          <caption className="sr-only">KST 날짜별 토큰 사용량</caption>
          <thead>
            <tr className="text-slate-500">
              <th scope="col">날짜 (KST)</th>
              {PROVIDERS.map((p) => (
                <th key={p} scope="col">
                  {PROVIDER_SHORT[p]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {history.map((d) => (
              <tr key={d.dateKst}>
                <th scope="row" className="font-normal">
                  {d.dateKst}
                </th>
                {PROVIDERS.map((p) => (
                  <td key={p}>{formatInt(d.byProvider[p].value)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
