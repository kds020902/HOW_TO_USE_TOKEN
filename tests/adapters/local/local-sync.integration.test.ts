import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeParser } from '@/server/adapters/local/claude';
import { fileItemKey } from '@/server/adapters/local/scanner';
import { applySettingsPatch, getCheckpoint } from '@/server/db/repository';
import { localScopeKey } from '@/server/env';
import { runSync } from '@/server/sync/run';
import { makeContext, type TestContext, ms, tempDir, removeDir } from '../../fixtures/factory';
import {
  appendLog,
  claudeLine,
  codexMeta,
  codexTokens,
  lines,
  localRows,
  syncOnce,
  totalTokens,
  writeLog,
} from '../../fixtures/local-logs';

const NOW = ms('2026-11-30T03:00:00Z');
let ctx: TestContext;
let claudeRoot: string;

beforeEach(async () => {
  ctx = await makeContext({ nowMs: NOW });
  claudeRoot = path.join(ctx.homeDir, '.claude');
});
afterEach(() => {
  vi.restoreAllMocks();
  ctx.cleanup();
});

const S = 'sess-int-1';
const msg = (id: string, sec: number, output: number, extra: Partial<Parameters<typeof claudeLine>[0]> = {}) =>
  claudeLine({ sessionId: S, messageId: id, ts: `2026-11-30T01:00:${String(sec).padStart(2, '0')}Z`, input: 10, output, cacheRead: 0, cacheWrite: 0, ...extra });

function fileCheckpoint(realPath: string) {
  const key = process.platform === 'win32' ? fs.realpathSync.native(realPath).toLowerCase() : fs.realpathSync.native(realPath);
  return getCheckpoint(ctx.db, {
    provider: 'claude',
    source: 'local_cli',
    stream: 'claude_transcript',
    scopeKey: localScopeKey('claude'),
    itemKey: fileItemKey('claude', key),
  });
}

async function sum(): Promise<number> {
  return (await totalTokens(ctx, 'claude'));
}

describe('로컬 동기화: 멱등성·프레이밍·증분', () => {
  it('같은 파일을 연속 2회 동기화해도 행/합계 동일', async () => {
    writeLog(claudeRoot, 'projects/a/s.jsonl', lines(msg('m1', 1, 5), msg('m2', 2, 6)));
    const first = await syncOnce(ctx, 'claude');
    const rows = (await localRows(ctx, 'claude'));
    const second = await syncOnce(ctx, 'claude');
    expect(first.writtenRows).toBe(2);
    expect(second.writtenRows).toBe(0);
    expect((await localRows(ctx, 'claude'))).toEqual(rows);
    expect(await sum()).toBe(31);
  });

  it('UTF-8 멀티바이트·BOM·CRLF·불완전 tail 은 마지막 LF 이후부터 재개', async () => {
    const l1 = msg('m1', 1, 5, { text: '한글 멀티바이트 😀 응답' });
    const l2 = msg('m2', 2, 7);
    const head = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`${l1}\r\n`, 'utf8')]);
    const tailPart = Buffer.from(l2.slice(0, 40), 'utf8');
    const f = writeLog(claudeRoot, 'projects/a/s.jsonl', Buffer.concat([head, tailPart]));
    const r1 = await syncOnce(ctx, 'claude');
    expect(r1.writtenRows).toBe(1);
    expect((await fileCheckpoint(f))?.offsetBytes).toBe(head.length); // 커밋한 마지막 LF 직후
    expect(JSON.parse((await fileCheckpoint(f))?.stateJson ?? '{}').warningCounts.FILE_PENDING_TAIL).toBe(1);
    expect(r1.state).toBe('ready'); // 기록 중인 tail 은 부분 수집이 아님
    appendLog(f, Buffer.from(`${l2.slice(40)}\r\n`, 'utf8'));
    const seen: { mode: string; startOffset: number }[] = [];
    const r2 = await syncOnce(ctx, 'claude', { onParse: (i) => seen.push(i) });
    expect(seen).toEqual([{ provider: 'claude', itemKey: expect.any(String), mode: 'append', startOffset: head.length }]);
    expect(r2.writtenRows).toBe(1);
    expect(await sum()).toBe(15 + 17);
  });

  it('잘못된 UTF-8 줄은 손상 레코드로 건너뛰고 나머지는 수집', async () => {
    const bad = Buffer.from([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d, 0x0a]);
    writeLog(claudeRoot, 'projects/a/s.jsonl', Buffer.concat([Buffer.from(lines(msg('m1', 1, 5)), 'utf8'), bad, Buffer.from(lines(msg('m2', 2, 5)), 'utf8')]));
    const r = await syncOnce(ctx, 'claude');
    expect(r).toMatchObject({ state: 'partial', writtenRows: 2, skippedRecords: 1 });
    expect(r.error?.code).toBe('INVALID_LOG_RECORD');
  });

  it('append 는 기존 줄을 재파싱하지 않고, prefix 수정·축소·교체·버전 변경은 replay', async () => {
    const f = writeLog(claudeRoot, 'projects/a/s.jsonl', lines(msg('m1', 1, 5)));
    await syncOnce(ctx, 'claude');
    const modes: string[] = [];
    const watch = { onParse: (i: { mode: string }) => modes.push(i.mode) };

    appendLog(f, lines(msg('m2', 2, 6)));
    expect((await syncOnce(ctx, 'claude', watch)).writtenRows).toBe(1);

    // 동일 길이 수정 (prefix 변경)
    const txt = fs.readFileSync(f, 'utf8').replace('"output_tokens":5', '"output_tokens":9');
    fs.writeFileSync(f, txt);
    await syncOnce(ctx, 'claude', watch);

    // 축소
    fs.writeFileSync(f, lines(msg('m1', 1, 9)));
    await syncOnce(ctx, 'claude', watch);

    // 교체 (삭제 후 재생성 → 새 identity), 같은 내용 + append
    fs.rmSync(f);
    fs.writeFileSync(f, lines(msg('m1', 1, 9), msg('m3', 3, 1)));
    await syncOnce(ctx, 'claude', watch);

    // parser version 변경
    (await ctx.db.run("UPDATE sync_checkpoints SET parser_version = 99 WHERE offset_bytes IS NOT NULL AND provider = 'claude'"));
    appendLog(f, lines(msg('m4', 4, 1)));
    await syncOnce(ctx, 'claude', watch);

    expect(modes).toEqual(['append', 'replay', 'replay', 'replay', 'replay']);
    // 랭크 병합: m1 은 output 9 버전, m2·m3·m4 유지 (삭제된 줄의 이력도 보존)
    expect((await localRows(ctx, 'claude')).map((r) => r.output_unclassified)).toEqual([9, 6, 1, 1]);
  });
});

