// 화면 표시 포맷 (ko-KR, Asia/Seoul 고정). 반올림은 표시 시점에만 적용한다.

import type { Burn, Coverage, Period, Provider, Quota, Range, SourceFilter, SourceState } from './types';
import { MODEL_UNATTRIBUTED, MODEL_UNKNOWN } from './types';

const TZ = 'Asia/Seoul';
const LOCALE = 'ko-KR';

const intFmt = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 0 });
const compactFmt = new Intl.NumberFormat(LOCALE, { notation: 'compact', maximumFractionDigits: 1 });
const pctFmt = new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 1, maximumFractionDigits: 1 });

export function formatInt(n: number | null | undefined): string {
  return n === null || n === undefined ? '—' : intFmt.format(n);
}

export function formatCompact(n: number | null | undefined): string {
  return n === null || n === undefined ? '—' : compactFmt.format(n);
}

/** 소수점 한 자리 반올림 퍼센트 */
export function formatPct(n: number | null | undefined): string {
  return n === null || n === undefined ? '—' : `${pctFmt.format(n)}%`;
}

/** USD 6자리 십진 문자열 → `$1,234.57` (표시용 2자리, half-away) */
export function formatUsd(usd: string | null | undefined): string {
  if (usd === null || usd === undefined) return '—';
  const m = /^(-)?(\d+)\.(\d{6})$/.exec(usd);
  if (!m) return usd;
  const negative = m[1] === '-';
  let cents = BigInt(m[2] as string) * 100n + BigInt((m[3] as string).slice(0, 2));
  if (Number((m[3] as string)[2]) >= 5) cents += 1n;
  const whole = cents / 100n;
  const frac = (cents % 100n).toString().padStart(2, '0');
  return `${negative && cents > 0n ? '-' : ''}$${intFmt.format(Number(whole))}.${frac}`;
}

export function formatAmount(v: number | string | null, metric: 'tokens' | 'usd'): string {
  if (v === null) return '—';
  return metric === 'usd' ? formatUsd(String(v)) : formatInt(typeof v === 'number' ? v : Number(v));
}

const dateTimeFmt = new Intl.DateTimeFormat(LOCALE, {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const dateFmt = new Intl.DateTimeFormat(LOCALE, { timeZone: TZ, month: 'long', day: 'numeric', weekday: 'short' });
const utcFmt = new Intl.DateTimeFormat(LOCALE, {
  timeZone: 'UTC',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function formatKstDateTime(utcSec: number | null | undefined): string {
  return utcSec === null || utcSec === undefined ? '—' : `${dateTimeFmt.format(new Date(utcSec * 1000))} KST`;
}

export function formatUtcDateTime(utcSec: number): string {
  return `${utcFmt.format(new Date(utcSec * 1000))} UTC`;
}

export function formatKstDate(utcSec: number): string {
  return dateFmt.format(new Date(utcSec * 1000));
}

/** [start,end) 를 KST 날짜 범위로: 종료는 배타이므로 1초 앞 날짜를 표시 */
export function formatKstRange(r: Range): string {
  return `${formatKstDate(r.startUtc)} ~ ${formatKstDate(r.endUtc - 1)}`;
}

export function modelLabel(model: string): string {
  if (model === MODEL_UNKNOWN) return '모델 미분류'; // 예: Gemini Developer 요청 전용 행 (SPEC_V2 2.8)
  if (model === MODEL_UNATTRIBUTED) return '모델 미배정';
  return model;
}

export const PERIOD_LABELS: Record<Period, string> = { today: '오늘', last7: '최근 7일', month: '이번 달' };
export const SOURCE_LABELS: Record<SourceFilter, string> = {
  all: '전체',
  official_api: '공식 API',
  local_cli: '로컬 CLI',
};
export const PROVIDER_SHORT: Record<Provider, string> = { gemini: 'Gemini', claude: 'Claude', gpt: 'GPT' };

export const COVERAGE_LABELS: Record<Coverage, string> = {
  complete: '완전',
  partial: '부분',
  unavailable: '데이터 없음',
};

export const STATE_LABELS: Record<SourceState, string> = {
  not_configured: '미설정',
  not_synced: '동기화 전',
  ready: '정상',
  empty: '빈 결과',
  partial: '부분',
  error: '오류',
  stale: '이전 데이터',
  disabled_demo: '데모 비활성',
};

export const QUOTA_STATUS_LABELS: Record<Quota['status'], string> = {
  no_limit: '목표 없음',
  insufficient_data: '자료 부족',
  within_limit: '목표 이내',
  exceeded: '초과',
};

export const BURN_STATUS_LABELS: Record<Burn['status'], string> = {
  no_limit: '목표 없음',
  insufficient_data: '자료 부족',
  on_track: '정상 속도',
  at_risk: '초과 예상',
  exceeded: '초과',
};

export const STREAM_LABELS: Record<string, string> = {
  openai_completions: 'OpenAI 사용량',
  openai_costs: 'OpenAI 비용',
  anthropic_usage: 'Anthropic 사용량',
  anthropic_cost: 'Anthropic 비용',
  google_vertex: 'Vertex AI 모니터링',
  google_developer_requests: 'Gemini API 요청',
  google_developer_input: 'Gemini API 입력 quota',
  claude_transcript: 'Claude Code 로그',
  codex_rollout: 'Codex CLI 로그',
  gemini_chat: 'Gemini CLI',
  antigravity_transcript: 'Google Antigravity',
};

export function streamLabel(stream: string): string {
  return STREAM_LABELS[stream] ?? stream;
}

export const WEEKDAY_LABELS = ['월', '화', '수', '목', '금', '토', '일'] as const;

/** URL 쿼리 문자열 (?period=&source=) */
export function filterQuery(f: { period: Period; source: SourceFilter }): string {
  return `?period=${f.period}&source=${f.source}`;
}
