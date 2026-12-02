import { notFound } from 'next/navigation';
import { BurnAlerts } from '@/components/BurnAlerts';
import { GoalList } from '@/components/GoalList';
import { ModelShareChart } from '@/components/ModelShareChart';
import { ProviderHeader } from '@/components/ProviderHeader';
import { RecentUsageTable } from '@/components/RecentUsageTable';
import { TokenBreakdown } from '@/components/TokenBreakdown';
import { UsageFilters } from '@/components/UsageFilters';
import { UsagePatternCharts } from '@/components/UsagePatternCharts';
import { EmptyState, Panel } from '@/components/ui';
import { formatKstRange } from '@/domain/format';
import { isProvider } from '@/domain/types';
import { requirePageContext } from '@/server/auth/page';
import { normalizePageFilter } from '@/server/schemas';
import { getProviderDetail } from '@/server/usage/provider';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Props = {
  params: Promise<{ provider: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function ProviderPage({ params, searchParams }: Props) {
  const { provider } = await params;
  if (!isProvider(provider)) notFound();
  const query = normalizePageFilter(await searchParams);
  const dto = await getProviderDetail(await requirePageContext(), provider, { ...query, limit: 20 });
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-slate-500">{formatKstRange(dto.window)}</p>
        <UsageFilters filter={dto.filter} basePath={`/providers/${provider}`} />
      </div>
      <ProviderHeader provider={provider} tokens={dto.tokens} cost={dto.cost} connections={dto.connections} />
      {dto.tokens.value === null && !dto.filter.demo && (
        <EmptyState message="이 제공사의 연결된 사용량 데이터가 없습니다." />
      )}
      <div className="grid gap-4 md:grid-cols-2">
        <Panel title="선택 기간 목표">
          <GoalList goals={dto.goals} />
        </Panel>
        <BurnAlerts items={[{ provider, weeklyBurn: dto.weeklyBurn }]} />
      </div>
      <Panel title="모델별 사용량">
        <ModelShareChart models={dto.models} />
      </Panel>
      <Panel title="토큰 분해">
        <TokenBreakdown breakdown={dto.breakdown} />
      </Panel>
      <Panel title="사용 패턴">
        <UsagePatternCharts hourly={dto.hourly} weekdays={dto.weekdays} />
      </Panel>
      <Panel title="최근 원본 행">
        <RecentUsageTable
          key={`${dto.filter.period}-${dto.filter.source}-${dto.filter.demo}-${dto.window.startUtc}`}
          provider={provider}
          filter={dto.filter}
          rows={dto.rows}
          nextCursor={dto.nextCursor}
        />
      </Panel>
    </div>
  );
}
