import { formatInt, formatKstDateTime, formatKstRange, formatPct, formatUsd, PROVIDER_SHORT } from '@/domain/format';
import type { Cost, Period, Provider, Range, Value } from '@/domain/types';
import { Badge, CoverageBadge, Panel } from './ui';

function CostBasisBadge({ basis }: { basis: Cost['basis'] }) {
  if (basis === 'estimated_utc_daily') return <Badge tone="info">UTC 일 비용 시간 비례 추정</Badge>;
  if (basis === 'demo') return <Badge tone="info">데모</Badge>;
  if (basis === 'reported_hourly') return <Badge>보고된 시간별 비용</Badge>;
  return null;
}

export function SummaryCards({
  tokens,
  cost,
  combinedRemaining,
  quotaWindow,
  period,
}: {
  tokens: Value;
  cost: Cost;
  combinedRemaining: { percent: number | null; includedProviders: Provider[] };
  quotaWindow: Range;
  period: Period;
}) {
  const goalLabel = period === 'today' ? '오늘' : period === 'last7' ? '이번 주 (월–일)' : '이번 달';
  return (
    <div className="grid gap-4 md:grid-cols-3" data-testid="summary-cards">
      <Panel title="관측 토큰 합계" actions={<CoverageBadge coverage={tokens.coverage} />}>
        <p className="text-3xl font-semibold tabular-nums" data-testid="kpi-tokens">
          {formatInt(tokens.value)}
        </p>
        <p className="mt-1 text-xs text-slate-500">기준 {formatKstDateTime(tokens.asOfUtc)}</p>
      </Panel>
      <Panel title="공식 API 비용" actions={<CoverageBadge coverage={cost.coverage} />}>
        <p className="text-3xl font-semibold tabular-nums" data-testid="kpi-cost">
          {formatUsd(cost.costUsd)}
        </p>
        <div className="mt-1 flex flex-wrap items-center gap-1 text-xs text-slate-500">
          <CostBasisBadge basis={cost.basis} />
          {cost.coveredProviders.length > 0 ? (
            <span>포함: {cost.coveredProviders.map((p) => PROVIDER_SHORT[p]).join(', ')}</span>
          ) : (
            <span>비용 데이터 없음 (로컬 CLI·Gemini 는 비용 미제공)</span>
          )}
        </div>
      </Panel>
      <Panel title="통합 토큰 잔여율">
        <p className="text-3xl font-semibold tabular-nums" data-testid="kpi-combined">
          {formatPct(combinedRemaining.percent)}
        </p>
        <p className="mt-1 text-xs text-slate-500">
          {goalLabel} · {formatKstRange(quotaWindow)}
        </p>
        <p className="text-xs text-slate-500">
          {combinedRemaining.includedProviders.length}/3 제공사
          {combinedRemaining.includedProviders.length > 0 &&
            ` (${combinedRemaining.includedProviders.map((p) => PROVIDER_SHORT[p]).join(', ')})`}
        </p>
      </Panel>
    </div>
  );
}
