import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrate, openDatabase, type DB } from '@/server/db/connection';
import {
  applySettingsPatch,
  getAppSettings,
  listQuotas,
  selectUsageRows,
  upsertUsageRows,
} from '@/server/db/repository';
import { officialScopeKey, readEnv } from '@/server/env';
import { sha256Json } from '@/server/hash';
import { dbRow, removeDir, tempDir, utc } from '../fixtures/factory';

let dir: string;
let file: string;
let db: DB;

beforeEach(() => {
  dir = tempDir('aud-sqlite-');
  file = path.join(dir, 'usage.db');
  db = openDatabase(file);
});

afterEach(() => {
  if (db.open) db.close();
  removeDir(dir);
});

function insertRaw(values: Record<string, unknown>): void {
  const row = { ...dbRow({ provider: 'claude', source: 'local_cli' }), ...values } as Record<string, unknown>;
  db.prepare(
    `INSERT INTO usage_buckets (id, provider, source, stream, scope_key, metric, model, bucket_start_utc,
      bucket_width_sec, token_coverage, input_uncached, input_cached, input_cache_write, output_visible,
      output_unclassified, reasoning, tokens_total, request_count, cost_usd_micros, session_key, observed_at_utc)
     VALUES (@id, @provider, @source, @stream, @scopeKey, @metric, @model, @bucketStartUtc, @bucketWidthSec,
      @tokenCoverage, @inputUncached, @inputCached, @inputCacheWrite, @outputVisible, @outputUnclassified,
      @reasoning, @tokensTotal, @requestCount, @costUsdMicros, @sessionKey, @observedAtUtc)`,
  ).run(row);
}

describe('migration 001', () => {
  it('두 번 실행(재시작 포함)해도 테이블과 설정 한 행이 유지된다', () => {
    migrate(db);
    db.close();
    db = openDatabase(file);
    migrate(db);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map(
      (t) => t.name,
    );
    expect(tables).toEqual(['app_settings', 'quota_configs', 'sync_checkpoints', 'usage_buckets']);
    expect(db.prepare('SELECT COUNT(*) AS n FROM app_settings').get()).toEqual({ n: 1 });
    expect(db.pragma('user_version', { simple: true })).toBe(1);
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('busy_timeout', { simple: true })).toBe(5000);
    const cols = (db.prepare('PRAGMA table_info(usage_buckets)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain('event_version');
  });

  it('generated date_kst 는 UTC 15:00 에서 KST 날짜가 바뀐다', () => {
    insertRaw({ id: 'c'.repeat(64), bucketStartUtc: utc('2026-11-29T14:59:59Z') });
    insertRaw({ id: 'd'.repeat(64), bucketStartUtc: utc('2026-11-29T15:00:00Z') });
    const rows = db.prepare('SELECT id, date_kst FROM usage_buckets ORDER BY bucket_start_utc').all();
    expect(rows).toEqual([
      { id: 'c'.repeat(64), date_kst: '2026-11-29' },
      { id: 'd'.repeat(64), date_kst: '2026-11-30' },
    ]);
  });
});

describe('usage_buckets 제약', () => {
  const cases: [string, Record<string, unknown>][] = [
    ['미등록 provider', { provider: 'mistral' }],
    ['미등록 source', { source: 'web_session' }],
    ['음수 토큰', { inputUncached: -1 }],
    ['음수 total', { tokensTotal: -5, inputUncached: null, inputCached: null, outputUnclassified: null }],
    ['id 길이 오류', { id: 'short' }],
    ['local_cli 비용 행', { metric: 'cost', tokensTotal: null, tokenCoverage: 'none', inputUncached: null, inputCached: null, outputUnclassified: null, requestCount: null, costUsdMicros: 100 }],
    ['비용 행에 요청 수', { source: 'official_api', stream: 'anthropic_cost', bucketWidthSec: 3600, sessionKey: null, metric: 'cost', tokensTotal: null, tokenCoverage: 'none', inputUncached: null, inputCached: null, outputUnclassified: null, requestCount: 3, costUsdMicros: 100 }],
    ['usage 행에 비용', { costUsdMicros: 100 }],
    ['total 이 세부 합보다 작음', { tokensTotal: 50 }],
    ['unclassified 와 visible 동시', { outputVisible: 10 }],
    ['local 이벤트 width 3600', { bucketWidthSec: 3600 }],
    ['공식 행에 session_key', { source: 'official_api', bucketWidthSec: 3600 }],
    ['토큰 없는데 coverage full', { tokensTotal: null, inputUncached: null, inputCached: null, outputUnclassified: null }],
  ];
  it.each(cases)('%s 는 거부된다', (_label, values) => {
    expect(() => insertRaw({ id: sha256Json([1, 'bad', _label]), ...values })).toThrow();
  });

  it('정상 공식 비용 행은 허용된다 (음수 조정 포함)', () => {
    expect(() =>
      insertRaw({
        id: sha256Json([1, 'ok-cost']),
        source: 'official_api',
        stream: 'openai_costs',
        bucketWidthSec: 86400,
        sessionKey: null,
        metric: 'cost',
        model: '__unattributed__',
        tokensTotal: null,
        tokenCoverage: 'none',
        inputUncached: null,
        inputCached: null,
        outputUnclassified: null,
        requestCount: null,
        costUsdMicros: -1,
      }),
    ).not.toThrow();
  });
});

describe('계정 scope 와 비용/usage 키 분리', () => {
  it('scope_key 는 alias 로부터 만들어지고, 같은 시각·모델이라도 scope·stream 이 다르면 별도 행', () => {
    const envA = readEnv({ OPENAI_ADMIN_KEY: 'sk-admin-synthetic-1', OPENAI_ACCOUNT_ALIAS: 'team-a' });
    const envA2 = readEnv({ OPENAI_ADMIN_KEY: 'sk-admin-synthetic-rotated', OPENAI_ACCOUNT_ALIAS: 'team-a' });
    const envB = readEnv({ OPENAI_ADMIN_KEY: 'sk-admin-synthetic-1', OPENAI_ACCOUNT_ALIAS: 'team-b' });
    const scopeA = officialScopeKey('gpt', envA) as string;
    const scopeB = officialScopeKey('gpt', envB) as string;
    expect(scopeA).toMatch(/^[0-9a-f]{64}$/);
    expect(officialScopeKey('gpt', envA2)).toBe(scopeA); // 키 교체: 같은 alias → 같은 scope
    expect(scopeB).not.toBe(scopeA);
    expect(officialScopeKey('gpt', readEnv({ OPENAI_ADMIN_KEY: 'sk-admin-x' }))).toBeNull(); // alias 없으면 미설정

    const start = utc('2026-11-26T00:00:00Z');
    const id = (scope: string, s: string, width: number) =>
      sha256Json([1, 'gpt', 'official_api', scope, s, start, width, 'gpt-x']);
    const common = { provider: 'gpt' as const, source: 'official_api' as const, bucketStartUtc: start, sessionKey: null, model: 'gpt-x' };
    upsertUsageRows(db, [
      dbRow({ ...common, id: id(scopeA, 'openai_completions', 3600), scopeKey: scopeA, stream: 'openai_completions', tokensTotal: 100 }),
      dbRow({ ...common, id: id(scopeB, 'openai_completions', 3600), scopeKey: scopeB, stream: 'openai_completions', tokensTotal: 100 }),
      dbRow({
        ...common,
        id: id(scopeA, 'openai_costs', 86400),
        scopeKey: scopeA,
        stream: 'openai_costs',
        bucketWidthSec: 86400,
        metric: 'cost',
        tokenCoverage: 'none',
        inputUncached: null,
        inputCached: null,
        outputUnclassified: null,
        tokensTotal: null,
        requestCount: null,
        costUsdMicros: 1_250_000,
      }),
    ]);
    const rows = selectUsageRows(db, { providers: ['gpt'], sources: ['official_api'], fromUtc: 0, toUtc: start + 1 });
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.id)).size).toBe(3);
    expect(rows.filter((r) => r.scopeKey === scopeA)).toHaveLength(2);
  });
});

