import 'server-only';

import type { StreamState } from '@/domain/aggregate';
import type {
  ErrorCode,
  LiveSource,
  LocalStream,
  OfficialStream,
  Provider,
  SourceState,
  SourceStatus,
} from '@/domain/types';
import { isLocalStreamImplemented, parserForStream } from '../adapters/local';
import { discoveryStartExists, effectiveLocalRoot } from '../adapters/local/scanner';
import { isOfficialStreamImplemented } from '../adapters/official';
import type { AppContext } from '../context';
import type { Executor } from '../db/connection';
import { getAppSettings, type FullCheckpoint } from '../db/repository';
import { gcpDeveloperInputConfigured, localScopeKey, officialConfigured, officialScopeKey, type EnvConfig } from '../env';
import { ERROR_MESSAGES, publicError } from '../errors';
import { sha256Json } from '../hash';

// 스트림 카탈로그와 상태 해석 (SPEC 2.4/2.5 + SPEC_V2 2.1)

export type StreamDef = {
  provider: Provider;
  source: LiveSource;
  stream: OfficialStream | LocalStream;
  provides: StreamState['provides'];
  costKind: StreamState['costKind'];
  inputOnly: boolean;
};

const TOKENS_REQ = { tokens: true, cost: false, requests: true };
const COST = { tokens: false, cost: true, requests: false };

export function streamCatalog(env: EnvConfig): StreamDef[] {
  const defs: StreamDef[] = [
    { provider: 'gemini', source: 'official_api', stream: 'google_vertex', provides: TOKENS_REQ, costKind: null, inputOnly: false },
    { provider: 'claude', source: 'official_api', stream: 'anthropic_usage', provides: TOKENS_REQ, costKind: null, inputOnly: false },
    { provider: 'claude', source: 'official_api', stream: 'anthropic_cost', provides: COST, costKind: 'hourly', inputOnly: false },
    { provider: 'gpt', source: 'official_api', stream: 'openai_completions', provides: TOKENS_REQ, costKind: null, inputOnly: false },
    { provider: 'gpt', source: 'official_api', stream: 'openai_costs', provides: COST, costKind: 'utc_daily', inputOnly: false },
    { provider: 'gemini', source: 'local_cli', stream: 'gemini_chat', provides: TOKENS_REQ, costKind: null, inputOnly: false },
    { provider: 'gemini', source: 'local_cli', stream: 'antigravity_transcript', provides: TOKENS_REQ, costKind: null, inputOnly: false },
    { provider: 'claude', source: 'local_cli', stream: 'claude_transcript', provides: TOKENS_REQ, costKind: null, inputOnly: false },
    { provider: 'gpt', source: 'local_cli', stream: 'codex_rollout', provides: { tokens: true, cost: false, requests: false }, costKind: null, inputOnly: false },
  ];
  if (env.gcp.mode === 'developer') {
    // Google 은 GCP_MONITORING_MODE 한 가지만 사용한다.
    defs[0] = {
      provider: 'gemini',
      source: 'official_api',
      stream: 'google_developer_requests',
      provides: { tokens: false, cost: false, requests: true },
      costKind: null,
      inputOnly: false,
    };
    if (gcpDeveloperInputConfigured(env) === 'on') {
      defs.splice(1, 0, {
        provider: 'gemini',
        source: 'official_api',
        stream: 'google_developer_input',
        provides: { tokens: true, cost: false, requests: false },
        costKind: null,
        inputOnly: true,
      });
    }
  }
  return defs;
}

function isImplemented(def: StreamDef): boolean {
  return def.source === 'official_api'
    ? isOfficialStreamImplemented(def.provider, def.stream as OfficialStream)
    : isLocalStreamImplemented(def.stream as LocalStream);
}

function scopeKeyOf(def: StreamDef, env: EnvConfig): string | null {
  return def.source === 'official_api' ? officialScopeKey(def.provider, env) : localScopeKey(def.provider);
}

/** 스트림 단위 상태 체크포인트의 item_key (파일 단위 item 과 별도) */
export function streamItemKey(def: Pick<StreamDef, 'provider' | 'source' | 'stream'>): string {
  return sha256Json([1, 'stream', def.provider, def.source, def.stream]);
}

/** 연결 검증(probe) 체크포인트의 item_key — 수집 상태·watermark 와 별도 */
export function probeItemKey(def: Pick<StreamDef, 'provider' | 'source' | 'stream'>): string {
  return sha256Json([1, 'probe', def.provider, def.source, def.stream]);
}

