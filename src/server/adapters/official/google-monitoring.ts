import 'server-only';

import { createPrivateKey } from 'node:crypto';
import { HOUR_SEC, floorToHour } from '@/domain/kst';
import { MODEL_UNKNOWN, type OfficialStream, type Range } from '@/domain/types';
import { normalizeModel } from '../local/common';
import { SnapshotRows, asArray, asObject, baseOfficialRow, officialRowId } from './common';
import {
  UpstreamError,
  assertFreshCursor,
  countRows,
  getJson,
  newCounter,
  parseRfc3339,
  rfc3339,
  type CollectCtx,
  type GoogleAuthLike,
  type PageCounter,
} from './http';
import type { OfficialAdapter, Snapshot } from './index';

// Google Cloud Monitoring timeSeries.list (SPEC 2.4)
// - ADC(google-auth-library), scope monitoring.read, 프로젝트 roles/monitoring.viewer
// - view=FULL, alignmentPeriod=3600s, perSeriesAligner=ALIGN_SUM, nextPageToken → pageToken
// - point.interval.endTime − 3600 = bucket start, endTime 정시이면서 range.start < endTime ≤ range.end 만 집계
// - series 식별 = metric/resource type + 정렬된 labels, 같은 series·endTime 중복은 한 번
// - executionErrors / unreachable 등 부분 오류가 있으면 성공 처리하지 않음

const ORIGIN = 'https://monitoring.googleapis.com';
export const MONITORING_READ_SCOPE = 'https://www.googleapis.com/auth/monitoring.read';
export const GOOGLE_DELAY_SEC = HOUR_SEC;

export const VERTEX_TOKEN_METRIC = 'aiplatform.googleapis.com/publisher/online_serving/token_count';
export const VERTEX_INVOCATION_METRIC = 'aiplatform.googleapis.com/publisher/online_serving/model_invocation_count';
export const DEV_REQUEST_METRIC = 'serviceruntime.googleapis.com/api/request_count';

export type GoogleCfg = {
  projectId: string;
  mode: 'vertex' | 'developer';
  scopeKey: string;
  developerInputMetric: string | null;
  developerLimitName: string | null;
};

const FILTER_VALUE = /^[A-Za-z0-9._:/@-]{1,256}$/;

/** 필터 문자열 값: 허용 문자 검증 후 JSON 문자열 리터럴로 인코딩 */
export function filterValue(v: string): string {
  if (!FILTER_VALUE.test(v)) throw new UpstreamError('UPSTREAM_BAD_REQUEST');
  return JSON.stringify(v);
}

/** metrics scope 가 다른 프로젝트를 포함할 수 있으므로 모든 조회에 project selector 를 결합 (SPEC_V2 2.8) */
function projectSelector(projectId: string): string {
  return `project = ${filterValue(projectId)}`;
}

export function vertexFilter(metric: string, projectId: string): string {
  return `${projectSelector(projectId)} AND metric.type = ${filterValue(metric)} AND resource.type = ${filterValue('aiplatform.googleapis.com/PublisherModel')} AND resource.labels.publisher = ${filterValue('google')}`;
}

export function developerRequestFilter(projectId: string): string {
  return `${projectSelector(projectId)} AND metric.type = ${filterValue(DEV_REQUEST_METRIC)} AND resource.type = ${filterValue('consumed_api')} AND resource.labels.service = ${filterValue('generativelanguage.googleapis.com')} AND resource.labels.project_id = ${filterValue(projectId)}`;
}

export function developerInputFilter(metric: string, limitName: string, projectId: string): string {
  return `${projectSelector(projectId)} AND metric.type = ${filterValue(metric)} AND resource.type = ${filterValue('generativelanguage.googleapis.com/Location')} AND metric.labels.limit_name = ${filterValue(limitName)}`;
}

export type ServiceAccountCredentials = { client_email: string; private_key: string; project_id: string | null };

