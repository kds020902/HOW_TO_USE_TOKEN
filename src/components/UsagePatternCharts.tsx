'use client';

import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { formatCompact, formatInt, WEEKDAY_LABELS } from '@/domain/format';
import type { Value } from '@/domain/types';

function MiniBar({ data, label, color }: { data: { name: string; value: number | null }[]; label: string; color: string }) {
  return (
    <div className="h-48" role="img" aria-label={label}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
          <CartesianGrid strokeDasharray="3 3" vertical={false} />
          <XAxis dataKey="name" fontSize={11} interval={0} />
          <YAxis tickFormatter={(v: number) => formatCompact(v)} fontSize={11} width={48} />
          <Tooltip formatter={(v) => formatInt(typeof v === 'number' ? v : null)} />
          <Bar dataKey="value" name="토큰" fill={color} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/** 00–23시(KST) · ISO 요일(월→일) 사용 패턴 */
export function UsagePatternCharts({
  hourly,
  weekdays,
}: {
  hourly: { hourKst: number; tokens: Value }[];
  weekdays: { isoWeekday: number; tokens: Value }[];
}) {
  return (
    <div className="grid gap-4 md:grid-cols-2" data-testid="usage-patterns">
      <div>
        <h3 className="mb-1 text-xs font-medium text-slate-500">시간대별 (KST 00–23시)</h3>
        <MiniBar
          label="KST 시간대별 토큰 사용량 막대 차트"
          color="#0ea5e9"
          data={hourly.map((h) => ({ name: String(h.hourKst).padStart(2, '0'), value: h.tokens.value }))}
        />
      </div>
      <div>
        <h3 className="mb-1 text-xs font-medium text-slate-500">요일별 (월→일)</h3>
        <MiniBar
          label="요일별 토큰 사용량 막대 차트"
          color="#6366f1"
          data={weekdays.map((w) => ({ name: WEEKDAY_LABELS[w.isoWeekday - 1] ?? '', value: w.tokens.value }))}
        />
      </div>
    </div>
  );
}
