import 'server-only';

import type { LocalStream, NormalizedRow } from '@/domain/types';

// SPEC 2.5 로컬 파서 계약. Claude Code / Codex CLI / Gemini CLI 파서는 Phase 2 에서 구현한다.
// Phase 1 에서는 등록된 파서가 없으므로 모든 로컬 스트림이 `not_configured` 로 표시된다.

export type LocalParserState = {
  v: 1;
  sessionKey?: string;
  warningCounts: Record<string, number>;
  [extra: string]: unknown;
};

export type ParserWarning = { code: string; count: number };

export type FileCheckpoint = {
  canonicalPathKey: string;
  fileIdentity: string | null;
  offsetBytes: number;
  sizeBytes: number;
  mtimeNs: string;
  prefixSha256: string;
  parserVersion: number;
  state: LocalParserState;
};

export interface LocalParser {
  stream: LocalStream;
  scan(input: {
    bytes: AsyncIterable<Uint8Array>;
    mode: 'append' | 'replay';
    checkpoint: FileCheckpoint | null;
    signal: AbortSignal;
  }): Promise<{ rows: NormalizedRow[]; state: LocalParserState; nextOffsetBytes: number; warnings: ParserWarning[] }>;
}

/** 구현된 로컬 파서 목록 (Phase 1: 비어 있음) */
export const localParsers: readonly LocalParser[] = [];

export function isLocalStreamImplemented(stream: LocalStream): boolean {
  return localParsers.some((p) => p.stream === stream);
}
