import 'server-only';

import type { AggRow } from '@/domain/aggregate';
import type {
  LiveSource,
  NormalizedRow,
  Provider,
  QuotaMetric,
  QuotaPeriod,
  QuotaSetting,
  QuotaSourceScope,
  RowSource,
} from '@/domain/types';
import { microsToUsd, usdToMicros } from '@/domain/money';
import type { DB } from './connection';

// ---------------------------------------------------------------------------
// usage_buckets
// ---------------------------------------------------------------------------

type UsageDbRow = {
  id: string;
  provider: Provider;
  source: RowSource;
  stream: string;
  scope_key: string;
  metric: 'usage' | 'cost';
  model: string;
  bucket_start_utc: number;
  bucket_width_sec: 0 | 3600 | 86400;
  date_kst: string;
  token_coverage: NormalizedRow['tokenCoverage'];
  input_uncached: number | null;
  input_cached: number | null;
  input_cache_write: number | null;
  output_visible: number | null;
  output_unclassified: number | null;
  reasoning: number | null;
  tokens_total: number | null;
  request_count: number | null;
  cost_usd_micros: number | null;
  session_key: string | null;
  observed_at_utc: number;
};

export type StoredRow = AggRow & { dateKst: string; observedAtUtc: number };

function fromDb(r: UsageDbRow): StoredRow {
  return {
    id: r.id,
    provider: r.provider,
    source: r.source,
    stream: r.stream,
    scopeKey: r.scope_key,
    metric: r.metric,
    model: r.model,
    bucketStartUtc: r.bucket_start_utc,
    bucketWidthSec: r.bucket_width_sec,
    dateKst: r.date_kst,
    tokenCoverage: r.token_coverage,
    inputUncached: r.input_uncached,
    inputCached: r.input_cached,
    inputCacheWrite: r.input_cache_write,
    outputVisible: r.output_visible,
    outputUnclassified: r.output_unclassified,
    reasoning: r.reasoning,
    tokensTotal: r.tokens_total,
    requestCount: r.request_count,
    costUsdMicros: r.cost_usd_micros,
    sessionKey: r.session_key,
    observedAtUtc: r.observed_at_utc,
  };
}

const UPSERT_SQL = `
INSERT INTO usage_buckets (
  id, provider, source, stream, scope_key, metric, model, bucket_start_utc, bucket_width_sec,
  token_coverage, input_uncached, input_cached, input_cache_write, output_visible, output_unclassified,
  reasoning, tokens_total, request_count, cost_usd_micros, session_key, observed_at_utc, event_version
) VALUES (
  @id, @provider, @source, @stream, @scopeKey, @metric, @model, @bucketStartUtc, @bucketWidthSec,
  @tokenCoverage, @inputUncached, @inputCached, @inputCacheWrite, @outputVisible, @outputUnclassified,
  @reasoning, @tokensTotal, @requestCount, @costUsdMicros, @sessionKey, @observedAtUtc, @eventVersion
)
ON CONFLICT(id) DO UPDATE SET
  provider = excluded.provider, source = excluded.source, stream = excluded.stream,
  scope_key = excluded.scope_key, metric = excluded.metric, model = excluded.model,
  bucket_start_utc = excluded.bucket_start_utc, bucket_width_sec = excluded.bucket_width_sec,
  token_coverage = excluded.token_coverage, input_uncached = excluded.input_uncached,
  input_cached = excluded.input_cached, input_cache_write = excluded.input_cache_write,
  output_visible = excluded.output_visible, output_unclassified = excluded.output_unclassified,
  reasoning = excluded.reasoning, tokens_total = excluded.tokens_total,
  request_count = excluded.request_count, cost_usd_micros = excluded.cost_usd_micros,
  session_key = excluded.session_key, observed_at_utc = excluded.observed_at_utc,
  event_version = excluded.event_version`;

