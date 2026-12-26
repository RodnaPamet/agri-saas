/**
 * Erasing a deleted farm for good (owner decision 2026-12-23), 30 days after
 * `Tenant.deletedAt`. WHAT happens to each table is in
 * `@/lib/privacy/farm-erasure-registry`; this file is how.
 *
 * ## Many short transactions, not one
 *
 * `eraseAccount` is one transaction because a half-erased account is still
 * visible. A deleted farm is not: it has been unreachable for 30 days, and its
 * telemetry, readings and audit trail can be millions of rows, which one
 * transaction would hold a connection and locks for. So each step commits on
 * its own, does nothing when repeated, and a run that stops anywhere is
 * finished by the next one. `erasedAt`, written last after re-checking that no
 * row is left, is the only claim that a farm is gone.
 *
 * ## Objects before their rows
 *
 * `eraseAccount` deletes storage after COMMIT, which loses track of an object
 * whose deletion fails. Here the row IS the list of what is left to delete, so
 * a `FileRecord` goes only once its object has gone, and a failed deletion is
 * found again by the next run without a second ledger.
 *
 * ## Raw SQL throughout
 *
 * Not for speed alone. A model write through the client is audited, and the
 * entry would be a new record in the very trail being removed. Table names
 * come from the registry, never from input.
 */
import { randomUUID } from 'node:crypto';

import { Prisma } from '@prisma/client';

import { appendPlatformAuditEntryOnTx } from '@/lib/audit/platform-audit-writer';
import { farmLogoStorageKey } from '@/lib/farm-identity/farm-logo';
import { logger } from '@/lib/observability/logger';
import prisma from '@/lib/prisma';
import {
    FARM_COLUMN_EXCEPTIONS,
    FARM_DELETE_MODELS,
    orderForDeletion,
    type TableEdge,
} from '@/lib/privacy/farm-erasure-registry';
import { FARM_RETENTION_DAYS } from '@/lib/privacy/farm-retention';
import { clearTenantDekCache, clearTenantPreviousDekCache } from '@/lib/security/tenant-key-manager';
import { getProviderByName, getStorageProvider, type StorageProviderType } from '@/lib/storage';

import { DiaryUnreadable } from '@/app-layer/reports/pdf/farm-record-diary';
import { keepFarmDiary } from './farm-diary-archive';
import { withdrawFarmPublicationOnTx } from './public-farm-profile';

/** Rows per statement, each in its own transaction. */
const CHUNK = 2_000;
/** Stored objects per page. Each is a call to the storage backend. */
const FILE_PAGE = 200;
/**
 * Passes over the tables before giving up for today. A background job can
 * still write a row for a deleted farm, so one pass may leave something behind.
 */
const MAX_PASSES = 3;
const DAY_MS = 86_400_000;

export type FarmErasureBlock =
    | 'ACTIVE_SUBSCRIPTION'
    | 'DIARY_NOT_SAVED'
    | 'STORAGE_DELETE_FAILED'
    | 'ROWS_REMAIN'
    | 'UNEXPECTED_ERROR';

/** A farm that cannot be erased yet, with the reason that is recorded. */
export class FarmErasureBlocked extends Error {
    constructor(readonly reason: FarmErasureBlock, detail: string) {
        super(detail);
        this.name = 'FarmErasureBlocked';
    }
}

export interface FarmErasureOutcome {
    readonly applied: boolean;
    /** Rows deleted per model, for this run. Counts only. */
    readonly deleted: Readonly<Record<string, number>>;
    readonly objects: number;
}

export interface FarmErasureReading {
    readonly due: number;
    /** Of those, how many a live subscription would hold back. */
    readonly heldBySubscription: number;
}

export function farmRetentionCutoff(now: Date): Date {
    return new Date(now.getTime() - FARM_RETENTION_DAYS * DAY_MS);
}

