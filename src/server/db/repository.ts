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
import type { Executor, Row } from './connection';

// 비동기 repository (docs/SPEC_V2.md 2.2): 모든 함수는 열린 executor(클라이언트 또는 트랜잭션)를 받는다.
// 행 루프마다 원격 execute 를 하지 않도록 200행 단위 JSON 파라미터의 set-based SQL 을 사용한다.

export const SET_BATCH = 200;

const num = (v: unknown): number => v as number;
const numOrNull = (v: unknown): number | null => (v === null ? null : (v as number));
const strOrNull = (v: unknown): string | null => (v === null ? null : String(v));

// ---------------------------------------------------------------------------
// usage_buckets
// ---------------------------------------------------------------------------

export type StoredRow = AggRow & { dateKst: string; observedAtUtc: number };

function fromDb(r: Row): StoredRow {
  return {
    id: String(r.id),
    provider: r.provider as Provider,
    source: r.source as RowSource,
    stream: String(r.stream),
    scopeKey: String(r.scope_key),
    metric: r.metric as 'usage' | 'cost',
    model: String(r.model),
    bucketStartUtc: num(r.bucket_start_utc),
    bucketWidthSec: num(r.bucket_width_sec) as 0 | 3600 | 86400,
    dateKst: String(r.date_kst),
    tokenCoverage: r.token_coverage as NormalizedRow['tokenCoverage'],
    inputUncached: numOrNull(r.input_uncached),
    inputCached: numOrNull(r.input_cached),
    inputCacheWrite: numOrNull(r.input_cache_write),
    outputVisible: numOrNull(r.output_visible),
    outputUnclassified: numOrNull(r.output_unclassified),
    reasoning: numOrNull(r.reasoning),
    tokensTotal: numOrNull(r.tokens_total),
    requestCount: numOrNull(r.request_count),
    costUsdMicros: numOrNull(r.cost_usd_micros),
    sessionKey: strOrNull(r.session_key),
    observedAtUtc: num(r.observed_at_utc),
  };
}

export type WritableRow = NormalizedRow & { eventVersion?: string | null };

const COLS = [
  ['id', 'id'],
  ['provider', 'provider'],
  ['source', 'source'],
  ['stream', 'stream'],
  ['scope_key', 'scopeKey'],
  ['metric', 'metric'],
  ['model', 'model'],
  ['bucket_start_utc', 'bucketStartUtc'],
  ['bucket_width_sec', 'bucketWidthSec'],
  ['token_coverage', 'tokenCoverage'],
  ['input_uncached', 'inputUncached'],
  ['input_cached', 'inputCached'],
  ['input_cache_write', 'inputCacheWrite'],
  ['output_visible', 'outputVisible'],
  ['output_unclassified', 'outputUnclassified'],
  ['reasoning', 'reasoning'],
  ['tokens_total', 'tokensTotal'],
  ['request_count', 'requestCount'],
  ['cost_usd_micros', 'costUsdMicros'],
  ['session_key', 'sessionKey'],
  ['observed_at_utc', 'observedAtUtc'],
  ['event_version', 'eventVersion'],
] as const;

/** JSON 객체 식(jsonExpr)에서 명시 열만 json_extract 로 복사하는 INSERT…SELECT (생성열 date_kst 제외) */
export function usageInsertSelect(jsonExpr: string, fromClause: string): string {
  return `INSERT INTO usage_buckets (${COLS.map((c) => c[0]).join(', ')})
SELECT ${COLS.map((c) => `json_extract(${jsonExpr}, '$.${c[1]}')`).join(', ')}
  FROM ${fromClause}`;
}

/** JSON 배열 파라미터를 json_each 로 펼쳐 명시 열만 복사하는 upsert (생성열 date_kst 제외) */
export const UPSERT_FROM_JSON_SQL = `
${usageInsertSelect('value', 'json_each(?) WHERE true')}
ON CONFLICT(id) DO UPDATE SET
  ${COLS.filter((c) => c[0] !== 'id')
    .map((c) => `${c[0]} = excluded.${c[0]}`)
    .join(', ')}`;

function toJsonRow(r: WritableRow): Record<string, unknown> {
  return { ...r, eventVersion: r.eventVersion ?? null };
}

