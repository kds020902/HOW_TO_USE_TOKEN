import Link from 'next/link';
import { PERIOD_LABELS, SOURCE_LABELS } from '@/domain/format';
import type { DashboardFilter } from '@/domain/types';
import { PERIODS, SOURCE_FILTERS } from '@/domain/types';

/** 기간·소스 필터. 선택은 `?period=&source=` 쿼리로 유지한다. Demo 에서는 하위 소스 필터 비활성. */
export function UsageFilters({ filter, basePath }: { filter: DashboardFilter; basePath: string }) {
  const pill = (active: boolean) =>
    `rounded-md px-3 py-1.5 text-sm ${active ? 'bg-slate-900 text-white' : 'text-slate-700 hover:bg-slate-100'}`;
  return (
    <div className="flex flex-wrap items-center gap-3" data-testid="usage-filters">
      <nav aria-label="기간" className="flex rounded-lg border border-slate-200 bg-white p-0.5">
        {PERIODS.map((p) => (
          <Link
            key={p}
            href={`${basePath}?period=${p}&source=${filter.source}`}
            aria-current={filter.period === p ? 'page' : undefined}
            className={pill(filter.period === p)}
          >
            {PERIOD_LABELS[p]}
          </Link>
        ))}
      </nav>
      <nav aria-label="소스" className="flex rounded-lg border border-slate-200 bg-white p-0.5">
        {SOURCE_FILTERS.map((s) =>
          filter.demo && s !== 'all' ? (
            <span
              key={s}
              aria-disabled="true"
              title="데모 모드에서는 전체만 사용할 수 있습니다"
              className="cursor-not-allowed rounded-md px-3 py-1.5 text-sm text-slate-300"
            >
              {SOURCE_LABELS[s]}
            </span>
          ) : (
            <Link
              key={s}
              href={`${basePath}?period=${filter.period}&source=${s}`}
              aria-current={filter.source === s ? 'page' : undefined}
              className={pill(filter.source === s)}
            >
              {SOURCE_LABELS[s]}
            </Link>
          ),
        )}
      </nav>
    </div>
  );
}
