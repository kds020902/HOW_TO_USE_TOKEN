import { getContext } from '@/server/context';
import { handleMutation } from '@/server/http';
import { parseOrThrow, syncBodySchema } from '@/server/schemas';
import { runSync } from '@/server/sync/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  return handleMutation(req, (body) => runSync(getContext(), parseOrThrow(syncBodySchema, body)));
}
