import { formatAmount, formatKstDateTime, formatPct, QUOTA_STATUS_LABELS } from '@/domain/format';
import type { Quota } from '@/domain/types';
import { Badge, ProgressBar } from './ui';

const PERIOD_GOAL: Record<Quota['period'], string> = { day: '일간', week: '주간', month: '월간' };

/** 목표(할당량) 표시: 잔여율, 사용/한도, 상태, 비용 추정 배지 */
export function GoalList({ goals }: { goals: Quota[] }) {
  return (
    <ul className="space-y-2">
      {goals.map((g) => {
        const tone = g.status === 'exceeded' ? 'bad' : (g.usedPct ?? 0) >= 80 ? 'warn' : 'good';
        const label = `${PERIOD_GOAL[g.period]} ${g.metric === 'usd' ? 'API 비용' : '토큰'} 목표`;
        return (
          <li key={`${g.metric}-${g.period}`} className="text-xs" aria-label={label}>
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="text-slate-600">{label}</span>
              <span className="flex items-center gap-1">
                {g.costBasis === 'estimated_utc_daily' && (
                  <Badge tone="info" title="UTC 일 비용을 시간 비례(15h/9h)로 KST 날짜에 배분한 추정치">
                    UTC 일 비용 시간 비례 추정
                  </Badge>
                )}
                <Badge
                  tone={g.status === 'exceeded' ? 'bad' : g.status === 'within_limit' ? 'good' : 'neutral'}
                >
                  {QUOTA_STATUS_LABELS[g.status]}
                </Badge>
              </span>
            </div>
            {g.limit !== null && g.usedPct !== null ? (
              <>
                <ProgressBar pct={g.usedPct} tone={tone} />
                <div className="mt-1 flex justify-between text-slate-500">
                  <span>
                    {formatAmount(g.used, g.metric)} / {formatAmount(g.limit, g.metric)}
                  </span>
                  <span>잔여 {formatPct(g.remainingPct)}</span>
                </div>
                {g.asOfUtc !== null && <div className="text-slate-400">기준 {formatKstDateTime(g.asOfUtc)}</div>}
              </>
            ) : g.limit !== null ? (
              <div className="text-slate-500">한도 {formatAmount(g.limit, g.metric)} · 관측 자료가 충분하지 않습니다</div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
