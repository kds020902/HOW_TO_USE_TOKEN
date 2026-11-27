'use client';

import type { SettingsDto } from '@/domain/types';
import { Panel } from '../ui';
import { MutationMessage, useMutation } from './useMutation';

export function DemoToggle({ demoEnabled }: { demoEnabled: boolean }) {
  const { state, mutate } = useMutation<SettingsDto>();
  return (
    <Panel title="데모 모드">
      <label className="flex items-center gap-3 text-sm">
        <input
          type="checkbox"
          role="switch"
          aria-checked={demoEnabled}
          checked={demoEnabled}
          disabled={state.status === 'pending'}
          onChange={(e) =>
            void mutate('/api/settings', 'PATCH', { demoEnabled: e.target.checked }, (d) =>
              d.demoEnabled ? '데모 모드를 켰습니다.' : '데모 모드를 껐습니다.',
            )
          }
          className="h-4 w-4"
        />
        합성(synthetic) 데모 데이터 사용
      </label>
      <p className="mt-2 text-xs text-slate-500">
        데모는 요청 시각 기준 최근 35일의 합성 데이터와 고정 목표를 메모리에서만 사용하며 실데이터 DB 에 기록하지 않습니다.
        데모 중에는 소스 필터·연결 테스트·동기화가 비활성화됩니다.
      </p>
      <MutationMessage state={state} />
    </Panel>
  );
}
