import 'server-only';

import { MODEL_UNKNOWN } from '@/domain/types';
import { localScopeKey } from '../../env';
import {
  addWarning,
  hashParts,
  isCount,
  isIdString,
  isObject,
  localRowBase,
  normalizeModel,
  optCount,
  parseIsoMs,
  type LocalRow,
  type WarningCounts,
} from './common';
import type { LocalParser, LocalParserState, ParseInput, ParseOutput } from './index';
import { collectBytes, frameJsonl } from './jsonl';

// Codex CLI rollout (SPEC 2.5 `codex_rollout`)
// - session_meta.payload.id 로 세션 식별, turn_context.payload.model 을 최근 모델로 추적
// - event_msg/token_count 의 non-null info.total_token_usage(누적)만 소비, last_token_usage 는 사용하지 않음
// - 누적 벡터 [input, cached, write?, output, reasoning, total] 의 현재−직전 delta 를 이벤트 시각에 기록
// - 감소/손상/형식 변경/합성 context 레코드는 COUNTER_DISCONTINUITY → 다음 유효 벡터를 기준선으로만 사용

export const CODEX_PARSER_VERSION = 1;
const STREAM = 'codex_rollout';

/** [input, cached, write|null, output, reasoning, total] */
export type CounterVector = [number, number, number | null, number, number, number];

export type CodexState = LocalParserState & {
  lastCumulative: CounterVector | null;
  currentModel: string | null;
  hasGap: boolean;
  ownerItemKey: string | null;
};

function parseVector(u: unknown): CounterVector | 'invalid' {
  if (!isObject(u)) return 'invalid';
  const write = optCount(u.cache_write_input_tokens);
  if (
    !isCount(u.input_tokens) ||
    !isCount(u.cached_input_tokens) ||
    !isCount(u.output_tokens) ||
    !isCount(u.reasoning_output_tokens) ||
    !isCount(u.total_tokens) ||
    write === undefined
  )
    return 'invalid';
  return [u.input_tokens, u.cached_input_tokens, write, u.output_tokens, u.reasoning_output_tokens, u.total_tokens];
}

/** 누적/증분 공통 제약: total=input+output, cached(+write)≤input, reasoning≤output */
function satisfiesConstraints(v: CounterVector): boolean {
  const [input, cached, write, output, reasoning, total] = v;
  if (total !== input + output) return false;
  if (cached + (write ?? 0) > input) return false;
  return reasoning <= output;
}

/** 필드 전체가 0 인데 total 만 context window 값인 합성 레코드 */
function isSyntheticContext(v: CounterVector): boolean {
  const [input, cached, write, output, reasoning, total] = v;
  return input === 0 && cached === 0 && (write ?? 0) === 0 && output === 0 && reasoning === 0 && total > 0;
}

function sameVector(a: CounterVector, b: CounterVector): boolean {
  return a.every((x, i) => x === b[i]);
}

function delta(cur: CounterVector, prev: CounterVector): CounterVector | 'decrease' | 'format' {
  if ((cur[2] === null) !== (prev[2] === null)) return 'format';
  const d: CounterVector = [
    cur[0] - prev[0],
    cur[1] - prev[1],
    cur[2] === null ? null : cur[2] - (prev[2] as number),
    cur[3] - prev[3],
    cur[4] - prev[4],
    cur[5] - prev[5],
  ];
  if (d.some((x) => x !== null && x < 0)) return 'decrease';
  return d;
}

export function initialCodexState(): CodexState {
  return { v: 1, warningCounts: {}, lastCumulative: null, currentModel: null, hasGap: false, ownerItemKey: null };
}

function restoreState(raw: LocalParserState | undefined): CodexState {
  if (!raw) return initialCodexState();
  const last = Array.isArray(raw.lastCumulative) && raw.lastCumulative.length === 6 ? (raw.lastCumulative as CounterVector) : null;
  return {
    v: 1,
    warningCounts: {},
    ...(typeof raw.sessionKey === 'string' ? { sessionKey: raw.sessionKey } : {}),
    lastCumulative: last,
    currentModel: typeof raw.currentModel === 'string' ? raw.currentModel : null,
    hasGap: raw.hasGap === true,
    ownerItemKey: typeof raw.ownerItemKey === 'string' ? raw.ownerItemKey : null,
  };
}

/** 첫 레코드가 session_meta 면 세션 ID 반환 */
export function codexSessionIdOf(record: unknown): string | null {
  if (!isObject(record) || record.type !== 'session_meta' || !isObject(record.payload)) return null;
  return isIdString(record.payload.id) ? record.payload.id : null;
}

