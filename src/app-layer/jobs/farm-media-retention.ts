/**
 * Daily: delete public-page images nothing uses, `FARM_MEDIA_UNUSED_DAYS` after
 * they stopped being used (#3806, owner ruling 2026-12-26).
 *
 * A replaced logo, an upload never saved to the profile and the thumbnail made
 * from each are `farm-media` files that no screen lists, so nobody could delete
 * them.
 *
 * ## When the 30 days start
 *
 * Nothing records the moment an image leaves a page, so this job does: the
 * first run that finds it unused writes `FileRecord.unusedSince`, and a run
 * that finds it used again clears it. An image is therefore kept 30 days and up
 * to one more, never fewer. A dry run dates images too. It has to, or there
 * would be nothing to count and turning deletion on would start from zero.
 *
 * ## What counts as used (`IN_USE`)
 *
 *   - the farm's own `FarmBrand`, published or not, by the image's hash or by
 *     the hash of the original it was made from;
 *   - ANY farm's published page. Two farms can upload the same picture, and the
 *     public route serves whichever copy it finds first;
 *   - any row that names the file by id (`FILE_REFERENCES`): the journal and the
 *     costs accept the id of a file uploaded elsewhere.
 *
 * Every file has its own storage key, so deleting one never takes the bytes of
 * another copy.
 *
 * ## What is held (`HELD`)
 *
 * A farm whose page a moderator removed, or whose page is in a notice not yet
 * decided: the moderator's copy records where the image is, not the image. A
 * farm being erased is left to `farm-erasure-sweep`.
 *
 * ## Deleting
 *
 * One short transaction per image, under the farm's storage lock, asks all of
 * that again and marks the rows `DELETED`. Saving a profile takes the same lock
 * (`assertPublishableMediaHashes`), so an image is either marked first and the
 * save is refused, or used first and kept. Bytes go after the commit and the row
 * last, so bytes that could not be deleted still have a row saying where they
 * are, and go to the back of tomorrow's queue. The 90-day purge of soft-deleted
 * rows (`data-lifecycle`) leaves these rows alone for the same reason.
 *
 * OFF until the flag `farms.unused-media-deletion` is on. No tenant context, like
 * the other retention jobs: it covers every farm.
 */
import { randomUUID } from 'node:crypto';

import { Prisma } from '@prisma/client';

import { appendAuditEntry } from '@/lib/audit/audit-writer';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { logger } from '@/lib/observability/logger';
import { prisma } from '@/lib/prisma';
import { FARM_MEDIA_DOMAIN, FARM_MEDIA_UNUSED_DAYS } from '@/lib/public-profile/farm-media';
import { assertTenantKey, getProviderByName, type StorageProviderType } from '@/lib/storage';
import { lockTenantStorage } from '@/lib/upload/storage-quota';

import type { FarmMediaRetentionPayload, JobRunResult } from './types';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Images marked per run. The rest wait a day. */
const DEFAULT_BATCH = 200;
/** Files whose bytes are deleted per run, those left by an earlier run included. */
const FILES_PER_RUN = 1_000;
/** Images dated per run. */
const DATED_PER_RUN = 5_000;

/**
 * Every column that names a `FileRecord` by id.
 * `tests/unit/farm-media-retention-references.test.ts` derives the list from the
 * schema, so a new one cannot be forgotten.
 */
export const FILE_REFERENCES = [
    ['CostEntry', 'invoiceFileId'],
    ['Evidence', 'fileRecordId'],
    ['FarmDocument', 'fileRecordId'],
    ['FarmMarker', 'photoFileRecordId'],
    ['Location', 'spatialFileId'],
    ['LogEntryFile', 'fileRecordId'],
    ['Promotion', 'sourceFileId'],
] as const;

const NAMED_BY_ID = Prisma.join(
    FILE_REFERENCES.map(([table, column]) =>
        Prisma.sql`EXISTS (SELECT 1 FROM ${Prisma.raw(`"${table}"`)} x WHERE x.${Prisma.raw(`"${column}"`)} = f."id")`),
    ' OR ',
);

const IN_USE = Prisma.sql`(
    EXISTS (SELECT 1 FROM "FarmBrand" b
             WHERE b."tenantId" = f."tenantId"
               AND (b."logoMediaHash" IN (f."sha256", f."derivedFromSha256")
                    OR b."photoMediaHashes" && ARRAY[f."sha256", f."derivedFromSha256"]))
    OR EXISTS (SELECT 1 FROM "PublicFarmProfile" p
                WHERE p."logoMediaHash" = f."sha256" OR p."photoMediaHashes" @> ARRAY[f."sha256"])
    OR ${NAMED_BY_ID})`;

