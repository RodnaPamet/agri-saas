import type { PrismaTx } from '@/lib/db-context';

/**
 * Serialise two sends of ONE `Idempotency-Key`, for the rest of the caller's
 * transaction.
 *
 * Take it FIRST, then look the key up: the second send waits for the first to
 * commit and then finds its row. Without it both miss the lookup, and the loser
 * fails on whatever it meets before the unique index — for a blend, on stock
 * the winner has just consumed.
 *
 * Always the first lock in the transaction, before the stock and audit locks,
 * so the order is the same everywhere.
 */
export async function lockReplayKey(db: PrismaTx, tenantId: string, key: string): Promise<void> {
    await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`replay:${tenantId}:${key}`}))`;
}
