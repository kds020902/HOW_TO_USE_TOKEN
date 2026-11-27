import { getContext } from '@/server/context';
import { AppError } from '@/server/errors';
import { handleGet, handleMutation, searchParamsObject } from '@/server/http';
import { validateSettingsPatch } from '@/server/schemas';
import { tryAcquire } from '@/server/sync/mutex';
import { getSettings, patchSettings } from '@/server/usage/settings';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  return handleGet(req, () => {
    if (Object.keys(searchParamsObject(req.url)).length > 0) throw new AppError('INVALID_INPUT');
    return getSettings(getContext());
  });
}

export async function PATCH(req: Request): Promise<Response> {
  return handleMutation(req, (body) => {
    const ctx = getContext();
    const patch = validateSettingsPatch(body, ctx.platform);
    // 설정 쓰기는 sync·probe 와 같은 mutex 를 공유한다
    const release = tryAcquire();
    if (!release) throw new AppError('SYNC_IN_PROGRESS');
    try {
      return patchSettings(ctx, patch);
    } finally {
      release();
    }
  });
}
