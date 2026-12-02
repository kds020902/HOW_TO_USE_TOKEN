import 'server-only';

import { localScopeKey } from '../../env';
import {
  addWarning,
  hashParts,
  mergeCandidate,
  type Candidate,
  isCount,
  isIdString,
  isObject,
  localRowBase,
  normalizeModel,
  optCount,
  parseIsoMs,
  type EventVersion,
  type LocalRow,
  type WarningCounts,
} from './common';
import type { LocalParser, ParseInput, ParseOutput } from './index';
import { collectBytes, decodeJsonDocument, frameJsonl } from './jsonl';

// Gemini CLI chat (SPEC 2.5 `gemini_chat`)
// - JSON `{sessionId, messages[]}` 및 JSONL(metadata header `{sessionId,...}` + 개별 메시지 / `$set.messages`)
// - type=gemini 이고 tokens 가 있는 메시지의 id/timestamp/model/tokens 만 읽음. `$patch`/`$rewindTo` 는 무시
// - uncached = input − cached + tool, cached, write=null, output_visible=output, reasoning=thoughts, total=tokens.total
// - total = input+output+thoughts+tool 불일치 → UNSUPPORTED_LOG_SCHEMA (겹침을 추측하지 않음)
// - 같은 ID 수정 버전은 [total, payloadHash] 최대, 집계 시각은 최초 유효 시각

export const GEMINI_PARSER_VERSION = 1;
const STREAM = 'gemini_chat';

function parseMessage(
  msg: unknown,
  sessionId: string,
  observedAtUtc: number,
): Candidate | 'ignore' | 'invalid' | 'schema' {
  if (!isObject(msg) || msg.type !== 'gemini' || msg.tokens === undefined || msg.tokens === null) return 'ignore';
  const t = msg.tokens;
  const ts = parseIsoMs(msg.timestamp);
  if (!isObject(t) || !isIdString(msg.id) || ts === null) return 'invalid';
  const thoughts = optCount(t.thoughts);
  const tool = optCount(t.tool);
  if (!isCount(t.input) || !isCount(t.output) || !isCount(t.cached) || !isCount(t.total) || thoughts === undefined || tool === undefined)
    return 'invalid';
  const th = thoughts ?? 0; // 지원 형식에서 누락은 0
  const tl = tool ?? 0;
  if (t.cached > t.input) return 'schema';
  if (t.total !== t.input + t.output + th + tl) return 'schema';
  const model = normalizeModel(msg.model);
  const payloadHash = hashParts([model, t.input, t.cached, t.output, th, tl, t.total]);
  const version: EventVersion = { candidateRank: [t.total, payloadHash], timestampMs: ts, requestKey: null, partial: false };
  const row: LocalRow = {
    ...localRowBase({
      id: hashParts([1, 'gemini', 'message', sessionId, msg.id]),
      provider: 'gemini',
      stream: STREAM,
      scopeKey: localScopeKey('gemini'),
      model,
      sessionKey: hashParts([1, 'gemini', sessionId]),
      timestampMs: ts,
      observedAtUtc,
    }),
    inputUncached: t.input - t.cached + tl,
    inputCached: t.cached,
    inputCacheWrite: null,
    outputVisible: t.output,
    outputUnclassified: null,
    reasoning: th,
    tokensTotal: t.total,
    requestCount: 1, // 토큰을 가진 Gemini 기록 수 (실제 호출 수와 다를 수 있음)
    eventVersion: version,
  };
  return { row, version };
}

/** JSONL metadata header (세션 시작) */
export function geminiHeaderSessionId(record: unknown): string | null {
  if (!isObject(record) || '$set' in record || '$patch' in record || '$rewindTo' in record) return null;
  if (record.type !== undefined && record.id !== undefined) return null; // 메시지 레코드
  return isIdString(record.sessionId) ? record.sessionId : null;
}

class Collector {
  readonly byId = new Map<string, Candidate>();
  readonly warnings: WarningCounts = {};
  skipped = 0;
  partial = false;

  constructor(private readonly observedAtUtc: number) {}

  add(msg: unknown, sessionId: string | null): void {
    if (!isObject(msg) || msg.type !== 'gemini') return;
    if (sessionId === null) {
      this.fail('UNSUPPORTED_LOG_SCHEMA');
      return;
    }
    const c = parseMessage(msg, sessionId, this.observedAtUtc);
    if (c === 'ignore') return;
    if (c === 'invalid') return this.fail('INVALID_LOG_RECORD');
    if (c === 'schema') return this.fail('UNSUPPORTED_LOG_SCHEMA');
    const prev = this.byId.get(c.row.id); // $set.messages 반복은 message ID 로 dedup
    this.byId.set(c.row.id, prev ? mergeCandidate(prev, c) : c);
  }