describe('로컬 동기화: 경로 안전', () => {
  it('틀린 stem·구조는 무시', async () => {
    writeLog(claudeRoot, 'projects/a/notes.txt', lines(msg('x', 1, 5)));
    writeLog(claudeRoot, 'other/a/s.jsonl', lines(msg('y', 1, 5)));
    const codexRoot = path.join(ctx.homeDir, '.codex');
    writeLog(codexRoot, 'sessions/2026/11/30/other-x.jsonl', lines(codexMeta('c1', '2026-11-30T01:00:00Z'), codexTokens('2026-11-30T01:00:01Z', { input: 5, cached: 0, output: 5, reasoning: 0 })));
    writeLog(codexRoot, 'sessions/2026/11/rollout-x.jsonl', lines(codexMeta('c2', '2026-11-30T01:00:00Z'), codexTokens('2026-11-30T01:00:01Z', { input: 5, cached: 0, output: 5, reasoning: 0 })));
    writeLog(codexRoot, 'archived_sessions/2026/11/30/rollout-y.jsonl', lines(codexMeta('c3', '2026-11-30T01:00:00Z'), codexTokens('2026-11-30T01:00:01Z', { input: 5, cached: 0, output: 5, reasoning: 0 })));
    expect((await syncOnce(ctx, 'claude')).state).toBe('empty');
    expect((await syncOnce(ctx, 'gpt')).state).toBe('empty');
  });

  it('root 아래 symlink/junction 과 경로 탈출은 따라가지 않는다', async () => {
    const outside = tempDir('aud-outside-');
    try {
      writeLog(outside, 'leak.jsonl', lines(msg('leak', 1, 1000)));
      writeLog(claudeRoot, 'projects/a/s.jsonl', lines(msg('m1', 1, 5)));
      fs.mkdirSync(path.join(claudeRoot, 'projects'), { recursive: true });
      fs.symlinkSync(outside, path.join(claudeRoot, 'projects', 'linked'), 'junction');
      let fileLinkCreated = false;
      try {
        fs.symlinkSync(path.join(outside, 'leak.jsonl'), path.join(claudeRoot, 'projects', 'a', 'file-link.jsonl'), 'file');
        fileLinkCreated = true;
      } catch {
        // Windows 에서 파일 심볼릭 링크는 권한이 필요할 수 있다 (junction 검증은 수행됨)
      }
      const r = await syncOnce(ctx, 'claude');
      expect(r.writtenRows).toBe(1);
      expect(await sum()).toBe(15);
      void fileLinkCreated;
    } finally {
      removeDir(outside);
    }
  });
});

