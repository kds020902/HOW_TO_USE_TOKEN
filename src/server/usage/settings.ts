import 'server-only';

import fs from 'node:fs';
import path from 'node:path';
import type { Provider, SettingsDto, SourceStatus } from '@/domain/types';
import { PROVIDERS } from '@/domain/types';
import type { AppContext } from '../context';
import { applySettingsPatch, getAppSettings, listQuotas, type ValidatedSettingsPatch } from '../db/repository';
import { officialConfigured } from '../env';
import { demoStatuses, resolveLiveStreams } from '../sync/streams';

/** 기본 로그 root (SPEC 2.5): 홈 아래 .claude / .codex / .gemini. 설정 키 gpt 는 Codex root */
export function defaultLocalRoot(homeDir: string, provider: Provider, platform: NodeJS.Platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const dir = provider === 'claude' ? '.claude' : provider === 'gpt' ? '.codex' : '.gemini';
  return p.join(homeDir, dir);
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 연결 검증(probe) 상태: Phase 1 에서는 구현된 어댑터가 없어 수집 상태와 같은 not_configured 를 보고 */
function probeStatusesFrom(statuses: SourceStatus[]): SourceStatus[] {
  return statuses.map((s) => ({ ...s, lastAttemptUtc: null, lastSuccessUtc: null, coverage: null, error: null }));
}

export function getSettings(ctx: AppContext): SettingsDto {
  return ctx.db.transaction((): SettingsDto => {
    const settings = getAppSettings(ctx.db);
    const env = ctx.env();
    const statuses = settings.demoEnabled ? demoStatuses(env) : resolveLiveStreams(ctx.db, env).map((r) => r.status);
    const localRoots = Object.fromEntries(
      PROVIDERS.map((provider) => {
        const configured = settings.roots[provider];
        const effective = configured ?? defaultLocalRoot(ctx.homeDir, provider, ctx.platform);
        return [provider, { configured, effective, detected: isDirectory(effective) }];
      }),
    ) as SettingsDto['localRoots'];
    // 저장된 사용자 목표를 그대로 보여 준다. Demo 화면 집계는 고정 데모 목표를 사용한다(SPEC 2.2).
    const quotas = listQuotas(ctx.db);
    return {
      demoEnabled: settings.demoEnabled,
      localRoots,
      officialConfigured: officialConfigured(env),
      sourceStatuses: statuses,
      probeStatuses: probeStatusesFrom(statuses),
      quotas,
    };
  })();
}

export function patchSettings(ctx: AppContext, patch: ValidatedSettingsPatch): SettingsDto {
  applySettingsPatch(ctx.db, patch, Math.floor(ctx.nowMs() / 1000));
  return getSettings(ctx);
}
