'use client';

import { useState } from 'react';
import type { Provider, SettingsDto } from '@/domain/types';
import { PROVIDER_LABELS, PROVIDERS } from '@/domain/types';
import { Badge, Panel } from '../ui';
import { MutationMessage, useMutation } from './useMutation';

const TOOL: Record<Provider, string> = { claude: 'Claude Code', gpt: 'Codex CLI', gemini: 'Gemini CLI · Antigravity' };

/** 로컬 CLI 로그 root: 자동 감지(빈 값) 또는 사용자 절대경로. 전체 경로는 이 화면에서만 표시한다. */
export function LogRootsForm({ localRoots }: { localRoots: NonNullable<SettingsDto['localRoots']> }) {
  const { state, mutate } = useMutation<SettingsDto>();
  const [values, setValues] = useState<Record<Provider, string>>(
    () => Object.fromEntries(PROVIDERS.map((p) => [p, localRoots[p].configured ?? ''])) as Record<Provider, string>,
  );

  function save(provider: Provider, value: string | null) {
    void mutate('/api/settings', 'PATCH', { localRoots: { [provider]: value } }, () =>
      value === null ? '자동 감지 경로로 복원했습니다.' : '경로를 저장했습니다.',
    );
    if (value === null) setValues((v) => ({ ...v, [provider]: '' }));
  }

  return (
    <Panel title="로컬 CLI 로그 경로">
      <div className="space-y-3">
        {PROVIDERS.map((p) => {
          const r = localRoots[p];
          const id = `root-${p}`;
          return (
            <form
              key={p}
              className="space-y-1"
              onSubmit={(e) => {
                e.preventDefault();
                const v = values[p].trim();
                save(p, v === '' ? null : v);
              }}
            >
              <label htmlFor={id} className="flex items-center gap-2 text-sm font-medium">
                {TOOL[p]} <span className="text-xs font-normal text-slate-400">({PROVIDER_LABELS[p]})</span>
                {r.detected ? <Badge tone="good">감지됨</Badge> : <Badge tone="warn">LOG_ROOT_MISSING</Badge>}
                <Badge>{r.configured ? '사용자 경로' : '자동 감지'}</Badge>
              </label>
              <div className="flex gap-2">
                <input
                  id={id}
                  value={values[p]}
                  placeholder={r.effective}
                  onChange={(e) => setValues((v) => ({ ...v, [p]: e.target.value }))}
                  className="w-full rounded-md border border-slate-300 px-2 py-1 font-mono text-xs"
                />
                <button type="submit" className="rounded-md bg-slate-900 px-3 py-1 text-xs text-white">
                  저장
                </button>
                <button
                  type="button"
                  onClick={() => save(p, null)}
                  disabled={r.configured === null}
                  className="whitespace-nowrap rounded-md border border-slate-300 px-2 py-1 text-xs disabled:opacity-40"
                >
                  자동 감지로 복원
                </button>
              </div>
              <p className="text-xs text-slate-400">현재 적용: {r.effective}</p>
            </form>
          );
        })}
      </div>
      <p className="mt-2 text-xs text-slate-400">
        수동 동기화 시 Claude Code(projects/**/*.jsonl), Codex CLI(sessions/YYYY/MM/DD/rollout-*.jsonl),
        Gemini CLI(tmp/*/chats/session-*) 로그를 증분으로 읽습니다. 프롬프트·응답 본문은 저장하지 않으며, CLI 보존 기간 밖의
        미수집 사용량은 알 수 없습니다.
      </p>
      <MutationMessage state={state} />
    </Panel>
  );
}