describe('quota_configs / app_settings', () => {
  it('quota patch 는 하나라도 실패하면 전체 rollback 된다', () => {
    expect(() =>
      applySettingsPatch(
        db,
        {
          demoEnabled: true,
          localRoots: { claude: 'C:\\logs\\claude' },
          quotas: [
            { provider: 'claude', sourceScope: 'all', period: 'week', metric: 'tokens', limitValue: 1000 },
            // Gemini USD 목표는 DB CHECK 가 거부한다
            { provider: 'gemini', sourceScope: 'official_api', period: 'week', metric: 'usd', limitValue: 5_000_000 },
          ],
        },
        utc('2026-11-27T00:00:00Z'),
      ),
    ).toThrow();
    expect(listQuotas(db)).toEqual([]);
    expect(getAppSettings(db)).toEqual({ demoEnabled: false, roots: { claude: null, gpt: null, gemini: null } });
  });

  it('USD 목표는 official_api 범위만 허용된다 (all 범위 거부)', () => {
    expect(() =>
      applySettingsPatch(db, { quotas: [{ provider: 'gpt', sourceScope: 'all', period: 'day', metric: 'usd', limitValue: 1 }] }, 0),
    ).toThrow();
  });

  it('재시작 후에도 설정과 목표가 보존된다', () => {
    applySettingsPatch(
      db,
      {
        demoEnabled: true,
        localRoots: { gpt: 'D:\\codex-home' },
        quotas: [
          { provider: 'gpt', sourceScope: 'official_api', period: 'month', metric: 'usd', limitValue: 12_500_000 },
          { provider: 'gemini', sourceScope: 'local_cli', period: 'day', metric: 'tokens', limitValue: 5000 },
        ],
      },
      utc('2026-11-27T00:00:00Z'),
    );
    db.close();
    db = openDatabase(file);
    expect(getAppSettings(db)).toEqual({ demoEnabled: true, roots: { claude: null, gpt: 'D:\\codex-home', gemini: null } });
    expect(listQuotas(db)).toEqual([
      { provider: 'gemini', sourceScope: 'local_cli', period: 'day', metric: 'tokens', limit: 5000, updatedAtUtc: utc('2026-11-27T00:00:00Z') },
      { provider: 'gpt', sourceScope: 'official_api', period: 'month', metric: 'usd', limit: '12.500000', updatedAtUtc: utc('2026-11-27T00:00:00Z') },
    ]);
    // null 은 해당 목표 제거
    applySettingsPatch(db, { quotas: [{ provider: 'gemini', sourceScope: 'local_cli', period: 'day', metric: 'tokens', limitValue: null }] }, 1);
    expect(listQuotas(db)).toHaveLength(1);
  });
});

describe('upsert', () => {
  it('같은 ID upsert 는 기존 100 을 120 으로 교체한다 (합산 아님)', () => {
    const row = dbRow({ provider: 'claude', source: 'local_cli', tokensTotal: 100 });
    upsertUsageRows(db, [row]);
    upsertUsageRows(db, [{ ...row, tokensTotal: 120, inputUncached: 80 }]);
    const rows = selectUsageRows(db, { providers: ['claude'], sources: ['local_cli'], fromUtc: 0, toUtc: 2 ** 40 });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tokensTotal).toBe(120);
    expect(db.prepare('SELECT SUM(tokens_total) AS s FROM usage_buckets').get()).toEqual({ s: 120 });
  });
});
