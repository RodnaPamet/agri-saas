/**
 * POST /api/t/[tenantSlug]/evidence/imports — Epic 43.3
 *
 * Stages an uploaded ZIP archive in tenant-scoped storage and
 * enqueues the `evidence-import` BullMQ job to extract its contents
 * into individual evidence rows.
 *
 * Why HTTP doesn't extract synchronously: ZIP archives can hold
 * hundreds of files and decompressing them inside the request would
 * stall the runtime for minutes. The handler's contract is just
 * "accept + stage + enqueue"; the worker does the actual work.
 *
 * Tenant scoping + permission gating: same as the single-file
 * upload route. We require the request's resolved context (already
 * tenant-checked by `getTenantCtx`) plus `evidence.upload`. The
 * worker re-asserts the same permission when building its own
 * RequestContext, so a permission revocation between accept-time
 * and run-time still bounces the import.
 */

import { NextRequest } from 'next/server';
import { EVIDENCE_IMPORT_LIMIT } from '@/lib/security/rate-limit';
import { assertTenantStorageRoom, recordingStoredObjects } from '@/lib/upload/storage-quota';
import { Readable } from 'node:stream';

import { getTenantCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { getStorageProvider, buildTenantObjectKey } from '@/lib/storage';
import { scanUploadedBuffer } from '@/lib/storage/av-scan';
import { assertMayOpen } from '@/lib/upload/scan-verdict';
import { FileRepository } from '@/app-layer/repositories/FileRepository';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { assertTenantNotPastDueRestricted } from '@/lib/billing/entitlements';
import { env } from '@/env';
import { enqueue } from '@/app-layer/jobs/queue';
import { logger } from '@/lib/observability/logger';
import {
    assertRequestBodyWithinProxyLimit,
    reachableCap,
} from '@/lib/http/upload-body-limit';

// Cap on staged ZIP size — large enough for a real evidence pack,
// small enough to refuse pathological uploads at the boundary
// (worker's safety guards still re-check after extraction begins).
/**
 * CLAMPED to what the proxy will pass (#3316). It declared 100 MB and the
 * proxy hands a route at most 10 MiB, so every archive between the two was
 * truncated before `req.formData()` ran and the uploader got a generic 500.
 */
const MAX_ARCHIVE_BYTES = reachableCap(100 * 1024 * 1024);

const ALLOWED_ARCHIVE_MIMES = new Set([
    'application/zip',
    'application/x-zip-compressed',
    'application/octet-stream', // some browsers flag .zip this way
]);

export const POST = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);

        if (!ctx.appPermissions.evidence.upload) {
            return jsonResponse(
                { error: 'evidence.upload permission required' },
                { status: 403 },
            );
        }

        // Refuse a body the proxy would truncate, BEFORE the form is read
        // (#3316). Past `proxyClientMaxBodySize` Next ends the stream rather
        // than refusing, so `formData()` throws on a partial body and the
        // uploader got a generic 500 for a file the server never saw.
        assertRequestBodyWithinProxyLimit(req.headers.get('content-length'));

        const formData = await req.formData();
        const file = formData.get('file');
        if (!file || !(file instanceof File)) {
            return jsonResponse(
                { error: 'Missing or invalid file in form data' },
                { status: 400 },
            );
        }

        // Cheap up-front guards — sized + extension + MIME. Each one
        // gives the operator a clearer 4xx than waiting for the
        // worker to bounce the archive.
        if (file.size === 0) {
            return jsonResponse(
                { error: 'Archive is empty' },
                { status: 400 },
            );
        }
        if (file.size > MAX_ARCHIVE_BYTES) {
            return jsonResponse(
                {
                    error: `Archive exceeds the ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB cap`,
                },
                { status: 413 },
            );
        }
        const lowerName = (file.name || '').toLowerCase();
        if (!lowerName.endsWith('.zip')) {
            return jsonResponse(
                { error: 'Only .zip archives are accepted' },
                { status: 415 },
            );
        }
        if (file.type && !ALLOWED_ARCHIVE_MIMES.has(file.type.toLowerCase())) {
            return jsonResponse(
                { error: `Archive MIME "${file.type}" is not accepted` },
                { status: 415 },
            );
        }

        // #2030 — the past-due gate, HERE rather than inherited.
        //
        // CLAUDE.md, `entitlements.ts` and `ingest.ts` each ASSERTED, until
        // this change, that uploads were gated once at `ingestUploadedFile` —
        // "the choke point every record-backed upload reaches". Measured
        // 2026-10-23: two of six paths reached it, and
        // `assertTenantNotPastDueRestricted` had exactly ONE call site in the
        // repository. This route was not it, so a past-due tenant could still
        // stage an evidence bundle through it. All three now say so.
        //
        // Placed AFTER the cheap format rejections and BEFORE the first byte is
        // written: a 415 for a file we would refuse anyway costs the caller
        // nothing and tells them something more useful than a billing error.
        await assertTenantNotPastDueRestricted(ctx.tenantId, 'upload');
        // The staged archive counts towards the farm's storage until the job
        // deletes it. `createPending` asks again under a lock.
        await assertTenantStorageRoom(ctx.tenantId, file.size);

        // ── Stage to storage ───────────────────────────────────────
        const storage = getStorageProvider();
        const originalName = file.name || 'bundle.zip';
        const pathKey = buildTenantObjectKey(
            ctx.tenantId,
            'temp',
            `evidence-import-${Date.now()}-${originalName}`,
        );
        const buffer = Buffer.from(await file.arrayBuffer());
        // A REAL verdict, not the absent argument this used to pass.
        //
        // `markStored`'s `scanStatus` carried a `= 'SKIPPED'` default and
        // this call omitted it, so a 100 MB archive of arbitrary uploaded
        // files was recorded as stored AND downloadable
        // (`isDownloadAllowed('SKIPPED')` is true in every AV mode) without
        // a byte of it reaching the scanner. The archive is the single most
        // attractive thing on this surface to smuggle something into,
        // because every file inside it is extracted and kept.
        //
        // The bytes are already buffered (the size cap is enforced on them),
        // so this adds no I/O the request was not already doing.
        const scanStatus = await scanUploadedBuffer(buffer);
        // The verdict used to be recorded and the import queued whatever it
        // said. A refused archive is neither written nor queued.
        assertMayOpen(scanStatus, { component: 'evidence-import-route', subjectId: ctx.tenantId });

        const writeResult = await storage.write(
            pathKey,
            Readable.from(buffer),
            { mimeType: file.type || 'application/zip' },
        );

        // Track the staging upload as a FileRecord so cleanup +
        // observability stay consistent with every other ingest path.
        const fileRecord = await recordingStoredObjects(ctx.tenantId, [pathKey], () => runInTenantContext(ctx, async (db) => {
            const fr = await FileRepository.createPending(db, ctx, {
                pathKey,
                originalName,
                mimeType: file.type || 'application/zip',
                sizeBytes: writeResult.sizeBytes,
                sha256: writeResult.sha256,
                storageProvider: storage.name,
                bucket: env.S3_BUCKET || null,
                domain: 'temp',
            });
            await FileRepository.markStored(db, ctx, fr.id, scanStatus);
            return fr;
        }));

        // ── Optional metadata applies to every extracted file ──────
        const retentionUntil =
            (formData.get('retentionUntil') as string | null) || null;
        const category = (formData.get('category') as string | null) || null;

        // ── Enqueue the worker ─────────────────────────────────────
        const job = await enqueue('evidence-import', {
            tenantId: ctx.tenantId,
            initiatedByUserId: ctx.userId,
            stagingPathKey: pathKey,
            stagingFileRecordId: fileRecord.id,
            retentionUntilIso: retentionUntil,
            category,
            requestId: ctx.requestId,
        });

        logger.info('evidence-import.enqueued', {
            component: 'evidence-import-route',
            tenantId: ctx.tenantId,
            stagingPathKey: pathKey,
            jobId: job.id,
            sizeBytes: writeResult.sizeBytes,
        });

        return jsonResponse(
            {
                jobId: job.id,
                stagingFileRecordId: fileRecord.id,
                sizeBytes: writeResult.sizeBytes,
                status: 'queued',
            },
            { status: 202 },
        );
    },
    { rateLimit: { config: EVIDENCE_IMPORT_LIMIT, scope: 'evidence-import' } },
);
