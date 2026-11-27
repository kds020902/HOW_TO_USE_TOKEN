import 'server-only';

import type { ErrorCode, LocalStream, Provider } from '@/domain/types';
import { claudeParser } from './claude';
import { codexParser } from './codex';
import type { LocalRow, WarningCounts } from './common';
import { geminiParser } from './gemini';

// SPEC 2.5 로컬 파서 계약. 파서는 순수하게 바이트 → 정규화 행 / 상태 / 경고를 만든다.
// 파일 탐색·체크포인트·트랜잭션은 scanner 와 sync/local 이 담당한다.

export type LocalParserState = {
  v: 1;
  sessionKey?: string;
  warningCounts: WarningCounts;
  [extra: string]: unknown;
};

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

export type ParseInput = {
  bytes: AsyncIterable<Uint8Array>;
  mode: 'append' | 'replay';
  checkpoint: FileCheckpoint | null;
  signal: AbortSignal;
  /** 이번 입력이 시작하는 파일 내 바이트 위치 (replay 는 0) */
  startOffset: number;
  format: 'jsonl' | 'json';
  /** append 모드에서 검증된 prefix 의 첫 레코드 (세션 헤더 복원용, 파싱된 JSON) */
  headRecord: unknown | null;
  observedAtUtc: number;
};

export type ParseOutput = {
  rows: LocalRow[];
  state: LocalParserState;
  nextOffsetBytes: number;
  warnings: WarningCounts;
  /** LF 없는 끝이 남음 (FILE_PENDING_TAIL) */
  pendingTail: boolean;
  /** 손상 레코드·형식 불일치 등으로 일부만 수집 */
  partial: boolean;
  /** 경고로 건너뛴 레코드 수 */
  skippedRecords: number;
  /** 파일의 canonical 세션 (sessionKey) */
  sessionKey: string | null;
  /** 파일 전체를 커밋하면 안 되는 오류 (예: Gemini JSON 문서 손상) */
  fatal: ErrorCode | null;
};

export interface LocalParser {
  provider: Provider;
  stream: LocalStream;
  parserVersion: number;
  /** root 기준 상대 경로 세그먼트가 이 스트림의 대상 파일인지 */
  matches(segments: readonly string[]): 'jsonl' | 'json' | null;
  /** 탐색을 시작할 root 하위 최상위 디렉터리 */
  topDir: string;
  scan(input: ParseInput): Promise<ParseOutput>;
}

/** 구현된 로컬 파서 목록 (Phase 2) */
export const localParsers: readonly LocalParser[] = [claudeParser, codexParser, geminiParser];

export function isLocalStreamImplemented(stream: LocalStream): boolean {
  return localParsers.some((p) => p.stream === stream);
}

export function parserFor(provider: Provider): LocalParser {
  const p = localParsers.find((x) => x.provider === provider);
  if (!p) throw new Error(`no local parser for ${provider}`);
  return p;
}
