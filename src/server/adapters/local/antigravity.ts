import 'server-only';

import { localScopeKey } from '../../env';
import {
  addWarning,
  compareRank,
  hashParts,
  isCount,
  isObject,
  localRowBase,
  normalizeModel,
  parseIsoMs,
  type Candidate,
  type EventVersion,
  type LocalRow,
  type WarningCounts,
} from './common';
import type { LocalParser, ParseInput, ParseOutput } from './index';
import { collectBytes, frameJsonl } from './jsonl';

// Google Antigravity transcript (SPEC_V2 2.1 `antigravity_transcript`)
// - 정확히 antigravity/brain/<conversationId>/.system_generated/logs/transcript.jsonl 만 (transcript_full.jsonl, chunks/ 제외)
// - 정상 형식: source=MODEL, type=PLANNER_RESPONSE, status=DONE. 호환: type 생략 + 검증된 토큰·시각·인덱스
// - 행 ID = sha256([1,'gemini','antigravity',conversationId,step_index]), 세션 = sha256([1,'gemini','antigravity',conversationId])
// - input_uncached=input_tokens, input_cached=cache_read_tokens??0, output_unclassified=output_tokens,
//   tokens_total=input+cached+output, request_count=1 (입력과 캐시 읽기는 배타적)
// - content / thinking / tool_calls 등 본문은 투영하지 않는다 (필드 allowlist)

export const ANTIGRAVITY_PARSER_VERSION = 1;
const STREAM = 'antigravity_transcript';
export const ANTIGRAVITY_FIXED_PATH = ['.system_generated', 'logs', 'transcript.jsonl'] as const;

/** 대화 ID: 정상 단일 세그먼트 (1~256 UTF-8 bytes, 제어문자·경로 구분자 제외) */
export function isConversationId(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0) return false;
  const bytes = Buffer.byteLength(v, 'utf8');
  if (bytes < 1 || bytes > 256) return false;
  if (/[\u0000-\u001f\u007f/\\]/.test(v)) return false;
  return v !== '.' && v !== '..';
}

const eq = (a: string, b: string, platform: NodeJS.Platform) =>
  platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

/** 같은 step 후보 병합: 숫자가 같으면 한 행(충돌 아님), 다르면 랭크 최대 + DUPLICATE_EVENT_CONFLICT, 시각은 최초 */
export function mergeAntigravity(a: Candidate, b: Candidate, warnings?: WarningCounts): Candidate {
  const hashA = a.version.candidateRank[2];
  const hashB = b.version.candidateRank[2];
  const conflict = hashA !== hashB;
  if (conflict && warnings) addWarning(warnings, 'DUPLICATE_EVENT_CONFLICT');
  const best = compareRank(b.version.candidateRank, a.version.candidateRank) > 0 ? b : a;
  const earliest = Math.min(a.version.timestampMs, b.version.timestampMs);
  const version: EventVersion = {
    ...best.version,
    timestampMs: earliest,
    requestKey: null,
    // 충돌을 조용히 완전한 집계로 승격하지 않는다
    partial: best.version.partial || conflict || a.version.partial || b.version.partial,
  };
  return { row: { ...best.row, bucketStartUtc: Math.floor(earliest / 1000), eventVersion: version }, version };
}

type Parsed = Candidate | 'ignore' | 'invalid' | 'schema';

