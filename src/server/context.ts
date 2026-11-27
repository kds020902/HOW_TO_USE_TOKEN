import 'server-only';

import os from 'node:os';
import { openDatabase, type DB } from './db/connection';
import { readEnv, type EnvConfig } from './env';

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
};

type Holder = { ctx: AppContext | null; override: AppContext | null };

// Next dev HMR 에서도 단일 연결을 유지하기 위해 globalThis 에 보관한다.
const holder: Holder = ((globalThis as { __aiUsageDashboardCtx?: Holder }).__aiUsageDashboardCtx ??= {
  ctx: null,
  override: null,
});

export function getContext(): AppContext {
  if (holder.override) return holder.override;
  if (!holder.ctx) {
    holder.ctx = {
      db: openDatabase(),
      nowMs: () => Date.now(),
      env: () => readEnv(),
      homeDir: os.homedir(),
      platform: process.platform,
    };
  }
  return holder.ctx;
}

/** 테스트 전용: 컨텍스트 교체 (null 이면 해제) */
export function setContextForTests(ctx: AppContext | null): void {
  holder.override = ctx;
}
