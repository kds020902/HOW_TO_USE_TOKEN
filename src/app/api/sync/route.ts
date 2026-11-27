import { getContext } from '@/server/context';
import { handleMutation } from '@/server/http';
import { parseOrThrow, syncBodySchema } from '@/server/schemas';
import { runSync } from '@/server/sync/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  // 클라이언트 요청 중단 시 신규 I/O 를 멈추고, 완료된 파일 트랜잭션은 유지한다
  return handleMutation(req, (body, r) => runSync(getContext(), parseOrThrow(syncBodySchema, body), r.signal));
}
