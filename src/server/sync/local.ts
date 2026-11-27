import 'server-only';

import { createHash } from 'node:crypto';
import type { ErrorCode, LocalStream, Provider, SyncResult } from '@/domain/types';
import { parserFor, type FileCheckpoint, type LocalParser, type LocalParserState } from '../adapters/local';
import { codexSessionIdOf } from '../adapters/local/codex';
import {
  addWarning,
  hashParts,
  mergeCandidate,
  mergeWarnings,
  parseEventVersion,
  type LocalRow,
  type WarningCounts,
} from '../adapters/local/common';
import { asAsync } from '../adapters/local/jsonl';
import {
  DEFAULT_SCAN_LIMITS,
  checkRoot,
  discoverFiles,
  effectiveLocalRoot,
  hashPrefix,
  openRegularFile,
  parseHeadRecord,
  readHeadLine,
  readRange,
  sameSnapshot,
  snapshotOf,
  type DiscoveredFile,
  type ScanLimits,
} from '../adapters/local/scanner';
import type { AppContext } from '../context';
import type { DB } from '../db/connection';
import {
  deleteLocalSessionRows,
  firstPartialItemCode,
  getAppSettings,
  getCheckpoint,
  selectRowsByIds,
  upsertCheckpoint,
  upsertUsageRows,
  type CheckpointKey,
  type FullCheckpoint,
} from '../db/repository';
import { localScopeKey } from '../env';
import { ERROR_MESSAGES, publicError } from '../errors';
import { streamItemKey } from './streams';

// 로컬 CLI 동기화 실행기 (SPEC 2.5)
// - 파일 읽기·파싱(비동기)을 끝낸 뒤, 행 + 파일 offset/상태/prefix hash 를 같은 트랜잭션으로 저장한다
// - 트랜잭션 실패나 파서 전체 오류는 체크포인트를 전진시키지 않는다
// - 파일이 사라져도 기존 합계·체크포인트는 보존한다

export type LocalSyncOptions = {
  limits?: Partial<ScanLimits>;
  signal?: AbortSignal;
  /** 테스트 seam: 파일 커밋 트랜잭션 안에서 커밋 직전 호출 (throw 하면 rollback) */
  beforeCommit?: (info: { provider: Provider; itemKey: string }) => void;
  /** 테스트 seam: 파서 호출 관찰 */
  onParse?: (info: { provider: Provider; itemKey: string; mode: 'append' | 'replay'; startOffset: number }) => void;
};

export type Budget = { remaining: number };

const PARTIAL_PRIORITY: ErrorCode[] = [
  'LOG_ACCESS_DENIED',
  'LOCAL_SCAN_LIMIT',
  'DUPLICATE_EVENT_CONFLICT',
  'COUNTER_DISCONTINUITY',
  'UNSUPPORTED_LOG_SCHEMA',
  'INVALID_LOG_RECORD',
  'FILE_CHANGED',
];

function primaryCode(w: WarningCounts): ErrorCode | null {
  return PARTIAL_PRIORITY.find((c) => (w[c] ?? 0) > 0) ?? null;
}

function isKnownCode(c: string | null | undefined): c is ErrorCode {
  return typeof c === 'string' && c in ERROR_MESSAGES;
}

function parseState(json: string | null | undefined): LocalParserState | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json) as LocalParserState;
    return typeof v === 'object' && v !== null ? { ...v, warningCounts: v.warningCounts ?? {} } : null;
  } catch {
    return null;
  }
}

function toFileCheckpoint(c: FullCheckpoint, canonicalPathKey: string): FileCheckpoint | null {
  if (c.offsetBytes === null || c.fileSizeBytes === null || c.prefixSha256 === null || c.parserVersion === null)
    return null;
  return {
    canonicalPathKey,
    fileIdentity: c.fileIdentity,
    offsetBytes: c.offsetBytes,
    sizeBytes: c.fileSizeBytes,
    mtimeNs: c.mtimeNs ?? '',
    prefixSha256: c.prefixSha256,
    parserVersion: c.parserVersion,
    state: parseState(c.stateJson) ?? { v: 1, warningCounts: {} },
  };
}

type OwnerState = { v: 1; ownerItemKey: string; prefixSha256: string; offsetBytes: number };

