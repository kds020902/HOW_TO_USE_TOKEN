import 'server-only';

import type { ErrorCode, LocalStream, Provider } from '@/domain/types';
import { antigravityParser } from './antigravity';
import { claudeParser } from './claude';
import { codexParser } from './codex';
import type { Candidate, LocalRow, WarningCounts } from './common';
import { geminiParser } from './gemini';

// 로컬 파서 계약 (SPEC 2.5 + SPEC_V2 2.1). 파서는 바이트 → 정규화 행 / 상태 / 경고만 만든다.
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

/** 탐색이 검증한 파일별 메타 (Antigravity: 대화 디렉터리명의 원래 표기). 로컬 체크포인트 범위 밖으로 보내지 않는다 */
export type ParserMeta = { conversationId?: string };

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
  parserMeta?: ParserMeta;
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
  /** 공통 제공사 root 아래 탐색 시작 세그먼트 목록 */
  discoveryRoots: readonly (readonly string[])[];
  /**
   * 설정 시 시작점 바로 아래 디렉터리만 나열하고 이 고정 상대 경로만 검사한다 (Antigravity).
   * 미설정이면 시작점 아래를 재귀 탐색한다.
   */
  fixedChildPath?: readonly string[];
  /** 설정 root 기준 전체 상대 세그먼트가 이 스트림의 대상 파일인지 */
  matches(segments: readonly string[], platform: NodeJS.Platform): 'jsonl' | 'json' | null;
  /** 같은 행 ID 후보 병합 정책 (기본: common.mergeCandidate) */
  merge?(a: Candidate, b: Candidate, warnings?: WarningCounts): Candidate;
  scan(input: ParseInput): Promise<ParseOutput>;
}

/** 구현된 로컬 파서 목록 (gemini 제공사 아래 Gemini CLI 와 Antigravity 를 별도 스트림으로 등록) */
export const localParsers: readonly LocalParser[] = [claudeParser, codexParser, geminiParser, antigravityParser];

export function isLocalStreamImplemented(stream: LocalStream): boolean {
  return localParsers.some((p) => p.stream === stream);
}

export function parserForStream(stream: LocalStream): LocalParser {
  const p = localParsers.find((x) => x.stream === stream);
  if (!p) throw new Error(`no local parser for ${stream}`);
  return p;
}

export function streamsForProvider(provider: Provider): LocalStream[] {
  return localParsers.filter((p) => p.provider === provider).map((p) => p.stream);
}