const SA_MAX_BYTES = 32 * 1024;
const SA_EMAIL = /^[A-Za-z0-9._%+-]{1,128}@[A-Za-z0-9.-]{1,253}\.iam\.gserviceaccount\.com$/;
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/**
 * GCP_SERVICE_ACCOUNT_JSON 검증: 최대 32 KiB UTF-8 JSON, service_account 유형, client_email, PEM private_key.
 * JSON 구문 검증 이후 PEM 에 literal "\n" 이 남았으면 개행으로 정규화하고 키를 파싱해 형식을 확인한다.
 * 클라이언트 지정 URL·external account 실행 설정은 전달하지 않는다. 불량이면 NOT_CONFIGURED (fallback 없음)
 */
export function parseServiceAccountJson(raw: string): ServiceAccountCredentials {
  if (Buffer.byteLength(raw, 'utf8') > SA_MAX_BYTES) throw new UpstreamError('NOT_CONFIGURED');
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    throw new UpstreamError('NOT_CONFIGURED');
  }
  if (typeof o !== 'object' || o === null || Array.isArray(o)) throw new UpstreamError('NOT_CONFIGURED');
  const j = o as Record<string, unknown>;
  if (j.type !== 'service_account') throw new UpstreamError('NOT_CONFIGURED');
  if (typeof j.client_email !== 'string' || !SA_EMAIL.test(j.client_email)) throw new UpstreamError('NOT_CONFIGURED');
  if (typeof j.private_key !== 'string') throw new UpstreamError('NOT_CONFIGURED');
  let pem = j.private_key;
  if (pem.includes('\\n')) pem = pem.replace(/\\n/g, '\n');
  if (!/^-----BEGIN PRIVATE KEY-----\n[\s\S]+\n-----END PRIVATE KEY-----\n?$/.test(pem)) throw new UpstreamError('NOT_CONFIGURED');
  try {
    createPrivateKey({ key: pem, format: 'pem' });
  } catch {
    throw new UpstreamError('NOT_CONFIGURED');
  }
  if (j.project_id !== undefined && (typeof j.project_id !== 'string' || !PROJECT_ID.test(j.project_id)))
    throw new UpstreamError('NOT_CONFIGURED');
  return { client_email: j.client_email, private_key: pem, project_id: (j.project_id as string | undefined) ?? null };
}

async function defaultGoogleAuth(ctx: CollectCtx, projectId: string): Promise<GoogleAuthLike> {
  const { GoogleAuth } = await import('google-auth-library');
  if (ctx.serviceAccountJson) {
    // 검증된 이메일·키만 전달 (로컬에서도 JSON 이 있으면 우선)
    const sa = parseServiceAccountJson(ctx.serviceAccountJson);
    return new GoogleAuth({
      credentials: { client_email: sa.client_email, private_key: sa.private_key },
      projectId,
      scopes: [MONITORING_READ_SCOPE],
    }) as unknown as GoogleAuthLike;
  }
  return new GoogleAuth({ scopes: [MONITORING_READ_SCOPE] }) as unknown as GoogleAuthLike; // 로컬 ADC / GOOGLE_APPLICATION_CREDENTIALS
}

async function accessToken(ctx: CollectCtx, projectId: string): Promise<string> {
  let auth: GoogleAuthLike;
  try {
    auth = ctx.googleAuth ? ctx.googleAuth() : await defaultGoogleAuth(ctx, projectId);
  } catch (e) {
    if (e instanceof UpstreamError) throw e;
    throw new UpstreamError('INVALID_CREDENTIALS');
  }
  // 토큰 발급도 공식 sync timeout/abort 범위 안에서
  const aborted = new Promise<never>((_, reject) => {
    if (ctx.signal.aborted) reject(new UpstreamError('UPSTREAM_TIMEOUT'));
    ctx.signal.addEventListener('abort', () => reject(new UpstreamError('UPSTREAM_TIMEOUT')), { once: true });
  });
  try {
    const t = await Promise.race([auth.getAccessToken(), aborted]);
    const token = typeof t === 'string' ? t : t && typeof t === 'object' ? t.token : null;
    if (!token) throw new Error('no token');
    return token;
  } catch (e) {
    if (e instanceof UpstreamError) throw e;
    throw new UpstreamError('INVALID_CREDENTIALS'); // ADC 없음/만료 — 원문 비노출
  }
}