/** A subscription Stripe would still bill. Matches `mapStripeStatus`. */
const LIVE_SUBSCRIPTION = Prisma.sql`
    EXISTS (SELECT 1 FROM "BillingAccount" b
             WHERE b."tenantId" = t."id"
               AND b."stripeSubscriptionId" IS NOT NULL
               AND b."status"::text <> 'CANCELED')`;

/** The dry-run reading: how many farms are due. Changes nothing, names nobody. */
export async function countFarmsDueForErasure(now: Date): Promise<FarmErasureReading> {
    const [row] = await prisma.$queryRaw<{ due: bigint; held: bigint }[]>(Prisma.sql`
        SELECT count(*) AS due, count(*) FILTER (WHERE ${LIVE_SUBSCRIPTION}) AS held
          FROM "Tenant" t
         WHERE t."deletedAt" <= ${farmRetentionCutoff(now)} AND t."erasedAt" IS NULL`);
    return { due: Number(row!.due), heldBySubscription: Number(row!.held) };
}

/** Oldest first, but behind every farm that has failed fewer times (#2574). */
export async function findFarmsDueForErasure(now: Date, take: number): Promise<string[]> {
    const rows = await prisma.tenant.findMany({
        where: { deletedAt: { lte: farmRetentionCutoff(now) }, erasedAt: null },
        orderBy: [{ erasureAttempts: 'asc' }, { deletedAt: 'asc' }],
        take,
        select: { id: true },
    });
    return rows.map((r) => r.id);
}

/** Records a failed attempt. Never throws: it runs while handling a failure. */
export async function recordFarmErasureBlocked(tenantId: string, reason: FarmErasureBlock): Promise<void> {
    try {
        await prisma.$executeRaw`
            UPDATE "Tenant"
               SET "erasureAttempts" = "erasureAttempts" + 1,
                   "erasureLastAttemptAt" = ${new Date()},
                   "erasureBlockedReason" = ${reason}
             WHERE "id" = ${tenantId} AND "erasedAt" IS NULL`;
    } catch (err) {
        logger.warn('farm-erasure.record_blocked_failed', {
            component: 'farm-erasure',
            tenantId,
            error: err instanceof Error ? err.name : 'unknown',
        });
    }
}

/**
 * Marks the erasure as begun, after re-reading everything under the farm's row
 * lock. From this commit a restore is refused by the database, so nothing below
 * needs to ask again whether the farm is still deleted.
 */
async function beginErasure(tenantId: string, now: Date): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
        const [farm] = await tx.$queryRaw<{ deletedAt: Date | null; erasedAt: Date | null }[]>`
            SELECT "deletedAt", "erasedAt" FROM "Tenant" WHERE "id" = ${tenantId} FOR UPDATE`;
        if (!farm?.deletedAt || farm.erasedAt || farm.deletedAt > farmRetentionCutoff(now)) return false;

        const [billing] = await tx.$queryRaw<{ live: boolean }[]>(
            Prisma.sql`SELECT ${LIVE_SUBSCRIPTION} AS live FROM "Tenant" t WHERE t."id" = ${tenantId}`,
        );
        if (billing!.live) {
            throw new FarmErasureBlocked(
                'ACTIVE_SUBSCRIPTION',
                'the farm still has a subscription at Stripe; cancel it there first',
            );
        }
        await tx.$executeRaw`
            UPDATE "Tenant" SET "erasureStartedAt" = COALESCE("erasureStartedAt", ${new Date()})
             WHERE "id" = ${tenantId}`;
        return true;
    });
}

/** The tables to empty, children first, from the database's own foreign keys. */
async function deletionOrder(): Promise<string[]> {
    const edges = await prisma.$queryRaw<TableEdge[]>`
        SELECT c.relname::text AS child, p.relname::text AS parent, (k.confdeltype::text = 'n') AS soft
          FROM pg_constraint k
          JOIN pg_class c ON c.oid = k.conrelid
          JOIN pg_class p ON p.oid = k.confrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = current_schema()
         WHERE k.contype = 'f'`;
    return orderForDeletion(FARM_DELETE_MODELS, edges);
}

