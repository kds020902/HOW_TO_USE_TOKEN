import { isProvider } from '@/domain/types';
import { AppError } from '@/server/errors';
import { handleGet, searchParamsObject } from '@/server/http';
import { parseOrThrow, providerQuerySchema } from '@/server/schemas';
import { getProviderDetail } from '@/server/usage/provider';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request, route: { params: Promise<{ provider: string }> }): Promise<Response> {
  return handleGet(req, async (ctx) => {
    const { provider } = await route.params;
    if (!isProvider(provider)) throw new AppError('PROVIDER_NOT_FOUND');
    return getProviderDetail(ctx, provider, parseOrThrow(providerQuerySchema, searchParamsObject(req.url)));
  });
}
