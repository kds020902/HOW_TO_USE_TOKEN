'use client';

import { Cell, Pie, PieChart, ResponsiveContainer, Tooltip } from 'recharts';
import { formatInt, formatPct, modelLabel } from '@/domain/format';
import type { ModelShare } from '@/domain/types';

const PALETTE = ['#0ea5e9', '#f97316', '#22c55e', '#a855f7', '#eab308', '#ef4444', '#64748b'];

/** 모델별 토큰 비중 + 토큰/요청 표 */
export function ModelShareChart({ models }: { models: ModelShare[] }) {
  const data = models
    .filter((m) => (m.tokens.value ?? 0) > 0)
    .map((m) => ({ name: modelLabel(m.model), value: m.tokens.value as number }));
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <div className="h-56" role="img" aria-label="모델별 토큰 비중 원형 차트">
        {data.length > 0 ? (
          <ResponsiveContainer width="100%" height="100%">
            <PieChart>
              <Pie data={data} dataKey="value" nameKey="name" innerRadius="45%" outerRadius="80%">
                {data.map((d, i) => (
                  <Cell key={d.name} fill={PALETTE[i % PALETTE.length]} />
                ))}
              </Pie>
              <Tooltip formatter={(v) => formatInt(typeof v === 'number' ? v : null)} />
            </PieChart>
          </ResponsiveContainer>
        ) : (
          <p className="pt-20 text-center text-sm text-slate-400">표시할 모델 데이터가 없습니다</p>
        )}
      </div>
      <table className="w-full text-left text-sm tabular-nums" data-testid="model-table">
        <thead className="text-xs text-slate-500">
          <tr>
            <th scope="col">모델</th>
            <th scope="col">토큰</th>
            <th scope="col">요청</th>
            <th scope="col">비중</th>
          </tr>
        </thead>
        <tbody>
          {models.map((m, i) => (
            <tr key={m.model} className="border-t border-slate-100">
              <th scope="row" className="py-1 font-normal">
                <span className="mr-2 inline-block h-2 w-2 rounded-full" style={{ background: PALETTE[i % PALETTE.length] }} />
                {modelLabel(m.model)}
              </th>
              <td>{formatInt(m.tokens.value)}</td>
              <td>{formatInt(m.requests.value)}</td>
              <td>{formatPct(m.sharePct)}</td>
            </tr>
          ))}
          {models.length === 0 && (
            <tr>
              <td colSpan={4} className="py-2 text-center text-slate-400">
                데이터 없음
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