type Point = { start: number; value: number; series: Record<string, unknown> };

function sortedLabels(v: unknown): [string, string][] {
  if (v === undefined || v === null) return [];
  const o = asObject(v);
  return Object.keys(o)
    .sort()
    .map((k) => [k, String(o[k])]);
}

function labelsOf(v: unknown): Record<string, string> {
  return Object.fromEntries(sortedLabels(v));
}

/** timeSeries.list 전체 페이지 → 중복 제거된 포인트 */
async function listPoints(
  cfg: GoogleCfg,
  filter: string,
  range: Range,
  ctx: CollectCtx,
  token: string,
  counter: PageCounter,
): Promise<Point[]> {
  const points: Point[] = [];
  const seenPoints = new Set<string>();
  const seenTokens = new Set<string>();
  let pageToken: string | null = null;
  do {
    const url = new URL(`${ORIGIN}/v3/projects/${encodeURIComponent(cfg.projectId)}/timeSeries`);
    url.searchParams.set('filter', filter);
    url.searchParams.set('interval.startTime', rfc3339(range.startUtc));
    url.searchParams.set('interval.endTime', rfc3339(range.endUtc));
    url.searchParams.set('aggregation.alignmentPeriod', '3600s');
    url.searchParams.set('aggregation.perSeriesAligner', 'ALIGN_SUM');
    url.searchParams.set('view', 'FULL');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const body = asObject(
      await getJson(ctx, counter, url, { authorization: `Bearer ${token}` }, (status) =>
        status === 404 ? 'METRIC_UNAVAILABLE' : null,
      ),
    );
    const partialErrors = [body.executionErrors, body.unreachable].some((x) => Array.isArray(x) && x.length > 0);
    if (partialErrors) throw new UpstreamError('UPSTREAM_UNAVAILABLE');
    const series = body.timeSeries === undefined ? [] : asArray(body.timeSeries);
    for (const sRaw of series) {
      const s = asObject(sRaw);
      const metric = asObject(s.metric);
      const resource = asObject(s.resource);
      const identity = JSON.stringify([metric.type, sortedLabels(metric.labels), resource.type, sortedLabels(resource.labels)]);
      const pts = s.points === undefined ? [] : asArray(s.points);
      countRows(counter, pts.length);
      for (const pRaw of pts) {
        const p = asObject(pRaw);
        const interval = asObject(p.interval);
        const end = parseRfc3339(interval.endTime);
        if (end === null) throw new UpstreamError('UPSTREAM_SCHEMA');
        if (end % HOUR_SEC !== 0 || end <= range.startUtc || end > range.endUtc) continue;
        const start = end - HOUR_SEC;
        if (interval.startTime !== undefined) {
          const st = parseRfc3339(interval.startTime);
          if (st !== start) throw new UpstreamError('UPSTREAM_SCHEMA');
        }
        const raw = asObject(p.value).int64Value;
        const str = typeof raw === 'number' ? String(raw) : raw;
        if (typeof str !== 'string' || !/^\d{1,16}$/.test(str)) throw new UpstreamError('UPSTREAM_SCHEMA');
        const value = Number(str);
        if (!Number.isSafeInteger(value)) throw new UpstreamError('UPSTREAM_SCHEMA');
        const key = `${identity}|${end}`;
        if (seenPoints.has(key)) continue; // 동일 series point 중복은 한 번
        seenPoints.add(key);
        const resLabels = labelsOf(resource.labels);
        // 같은 모델이라도 다른 프로젝트 series 는 합산하지 않는다
        if (resLabels.project_id !== undefined && resLabels.project_id !== cfg.projectId) continue;
        points.push({ start, value, series: { metric: labelsOf(metric.labels), resource: resLabels } });
      }
    }
    const next = body.nextPageToken;
    pageToken = typeof next === 'string' && next.length > 0 ? next : null;
    if (pageToken) assertFreshCursor(seenTokens, pageToken);
  } while (pageToken);
  return points;
}

