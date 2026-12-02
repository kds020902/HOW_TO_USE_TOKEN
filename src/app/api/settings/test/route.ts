import { handleMutation } from '@/server/http';
import { parseOrThrow, testBodySchema } from '@/server/schemas';
import { runConnectionTest } from '@/server/sync/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function POST(req: Request): Promise<Response> {
  return handleMutation(req, (ctx, body) => runConnectionTest(ctx, parseOrThrow(testBodySchema, body)));
}