function parseRecord(value: unknown, conversationId: string, observedAtUtc: number): Parsed {
  if (!isObject(value)) return 'ignore';
  if (value.source !== 'MODEL') return 'ignore'; // 비모델 레코드
  if (value.status !== 'DONE') return 'ignore'; // 정상 미완료 조각은 오류가 아님
  const explicit = value.type === 'PLANNER_RESPONSE';
  if (value.type !== undefined && !explicit) return 'ignore'; // 다른 명시적 type 은 집계하지 않음
  const hasTokenFields = value.input_tokens !== undefined || value.output_tokens !== undefined;
  if (!hasTokenFields) return explicit ? 'schema' : 'ignore'; // 변경된 완료 스키마 / 호환 후보 아님
  const input = value.input_tokens;
  const output = value.output_tokens;
  const cacheRaw = value.cache_read_tokens;
  const ts = parseIsoMs(value.created_at);
  const step = value.step_index;
  if (!isCount(input) || !isCount(output) || (cacheRaw !== undefined && cacheRaw !== null && !isCount(cacheRaw))) return 'invalid';
  if (!isCount(step) || ts === null) return explicit ? 'invalid' : 'ignore';
  const cached = (cacheRaw as number | null | undefined) ?? 0;
  const total = input + cached + output;
  if (!Number.isSafeInteger(total)) return 'invalid';
  const model = normalizeModel(value.model);
  const fieldsHash = hashParts([model, input, cached, output]);
  const version: EventVersion = {
    candidateRank: [explicit ? 1 : 0, ts, fieldsHash],
    timestampMs: ts,
    requestKey: null,
    partial: false,
  };
  const row: LocalRow = {
    ...localRowBase({
      id: hashParts([1, 'gemini', 'antigravity', conversationId, step]),
      provider: 'gemini',
      stream: STREAM,
      scopeKey: localScopeKey('gemini'),
      model,
      sessionKey: hashParts([1, 'gemini', 'antigravity', conversationId]),
      timestampMs: ts,
      observedAtUtc,
    }),
    inputUncached: input,
    inputCached: cached,
    inputCacheWrite: null,
    outputVisible: null,
    outputUnclassified: output,
    reasoning: null,
    tokensTotal: total,
    requestCount: 1, // 완료 모델 스텝 수
    eventVersion: version,
  };
  return { row, version };
}

export const antigravityParser: LocalParser = {
  provider: 'gemini',
  stream: STREAM,
  parserVersion: ANTIGRAVITY_PARSER_VERSION,
  discoveryRoots: [['antigravity', 'brain']],
  fixedChildPath: ANTIGRAVITY_FIXED_PATH,
  matches(segments, platform) {
    // 정확히 antigravity/brain/<conversationId>/.system_generated/logs/transcript.jsonl
    if (segments.length !== 6) return null;
    const [a, b, conv, s1, s2, file] = segments as [string, string, string, string, string, string];
    if (!eq(a, 'antigravity', platform) || !eq(b, 'brain', platform) || !isConversationId(conv)) return null;
    if (!eq(s1, ANTIGRAVITY_FIXED_PATH[0], platform) || !eq(s2, ANTIGRAVITY_FIXED_PATH[1], platform)) return null;
    return eq(file, ANTIGRAVITY_FIXED_PATH[2], platform) ? 'jsonl' : null;
  },
  merge: mergeAntigravity,
  async scan(input: ParseInput): Promise<ParseOutput> {
    const buf = await collectBytes(input.bytes);
    const framed = frameJsonl(buf, input.startOffset);
    const warnings: WarningCounts = {};
    const conversationId = input.parserMeta?.conversationId;
    const byId = new Map<string, Candidate>();
    let skipped = 0;
    let partial = false;
    if (!isConversationId(conversationId)) {
      addWarning(warnings, 'UNSUPPORTED_LOG_SCHEMA');
      return {
        rows: [],
        state: { v: 1, warningCounts: warnings },
        nextOffsetBytes: input.startOffset,
        warnings,
        pendingTail: false,
        partial: true,
        skippedRecords: 0,
        sessionKey: null,
        fatal: 'UNSUPPORTED_LOG_SCHEMA',
      };
    }
    for (const rec of framed.records) {
      if (input.signal.aborted) break;
      if (rec.kind === 'invalid') {
        addWarning(warnings, rec.reason === 'too_long' ? 'LOCAL_SCAN_LIMIT' : 'INVALID_LOG_RECORD');
        skipped++;
        partial = true;
        continue;
      }
      const c = parseRecord(rec.value, conversationId, input.observedAtUtc);
      if (c === 'ignore') continue;
      if (c === 'invalid' || c === 'schema') {
        addWarning(warnings, c === 'invalid' ? 'INVALID_LOG_RECORD' : 'UNSUPPORTED_LOG_SCHEMA');
        skipped++;
        partial = true;
        continue;
      }
      const prev = byId.get(c.row.id);
      const merged = prev ? mergeAntigravity(prev, c, warnings) : c;
      if (merged.version.partial) partial = true;
      byId.set(c.row.id, merged);
    }
    if (framed.pendingTail) addWarning(warnings, 'FILE_PENDING_TAIL');
    const sessionKey = hashParts([1, 'gemini', 'antigravity', conversationId]);
    return {
      rows: [...byId.values()].map((c) => c.row),
      state: { v: 1, sessionKey, warningCounts: warnings },
      nextOffsetBytes: framed.nextOffset,
      warnings,
      pendingTail: framed.pendingTail,
      partial,
      skippedRecords: skipped,
      sessionKey,
      fatal: null,
    };
  },
};