function coverageOf(range: Range): { coverage: Range | null; completeUntilUtc: number } {
  const end = Math.min(range.endUtc, floorToHour(range.endUtc - GOOGLE_DELAY_SEC));
  return { coverage: end > range.startUtc ? { startUtc: range.startUtc, endUtc: end } : null, completeUntilUtc: end };
}

async function collectVertex(cfg: GoogleCfg, range: Range, ctx: CollectCtx): Promise<Snapshot> {
  const token = await accessToken(ctx, cfg.projectId);
  const counter = newCounter();
  // 두 metric 조회 중 하나라도 실패하면 Vertex 스냅샷 전체를 갱신하지 않는다 (예외 전파)
  const tokens = await listPoints(cfg, vertexFilter(VERTEX_TOKEN_METRIC, cfg.projectId), range, ctx, token, counter);
  const invocations = await listPoints(cfg, vertexFilter(VERTEX_INVOCATION_METRIC, cfg.projectId), range, ctx, token, counter);
  type Acc = { input: number | null; output: number | null; requests: number | null };
  const acc = new Map<string, Acc & { start: number; model: string }>();
  const entry = (start: number, model: string) => {
    const k = `${start}|${model}`;
    let e = acc.get(k);
    if (!e) {
      e = { start, model, input: null, output: null, requests: null };
      acc.set(k, e);
    }
    return e;
  };
  const vertexModel = (p: Point): string | null => {
    const res = p.series.resource as Record<string, string>;
    if (res.publisher !== undefined && res.publisher !== 'google') return null; // 타 publisher 제외
    const id = res.model_user_id;
    if (typeof id !== 'string' || !id.startsWith('gemini-')) return null; // gemini- 모델만
    return normalizeModel(id);
  };
  for (const p of tokens) {
    const model = vertexModel(p);
    if (!model) continue;
    const type = (p.series.metric as Record<string, string>).type;
    const e = entry(p.start, model);
    // region·modality 등 별개 series 는 모델·시간에 합산
    if (type === 'input') e.input = (e.input ?? 0) + p.value;
    else if (type === 'output') e.output = (e.output ?? 0) + p.value;
  }
  for (const p of invocations) {
    const model = vertexModel(p);
    if (!model) continue;
    const e = entry(p.start, model);
    e.requests = (e.requests ?? 0) + p.value;
  }
  const rows = new SnapshotRows();
  for (const e of acc.values()) {
    const hasTokens = e.input !== null || e.output !== null;
    const input = e.input ?? 0; // 토큰 포인트가 하나라도 있으면 비어 있는 쪽은 0
    const output = e.output ?? 0;
    if (!hasTokens && e.requests === null) continue;
    rows.add({
      ...baseOfficialRow({
        id: officialRowId('gemini', cfg.scopeKey, 'google_vertex', e.start, HOUR_SEC, e.model),
        provider: 'gemini',
        stream: 'google_vertex',
        scopeKey: cfg.scopeKey,
        metric: 'usage',
        model: e.model,
        bucketStartUtc: e.start,
        bucketWidthSec: HOUR_SEC,
        observedAtUtc: ctx.nowUtc,
      }),
      // 세분화 미제공: total=input+output, output_unclassified=output, 입력 세부는 null
      tokenCoverage: hasTokens ? 'full' : 'none',
      outputUnclassified: hasTokens ? output : null,
      tokensTotal: hasTokens ? input + output : null,
      requestCount: e.requests,
    });
  }
  return { rows: rows.rows(), range, upstreamWatermarkUtc: null, ...coverageOf(range) };
}