const HELD = Prisma.sql`(
    EXISTS (SELECT 1 FROM "FarmBrand" b
             WHERE b."tenantId" = f."tenantId"
               AND (b."removedByModerationAt" IS NOT NULL
                    OR EXISTS (SELECT 1 FROM "ReportSnapshot" s
                                 JOIN "ContentReport" r ON r."id" = s."reportId"
                                WHERE s."subjectKind" = 'PROFILE' AND s."resolvedSubjectId" = b."id"
                                  AND r."status" NOT IN ('ACTIONED', 'REJECTED'))))
    OR EXISTS (SELECT 1 FROM "Tenant" t
                WHERE t."id" = f."tenantId" AND t."erasureStartedAt" IS NOT NULL))`;

const LIVE = Prisma.sql`f."domain" = ${FARM_MEDIA_DOMAIN} AND f."status" <> 'DELETED'`;

/** An original and its thumbnails share this, so they go together. */
const IMAGE = Prisma.sql`COALESCE(f."derivedFromSha256", f."sha256")`;

interface Reading {
    /** Files a page or a record uses. */
    inUse: number;
    /** Files nothing uses, whatever their date. */
    unused: number;
    /** Of those, past the 30 days: what a run with the flag on deletes. */
    due: number;
    dueBytes: number;
    dueFarms: number;
    /** Past the 30 days and kept for a moderation case or a farm's erasure. */
    held: number;
    oldestUnusedSince: string | null;
}

/** Dates the images found unused, and clears the date of those used again. */
async function refreshDates(now: Date): Promise<void> {
    await prisma.$executeRaw(Prisma.sql`
        UPDATE "FileRecord" f SET "unusedSince" = NULL
         WHERE ${LIVE} AND f."unusedSince" IS NOT NULL AND ${IN_USE}`);
    await prisma.$executeRaw(Prisma.sql`
        UPDATE "FileRecord" SET "unusedSince" = ${now}
         WHERE "id" IN (SELECT f."id" FROM "FileRecord" f
                         WHERE ${LIVE} AND f."unusedSince" IS NULL AND NOT ${IN_USE}
                         LIMIT ${DATED_PER_RUN})`);
}

async function read(cutoff: Date): Promise<Reading> {
    const [r] = await prisma.$queryRaw<{
        inUse: bigint; unused: bigint; due: bigint; dueBytes: bigint; dueFarms: bigint; held: bigint; oldest: Date | null;
    }[]>(Prisma.sql`
        SELECT count(*) FILTER (WHERE "unusedSince" IS NULL)      AS "inUse",
               count(*) FILTER (WHERE "unusedSince" IS NOT NULL)  AS "unused",
               count(*) FILTER (WHERE past AND NOT held)          AS "due",
               COALESCE(sum("sizeBytes") FILTER (WHERE past AND NOT held), 0)::bigint AS "dueBytes",
               count(DISTINCT "tenantId") FILTER (WHERE past AND NOT held) AS "dueFarms",
               count(*) FILTER (WHERE past AND held)              AS "held",
               min("unusedSince")                                 AS "oldest"
          FROM (SELECT f."unusedSince", f."sizeBytes", f."tenantId", ${HELD} AS held,
                       COALESCE(f."unusedSince" <= ${cutoff}, false) AS past
                  FROM "FileRecord" f WHERE ${LIVE}) q`);
    return {
        inUse: Number(r!.inUse), unused: Number(r!.unused), due: Number(r!.due), dueBytes: Number(r!.dueBytes),
        dueFarms: Number(r!.dueFarms), held: Number(r!.held), oldestUnusedSince: r!.oldest?.toISOString() ?? null,
    };
}

/** Marks one image's files for deletion, if they are still due. Returns how many. */
async function markImage(tenantId: string, image: string, cutoff: Date, now: Date): Promise<number> {
    return prisma.$transaction(async (tx) => {
        await lockTenantStorage(tx, tenantId);
        const ofImage = Prisma.sql`${LIVE} AND f."tenantId" = ${tenantId} AND ${IMAGE} = ${image}`;
        // Waits for a record being saved now that names one of the files by id.
        // The next statement then sees it.
        await tx.$queryRaw(Prisma.sql`SELECT f."id" FROM "FileRecord" f WHERE ${ofImage} FOR UPDATE`);
        const marked = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
            UPDATE "FileRecord" f SET "status" = 'DELETED', "deletedAt" = ${now}, "updatedAt" = ${now}
             WHERE ${ofImage} AND f."unusedSince" <= ${cutoff} AND NOT ${IN_USE} AND NOT ${HELD}
            RETURNING f."id"`);
        if (marked.length === 0) return 0;
        await appendAuditEntry(
            {
                tenantId,
                userId: null,
                actorType: 'SYSTEM',
                entity: 'FileRecord',
                entityId: marked[0]!.id,
                action: 'DELETE',
                details: `An image not used on the farm's page for ${FARM_MEDIA_UNUSED_DAYS} days was deleted.`,
                detailsJson: {
                    category: 'entity_lifecycle',
                    entityName: 'FarmBrandMedia',
                    operation: 'deleted',
                    summary: 'Unused public-page image deleted',
                },
                metadataJson: { fileRecordIds: marked.map((m) => m.id), unusedDays: FARM_MEDIA_UNUSED_DAYS },
            },
            tx as unknown as Parameters<typeof appendAuditEntry>[1],
            { onCallerTransaction: true },
        );
        return marked.length;
    });
}

