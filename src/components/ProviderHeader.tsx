import { formatInt, formatKstDateTime, formatUsd, streamLabel } from '@/domain/format';
import type { Cost, Provider, SourceStatus, Value } from '@/domain/types';
import { PROVIDER_LABELS } from '@/domain/types';
import { Badge, CoverageBadge, PROVIDER_COLORS, StateBadge } from './ui';

export function ProviderHeader({
  provider,
  tokens,
  cost,
  connections,
}: {
  provider: Provider;
  tokens: Value;
  cost: Cost;
  connections: SourceStatus[];
}) {
  return (
    <header className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
      <h1 className="flex items-center gap-2 text-xl font-semibold">
        <span className="h-3 w-3 rounded-full" style={{ background: PROVIDER_COLORS[provider] }} />
        {PROVIDER_LABELS[provider]}
      </h1>
      <dl className="mt-3 grid gap-4 sm:grid-cols-3">
        <div>
          <dt className="text-xs text-slate-500">관측 토큰</dt>
          <dd className="flex items-center gap-2 text-2xl font-semibold tabular-nums" data-testid="provider-tokens">
            {formatInt(tokens.value)} <CoverageBadge coverage={tokens.coverage} />
          </dd>
          <dd className="text-xs text-slate-400">기준 {formatKstDateTime(tokens.asOfUtc)}</dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">공식 API 비용</dt>
          <dd className="flex items-center gap-2 text-2xl font-semibold tabular-nums">
            {formatUsd(cost.costUsd)} <CoverageBadge coverage={cost.coverage} />
          </dd>
          {cost.basis === 'estimated_utc_daily' && (
            <dd>
              <Badge tone="info">UTC 일 비용 시간 비례 추정</Badge>
            </dd>
          )}
          {provider === 'gemini' && <dd className="text-xs text-slate-400">Gemini 공식 비용은 제공되지 않습니다</dd>}
        </div>
        <div>
          <dt className="text-xs text-slate-500">연결 상태</dt>
          <dd>
            <ul className="space-y-1 text-xs">
              {connections.map((c) => (
                <li key={`${c.source}-${c.stream}`} className="flex items-center justify-between gap-2">
                  <span>{streamLabel(c.stream)}</span>
                  <StateBadge state={c.state} />
                </li>
              ))}
            </ul>
          </dd>
        </div>
      </dl>
    </header>
  );
}