async function collectDeveloperRequests(cfg: GoogleCfg, range: Range, ctx: CollectCtx): Promise<Snapshot> {
  const token = await accessToken(ctx, cfg.projectId);
  const points = await listPoints(cfg, developerRequestFilter(cfg.projectId), range, ctx, token, newCounter());
  const byBucket = new Map<number, number>();
  for (const p of points) byBucket.set(p.start, (byBucket.get(p.start) ?? 0) + p.value);
  const rows = new SnapshotRows();
  for (const [start, count] of byBucket) {
    rows.add({
      ...baseOfficialRow({
        id: officialRowId('gemini', cfg.scopeKey, 'google_developer_requests', start, HOUR_SEC, MODEL_UNKNOWN),
        provider: 'gemini',
        stream: 'google_developer_requests',
        scopeKey: cfg.scopeKey,
        metric: 'usage',
        model: MODEL_UNKNOWN, // 모델 미제공 서비스 API 호출 카운트
        bucketStartUtc: start,
        bucketWidthSec: HOUR_SEC,
        observedAtUtc: ctx.nowUtc,
      }),
      requestCount: count,
    });
  }
  return { rows: rows.rows(), range, upstreamWatermarkUtc: null, ...coverageOf(range) };
}

async function collectDeveloperInput(cfg: GoogleCfg, range: Range, ctx: CollectCtx): Promise<Snapshot> {
  if (!cfg.developerInputMetric || !cfg.developerLimitName) throw new UpstreamError('NOT_CONFIGURED');
  const token = await accessToken(ctx, cfg.projectId);
  const points = await listPoints(
    cfg,
    developerInputFilter(cfg.developerInputMetric, cfg.developerLimitName, cfg.projectId),
    range,
    ctx,
    token,
    newCounter(),
  );
  const acc = new Map<string, { start: number; model: string; value: number }>();
  for (const p of points) {
    const labels = p.series.metric as Record<string, string>;
    if (labels.limit_name !== cfg.developerLimitName) continue; // 한 모델에 여러 limit 을 합산하지 않음
    const model = normalizeModel(labels.model);
    const k = `${p.start}|${model}`;
    const e = acc.get(k) ?? { start: p.start, model, value: 0 };
    e.value += p.value;
    acc.set(k, e);
  }
  const rows = new SnapshotRows();
  for (const e of acc.values()) {
    rows.add({
      ...baseOfficialRow({
        id: officialRowId('gemini', cfg.scopeKey, 'google_developer_input', e.start, HOUR_SEC, e.model),
        provider: 'gemini',
        stream: 'google_developer_input',
        scopeKey: cfg.scopeKey,
        metric: 'usage',
        model: e.model,
        bucketStartUtc: e.start,
        bucketWidthSec: HOUR_SEC,
        observedAtUtc: ctx.nowUtc,
      }),
      tokenCoverage: 'input_only', // 관측된 입력의 일부 — 총 토큰으로 표현하지 않음
      tokensTotal: e.value,
    });
  }
  return { rows: rows.rows(), range, upstreamWatermarkUtc: null, ...coverageOf(range) };
}

export function createGoogleMonitoringAdapter(cfg: GoogleCfg): OfficialAdapter {
  const streams: OfficialStream[] =
    cfg.mode === 'vertex'
      ? ['google_vertex']
      : cfg.developerInputMetric && cfg.developerLimitName
        ? ['google_developer_requests', 'google_developer_input']
        : ['google_developer_requests'];
  return {
    provider: 'gemini',
    streams: () => streams,
    collect(stream, range, ctx) {
      if (!streams.includes(stream)) throw new UpstreamError('NOT_CONFIGURED');
      if (stream === 'google_vertex') return collectVertex(cfg, range, ctx);
      if (stream === 'google_developer_requests') return collectDeveloperRequests(cfg, range, ctx);
      return collectDeveloperInput(cfg, range, ctx);
    },
    async probe(stream, ctx) {
      const end = floorToHour(ctx.nowUtc);
      const snap = await this.collect(stream, { startUtc: end - HOUR_SEC, endUtc: end }, ctx);
      return snap.rows.length > 0 ? 'available' : 'empty';
    },
  };
}
