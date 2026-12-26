/**
 * How many bytes one farm may keep, over every `FileRecord` it owns.
 *
 * `documents/budget.ts` bounds the documents library alone. Journal photos,
 * evidence, invoices, map files, marker photos and generated registers had a
 * per-FILE cap and no total, so one farm could fill a disk every other farm
 * (and two other products) writes to. This is the total. It holds in both
 * billing modes: a plan limit would bind nobody self-hosted, and what needs
 * protecting is the disk rather than revenue.
 *
 * ## Two checks, and only one of them decides
 *
 * `reserveTenantStorage` is the authority. `FileRepository.createPending`
 * calls it on the caller's transaction, under a per-farm lock, so every path
 * that mints a record is covered and two uploads arriving together cannot both
 * fit into the same remaining space. `assertTenantStorageRoom` is the same
 * question asked early, before a full farm's upload is scanned, decoded and
 * written; it takes no lock and settles nothing.
 *
 * ## What is counted
 *
 * Every row whose bytes should still exist: PENDING and STORED, soft-deleted
 * ones included, because a soft delete keeps its object. DELETED and FAILED
 * rows have none. A profile photo and a farm logo have no `FileRecord`; each is
 * one fixed key that replaces itself, so they are bounded already. Photos and
 * recordings in messages and channels have none either and DO add up. They
 * belong to a person rather than a farm, so `person-media-quota.ts` bounds them
 * per person.
 */
import { env } from '@/env';
import { withTenantDb, type PrismaTx } from '@/lib/db-context';
import { codedClientError } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { getStorageProvider } from '@/lib/storage';

/**
 * 5 GiB. More than twice the documents ceiling, which counts towards it. Read
 * free space ON THE HOST before raising it: the volume is on the boot disk.
 */
export const DEFAULT_TENANT_STORAGE_LIMIT_BYTES = 5 * 1024 * 1024 * 1024;

/**
 * The ceiling in force. The default lives here and not in `env.ts` for the
 * reason `documentStorageLimitBytes` gives: tests skip env validation, and a
 * zod default is skipped with it.
 */
export function tenantStorageLimitBytes(): number {
    const configured = env.TENANT_STORAGE_LIMIT_BYTES;
    if (typeof configured === 'number' && Number.isFinite(configured) && configured > 0) {
        return configured;
    }
    return DEFAULT_TENANT_STORAGE_LIMIT_BYTES;
}

function assertRoom(usedBytes: number, incomingBytes: number): void {
    const limitBytes = tenantStorageLimitBytes();
    if (usedBytes + incomingBytes <= limitBytes) return;
    // 413 and not 403: an offline queue reads 401/403 as "this session was
    // refused" and stops, so one photo would hold up every mark behind it. A
    // full farm refuses the FILE.
    throw codedClientError(413, 'STORAGE_QUOTA_EXCEEDED', 'This farm has used all of its file storage.', {
        usedBytes: String(usedBytes),
        limitBytes: String(limitBytes),
        incomingBytes: String(incomingBytes),
    });
}

/** Bytes this farm holds now. `::bigint` because the sum passes 2^31. */
export async function readTenantStorageBytes(db: PrismaTx, tenantId: string): Promise<number> {
    const rows = await db.$queryRaw<Array<{ total: bigint }>>`
        SELECT COALESCE(SUM("sizeBytes"), 0)::bigint AS total
        FROM "FileRecord"
        WHERE "tenantId" = ${tenantId}
          AND "status" NOT IN ('DELETED', 'FAILED')
    `;
    return Number(rows[0]?.total ?? 0);
}

/** Serialises everything that adds to, or decides about, one farm's bytes. */
export async function lockTenantStorage(db: PrismaTx, tenantId: string): Promise<void> {
    await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`storage:${tenantId}`}))`;
}

/**
 * Refuse the record about to be created if it would take the farm past its
 * ceiling. Call INSIDE the transaction that creates it: the lock is held until
 * that transaction ends, so the next upload's sum includes this one.
 */
export async function reserveTenantStorage(
    db: PrismaTx,
    tenantId: string,
    incomingBytes: number,
): Promise<void> {
    await lockTenantStorage(db, tenantId);
    assertRoom(await readTenantStorageBytes(db, tenantId), incomingBytes);
}

/**
 * The early answer, before any bytes are scanned, decoded or written. Opens
 * its own transaction, so never call it from inside one.
 */
export async function assertTenantStorageRoom(tenantId: string, incomingBytes: number): Promise<void> {
    assertRoom(await withTenantDb(tenantId, (db) => readTenantStorageBytes(db, tenantId)), incomingBytes);
}

/**
 * Run the transaction that records already-written objects, and delete those
 * objects if it fails. Without this a refused or rolled-back write leaves
 * bytes no row names: invisible to the ceiling above and to every purge.
 */
export async function recordingStoredObjects<T>(
    tenantId: string,
    pathKeys: readonly string[],
    record: () => Promise<T>,
): Promise<T> {
    try {
        return await record();
    } catch (err) {
        for (const pathKey of pathKeys) await discardUnrecordedObject(tenantId, pathKey);
        throw err;
    }
}

/**
 * Delete an object unless a row names it.
 *
 * An error is not proof of a rollback: a connection lost during COMMIT reports
 * a failure for a write that landed. So the row is looked for first, under the
 * storage lock, which a transaction that called `createPending` holds until
 * its outcome is settled. When the lookup itself fails the bytes STAY: an
 * orphan costs disk, and the other mistake destroys a farm's file.
 */
export async function discardUnrecordedObject(tenantId: string, pathKey: string): Promise<void> {
    try {
        const recorded = await withTenantDb(tenantId, async (db) => {
            await lockTenantStorage(db, tenantId);
            // Raw, so a soft-deleted row counts as naming its object.
            const rows = await db.$queryRaw<Array<{ id: string }>>`
                SELECT "id" FROM "FileRecord"
                WHERE "tenantId" = ${tenantId} AND "pathKey" = ${pathKey} LIMIT 1
            `;
            return rows.length > 0;
        });
        if (!recorded) await getStorageProvider().delete(pathKey);
    } catch (err) {
        logger.warn('storage.unrecorded_object_kept', {
            component: 'storage-quota',
            tenantId,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}