function knownCode(code: string | null): ErrorCode | null {
  return code !== null && code in ERROR_MESSAGES ? (code as ErrorCode) : null;
}

export function stateField(cp: FullCheckpoint | null, name: string): unknown {
  if (!cp) return undefined;
  try {
    return (JSON.parse(cp.stateJson) as Record<string, unknown>)[name];
  } catch {
    return undefined;
  }
}

function stateFromCheckpoint(cp: FullCheckpoint | null): SourceState {
  if (!cp) return 'not_synced';
  if (cp.status === 'ok') return stateField(cp, 'rowCount') === 0 ? 'empty' : 'ready';
  if (cp.status === 'partial') return 'partial';
  return cp.lastSuccessUtc !== null ? 'stale' : 'error';
}

/** 로컬 스트림의 활성화 근거: 대상 파일 발견 이력 또는 적재 행 (root 존재만으로 만든 0행·0파일 성공은 제외) */
function localEvidence(cp: FullCheckpoint | null): boolean {
  if (!cp) return false;
  const rowCount = stateField(cp, 'rowCount');
  const files = stateField(cp, 'files');
  return stateField(cp, 'everActive') === true || (typeof rowCount === 'number' && rowCount > 0) || (typeof files === 'number' && files > 0);
}

export type ResolvedStream = { def: StreamDef; state: StreamState; status: SourceStatus; probe: FullCheckpoint | null };

/** 상태 해석에 필요한 스트림·probe 체크포인트를 한 번의 쿼리로 읽는다 */
async function loadStreamCheckpoints(ex: Executor, keys: readonly string[]): Promise<Map<string, FullCheckpoint>> {
  const rows = await ex.all(
    'SELECT * FROM sync_checkpoints WHERE item_key IN (SELECT value FROM json_each(?))',
    [JSON.stringify(keys)],
  );
  const out = new Map<string, FullCheckpoint>();
  for (const r of rows) {
    out.set(`${r.provider}|${r.source}|${r.stream}|${r.scope_key}|${r.item_key}`, {
      provider: r.provider as Provider,
      source: r.source as LiveSource,
      stream: String(r.stream),
      scopeKey: String(r.scope_key),
      itemKey: String(r.item_key),
      status: r.status as FullCheckpoint['status'],
      errorCode: r.error_code === null ? null : String(r.error_code),
      lastAttemptUtc: Number(r.last_attempt_utc),
      lastSuccessUtc: r.last_success_utc === null ? null : Number(r.last_success_utc),
      coverageStartUtc: r.coverage_start_utc === null ? null : Number(r.coverage_start_utc),
      coverageEndUtc: r.coverage_end_utc === null ? null : Number(r.coverage_end_utc),
      fileIdentity: null,
      offsetBytes: null,
      fileSizeBytes: null,
      mtimeNs: null,
      prefixSha256: null,
      parserVersion: null,
      stateJson: String(r.state_json),
    });
  }
  return out;
}

const cpKey = (def: StreamDef, scopeKey: string, itemKey: string) => `${def.provider}|${def.source}|${def.stream}|${scopeKey}|${itemKey}`;

/**
 * Live 모드의 스트림 상태 해석 (열린 read snapshot 에서 호출).
 * - 공식: 자격증명 + 계정 alias(GCP 는 프로젝트·모드) 설정 시 활성. 현재 scope 의 체크포인트·행만 사용
 * - 로컬: 스트림별 증거(대상 파일 발견·적재 이력)로 활성. 발견 전에는 not_synced 로 표시할 수 있어도 집계 분모에서 제외
 * - Cloud: 로컬 파일을 스캔하지 않는다 (PC 에이전트 상태는 Phase 5)
 */
