// SPEC.md 2.4 / 2.6 의 공용 타입. 클라이언트·서버 양쪽에서 import 가능한 순수 타입 모듈.

export const PROVIDERS = ['gemini', 'claude', 'gpt'] as const;
export type Provider = (typeof PROVIDERS)[number];

export const PERIODS = ['today', 'last7', 'month'] as const;
export type Period = (typeof PERIODS)[number];

export const SOURCE_FILTERS = ['all', 'official_api', 'local_cli'] as const;
export type SourceFilter = (typeof SOURCE_FILTERS)[number];

export type RowSource = 'official_api' | 'local_cli' | 'mock';
export type LiveSource = 'official_api' | 'local_cli';

export type QuotaPeriod = 'day' | 'week' | 'month';
export type QuotaMetric = 'tokens' | 'usd';

/** Unix 초 단위 반열린 구간 [startUtc, endUtc) */
export type Range = { startUtc: number; endUtc: number };

export type TokenCoverage = 'full' | 'input_only' | 'none';

export type OfficialStream =
  | 'openai_completions'
  | 'openai_costs'
  | 'anthropic_usage'
  | 'anthropic_cost'
  | 'google_vertex'
  | 'google_developer_requests'
  | 'google_developer_input';

export type LocalStream = 'claude_transcript' | 'codex_rollout' | 'gemini_chat' | 'antigravity_transcript';

/** usage_buckets 의 camelCase 표현 (생성열 dateKst 는 쓰기에서 제외) */
export type NormalizedRow = {
  id: string;
  provider: Provider;
  source: RowSource;
  stream: string;
  scopeKey: string;
  metric: 'usage' | 'cost';
  model: string;
  bucketStartUtc: number;
  bucketWidthSec: 0 | 3600 | 86400;
  tokenCoverage: TokenCoverage;
  inputUncached: number | null;
  inputCached: number | null;
  inputCacheWrite: number | null;
  outputVisible: number | null;
  outputUnclassified: number | null;
  reasoning: number | null;
  tokensTotal: number | null;
  requestCount: number | null;
  costUsdMicros: number | null;
  sessionKey: string | null;
  observedAtUtc: number;
};

export type Coverage = 'complete' | 'partial' | 'unavailable';
export type Value = { value: number | null; coverage: Coverage; asOfUtc: number | null };
export type CostBasis = 'reported_hourly' | 'estimated_utc_daily' | 'demo' | null;
export type Cost = {
  costUsd: string | null;
  coverage: Coverage;
  asOfUtc: number | null;
  basis: CostBasis;
  coveredProviders: Provider[];
};

export type Quota = {
  metric: QuotaMetric;
  period: QuotaPeriod;
  window: Range;
  asOfUtc: number | null;
  limit: number | string | null;
  used: number | string | null;
  remaining: number | string | null;
  usedPct: number | null;
  remainingPct: number | null;
  status: 'no_limit' | 'insufficient_data' | 'within_limit' | 'exceeded';
  costBasis: CostBasis;
};

export type Burn = {
  metric: QuotaMetric;
  status: 'no_limit' | 'insufficient_data' | 'on_track' | 'at_risk' | 'exceeded';
  window: Range;
  asOfUtc: number | null;
  perDay: number | string | null;
  projected: number | string | null;
  projectedPct: number | null;
  pace: number | null;
};

export type ErrorCode =
  | 'INVALID_INPUT'
  | 'PROVIDER_NOT_FOUND'
  | 'ORIGIN_FORBIDDEN'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'PAYLOAD_TOO_LARGE'
  | 'SYNC_IN_PROGRESS'
  | 'DB_BUSY'
  | 'DATA_RANGE_EXCEEDED'
  | 'INTERNAL'
  | 'UNAUTHORIZED'
  | 'LOGIN_RATE_LIMITED'
  | 'MODE_UNSUPPORTED'
  | 'SERVICE_UNAVAILABLE'
  | 'UPSTREAM_DATA_NOT_READY'
  | 'NOT_CONFIGURED'
  | 'INVALID_CREDENTIALS'
  | 'PERMISSION_DENIED'
  | 'API_VERSION_UNSUPPORTED'
  | 'METRIC_UNAVAILABLE'
  | 'RATE_LIMITED'
  | 'UPSTREAM_TIMEOUT'
  | 'UPSTREAM_UNAVAILABLE'
  | 'UPSTREAM_BAD_REQUEST'
  | 'UPSTREAM_SCHEMA'
  | 'UPSTREAM_LIMIT'
  | 'LOG_ROOT_MISSING'
  | 'LOG_ACCESS_DENIED'
  | 'INVALID_LOG_RECORD'
  | 'UNSUPPORTED_LOG_SCHEMA'
  | 'FILE_PENDING_TAIL'
  | 'FILE_CHANGED'
  | 'LOCAL_SCAN_LIMIT'
  | 'DUPLICATE_EVENT_CONFLICT'
  | 'COUNTER_DISCONTINUITY';