/** 같은 ID 는 값을 더하지 않고 교체한다(SPEC 2.1). 호출자가 연 트랜잭션 안에서 실행한다. */
export async function upsertUsageRows(ex: Executor, rows: readonly WritableRow[]): Promise<number> {
  for (let i = 0; i < rows.length; i += SET_BATCH) {
    const chunk = rows.slice(i, i + SET_BATCH).map(toJsonRow);
    await ex.run(UPSERT_FROM_JSON_SQL, [JSON.stringify(chunk)]);
  }
  return rows.length;
}

export type RowQuery = {
  providers: readonly Provider[];
  sources: readonly RowSource[];
  fromUtc: number;
  toUtc: number;
};

/** 기간과 겹칠 수 있는 행을 `bucket_start_utc DESC, id DESC` 로 조회한다. */
export async function selectUsageRows(ex: Executor, q: RowQuery): Promise<StoredRow[]> {
  if (q.providers.length === 0 || q.sources.length === 0) return [];
  const pPh = q.providers.map(() => '?').join(',');
  const sPh = q.sources.map(() => '?').join(',');
  const rows = await ex.all(
    `SELECT * FROM usage_buckets
      WHERE provider IN (${pPh}) AND source IN (${sPh})
        AND bucket_start_utc >= ? AND bucket_start_utc < ?
      ORDER BY bucket_start_utc DESC, id DESC`,
    [...q.providers, ...q.sources, q.fromUtc, q.toUtc],
  );
  return rows.map(fromDb);
}

/** 로컬 병합용: 최대 200개 ID 를 json_each 로 한 번에 조회 */
export async function selectRowsByIds(
  ex: Executor,
  ids: readonly string[],
): Promise<Map<string, NormalizedRow & { eventVersion: string | null }>> {
  const out = new Map<string, NormalizedRow & { eventVersion: string | null }>();
  for (let i = 0; i < ids.length; i += SET_BATCH) {
    const rows = await ex.all('SELECT * FROM usage_buckets WHERE id IN (SELECT value FROM json_each(?))', [
      JSON.stringify(ids.slice(i, i + SET_BATCH)),
    ]);
    for (const r of rows) {
      const { dateKst: _d, ...rest } = fromDb(r);
      void _d;
      out.set(rest.id, { ...rest, eventVersion: strOrNull(r.event_version) });
    }
  }
  return out;
}

/** Codex 동일 세션 정상 replay: 해당 세션의 기존 로컬 행 전체 삭제 */
export async function deleteLocalSessionRows(ex: Executor, provider: Provider, stream: string, sessionKey: string): Promise<number> {
  return (
    await ex.run("DELETE FROM usage_buckets WHERE provider = ? AND source = 'local_cli' AND stream = ? AND session_key = ?", [
      provider,
      stream,
      sessionKey,
    ])
  ).changes;
}

export async function countStreamRows(
  ex: Executor,
  provider: Provider,
  source: RowSource,
  stream: string,
  scopeKey: string,
): Promise<number> {
  const r = await ex.get(
    'SELECT COUNT(*) AS n FROM usage_buckets WHERE provider = ? AND source = ? AND stream = ? AND scope_key = ?',
    [provider, source, stream, scopeKey],
  );
  return num(r?.n ?? 0);
}

// ---------------------------------------------------------------------------
// app_settings
// ---------------------------------------------------------------------------

export type AppSettingsRow = {
  demoEnabled: boolean;
  roots: Record<Provider, string | null>;
};

export async function getAppSettings(ex: Executor): Promise<AppSettingsRow> {
  const r = await ex.get('SELECT demo_enabled, claude_root, codex_root, gemini_root FROM app_settings WHERE id = 1');
  if (!r) return { demoEnabled: false, roots: { claude: null, gpt: null, gemini: null } };
  return {
    demoEnabled: r.demo_enabled === 1,
    // 설정 키 gpt 는 app_settings.codex_root 에 매핑한다(SPEC 2.5)
    roots: { claude: strOrNull(r.claude_root), gpt: strOrNull(r.codex_root), gemini: strOrNull(r.gemini_root) },
  };
}

const ROOT_COLUMN: Record<Provider, string> = { claude: 'claude_root', gpt: 'codex_root', gemini: 'gemini_root' };

