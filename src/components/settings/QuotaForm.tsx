'use client';

import { useMemo, useState, type FormEvent } from 'react';
import type { Provider, QuotaPatch, QuotaPeriod, QuotaSetting, QuotaSourceScope, SettingsDto } from '@/domain/types';
import { PROVIDER_LABELS, PROVIDERS } from '@/domain/types';
import { Panel } from '../ui';
import { MutationMessage, useMutation } from './useMutation';

type Column = { scope: QuotaSourceScope; metric: 'tokens' | 'usd'; label: string };

const COLUMNS: Column[] = [
  { scope: 'all', metric: 'tokens', label: '토큰 · 전체' },
  { scope: 'official_api', metric: 'tokens', label: '토큰 · 공식 API' },
  { scope: 'local_cli', metric: 'tokens', label: '토큰 · 로컬 CLI' },
  { scope: 'official_api', metric: 'usd', label: 'USD · 공식 API' },
];
const PERIODS: { period: QuotaPeriod; label: string }[] = [
  { period: 'day', label: '일' },
  { period: 'week', label: '주 (월–일)' },
  { period: 'month', label: '월' },
];

function keyOf(p: Provider, c: Column, period: QuotaPeriod): string {
  return `${p}|${c.scope}|${period}|${c.metric}`;
}

/** 일/주/월 토큰·USD 목표. 빈 값은 목표 제거(no_limit). Gemini 는 USD 목표 불가. */
export function QuotaForm({ quotas, demoEnabled }: { quotas: QuotaSetting[]; demoEnabled: boolean }) {
  const initial = useMemo(() => {
    const m: Record<string, string> = {};
    for (const q of quotas) m[`${q.provider}|${q.sourceScope}|${q.period}|${q.metric}`] = String(q.limit);
    return m;
  }, [quotas]);
  const [values, setValues] = useState<Record<string, string>>(initial);
  const [localError, setLocalError] = useState<string | null>(null);
  const { state, mutate } = useMutation<SettingsDto>();

  function submit(e: FormEvent) {
    e.preventDefault();
    setLocalError(null);
    const patch: QuotaPatch[] = [];
    for (const p of PROVIDERS) {
      for (const c of COLUMNS) {
        if (c.metric === 'usd' && p === 'gemini') continue;
        for (const { period } of PERIODS) {
          const k = keyOf(p, c, period);
          const now = (values[k] ?? '').trim();
          const before = initial[k] ?? '';
          if (now === before) continue;
          if (now === '') {
            patch.push({ provider: p, sourceScope: c.scope, period, metric: c.metric, limit: null });
            continue;
          }
          if (c.metric === 'tokens') {
            const n = Number(now);
            if (!/^\d+$/.test(now) || !Number.isSafeInteger(n) || n < 1) {
              setLocalError('토큰 목표는 1 이상의 정수여야 합니다.');
              return;
            }
            patch.push({ provider: p, sourceScope: c.scope, period, metric: 'tokens', limit: n });
          } else {
            if (!/^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/.test(now) || Number(now) <= 0) {
              setLocalError('USD 목표는 양수이며 소수점 6자리까지 입력할 수 있습니다.');
              return;
            }
            patch.push({ provider: p, sourceScope: c.scope, period, metric: 'usd', limit: now });
          }
        }
      }
    }
    if (patch.length === 0) {
      setLocalError('변경된 목표가 없습니다.');
      return;
    }
    void mutate('/api/settings', 'PATCH', { quotas: patch }, () => `${patch.length}개 목표를 저장했습니다.`);
  }

  return (
    <Panel title="사용량 목표">
      {demoEnabled && (
        <p className="mb-2 text-xs text-sky-700">데모 모드의 대시보드는 고정 데모 목표를 사용합니다. 여기서 저장한 값은 Live 모드에 적용됩니다.</p>
      )}
      <form onSubmit={submit}>
        <div className="space-y-4">
          {PROVIDERS.map((p) => (
            <fieldset key={p} className="rounded-lg border border-slate-100 p-3">
              <legend className="px-1 text-sm font-medium">{PROVIDER_LABELS[p]}</legend>
              <table className="w-full text-left text-xs">
                <thead className="text-slate-500">
                  <tr>
                    <th scope="col">기간</th>
                    {COLUMNS.map((c) => (
                      <th key={`${c.scope}-${c.metric}`} scope="col">
                        {c.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {PERIODS.map(({ period, label }) => (
                    <tr key={period}>
                      <th scope="row" className="py-1 font-normal">
                        {label}
                      </th>
                      {COLUMNS.map((c) => {
                        const k = keyOf(p, c, period);
                        const disabled = c.metric === 'usd' && p === 'gemini';
                        return (
                          <td key={k} className="pr-2">
                            <input
                              aria-label={`${PROVIDER_LABELS[p]} ${label} ${c.label}`}
                              inputMode={c.metric === 'usd' ? 'decimal' : 'numeric'}
                              disabled={disabled}
                              placeholder={disabled ? '미지원' : '목표 없음'}
                              value={values[k] ?? ''}
                              onChange={(e) => setValues((v) => ({ ...v, [k]: e.target.value }))}
                              className="w-full rounded border border-slate-300 px-1.5 py-0.5 tabular-nums disabled:bg-slate-50"
                            />
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </fieldset>
          ))}
        </div>
        <div className="mt-3 flex items-center gap-3">
          <button type="submit" className="rounded-md bg-slate-900 px-3 py-1.5 text-sm text-white" disabled={state.status === 'pending'}>
            목표 저장
          </button>
          {localError && (
            <p role="alert" className="text-xs text-rose-600">
              {localError}
            </p>
          )}
          <MutationMessage state={state} />
        </div>
      </form>
      <p className="mt-2 text-xs text-slate-400">
        목표는 사용자가 정한 기준이며 구독 잔량이 아닙니다. USD 목표는 공식 API 비용과만 비교합니다(로컬 CLI 보기에서는 숨김).
      </p>
    </Panel>
  );
}