/** 같은 ID 는 값을 더하지 않고 교체한다(SPEC 2.1). 전체를 하나의 트랜잭션으로 반영한다. */
export function upsertUsageRows(db: DB, rows: readonly (NormalizedRow & { eventVersion?: string | null })[]): number {
  const stmt = db.prepare(UPSERT_SQL);
  const run = db.transaction((items: readonly (NormalizedRow & { eventVersion?: string | null })[]) => {
    for (const r of items) stmt.run({ ...r, eventVersion: r.eventVersion ?? null });
    return items.length;
  });
  return run(rows);
}

export type RowQuery = {
  providers: readonly Provider[];
  sources: readonly RowSource[];
  /** 이 시각 이상에서 시작하는 행 (UTC 일 비용 배분을 위해 호출자가 하루 앞당겨 전달) */
  fromUtc: number;
  /** 이 시각 미만에서 시작하는 행 */
  toUtc: number;
};

/** 기간과 겹칠 수 있는 행을 `bucket_start_utc DESC, id DESC` 로 조회한다. */
export function selectUsageRows(db: DB, q: RowQuery): StoredRow[] {
  if (q.providers.length === 0 || q.sources.length === 0) return [];
  const pPh = q.providers.map(() => '?').join(',');
  const sPh = q.sources.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT * FROM usage_buckets
        WHERE provider IN (${pPh}) AND source IN (${sPh})
          AND bucket_start_utc >= ? AND bucket_start_utc < ?
        ORDER BY bucket_start_utc DESC, id DESC`,
    )
    .all(...q.providers, ...q.sources, q.fromUtc, q.toUtc) as UsageDbRow[];
  return rows.map(fromDb);
}

// ---------------------------------------------------------------------------
// app_settings
// ---------------------------------------------------------------------------

export type AppSettingsRow = {
  demoEnabled: boolean;
  roots: Record<Provider, string | null>;
};

export function getAppSettings(db: DB): AppSettingsRow {
  const r = db.prepare('SELECT demo_enabled, claude_root, codex_root, gemini_root FROM app_settings WHERE id = 1').get() as
    | { demo_enabled: number; claude_root: string | null; codex_root: string | null; gemini_root: string | null }
    | undefined;
  if (!r) return { demoEnabled: false, roots: { claude: null, gpt: null, gemini: null } };
  return {
    demoEnabled: r.demo_enabled === 1,
    // 설정 키 gpt 는 app_settings.codex_root 에 매핑한다(SPEC 2.5)
    roots: { claude: r.claude_root, gpt: r.codex_root, gemini: r.gemini_root },
  };
}

const ROOT_COLUMN: Record<Provider, string> = { claude: 'claude_root', gpt: 'codex_root', gemini: 'gemini_root' };

// ---------------------------------------------------------------------------
// quota_configs
// ---------------------------------------------------------------------------

type QuotaDbRow = {
  provider: Provider;
  source_scope: QuotaSourceScope;
  period: QuotaPeriod;
  metric: QuotaMetric;
  limit_value: number;
  updated_at_utc: number;
};

export function listQuotas(db: DB): QuotaSetting[] {
  const rows = db
    .prepare('SELECT * FROM quota_configs ORDER BY provider, source_scope, period, metric')
    .all() as QuotaDbRow[];
  return rows.map((r) => ({
    provider: r.provider,
    sourceScope: r.source_scope,
    period: r.period,
    metric: r.metric,
    // USD 한도는 micros 정수로 저장하고 DTO 에서는 6자리 십진 문자열
    limit: r.metric === 'usd' ? microsToUsd(r.limit_value) : r.limit_value,
    updatedAtUtc: r.updated_at_utc,
  }));
}

/** 정확한 키로 한도를 조회 (토큰: 정수, USD: micros) */
export function getQuotaLimit(
  db: DB,
  provider: Provider,
  sourceScope: QuotaSourceScope,
  period: QuotaPeriod,
  metric: QuotaMetric,
): bigint | null {
  const r = db
    .prepare(
      'SELECT limit_value FROM quota_configs WHERE provider = ? AND source_scope = ? AND period = ? AND metric = ?',
    )
    .get(provider, sourceScope, period, metric) as { limit_value: number } | undefined;
  return r ? BigInt(r.limit_value) : null;
}

export type ValidatedQuotaPatch = {
  provider: Provider;
  sourceScope: QuotaSourceScope;
  period: QuotaPeriod;
  metric: QuotaMetric;
  /** 토큰 수 또는 USD micros. null 은 제거 */
  limitValue: number | null;
};

export type ValidatedSettingsPatch = {
  demoEnabled?: boolean;
  localRoots?: Partial<Record<Provider, string | null>>;
  quotas?: ValidatedQuotaPatch[];
};

/** USD 한도 문자열 → micros 안전 정수 */
export function usdLimitToMicros(usd: string): number {
  const micros = usdToMicros(usd);
  if (micros <= 0n || micros > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('usd limit out of range');
  return Number(micros);
}

/** 설정 patch 를 단일 트랜잭션으로 적용한다. 하나라도 실패하면 전체 롤백. */
export function applySettingsPatch(db: DB, patch: ValidatedSettingsPatch, nowUtc: number): void {
  const upsertQuota = db.prepare(
    `INSERT INTO quota_configs(provider, source_scope, period, metric, limit_value, updated_at_utc)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(provider, source_scope, period, metric)
     DO UPDATE SET limit_value = excluded.limit_value, updated_at_utc = excluded.updated_at_utc`,
  );
  const deleteQuota = db.prepare(
    'DELETE FROM quota_configs WHERE provider = ? AND source_scope = ? AND period = ? AND metric = ?',
  );
  db.transaction(() => {
    if (patch.demoEnabled !== undefined) {
      db.prepare('UPDATE app_settings SET demo_enabled = ? WHERE id = 1').run(patch.demoEnabled ? 1 : 0);
    }
    if (patch.localRoots) {
      for (const [provider, value] of Object.entries(patch.localRoots) as [Provider, string | null][]) {
        db.prepare(`UPDATE app_settings SET ${ROOT_COLUMN[provider]} = ? WHERE id = 1`).run(value);
      }
    }
    for (const q of patch.quotas ?? []) {
      if (q.limitValue === null) deleteQuota.run(q.provider, q.sourceScope, q.period, q.metric);
      else upsertQuota.run(q.provider, q.sourceScope, q.period, q.metric, q.limitValue, nowUtc);
    }
  }).immediate();
}

// ---------------------------------------------------------------------------
// sync_checkpoints (Phase 1 에서는 읽기만; Phase 2/3 수집기가 기록한다)
// ---------------------------------------------------------------------------

export type CheckpointRow = {
  provider: Provider;
  source: LiveSource;
  stream: string;
  scopeKey: string;
  itemKey: string;
  status: 'ok' | 'partial' | 'error';
  errorCode: string | null;
  lastAttemptUtc: number;
  lastSuccessUtc: number | null;
  coverageStartUtc: number | null;
  coverageEndUtc: number | null;
};

export function listCheckpoints(db: DB): CheckpointRow[] {
  const rows = db
    .prepare(
      `SELECT provider, source, stream, scope_key, item_key, status, error_code, last_attempt_utc,
              last_success_utc, coverage_start_utc, coverage_end_utc FROM sync_checkpoints`,
    )
    .all() as {
    provider: Provider;
    source: LiveSource;
    stream: string;
    scope_key: string;
    item_key: string;
    status: CheckpointRow['status'];
    error_code: string | null;
    last_attempt_utc: number;
    last_success_utc: number | null;
    coverage_start_utc: number | null;
    coverage_end_utc: number | null;
  }[];
  return rows.map((r) => ({
    provider: r.provider,
    source: r.source,
    stream: r.stream,
    scopeKey: r.scope_key,
    itemKey: r.item_key,
    status: r.status,
    errorCode: r.error_code,
    lastAttemptUtc: r.last_attempt_utc,
    lastSuccessUtc: r.last_success_utc,
    coverageStartUtc: r.coverage_start_utc,
    coverageEndUtc: r.coverage_end_utc,
  }));
}