export type PublicError = {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  provider?: Provider;
  stream?: string;
  retryAfterSec?: number;
};

export type SourceState =
  | 'not_configured'
  | 'not_synced'
  | 'ready'
  | 'empty'
  | 'partial'
  | 'error'
  | 'stale'
  | 'disabled_demo';

export type SourceStatus = {
  provider: Provider;
  source: LiveSource;
  stream: string;
  state: SourceState;
  lastAttemptUtc: number | null;
  lastSuccessUtc: number | null;
  coverage: Range | null;
  error: PublicError | null;
};

export type SyncResult = SourceStatus & { writtenRows: number; skippedRecords: number };

export type SyncResponse = {
  status: 'ok' | 'partial' | 'failed' | 'skipped';
  startedAtUtc: number;
  finishedAtUtc: number;
  results: SyncResult[];
};

export type CountBreakdown = {
  inputTotal: Value;
  uncachedInput: Value;
  cachedInput: Value;
  cacheWriteInput: Value;
  visibleOutput: Value;
  unclassifiedOutput: Value;
  reasoning: Value;
  unclassifiedTokens: Value;
  cacheEfficiencyPct: number | null;
};

export type DayPoint = { dateKst: string; byProvider: Record<Provider, Value> };

export type Card = {
  provider: Provider;
  today: Value;
  week: Value;
  goals: Quota[];
  weeklyBurn: Burn[];
  connections: SourceStatus[];
};

export type DashboardFilter = { period: Period; source: SourceFilter; demo: boolean };

export type DashboardDto = {
  filter: DashboardFilter;
  timezone: 'Asia/Seoul';
  window: Range;
  quotaWindow: Range;
  generatedAtUtc: number;
  tokens: Value;
  cost: Cost;
  combinedRemaining: { percent: number | null; includedProviders: Provider[] };
  cards: Card[];
  history: DayPoint[];
};

export type ProviderRow = {
  id: string;
  source: RowSource;
  granularity: 'event' | 'hour' | 'utc_day';
  startUtc: number;
  model: string;
  metric: 'usage' | 'cost';
  tokens: number | null;
  costUsd: string | null;
  requests: number | null;
  sessionRef: string | null;
};

export type ModelShare = { model: string; tokens: Value; requests: Value; sharePct: number | null };

export type ProviderDto = {
  provider: Provider;
  filter: DashboardFilter;
  window: Range;
  tokens: Value;
  cost: Cost;
  goals: Quota[];
  weeklyBurn: Burn[];
  connections: SourceStatus[];
  models: ModelShare[];
  breakdown: CountBreakdown;
  hourly: { hourKst: number; tokens: Value }[];
  weekdays: { isoWeekday: number; tokens: Value }[];
  rows: ProviderRow[];
  nextCursor: string | null;
};

export type QuotaSourceScope = 'all' | 'official_api' | 'local_cli';

export type QuotaPatch = {
  provider: Provider;
  sourceScope: QuotaSourceScope;
  period: QuotaPeriod;
  metric: QuotaMetric;
  limit: number | string | null;
};

export type QuotaSetting = Omit<QuotaPatch, 'limit'> & { limit: number | string; updatedAtUtc: number };

export type AgentStatus = { lastPushAtUtc: number | null; lastCommittedScanUtc: number | null; health: 'ok' | 'delayed' | 'offline' };

export type SettingsDto = {
  /** V2: 실행 모드 */
  deploymentMode: 'local' | 'cloud';
  /** V2: PC 푸시 에이전트 상태 (Phase 5 전까지 null) */
  agent: AgentStatus | null;
  demoEnabled: boolean;
  /** Local 만 로컬 경로를 보여 준다. Cloud 는 null (로컬 위치 비노출) */
  localRoots: Record<Provider, { configured: string | null; effective: string; detected: boolean }> | null;
  officialConfigured: Record<Provider, boolean>;
  sourceStatuses: SourceStatus[];
  probeStatuses: SourceStatus[];
  quotas: QuotaSetting[];
};

export type ApiSuccess<T> = { ok: true; data: T };
export type ApiFailure = { ok: false; error: PublicError };
export type ApiResponse<T> = ApiSuccess<T> | ApiFailure;

/** 예약 모델 ID (SPEC 2.1) */
export const MODEL_UNKNOWN = '__unknown__';
export const MODEL_UNATTRIBUTED = '__unattributed__';

export const PROVIDER_LABELS: Record<Provider, string> = {
  gemini: 'Google Gemini',
  claude: 'Anthropic Claude',
  gpt: 'OpenAI GPT',
};

export function isProvider(value: unknown): value is Provider {
  return typeof value === 'string' && (PROVIDERS as readonly string[]).includes(value);
}
