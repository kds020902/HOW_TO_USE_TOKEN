import 'server-only';

import type { NormalizedRow, OfficialStream, Provider, Range } from '@/domain/types';

// SPEC 2.4 공식 어댑터 계약. 실제 OpenAI / Anthropic / Google Monitoring 수집기는 Phase 3 에서 구현한다.
// Phase 1 에서는 등록된 어댑터가 없으므로 모든 공식 스트림이 `not_configured` 로 표시된다.

export type CollectCtx = {
  nowUtc: number;
  signal: AbortSignal;
  fetch: typeof fetch;
};

export type Snapshot = {
  rows: NormalizedRow[];
  range: Range;
  coverage: Range | null;
  upstreamWatermarkUtc: number | null;
};

export interface OfficialAdapter {
  provider: Provider;
  streams(): readonly OfficialStream[];
  collect(stream: OfficialStream, range: Range, ctx: CollectCtx): Promise<Snapshot>;
  probe(stream: OfficialStream, ctx: CollectCtx): Promise<'available' | 'empty'>;
}

/** 구현된 공식 어댑터 목록 (Phase 1: 비어 있음) */
export const officialAdapters: readonly OfficialAdapter[] = [];

export function isOfficialStreamImplemented(provider: Provider, stream: OfficialStream): boolean {
  return officialAdapters.some((a) => a.provider === provider && a.streams().includes(stream));
}