  fail(code: 'INVALID_LOG_RECORD' | 'UNSUPPORTED_LOG_SCHEMA' | 'LOCAL_SCAN_LIMIT'): void {
    addWarning(this.warnings, code);
    this.skipped++;
    this.partial = true;
  }
}

export const geminiParser: LocalParser = {
  provider: 'gemini',
  stream: STREAM,
  parserVersion: GEMINI_PARSER_VERSION,
  discoveryRoots: [['tmp']],
  matches(segments) {
    // tmp/{project}/chats/session-*.json(l) 및 tmp/{project}/chats/agents/**/session-*.json(l)
    if (segments.length < 4 || segments[0] !== 'tmp' || segments[2] !== 'chats') return null;
    if (segments.length > 4 && segments[3] !== 'agents') return null;
    const name = segments[segments.length - 1] ?? '';
    if (/^session-.+\.jsonl$/.test(name)) return 'jsonl';
    if (/^session-.+\.json$/.test(name)) return 'json';
    return null;
  },
  async scan(input: ParseInput): Promise<ParseOutput> {
    const buf = await collectBytes(input.bytes);
    const col = new Collector(input.observedAtUtc);

    if (input.format === 'json') {
      const doc = decodeJsonDocument(buf);
      if (!isObject(doc) || !Array.isArray(doc.messages)) {
        // JSON 오류면 이전 스냅샷 유지 (커밋 금지)
        addWarning(col.warnings, doc === null ? 'INVALID_LOG_RECORD' : 'UNSUPPORTED_LOG_SCHEMA');
        return {
          rows: [],
          state: { v: 1, warningCounts: col.warnings },
          nextOffsetBytes: input.startOffset,
          warnings: col.warnings,
          pendingTail: false,
          partial: true,
          skippedRecords: 1,
          sessionKey: null,
          fatal: doc === null ? 'INVALID_LOG_RECORD' : 'UNSUPPORTED_LOG_SCHEMA',
        };
      }
      const sessionId = isIdString(doc.sessionId) ? doc.sessionId : null;
      for (const m of doc.messages) col.add(m, sessionId);
      const sessionKey = sessionId ? hashParts([1, 'gemini', sessionId]) : null;
      return {
        rows: [...col.byId.values()].map((c) => c.row),
        state: { v: 1, ...(sessionKey ? { sessionKey } : {}), warningCounts: col.warnings },
        nextOffsetBytes: input.startOffset + buf.length,
        warnings: col.warnings,
        pendingTail: false,
        partial: col.partial,
        skippedRecords: col.skipped,
        sessionKey,
        fatal: null,
      };
    }

    const framed = frameJsonl(buf, input.startOffset);
    let sessionId: string | null = input.startOffset === 0 ? null : geminiHeaderSessionId(input.headRecord);
    for (const rec of framed.records) {
      if (input.signal.aborted) break;
      if (rec.kind === 'invalid') {
        col.fail(rec.reason === 'too_long' ? 'LOCAL_SCAN_LIMIT' : 'INVALID_LOG_RECORD');
        continue;
      }
      const v = rec.value;
      if (!isObject(v)) continue;
      const header = geminiHeaderSessionId(v);
      if (header !== null) {
        if (sessionId !== null && sessionId !== header) col.fail('UNSUPPORTED_LOG_SCHEMA');
        else sessionId = header;
        continue;
      }
      if ('$patch' in v || '$rewindTo' in v) continue; // 대화 수정: 실제 소비를 되돌리지 않음
      if ('$set' in v) {
        const set = v.$set;
        if (isObject(set) && Array.isArray(set.messages)) for (const m of set.messages) col.add(m, sessionId);
        continue;
      }
      col.add(v, sessionId);
    }
    const sessionKey = sessionId
      ? hashParts([1, 'gemini', sessionId])
      : ((input.checkpoint?.state.sessionKey as string | undefined) ?? null);
    if (framed.pendingTail) addWarning(col.warnings, 'FILE_PENDING_TAIL');
    return {
      rows: [...col.byId.values()].map((c) => c.row),
      state: { v: 1, ...(sessionKey ? { sessionKey } : {}), warningCounts: col.warnings },
      nextOffsetBytes: framed.nextOffset,
      warnings: col.warnings,
      pendingTail: framed.pendingTail,
      partial: col.partial,
      skippedRecords: col.skipped,
      sessionKey,
      fatal: null,
    };
  },
};
