import { AlertTriangle, CheckCircle2, CircleSlash } from 'lucide-react';
import { BURN_STATUS_LABELS, formatAmount, formatKstRange, formatPct, PROVIDER_SHORT } from '@/domain/format';
import type { Burn, Provider } from '@/domain/types';
import { Badge, Panel } from './ui';

/** 주간 소진 예측 (일정한 소비 속도 가정) */
export function BurnAlerts({ items }: { items: { provider: Provider; weeklyBurn: Burn[] }[] }) {
  const rows = items.flatMap((i) => i.weeklyBurn.map((b) => ({ provider: i.provider, burn: b })));
  const week = rows[0]?.burn.window;
  return (
    <Panel
      title="주간 소진 예측"
      actions={week ? <span className="text-xs text-slate-500">이번 주 (월–일) · {formatKstRange(week)}</span> : null}
    >
      <ul className="divide-y divide-slate-100 text-sm" data-testid="burn-alerts">
        {rows.map(({ provider, burn }) => {
          const tone = burn.status === 'exceeded' ? 'bad' : burn.status === 'at_risk' ? 'warn' : burn.status === 'on_track' ? 'good' : 'neutral';
          const Icon = burn.status === 'exceeded' || burn.status === 'at_risk' ? AlertTriangle : burn.status === 'on_track' ? CheckCircle2 : CircleSlash;
          return (
            <li key={`${provider}-${burn.metric}`} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span className="flex items-center gap-2">
                <Icon className="h-4 w-4 text-slate-400" aria-hidden="true" />
                {PROVIDER_SHORT[provider]} · {burn.metric === 'usd' ? 'API 비용' : '토큰'}
              </span>
              <span className="flex items-center gap-2 text-xs text-slate-500">
                {burn.projected !== null && (
                  <span>
                    일 {formatAmount(burn.perDay, burn.metric)} · 주 예상 {formatAmount(burn.projected, burn.metric)} (
                    {formatPct(burn.projectedPct)})
                  </span>
                )}
                <Badge tone={tone}>{BURN_STATUS_LABELS[burn.status]}</Badge>
              </span>
            </li>
          );
        })}
      </ul>
      <p className="mt-2 text-xs text-slate-400">예측은 일정한 소비 속도를 가정합니다. 6시간 미만 경과 시 자료 부족으로 표시합니다.</p>
    </Panel>
  );
}