function ownerKeyOf(provider: Provider, stream: string, scopeKey: string, sessionKey: string): CheckpointKey {
  return { provider, source: 'local_cli', stream, scopeKey, itemKey: hashParts([1, 'codex-owner', sessionKey]) };
}

function readOwner(db: DB, key: CheckpointKey): OwnerState | null {
  const c = getCheckpoint(db, key);
  const s = c ? (parseState(c.stateJson) as unknown as Partial<OwnerState> | null) : null;
  if (!s || typeof s.ownerItemKey !== 'string' || typeof s.prefixSha256 !== 'string' || typeof s.offsetBytes !== 'number')
    return null;
  return { v: 1, ownerItemKey: s.ownerItemKey, prefixSha256: s.prefixSha256, offsetBytes: s.offsetBytes };
}

type CommitPlan = {
  rows: LocalRow[];
  fileCheckpoint: FullCheckpoint;
  owner: { key: CheckpointKey; state: OwnerState } | null;
  replaceSessionKey: string | null;
  warnings: WarningCounts;
  partial: boolean;
  skippedRecords: number;
  mode: 'append' | 'replay';
};

type FileOutcome =
  | { kind: 'unchanged' }
  | { kind: 'duplicate' }
  | { kind: 'budget' }
  | { kind: 'noncommit'; code: ErrorCode; warnings: WarningCounts; skippedRecords: number }
  | { kind: 'commit'; plan: CommitPlan };

type FileCtx = {
  db: DB;
  parser: LocalParser;
  scopeKey: string;
  nowSec: number;
  limits: ScanLimits;
  budget: Budget;
  presentKeys: ReadonlySet<string>;
  signal: AbortSignal;
  opts: LocalSyncOptions;
};

function fileKey(fc: FileCtx, itemKey: string): CheckpointKey {
  return { provider: fc.parser.provider, source: 'local_cli', stream: fc.parser.stream, scopeKey: fc.scopeKey, itemKey };
}

