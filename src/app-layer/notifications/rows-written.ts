/**
 * Which of these rows did MY `createMany` write? (#2929)
 *
 * `createMany` with `skipDuplicates` answers a count and no names, so when two
 * runs of one sweep overlap neither can tell its own rows from the other's by
 * `dedupeKey` — and both would push. Rows carry an id minted by the run, and
 * the ids that are in the table are the ones that run wrote.
 *
 * The read happens only when the count is short, which is only in that overlap.
 */
import type { PrismaClient } from '@prisma/client';

/**
 * An id for a row a run mints itself. Without the hyphens: the live stream
 * hands a row's id back as `Last-Event-ID`, and the catch-up accepts 20 to 32
 * letters and digits only (`replayNotificationIdsAfter`), so a plain UUID
 * would replay nothing after a reconnect.
 */
export function newRowId(): string {
    return crypto.randomUUID().replaceAll('-', '');
}

export async function rowsWrittenBy<T extends { id: string }>(
    db: Pick<PrismaClient, 'notification'>,
    rows: readonly T[],
    count: number,
): Promise<readonly T[]> {
    if (count === rows.length) return rows;
    if (count === 0) return [];
    const mine = await db.notification.findMany({
        where: { id: { in: rows.map((r) => r.id) } },
        select: { id: true },
        take: rows.length,
    });
    const ids = new Set(mine.map((m) => m.id));
    return rows.filter((r) => ids.has(r.id));
}
