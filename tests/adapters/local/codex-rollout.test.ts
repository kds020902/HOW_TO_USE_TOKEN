import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codexParser } from '@/server/adapters/local/codex';
import { asAsync } from '@/server/adapters/local/jsonl';
import { makeContext, type TestContext, ms } from '../../fixtures/factory';
import {
  appendLog,
  codexMessage,
  codexMeta,
  codexRateLimitOnly,
  codexTokens,
  codexTurn,
  lines,
  localRows,
  syncOnce,
  totalTokens,
  writeLog,
  type CodexVec,
} from '../../fixtures/local-logs';

const NOW = ms('2026-11-30T03:00:00Z');
let ctx: TestContext;
let root: string;

beforeEach(async () => {
  ctx = await makeContext({ nowMs: NOW });
  root = path.join(ctx.homeDir, '.codex');
});
afterEach(() => ctx.cleanup());

const SID = 'codex-session-0001';
const V1: CodexVec = { input: 70, cached: 20, output: 30, reasoning: 10 }; // total 100
const V2: CodexVec = { input: 110, cached: 40, output: 50, reasoning: 15 }; // total 160
const V4: CodexVec = { input: 130, cached: 50, output: 60, reasoning: 20 }; // total 190
const t = (s: number) => `2026-11-30T01:00:${String(s).padStart(2, '0')}Z`;

function baseRollout(): string {
  return lines(
    codexMeta(SID, t(0)),
    codexTurn('gpt-test-a', t(1)),
    codexMessage(t(2), '사용자 프롬프트 본문'),
    codexRateLimitOnly(t(3)),
    codexTokens(t(4), V1),
    codexTokens(t(5), V2),
    codexTokens(t(6), V2), // 동일 누적 반복
    codexTokens(t(7), V4),
  );
}

async function parse(text: string) {
  return codexParser.scan({
    bytes: asAsync(Buffer.from(text, 'utf8')),
    mode: 'replay',
    checkpoint: null,
    signal: new AbortController().signal,
    startOffset: 0,
    format: 'jsonl',
    headRecord: null,
    observedAtUtc: 0,
  });
}