describe('로컬 동기화: 실패 격리·rollback·상한', () => {
  it('한 제공사의 파일 중간 실패는 다른 제공사와 격리된다', async () => {
    writeLog(claudeRoot, 'projects/a/s.jsonl', lines(msg('m1', 1, 5)));
    writeLog(
      path.join(ctx.homeDir, '.codex'),
      'sessions/2026/11/30/rollout-c.jsonl',
      lines(codexMeta('cx', '2026-11-30T01:00:00Z'), codexTokens('2026-11-30T01:00:01Z', { input: 50, cached: 0, output: 50, reasoning: 0 })),
    );
    vi.spyOn(claudeParser, 'scan').mockRejectedValueOnce(new Error('synthetic parser failure'));
    const res = await runSync(ctx, {});
    const claude = res.results.find((r) => r.stream === 'claude_transcript');
    const codex = res.results.find((r) => r.stream === 'codex_rollout');
    expect(claude?.state).toBe('partial');
    expect(codex).toMatchObject({ state: 'ready', writtenRows: 1 });
    expect(res.status).toBe('partial');
    expect((await totalTokens(ctx, 'gpt'))).toBe(100);
    expect((await localRows(ctx, 'claude'))).toHaveLength(0);
    // 다음 sync 에서 정상 수집 (체크포인트가 전진하지 않았으므로)
    await syncOnce(ctx, 'claude');
    expect(await sum()).toBe(15);
  });

  it('commit 직전 의도적 실패 시 offset 과 데이터가 함께 rollback', async () => {
    const f = writeLog(claudeRoot, 'projects/a/s.jsonl', lines(msg('m1', 1, 5)));
    const r = await syncOnce(ctx, 'claude', {
      beforeCommit: () => {
        throw new Error('fault injection');
      },
    });
    expect(r.state).toBe('partial');
    expect((await localRows(ctx, 'claude'))).toHaveLength(0);
    expect((await fileCheckpoint(f))).toBeNull();
    const ok = await syncOnce(ctx, 'claude');
    expect(ok.writtenRows).toBe(1);
    expect((await fileCheckpoint(f))?.offsetBytes).toBe(fs.statSync(f).size);
  });

  it('root 없음은 LOG_ROOT_MISSING, 이전 성공이 있으면 stale 로 기존 행 보존', async () => {
    const custom = path.join(ctx.dir, 'custom-claude');
    applySettingsPatch(ctx.db, { localRoots: { claude: custom } }, 0);
    const missing = await syncOnce(ctx, 'claude');
    expect(missing).toMatchObject({ state: 'error', error: { code: 'LOG_ROOT_MISSING', retryable: false } });
    writeLog(custom, 'projects/a/s.jsonl', lines(msg('m1', 1, 5)));
    expect((await syncOnce(ctx, 'claude')).state).toBe('ready');
    removeDir(custom);
    const stale = await syncOnce(ctx, 'claude');
    expect(stale.state).toBe('stale');
    expect(await sum()).toBe(15);
  });

  it('권한 없음은 LOG_ACCESS_DENIED', async () => {
    fs.mkdirSync(claudeRoot, { recursive: true });
    const real = fs.promises.readdir;
    vi.spyOn(fs.promises, 'readdir').mockImplementation((async (p: fs.PathLike, o?: unknown) => {
      if (path.resolve(String(p)).toLowerCase() === fs.realpathSync.native(claudeRoot).toLowerCase())
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return real(p, o as never);
    }) as typeof fs.promises.readdir);
    const r = await syncOnce(ctx, 'claude');
    expect(r).toMatchObject({ state: 'error', error: { code: 'LOG_ACCESS_DENIED' } });
  });

  it('파일 수 상한·읽기 예산 초과는 LOCAL_SCAN_LIMIT 로 표시하고 다음 sync 에서 재개', async () => {
    for (const name of ['a', 'b', 'c']) writeLog(claudeRoot, `projects/p/${name}.jsonl`, lines(msg(`m-${name}`, 1, 5)));
    const r1 = await syncOnce(ctx, 'claude', { limits: { maxFiles: 2 } });
    expect(r1).toMatchObject({ state: 'partial', writtenRows: 2, error: { code: 'LOCAL_SCAN_LIMIT', retryable: true } });
    const r2 = await syncOnce(ctx, 'claude', { limits: { maxFiles: 2 } });
    expect(r2.writtenRows).toBe(1); // 남은 파일부터 재개
    expect((await localRows(ctx, 'claude'))).toHaveLength(3);

    // 읽기 예산: 파일 하나 크기보다 작으면 새 파일을 시작하지 않음
    writeLog(claudeRoot, 'projects/p/d.jsonl', lines(msg('m-d', 1, 5)));
    const size = fs.statSync(path.join(claudeRoot, 'projects', 'p', 'd.jsonl')).size;
    const r3 = await syncOnce(ctx, 'claude', { limits: { budgetBytes: size - 1 } });
    expect(r3).toMatchObject({ state: 'partial', writtenRows: 0 });
    const r4 = await syncOnce(ctx, 'claude');
    expect(r4).toMatchObject({ state: 'ready', writtenRows: 1 });
    expect((await localRows(ctx, 'claude'))).toHaveLength(4);
  });

  it('파일 크기 상한 초과 파일은 건너뛰고 부분 수집', async () => {
    writeLog(claudeRoot, 'projects/p/big.jsonl', lines(msg('big', 1, 5), msg('big2', 2, 5)));
    writeLog(claudeRoot, 'projects/p/small.jsonl', '');
    const r = await syncOnce(ctx, 'claude', { limits: { maxFileBytes: 100 } });
    expect(r).toMatchObject({ state: 'partial', error: { code: 'LOCAL_SCAN_LIMIT' } });
    expect((await localRows(ctx, 'claude'))).toHaveLength(0);
  });
});
