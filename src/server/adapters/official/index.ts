import 'server-only';

import type { NormalizedRow, OfficialStream, Provider, Range } from '@/domain/types';
import { officialScopeKey, type EnvConfig } from '../../env';
import { createAnthropicAdapter } from './anthropic';
import { createGoogleMonitoringAdapter } from './google-monitoring';
import type { CollectCtx } from './http';
import { createOpenAIAdapter } from './openai';

// SPEC 2.4 공식 어댑터 계약 (Phase 3 구현)

export type { CollectCtx } from './http';

export type Snapshot = {
  rows: NormalizedRow[];
  range: Range;
  /** 관측 기준 범위 [start, asOf) — 동기화 후 checkpoint coverage 로 저장 */
  coverage: Range | null;
  upstreamWatermarkUtc: number | null;
  /** 확정 워터마크 (Anthropic 은 asOf 와 분리, 그 외는 coverage 종료와 동일) */
  completeUntilUtc: number | null;
  /** 기존 행 교체 범위 (생략 시 조회 범위 전체). Anthropic 부분 null watermark 에서 유효 watermark 까지로 제한 */
  replaceRange?: Range;
};

export interface OfficialAdapter {
  provider: Provider;
  streams(): readonly OfficialStream[];
  collect(stream: OfficialStream, range: Range, ctx: CollectCtx): Promise<Snapshot>;
  probe(stream: OfficialStream, ctx: CollectCtx): Promise<'available' | 'empty'>;
}

const IMPLEMENTED: Record<Provider, readonly OfficialStream[]> = {
  gpt: ['openai_completions', 'openai_costs'],
  claude: ['anthropic_usage', 'anthropic_cost'],
  gemini: ['google_vertex', 'google_developer_requests', 'google_developer_input'],
};

export function isOfficialStreamImplemented(provider: Provider, stream: OfficialStream): boolean {
  return IMPLEMENTED[provider].includes(stream);
}

/** 환경 설정으로 공식 어댑터 생성 (미설정이면 null). 키 원문은 어댑터 내부에서만 사용 */
export function createOfficialAdapter(provider: Provider, env: EnvConfig): OfficialAdapter | null {
  const scopeKey = officialScopeKey(provider, env);
  if (!scopeKey) return null;
  if (provider === 'gpt' && env.openai.key) return createOpenAIAdapter({ key: env.openai.key, scopeKey });
  if (provider === 'claude' && env.anthropic.key) return createAnthropicAdapter({ key: env.anthropic.key, scopeKey });
  if (provider === 'gemini' && env.gcp.projectId && env.gcp.mode)
    return createGoogleMonitoringAdapter({
      projectId: env.gcp.projectId,
      mode: env.gcp.mode,
      scopeKey,
      developerInputMetric: env.gcp.developerInputMetric,
      developerLimitName: env.gcp.developerLimitName,
    });
  return null;
}