/** 파일 하나를 읽고 파싱해 커밋 계획을 만든다 (DB 쓰기 없음) */
async function processFile(fc: FileCtx, file: DiscoveredFile): Promise<FileOutcome> {
  const { db, parser, limits, budget } = fc;
  const cpRow = getCheckpoint(db, fileKey(fc, file.itemKey));
  const cp = cpRow ? toFileCheckpoint(cpRow, file.canonicalPathKey) : null;
  const cpState = cpRow ? parseState(cpRow.stateJson) : null;
  const opened = await openRegularFile(file.realPath);
  if (!opened) return { kind: 'noncommit', code: 'FILE_CHANGED', warnings: { FILE_CHANGED: 1 }, skippedRecords: 0 };
  const { fh, snap } = opened;
  try {
    const maxBytes = file.format === 'json' ? limits.maxJsonBytes : limits.maxFileBytes;
    if (snap.size > maxBytes)
      return { kind: 'noncommit', code: 'LOCAL_SCAN_LIMIT', warnings: { LOCAL_SCAN_LIMIT: 1 }, skippedRecords: 0 };

    // --- Codex: 세션별 대표 rollout(소유권) ---
    let override: FileCheckpoint | null = null;
    let headSessionKey: string | null = null;
    if (parser.provider === 'gpt') {
      const sid = codexSessionIdOf(parseHeadRecord(await readHeadLine(fh, snap.size, limits.maxLineBytes)));
      if (sid) {
        headSessionKey = hashParts([1, 'gpt', sid]);
        const owner = readOwner(db, ownerKeyOf('gpt', parser.stream, fc.scopeKey, headSessionKey));
        if (owner && owner.ownerItemKey !== file.itemKey) {
          const ownerFileRow = getCheckpoint(db, fileKey(fc, owner.ownerItemKey));
          const ownerFileState = ownerFileRow ? parseState(ownerFileRow.stateJson) : null;
          const ownerAlive = fc.presentKeys.has(owner.ownerItemKey) && ownerFileState?.sessionKey === headSessionKey;
          // 기존 소유 경로가 있으면 기존 경로만 읽는다 (복제·복사본은 한 번만 기록)
          if (ownerAlive) return { kind: 'duplicate' };
          // 기존 경로가 사라짐: 새 파일이 이전 커밋 prefix 를 그대로 포함하면 소유권 이동 후 append
          if (owner.offsetBytes > snap.size || budget.remaining < snap.size)
            return owner.offsetBytes > snap.size
              ? { kind: 'noncommit', code: 'DUPLICATE_EVENT_CONFLICT', warnings: { DUPLICATE_EVENT_CONFLICT: 1 }, skippedRecords: 0 }
              : { kind: 'budget' };
          const verify = await hashPrefix(fh, owner.offsetBytes, limits.maxLineBytes);
          budget.remaining -= verify.bytesRead;
          if (verify.hasher.digest('hex') !== owner.prefixSha256 || !ownerFileRow)
            return { kind: 'noncommit', code: 'DUPLICATE_EVENT_CONFLICT', warnings: { DUPLICATE_EVENT_CONFLICT: 1 }, skippedRecords: 0 };
          const base = toFileCheckpoint(ownerFileRow, file.canonicalPathKey);
          if (!base)
            return { kind: 'noncommit', code: 'DUPLICATE_EVENT_CONFLICT', warnings: { DUPLICATE_EVENT_CONFLICT: 1 }, skippedRecords: 0 };
          override = { ...base, fileIdentity: snap.identity, offsetBytes: owner.offsetBytes, prefixSha256: owner.prefixSha256, sizeBytes: -1, mtimeNs: '' };
        }
      }
    }

    const ref = override ?? cp;
    // 변경 없음 (크기·mtime·identity·parser version 동일)
    if (
      !override &&
      cp &&
      cp.parserVersion === parser.parserVersion &&
      cp.fileIdentity === snap.identity &&
      cp.sizeBytes === snap.size &&
      cp.mtimeNs === snap.mtimeNs
    )
      return { kind: 'unchanged' };

    let mode: 'append' | 'replay' = 'replay';
    let start = 0;
    let prefixHasher: ReturnType<typeof createHash> | null = null;
    let headRecord: unknown = null;
    const appendCandidate =
      file.format === 'jsonl' &&
      ref !== null &&
      ref.parserVersion === parser.parserVersion &&
      (override !== null || ref.fileIdentity === snap.identity) &&
      snap.size >= ref.offsetBytes &&
      // 동일 길이 수정은 replay
      !(override === null && snap.size === ref.sizeBytes && snap.mtimeNs !== ref.mtimeNs);
    if (appendCandidate && ref) {
      if (budget.remaining < snap.size) return { kind: 'budget' };
      const pre = await hashPrefix(fh, ref.offsetBytes, limits.maxLineBytes);
      budget.remaining -= pre.bytesRead;
      if (pre.hasher.copy().digest('hex') === ref.prefixSha256) {
        mode = 'append';
        start = ref.offsetBytes;
        prefixHasher = pre.hasher;
        headRecord = parseHeadRecord(pre.head);
      }
    }
    if (budget.remaining < snap.size - start) return { kind: 'budget' };
    const buf = await readRange(fh, start, snap.size);
    budget.remaining -= buf.length;

    fc.opts.onParse?.({ provider: parser.provider, itemKey: file.itemKey, mode, startOffset: start });
    const out = await parser.scan({
      bytes: asAsync(buf),
      mode,
      checkpoint: mode === 'append' ? ref : null,
      signal: fc.signal,
      startOffset: start,
      format: file.format,
      headRecord,
      observedAtUtc: fc.nowSec,
    });

    // 읽는 중 교체·수정 감지 → 커밋하지 않고 다음 sync 에서 다시 읽음
    const after = snapshotOf(await fh.stat({ bigint: true }));
    if (!sameSnapshot(snap, after))
      return { kind: 'noncommit', code: 'FILE_CHANGED', warnings: { ...out.warnings, FILE_CHANGED: 1 }, skippedRecords: out.skippedRecords };
    if (out.fatal) return { kind: 'noncommit', code: out.fatal, warnings: out.warnings, skippedRecords: out.skippedRecords };

    let prefixSha256: string;
    let offsetBytes: number;
    if (file.format === 'json') {
      prefixSha256 = createHash('sha256').update(buf).digest('hex'); // JSON 은 파일 전체 해시
      offsetBytes = snap.size;
    } else {
      const h = prefixHasher ?? createHash('sha256');
      h.update(buf.subarray(0, out.nextOffsetBytes - start));
      prefixSha256 = h.digest('hex');
      offsetBytes = out.nextOffsetBytes;
    }

    // --- Codex 동일 세션 rewrite 규칙 ---
    let replaceSessionKey: string | null = null;
    if (parser.provider === 'gpt' && mode === 'replay' && cp && !override) {
      const prevSession = typeof cpState?.sessionKey === 'string' ? cpState.sessionKey : null;
      if (prevSession && prevSession === out.sessionKey) {
        const clean = !out.partial && !out.pendingTail && out.skippedRecords === 0;
        // 손상·부분·열린 tail 이 있는 replay 는 이전 세션 행과 checkpoint 유지
        if (!clean)
          return {
            kind: 'noncommit',
            code: primaryCode(out.warnings) ?? (out.pendingTail ? 'FILE_PENDING_TAIL' : 'INVALID_LOG_RECORD'),
            warnings: out.warnings,
            skippedRecords: out.skippedRecords,
          };
        replaceSessionKey = prevSession;
      }
      // 새 세션 ID 면 기존 세션 행을 보존한 채 이 파일의 checkpoint 만 신규 세션으로 교체
    }

    const warnings = { ...out.warnings };
    const partial = out.partial;
    const sessionKey = out.sessionKey ?? headSessionKey;
    const state: LocalParserState = {
      ...out.state,
      ...(parser.provider === 'gpt' ? { ownerItemKey: file.itemKey } : {}),
      warningCounts: warnings,
    };
    const fileCheckpoint: FullCheckpoint = {
      ...fileKey(fc, file.itemKey),
      status: partial ? 'partial' : 'ok',
      errorCode: partial ? primaryCode(warnings) : null,
      lastAttemptUtc: fc.nowSec,
      lastSuccessUtc: fc.nowSec,
      coverageStartUtc: null,
      coverageEndUtc: null,
      fileIdentity: snap.identity,
      offsetBytes,
      fileSizeBytes: snap.size,
      mtimeNs: snap.mtimeNs,
      prefixSha256,
      parserVersion: parser.parserVersion,
      stateJson: JSON.stringify(state),
    };
    const owner =
      parser.provider === 'gpt' && sessionKey
        ? {
            key: ownerKeyOf('gpt', parser.stream, fc.scopeKey, sessionKey),
            state: { v: 1 as const, ownerItemKey: file.itemKey, prefixSha256, offsetBytes },
          }
        : null;
    return {
      kind: 'commit',
      plan: { rows: out.rows, fileCheckpoint, owner, replaceSessionKey, warnings, partial, skippedRecords: out.skippedRecords, mode },
    };
  } finally {
    await fh.close();
  }
}

