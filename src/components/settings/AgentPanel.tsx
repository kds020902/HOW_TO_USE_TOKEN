import { formatKstDateTime, streamLabel } from '@/domain/format';
import type { AgentStatus, SourceStatus } from '@/domain/types';
import { Panel, StateBadge } from '../ui';

/** Cloud: 로컬 경로 입력 대신 PC 에이전트의 마지막 푸시·스캔과 로컬 스트림 상태 (로컬 위치는 표시하지 않음) */
export function AgentPanel({ agent, sourceStatuses }: { agent: AgentStatus | null; sourceStatuses: SourceStatus[] }) {
  const local = sourceStatuses.filter((s) => s.source === 'local_cli');
  return (
    <Panel title="PC 에이전트">
      {agent ? (
        <dl className="grid grid-cols-2 gap-2 text-sm">
          <dt className="text-slate-500">마지막 푸시</dt>
          <dd>{formatKstDateTime(agent.lastPushAtUtc)}</dd>
          <dt className="text-slate-500">마지막 완료 스캔</dt>
          <dd>{formatKstDateTime(agent.lastCommittedScanUtc)}</dd>
        </dl>
      ) : (
        <p className="text-sm text-slate-600" data-testid="agent-not-connected">
          연결된 PC 에이전트가 없습니다. 로컬 CLI 사용량은 PC 에이전트(`npm run agent`)가 전송합니다.
        </p>
      )}
      <ul className="mt-3 space-y-1 text-xs">
        {local.map((s) => (
          <li key={s.stream} className="flex items-center justify-between gap-2">
            <span className="text-slate-600">{streamLabel(s.stream)}</span>
            <StateBadge state={s.state} />
          </li>
        ))}
      </ul>
    </Panel>
  );
}
