import 'server-only';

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
import { collectBytes, frameJsonl } from './jsonl';
import { localScopeKey } from '../../env';

// Claude Code transcript (SPEC 2.5 `claude_transcript`)
// - type=assistant 이고 message.usage 가 있는 레코드만 사용
// - 행 ID = sha256([1,'claude','message',sessionId,message.id]) — requestId/uuid 는 대체 키로 쓰지 않음
// - 같은 ID 후보 중 [stop_reason non-null, input 합>0, output_tokens, timestampMs, payloadHash] 사전식 최대 선택
// - 집계 시각은 같은 ID 의 가장 이른 유효 시각

export const CLAUDE_PARSER_VERSION = 1;
const STREAM = 'claude_transcript';

function parseRecord(value: unknown, observedAtUtc: number): Candidate | 'ignore' | 'invalid' {
  if (!isObject(value) || value.type !== 'assistant') return 'ignore';
  const msg = value.message;
  if (!isObject(msg) || !isObject(msg.usage)) return 'ignore';
  if (msg.model === '<synthetic>') return 'ignore';
  const sessionId = value.sessionId;
  const messageId = msg.id;
  const ts = parseIsoMs(value.timestamp);
  if (!isIdString(sessionId) || !isIdString(messageId) || ts === null) return 'invalid';
  const u = msg.usage;
  if (!isCount(u.input_tokens) || !isCount(u.output_tokens)) return 'invalid';
  const cached = optCount(u.cache_read_input_tokens);
  let write = optCount(u.cache_creation_input_tokens);
  if (cached === undefined || write === undefined) return 'invalid';
  if (write === null && isObject(u.cache_creation)) {
    // write 총량이 없을 때만 TTL 상세를 합산 (총량과 상세를 동시에 더하지 않음)
    const a = optCount(u.cache_creation.ephemeral_5m_input_tokens);
    const b = optCount(u.cache_creation.ephemeral_1h_input_tokens);
    if (a === undefined || b === undefined) return 'invalid';
    if (a !== null || b !== null) write = (a ?? 0) + (b ?? 0);
  }
  const uncached = u.input_tokens;
  const output = u.output_tokens;
  const total = uncached + (cached ?? 0) + (write ?? 0) + output;
  if (!Number.isSafeInteger(total)) return 'invalid';
  const partial = cached === null || write === null; // 구버전: 존재하는 항목만 합산
  const model = normalizeModel(msg.model);
  const payloadHash = hashParts([model, uncached, cached, write, output, msg.stop_reason ?? null]);
  const requestKey = isIdString(value.requestId) ? hashParts([1, value.requestId]) : null;
  const version: EventVersion = {
    candidateRank: [msg.stop_reason != null ? 1 : 0, uncached + (cached ?? 0) + (write ?? 0) > 0 ? 1 : 0, output, ts, payloadHash],
    timestampMs: ts,
    requestKey,
    partial,
  };
  const row: LocalRow = {
    ...localRowBase({
      id: hashParts([1, 'claude', 'message', sessionId, messageId]),
      provider: 'claude',
      stream: STREAM,
      scopeKey: localScopeKey('claude'),
      model,
      sessionKey: hashParts([1, 'claude', sessionId]),
      timestampMs: ts,
      observedAtUtc,
    }),
    inputUncached: uncached,
    inputCached: cached,
    inputCacheWrite: write,
    outputVisible: null,
    outputUnclassified: output,
    reasoning: null,
    tokensTotal: total,
    requestCount: 1, // 고유 assistant message 수 (요청 수의 근사치)
    eventVersion: version,
  };
  return { row, version };
}

export const claudeParser: LocalParser = {
  provider: 'claude',
  stream: STREAM,
  parserVersion: CLAUDE_PARSER_VERSION,
  discoveryRoots: [['projects']],
  matches(segments) {
    // projects/**/*.jsonl (subagents 포함)
    return segments.length >= 2 && segments[0] === 'projects' && /\.jsonl$/i.test(segments[segments.length - 1] ?? '')
      ? 'jsonl'
      : null;
  },
  async scan(input: ParseInput): Promise<ParseOutput> {
    const buf = await collectBytes(input.bytes);
    const framed = frameJsonl(buf, input.startOffset);
    const warnings: WarningCounts = {};
    const byId = new Map<string, Candidate>();
    let skipped = 0;
    let partial = false;
    let sessionKey: string | null = (input.checkpoint?.state.sessionKey as string | undefined) ?? null;
    for (const rec of framed.records) {
      if (input.signal.aborted) break;
      if (rec.kind === 'invalid') {
        addWarning(warnings, rec.reason === 'too_long' ? 'LOCAL_SCAN_LIMIT' : 'INVALID_LOG_RECORD');
        skipped++;
        partial = true;
        continue;
      }
      const c = parseRecord(rec.value, input.observedAtUtc);
      if (c === 'ignore') continue;
      if (c === 'invalid') {
        addWarning(warnings, 'INVALID_LOG_RECORD');
        skipped++;
        partial = true;
        continue;
      }
      sessionKey ??= c.row.sessionKey;
      const prev = byId.get(c.row.id);
      const merged = prev ? mergeCandidate(prev, c, warnings) : c;
      if (merged.version.partial) partial = true;
      byId.set(c.row.id, merged);
    }
    if ((warnings.DUPLICATE_EVENT_CONFLICT ?? 0) > 0) partial = true;
    if (framed.pendingTail) addWarning(warnings, 'FILE_PENDING_TAIL');
    return {
      rows: [...byId.values()].map((c) => c.row),
      state: { v: 1, ...(sessionKey ? { sessionKey } : {}), warningCounts: warnings },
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
