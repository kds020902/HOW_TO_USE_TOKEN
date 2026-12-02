import 'server-only';

import os from 'node:os';
import type { GoogleAuthLike } from './adapters/official/http';
import { SCHEMA_VERSION, openDatabase, openRemoteDb, schemaVersion, type DB } from './db/connection';
import { readEnv, type EnvConfig } from './env';
import { AppError } from './errors';

/**
 * 요청 처리에 필요한 의존성 묶음. 테스트는 임시 DB·고정 시계·주입 홈 디렉터리로 교체한다.
 */
export type AppContext = {
  db: DB;
  /** 현재 시각(ms). 요청·동기화마다 한 번만 읽어 고정한다. */
  nowMs: () => number;
  env: () => EnvConfig;
  homeDir: string;
  platform: NodeJS.Platform;
  /** 공식 API 호출용 fetch (테스트 주입). 기본 globalThis.fetch */
  fetch?: typeof fetch;
  /** Google ADC 공급자 (테스트 주입). 기본 google-auth-library GoogleAuth */
  googleAuth?: () => GoogleAuthLike;
  /** 재시도·로그인 실패 지연 (테스트 주입) */
  sleep?: (ms: number) => Promise<void>;
  /** 예산 계산용 시계 ms (테스트 주입) */
  clock?: () => number;
  /** DB 시각(초) 대체 — 인증 rate-limit·lease 의 고정 창 테스트용. 기본은 SQL unixepoch() */
  dbClock?: () => number;
};

type Holder = { ctx: Promise<AppContext> | null; override: AppContext | null };

// Next dev HMR 에서도 단일 연결을 유지하기 위해 globalThis 에 보관한다 (연결 재사용 전용, 잠금으로 쓰지 않음).
const holder: Holder = ((globalThis as { __aiUsageDashboardCtxV2?: Holder }).__aiUsageDashboardCtxV2 ??= {
  ctx: null,
  override: null,
});

async function createDefaultContext(): Promise<AppContext> {
  const env = readEnv();
  if (env.deployment.problem) throw new AppError('SERVICE_UNAVAILABLE');
  let db: DB;
  if (env.deployment.mode === 'cloud') {
    // Cloud: 요청/빌드가 DDL 을 자동 실행하지 않는다. 배포 전 `npm run db:migrate` 로 준비
    db = openRemoteDb(env.database.url, env.database.authToken ?? '');
    if ((await schemaVersion(db)) !== SCHEMA_VERSION) {
      db.close();
      throw new AppError('SERVICE_UNAVAILABLE');
    }
  } else {
    if (!env.database.url.startsWith('file:')) throw new AppError('SERVICE_UNAVAILABLE');
    db = await openDatabase(env.database.url);
  }
  return {
    db,
    nowMs: () => Date.now(),
    env: () => readEnv(),
    homeDir: os.homedir(),
    platform: process.platform,
  };
}

export async function getContext(): Promise<AppContext> {
  if (holder.override) return holder.override;
  if (!holder.ctx) {
    const p = createDefaultContext();
    holder.ctx = p;
    // 실패한 초기화는 캐시하지 않고 다음 요청에서 다시 시도
    p.catch(() => {
      if (holder.ctx === p) holder.ctx = null;
    });
  }
  return holder.ctx;
}

/** 테스트 전용: 컨텍스트 교체 (null 이면 해제) */
export function setContextForTests(ctx: AppContext | null): void {
  holder.override = ctx;
}

/** DB 기준 현재 시각(초) */
export async function dbNowSec(ctx: AppContext, ex: { get(sql: string): Promise<Record<string, unknown> | undefined> }): Promise<number> {
  if (ctx.dbClock) return ctx.dbClock();
  const r = await ex.get('SELECT unixepoch() AS now');
  return Number(r?.now ?? Math.floor(Date.now() / 1000));
}
