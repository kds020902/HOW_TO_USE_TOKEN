import { handleGet, searchParamsObject } from '@/server/http';
import { parseOrThrow, usageQuerySchema } from '@/server/schemas';
import { getDashboard } from '@/server/usage/dashboard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  return handleGet(req, (ctx) => getDashboard(ctx, parseOrThrow(usageQuerySchema, searchParamsObject(req.url))));
}