// ---------------------------------------------------------------------------
// quota_configs
// ---------------------------------------------------------------------------

export async function listQuotas(ex: Executor): Promise<QuotaSetting[]> {
  const rows = await ex.all('SELECT * FROM quota_configs ORDER BY provider, source_scope, period, metric');
  return rows.map((r) => ({
    provider: r.provider as Provider,
    sourceScope: r.source_scope as QuotaSourceScope,
    period: r.period as QuotaPeriod,
    metric: r.metric as QuotaMetric,
    // USD 한도는 micros 정수로 저장하고 DTO 에서는 6자리 십진 문자열
    limit: r.metric === 'usd' ? microsToUsd(num(r.limit_value)) : num(r.limit_value),
    updatedAtUtc: num(r.updated_at_utc),
  }));
}

export type QuotaKey = { provider: Provider; sourceScope: QuotaSourceScope; period: QuotaPeriod; metric: QuotaMetric };

/** 모든 한도를 한 번에 읽어 정확한 키 조회용 맵으로 (토큰: 정수, USD: micros) */
export async function loadQuotaLimits(ex: Executor): Promise<Map<string, bigint>> {
  const rows = await ex.all('SELECT provider, source_scope, period, metric, limit_value FROM quota_configs');
  return new Map(rows.map((r) => [`${r.provider}|${r.source_scope}|${r.period}|${r.metric}`, BigInt(num(r.limit_value))]));
}

