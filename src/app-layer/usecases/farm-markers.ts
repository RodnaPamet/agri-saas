/**
 * A farm's own map markers (agri-saas #3661; owner, 2026-12-20/21, after
 * Tsanisoft's «Добави маркер със забележка»): a point, a note and an optional
 * photo, which every member of the farm sees on its maps. Writers add, edit
 * and remove them.
 *
 * The photo goes through the RECORD-BACKED pipeline — `ingestUploadedFile`
 * (past-due gate, sniff, scan, EXIF/GPS strip) then a `FileRecord` — and is
 * served only by `downloadFarmMarkerPhoto`, which is registered as an egress
 * seam in `download-route-gate-reachability`. A marker's point is already on
 * the row; the photo's own GPS tag would be a second, more precise copy.
 */
import type { RequestContext } from '../types';
import { recordingStoredObjects } from '@/lib/upload/storage-quota';
import { assertCanRead, assertCanWrite } from '../policies/common';
import { FileRepository } from '../repositories/FileRepository';
import { logEvent } from '../events/audit';
import { runInTenantContext } from '@/lib/db-context';
import { createOnceInTenantContext } from '@/lib/db/create-once';
import { ingestUploadedFile } from '@/lib/upload/ingest';
import { isDownloadAllowed } from '@/lib/storage/av-scan';
import { assertTenantKey, getStorageProvider } from '@/lib/storage';
import { codedBadRequest, codedForbidden, codedNotFound } from '@/lib/errors/types';
import { sanitizePlainText } from '@/lib/security/sanitize';

export interface FarmMarkerView {
    id: string;
    lat: number;
    lon: number;
    note: string;
    hasPhoto: boolean;
    createdByUserId: string | null;
    createdAt: string;
    updatedAt: string;
}

/** A farm's pins; the bound is a backstop, not a page. */
const MARKER_LIMIT = 1000;
export const MARKER_NOTE_MAX = 2000;
/** Fitted inside this on the longest edge: a field photo, not an archive. */
const MARKER_PHOTO_MAX_DIMENSION = 1600;

function toView(row: {
    id: string; lat: number; lon: number; note: string; photoFileRecordId: string | null;
    createdByUserId: string | null; createdAt: Date; updatedAt: Date;
}): FarmMarkerView {
    return {
        id: row.id,
        lat: row.lat,
        lon: row.lon,
        note: row.note,
        hasPhoto: row.photoFileRecordId !== null,
        createdByUserId: row.createdByUserId,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
    };
}

function assertPoint(lat: number, lon: number): void {
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
        throw codedBadRequest('MARKER_POINT_INVALID', 'A marker needs a point on the map.');
    }
}

export async function listFarmMarkers(ctx: RequestContext): Promise<FarmMarkerView[]> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const rows = await db.farmMarker.findMany({
            where: { tenantId: ctx.tenantId },
            orderBy: { createdAt: 'desc' },
            take: MARKER_LIMIT,
        });
        return rows.map(toView);
    });
}

export async function createFarmMarker(
    ctx: RequestContext,
    input: { lat: number; lon: number; note?: string | null },
    idempotencyKey?: string | null,
): Promise<FarmMarkerView> {
    assertCanWrite(ctx);
    assertPoint(input.lat, input.lon);
    const note = sanitizePlainText(input.note ?? '').slice(0, MARKER_NOTE_MAX);
    return createOnceInTenantContext(ctx, {
        key: idempotencyKey,
        kind: 'farm-marker',
        body: { ...input },
        read: async (db, id) => {
            const row = await db.farmMarker.findFirst({ where: { id, tenantId: ctx.tenantId } });
            return row && toView(row);
        },
        recordId: (row) => row.id,
    }, async (db) => {
        const row = await db.farmMarker.create({
            data: { tenantId: ctx.tenantId, lat: input.lat, lon: input.lon, note, createdByUserId: ctx.userId },
        });
        await logEvent(db, ctx, {
            action: 'MARKER_ADDED',
            entityType: 'FarmMarker',
            entityId: row.id,
            details: 'Added a map marker',
            detailsJson: { category: 'entity_lifecycle', entityName: 'FarmMarker', operation: 'created', summary: 'Added a map marker' },
        });
        return toView(row);
    });
}

export async function updateFarmMarker(
    ctx: RequestContext,
    markerId: string,
    input: { note?: string | null; lat?: number; lon?: number },
): Promise<FarmMarkerView> {
    assertCanWrite(ctx);
    const data: { note?: string; lat?: number; lon?: number } = {};
    if (input.note !== undefined) data.note = sanitizePlainText(input.note ?? '').slice(0, MARKER_NOTE_MAX);
    if (input.lat !== undefined || input.lon !== undefined) {
        if (input.lat === undefined || input.lon === undefined) {
            throw codedBadRequest('MARKER_POINT_INVALID', 'A marker needs a point on the map.');
        }
        assertPoint(input.lat, input.lon);
        data.lat = input.lat;
        data.lon = input.lon;
    }
    return runInTenantContext(ctx, async (db) => {
        const existing = await db.farmMarker.findFirst({ where: { id: markerId, tenantId: ctx.tenantId }, select: { id: true } });
        if (!existing) throw codedNotFound('MARKER_NOT_FOUND', 'That marker was not found.');
        const row = await db.farmMarker.update({ where: { id: markerId }, data });
        await logEvent(db, ctx, {
            action: 'UPDATE',
            entityType: 'FarmMarker',
            entityId: row.id,
            details: 'Changed a map marker',
            detailsJson: { category: 'entity_lifecycle', entityName: 'FarmMarker', operation: 'updated', changedFields: Object.keys(data), summary: 'Changed a map marker' },
        });
        return toView(row);
    });
}