/** Deletes the bytes of marked files, then their rows. Least recently tried first. */
async function deleteMarked(log: Record<string, unknown>): Promise<{ deleted: number; failed: number }> {
    const files = await prisma.$queryRaw<{ id: string; tenantId: string; pathKey: string; storageProvider: string }[]>`
        SELECT "id", "tenantId", "pathKey", "storageProvider" FROM "FileRecord"
         WHERE "domain" = ${FARM_MEDIA_DOMAIN} AND "status" = 'DELETED'
         ORDER BY "updatedAt" LIMIT ${FILES_PER_RUN}`;
    let deleted = 0;
    let failed = 0;
    for (const f of files) {
        try {
            assertTenantKey(f.pathKey, f.tenantId);
            await getProviderByName(f.storageProvider as StorageProviderType).delete(f.pathKey);
            deleted += await prisma.$executeRaw`
                DELETE FROM "FileRecord" WHERE "id" = ${f.id} AND "status" = 'DELETED'`;
        } catch (err) {
            failed += 1;
            logger.error('farm-media-retention.file_failed', {
                ...log, tenantId: f.tenantId, fileRecordId: f.id, error: err instanceof Error ? err.name : 'unknown',
            });
            await prisma.$executeRaw`UPDATE "FileRecord" SET "updatedAt" = ${new Date()} WHERE "id" = ${f.id}`;
        }
    }
    return { deleted, failed };
}

export async function runFarmMediaRetention(
    payload: FarmMediaRetentionPayload = {},
): Promise<{ result: JobRunResult }> {
    const jobRunId = `fmr-${randomUUID()}`;
    const startedAt = new Date();
    const log = { component: 'farm-media-retention', jobRunId };
    const cutoff = new Date(startedAt.getTime() - FARM_MEDIA_UNUSED_DAYS * DAY_MS);

    await refreshDates(startedAt);
    const reading = await read(cutoff);
    // A payload can only make a run safer.
    const enforce = payload.dryRun !== true && (await isFeatureEnabled('farms.unused-media-deletion', null));

    let marked = 0;
    let deleted = 0;
    let failed = 0;
    if (!enforce) {
        logger.info('farm-media-retention.dry_run', { ...log, ...reading });
    } else {
        const images = await prisma.$queryRaw<{ tenantId: string; image: string }[]>(Prisma.sql`
            SELECT f."tenantId", ${IMAGE} AS image FROM "FileRecord" f
             WHERE ${LIVE} AND f."unusedSince" <= ${cutoff} AND NOT ${IN_USE} AND NOT ${HELD}
             GROUP BY 1, 2 ORDER BY min(f."unusedSince") LIMIT ${payload.limit ?? DEFAULT_BATCH}`);
        for (const { tenantId, image } of images) {
            try {
                marked += await markImage(tenantId, image, cutoff, startedAt);
            } catch (err) {
                failed += 1;
                logger.error('farm-media-retention.image_failed', {
                    ...log, tenantId, error: err instanceof Error ? err.name : 'unknown',
                });
            }
        }
        const files = await deleteMarked(log);
        deleted = files.deleted;
        failed += files.failed;
        logger.info('farm-media-retention.applied', { ...log, ...reading, marked, deleted, failed });
    }

    const completedAt = new Date();
    return {
        result: {
            jobName: 'farm-media-retention',
            jobRunId,
            // A file that could not be deleted is a finding, not a failed run.
            success: true,
            startedAt: startedAt.toISOString(),
            completedAt: completedAt.toISOString(),
            durationMs: completedAt.getTime() - startedAt.getTime(),
            itemsScanned: reading.due,
            itemsActioned: deleted,
            itemsSkipped: failed,
            details: { dryRun: !enforce, ...reading, marked, deleted, failed },
        },
    };
}