export const codexParser: LocalParser = {
  provider: 'gpt',
  stream: STREAM,
  parserVersion: CODEX_PARSER_VERSION,
  discoveryRoots: [['sessions']],
  matches(segments) {
    // sessions/YYYY/MM/DD/rollout-*.jsonl
    if (segments.length !== 5 || segments[0] !== 'sessions') return null;
    const [, y, m, d, name] = segments;
    if (!/^\d{4}$/.test(y ?? '') || !/^\d{2}$/.test(m ?? '') || !/^\d{2}$/.test(d ?? '')) return null;
    return /^rollout-.+\.jsonl$/.test(name ?? '') ? 'jsonl' : null;
  },
  async scan(input: ParseInput): Promise<ParseOutput> {
    const buf = await collectBytes(input.bytes);
    const framed = frameJsonl(buf, input.startOffset);
    const warnings: WarningCounts = {};
    const fromStart = input.mode === 'replay' || input.startOffset === 0;
    const state = fromStart ? initialCodexState() : restoreState(input.checkpoint?.state);
    if (input.checkpoint?.state.ownerItemKey && typeof input.checkpoint.state.ownerItemKey === 'string')
      state.ownerItemKey = input.checkpoint.state.ownerItemKey;
    let sessionId: string | null = fromStart ? null : codexSessionIdOf(input.headRecord);
    let metaSeen = !fromStart && sessionId !== null;
    const rows: LocalRow[] = [];
    let skipped = 0;
    let partial = false;
    const gap = (code: 'INVALID_LOG_RECORD' | 'COUNTER_DISCONTINUITY' | 'UNSUPPORTED_LOG_SCHEMA') => {
      addWarning(warnings, code);
      skipped++;
      partial = true;
      state.hasGap = true;
    };

    for (const rec of framed.records) {
      if (input.signal.aborted) break;
      if (rec.kind === 'invalid') {
        // 잘못된 줄 이후에도 직전 baseline 으로 소급 배분하지 않는다
        gap(rec.reason === 'too_long' ? 'COUNTER_DISCONTINUITY' : 'INVALID_LOG_RECORD');
        if (rec.reason === 'too_long') addWarning(warnings, 'LOCAL_SCAN_LIMIT');
        continue;
      }
      const v = rec.value;
      if (!isObject(v)) continue;
      if (v.type === 'session_meta') {
        const id = codexSessionIdOf(v);
        if (!id) {
          gap('INVALID_LOG_RECORD');
          continue;
        }
        if (sessionId !== null && sessionId !== id) {
          gap('UNSUPPORTED_LOG_SCHEMA'); // 한 파일에 서로 다른 세션
          continue;
        }
        sessionId = id;
        metaSeen = true;
        continue;
      }
      if (v.type === 'turn_context') {
        if (isObject(v.payload) && v.payload.model !== undefined) state.currentModel = normalizeModel(v.payload.model);
        continue;
      }
      if (v.type !== 'event_msg' || !isObject(v.payload) || v.payload.type !== 'token_count') continue;
      const info = v.payload.info;
      // 빈 info · rate-limit 전용 행은 무시
      if (!isObject(info) || info.total_token_usage === null || info.total_token_usage === undefined) continue;
      const cur = parseVector(info.total_token_usage);
      if (cur === 'invalid' || isSyntheticContext(cur) || !satisfiesConstraints(cur)) {
        gap('COUNTER_DISCONTINUITY');
        continue;
      }
      const prev = state.lastCumulative;
      if (prev && sameVector(prev, cur)) continue; // 동일 누적 벡터 반복
      const ts = parseIsoMs(v.timestamp);
      if (ts === null) {
        gap('INVALID_LOG_RECORD');
        continue;
      }
      if (sessionId === null) {
        // 세션 메타 없이 시작: 식별 불가 → 기준선으로만
        gap('UNSUPPORTED_LOG_SCHEMA');
        state.lastCumulative = cur;
        state.hasGap = false;
        continue;
      }
      let d: CounterVector | null = null;
      if (prev === null) {
        // 첫 정상 누적: 파일 처음부터 메타를 검증했고 누락 의심이 없으면 0 에서 뺀다
        if (fromStart && metaSeen && !state.hasGap) d = cur;
      } else if (!state.hasGap) {
        const r = delta(cur, prev);
        if (r === 'decrease' || r === 'format' || !satisfiesConstraints(r)) {
          addWarning(warnings, 'COUNTER_DISCONTINUITY');
          skipped++;
          partial = true;
          // 감소했지만 유효한 벡터는 새 기준선
          state.lastCumulative = cur;
          continue;
        }
        d = r;
      }
      state.lastCumulative = cur;
      state.hasGap = false;
      if (d === null) continue; // 기준선으로만 사용
      const [dIn, dCached, dWrite, dOut, dReason, dTotal] = d;
      rows.push({
        ...localRowBase({
          id: hashParts([1, 'gpt', 'counter', sessionId, ts, cur]),
          provider: 'gpt',
          stream: STREAM,
          scopeKey: localScopeKey('gpt'),
          model: state.currentModel ?? MODEL_UNKNOWN,
          sessionKey: hashParts([1, 'gpt', sessionId]),
          timestampMs: ts,
          observedAtUtc: input.observedAtUtc,
        }),
        inputUncached: dIn - dCached - (dWrite ?? 0),
        inputCached: dCached,
        inputCacheWrite: dWrite, // 미제공이면 별도 분류 불가(null)
        outputVisible: dOut - dReason,
        outputUnclassified: null,
        reasoning: dReason,
        tokensTotal: dTotal,
        requestCount: null,
        eventVersion: null,
      });
    }

    const sessionKey = sessionId ? hashParts([1, 'gpt', sessionId]) : ((state.sessionKey as string | undefined) ?? null);
    if (framed.pendingTail) addWarning(warnings, 'FILE_PENDING_TAIL');
    const outState: CodexState = { ...state, ...(sessionKey ? { sessionKey } : {}), warningCounts: warnings };
    return {
      rows,
      state: outState,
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
