import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import { filterQuery, formatInt, streamLabel } from '@/domain/format';
import type { Card, DashboardFilter } from '@/domain/types';
import { PROVIDER_LABELS } from '@/domain/types';
import { GoalList } from './GoalList';
import { CoverageBadge, PROVIDER_COLORS, StateBadge } from './ui';

/** 제공사 카드: 기간 선택과 무관하게 일간 + 달력 주 사용량, 선택 기간 목표, 연결 상태 */
export function ProviderCard({ card, filter }: { card: Card; filter: DashboardFilter }) {
  return (
    <article
      className="flex flex-col rounded-xl border border-slate-200 bg-white p-4 shadow-sm"
      data-testid={`provider-card-${card.provider}`}
      aria-label={PROVIDER_LABELS[card.provider]}
    >
      <header className="mb-3 flex items-center justify-between">
        <h3 className="flex items-center gap-2 font-semibold">
          <span className="h-3 w-3 rounded-full" style={{ background: PROVIDER_COLORS[card.provider] }} />
          {PROVIDER_LABELS[card.provider]}
        </h3>
        <Link
          href={`/providers/${card.provider}${filterQuery(filter)}`}
          className="flex items-center text-xs text-sky-700 hover:underline"
        >
          상세 <ChevronRight className="h-3 w-3" aria-hidden="true" />
        </Link>
      </header>
      <dl className="mb-3 grid grid-cols-2 gap-2 text-sm">
        <div>
          <dt className="text-xs text-slate-500">오늘</dt>
          <dd className="flex items-center gap-1 font-semibold tabular-nums">
            {formatInt(card.today.value)} <CoverageBadge coverage={card.today.coverage} />
          </dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">이번 주 (월–일)</dt>
          <dd className="flex items-center gap-1 font-semibold tabular-nums">
            {formatInt(card.week.value)} <CoverageBadge coverage={card.week.coverage} />
          </dd>
        </div>
      </dl>
      <GoalList goals={card.goals} />
      <ul className="mt-3 space-y-1 border-t border-slate-100 pt-3 text-xs" aria-label="연결 상태">
        {card.connections.map((c) => (
          <li key={`${c.source}-${c.stream}`} className="flex items-center justify-between gap-2">
            <span className="text-slate-600">{streamLabel(c.stream)}</span>
            <StateBadge state={c.state} />
          </li>
        ))}
      </ul>
    </article>
  );
}
