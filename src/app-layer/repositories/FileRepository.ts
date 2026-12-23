import { PrismaTx } from '@/lib/db-context';
import { env } from '@/env';
import { RequestContext } from '../types';
import { reserveTenantStorage } from '@/lib/upload/storage-quota';

export class FileRepository {
    /**
     * Mint the record for bytes already written, if the farm has room.
     *
     * The storage ceiling is enforced HERE because every upload path mints its
     * record here, so a new path cannot forget it. It refuses by throwing, so
     * wrap the transaction in `recordingStoredObjects`, which deletes the
     * object the refused record would have named.
     */
    static async createPending(
        db: PrismaTx,
        ctx: RequestContext,
        data: {
            pathKey: string;
            originalName: string;
            mimeType: string;
            sizeBytes: number;
            sha256: string;
            storageProvider?: string;
            bucket?: string | null;
            domain?: string;
        },
    ) {
        await reserveTenantStorage(db, ctx.tenantId, data.sizeBytes);
        return db.fileRecord.create({
            data: {
                tenantId: ctx.tenantId,
                pathKey: data.pathKey,
                originalName: data.originalName,
                mimeType: data.mimeType,
                sizeBytes: data.sizeBytes,
                sha256: data.sha256,
                status: 'PENDING',
                uploadedByUserId: ctx.userId,
                storageProvider: data.storageProvider || env.STORAGE_PROVIDER,
                bucket: data.bucket || null,
                domain: data.domain || 'general',
            },
        });
    }

    /**
     * Mark a file stored, and record the outcome of its AV scan.
     *
     * `scanStatus` used to be hardcoded to PENDING here, and NOTHING in the
     * codebase ever advanced it — grep for markScanClean / markScanInfected
     * outside this file returned zero. Combined with `AV_SCAN_MODE` defaulting
     * to "strict" and the download gate 403-ing every PENDING file, that made
     * a dead-man switch: any deployment that did not override the env var
     * blocked every evidence download, permanently. Production escaped only
     * because the compose file hardcodes `disabled` — i.e. by turning
     * scanning off entirely.
     *
     * The caller now passes the real outcome. See `scanUploadedBuffer`.
     *
     * `scanStatus` is REQUIRED, and used to default to `'SKIPPED'`. That
     * default was the second version of the same bug: it reads as a
     * harmless fallback, but `isDownloadAllowed('SKIPPED')` is true in
     * every AV mode, so it silently marked a file both unscanned AND
     * downloadable. Two upload paths — the evidence ZIP import and the
     * spatial import — took it without anyone choosing to, and neither
     * mentioned scanning in its diff. A caller that genuinely wants to skip
     * must now say `'SKIPPED'` out loud, in a diff a reviewer can see.
     */
    static async markStored(
        db: PrismaTx,
        _ctx: RequestContext,
        id: string,
        scanStatus: 'CLEAN' | 'INFECTED' | 'SKIPPED' | 'PENDING',
    ) {
        return db.fileRecord.update({
            where: { id },
            data: { status: 'STORED', storedAt: new Date(), scanStatus },
        });
    }

    static async markFailed(db: PrismaTx, _ctx: RequestContext, id: string) {
        return db.fileRecord.update({
            where: { id },
            data: { status: 'FAILED' },
        });
    }

    static async markDeleted(db: PrismaTx, _ctx: RequestContext, id: string) {
        return db.fileRecord.update({
            where: { id },
            data: { status: 'DELETED' },
        });
    }

    static async getById(db: PrismaTx, ctx: RequestContext, id: string) {
        return db.fileRecord.findFirst({
            where: { id, tenantId: ctx.tenantId },
        });
    }

    static async getByIdForTenant(db: PrismaTx, tenantId: string, id: string) {
        return db.fileRecord.findFirst({
            where: { id, tenantId },
        });
    }

    static async listByTenant(
        db: PrismaTx,
        ctx: RequestContext,
        options?: { status?: string; domain?: string; originalNamePrefix?: string; take?: number },
    ) {
        const where: Record<string, unknown> = { tenantId: ctx.tenantId };
        if (options?.status) where.status = options.status;
        if (options?.domain) where.domain = options.domain;
        if (options?.originalNamePrefix) where.originalName = { startsWith: options.originalNamePrefix };
        return db.fileRecord.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            take: options?.take ?? 200,
        });
    }

    /**
     * Find a STORED FileRecord with the same SHA-256 hash for a tenant (dedup),
     * among records ALREADY OWNED BY THE SAME KIND OF THING (#3180).
     *
     * This matched any record in the tenant, so a journal photo identical to a
     * farm document was linked to the DOCUMENT's record and its own bytes were
     * deleted. The owners of that record release bytes without counting other
     * referrers — `deleteFarmDocument`, the document retention sweep and the
     * evidence purge each delete the object — so deleting or expiring the
     * document destroyed an attachment in the ДНЕВНИК register, with no error
     * anywhere. Reuse is therefore confined to records that `owner` already
     * references, where the owner's own lifecycle governs the bytes.
     */
    static async findBySha256(
        db: PrismaTx,
        tenantId: string,
        sha256: string,
        owner: 'logEntryFiles' | 'evidence',
    ) {
        return db.fileRecord.findFirst({
            where: { tenantId, sha256, status: 'STORED', [owner]: { some: {} } },
        });
    }

    /**
     * Find old PENDING FileRecords for cleanup.
     */
    static async findPendingOlderThan(db: PrismaTx, tenantId: string, olderThan: Date) {
        return db.fileRecord.findMany({
            where: {
                tenantId,
                status: 'PENDING',
                createdAt: { lt: olderThan },
            },
        });
    }

    // ─── AV Scan Lifecycle ───

    static async updateScanStatus(
        db: PrismaTx,
        id: string,
        scanStatus: 'PENDING' | 'CLEAN' | 'INFECTED' | 'SKIPPED',
        scanDetails?: string,
    ) {
        return db.fileRecord.update({
            where: { id },
            data: {
                scanStatus,
                ...(scanDetails ? { scanDetails } : {}),
                updatedAt: new Date(),
            },
        });
    }

    static async markScanClean(db: PrismaTx, id: string) {
        return FileRepository.updateScanStatus(db, id, 'CLEAN');
    }

    static async markScanInfected(db: PrismaTx, id: string, details?: string) {
        return FileRepository.updateScanStatus(db, id, 'INFECTED', details);
    }

    static async findPendingScan(db: PrismaTx, tenantId?: string) {
        const where: Record<string, unknown> = { scanStatus: 'PENDING', status: 'STORED' };
        if (tenantId) where.tenantId = tenantId;
        return db.fileRecord.findMany({
            where,
            orderBy: { createdAt: 'asc' },
            take: 100,
        });
    }

    /**
     * Look up a FileRecord by storage key, SCOPED TO A TENANT.
     *
     * The tenantId parameter is required rather than optional: this used to be
     * a bare `where: { pathKey }`, which would return another tenant's record
     * to any caller that guessed a key. Making the scope a required argument
     * means a future caller cannot omit it by accident.
     */
    static async getByPathKey(db: PrismaTx, pathKey: string, tenantId: string) {
        return db.fileRecord.findFirst({
            where: { pathKey, tenantId },
        });
    }
}