/**
 * Deletes a farm's rows of one table, a chunk per transaction.
 *
 * By `ctid`, because two of these tables have no `id` column. The setting is
 * transaction-local and names this farm: it is what the four triggers that
 * refuse a DELETE look for (`farm_erasure_permits`).
 */
async function deleteRows(table: string, column: string, tenantId: string): Promise<number> {
    let total = 0;
    for (;;) {
        const n = await prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT set_config('app.farm_erasure_tenant_id', ${tenantId}, true)`;
            return tx.$executeRawUnsafe(
                `DELETE FROM "${table}" WHERE ctid = ANY(ARRAY(
                     SELECT ctid FROM "${table}" WHERE "${column}" = $1 LIMIT ${CHUNK}))`,
                tenantId,
            );
        }, { timeout: 60_000, maxWait: 10_000 });
        total += n;
        if (n < CHUNK) return total;
    }
}

/**
 * Deletes each stored object, then its row. A failure leaves that row and goes
 * on with the rest, so one bad object does not keep the others.
 */
async function deleteFiles(tenantId: string): Promise<{ rows: number; failed: number }> {
    let after = '';
    let rows = 0;
    let failed = 0;
    for (;;) {
        const page = await prisma.$queryRaw<{ id: string; pathKey: string; storageProvider: string }[]>`
            SELECT "id", "pathKey", "storageProvider" FROM "FileRecord"
             WHERE "tenantId" = ${tenantId} AND "id" > ${after}
             ORDER BY "id" LIMIT ${FILE_PAGE}`;
        if (page.length === 0) return { rows, failed };
        const gone: string[] = [];
        for (const f of page) {
            try {
                await getProviderByName(f.storageProvider as StorageProviderType).delete(f.pathKey);
                gone.push(f.id);
            } catch {
                failed += 1;
            }
        }
        if (gone.length > 0) {
            rows += await prisma.$executeRaw`DELETE FROM "FileRecord" WHERE "id" = ANY(${gone})`;
        }
        after = page[page.length - 1]!.id;
    }
}

/** Rows that belong to other people or other farms: cleared or stripped. */
async function releaseSharedRows(tenantId: string): Promise<void> {
    for (const { model, column, action } of FARM_COLUMN_EXCEPTIONS) {
        if (action === 'CLEAR') {
            await prisma.$executeRawUnsafe(
                `UPDATE "${model}" SET "${column}" = NULL WHERE "${column}" = $1`, tenantId,
            );
        } else if (action === 'DELETE_OWN') {
            await deleteRows(model, column, tenantId);
        }
    }
    await prisma.$executeRaw`
        UPDATE "UserSession" SET "revokedAt" = ${new Date()}, "revokedReason" = 'policy:farm-erased'
         WHERE "ssoTenantId" = ${tenantId} AND "revokedAt" IS NULL`;
    await prisma.$transaction((tx) => releaseExchange(tx, tenantId));
}

/**
 * The marketplace, where a row is half another farm's.
 *
 * Kept while a counterparty that still exists is in it, and gone once both
 * farms are. Deleting a listing cascades to its inquiries and threads, and a
 * thread to its messages.
 */
async function releaseExchange(tx: Prisma.TransactionClient, tenantId: string): Promise<void> {
    const gone = (column: Prisma.Sql) => Prisma.sql`(
        ${column} = ${tenantId}
        OR EXISTS (SELECT 1 FROM "Tenant" o WHERE o."id" = ${column} AND o."erasedAt" IS NOT NULL))`;

    // What this farm sent to a seller that is itself erased.
    for (const table of [Prisma.raw('"ExchangeThread"'), Prisma.raw('"ExchangeInquiry"')]) {
        await tx.$executeRaw(Prisma.sql`
            DELETE FROM ${table} x USING "ExchangeListing" l
             WHERE x."inquirerTenantId" = ${tenantId} AND l."id" = x."listingId"
               AND ${gone(Prisma.raw('l."sellerTenantId"'))}`);
    }
    // Listings of an erased seller that no living farm has answered.
    await tx.$executeRaw(Prisma.sql`
        DELETE FROM "ExchangeListing" l
         WHERE ${gone(Prisma.raw('l."sellerTenantId"'))}
           AND NOT EXISTS (SELECT 1 FROM "ExchangeThread" x
                            WHERE x."listingId" = l."id" AND NOT ${gone(Prisma.raw('x."inquirerTenantId"'))})
           AND NOT EXISTS (SELECT 1 FROM "ExchangeInquiry" x
                            WHERE x."listingId" = l."id" AND NOT ${gone(Prisma.raw('x."inquirerTenantId"'))})`);

    await tx.$executeRaw`
        UPDATE "ExchangeListing"
           SET "sellerDisplayName" = NULL, "sellerContact" = NULL, "description" = NULL,
               "publishAsFarm" = false,
               "status" = CASE WHEN "status" = 'ACTIVE' THEN 'WITHDRAWN'::"ExchangeListingStatus" ELSE "status" END
         WHERE "sellerTenantId" = ${tenantId}`;
    await tx.$executeRaw`
        UPDATE "ExchangeInquiry" SET "inquirerContact" = NULL WHERE "inquirerTenantId" = ${tenantId}`;
    await tx.$executeRaw`
        UPDATE "ExchangeThread" t SET "closedAt" = ${new Date()}
         WHERE t."closedAt" IS NULL
           AND (t."inquirerTenantId" = ${tenantId}
                OR EXISTS (SELECT 1 FROM "ExchangeListing" l
                            WHERE l."id" = t."listingId" AND l."sellerTenantId" = ${tenantId}))`;
}

async function tablesWithRows(tx: Prisma.TransactionClient, tenantId: string): Promise<string[]> {
    const left: string[] = [];
    const checks = [
        ...FARM_DELETE_MODELS.map((model) => ({ model, column: 'tenantId' })),
        ...FARM_COLUMN_EXCEPTIONS.filter((e) => e.action === 'CLEAR' || e.action === 'DELETE_OWN'),
    ];
    for (const { model, column } of checks) {
        const rows = await tx.$queryRawUnsafe<unknown[]>(
            `SELECT 1 FROM "${model}" WHERE "${column}" = $1 LIMIT 1`, tenantId,
        );
        if (rows.length > 0) left.push(model);
    }
    return left;
}

/**
 * The end: nothing left, so the farm's row becomes a tombstone and the platform
 * chain records it, in one transaction. Returns the tables that still hold rows
 * instead, when some do.
 *
 * The row stays because kept correspondence and the platform chain name its id.
 * Everything that describes the farm goes, both keys included, so ciphertext
 * that escaped the deletion can be read by nobody. `organizationId` goes too:
 * adding an administrator to an organisation gives them a membership in every
 * farm it lists, and this must not become one of them again.
 */
async function finish(
    tenantId: string,
    deleted: Readonly<Record<string, number>>,
    objects: number,
    diaryKept: boolean,
): Promise<string[]> {
    return prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "Tenant" WHERE "id" = ${tenantId} FOR UPDATE`;
        const left = await tablesWithRows(tx, tenantId);
        if (left.length > 0) return left;
        const now = new Date();
        // `slug` is unique and a cuid is not a name anybody would choose.
        await tx.$executeRaw`
            UPDATE "Tenant"
               SET "name" = 'erased', "slug" = ${`erased-${randomUUID()}`}, "organizationId" = NULL,
                   "industry" = NULL, "scope" = NULL, "context" = NULL, "interestedParties" = NULL,
                   "boundaries" = NULL, "exclusions" = NULL, "readinessWeightsJson" = NULL,
                   "encryptedDek" = NULL, "previousEncryptedDek" = NULL,
                   "erasedAt" = ${now}, "erasureBlockedReason" = NULL, "updatedAt" = ${now}
             WHERE "id" = ${tenantId}`;
        await appendPlatformAuditEntryOnTx(tx, {
            scope: 'farm-erasure',
            action: 'FARM_ERASED',
            actorType: 'SYSTEM',
            detailsJson: {
                tenantId,
                retentionDays: FARM_RETENTION_DAYS,
                // Of the run that finished. A run that stopped part-way had
                // already deleted rows it could not report here.
                rowsDeleted: Object.values(deleted).reduce((a, b) => a + b, 0),
                objectsDeleted: objects,
                deletedByModel: deleted,
                diaryKept,
            },
        });
        return [];
    }, { timeout: 60_000, maxWait: 10_000 });
}

