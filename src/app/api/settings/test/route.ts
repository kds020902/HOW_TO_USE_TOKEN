import { getContext } from '@/server/context';
import { handleMutation } from '@/server/http';
import { parseOrThrow, testBodySchema } from '@/server/schemas';
import { runConnectionTest } from '@/server/sync/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  return handleMutation(req, (body) => runConnectionTest(getContext(), parseOrThrow(testBodySchema, body)));
}