export async function resolveLiveStreams(ctx: AppContext, ex: Executor = ctx.db): Promise<ResolvedStream[]> {
  const env = ctx.env();
  const cloud = env.deployment.mode === 'cloud';
  const configured = officialConfigured(env);
  const roots = (await getAppSettings(ex)).roots;
  const catalog = streamCatalog(env);
  const keys = catalog.flatMap((d) => [streamItemKey(d), probeItemKey(d)]);
  const cps = await loadStreamCheckpoints(ex, keys);
  return catalog.map((def) => {
    const scopeKey = scopeKeyOf(def, env);
    const cp = scopeKey && isImplemented(def) ? (cps.get(cpKey(def, scopeKey, streamItemKey(def))) ?? null) : null;
    let enabled = false;
    let shown: SourceState = 'not_configured';
    if (isImplemented(def) && scopeKey !== null) {
      if (def.source === 'official_api') {
        enabled = configured[def.provider];
        shown = enabled ? stateFromCheckpoint(cp) : 'not_configured';
      } else if (!cloud) {
        const evidence = localEvidence(cp);
        const denied = cp?.status === 'error' && cp.errorCode === 'LOG_ACCESS_DENIED';
        enabled = evidence || denied; // 접근 불가는 미사용으로 숨기지 않는다
        if (enabled) shown = stateFromCheckpoint(cp);
        else if (cp?.status === 'error') shown = 'error'; // 사용자 지정 root 부재 등
        else if (cp) shown = 'not_configured'; // 정상 탐색 결과 0개 → 미사용
        else {
          const parser = parserForStream(def.stream as LocalStream);
          const root = effectiveLocalRoot(roots[def.provider], ctx.homeDir, def.provider, ctx.platform);
          shown = discoveryStartExists(root, parser) ? 'not_synced' : 'not_configured';
        }
      }
    }
    const coverage =
      cp && cp.coverageStartUtc !== null && cp.coverageEndUtc !== null
        ? { startUtc: cp.coverageStartUtc, endUtc: cp.coverageEndUtc }
        : null;
    const asOf = def.source === 'official_api' ? (coverage?.endUtc ?? null) : (cp?.lastSuccessUtc ?? null);
    // 확정 워터마크: Anthropic 은 asOf 와 분리된 값(24h 정산 지연), 그 외는 coverage 종료
    const completeField = stateField(cp, 'completeUntilUtc');
    const completeUntil =
      typeof completeField === 'number' ? Math.min(completeField, coverage?.endUtc ?? completeField) : (coverage?.endUtc ?? null);
    const state: StreamState = {
      provider: def.provider,
      source: def.source,
      stream: def.stream,
      scopeKey: scopeKey ?? '',
      provides: def.provides,
      costKind: def.costKind,
      inputOnly: def.inputOnly,
      enabled,
      state: enabled ? shown : 'not_configured',
      coverageStartUtc: def.source === 'official_api' ? (coverage?.startUtc ?? null) : null,
      asOfUtc: asOf,
      completeUntilUtc: def.source === 'official_api' ? completeUntil : null,
      partial: cp?.status === 'partial',
    };
    const visible = shown !== 'not_configured' && shown !== 'not_synced';
    const code = visible && cp && cp.status !== 'ok' ? knownCode(cp.errorCode) : null;
    const status: SourceStatus = {
      provider: def.provider,
      source: def.source,
      stream: def.stream,
      state: shown,
      lastAttemptUtc: visible ? (cp?.lastAttemptUtc ?? null) : null,
      lastSuccessUtc: visible ? (cp?.lastSuccessUtc ?? null) : null,
      coverage,
      error: code ? publicError(code, { provider: def.provider, stream: def.stream }) : null,
    };
    return { def, state, status, probe: scopeKey ? (cps.get(cpKey(def, scopeKey, probeItemKey(def))) ?? null) : null };
  });
}

/** 최신 연결 검증 결과 (수집 상태와 별도 요소) */
export function resolveProbeStatuses(resolved: ResolvedStream[]): SourceStatus[] {
  return resolved.map(({ def, status, probe: cp }) => {
    const code = cp && cp.status !== 'ok' ? knownCode(cp.errorCode) : null;
    const notConfigured = status.state === 'not_configured' && !cp;
    return {
      provider: def.provider,
      source: def.source,
      stream: def.stream,
      state: notConfigured
        ? 'not_configured'
        : !cp
          ? 'not_synced'
          : cp.status !== 'ok'
            ? 'error'
            : stateField(cp, 'result') === 'empty'
              ? 'empty'
              : 'ready',
      lastAttemptUtc: cp?.lastAttemptUtc ?? null,
      lastSuccessUtc: cp?.lastSuccessUtc ?? null,
      coverage: null,
      error: code ? publicError(code, { provider: def.provider, stream: def.stream }) : null,
    };
  });
}

/** Demo 모드에서 연결 상태는 모두 disabled_demo 로 보고한다. */
export function demoStatuses(env: EnvConfig): SourceStatus[] {
  return streamCatalog(env).map((def) => ({
    provider: def.provider,
    source: def.source,
    stream: def.stream,
    state: 'disabled_demo' as const,
    lastAttemptUtc: null,
    lastSuccessUtc: null,
    coverage: null,
    error: null,
  }));
}
