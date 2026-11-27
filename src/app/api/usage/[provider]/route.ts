import { isProvider } from '@/domain/types';
import { getContext } from '@/server/context';
import { AppError } from '@/server/errors';
import { handleGet, searchParamsObject } from '@/server/http';
import { parseOrThrow, providerQuerySchema } from '@/server/schemas';
import { getProviderDetail } from '@/server/usage/provider';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request, ctx: { params: Promise<{ provider: string }> }): Promise<Response> {
  return handleGet(req, async () => {
    const { provider } = await ctx.params;
    if (!isProvider(provider)) throw new AppError('PROVIDER_NOT_FOUND');
    const query = parseOrThrow(providerQuerySchema, searchParamsObject(req.url));
    return getProviderDetail(getContext(), provider, query);
  });
}
