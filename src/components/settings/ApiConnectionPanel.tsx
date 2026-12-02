'use client';

import { useState } from 'react';
import { formatKstDateTime, streamLabel } from '@/domain/format';
import type { LiveSource, Provider, SourceStatus } from '@/domain/types';
import { PROVIDER_LABELS, PROVIDERS } from '@/domain/types';
import { Panel, StateBadge } from '../ui';
import { MutationMessage, useMutation } from './useMutation';

const ENV_GUIDE: Record<Provider, string> = {
  gpt: 'OPENAI_ADMIN_KEY + OPENAI_ACCOUNT_ALIAS (조직 Admin 키, api.usage.read)',
  claude: 'ANTHROPIC_ADMIN_KEY + ANTHROPIC_ACCOUNT_ALIAS (Console 조직 Admin 키)',
  gemini: 'GCP_PROJECT_ID + GCP_MONITORING_MODE(vertex|developer) + ADC (roles/monitoring.viewer)',
};

export function ApiConnectionPanel({
  officialConfigured,
  sourceStatuses,
  probeStatuses,
  demoEnabled,
  deploymentMode = 'local',
}: {
  officialConfigured: Record<Provider, boolean>;
  sourceStatuses: SourceStatus[];
  probeStatuses: SourceStatus[];
  demoEnabled: boolean;
  deploymentMode?: 'local' | 'cloud';
}) {
  const cloud = deploymentMode === 'cloud';
  const blocked = demoEnabled && !cloud;
  const { state, mutate } = useMutation<{ statuses: SourceStatus[] }>();
  const [tested, setTested] = useState<SourceStatus[] | null>(null);

  async function test(provider: Provider, source: LiveSource) {
    const res = await mutate('/api/settings/test', 'POST', { provider, source }, (d) =>
      `연결 테스트 완료 · ${d.statuses.length}개 스트림`,
    );
    if (res.ok) setTested(res.data.statuses);
  }

  return (
    <Panel title="공식 API · 로컬 연결">
      <p className="mb-3 text-xs text-slate-500">
        자격증명은 서버의 <code>.env.local</code> 에만 두며 화면에는 설정 여부만 표시합니다.
      </p>
      <div className="space-y-4">
        {PROVIDERS.map((p) => (
          <div key={p} className="rounded-lg border border-slate-100 p-3" data-testid={`connection-${p}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-medium">{PROVIDER_LABELS[p]}</h3>
              <span className="text-xs text-slate-600">
                공식 키: {officialConfigured[p] ? <span className="font-mono">••••••••</span> : '미설정'}
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-400">{ENV_GUIDE[p]}</p>
            <table className="mt-2 w-full text-left text-xs">
              <thead className="text-slate-400">
                <tr>
                  <th scope="col">스트림</th>
                  <th scope="col">수집 상태</th>
                  <th scope="col">최근 검증</th>
                  <th scope="col">마지막 성공</th>
                </tr>
              </thead>
              <tbody>
                {sourceStatuses
                  .filter((s) => s.provider === p)
                  .map((s) => {
                    const probe =
                      tested?.find((t) => t.provider === p && t.stream === s.stream) ??
                      probeStatuses.find((t) => t.provider === p && t.stream === s.stream);
                    return (
                      <tr key={s.stream} className="border-t border-slate-50">
                        <td className="py-1">{streamLabel(s.stream)}</td>
                        <td>
                          <StateBadge state={s.state} />
                        </td>
                        <td>{probe ? <StateBadge state={probe.state} /> : '—'}</td>
                        <td>{formatKstDateTime(s.lastSuccessUtc)}</td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
            <div className="mt-2 flex gap-2">
              {(cloud ? (['official_api'] as const) : (['official_api', 'local_cli'] as const)).map((src) => (
                <button
                  key={src}
                  type="button"
                  disabled={blocked || state.status === 'pending'}
                  onClick={() => void test(p, src)}
                  className="rounded-md border border-slate-300 px-2 py-1 text-xs disabled:opacity-40"
                >
                  {src === 'official_api' ? '공식 API 연결 테스트' : '로컬 경로 테스트'}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
      <MutationMessage state={state} />
    </Panel>
  );
}
