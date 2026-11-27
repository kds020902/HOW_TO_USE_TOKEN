import Link from 'next/link';
import type { ReactNode } from 'react';
import { COVERAGE_LABELS, STATE_LABELS } from '@/domain/format';
import type { Coverage, Provider, SourceState } from '@/domain/types';

export const PROVIDER_COLORS: Record<Provider, string> = {
  gemini: '#3b82f6',
  claude: '#d97757',
  gpt: '#10a37f',
};

type Tone = 'neutral' | 'good' | 'warn' | 'bad' | 'info';

const TONE_CLASS: Record<Tone, string> = {
  neutral: 'bg-slate-100 text-slate-700 ring-slate-200',
  good: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  warn: 'bg-amber-50 text-amber-800 ring-amber-200',
  bad: 'bg-rose-50 text-rose-700 ring-rose-200',
  info: 'bg-sky-50 text-sky-700 ring-sky-200',
};

export function Badge({ tone = 'neutral', children, title }: { tone?: Tone; children: ReactNode; title?: string }) {
  return (
    <span
      title={title}
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${TONE_CLASS[tone]}`}
    >
      {children}
    </span>
  );
}

export function CoverageBadge({ coverage }: { coverage: Coverage }) {
  const tone: Tone = coverage === 'complete' ? 'good' : coverage === 'partial' ? 'warn' : 'neutral';
  return <Badge tone={tone}>{COVERAGE_LABELS[coverage]}</Badge>;
}

export function StateBadge({ state }: { state: SourceState }) {
  const tone: Tone =
    state === 'ready'
      ? 'good'
      : state === 'partial' || state === 'stale' || state === 'empty'
        ? 'warn'
        : state === 'error'
          ? 'bad'
          : state === 'disabled_demo'
            ? 'info'
            : 'neutral';
  return <Badge tone={tone}>{STATE_LABELS[state]}</Badge>;
}

export function Panel({
  title,
  children,
  actions,
  className = '',
}: {
  title?: ReactNode;
  children: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <section className={`rounded-xl border border-slate-200 bg-white p-4 shadow-sm ${className}`}>
      {(title || actions) && (
        <div className="mb-3 flex items-center justify-between gap-2">
          {title && <h2 className="text-sm font-semibold text-slate-800">{title}</h2>}
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

export function EmptyState({ message }: { message: string }) {
  return (
    <div role="status" className="rounded-xl border border-dashed border-slate-300 bg-white p-6 text-center">
      <p className="text-sm text-slate-600">{message}</p>
      <Link href="/settings" className="mt-3 inline-block text-sm font-medium text-sky-700 underline">
        설정으로 이동
      </Link>
    </div>
  );
}

export function ProgressBar({ pct, tone }: { pct: number; tone: 'good' | 'warn' | 'bad' }) {
  const color = tone === 'good' ? 'bg-emerald-500' : tone === 'warn' ? 'bg-amber-500' : 'bg-rose-500';
  const w = Math.max(0, Math.min(100, pct));
  return (
    <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100" aria-hidden="true">
      <div className={`h-full ${color}`} style={{ width: `${w}%` }} />
    </div>
  );
}
