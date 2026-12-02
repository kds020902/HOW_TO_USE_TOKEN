import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeParser } from '@/server/adapters/local/claude';
import { asAsync } from '@/server/adapters/local/jsonl';
import { makeContext, type TestContext, ms, utc } from '../../fixtures/factory';
import { appendLog, claudeLine, claudeUserLine, lines, localRows, syncOnce, writeLog } from '../../fixtures/local-logs';

const NOW = ms('2026-11-30T03:00:00Z');
let ctx: TestContext;
let root: string;

beforeEach(async () => {
  ctx = await makeContext({ nowMs: NOW });
  root = path.join(ctx.homeDir, '.claude');
});
afterEach(() => ctx.cleanup());

const S = 'sess-claude-1';

async function parse(text: string) {
  return claudeParser.scan({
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

describe('Claude Code transcript', () => {
  it('반복 스트리밍/완료 레코드는 1건이며 다시 읽어도 동일', async () => {
    writeLog(
      root,
      'projects/proj-a/s1.jsonl',
      lines(
        claudeUserLine(S, '2026-11-30T01:00:00Z', '사용자 질문'),
        claudeLine({ sessionId: S, messageId: 'm1', ts: '2026-11-30T01:00:01Z', input: 10, output: 5, cacheRead: 100, cacheWrite: 20, stop: null, requestId: 'r1' }),
        claudeLine({ sessionId: S, messageId: 'm1', ts: '2026-11-30T01:00:02Z', input: 10, output: 20, cacheRead: 100, cacheWrite: 20, stop: null, requestId: 'r1' }),
        claudeLine({ sessionId: S, messageId: 'm1', ts: '2026-11-30T01:00:03Z', input: 10, output: 42, cacheRead: 100, cacheWrite: 20, stop: 'end_turn', requestId: 'r1' }),
      ),
    );
    const first = await syncOnce(ctx, 'claude');
    expect(first).toMatchObject({ state: 'ready', writtenRows: 1 });
    const rows = (await localRows(ctx, 'claude'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      input_uncached: 10,
      input_cached: 100,
      input_cache_write: 20,
      output_unclassified: 42,
      output_visible: null,
      reasoning: null,
      tokens_total: 172,
      request_count: 1,
      bucket_start_utc: utc('2026-11-30T01:00:01Z'), // 가장 이른 유효 시각
    });
    const second = await syncOnce(ctx, 'claude');
    expect(second.writtenRows).toBe(0);
    expect((await localRows(ctx, 'claude'))).toEqual(rows);
  });

  it('out-of-order: 완료 레코드가 먼저 와도 완료 후보 선택, 미완료만 있는 메시지도 1건', async () => {
    const out = await parse(
      lines(
        claudeLine({ sessionId: S, messageId: 'm1', ts: '2026-11-30T01:00:05Z', input: 3, output: 50, stop: 'end_turn', cacheRead: 0, cacheWrite: 0 }),
        claudeLine({ sessionId: S, messageId: 'm1', ts: '2026-11-30T01:00:01Z', input: 3, output: 7, stop: null, cacheRead: 0, cacheWrite: 0 }),
        claudeLine({ sessionId: S, messageId: 'm2', ts: '2026-11-30T01:01:00Z', input: 4, output: 9, stop: null, cacheRead: 0, cacheWrite: 0 }),
      ),
    );
    expect(out.rows).toHaveLength(2);
    const m1 = out.rows.find((r) => r.outputUnclassified === 50);
    expect(m1?.bucketStartUtc).toBe(utc('2026-11-30T01:00:01Z'));
    expect(out.rows.find((r) => r.outputUnclassified === 9)).toBeDefined();
  });

  it('UTC 15시를 넘긴 완료 이벤트는 최초 KST 날짜 유지 (다음 sync 에 append 되어도)', async () => {
    const file = writeLog(
      root,
      'projects/p/s.jsonl',
      lines(claudeLine({ sessionId: S, messageId: 'mx', ts: '2026-11-29T14:59:58Z', input: 5, output: 1, stop: null, cacheRead: 0, cacheWrite: 0 })),
    );
    await syncOnce(ctx, 'claude');
    expect((await localRows(ctx, 'claude'))[0]?.date_kst).toBe('2026-11-29');
    appendLog(file, lines(claudeLine({ sessionId: S, messageId: 'mx', ts: '2026-11-29T15:00:05Z', input: 5, output: 30, stop: 'end_turn', cacheRead: 0, cacheWrite: 0 })));
    const r = await syncOnce(ctx, 'claude');
    expect(r.writtenRows).toBe(1);
    const rows = (await localRows(ctx, 'claude'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ date_kst: '2026-11-29', output_unclassified: 30, bucket_start_utc: utc('2026-11-29T14:59:58Z') });
  });

  it('cache TTL 상세와 write 총량을 이중 합산하지 않는다', async () => {
    const out = await parse(
      lines(
        claudeLine({ sessionId: S, messageId: 'a', ts: '2026-11-30T01:00:00Z', input: 10, output: 5, cacheRead: 50, cacheWrite: 100, ttl: { m5: 60, h1: 40 } }),
        claudeLine({ sessionId: S, messageId: 'b', ts: '2026-11-30T01:00:01Z', input: 10, output: 5, cacheRead: 50, ttl: { m5: 7, h1: 3 } }),
      ),
    );
    const a = out.rows.find((r) => r.inputCacheWrite === 100);
    expect(a?.tokensTotal).toBe(10 + 50 + 100 + 5);
    const b = out.rows.find((r) => r.inputCacheWrite === 10); // 총량 없을 때만 TTL 합
    expect(b?.tokensTotal).toBe(10 + 50 + 10 + 5);
  });

  it('충돌 requestId 는 중복 합산하지 않고 부분 상태(DUPLICATE_EVENT_CONFLICT)', async () => {
    writeLog(
      root,
      'projects/p/c.jsonl',
      lines(
        claudeLine({ sessionId: S, messageId: 'dup', ts: '2026-11-30T01:00:00Z', input: 10, output: 5, cacheRead: 0, cacheWrite: 0, requestId: 'req-A' }),
        claudeLine({ sessionId: S, messageId: 'dup', ts: '2026-11-30T01:00:01Z', input: 10, output: 8, cacheRead: 0, cacheWrite: 0, requestId: 'req-B' }),
      ),
    );
    const r = await syncOnce(ctx, 'claude');
    expect(r.state).toBe('partial');
    expect(r.error?.code).toBe('DUPLICATE_EVENT_CONFLICT');
    const rows = (await localRows(ctx, 'claude'));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tokens_total).toBe(18);
    expect(JSON.parse(rows[0]?.event_version ?? '{}')).toMatchObject({ partial: true });
  });

  it('<synthetic> 모델 제외, 구버전 cache 필드 누락은 부분, 잘못된 timestamp 는 경고', async () => {
    const out = await parse(
      lines(
        claudeLine({ sessionId: S, messageId: 'syn', ts: '2026-11-30T01:00:00Z', model: '<synthetic>', input: 1, output: 1 }),
        claudeLine({ sessionId: S, messageId: 'old', ts: '2026-11-30T01:00:01Z', input: 7, output: 3 }),
        claudeLine({ sessionId: S, messageId: 'bad', ts: '2026-11-30 01:00:02', input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }),
        '{"type":"assistant", broken json',
        claudeLine({ sessionId: S, messageId: 'mdl', ts: '2026-11-30T01:00:03Z', model: 'bad model name!', input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }),
      ),
    );
    expect(out.rows.map((r) => r.model).sort()).toEqual(['__unknown__', 'claude-test-model']);
    const old = out.rows.find((r) => r.tokensTotal === 10);
    expect(old).toMatchObject({ inputCached: null, inputCacheWrite: null });
    expect(old?.eventVersion?.partial).toBe(true);
    expect(out.partial).toBe(true);
    expect(out.warnings.INVALID_LOG_RECORD).toBe(2);
    expect(out.skippedRecords).toBe(2);
  });
});
