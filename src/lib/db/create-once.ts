import { randomUUID } from 'node:crypto';

import type { RequestContext } from '@/app-layer/types';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { lockReplayKey } from '@/lib/db/replay-lock';
import { keyReused } from '@/lib/http/idempotency-key';
import { requestDigest } from '@/lib/http/request-digest';

/** Longer than a phone keeps an unsent request, and short enough to stay small. */
const KEEP_KEYS_DAYS = 90;
/** Old keys removed per create, so a create never carries a long delete. */
const OLD_KEYS_PER_CREATE = 50;

export interface CreateOnceRequest<T> {
    /** The client's `Idempotency-Key`. Without one the create simply runs. */
    key: string | null | undefined;
    /** Names the create, so one key on two routes is two different requests. */
    kind: string;
    /** Everything the caller sent, path parameters included. */
    body: Record<string, unknown>;
    /** The record as the create answers it, or null when it is gone. */
    read: (db: PrismaTx, recordId: string) => Promise<T | null>;
    recordId: (created: T) => string;
}

/**
 * `runInTenantContext` for a create that must not run twice for one key.
 *
 * The key is remembered in the create's OWN transaction, so there is no moment
 * where the record exists and its key does not. A second send waits for the
 * first (`lockReplayKey`), then answers with the record the first one made —
 * read again rather than stored, so no copy of a person's data sits here.
 *
 * The same key with a different body, or for a record deleted since, has no
 * answer to repeat and is refused: sending the record that is there would tell
 * the caller something was saved that was not.
 *
 * For a create with no key column of its own. A table that already carries
 * `clientMutationId` keeps using it.
 */
export async function createOnceInTenantContext<T>(
    ctx: RequestContext,
    request: CreateOnceRequest<T>,
    create: (db: PrismaTx) => Promise<T>,
): Promise<T> {
    const { key } = request;
    if (!key) return runInTenantContext(ctx, create);

    const digest = requestDigest(request.kind, request.body);
    return runInTenantContext(ctx, async (db) => {
        await lockReplayKey(db, ctx.tenantId, key);
        const earlier = await earlierAnswer(db, ctx, key, digest, request.read);
        if (earlier) return earlier;

        const created = await create(db);
        await db.idempotentRequest.create({
            data: { id: randomUUID(), tenantId: ctx.tenantId, key, digest, recordId: request.recordId(created) },
        });
        await forgetOldKeys(db, ctx.tenantId);
        return created;
    });
}

/**
 * The answer to a repeat, or null for a first send — for a create that has to
 * do slow or time-bound work BEFORE its transaction. A repeat must not be
 * refused because an outside source is down now, or a deadline has passed since
 * the first send was saved. The create itself still goes through
 * `createOnceInTenantContext`, which is what stops two sends at once.
 */
export async function answerToRepeat<T>(
    ctx: RequestContext,
    request: Pick<CreateOnceRequest<T>, 'key' | 'kind' | 'body' | 'read'>,
): Promise<T | null> {
    const { key } = request;
    if (!key) return null;
    const digest = requestDigest(request.kind, request.body);
    return runInTenantContext(ctx, (db) => earlierAnswer(db, ctx, key, digest, request.read));
}

async function earlierAnswer<T>(
    db: PrismaTx,
    ctx: RequestContext,
    key: string,
    digest: string,
    read: CreateOnceRequest<T>['read'],
): Promise<T | null> {
    const earlier = await db.idempotentRequest.findUnique({
        where: { tenantId_key: { tenantId: ctx.tenantId, key } },
        select: { digest: true, recordId: true },
    });
    if (!earlier) return null;
    const record = earlier.digest === digest ? await read(db, earlier.recordId) : null;
    if (!record) throw keyReused();
    return record;
}

/** SKIP LOCKED: two creates at once must not wait for each other over old rows. */
async function forgetOldKeys(db: PrismaTx, tenantId: string): Promise<void> {
    const cutoff = new Date(Date.now() - KEEP_KEYS_DAYS * 24 * 60 * 60 * 1000);
    await db.$executeRaw`
        DELETE FROM "IdempotentRequest"
        WHERE "id" IN (
            SELECT "id" FROM "IdempotentRequest"
            WHERE "tenantId" = ${tenantId} AND "createdAt" < ${cutoff}
            LIMIT ${OLD_KEYS_PER_CREATE}
            FOR UPDATE SKIP LOCKED
        )
    `;
}
