/**
 * Deletes one direct conversation that is past its retention period, with its
 * stored photographs (owner ruling OD65, 2026-12-22). `personal-data-retention`
 * chooses the conversations and is the only caller.
 *
 * ## The photograph goes first, its row after it
 *
 * A message row is the only record of where its photograph is stored. If the
 * row went first and the process stopped before the file was deleted, nothing
 * would ever find that file again. So the file is deleted while the row still
 * exists, and the row goes in the transaction that follows:
 *
 *   - a file that cannot be deleted keeps its message and its conversation, is
 *     logged, fails the run, and is tried again the next day;
 *   - the messages whose files DID go are deleted in the same transaction, so
 *     no message is left showing a photograph that is not there;
 *   - if the process stops, or the commit fails, between the file and the row,
 *     the conversation is still past its period. The next run takes it again,
 *     and deleting a file that is already gone succeeds in both providers.
 *
 * Account erasure and `deleteDirectMessage` do it the other way round (row,
 * then file, best effort) because their row STAYS, for the other person, and
 * must stop serving at once. Here nothing stays.
 *
 * ## Under the lock every send takes
 *
 * `sendDirectMessage` and the photo path lock or update the conversation row,
 * so with that row locked here a new message either landed first, and the
 * question asked again below answers "keep", or waits and then fails, because
 * its conversation is gone. Without the second question the photographs of a
 * conversation somebody had just revived would be gone.
 *
 * A REPORT takes no lock on the conversation, and must not: filing one is a
 * legal duty and may not wait for this. So the question is asked before EVERY
 * file and once more in the statement that deletes the rows. A report filed
 * part-way stops the deletion where it stands: what is already gone stays gone,
 * with its row, and the rest is kept until the report is decided. The same
 * holds for a message that lands between two transactions of a conversation
 * with more photographs than one transaction takes.
 *
 * Participants, messages, reactions and anything else hanging from them go by
 * the foreign keys' cascade; `direct-conversation-retention.test.ts` reads the
 * live constraints, so a new table that would stop the delete fails there.
 */
import { Prisma } from '@prisma/client';

import type { prisma as defaultPrisma } from '@/lib/prisma';
import { logger } from '@/lib/observability/logger';
import { getStorageProvider } from '@/lib/storage';

/** Files deleted per transaction, so none holds its lock for long. */
export const PHOTOS_PER_TRANSACTION = 50;
const TX_TIMEOUT_MS = 60_000;

/** `kept`: no longer due. `failed`: a file could not be deleted; tried again tomorrow. */
export type ConversationOutcome = 'deleted' | 'kept' | 'failed';

export async function deleteDirectConversation(
    db: typeof defaultPrisma,
    id: string,
    due: Prisma.Sql,
    photosPerTransaction: number = PHOTOS_PER_TRANSACTION,
): Promise<ConversationOutcome> {
    for (;;) {
        const step = await db.$transaction(async (tx): Promise<ConversationOutcome | 'more'> => {
            await tx.$queryRaw(Prisma.sql`SELECT 1 AS one FROM "Conversation" WHERE "id" = ${id} FOR UPDATE`);
            // Each asking is a new statement, so it sees a message or a report
            // that arrived since the last one.
            const stillDue = async () => (await tx.$queryRaw<unknown[]>(
                Prisma.sql`SELECT 1 AS one FROM "Conversation" WHERE "id" = ${id} AND ${due}`)).length === 1;

            const photos = await tx.$queryRaw<{ id: string; attachmentKey: string }[]>(Prisma.sql`
                SELECT "id", "attachmentKey" FROM "DirectMessage"
                WHERE "conversationId" = ${id} AND "attachmentKey" IS NOT NULL
                LIMIT ${photosPerTransaction}`);
            const destroyed: string[] = [];
            let failed = 0;
            let kept = false;
            for (const photo of photos) {
                if (!(await stillDue())) { kept = true; break; }
                try {
                    await getStorageProvider().delete(photo.attachmentKey);
                    destroyed.push(photo.id);
                } catch {
                    failed += 1; // the row keeps the key
                }
            }
            if (!kept && failed === 0 && photos.length < photosPerTransaction) {
                const gone = await tx.$executeRaw(
                    Prisma.sql`DELETE FROM "Conversation" WHERE "id" = ${id} AND ${due}`);
                if (gone === 1) return 'deleted';
                kept = true;
            }
            if (destroyed.length > 0) {
                await tx.$executeRaw(Prisma.sql`
                    DELETE FROM "DirectMessage" WHERE "id" IN (${Prisma.join(destroyed)})`);
            }
            if (failed > 0) {
                logger.error('personal-data-retention.photo_delete_failed', {
                    component: 'personal-data-retention', conversationId: id, failed, destroyed: destroyed.length,
                });
                return 'failed';
            }
            return kept ? 'kept' : 'more';
        }, { timeout: TX_TIMEOUT_MS, maxWait: 10_000 });
        if (step !== 'more') return step;
    }
}
