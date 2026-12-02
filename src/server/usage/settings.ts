import 'server-only';

import type { SettingsDto } from '@/domain/types';
import { PROVIDERS } from '@/domain/types';
import { effectiveLocalRoot, isDirectorySync } from '../adapters/local/scanner';
import type { AppContext } from '../context';
import { applySettingsPatch, getAppSettings, listQuotas, type ValidatedSettingsPatch } from '../db/repository';
import { officialConfigured } from '../env';
import { demoStatuses, resolveLiveStreams, resolveProbeStatuses } from '../sync/streams';

export async function getSettings(ctx: AppContext): Promise<SettingsDto> {
  const env = ctx.env();
  const cloud = env.deployment.mode === 'cloud';
  const snap = await ctx.db.readSnapshot(async (tx) => {
    const settings = await getAppSettings(tx);
    const resolved = settings.demoEnabled ? null : await resolveLiveStreams(ctx, tx);
    return { settings, resolved, quotas: await listQuotas(tx) };
  });
  const statuses = snap.resolved ? snap.resolved.map((r) => r.status) : demoStatuses(env);
  // 로컬 전체 경로는 Local 설정 화면에서만 보여 준다. Cloud 는 로컬 위치를 노출하지 않는다
  const localRoots = cloud
    ? null
    : (Object.fromEntries(
        PROVIDERS.map((provider) => {
          const configured = snap.settings.roots[provider];
          const effective = effectiveLocalRoot(configured, ctx.homeDir, provider, ctx.platform);
          return [provider, { configured, effective, detected: isDirectorySync(effective) }];
        }),
      ) as NonNullable<SettingsDto['localRoots']>);
  return {
    deploymentMode: env.deployment.mode,
    agent: null,
    demoEnabled: snap.settings.demoEnabled,
    localRoots,
    officialConfigured: officialConfigured(env),
    sourceStatuses: statuses,
    probeStatuses: snap.resolved ? resolveProbeStatuses(snap.resolved) : statuses,
    // 저장된 사용자 목표를 그대로 보여 준다. Demo 화면 집계는 고정 데모 목표를 사용한다(SPEC 2.2).
    quotas: snap.quotas,
  };
}

export async function patchSettings(ctx: AppContext, patch: ValidatedSettingsPatch): Promise<SettingsDto> {
  await ctx.db.writeTx((tx) => applySettingsPatch(tx, patch, Math.floor(ctx.nowMs() / 1000)));
  return getSettings(ctx);
}
