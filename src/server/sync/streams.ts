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
import { isLocalStreamImplemented } from '../adapters/local';
import { isOfficialStreamImplemented } from '../adapters/official';
import { effectiveLocalRoot, isDirectorySync } from '../adapters/local/scanner';
import type { AppContext } from '../context';
import { getAppSettings, getCheckpoint, type FullCheckpoint } from '../db/repository';
import { gcpDeveloperInputConfigured, localScopeKey, officialConfigured, officialScopeKey, type EnvConfig } from '../env';
import { ERROR_MESSAGES, publicError } from '../errors';
import { sha256Json } from '../hash';

// 스트림 카탈로그와 상태 해석. 구현되지 않은(이전 Phase 에 없는) 어댑터 스트림은 `not_configured` 이다.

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

function stateField(cp: FullCheckpoint | null, name: string): unknown {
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

export type ResolvedStream = { def: StreamDef; state: StreamState; status: SourceStatus };

/**
 * Live 모드의 스트림 상태 해석.
 * - 공식: 자격증명 + 계정 alias(GCP 는 프로젝트·모드) 설정 시 활성. 현재 scope 의 체크포인트·행만 사용
 * - 로컬: 사용자 지정 root 가 있거나, 자동 감지 root 가 존재하거나, 과거 동기화 이력이 있으면 활성
 *   (이력이 있으면 root 가 사라져도 기존 합계를 보존해 보여 준다)
 */
export function resolveLiveStreams(ctx: AppContext): ResolvedStream[] {
  const env = ctx.env();
  const configured = officialConfigured(env);
  const roots = getAppSettings(ctx.db).roots;
  return streamCatalog(env).map((def) => {
    const scopeKey = scopeKeyOf(def, env);
    const key = scopeKey
      ? { provider: def.provider, source: def.source, stream: def.stream, scopeKey, itemKey: streamItemKey(def) }
      : null;
    const cp = key && isImplemented(def) ? getCheckpoint(ctx.db, key) : null;
    let enabled = false;
    if (isImplemented(def) && scopeKey !== null) {
      if (def.source === 'official_api') enabled = configured[def.provider];
      else {
        const manual = roots[def.provider];
        enabled =
          manual !== null ||
          cp !== null ||
          isDirectorySync(effectiveLocalRoot(null, ctx.homeDir, def.provider, ctx.platform));
      }
    }
    const sourceState: SourceState = enabled ? stateFromCheckpoint(cp) : 'not_configured';
    const coverage =
      cp && cp.coverageStartUtc !== null && cp.coverageEndUtc !== null
        ? { startUtc: cp.coverageStartUtc, endUtc: cp.coverageEndUtc }
        : null;
    const asOf = def.source === 'official_api' ? (coverage?.endUtc ?? null) : (cp?.lastSuccessUtc ?? null);
    // 확정 워터마크: Anthropic 은 asOf 와 분리된 값(24h 정산 지연), 그 외는 coverage 종료
    const completeField = stateField(cp, 'completeUntilUtc');
    const completeUntil = typeof completeField === 'number' ? Math.min(completeField, coverage?.endUtc ?? completeField) : (coverage?.endUtc ?? null);
    const state: StreamState = {
      provider: def.provider,
      source: def.source,
      stream: def.stream,
      scopeKey: scopeKey ?? '',
      provides: def.provides,
      costKind: def.costKind,
      inputOnly: def.inputOnly,
      enabled,
      state: sourceState,
      coverageStartUtc: def.source === 'official_api' ? (coverage?.startUtc ?? null) : null,
      asOfUtc: asOf,
      completeUntilUtc: def.source === 'official_api' ? completeUntil : null,
      partial: cp?.status === 'partial',
    };
    const code = enabled && cp && cp.status !== 'ok' ? knownCode(cp.errorCode) : null;
    const status: SourceStatus = {
      provider: def.provider,
      source: def.source,
      stream: def.stream,
      state: sourceState,
      lastAttemptUtc: enabled ? (cp?.lastAttemptUtc ?? null) : null,
      lastSuccessUtc: enabled ? (cp?.lastSuccessUtc ?? null) : null,
      coverage,
      error: code ? publicError(code, { provider: def.provider, stream: def.stream }) : null,
    };
    return { def, state, status };
  });
}

/** 최신 연결 검증 결과 (수집 상태와 별도 요소) */
export function resolveProbeStatuses(ctx: AppContext, resolved: ResolvedStream[]): SourceStatus[] {
  const env = ctx.env();
  return resolved.map(({ def, status }) => {
    const scopeKey = scopeKeyOf(def, env);
    const cp =
      scopeKey && status.state !== 'not_configured'
        ? getCheckpoint(ctx.db, { provider: def.provider, source: def.source, stream: def.stream, scopeKey, itemKey: probeItemKey(def) })
        : null;
    const code = cp && cp.status !== 'ok' ? knownCode(cp.errorCode) : null;
    return {
      provider: def.provider,
      source: def.source,
      stream: def.stream,
      state:
        status.state === 'not_configured'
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
