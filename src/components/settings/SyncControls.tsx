'use client';

import { RefreshCw } from 'lucide-react';
import { PROVIDER_SHORT, STATE_LABELS, formatKstDateTime } from '@/domain/format';
import type { SourceStatus, SyncResponse } from '@/domain/types';
import { PROVIDERS } from '@/domain/types';
import { Panel } from '../ui';
import { MutationMessage, useMutation } from './useMutation';

const STATUS_LABEL: Record<SyncResponse['status'], string> = {
  ok: '완료',
  partial: '부분 완료',
  failed: '실패',
  skipped: '건너뜀 (설정된 소스 없음 또는 데모)',
};

export function SyncControls({
  sourceStatuses,
  demoEnabled,
  deploymentMode = 'local',
}: {
  sourceStatuses: SourceStatus[];
  demoEnabled: boolean;
  deploymentMode?: 'local' | 'cloud';
}) {
  // Local Demo 의 실동기화 제한은 V1 유지, Cloud 의 공식 수집은 표시 모드와 독립
  const blocked = demoEnabled && deploymentMode === 'local';
  const { state, mutate } = useMutation<SyncResponse>();
  const busy = state.status === 'pending';
  const lastSuccess = sourceStatuses.reduce<number | null>(
    (m, s) => (s.lastSuccessUtc !== null && (m === null || s.lastSuccessUtc > m) ? s.lastSuccessUtc : m),
    null,
  );
  const run = (body: Record<string, string>) =>
    void mutate('/api/sync', 'POST', body, (d) => `동기화 ${STATUS_LABEL[d.status]} · ${d.results.length}개 스트림`);
  return (
    <Panel title="수동 동기화">
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={blocked || busy}
          onClick={() => run({})}
          className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-3 py-1.5 text-sm text-white disabled:opacity-40"
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" /> 전체 동기화
        </button>
        {PROVIDERS.map((p) => (
          <button
            key={p}
            type="button"
            disabled={blocked || busy}
            onClick={() => run({ provider: p })}
            className="rounded-md border border-slate-300 px-3 py-1.5 text-sm disabled:opacity-40"
          >
            {PROVIDER_SHORT[p]}
          </button>
        ))}
      </div>
      <p className="mt-2 text-xs text-slate-500">
        {blocked ? '데모 모드에서는 실동기화를 사용할 수 없습니다.' : `마지막 성공: ${formatKstDateTime(lastSuccess)}`}
      </p>
      <p className="text-xs text-slate-400">
        자동 백그라운드 동기화는 없습니다. 상태 요약:{' '}
        {[...new Set(sourceStatuses.map((s) => STATE_LABELS[s.state]))].join(', ') || '—'}
      </p>
      <MutationMessage state={state} />
    </Panel>
  );
}
