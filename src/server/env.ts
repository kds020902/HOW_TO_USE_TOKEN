import 'server-only';

import type { Provider } from '@/domain/types';
import { sha256Json } from './hash';

// 서버 전용 환경 변수 해석. 값 원문은 이 모듈·인증 모듈 밖으로 내보내지 않고, 설정 여부와 scope 해시만 노출한다.

export type GcpMode = 'vertex' | 'developer';
export type DeploymentMode = 'local' | 'cloud';

export type DeploymentConfig = {
  mode: DeploymentMode;
  /** Vercel 런타임 여부 (VERCEL=1) */
  vercel: boolean;
  /** Cloud 단일 HTTPS origin (정규화) */
  appOrigin: string | null;
  dashboardPassword: string | null;
  authSecret: string | null;
  /** 설정이 유효하지 않으면 모든 요청을 503 으로 닫는다 */
  problem: 'invalid_mode' | 'vercel_requires_cloud' | 'cloud_config' | null;
};

export type EnvConfig = {
  deployment: DeploymentConfig;
  database: { url: string; authToken: string | null };
  openai: { key: string | null; alias: string | null };
  anthropic: { key: string | null; alias: string | null };
  gcp: {
    projectId: string | null;
    mode: GcpMode | null;
    developerInputMetric: string | null;
    developerLimitName: string | null;
    /** GCP_SERVICE_ACCOUNT_JSON 원문 (검증은 google-monitoring 어댑터에서) */
    serviceAccountJson: string | null;
  };
};

const DEV_INPUT_METRICS = new Set([
  'generativelanguage.googleapis.com/quota/generate_content_paid_tier_2_input_token_count/usage',
  'generativelanguage.googleapis.com/quota/generate_content_paid_tier_3_input_token_count/usage',
]);

function str(v: string | undefined): string | null {
  const t = v?.trim();
  return t ? t : null;
}

/** 비밀번호는 공백·대소문자를 보존한다 (trim 하지 않음) */
function raw(v: string | undefined): string | null {
  return v === undefined || v === '' ? null : v;
}

/** Cloud APP_ORIGIN: path/query/userinfo 없는 단일 HTTPS origin */
export function normalizeAppOrigin(v: string | null): string | null {
  if (!v) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return null;
  if (u.pathname !== '/' && u.pathname !== '') return null;
  return u.origin;
}

function base64urlBytes(v: string): number {
  if (!/^[A-Za-z0-9_-]+$/.test(v)) return 0;
  return Buffer.from(v, 'base64url').length;
}

export function readEnv(source: Record<string, string | undefined> = process.env): EnvConfig {
  const mode = str(source.GCP_MONITORING_MODE);
  const deploymentRaw = str(source.DEPLOYMENT_MODE) ?? 'local';
  const vercel = source.VERCEL === '1';
  const appOrigin = normalizeAppOrigin(str(source.APP_ORIGIN));
  const dashboardPassword = raw(source.DASHBOARD_PASSWORD);
  const authSecret = str(source.AUTH_SECRET);
  const dbUrl = str(source.DATABASE_URL);
  const dbToken = str(source.DATABASE_AUTH_TOKEN);
  const deploymentMode: DeploymentMode = deploymentRaw === 'cloud' ? 'cloud' : 'local';
  let problem: DeploymentConfig['problem'] = null;
  if (deploymentRaw !== 'local' && deploymentRaw !== 'cloud') problem = 'invalid_mode';
  else if (vercel && deploymentMode !== 'cloud') problem = 'vercel_requires_cloud'; // 퍼블릭 배포가 무인증 Local 로 내려가지 않음
  else if (deploymentMode === 'cloud') {
    const pwBytes = dashboardPassword ? Buffer.byteLength(dashboardPassword, 'utf8') : 0;
    const ok =
      appOrigin !== null &&
      pwBytes >= 16 &&
      pwBytes <= 256 &&
      authSecret !== null &&
      base64urlBytes(authSecret) >= 32 &&
      dbUrl !== null &&
      !dbUrl.startsWith('file:') &&
      dbToken !== null;
    if (!ok) problem = 'cloud_config';
  }
  return {
    deployment: { mode: deploymentMode, vercel, appOrigin, dashboardPassword, authSecret, problem },
    database: {
      url: dbUrl ?? 'file:data/usage.db',
      authToken: dbToken,
    },
    openai: { key: str(source.OPENAI_ADMIN_KEY), alias: str(source.OPENAI_ACCOUNT_ALIAS) },
    anthropic: { key: str(source.ANTHROPIC_ADMIN_KEY), alias: str(source.ANTHROPIC_ACCOUNT_ALIAS) },
    gcp: {
      projectId: str(source.GCP_PROJECT_ID),
      mode: mode === 'vertex' || mode === 'developer' ? mode : null,
      developerInputMetric: str(source.GCP_DEVELOPER_INPUT_METRIC),
      developerLimitName: str(source.GCP_DEVELOPER_LIMIT_NAME),
      serviceAccountJson: str(source.GCP_SERVICE_ACCOUNT_JSON),
    },
  };
}

const GCP_PROJECT_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const LIMIT_NAME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/** Developer 입력 옵션은 두 값이 함께 설정되어야 하며 허용 목록 안이어야 한다. */
export function gcpDeveloperInputConfigured(env: EnvConfig): 'off' | 'on' | 'invalid' {
  const { developerInputMetric: m, developerLimitName: l } = env.gcp;
  if (!m && !l) return 'off';
  if (!m || !l) return 'invalid';
  return DEV_INPUT_METRICS.has(m) && LIMIT_NAME_PATTERN.test(l) ? 'on' : 'invalid';
}

/** 공식 자격증명 설정 완료 여부 (키가 있어도 alias 가 없으면 미완료). Cloud GCP 는 서비스 계정 JSON 필수 */
export function officialConfigured(env: EnvConfig): Record<Provider, boolean> {
  return {
    gpt: env.openai.key !== null && env.openai.alias !== null,
    claude: env.anthropic.key !== null && env.anthropic.alias !== null,
    gemini:
      env.gcp.projectId !== null &&
      GCP_PROJECT_PATTERN.test(env.gcp.projectId) &&
      env.gcp.mode !== null &&
      gcpDeveloperInputConfigured(env) !== 'invalid' &&
      (env.deployment.mode !== 'cloud' || env.gcp.serviceAccountJson !== null),
  };
}

/** 공식 scope_key: 계정 별칭 / GCP 프로젝트·모드·옵션 metric 으로부터 sha256 */
export function officialScopeKey(provider: Provider, env: EnvConfig): string | null {
  if (!officialConfigured(env)[provider]) return null;
  switch (provider) {
    case 'gpt':
      return sha256Json([1, 'gpt', 'official_api', env.openai.alias]);
    case 'claude':
      return sha256Json([1, 'claude', 'official_api', env.anthropic.alias]);
    case 'gemini':
      return sha256Json([
        1,
        'gemini',
        'official_api',
        env.gcp.projectId,
        env.gcp.mode,
        env.gcp.developerInputMetric,
        env.gcp.developerLimitName,
      ]);
  }
}

/** 로컬 scope_key = sha256([1, provider, 'device']) */
export function localScopeKey(provider: Provider): string {
  return sha256Json([1, provider, 'device']);
}
