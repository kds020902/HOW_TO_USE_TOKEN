import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { geminiParser } from '@/server/adapters/local/gemini';
import { asAsync } from '@/server/adapters/local/jsonl';
import { makeContext, type TestContext, ms, utc } from '../../fixtures/factory';
import { appendLog, geminiMsg, geminiUser, lines, localRows, syncOnce, totalTokens, writeLog } from '../../fixtures/local-logs';

const NOW = ms('2026-11-30T03:00:00Z');
let ctx: TestContext;
let root: string;

beforeEach(async () => {
  ctx = await makeContext({ nowMs: NOW });
  root = path.join(ctx.homeDir, '.gemini');
});
afterEach(() => ctx.cleanup());

const SID = 'gemini-session-1';
const T = (s: number) => `2026-11-30T01:00:${String(s).padStart(2, '0')}Z`;
const SPEC_CASE = { input: 100, cached: 20, tool: 5, output: 25, thoughts: 15 };

async function parse(text: string, format: 'json' | 'jsonl') {
  return geminiParser.scan({
    bytes: asAsync(Buffer.from(text, 'utf8')),
    mode: 'replay',
    checkpoint: null,
    signal: new AbortController().signal,
    startOffset: 0,
    format,
    headRecord: null,
    observedAtUtc: 0,
  });
}

describe('Gemini CLI chat', () => {
  it('input 100, cached 20, tool 5, output 25, thoughts 15 → uncached 85, 총 145', async () => {
    const out = await parse(JSON.stringify({ sessionId: SID, messages: [geminiUser('u1', T(0), '질문'), geminiMsg('g1', T(1), SPEC_CASE)] }), 'json');
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toMatchObject({
      inputUncached: 85,
      inputCached: 20,
      inputCacheWrite: null,
      outputVisible: 25,
      outputUnclassified: null,
      reasoning: 15,
      tokensTotal: 145,
      requestCount: 1,
    });
  });

  it('thoughts/tool 누락은 0, total 불일치·cached>input 은 UNSUPPORTED_LOG_SCHEMA', async () => {
    const out = await parse(
      JSON.stringify({
        sessionId: SID,
        messages: [
          geminiMsg('a', T(1), { input: 10, output: 5, cached: 0 }),
          geminiMsg('b', T(2), { input: 10, output: 5, cached: 0, total: 99 }),
          geminiMsg('c', T(3), { input: 10, output: 5, cached: 11 }),
        ],
      }),
      'json',
    );
    expect(out.rows.map((r) => [r.tokensTotal, r.reasoning])).toEqual([[15, 0]]);
    expect(out.warnings.UNSUPPORTED_LOG_SCHEMA).toBe(2);
    expect(out.partial).toBe(true);
  });

  it('JSONL: header + 메시지 + $set.messages 반복 dedup, $patch/$rewindTo 무시', async () => {
    const text = lines(
      JSON.stringify({ sessionId: SID, projectHash: 'abc', startTime: T(0) }),
      JSON.stringify(geminiUser('u1', T(0), '프롬프트')),
      JSON.stringify(geminiMsg('g1', T(1), { input: 10, output: 5, cached: 2 })),
      JSON.stringify({ $set: { messages: [geminiMsg('g1', T(1), { input: 10, output: 5, cached: 2 }), geminiMsg('g2', T(2), { input: 20, output: 4, cached: 0 })] } }),
      JSON.stringify({ $set: { messages: [geminiMsg('g1', T(1), { input: 10, output: 5, cached: 2 }), geminiMsg('g2', T(2), { input: 20, output: 4, cached: 0 })] } }),
      JSON.stringify({ $patch: { id: 'g2', content: '수정' } }),
      JSON.stringify({ $rewindTo: 'u1' }),
    );
    const out = await parse(text, 'jsonl');
    expect(out.rows.map((r) => r.tokensTotal).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([15, 24]);
    expect(out.partial).toBe(false);
  });

  it('같은 ID 수정 버전은 [total, hash] 최대, 집계 시각은 최초 유효 시각', async () => {
    const out = await parse(
      JSON.stringify({
        sessionId: SID,
        messages: [geminiMsg('g1', T(5), { input: 10, output: 5, cached: 0 }), geminiMsg('g1', T(9), { input: 10, output: 30, cached: 0 })],
      }),
      'json',
    );
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toMatchObject({ tokensTotal: 40, bucketStartUtc: utc(T(5)) });
  });

  it('JSON 과 JSONL 파일 동기화, append 재개', async () => {
    writeLog(root, 'tmp/projhash1/chats/session-a.json', JSON.stringify({ sessionId: 'sa', messages: [geminiMsg('m1', T(1), SPEC_CASE)] }));
    const jl = writeLog(
      root,
      'tmp/projhash1/chats/agents/sub/session-b.jsonl',
      lines(JSON.stringify({ sessionId: 'sb' }), JSON.stringify(geminiMsg('m1', T(2), { input: 10, output: 5, cached: 0 }))),
    );
    writeLog(root, 'tmp/projhash1/chats/notes-session.json', JSON.stringify({ sessionId: 'x', messages: [geminiMsg('m', T(3), SPEC_CASE)] })); // 틀린 stem
    const r = await syncOnce(ctx, 'gemini');
    expect(r).toMatchObject({ state: 'ready', writtenRows: 2 });
    expect((await totalTokens(ctx, 'gemini'))).toBe(145 + 15);
    appendLog(jl, lines(JSON.stringify(geminiMsg('m2', T(4), { input: 1, output: 1, cached: 0 }))));
    const r2 = await syncOnce(ctx, 'gemini');
    expect(r2.writtenRows).toBe(1);
    expect((await totalTokens(ctx, 'gemini'))).toBe(162);
    // 같은 sessionId·message id 라도 다른 세션이면 별도 행
    expect(new Set((await localRows(ctx, 'gemini')).map((x) => x.session_key)).size).toBe(2);
  });

  it('파일 삭제·읽을 수 없는 JSON 은 SQLite 기존 행 보존', async () => {
    const f = writeLog(root, 'tmp/p/chats/session-a.json', JSON.stringify({ sessionId: SID, messages: [geminiMsg('m1', T(1), SPEC_CASE)] }));
    await syncOnce(ctx, 'gemini');
    expect((await totalTokens(ctx, 'gemini'))).toBe(145);
    // 손상된 JSON 으로 교체 → 이전 스냅샷 유지, 부분 상태
    fs.writeFileSync(f, '{"sessionId": "gemini-session-1", "messages": [ {broken');
    const bad = await syncOnce(ctx, 'gemini');
    expect(bad.state).toBe('partial');
    expect((await totalTokens(ctx, 'gemini'))).toBe(145);
    // rewind 로 메시지가 사라져도 실제 소비는 되돌리지 않음
    fs.writeFileSync(f, JSON.stringify({ sessionId: SID, messages: [] }));
    await syncOnce(ctx, 'gemini');
    expect((await totalTokens(ctx, 'gemini'))).toBe(145);
    // 삭제 → 보존
    fs.rmSync(f);
    const gone = await syncOnce(ctx, 'gemini');
    expect(gone.state).toBe('ready');
    expect((await totalTokens(ctx, 'gemini'))).toBe(145);
  });
});
