// 로컬 CLI 로그 합성 fixture (코드로 생성, 실제 로그 없음)

import fs from 'node:fs';
import path from 'node:path';
import type { LocalStream, Provider } from '@/domain/types';
import type { AppContext } from '@/server/context';
import { syncLocalStream, type LocalSyncOptions } from '@/server/sync/local';

// --- Claude Code ------------------------------------------------------------

export type ClaudeMsg = {
  sessionId: string;
  messageId: string;
  ts: string;
  model?: string;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  ttl?: { m5?: number; h1?: number };
  stop?: string | null;
  requestId?: string;
  text?: string;
};

export function claudeLine(m: ClaudeMsg): string {
  const usage: Record<string, unknown> = { input_tokens: m.input, output_tokens: m.output };
  if (m.cacheRead !== undefined) usage.cache_read_input_tokens = m.cacheRead;
  if (m.cacheWrite !== undefined) usage.cache_creation_input_tokens = m.cacheWrite;
  if (m.ttl) usage.cache_creation = { ephemeral_5m_input_tokens: m.ttl.m5 ?? 0, ephemeral_1h_input_tokens: m.ttl.h1 ?? 0 };
  return JSON.stringify({
    type: 'assistant',
    sessionId: m.sessionId,
    timestamp: m.ts,
    uuid: `${m.messageId}-${m.ts}`,
    ...(m.requestId ? { requestId: m.requestId } : {}),
    message: {
      id: m.messageId,
      role: 'assistant',
      model: m.model ?? 'claude-test-model',
      stop_reason: m.stop === undefined ? 'end_turn' : m.stop,
      content: [{ type: 'text', text: m.text ?? '합성 응답 텍스트' }],
      usage,
    },
  });
}

export function claudeUserLine(sessionId: string, ts: string, text: string): string {
  return JSON.stringify({ type: 'user', sessionId, timestamp: ts, message: { role: 'user', content: text } });
}

// --- Codex CLI --------------------------------------------------------------

export type CodexVec = { input: number; cached: number; output: number; reasoning: number; total?: number; write?: number };

export function codexMeta(sessionId: string, ts: string): string {
  return JSON.stringify({ timestamp: ts, type: 'session_meta', payload: { id: sessionId, cwd: 'C:\\synthetic', instructions: '합성 지시문' } });
}

export function codexTurn(model: string, ts: string): string {
  return JSON.stringify({ timestamp: ts, type: 'turn_context', payload: { model, cwd: 'C:\\synthetic' } });
}

export function codexTokens(ts: string, v: CodexVec, last?: CodexVec): string {
  const usage = (x: CodexVec) => ({
    input_tokens: x.input,
    cached_input_tokens: x.cached,
    ...(x.write !== undefined ? { cache_write_input_tokens: x.write } : {}),
    output_tokens: x.output,
    reasoning_output_tokens: x.reasoning,
    total_tokens: x.total ?? x.input + x.output,
  });
  return JSON.stringify({
    timestamp: ts,
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: usage(v), last_token_usage: usage(last ?? v), model_context_window: 258400 } },
  });
}

export function codexRateLimitOnly(ts: string): string {
  return JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 10 } } } });
}

export function codexMessage(ts: string, text: string): string {
  return JSON.stringify({ timestamp: ts, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
}

// --- Gemini CLI -------------------------------------------------------------

export type GeminiTokens = { input: number; output: number; cached: number; thoughts?: number; tool?: number; total?: number };

export function geminiMsg(id: string, ts: string, t: GeminiTokens, model = 'gemini-test-pro'): Record<string, unknown> {
  const tokens: Record<string, number> = { input: t.input, output: t.output, cached: t.cached };
  if (t.thoughts !== undefined) tokens.thoughts = t.thoughts;
  if (t.tool !== undefined) tokens.tool = t.tool;
  tokens.total = t.total ?? t.input + t.output + (t.thoughts ?? 0) + (t.tool ?? 0);
  return { id, timestamp: ts, type: 'gemini', model, content: '합성 모델 응답', tokens };
}

export function geminiUser(id: string, ts: string, text: string): Record<string, unknown> {
  return { id, timestamp: ts, type: 'user', content: text };
}

// --- 파일 쓰기 / 동기화 헬퍼 --------------------------------------------------

export function writeLog(root: string, rel: string, content: string | Buffer): string {
  const full = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

export function appendLog(full: string, content: string | Buffer): void {
  fs.appendFileSync(full, content);
}

export const lines = (...ls: string[]): string => ls.map((l) => `${l}\n`).join('');

const DEFAULT_STREAM: Record<Provider, LocalStream> = { claude: 'claude_transcript', gpt: 'codex_rollout', gemini: 'gemini_chat' };

/** 제공사 이름이면 기본 스트림(Gemini 는 gemini_chat), 스트림 이름이면 그 스트림을 동기화 */
export async function syncOnce(ctx: AppContext, target: Provider | LocalStream, opts: LocalSyncOptions = {}) {
  const stream = (target in DEFAULT_STREAM ? DEFAULT_STREAM[target as Provider] : target) as LocalStream;
  return syncLocalStream(ctx, stream, { remaining: opts.limits?.budgetBytes ?? 512 * 1024 * 1024 }, opts);
}

export type DbLocalRow = {
  id: string;
  model: string;
  bucket_start_utc: number;
  date_kst: string;
  input_uncached: number | null;
  input_cached: number | null;
  input_cache_write: number | null;
  output_visible: number | null;
  output_unclassified: number | null;
  reasoning: number | null;
  tokens_total: number | null;
  request_count: number | null;
  session_key: string | null;
  event_version: string | null;
};

export async function localRows(ctx: AppContext, provider: Provider, stream?: LocalStream): Promise<DbLocalRow[]> {
  return (await ctx.db.all(
    `SELECT * FROM usage_buckets WHERE provider = ? AND source = 'local_cli' ${stream ? 'AND stream = ?' : ''} ORDER BY bucket_start_utc, tokens_total, id`,
    stream ? [provider, stream] : [provider],
  )) as unknown as DbLocalRow[];
}

export async function totalTokens(ctx: AppContext, provider: Provider, stream?: LocalStream): Promise<number> {
  return (await localRows(ctx, provider, stream)).reduce((a, r) => a + (r.tokens_total ?? 0), 0);
}
