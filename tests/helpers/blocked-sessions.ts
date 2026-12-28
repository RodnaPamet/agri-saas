import type { PrismaClient } from '@prisma/client';

/** Wait until `n` sessions of this database are blocked on a lock. */
export async function blockedSessions(db: PrismaClient, n: number): Promise<void> {
    for (let i = 0; i < 100; i += 1) {
        const [row] = await db.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
        if (row!.n >= n) return;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`never saw ${n} blocked session(s): the two verbs did not overlap`);
}
