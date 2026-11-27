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
import type { DB } from '../db/connection';
import { listCheckpoints, type CheckpointRow } from '../db/repository';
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

function stateFromCheckpoint(cp: CheckpointRow | undefined): SourceState {
  if (!cp) return 'not_synced';
  if (cp.status === 'ok') return 'ready';
  if (cp.status === 'partial') return 'partial';
  return cp.lastSuccessUtc !== null ? 'stale' : 'error';
}

export type ResolvedStream = { def: StreamDef; state: StreamState; status: SourceStatus };

/** Live 모드의 스트림 상태 해석 */
export function resolveLiveStreams(db: DB, env: EnvConfig): ResolvedStream[] {
  const configured = officialConfigured(env);
  const checkpoints = listCheckpoints(db);
  return streamCatalog(env).map((def) => {
    const scopeKey = scopeKeyOf(def, env);
    const enabled =
      isImplemented(def) && scopeKey !== null && (def.source === 'local_cli' || configured[def.provider]);
    const cp = enabled
      ? checkpoints.find(
          (c) =>
            c.provider === def.provider &&
            c.source === def.source &&
            c.stream === def.stream &&
            c.scopeKey === scopeKey &&
            c.itemKey === streamItemKey(def),
        )
      : undefined;
    const sourceState: SourceState = enabled ? stateFromCheckpoint(cp) : 'not_configured';
    const coverage =
      cp && cp.coverageStartUtc !== null && cp.coverageEndUtc !== null
        ? { startUtc: cp.coverageStartUtc, endUtc: cp.coverageEndUtc }
        : null;
    const asOf = def.source === 'official_api' ? (coverage?.endUtc ?? null) : (cp?.lastSuccessUtc ?? null);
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
      completeUntilUtc: def.source === 'official_api' ? (coverage?.endUtc ?? null) : null,
      partial: cp?.status === 'partial',
    };
    const status: SourceStatus = {
      provider: def.provider,
      source: def.source,
      stream: def.stream,
      state: sourceState,
      lastAttemptUtc: cp?.lastAttemptUtc ?? null,
      lastSuccessUtc: cp?.lastSuccessUtc ?? null,
      coverage,
      error:
        cp && cp.status !== 'ok' && cp.errorCode
          ? publicError(cp.errorCode in ERROR_MESSAGES ? (cp.errorCode as ErrorCode) : 'INTERNAL', {
              provider: def.provider,
              stream: def.stream,
            })
          : null,
    };
    return { def, state, status };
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
