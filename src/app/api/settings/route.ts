import { AppError } from '@/server/errors';
import { handleGet, handleMutation, searchParamsObject } from '@/server/http';
import { validateSettingsPatch } from '@/server/schemas';
import { tryAcquire } from '@/server/sync/mutex';
import { getSettings, patchSettings } from '@/server/usage/settings';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  return handleGet(req, (ctx) => {
    if (Object.keys(searchParamsObject(req.url)).length > 0) throw new AppError('INVALID_INPUT');
    return getSettings(ctx);
  });
}

export async function PATCH(req: Request): Promise<Response> {
  return handleMutation(req, async (ctx, body) => {
    const patch = validateSettingsPatch(body, ctx.platform);
    const cloud = ctx.env().deployment.mode === 'cloud';
    // Cloud 는 서버 로컬 경로를 수정하지 않는다
    if (cloud && patch.localRoots) throw new AppError('MODE_UNSUPPORTED');
    if (cloud) return patchSettings(ctx, patch); // Cloud 설정 쓰기는 자체의 짧은 DB tx 로 보호 (공식 sync 중에도 허용)
    // Local: 설정 쓰기는 sync·probe 와 같은 프로세스 mutex 를 공유한다
    const release = tryAcquire();
    if (!release) throw new AppError('SYNC_IN_PROGRESS');
    try {
      return await patchSettings(ctx, patch);
    } finally {
      release();
    }
  });
}
