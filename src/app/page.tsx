import { BurnAlerts } from '@/components/BurnAlerts';
import { ProviderCard } from '@/components/ProviderCard';
import { SummaryCards } from '@/components/SummaryCards';
import { UsageFilters } from '@/components/UsageFilters';
import { UsageStackedChart } from '@/components/UsageStackedChart';
import { Badge, EmptyState, Panel } from '@/components/ui';
import { formatKstDateTime, formatKstRange } from '@/domain/format';
import { requirePageContext } from '@/server/auth/page';
import { normalizePageFilter } from '@/server/schemas';
import { getDashboard } from '@/server/usage/dashboard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default async function DashboardPage({ searchParams }: { searchParams: SearchParams }) {
  const query = normalizePageFilter(await searchParams);
  const dto = await getDashboard(await requirePageContext(), query);
  const noData = dto.tokens.value === null && dto.cost.costUsd === null;
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">사용량 대시보드</h1>
          <p className="text-xs text-slate-500">
            {formatKstRange(dto.window)} · 생성 {formatKstDateTime(dto.generatedAtUtc)}
            {dto.filter.demo && (
              <span className="ml-2">
                <Badge tone="info">데모 데이터</Badge>
              </span>
            )}
          </p>
        </div>
        <UsageFilters filter={dto.filter} basePath="/" />
      </div>

      {!dto.filter.demo && dto.filter.source === 'all' && (
        <p className="text-xs text-slate-500">
          전체 보기는 공식 API 와 로컬 CLI 관측의 합입니다. 같은 작업이 양쪽에 잡힐 수 있으며 중복 제거는 하지 않습니다.
        </p>
      )}

      {!dto.filter.demo && dto.filter.source !== 'official_api' && (
        <p className="text-xs text-slate-500">
          로컬 CLI 집계는 마지막 수동 동기화 시점까지이며, CLI 보존 기간 밖의 미수집 사용량은 알 수 없습니다.
        </p>
      )}

      {noData && !dto.filter.demo ? (
        <EmptyState message="아직 연결된 사용량 데이터가 없습니다. 설정에서 데모 모드를 켜거나 소스를 연결하세요." />
      ) : null}

      <SummaryCards
        tokens={dto.tokens}
        cost={dto.cost}
        combinedRemaining={dto.combinedRemaining}
        quotaWindow={dto.quotaWindow}
        period={dto.filter.period}
      />

      <div className="grid gap-4 md:grid-cols-3">
        {dto.cards.map((card) => (
          <ProviderCard key={card.provider} card={card} filter={dto.filter} />
        ))}
      </div>

      <Panel title="일별 사용량 (KST)">
        <UsageStackedChart history={dto.history} />
      </Panel>

      <BurnAlerts items={dto.cards.map((c) => ({ provider: c.provider, weeklyBurn: c.weeklyBurn }))} />
    </div>
  );
}
