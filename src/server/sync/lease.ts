import 'server-only';

import { randomUUID } from 'node:crypto';
import { dbNowSec, type AppContext } from '../context';
import type { Executor } from '../db/connection';

// Cloud 공식 동기화 분산 lease (docs/SPEC_V2.md 2.2)
// - run_leases('official_sync'): DB 시각으로 소유자 UUID 와 증가 fencing token 발급
// - expires_at <= now 일 때만 원자적으로 획득, 기본 300초 만료
// - 매 checkpoint / publish / 오류 상태 쓰기는 같은 tx 에서 owner+fence+만료를 검사 (assertLease)
// - 해제는 같은 소유자를 조건으로 만료값만 갱신 (fence 재사용 없음)

export const OFFICIAL_LEASE = 'official_sync';
export const LEASE_TTL_SEC = 300;

export type Lease = { name: string; owner: string; fence: number };

export class LeaseLostError extends Error {
  constructor() {
    super('LEASE_LOST');
    this.name = 'LeaseLostError';
  }
}

/** 획득 성공 시 Lease, 다른 소유자가 유효하게 보유 중이면 null */
export async function acquireLease(ctx: AppContext, name = OFFICIAL_LEASE, ttlSec = LEASE_TTL_SEC): Promise<Lease | null> {
  const owner = randomUUID();
  return ctx.db.writeTx(async (tx) => {
    const now = await dbNowSec(ctx, tx);
    // 없으면 생성, 만료된 경우에만 소유권 이전 + fence 증가 (한 문장으로 원자적)
    await tx.run(
      `INSERT INTO run_leases(name, owner, fence, expires_at_utc) VALUES (?, ?, 1, ?)
       ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, fence = run_leases.fence + 1,
         expires_at_utc = excluded.expires_at_utc
       WHERE run_leases.expires_at_utc <= ?`,
      [name, owner, now + ttlSec, now],
    );
    const row = await tx.get('SELECT owner, fence FROM run_leases WHERE name = ?', [name]);
    if (!row || row.owner !== owner) return null;
    return { name, owner, fence: Number(row.fence) };
  });
}

/** 열린 write tx 안에서 소유권(owner + fence + 미만료)을 확인한다. 잃었으면 LeaseLostError */
export async function assertLease(ctx: AppContext, tx: Executor, lease: Lease): Promise<void> {
  const now = await dbNowSec(ctx, tx);
  const row = await tx.get('SELECT owner, fence, expires_at_utc FROM run_leases WHERE name = ?', [lease.name]);
  if (!row || row.owner !== lease.owner || Number(row.fence) !== lease.fence || Number(row.expires_at_utc) <= now)
    throw new LeaseLostError();
}

/** 같은 소유자·fence 일 때만 만료값을 현재로 갱신해 해제한다 */
export async function releaseLease(ctx: AppContext, lease: Lease): Promise<void> {
  await ctx.db.writeTx(async (tx) => {
    const now = await dbNowSec(ctx, tx);
    await tx.run('UPDATE run_leases SET expires_at_utc = ? WHERE name = ? AND owner = ? AND fence = ?', [
      now,
      lease.name,
      lease.owner,
      lease.fence,
    ]);
  });
}