describe('Codex CLI rollout', () => {
  it('cumulative [100,160,160,190] → delta [100,60,30], 합 190, 추론·캐시 중복 없음', async () => {
    const out = await parse(baseRollout());
    expect(out.rows.map((r) => r.tokensTotal)).toEqual([100, 60, 30]);
    expect(out.rows.reduce((a, r) => a + (r.tokensTotal ?? 0), 0)).toBe(190);
    expect(out.rows[0]).toMatchObject({ inputUncached: 50, inputCached: 20, inputCacheWrite: null, outputVisible: 20, reasoning: 10, outputUnclassified: null, requestCount: null, model: 'gpt-test-a' });
    expect(out.rows[1]).toMatchObject({ inputUncached: 20, inputCached: 20, outputVisible: 15, reasoning: 5 });
    for (const r of out.rows) {
      const parts = (r.inputUncached ?? 0) + (r.inputCached ?? 0) + (r.outputVisible ?? 0) + (r.reasoning ?? 0);
      expect(parts).toBe(r.tokensTotal);
    }
    expect(out.partial).toBe(false);
    expect(new Set(out.rows.map((r) => r.id)).size).toBe(3);
  });

  it('cache-write 제공 시 input 에 포함된 부분으로 분리', async () => {
    const out = await parse(
      lines(codexMeta(SID, t(0)), codexTokens(t(1), { input: 100, cached: 30, write: 10, output: 20, reasoning: 5 })),
    );
    expect(out.rows[0]).toMatchObject({ inputUncached: 60, inputCached: 30, inputCacheWrite: 10, tokensTotal: 120 });
  });

  it('합성 context·손상 줄 이후는 기준선으로만, reset 은 새 기준선, 모델 전환 반영', async () => {
    const out = await parse(
      lines(
        codexMeta(SID, t(0)),
        codexTurn('gpt-test-a', t(1)),
        codexTokens(t(2), V1), // +100
        codexTurn('gpt-test-b', t(3)),
        codexTokens(t(4), V2), // +60 (model b)
        codexTokens(t(5), { input: 0, cached: 0, output: 0, reasoning: 0, total: 258400 }), // 합성 context
        codexTokens(t(6), V4), // gap 이후 → 기준선만
        codexTokens(t(7), { input: 150, cached: 50, output: 70, reasoning: 20 }), // +30
        '{"timestamp": "broken',
        codexTokens(t(9), { input: 160, cached: 50, output: 80, reasoning: 20 }), // 손상 이후 → 기준선만
        codexTokens(t(10), { input: 170, cached: 55, output: 85, reasoning: 22 }), // +15
        codexTokens(t(11), { input: 10, cached: 0, output: 10, reasoning: 0 }), // 감소(reset) → 새 기준선
        codexTokens(t(12), { input: 30, cached: 5, output: 20, reasoning: 5 }), // +30
      ),
    );
    expect(out.rows.map((r) => [r.tokensTotal, r.model])).toEqual([
      [100, 'gpt-test-a'],
      [60, 'gpt-test-b'],
      [30, 'gpt-test-b'],
      [15, 'gpt-test-b'],
      [30, 'gpt-test-b'],
    ]);
    expect(out.warnings.COUNTER_DISCONTINUITY).toBe(2);
    expect(out.warnings.INVALID_LOG_RECORD).toBe(1);
    expect(out.partial).toBe(true);
  });

  it('메타 없이 시작하면 첫 누적은 기준선으로만 사용', async () => {
    const out = await parse(lines(codexTokens(t(1), V1), codexMeta(SID, t(2)), codexTokens(t(3), V2)));
    expect(out.rows.map((r) => r.tokensTotal)).toEqual([60]);
  });

  it('세션 복제(복사본)·이름 변경·경로가 바뀐 복사본은 한 번만 기록', async () => {
    const a = writeLog(root, `sessions/2026/11/30/rollout-${SID}.jsonl`, baseRollout());
    await syncOnce(ctx, 'gpt');
    expect((await totalTokens(ctx, 'gpt'))).toBe(190);
    // 1) 다른 날짜 폴더로 복사 (원본 존재) → 기존 소유 경로만 읽음
    const b = writeLog(root, `sessions/2026/12/01/rollout-copy-${SID}.jsonl`, fs.readFileSync(a));
    const r1 = await syncOnce(ctx, 'gpt');
    expect(r1.writtenRows).toBe(0);
    expect((await totalTokens(ctx, 'gpt'))).toBe(190);
    // 2) 원본 삭제(이름 변경) → prefix 가 같으므로 소유권 이동 후 append
    fs.rmSync(a);
    const r2 = await syncOnce(ctx, 'gpt');
    expect(r2.state).toBe('ready');
    expect((await totalTokens(ctx, 'gpt'))).toBe(190);
    appendLog(b, lines(codexTokens(t(20), { input: 150, cached: 50, output: 70, reasoning: 20 })));
    const r3 = await syncOnce(ctx, 'gpt');
    expect(r3.writtenRows).toBe(1);
    expect((await totalTokens(ctx, 'gpt'))).toBe(220);
    expect((await localRows(ctx, 'gpt'))).toHaveLength(4);
    // 3) 소유 경로가 사라진 뒤 prefix 가 다른 동일 세션 복사본 → 기존 이력 보존 + 충돌 표시
    const c = writeLog(
      root,
      `sessions/2026/12/02/rollout-other-${SID}.jsonl`,
      lines(codexMeta(SID, t(0)), codexTokens(t(1), { input: 999, cached: 0, output: 1, reasoning: 0 })),
    );
    fs.rmSync(b);
    const r4 = await syncOnce(ctx, 'gpt');
    expect(r4.state).toBe('partial');
    expect(r4.error?.code).toBe('DUPLICATE_EVENT_CONFLICT');
    expect((await totalTokens(ctx, 'gpt'))).toBe(220);
    expect(fs.existsSync(c)).toBe(true);
  });

  it('정상 same-session rewrite 는 새 결과로 교체, malformed rewrite 는 기존 데이터 보존', async () => {
    const a = writeLog(root, `sessions/2026/11/30/rollout-${SID}.jsonl`, baseRollout());
    await syncOnce(ctx, 'gpt');
    const before = (await localRows(ctx, 'gpt'));
    expect(before.map((r) => r.tokens_total)).toEqual([100, 60, 30]);

    // malformed rewrite (손상 줄 포함) → 기존 세션 행·checkpoint 유지
    fs.writeFileSync(a, lines(codexMeta(SID, t(0)), codexTokens(t(4), V1), '{"bad": ', codexTokens(t(8), V4)));
    const bad = await syncOnce(ctx, 'gpt');
    expect(bad.state).toBe('partial');
    expect((await localRows(ctx, 'gpt'))).toEqual(before);

    // 정상 rewrite (같은 세션, 다른 누적) → 세션 행 전체 교체
    fs.writeFileSync(
      a,
      lines(codexMeta(SID, t(0)), codexTokens(t(4), { input: 40, cached: 0, output: 10, reasoning: 0 }), codexTokens(t(9), { input: 60, cached: 10, output: 20, reasoning: 5 })),
    );
    const ok = await syncOnce(ctx, 'gpt');
    expect(ok.writtenRows).toBe(2);
    expect((await localRows(ctx, 'gpt')).map((r) => r.tokens_total)).toEqual([50, 30]);
    expect((await totalTokens(ctx, 'gpt'))).toBe(80);
  });
});
