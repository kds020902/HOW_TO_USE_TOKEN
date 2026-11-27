import 'server-only';

import type { SettingsDto } from '@/domain/types';
import { PROVIDERS } from '@/domain/types';
import { effectiveLocalRoot, isDirectorySync } from '../adapters/local/scanner';
import type { AppContext } from '../context';
import { applySettingsPatch, getAppSettings, listQuotas, type ValidatedSettingsPatch } from '../db/repository';
import { officialConfigured } from '../env';
import { demoStatuses, resolveLiveStreams, resolveProbeStatuses } from '../sync/streams';

export function getSettings(ctx: AppContext): SettingsDto {
  return ctx.db.transaction((): SettingsDto => {
    const settings = getAppSettings(ctx.db);
    const env = ctx.env();
    const resolved = settings.demoEnabled ? null : resolveLiveStreams(ctx);
    const statuses = resolved ? resolved.map((r) => r.status) : demoStatuses(env);
    const localRoots = Object.fromEntries(
      PROVIDERS.map((provider) => {
        const configured = settings.roots[provider];
        const effective = effectiveLocalRoot(configured, ctx.homeDir, provider, ctx.platform);
        return [provider, { configured, effective, detected: isDirectorySync(effective) }];
      }),
    ) as SettingsDto['localRoots'];
    return {
      demoEnabled: settings.demoEnabled,
      localRoots,
      officialConfigured: officialConfigured(env),
      sourceStatuses: statuses,
      probeStatuses: resolved ? resolveProbeStatuses(ctx, resolved) : statuses,
      // 저장된 사용자 목표를 그대로 보여 준다. Demo 화면 집계는 고정 데모 목표를 사용한다(SPEC 2.2).
      quotas: listQuotas(ctx.db),
    };
  })();
}

export function patchSettings(ctx: AppContext, patch: ValidatedSettingsPatch): SettingsDto {
  applySettingsPatch(ctx.db, patch, Math.floor(ctx.nowMs() / 1000));
  return getSettings(ctx);
}
