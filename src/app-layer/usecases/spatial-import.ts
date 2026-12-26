import { RequestContext } from '../types';
import { assertTenantStorageRoom, recordingStoredObjects } from '@/lib/upload/storage-quota';
import { assertTenantNotPastDueRestricted } from '@/lib/billing/entitlements';
import { assertCanWrite } from '../policies/common';
import { badRequest, codedNotFound } from '@/lib/errors/types';
import { runInTenantContext } from '@/lib/db-context';
import { detectFormat } from '@/lib/spatial/parse';
import { assertUploadWithinSize } from '@/lib/spatial/limits';
import { getStorageProvider, buildTenantObjectKey } from '@/lib/storage';
import { scanUploadedBuffer } from '@/lib/storage/av-scan';
import { assertMayOpen } from '@/lib/upload/scan-verdict';
import { discardUnusedSpatialFile } from '@/lib/upload/discard-spatial-file';
import { FileRepository } from '../repositories/FileRepository';
import { enqueue } from '@/app-layer/jobs/queue';
import { logger } from '@/lib/observability/logger';
import { env } from '@/env';
import { Readable } from 'node:stream';

export interface SpatialImportInput {
    filename: string;
    buffer: Buffer;
    mimeType?: string;
    /**
     * Default crop stamped on every imported parcel (#7). Optional — the
     * import UI allows "mixed / set later", which submits nothing.
     */
    cropType?: string | null;
    /**
     * Refuse, with nothing changed, when the file leaves out fields the block
     * has (#3973): that is how a file for another block looks. Only for a
     * client that can then ask the person; an older one would be stuck.
     */
    askAboutMissing?: boolean;
}

export interface SpatialImportStageResult {
    /** BullMQ job id — poll `GET .../spatial-import/:jobId` for progress. */
    jobId: string;
    /** FileRecord of the staged upload (becomes Location.spatialFileId on success). */
    fileRecordId: string;
    /** Detected spatial format ('shapefile' | 'kml' | 'geojson'). */
    format: 'shapefile' | 'kml' | 'geojson';
}

/**
 * Stage a parcel-boundary upload and enqueue the off-thread import job.
 *
 * Abuse hardening (Epic harden-security #2): parsing a shapefile/KML/
 * GeoJSON is attacker-influenced CPU (vertex-count-scaled PostGIS +
 * `shpjs` decompression). We refuse to run it on the request thread.
 * This usecase is the cheap, synchronous boundary:
 *   1. authorize (write),
 *   2. detect format + enforce the per-format byte cap (caller — the
 *      route — surfaces the precise 413/415; this re-asserts as the
 *      single source of truth so a non-HTTP caller is bounded too),
 *   3. verify the target Location exists (tenant-scoped) BEFORE spending
 *      a storage write on it,
 *   4. scan the bytes, refuse what the scanner did, then stage them and
 *      record a FileRecord carrying the verdict (see below),
 *   5. enqueue the `spatial-import` job, which parses + validates +
 *      persists off-thread.
 *
 * Returns immediately with the job id; the route answers 202. The actual
 * parcel replacement happens in `runLocationSpatialImport`.
 */