/** Claude/Gemini: DB 기존 행과 랭크 병합 (값 교체, 합산하지 않음) */
function mergeWithDb(db: DB, rows: readonly LocalRow[], warnings: WarningCounts): LocalRow[] {
  const ids = rows.filter((r) => r.eventVersion !== null).map((r) => r.id);
  if (ids.length === 0) return [...rows];
  const existing = selectRowsByIds(db, ids);
  return rows.map((r) => {
    if (!r.eventVersion) return r;
    const prev = existing.get(r.id);
    const prevVersion = prev ? parseEventVersion(prev.eventVersion) : null;
    if (!prev || !prevVersion) return r;
    const merged = mergeCandidate(
      { row: { ...prev, eventVersion: prevVersion }, version: prevVersion },
      { row: r, version: r.eventVersion },
      warnings,
    );
    return merged.row;
  });
}

function commitPlan(db: DB, plan: CommitPlan, opts: LocalSyncOptions, provider: Provider): number {
  return db.transaction(() => {
    if (plan.replaceSessionKey) deleteLocalSessionRows(db, provider, plan.fileCheckpoint.stream, plan.replaceSessionKey);
    const conflictWarnings: WarningCounts = {};
    const rows = mergeWithDb(db, plan.rows, conflictWarnings);
    if ((conflictWarnings.DUPLICATE_EVENT_CONFLICT ?? 0) > 0) {
      mergeWarnings(plan.warnings, conflictWarnings);
      plan.partial = true;
      plan.fileCheckpoint.status = 'partial';
      plan.fileCheckpoint.errorCode = 'DUPLICATE_EVENT_CONFLICT';
    }
    upsertUsageRows(
      db,
      rows.map((r) => ({ ...r, eventVersion: r.eventVersion ? JSON.stringify(r.eventVersion) : null })),
    );
    upsertCheckpoint(db, plan.fileCheckpoint);
    if (plan.owner) {
      upsertCheckpoint(db, {
        ...plan.owner.key,
        status: 'ok',
        errorCode: null,
        lastAttemptUtc: plan.fileCheckpoint.lastAttemptUtc,
        lastSuccessUtc: plan.fileCheckpoint.lastAttemptUtc,
        coverageStartUtc: null,
        coverageEndUtc: null,
        fileIdentity: null,
        offsetBytes: null,
        fileSizeBytes: null,
        mtimeNs: null,
        prefixSha256: null,
        parserVersion: null,
        stateJson: JSON.stringify({ ...plan.owner.state, warningCounts: {} }),
      });
    }
    opts.beforeCommit?.({ provider, itemKey: plan.fileCheckpoint.itemKey });
    return rows.length;
  })();
}