export function quotaMapKey(k: QuotaKey): string {
  return `${k.provider}|${k.sourceScope}|${k.period}|${k.metric}`;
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

/** 설정 patch 를 열린 write 트랜잭션 안에서 적용한다. 하나라도 실패하면 호출자의 tx 전체 롤백. */
export async function applySettingsPatch(ex: Executor, patch: ValidatedSettingsPatch, nowUtc: number): Promise<void> {
  if (patch.demoEnabled !== undefined) {
    await ex.run('UPDATE app_settings SET demo_enabled = ? WHERE id = 1', [patch.demoEnabled ? 1 : 0]);
  }
  if (patch.localRoots) {
    for (const [provider, value] of Object.entries(patch.localRoots) as [Provider, string | null][]) {
      await ex.run(`UPDATE app_settings SET ${ROOT_COLUMN[provider]} = ? WHERE id = 1`, [value]);
    }
  }
  for (const q of patch.quotas ?? []) {
    if (q.limitValue === null) {
      await ex.run('DELETE FROM quota_configs WHERE provider = ? AND source_scope = ? AND period = ? AND metric = ?', [
        q.provider,
        q.sourceScope,
        q.period,
        q.metric,
      ]);
    } else {
      await ex.run(
        `INSERT INTO quota_configs(provider, source_scope, period, metric, limit_value, updated_at_utc)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider, source_scope, period, metric)
         DO UPDATE SET limit_value = excluded.limit_value, updated_at_utc = excluded.updated_at_utc`,
        [q.provider, q.sourceScope, q.period, q.metric, q.limitValue, nowUtc],
      );
    }
  }
}

// ---------------------------------------------------------------------------
// sync_checkpoints
// ---------------------------------------------------------------------------

export type CheckpointKey = {
  provider: Provider;
  source: LiveSource;
  stream: string;
  scopeKey: string;
  itemKey: string;
};

export type FullCheckpoint = CheckpointKey & {
  status: 'ok' | 'partial' | 'error';
  errorCode: string | null;
  lastAttemptUtc: number;
  lastSuccessUtc: number | null;
  coverageStartUtc: number | null;
  coverageEndUtc: number | null;
  fileIdentity: string | null;
  offsetBytes: number | null;
  fileSizeBytes: number | null;
  mtimeNs: string | null;
  prefixSha256: string | null;
  parserVersion: number | null;
  stateJson: string;
};

function cpFromRow(r: Row): FullCheckpoint {
  return {
    provider: r.provider as Provider,
    source: r.source as LiveSource,
    stream: String(r.stream),
    scopeKey: String(r.scope_key),
    itemKey: String(r.item_key),
    status: r.status as FullCheckpoint['status'],
    errorCode: strOrNull(r.error_code),
    lastAttemptUtc: num(r.last_attempt_utc),
    lastSuccessUtc: numOrNull(r.last_success_utc),
    coverageStartUtc: numOrNull(r.coverage_start_utc),
    coverageEndUtc: numOrNull(r.coverage_end_utc),
    fileIdentity: strOrNull(r.file_identity),
    offsetBytes: numOrNull(r.offset_bytes),
    fileSizeBytes: numOrNull(r.file_size_bytes),
    mtimeNs: strOrNull(r.mtime_ns),
    prefixSha256: strOrNull(r.prefix_sha256),
    parserVersion: numOrNull(r.parser_version),
    stateJson: String(r.state_json),
  };
}

export async function getCheckpoint(ex: Executor, key: CheckpointKey): Promise<FullCheckpoint | null> {
  const r = await ex.get(
    `SELECT * FROM sync_checkpoints
      WHERE provider = ? AND source = ? AND stream = ? AND scope_key = ? AND item_key = ?`,
    [key.provider, key.source, key.stream, key.scopeKey, key.itemKey],
  );
  return r ? cpFromRow(r) : null;
}

/** 여러 item_key 를 한 번에 조회 (같은 provider/source/stream/scope) */
export async function getCheckpoints(
  ex: Executor,
  base: Omit<CheckpointKey, 'itemKey'>,
  itemKeys: readonly string[],
): Promise<Map<string, FullCheckpoint>> {
  const out = new Map<string, FullCheckpoint>();
  for (let i = 0; i < itemKeys.length; i += SET_BATCH) {
    const rows = await ex.all(
      `SELECT * FROM sync_checkpoints
        WHERE provider = ? AND source = ? AND stream = ? AND scope_key = ?
          AND item_key IN (SELECT value FROM json_each(?))`,
      [base.provider, base.source, base.stream, base.scopeKey, JSON.stringify(itemKeys.slice(i, i + SET_BATCH))],
    );
    for (const r of rows) out.set(String(r.item_key), cpFromRow(r));
  }
  return out;
}

export async function upsertCheckpoint(ex: Executor, c: FullCheckpoint): Promise<void> {
  await ex.run(
    `INSERT INTO sync_checkpoints (provider, source, stream, scope_key, item_key, status, error_code,
       last_attempt_utc, last_success_utc, coverage_start_utc, coverage_end_utc, file_identity, offset_bytes,
       file_size_bytes, mtime_ns, prefix_sha256, parser_version, state_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(provider, source, stream, scope_key, item_key) DO UPDATE SET
       status = excluded.status, error_code = excluded.error_code, last_attempt_utc = excluded.last_attempt_utc,
       last_success_utc = excluded.last_success_utc, coverage_start_utc = excluded.coverage_start_utc,
       coverage_end_utc = excluded.coverage_end_utc, file_identity = excluded.file_identity,
       offset_bytes = excluded.offset_bytes, file_size_bytes = excluded.file_size_bytes, mtime_ns = excluded.mtime_ns,
       prefix_sha256 = excluded.prefix_sha256, parser_version = excluded.parser_version, state_json = excluded.state_json`,
    [
      c.provider,
      c.source,
      c.stream,
      c.scopeKey,
      c.itemKey,
      c.status,
      c.errorCode,
      c.lastAttemptUtc,
      c.lastSuccessUtc,
      c.coverageStartUtc,
      c.coverageEndUtc,
      c.fileIdentity,
      c.offsetBytes,
      c.fileSizeBytes,
      c.mtimeNs,
      c.prefixSha256,
      c.parserVersion,
      c.stateJson,
    ],
  );
}

/** 스트림의 파일 체크포인트 중 부분 수집 상태로 남은 첫 항목의 오류 코드 (없으면 undefined) */
export async function firstPartialItemCode(
  ex: Executor,
  key: Omit<CheckpointKey, 'itemKey'>,
  excludeItemKey: string,
): Promise<string | null | undefined> {
  const r = await ex.get(
    `SELECT error_code FROM sync_checkpoints
      WHERE provider = ? AND source = ? AND stream = ? AND scope_key = ? AND item_key <> ? AND status = 'partial'
      LIMIT 1`,
    [key.provider, key.source, key.stream, key.scopeKey, excludeItemKey],
  );
  return r === undefined ? undefined : strOrNull(r.error_code);
}