export async function deleteFarmMarker(ctx: RequestContext, markerId: string): Promise<{ id: string }> {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const removed = await db.farmMarker.deleteMany({ where: { id: markerId, tenantId: ctx.tenantId } });
        if (removed.count === 0) throw codedNotFound('MARKER_NOT_FOUND', 'That marker was not found.');
        await logEvent(db, ctx, {
            action: 'DELETE',
            entityType: 'FarmMarker',
            entityId: markerId,
            details: 'Removed a map marker',
            detailsJson: { category: 'entity_lifecycle', entityName: 'FarmMarker', operation: 'deleted', summary: 'Removed a map marker' },
        });
        return { id: markerId };
    });
}

/** Attach (or replace) a marker's photo. One photo per marker. */
export async function attachFarmMarkerPhoto(ctx: RequestContext, markerId: string, file: File): Promise<FarmMarkerView> {
    assertCanWrite(ctx);
    // The marker first: bytes for a marker that does not exist are never written.
    await runInTenantContext(ctx, async (db) => {
        const existing = await db.farmMarker.findFirst({ where: { id: markerId, tenantId: ctx.tenantId }, select: { id: true } });
        if (!existing) throw codedNotFound('MARKER_NOT_FOUND', 'That marker was not found.');
    });

    const ingested = await ingestUploadedFile(ctx.tenantId, file, {
        domain: 'general',
        fallbackName: 'marker-photo',
        component: 'farm-markers',
        // Kept and served through the download gate, never opened here.
        storeUnverified: true,
        maxImageDimension: MARKER_PHOTO_MAX_DIMENSION,
        extraCheck: ({ mimeType }) =>
            ['image/jpeg', 'image/png', 'image/webp'].includes(mimeType)
                ? null
                : { reason: 'marker_photo', message: 'A marker photo must be a JPEG, PNG or WebP image.' },
    });

    return recordingStoredObjects(ctx.tenantId, [ingested.pathKey], () => runInTenantContext(ctx, async (db) => {
        const fileRecord = await FileRepository.createPending(db, ctx, {
            pathKey: ingested.pathKey,
            originalName: ingested.originalName,
            mimeType: ingested.mimeType,
            sizeBytes: ingested.sizeBytes,
            sha256: ingested.sha256,
            storageProvider: ingested.storageProvider,
            bucket: ingested.bucket,
            domain: ingested.domain,
        });
        await FileRepository.markStored(db, ctx, fileRecord.id, ingested.scanStatus);
        const row = await db.farmMarker.update({
            where: { id: markerId },
            data: { photoFileRecordId: fileRecord.id },
        });
        await logEvent(db, ctx, {
            action: 'MARKER_PHOTO_ATTACHED',
            entityType: 'FarmMarker',
            entityId: markerId,
            details: 'Attached a photo to a map marker',
            detailsJson: { category: 'entity_lifecycle', entityName: 'FarmMarker', operation: 'updated', summary: 'Attached a photo to a map marker' },
        });
        return toView(row);
    }));
}

/**
 * The marker photo's bytes — THE AV EGRESS GATE for this surface, registered
 * in `download-route-gate-reachability`'s `USECASE_SEAMS`.
 */
export async function downloadFarmMarkerPhoto(ctx: RequestContext, markerId: string) {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const marker = await db.farmMarker.findFirst({
            where: { id: markerId, tenantId: ctx.tenantId },
            select: { photoFileRecordId: true },
        });
        if (!marker || !marker.photoFileRecordId) throw codedNotFound('MARKER_PHOTO_NOT_FOUND', 'That marker has no photo.');

        const fileRecord = await FileRepository.getByIdForTenant(db, ctx.tenantId, marker.photoFileRecordId);
        if (!fileRecord || fileRecord.status !== 'STORED') {
            throw codedNotFound('MARKER_PHOTO_NOT_FOUND', 'That marker has no photo.');
        }
        // On the RESOLVED key, not the id.
        assertTenantKey(fileRecord.pathKey, ctx.tenantId);
        if (fileRecord.scanStatus === 'INFECTED') {
            throw codedForbidden('FILE_SCAN_REJECTED', 'That photo was flagged by antivirus scanning and cannot be opened.');
        }
        // NO DEFAULT: `isDownloadAllowed('SKIPPED')` is true in every mode.
        if (!isDownloadAllowed(fileRecord.scanStatus)) {
            throw codedForbidden('FILE_SCAN_PENDING', 'That photo is still being scanned. Please try again shortly.');
        }
        return {
            stream: getStorageProvider().readStream(fileRecord.pathKey),
            contentType: fileRecord.mimeType ?? 'application/octet-stream',
            sizeBytes: fileRecord.sizeBytes ?? null,
        };
    });
}