type StreamRootState = { v: 1; warningCounts: WarningCounts; resumeKey: string | null; rowCount: number; files: number };

function rotate<T extends { itemKey: string }>(files: T[], resumeKey: string | null): T[] {
  if (!resumeKey) return files;
  const i = files.findIndex((f) => f.itemKey === resumeKey);
  return i <= 0 ? files : [...files.slice(i), ...files.slice(0, i)];
}

function countStreamRows(db: DB, provider: Provider, stream: string, scopeKey: string): number {
  return (
    db
      .prepare("SELECT COUNT(*) AS n FROM usage_buckets WHERE provider = ? AND source = 'local_cli' AND stream = ? AND scope_key = ?")
      .get(provider, stream, scopeKey) as { n: number }
  ).n;
}

/**
 * 한 제공사의 로컬 스트림을 동기화한다. 다른 제공사와 격리되며 예외를 던지지 않고 SyncResult 를 반환한다.
 */
export async function syncLocalProvider(
  ctx: AppContext,
  provider: Provider,
  budget: Budget,
  opts: LocalSyncOptions = {},
): Promise<SyncResult> {
  const parser = parserFor(provider);
  const nowSec = Math.floor(ctx.nowMs() / 1000);
  const scopeKey = localScopeKey(provider);
  const stream = parser.stream as LocalStream;
  const rootKey: CheckpointKey = {
    provider,
    source: 'local_cli',
    stream,
    scopeKey,
    itemKey: streamItemKey({ provider, source: 'local_cli', stream }),
  };
  const prev = getCheckpoint(ctx.db, rootKey);
  const prevState = (prev ? parseState(prev.stateJson) : null) as Partial<StreamRootState> | null;
  const limits: ScanLimits = { ...DEFAULT_SCAN_LIMITS, ...opts.limits };
  const signal = opts.signal ?? new AbortController().signal;

  const writeRoot = (status: FullCheckpoint['status'], code: ErrorCode | null, state: StreamRootState, success: boolean) =>
    upsertCheckpoint(ctx.db, {
      ...rootKey,
      status,
      errorCode: code,
      lastAttemptUtc: nowSec,
      lastSuccessUtc: success ? nowSec : (prev?.lastSuccessUtc ?? null),
      coverageStartUtc: null,
      coverageEndUtc: null,
      fileIdentity: null,
      offsetBytes: null,
      fileSizeBytes: null,
      mtimeNs: null,
      prefixSha256: null,
      parserVersion: null,
      stateJson: JSON.stringify(state),
    });

  const result = (
    state: SyncResult['state'],
    code: ErrorCode | null,
    writtenRows: number,
    skippedRecords: number,
  ): SyncResult => {
    const cp = getCheckpoint(ctx.db, rootKey);
    return {
      provider,
      source: 'local_cli',
      stream,
      state,
      lastAttemptUtc: cp?.lastAttemptUtc ?? nowSec,
      lastSuccessUtc: cp?.lastSuccessUtc ?? null,
      coverage: null,
      error: code ? publicError(code, { provider, stream }) : null,
      writtenRows,
      skippedRecords,
    };
  };

  const settings = getAppSettings(ctx.db);
  const root = effectiveLocalRoot(settings.roots[provider], ctx.homeDir, provider, ctx.platform);
  const rootCheck = await checkRoot(root);
  const baseState: StreamRootState = {
    v: 1,
    warningCounts: {},
    resumeKey: prevState?.resumeKey ?? null,
    rowCount: prevState?.rowCount ?? 0,
    files: prevState?.files ?? 0,
  };
  if (!rootCheck.ok) {
    // root 없음/권한 없음: 기존 행·체크포인트 보존, 마지막 시도/오류만 갱신
    writeRoot('error', rootCheck.code, { ...baseState, warningCounts: { [rootCheck.code]: 1 } }, false);
    return result(prev?.lastSuccessUtc ? 'stale' : 'error', rootCheck.code, 0, 0);
  }

  const discovery = await discoverFiles(rootCheck.realRoot, parser, ctx.platform, limits);
  const warnings: WarningCounts = {};
  let ordered = rotate(discovery.files, baseState.resumeKey);
  let resumeKey: string | null = null;
  if (ordered.length > limits.maxFiles) {
    addWarning(warnings, 'LOCAL_SCAN_LIMIT');
    resumeKey = ordered[limits.maxFiles]?.itemKey ?? null;
    ordered = ordered.slice(0, limits.maxFiles);
  }
  if (discovery.limited) addWarning(warnings, 'LOCAL_SCAN_LIMIT');

  const fc: FileCtx = {
    db: ctx.db,
    parser,
    scopeKey,
    nowSec,
    limits,
    budget,
    presentKeys: new Set(discovery.files.map((f) => f.itemKey)),
    signal,
    opts,
  };
  let written = 0;
  let skipped = 0;
  let runPartial = discovery.limited || resumeKey !== null;
  for (const file of ordered) {
    if (signal.aborted) {
      resumeKey ??= file.itemKey;
      runPartial = true;
      break;
    }
    let outcome: FileOutcome;
    try {
      outcome = await processFile(fc, file);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | null)?.code;
      outcome = {
        kind: 'noncommit',
        code: code === 'EACCES' || code === 'EPERM' ? 'LOG_ACCESS_DENIED' : code === 'ENOENT' ? 'FILE_CHANGED' : 'UNSUPPORTED_LOG_SCHEMA',
        warnings: {},
        skippedRecords: 0,
      };
    }
    if (outcome.kind === 'unchanged' || outcome.kind === 'duplicate') continue;
    if (outcome.kind === 'budget') {
      // 예산 부족: 새 파일을 시작하지 않고 다음 sync 의 첫 파일로 남김
      addWarning(warnings, 'LOCAL_SCAN_LIMIT');
      resumeKey = file.itemKey;
      runPartial = true;
      break;
    }
    if (outcome.kind === 'noncommit') {
      mergeWarnings(warnings, outcome.warnings);
      addWarning(warnings, outcome.code, outcome.warnings[outcome.code] ? 0 : 1);
      skipped += outcome.skippedRecords;
      if (outcome.code !== 'FILE_PENDING_TAIL') runPartial = true;
      continue;
    }
    try {
      written += commitPlan(ctx.db, outcome.plan, opts, provider);
      mergeWarnings(warnings, outcome.plan.warnings);
      skipped += outcome.plan.skippedRecords;
      if (outcome.plan.partial) runPartial = true;
    } catch {
      // 커밋 실패: 행과 offset 이 함께 rollback 됨
      addWarning(warnings, 'FILE_CHANGED');
      runPartial = true;
    }
  }

  const persistedPartial = firstPartialItemCode(ctx.db, rootKey, rootKey.itemKey);
  const partial = runPartial || persistedPartial !== undefined;
  const code: ErrorCode | null = partial
    ? (primaryCode(warnings) ?? (isKnownCode(persistedPartial) ? persistedPartial : 'INVALID_LOG_RECORD'))
    : null;
  const rowCount = countStreamRows(ctx.db, provider, stream, scopeKey);
  writeRoot(partial ? 'partial' : 'ok', code, { v: 1, warningCounts: warnings, resumeKey, rowCount, files: discovery.files.length }, true);
  return result(partial ? 'partial' : rowCount === 0 ? 'empty' : 'ready', code, written, skipped);
}

/** 로컬 root 연결 검증(probe): 탐색 가능 여부만 확인하고 파일 usage 는 소비하지 않는다 */
export async function probeLocalRoot(ctx: AppContext, provider: Provider): Promise<{ ok: boolean; code: ErrorCode | null }> {
  const settings = getAppSettings(ctx.db);
  const root = effectiveLocalRoot(settings.roots[provider], ctx.homeDir, provider, ctx.platform);
  const r = await checkRoot(root);
  return r.ok ? { ok: true, code: null } : { ok: false, code: r.code };
}