export async function stageLocationSpatialImport(
    ctx: RequestContext,
    locationId: string,
    file: SpatialImportInput,
): Promise<SpatialImportStageResult> {
    assertCanWrite(ctx);

    // #2030 — the past-due gate, HERE rather than inherited.
    //
    // CLAUDE.md, `entitlements.ts` and `ingest.ts` each ASSERTED, until this
    // change, that uploads were gated once at `ingestUploadedFile` — "the choke
    // point every record-backed upload reaches". Measured 2026-10-23: two of
    // six paths reached it, and `assertTenantNotPastDueRestricted` had exactly
    // ONE call site in the repository. This path was not it, so a past-due
    // tenant could still store bytes through it. All three now say so.
    await assertTenantNotPastDueRestricted(ctx.tenantId, 'upload');

    // 1 — format detection + per-format byte cap. detectFormat returns
    //     null for an unsupported type (the route already 415s on
    //     extension, so this is a belt-and-braces 400); the size cap
    //     throws SpatialLimitError(413), which the route maps to a 413.
    const format = detectFormat(file.filename, file.mimeType);
    if (!format) {
        throw badRequest(
            'Unsupported file type. Upload a shapefile (.zip), KML (.kml/.kmz), or GeoJSON (.geojson/.json).',
        );
    }
    assertUploadWithinSize(format, file.buffer.length);

    // 2 — verify the target location exists before staging bytes for it.
    await runInTenantContext(ctx, async (db) => {
        const location = await db.location.findFirst({
            where: { id: locationId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!location) throw codedNotFound('LOCATION_NOT_FOUND', 'Location not found');
    });

    // A full farm is told so before its file is scanned and written;
    // `createPending` asks again under a lock, and that answer decides.
    await assertTenantStorageRoom(ctx.tenantId, file.buffer.length);

    // 3 — stage the original upload through the storage abstraction.
    const storage = getStorageProvider();
    const mimeType = file.mimeType || 'application/octet-stream';
    const pathKey = buildTenantObjectKey(ctx.tenantId, 'spatial', file.filename);
    // A REAL verdict, not the absent argument this used to pass.
    //
    // `markStored`'s `scanStatus` carried a `= 'SKIPPED'` default, and this
    // call omitted it — so a staged shapefile was recorded as stored AND
    // downloadable (`isDownloadAllowed('SKIPPED')` is true in every AV mode)
    // without a byte of it ever reaching the scanner. The docblock above
    // claimed ClamAV scanned it asynchronously and that the status was
    // PENDING; both were false, and no async scan worker exists.
    //
    // Scanning here is close to free: the bytes are already buffered in
    // memory (the size cap above is enforced on `file.buffer.length`), so
    // this adds no I/O the request was not already doing.
    const scanStatus = await scanUploadedBuffer(file.buffer);
    // The verdict used to be recorded and the parse queued whatever it said. A
    // refused file is neither written nor queued.
    assertMayOpen(scanStatus, { component: 'spatial-import-stage', subjectId: ctx.tenantId });

    const writeResult = await storage.write(pathKey, Readable.from(file.buffer), { mimeType });

    // 4 — record the FileRecord (becomes the Location's canonical spatial
    //     file on success; the job stamps it onto Location.spatialFileId).
    const fileRecord = await recordingStoredObjects(ctx.tenantId, [pathKey], () => runInTenantContext(ctx, async (db) => {
        const fr = await FileRepository.createPending(db, ctx, {
            pathKey,
            originalName: file.filename,
            mimeType,
            sizeBytes: writeResult.sizeBytes,
            sha256: writeResult.sha256,
            storageProvider: storage.name,
            bucket: env.S3_BUCKET || null,
            domain: 'spatial',
        });
        await FileRepository.markStored(db, ctx, fr.id, scanStatus);
        return fr;
    }));

    // 5 — enqueue the off-thread parse + validate + persist job.
    const job = await enqueue('spatial-import', {
        tenantId: ctx.tenantId,
        initiatedByUserId: ctx.userId,
        locationId,
        stagingPathKey: pathKey,
        stagingFileRecordId: fileRecord.id,
        filename: file.filename,
        mimeType: file.mimeType,
        cropType: file.cropType ?? undefined,
        askAboutMissing: file.askAboutMissing || undefined,
        requestId: ctx.requestId,
    }).catch(async (err: unknown) => {
        // No job will ever read the file, so it does not stay.
        await discardUnusedSpatialFile(ctx.tenantId, fileRecord.id);
        throw err;
    });

    logger.info('spatial-import.enqueued', {
        component: 'spatial-import-stage',
        tenantId: ctx.tenantId,
        locationId,
        jobId: job.id,
        format,
        sizeBytes: writeResult.sizeBytes,
    });

    return { jobId: String(job.id), fileRecordId: fileRecord.id, format };
}
