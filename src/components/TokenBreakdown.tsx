'use client';

import { Cell, Pie, PieChart, ResponsiveContainer, Tooltip } from 'recharts';
import { formatInt, formatPct } from '@/domain/format';
import type { CountBreakdown, Value } from '@/domain/types';
import { CoverageBadge } from './ui';

const SLICES: { key: keyof CountBreakdown; label: string; color: string }[] = [
  { key: 'uncachedInput', label: '입력 (캐시 제외)', color: '#0ea5e9' },
  { key: 'cachedInput', label: '캐시 읽기', color: '#22c55e' },
  { key: 'cacheWriteInput', label: '캐시 생성', color: '#84cc16' },
  { key: 'visibleOutput', label: '출력', color: '#f97316' },
  { key: 'unclassifiedOutput', label: '출력 (추론 구분 불가)', color: '#fb923c' },
  { key: 'reasoning', label: '추론', color: '#a855f7' },
  { key: 'unclassifiedTokens', label: '분류 미제공', color: '#94a3b8' },
];

/** 입력/캐시/출력/추론 분해 도넛 + 캐시 효율 */
export function TokenBreakdown({ breakdown }: { breakdown: CountBreakdown }) {
  const data = SLICES.map((s) => ({ ...s, value: (breakdown[s.key] as Value).value ?? 0 })).filter((d) => d.value > 0);
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <div className="h-56" role="img" aria-label="토큰 분류 도넛 차트">
        {data.length > 0 ? (
          <ResponsiveContainer width="100%" height="100%">
            <PieChart>
              <Pie data={data} dataKey="value" nameKey="label" innerRadius="50%" outerRadius="80%">
                {data.map((d) => (
                  <Cell key={d.key} fill={d.color} />
                ))}
              </Pie>
              <Tooltip formatter={(v) => formatInt(typeof v === 'number' ? v : null)} />
            </PieChart>
          </ResponsiveContainer>
        ) : (
          <p className="pt-20 text-center text-sm text-slate-400">분해할 토큰 데이터가 없습니다</p>
        )}
      </div>
      <div>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm" data-testid="breakdown-list">
          <dt className="text-slate-500">전체 입력</dt>
          <dd className="flex items-center gap-1 tabular-nums">
            {formatInt(breakdown.inputTotal.value)} <CoverageBadge coverage={breakdown.inputTotal.coverage} />
          </dd>
          {SLICES.map((s) => {
            const v = breakdown[s.key] as Value;
            return (
              <div key={s.key} className="contents">
                <dt className="flex items-center gap-2 text-slate-500">
                  <span className="inline-block h-2 w-2 rounded-full" style={{ background: s.color }} />
                  {s.label}
                </dt>
                <dd className="tabular-nums">{formatInt(v.value)}</dd>
              </div>
            );
          })}
          <dt className="text-slate-500">캐시 효율</dt>
          <dd className="tabular-nums" data-testid="cache-efficiency">
            {formatPct(breakdown.cacheEfficiencyPct)}
          </dd>
        </dl>
        <p className="mt-2 text-xs text-slate-400">캐시 효율 = 캐시 읽기 / 전체 입력 (캐시 생성·도구 입력 포함)</p>
      </div>
    </div>
  );
}