/**
 * Erases one farm, or throws with the reason it could not. Safe to repeat: an
 * erased, restored or not-yet-due farm answers `applied: false`.
 */
export async function eraseFarm(tenantId: string, now: Date = new Date()): Promise<FarmErasureOutcome> {
    const deleted: Record<string, number> = {};
    if (!(await beginErasure(tenantId, now))) return { applied: false, deleted, objects: 0 };

    // The public page carries no farm id, so it must be found through the brand
    // while the brand still exists. Usually withdrawn on the day of deletion.
    await prisma.$transaction((tx) => withdrawFarmPublicationOnTx(tx, tenantId, { unpublish: true }));

    // Before the first row goes. A diary that cannot be saved keeps the farm.
    let diaryKept: boolean;
    try {
        diaryKept = await keepFarmDiary(tenantId, now);
    } catch (err) {
        // A database error can quote a row, so only its kind is kept; ours names ids.
        const detail = err instanceof DiaryUnreadable ? err.message : err instanceof Error ? err.name : 'unknown';
        throw new FarmErasureBlocked('DIARY_NOT_SAVED', detail);
    }

    const order = await deletionOrder();
    let objects = 0;
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
        await releaseSharedRows(tenantId);
        let failedObjects = 0;
        for (const table of order) {
            let n: number;
            if (table === 'FileRecord') {
                const files = await deleteFiles(tenantId);
                n = files.rows;
                objects += files.rows;
                failedObjects = files.failed;
            } else {
                n = await deleteRows(table, 'tenantId', tenantId);
            }
            if (n > 0) deleted[table] = (deleted[table] ?? 0) + n;
        }
        // Only now, so that a storage fault costs the files and not the rest.
        if (failedObjects > 0) {
            throw new FarmErasureBlocked(
                'STORAGE_DELETE_FAILED', `${failedObjects} stored object(s) could not be deleted`,
            );
        }
        objects += await deleteUnrecordedObjects(tenantId);
        const left = await finish(tenantId, deleted, objects, diaryKept);
        if (left.length === 0) {
            // This process only. Another keeps an unwrapped key until it
            // restarts or evicts it, with no rows left for it to open.
            clearTenantDekCache(tenantId);
            clearTenantPreviousDekCache(tenantId);
            return { applied: true, deleted, objects };
        }
        logger.warn('farm-erasure.rows_reappeared', { component: 'farm-erasure', tenantId, tables: left });
    }
    throw new FarmErasureBlocked('ROWS_REMAIN', 'rows were still being written for this farm');
}

/**
 * Objects no row names: an abandoned upload, a staged import, the phone's logo.
 * In the configured backend only. An orphan left in a previous backend by a
 * storage migration is that migration's to remove.
 */
async function deleteUnrecordedObjects(tenantId: string): Promise<number> {
    const storage = getStorageProvider();
    try {
        const n = await storage.deletePrefix(`tenants/${tenantId}/`);
        await storage.delete(farmLogoStorageKey(tenantId));
        return n;
    } catch (err) {
        throw new FarmErasureBlocked(
            'STORAGE_DELETE_FAILED', err instanceof Error ? err.name : 'storage refused the deletion',
        );
    }
}
