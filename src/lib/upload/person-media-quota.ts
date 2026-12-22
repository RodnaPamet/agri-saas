/**
 * How many bytes of chat media one PERSON may keep.
 *
 * A photo in a direct message and a photo or voice note in a channel have no
 * `FileRecord`, because they belong to a person and that table belongs to a
 * farm. So the farm's storage ceiling (`storage-quota.ts`) does not see them,
 * and an hourly upload limit bounds how fast they arrive, not how much stays.
 * This is the total, over both, counted from the rows that name the objects.
 *
 * The same two steps as the farm's ceiling. `reserveChatMedia` decides, inside
 * the transaction that inserts the message, under a lock on the person.
 * `assertChatMediaRoom` asks early, before a file is scanned and decoded, and
 * settles nothing.
 *
 * Both run as the person: `direct_message_select` shows them their own
 * messages and `channel_post_select` every post, and the sum names their id.
 */
import { runInUserContext, type PrismaTx } from '@/lib/db-context';
import { codedClientError } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { getStorageProvider } from '@/lib/storage';
import type { UserContext } from '@/app-layer/types';

/**
 * 1 GiB: over a thousand photographs, which are scaled down before they are
 * stored. Generous on purpose, because a channel post cannot be deleted by its
 * author, so for those the way out is support.
 */
export const PERSON_CHAT_MEDIA_LIMIT_BYTES = 1024 * 1024 * 1024;

async function chatMediaBytes(db: PrismaTx, userId: string): Promise<number> {
    const rows = await db.$queryRaw<Array<{ total: bigint }>>`
        SELECT (
            (SELECT COALESCE(SUM("attachmentBytes"), 0) FROM "DirectMessage"
             WHERE "senderUserId" = ${userId} AND "attachmentKey" IS NOT NULL)
          + (SELECT COALESCE(SUM("attachmentBytes"), 0) FROM "ChannelPost"
             WHERE "authorUserId" = ${userId} AND "attachmentKey" IS NOT NULL)
        )::bigint AS total
    `;
    return Number(rows[0]?.total ?? 0);
}

/** Held until the transaction ends, so the next send's sum includes this one. */
async function lockPerson(db: PrismaTx, userId: string): Promise<void> {
    await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`chat-media:${userId}`}))`;
}

function assertRoom(usedBytes: number, incomingBytes: number): void {
    if (usedBytes + incomingBytes <= PERSON_CHAT_MEDIA_LIMIT_BYTES) return;
    throw codedClientError(
        413,
        'CHAT_MEDIA_QUOTA_EXCEEDED',
        'You have used all of your space for photos and recordings in messages and channels.',
        {
            usedBytes: String(usedBytes),
            limitBytes: String(PERSON_CHAT_MEDIA_LIMIT_BYTES),
            incomingBytes: String(incomingBytes),
        },
    );
}

export async function reserveChatMedia(db: PrismaTx, userId: string, incomingBytes: number): Promise<void> {
    await lockPerson(db, userId);
    assertRoom(await chatMediaBytes(db, userId), incomingBytes);
}

/** Opens its own transaction, so never call it from inside one. */
export async function assertChatMediaRoom(ctx: UserContext, incomingBytes: number): Promise<void> {
    assertRoom(await runInUserContext(ctx, (db) => chatMediaBytes(db, ctx.userId)), incomingBytes);
}

/**
 * Run the transaction that records an already-written object, and delete the
 * object if it fails: bytes no row names are counted by nothing.
 *
 * An error is not proof of a rollback (a connection lost during COMMIT reports
 * one for a write that landed), so the row is looked for first, under the lock
 * the write held. When the lookup itself fails the bytes stay.
 */
export async function recordingChatMedia<T>(
    ctx: UserContext,
    attachmentKey: string,
    record: () => Promise<T>,
): Promise<T> {
    try {
        return await record();
    } catch (err) {
        try {
            const recorded = await runInUserContext(ctx, async (db) => {
                await lockPerson(db, ctx.userId);
                const rows = await db.$queryRaw<Array<{ id: string }>>`
                    SELECT "id" FROM "DirectMessage" WHERE "attachmentKey" = ${attachmentKey}
                    UNION ALL
                    SELECT "id" FROM "ChannelPost" WHERE "attachmentKey" = ${attachmentKey}
                    LIMIT 1
                `;
                return rows.length > 0;
            });
            if (!recorded) await getStorageProvider().delete(attachmentKey);
        } catch (cleanupErr) {
            logger.warn('storage.unrecorded_object_kept', {
                component: 'person-media-quota',
                error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
            });
        }
        throw err;
    }
}
