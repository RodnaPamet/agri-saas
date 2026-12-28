import { RequestContext } from '../types';
import { assertTenantStorageRoom, recordingStoredObjects } from '@/lib/upload/storage-quota';
import { assertTenantNotPastDueRestricted } from '@/lib/billing/entitlements';
import { EvidenceRepository, EvidenceListFilters } from '../repositories/EvidenceRepository';
import { assertCanRead, assertCanWrite, assertCanAdmin, assertCanExport, assertNotWithheld } from '../policies/common';
import { logEvent } from '../events/audit';
import { evidenceRef, fileRef } from '@/lib/audit/subject-refs';
import { validateFile, uploadFile } from '@/lib/storage';
import { scanUploadedBuffer } from '@/lib/storage/av-scan';
import { assertNotInfected } from '@/lib/upload/scan-verdict';
import { badRequest, codedBadRequest, forbidden, codedNotFound } from '@/lib/errors/types';
import { isCodedFailure } from '@/lib/errors/coded-failure';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { cachedListRead, bumpEntityCacheVersion } from '@/lib/cache/list-cache';
import type { EvidenceType, ReviewCadence } from '@prisma/client';
import { z } from 'zod';
import { CreateEvidenceSchema, UpdateEvidenceSchema } from '@/lib/schemas';

/**
 * `includeDeleted` is a filter whose permission tier is HIGHER than the read
 * it rides on, and BOTH list paths go through this one function (#3272).
 *
 * Two spellings of one permission rule is how #1664 ended up enforced on one
 * path and not the other, and the failure direction here is privilege: a
 * missing check would let any READER see every soft-deleted evidence row on
 * the farm.
 *
 * `assertCanRead` still runs first on both paths — this is additive.
 */
function assertMayIncludeDeleted(
    ctx: RequestContext,
    filters?: { includeDeleted?: boolean },
): void {
    if (!filters?.includeDeleted) return;
    assertCanAdmin(ctx);
}

export async function listEvidence(
    ctx: RequestContext,
    filters?: EvidenceListFilters,
    options: { take?: number } = {},
) {
    assertCanRead(ctx);
    assertNotWithheld(ctx, 'evidence.view');
    assertMayIncludeDeleted(ctx, filters);
    return cachedListRead({
        ctx,
        entity: 'evidence',
        operation: 'list',
        // `take` participates in the cache key so a bounded SSR
        // result can't poison the unbounded API GET cache.
        params: options.take
            ? { ...(filters ?? {}), _take: options.take }
            : (filters ?? {}),
        loader: () =>
            runInTenantContext(ctx, (db) =>
                EvidenceRepository.list(db, ctx, filters, options),
            ),
    });
}

export async function listEvidencePaginated(ctx: RequestContext, params: {
    limit?: number; cursor?: string;
    // Multi-select facets travel as arrays the whole way down. The usecase
    // used to declare them `string`, which is what allowed a comma-joined
    // "FILE,LINK" to reach the repository and be cast into an enum filter.
    filters?: EvidenceListFilters;
}) {
    assertCanRead(ctx);
    assertNotWithheld(ctx, 'evidence.view');
    assertMayIncludeDeleted(ctx, params.filters);
    return cachedListRead({
        ctx,
        entity: 'evidence',
        operation: 'listPaginated',
        params,
        loader: () =>
            runInTenantContext(ctx, (db) =>
                EvidenceRepository.listPaginated(db, ctx, params),
            ),
    });
}

export async function getEvidence(ctx: RequestContext, id: string) {
    assertCanRead(ctx);
    assertNotWithheld(ctx, 'evidence.view');
    return runInTenantContext(ctx, async (db) => {
        const evidence = await EvidenceRepository.getById(db, ctx, id);
        if (!evidence) throw codedNotFound('EVIDENCE_NOT_FOUND', 'That evidence was not found.');
        // SP-3/audit — surface a SharePoint source link + last-sync time when
        // this evidence was imported from SharePoint (one mapping per evidence).
        const spMapping = await db.integrationSyncMapping.findFirst({
            where: {
                tenantId: ctx.tenantId,
                provider: 'sharepoint',
                localEntityType: 'Evidence',
                localEntityId: id,
            },
            select: { sourceUrl: true, lastSyncedAt: true, syncStatus: true },
        });
        // Only attach `sharePoint` when the evidence is SP-sourced — keeps the
        // shape unchanged for the common (non-SharePoint) case.
        if (!spMapping?.sourceUrl) return evidence;
        return {
            ...evidence,
            sharePoint: {
                sourceUrl: spMapping.sourceUrl,
                lastSyncedAt: spMapping.lastSyncedAt ? spMapping.lastSyncedAt.toISOString() : null,
                syncStatus: spMapping.syncStatus,
            },
        };
    });
}

/**
 * Sanitise an optional free-text field, preserving the three-state contract.
 *
 * `undefined` (no change) and `null` (clear) must survive untouched — coercing
 * either into `''` would turn "leave this alone" into "blank this out" on
 * every partial update.
 *
 * Evidence free text was persisted raw. Encryption is not the practice here
 * (these columns are not in the manifest, because the repository searches them
 * with `contains`), and neither is render-time escaping: the row is read
 * verbatim by the PDF export, the audit-pack share link, and any SDK consumer.
 * Epic C.5 puts sanitisation at the usecase layer for exactly that reason, and
 * evidence — the table whose whole job is being handed to an auditor — was
 * missing from the eight usecases the D.2 ratchet covers.
 */
function sanitizeOptional<T extends string | null | undefined>(value: T): T {
    if (value === undefined || value === null) return value;
    return sanitizePlainText(value as string) as T;
}

export async function createEvidence(
    ctx: RequestContext,
    data: z.infer<typeof CreateEvidenceSchema> & { file?: File },
) {
    assertCanWrite(ctx);
    assertNotWithheld(ctx, 'evidence.upload');

    // File upload happens outside the tenant transaction (filesystem I/O)
    let fileName = data.fileName || null;
    let fileSize = data.fileSize || null;
    let content = data.content || null;

    if (data.type === 'FILE' && data.file) {
        try {
            validateFile(data.file as File, { maxSizeMB: 20 });
            const uploadResult = await uploadFile(data.file as File);
            fileName = uploadResult.originalName;
            fileSize = uploadResult.size;
            content = uploadResult.fileName;
        } catch (err: unknown) {
            // A CODED refusal from the validator is already translatable, and
            // carries its own reason and params — pass it through rather than
            // flattening it into this code's message (#2059). Flattening is
            // what made `FILE_VALIDATION_ERROR` unentriable: the sentence was
            // the validator's own, so any entry here would have replaced
            // "max size is 20MB" with something generic.
            //
            // What remains for this code is the genuinely UNKNOWN failure —
            // the storage provider refusing, a network fault mid-upload — for
            // which a generic sentence is the honest one.
            if (isCodedFailure(err)) throw err;
            throw codedBadRequest('FILE_VALIDATION_ERROR', err instanceof Error ? err.message : 'File upload failed');
        }
    }

    const created = await runInTenantContext(ctx, async (db) => {
        // A person named in the body must belong to this farm (#3208).
        await assertActiveMembers(db, ctx, data.ownerUserId);
        const evidence = await EvidenceRepository.create(db, ctx, {

            type: data.type as EvidenceType,
            title: sanitizePlainText(data.title),
            // `content` is a URL for LINK evidence and a storage key for FILE
            // evidence, but free text for TEXT evidence — and the row is read
            // verbatim downstream, so it is sanitised for all three.
            content: sanitizeOptional(content),
            fileName,
            fileSize,
            category: sanitizeOptional(data.category),
            // B8 follow-up — trim + null-coerce so empty input
            // maps to "no folder" (the UI group-by keys on null).
            folder: data.folder?.trim() ? sanitizePlainText(data.folder.trim()) : null,
            owner: sanitizeOptional(data.owner),
            ownerUserId: data.ownerUserId || null,

            reviewCycle: (data.reviewCycle || null) as ReviewCadence | null,
            nextReviewDate: data.nextReviewDate ? new Date(data.nextReviewDate) : null,
            status: 'DRAFT',
        });

        await logEvent(db, ctx, {
            action: 'CREATE',
            entityType: 'Evidence',
            entityId: evidence.id,
            // Not the title: it is often the uploaded file's name, which can be
            // a person's (#3812). The audit screen shows the current title.
            details: `Created evidence: ${evidenceRef(evidence.id)}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'Evidence',
                operation: 'created',
                after: { type: data.type },
                summary: 'Created evidence',
            },
        });

        return evidence;
    });
    // List-cache invalidation.
    await bumpEntityCacheVersion(ctx, 'evidence');
    return created;
}

export async function updateEvidence(ctx: RequestContext, id: string, data: z.infer<typeof UpdateEvidenceSchema>) {
    assertCanWrite(ctx);
    assertNotWithheld(ctx, 'evidence.edit');

    const updated = await runInTenantContext(ctx, async (db) => {
        await assertActiveMembers(db, ctx, data.ownerUserId);
        const evidence = await EvidenceRepository.update(db, ctx, id, {
            title: sanitizeOptional(data.title),
            content: sanitizeOptional(data.content),
            category: sanitizeOptional(data.category),
            // B8 follow-up — folder is editable post-create. The
            // three-state contract is preserved (undefined = no
            // change; null = clear; string = set).
            folder:
                data.folder === undefined
                    ? undefined
                    : (data.folder?.trim() ? sanitizePlainText(data.folder.trim()) : null),
            owner: sanitizeOptional(data.owner),
            ownerUserId: data.ownerUserId,

            reviewCycle: data.reviewCycle as ReviewCadence | undefined,
            nextReviewDate: data.nextReviewDate ? new Date(data.nextReviewDate) : undefined,
        });

        if (!evidence) throw codedNotFound('EVIDENCE_NOT_FOUND', 'That evidence was not found.');

        await logEvent(db, ctx, {
            action: 'UPDATE',
            entityType: 'Evidence',
            entityId: id,
            details: `Evidence updated`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'Evidence',
                operation: 'updated',
                changedFields: Object.keys(data).filter(k => data[k as keyof typeof data] !== undefined),
                after: { category: data.category },
                summary: 'Evidence updated',
            },
        });

        return evidence;
    });
    await bumpEntityCacheVersion(ctx, 'evidence');
    return updated;
}

/**
 * Audit Coherence S3 (2026-05-22) — explicit state-machine table.
 *
 * Pre-this-PR `reviewEvidence` accepted any `action` string against
 * any current status; a `DRAFT → APPROVED` jump bypassed SUBMITTED.
 *
 * Author / submitter flow (EDITOR):
 *   DRAFT        → SUBMITTED   (ready for review)
 *   REJECTED     → SUBMITTED   (author revised; re-submit)
 *   NEEDS_REVIEW → SUBMITTED   (owner re-submits stale evidence)
 *
 * Reviewer flow (ADMIN):
 *   SUBMITTED → APPROVED
 *   SUBMITTED → REJECTED
 *
 * Out-of-band:
 *   APPROVED → NEEDS_REVIEW    (evidence-expiry cron, NOT this endpoint)
 */
const EVIDENCE_TRANSITIONS: Record<string, ReadonlySet<string>> = {
    DRAFT: new Set(['SUBMITTED']),
    REJECTED: new Set(['SUBMITTED']),
    NEEDS_REVIEW: new Set(['SUBMITTED']),
    SUBMITTED: new Set(['APPROVED', 'REJECTED']),
};

export async function reviewEvidence(ctx: RequestContext, id: string, data: { action: string; comment?: string | null }) {
    const { action, comment } = data;

    if (action === 'SUBMITTED') {
        assertCanWrite(ctx); // EDITOR
    } else if (action === 'APPROVED' || action === 'REJECTED') {
        assertCanAdmin(ctx); // ADMIN
    } else {
        throw badRequest('Invalid review action');
    }
    assertNotWithheld(ctx, 'evidence.edit');

    const result = await runInTenantContext(ctx, async (db) => {
        const evidence = await EvidenceRepository.getById(db, ctx, id);
        if (!evidence) throw codedNotFound('EVIDENCE_NOT_FOUND', 'That evidence was not found.');

        // Audit S3 — enforce the state machine BEFORE any write.
        const allowed = EVIDENCE_TRANSITIONS[evidence.status as string];
        if (!allowed || !allowed.has(action)) {
            throw badRequest(
                `Illegal evidence transition ${evidence.status} → ${action}. ` +
                    `From ${evidence.status} the only legal next states are: ` +
                    `${[...(allowed ?? [])].join(', ') || 'none'}.`,
            );
        }

        const newStatus = action as 'SUBMITTED' | 'APPROVED' | 'REJECTED';

        // An APPROVED review restarts the clock. `reviewCycle` had no reader
        // anywhere in the codebase: setting "review quarterly" scheduled
        // nothing, and once a date passed it stayed passed, so the dashboard's
        // overdue tile went red permanently. Approving is the event that means
        // "a person has looked at this", which is exactly what the interval
        // measures from.
        const nextReviewDate = newStatus === 'APPROVED'
            ? nextReviewDateAfter(evidence.reviewCycle, new Date())
            : undefined;

        await EvidenceRepository.update(db, ctx, id, {
            status: newStatus,
            // `undefined` leaves the column alone (no cadence, or not an
            // approval); a Date advances it.
            ...(nextReviewDate ? { nextReviewDate } : {}),
        });
        await EvidenceRepository.addReview(db, ctx, id, newStatus, comment);

        // Audit S3 — notification routes via `ownerUserId` only. The
        // legacy free-text `name`-based lookup retired here; rows
        // missing `ownerUserId` simply don't notify (graceful degrade), and
        // neither does an owner who is no longer an ACTIVE member.
        if (newStatus === 'APPROVED' || newStatus === 'REJECTED') {
            const ownerUser = evidence.ownerUserId
                ? await findActiveRecipient(db, ctx.tenantId, evidence.ownerUserId)
                : null;
            if (ownerUser) {
                await db.notification.create({
                    data: {
                        tenantId: ctx.tenantId,
                        userId: ownerUser.id,
                        type: newStatus === 'APPROVED' ? 'EVIDENCE_APPROVED' : 'EVIDENCE_REJECTED',
                        // A key per OUTCOME rather than one key with the status
                        // interpolated: `translateFor` is a plain interpolate
                        // with no ICU, and «одобрено»/«отхвърлено» are not a
                        // substitution into one sentence in Bulgarian. Same
                        // reason `agro.ts` carries two body keys (#2511).
                        //
                        // `evidence.title` and `comment` stay PASSTHROUGHS —
                        // the farmer's own file name and the reviewer's own
                        // words. Translating either would rewrite what a person
                        // wrote.
                        title: await translateFor(
                            resolveRecipientLocale(ownerUser.uiLanguage),
                            newStatus === 'APPROVED'
                                ? 'notifications.evidenceReview.approved.title'
                                : 'notifications.evidenceReview.rejected.title',
                            { title: evidence.title },
                        ),
                        message:
                            comment ||
                            (await translateFor(
                                resolveRecipientLocale(ownerUser.uiLanguage),
                                newStatus === 'APPROVED'
                                    ? 'notifications.evidenceReview.approved.body'
                                    : 'notifications.evidenceReview.rejected.body',
                                { title: evidence.title },
                            )),
                        /**
                         * TENANT-PREFIXED, and null rather than unprefixed
                         * (#2512) — see `field-operation.ts` for why null is
                         * the safe absent case.
                         *
                         * The LIST and not a detail page, deliberately: there
                         * is no `evidence/[id]` route, only
                         * `evidence/page.tsx`. #2512 reads the missing id as
                         * part of the defect; it is not — there is nowhere
                         * deeper to send anyone. Add the id here when a detail
                         * route exists.
                         */
                        linkUrl: ctx.tenantSlug ? `/t/${ctx.tenantSlug}/evidence` : null,
                    },
                });
            }
        }

        await logEvent(db, ctx, {
            action: 'STATUS_CHANGE',
            entityType: 'Evidence',
            entityId: id,
            // The comment is `EvidenceReview.comment`, encrypted there. The
            // trail records that the reviewer left one.
            details: `Evidence ${action}`,
            detailsJson: {
                category: 'status_change',
                entityName: 'Evidence',
                fromStatus: evidence.status,
                toStatus: action,
            },
            metadata: { hasComment: Boolean(comment) },
        });

        return { success: true, status: newStatus };
    });
    await bumpEntityCacheVersion(ctx, 'evidence');
    return result;
}

// ─── Soft Delete / Restore / Purge ───

import { restoreEntity, purgeEntity } from './soft-delete-operations';
import { markDeleted, withDeleted } from '@/lib/soft-delete';

export async function deleteEvidence(ctx: RequestContext, id: string) {
    assertCanAdmin(ctx);
    assertNotWithheld(ctx, 'evidence.edit');
    const result = await runInTenantContext(ctx, async (db) => {
        const evidence = await EvidenceRepository.getById(db, ctx, id);
        if (!evidence) throw codedNotFound('EVIDENCE_NOT_FOUND', 'That evidence was not found.');

        await db.evidence.updateMany({ where: { id, tenantId: ctx.tenantId }, data: markDeleted(ctx.userId) });

        await logEvent(db, ctx, {
            action: 'SOFT_DELETE',
            entityType: 'Evidence',
            entityId: id,
            details: `Evidence soft-deleted: ${evidenceRef(id)}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'Evidence',
                operation: 'deleted',
                summary: 'Evidence soft-deleted',
            },
        });
        return { success: true };
    });
    await bumpEntityCacheVersion(ctx, 'evidence');
    return result;
}

export async function bulkDeleteEvidence(
    ctx: RequestContext,
    evidenceIds: string[],
): Promise<{ deleted: number }> {
    assertCanAdmin(ctx);
    assertNotWithheld(ctx, 'evidence.edit');

    const result = await runInTenantContext(ctx, async (db) => {
        const rows = await db.evidence.findMany({
            where: { id: { in: evidenceIds }, tenantId: ctx.tenantId },
            select: { id: true },
        });
        if (rows.length === 0) return { deleted: 0 };

        await db.evidence.updateMany({
            where: { id: { in: rows.map((r) => r.id) }, tenantId: ctx.tenantId },
            data: markDeleted(ctx.userId),
        });

        for (const r of rows) {
            await logEvent(db, ctx, {
                action: 'SOFT_DELETE',
                entityType: 'Evidence',
                entityId: r.id,
                details: 'Evidence soft-deleted (bulk)',
                detailsJson: { category: 'entity_lifecycle', entityName: 'Evidence', operation: 'deleted', summary: 'SOFT_DELETE' },
            });
        }

        return { deleted: rows.length };
    });
    await bumpEntityCacheVersion(ctx, 'evidence');
    return result;
}

export async function restoreEvidence(ctx: RequestContext, id: string) {
    const result = await restoreEntity(ctx, 'Evidence', id);
    await bumpEntityCacheVersion(ctx, 'evidence');
    return result;
}

export async function purgeEvidence(ctx: RequestContext, id: string) {
    const result = await purgeEntity(ctx, 'Evidence', id);
    await bumpEntityCacheVersion(ctx, 'evidence');
    return result;
}

/**
 * RETIRED by #3272 — `listEvidence(ctx, { includeDeleted: true }, opts)`
 * replaces it.
 *
 * It took ONLY a ctx, which is what made the defect inevitable: the route had
 * no way to pass the caller's filters, so it dropped them. It was also
 * unbounded and returned a bare row rather than the tight `evidenceListSelect`
 * shape every other branch serves.
 *
 * Kept as a thin delegate rather than deleted, because the ADMIN gate is the
 * property its tests pin and the name is the clearest statement of it.
 */
export async function listEvidenceWithDeleted(
    ctx: RequestContext,
    filters?: EvidenceListFilters,
    options: { take?: number } = {},
) {
    return listEvidence(ctx, { ...filters, includeDeleted: true }, options);
}

/**
 * GET evidence metrics — ADMIN only.
 */
export async function getEvidenceMetrics(ctx: RequestContext) {
    assertCanAdmin(ctx);
    assertNotWithheld(ctx, 'evidence.view');
    const tenantId = ctx.tenantId;

    return runInTenantContext(ctx, async (db) => {
        // GRC teardown phase 2: the practice-linkage metrics went with the
        // model — `linkedFileEvidence`, `linkedRate` and
        // `topPracticesByEvidence` all counted Evidence.practiceId.
        const [totalEvidence, fileEvidence, fileRecordAgg] = await Promise.all([
            db.evidence.count({ where: { tenantId, deletedAt: null } }),
            db.evidence.count({ where: { tenantId, type: 'FILE', deletedAt: null } }),
            db.fileRecord.aggregate({
                where: { tenantId, status: 'STORED' },
                _sum: { sizeBytes: true },
                _count: { id: true },
            }),
        ]);

        const totalBytesStored = fileRecordAgg._sum?.sizeBytes ?? 0;
        const storedFileCount = fileRecordAgg._count?.id ?? 0;

        return {
            totalEvidence,
            fileEvidence,
            storedFileCount,
            totalBytesStored,
            totalBytesFormatted: totalBytesStored < 1048576
                ? `${(totalBytesStored / 1024).toFixed(1)} KB`
                : `${(totalBytesStored / 1048576).toFixed(1)} MB`,
        };
    });
}

// ─── File Upload / Download ───

import { FileRepository } from '../repositories/FileRepository';
import {
    getStorageProvider,
    buildTenantObjectKey,
    assertTenantKey,
    isAllowedMime,
    isAllowedSize,
    FILE_MAX_SIZE_BYTES,
} from '@/lib/storage';
import type { StorageDomain } from '@/lib/storage';
import { Readable } from 'stream';
import { env } from '@/env';
import { nextReviewDateAfter } from '@/lib/evidence/review-cadence';
import { reconcileMimeType } from '@/lib/storage/mime-sniff';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { logger } from '@/lib/observability/logger';
import { stripImageMetadata } from '@/lib/images/strip-metadata';
import { stripPdfMetadata } from '@/lib/files/strip-pdf-metadata';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { translateFor } from '@/lib/i18n/server-messages';
import { assertActiveMembers } from '../policies/member.policies';
import { findActiveRecipient } from '../notifications/active-recipients';

/**
 * The task, asset and owner an upload names must all belong to this farm. The
 * owner is included like every person named in a body (#3208).
 */
async function assertEvidenceTargets(
    db: PrismaTx,
    ctx: RequestContext,
    named: { taskId?: string | null; assetId?: string | null; ownerUserId?: string | null },
): Promise<void> {
    if (named.taskId) {
        const task = await db.task.findFirst({
            where: { id: named.taskId, tenantId: ctx.tenantId },
            select: { id: true },
        });
        if (!task) throw codedBadRequest('INVALID_TASK', 'Task not found or belongs to a different tenant');
    }
    if (named.assetId) {
        const asset = await db.asset.findFirst({
            where: { id: named.assetId, tenantId: ctx.tenantId },
            select: { id: true },
        });
        if (!asset) throw codedBadRequest('INVALID_ASSET', 'Asset not found or belongs to a different tenant');
    }
    await assertActiveMembers(db, ctx, named.ownerUserId);
}

/**
 * Upload a file and create an Evidence record of type FILE in one flow.
 * Streams to disk + computes SHA-256 + creates FileRecord + Evidence.
 * Supports SHA-256 dedup: reuses existing FileRecord if same hash+tenant.
 */
export async function uploadEvidenceFile(
    ctx: RequestContext,
    file: File,
    metadata: {
        title?: string;
        /** Source task — set when uploaded from a task's Evidence tab. */
        taskId?: string | null;
        /** Source asset — set when uploaded from that entity's Evidence tab. */
        assetId?: string | null;
        category?: string | null;
        /** B8 follow-up — folder applied to the newly-created
         *  evidence row. Trimmed + null-coerced inside `create`. */
        folder?: string | null;
        owner?: string | null;         // Legacy free-text
        ownerUserId?: string | null;   // Real user FK (preferred)
        reviewCycle?: string | null;
        nextReviewDate?: string | null;
        domain?: StorageDomain;
    },
) {
    assertCanWrite(ctx);
    assertNotWithheld(ctx, 'evidence.upload');

    // #2030 — the past-due gate, HERE rather than inherited.
    //
    // CLAUDE.md, `entitlements.ts` and `ingest.ts` each ASSERTED, until this
    // change, that uploads were gated once at `ingestUploadedFile` — "the choke
    // point every record-backed upload reaches". Measured 2026-10-23: two of
    // six paths reached it, and `assertTenantNotPastDueRestricted` had exactly
    // ONE call site in the repository. This path was not it, so a past-due
    // tenant could still store bytes through it. All three now say so.
    await assertTenantNotPastDueRestricted(ctx.tenantId, 'upload');

    // Validate before writing.
    //
    // `file.type` is the CLIENT's claim — the browser's guess, or on a
    // hand-built multipart request simply a string the caller chose. Checking
    // only the claim means the allowlist gates on a value the uploader
    // practices, and since the type is persisted and replayed as the download
    // `Content-Type`, it also let the uploader choose what a future browser
    // would treat the bytes as. The claim is checked here to reject the
    // obvious cases early and cheaply, and the BYTES are checked below, once
    // we hold them.
    const declaredMime = file.type || 'application/octet-stream';
    if (!isAllowedMime(declaredMime)) {
        throw codedBadRequest('FILE_TYPE_NOT_ALLOWED', `MIME type "${declaredMime}" is not allowed`, {
            reason: 'declared',   // the client's CLAIM, not the bytes (#2059)
        });
    }
    if (!isAllowedSize(file.size)) {
        throw codedBadRequest('FILE_TOO_LARGE', `File exceeds maximum size of ${FILE_MAX_SIZE_BYTES} bytes`);
    }

    // Everything the request NAMES is checked before any bytes are written, so
    // a wrong task, asset or owner costs a lookup rather than a scan, a decode
    // and an object to clean up. Asked again inside the write below.
    await runInTenantContext(ctx, (db) => assertEvidenceTargets(db, ctx, metadata));
    // A full farm is told so before its file is scanned, decoded and written.
    // `createPending` asks again under a lock, and that answer decides.
    await assertTenantStorageRoom(ctx.tenantId, file.size);

    const storage = getStorageProvider();
    const originalName = file.name || 'unnamed';
    const domain = metadata.domain || 'evidence';
    const pathKey = buildTenantObjectKey(ctx.tenantId, domain, originalName);

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // What the bytes actually are. A recognisable signature that contradicts
    // the claim wins, and the resolved type is re-checked against the
    // allowlist — so a file that declared `text/plain` to get past the gate is
    // stored and served as whatever it really is, and is rejected outright if
    // that is not admissible.
    const { resolved: mimeType, detected, corrected } = reconcileMimeType(declaredMime, buffer);
    if (corrected) {
        if (!isAllowedMime(mimeType)) {
            throw codedBadRequest('FILE_TYPE_NOT_ALLOWED',
                `File content is "${mimeType}", which is not allowed`,
                // The SIGNATURE beat the claim — a different refusal from
                // `declared`, and the one worth telling a user apart (#2059).
                { reason: 'content' },
            );
        }
        logger.warn('upload declared a MIME type its bytes contradict', {
            component: 'evidence',
            tenantId: ctx.tenantId,
            declaredMime,
            detected,
        });
    }

    // AV scan on the buffer we already hold, BEFORE the record is marked
    // stored. Resolves to a terminal status — never PENDING unless a
    // configured scanner erred under strict mode.
    //
    // MOVED ahead of the write by #1812: the strip below DECODES the caller's
    // bytes, and a decoder fed attacker-controlled input wants a scan in
    // front of it. Same ordering, same reason, as `account/avatar.ts`.
    const scanStatus = await scanUploadedBuffer(buffer);
    // Refused here, with nothing decoded and nothing written: no mode would
    // ever serve it back. A PENDING file is kept, and the download gate holds
    // it — the split `ingestUploadedFile` calls `storeUnverified`.
    assertNotInfected(scanStatus, { component: 'evidence', subjectId: ctx.tenantId });

    // EXIF/GPS stripped before the bytes land — #1812. An evidence photo is
    // the live case for this, not a hypothetical one: a farmer photographs a
    // field from the field, and the GPS tag in that photo is the parcel's
    // location. Non-images pass through undecoded.
    //
    // The RESOLVED `mimeType`, never the declared one.
    const { bytes: imageStripped } = await stripImageMetadata(buffer, mimeType, {
        component: 'evidence',
    });

    // …and document metadata stripped from a PDF — #2035.
    //
    // CHAINED rather than branched, and the two are mutually exclusive by
    // resolved MIME: `stripImageMetadata` returns a PDF untouched and
    // undecoded (it must never reach libvips, which would rasterise away the
    // text layer that for an invoice or a БАБХ form IS the content), and
    // `stripPdfMetadata` returns an image untouched. So each file is rewritten
    // by exactly one of them, and a type neither handles — a zip, a shapefile
    // — passes through both.
    //
    // Unlike the image strip this one can REFUSE: a PDF whose bytes cannot be
    // parsed throws a coded 400 rather than being stored unstripped, because a
    // privacy property that degrades silently to no privacy is not one.
    const { bytes: toStore } = await stripPdfMetadata(imageStripped, mimeType, {
        component: 'evidence',
    });

    // `toStore`, so `writeResult.sha256` digests the bytes actually stored.
    const readable = Readable.from(toStore);
    const writeResult = await storage.write(pathKey, readable, { mimeType });

    // Create FileRecord + Evidence in a transaction
    const result = await recordingStoredObjects(ctx.tenantId, [pathKey], () => runInTenantContext(ctx, async (db) => {
        const taskId = metadata.taskId || null;
        const assetId = metadata.assetId || null;
        await assertEvidenceTargets(db, ctx, metadata);

        // ─── SHA-256 Dedup ───
        const existingFile = await FileRepository.findBySha256(db, ctx.tenantId, writeResult.sha256, 'evidence');
        let fileRecordId: string;
        let deduplicated = false;

        if (existingFile && existingFile.status === 'STORED') {
            // Reuse existing FileRecord — delete the new file
            fileRecordId = existingFile.id;
            deduplicated = true;
            try { await storage.delete(pathKey); } catch { /* best effort */ }
        } else {
            // Create new FileRecord with cloud storage metadata
            const fileRecord = await FileRepository.createPending(db, ctx, {
                pathKey,
                originalName,
                mimeType,
                sizeBytes: writeResult.sizeBytes,
                sha256: writeResult.sha256,
                storageProvider: storage.name,
                bucket: env.S3_BUCKET || null,
                domain,
            });
            // Scan before the file is treated as usable, and persist a TERMINAL
            // status. Leaving it PENDING was a trap: nothing advances that state.
            await FileRepository.markStored(db, ctx, fileRecord.id, scanStatus);
            fileRecordId = fileRecord.id;
        }

        // Create Evidence linked to FileRecord.
        const evidence = await EvidenceRepository.create(db, ctx, {
            type: 'FILE' as EvidenceType,
            // Title defaults to the uploaded filename, which is user-supplied
            // too — a file can be named anything.
            title: sanitizePlainText(metadata.title || originalName),
            // `content` is the storage key we built, not caller text; it is
            // left alone deliberately (sanitising a path key would be a way to
            // corrupt it, and buildTenantObjectKey already constrains it).
            content: pathKey,
            fileName: originalName,
            fileSize: writeResult.sizeBytes,
            fileRecordId,
            taskId,
            assetId,
            category: metadata.category ? sanitizePlainText(metadata.category) : undefined,
            // B8 follow-up — same null-coercion as the TEXT path.
            folder: metadata.folder?.trim() ? sanitizePlainText(metadata.folder.trim()) : null,
            owner: metadata.owner ? sanitizePlainText(metadata.owner) : undefined,
            ownerUserId: metadata.ownerUserId || null,
            reviewCycle: (metadata.reviewCycle || null) as ReviewCadence | null,
            nextReviewDate: metadata.nextReviewDate ? new Date(metadata.nextReviewDate) : null,
            status: 'DRAFT',
        });

        // Bridge: create PracticeEvidenceLink so evidence shows in the practice
        // evidence tab.
        //
        // This used to be a `create` inside `try { } catch { }`, with the
        // comment "duplicate link is acceptable". The catch caught the JS
        // exception; it did not undo anything. `db` here is an INTERACTIVE
        // Postgres transaction, and a unique violation (23505) aborts the
        // whole transaction at the database — every subsequent statement then
        // fails with 25P02 "current transaction is aborted". So the swallow
        // did the opposite of what it claimed: instead of tolerating a
        // duplicate link, it poisoned the transaction, and the audit write
        // immediately below it took the upload down with it. Uploading the
        // same file to a practice twice — the ordinary case this catch existed
        // to permit — was exactly what broke.
        //
        // `createMany({ skipDuplicates })` compiles to ON CONFLICT DO NOTHING,
        // so the conflict is resolved inside the statement and 23505 is never
        // raised. Nothing is swallowed either: a real failure (bad FK, RLS
        // denial) still throws and still rolls the upload back, which is what
        // should happen.

        const eventAction = deduplicated ? 'FILE_DEDUP_REUSED' : 'EVIDENCE_FILE_UPLOADED';
        await logEvent(db, ctx, {
            action: eventAction,
            entityType: 'Evidence',
            entityId: evidence.id,
            details: `File uploaded: ${evidenceRef(evidence.id)}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'Evidence',
                operation: 'created',
                after: {
                    fileRecordId,
                    mimeType,
                    sizeBytes: writeResult.sizeBytes,
                    sha256: writeResult.sha256,
                    deduplicated,
                    storageProvider: storage.name,
                },
                summary: 'File uploaded',
            },
        });

        return {
            ...evidence,
            fileRecord: {
                id: fileRecordId,
                originalName,
                mimeType,
                sizeBytes: writeResult.sizeBytes,
                sha256: writeResult.sha256,
                status: 'STORED',
                deduplicated,
                storageProvider: storage.name,
            },
        };
    }));
    // List-cache invalidation — same pair as createEvidence(): a new
    // Evidence row should appear in the evidence list immediately,
    // and if linked to a practice the practice's evidence-count is now
    // stale too. Without these bumps the list cache returns the
    // pre-upload view for up to 60s (TTL), and the e2e
    // upload-then-verify flow times out waiting for the new row.
    await bumpEntityCacheVersion(ctx, 'evidence');
    return result;
}

/**
 * Get file metadata for secure download (tenant check).
 */
export async function getEvidenceFileRecord(ctx: RequestContext, fileId: string) {
    assertCanRead(ctx);
    assertNotWithheld(ctx, 'evidence.view');

    return runInTenantContext(ctx, async (db) => {
        const fileRecord = await FileRepository.getById(db, ctx, fileId);
        if (!fileRecord) throw codedNotFound('FILE_NOT_FOUND', 'That file was not found.');
        if (fileRecord.status === 'DELETED') throw codedNotFound('FILE_DELETED', 'That file has been deleted.');
        return fileRecord;
    });
}

/**
 * ── Why `assertTenantKey` is here (inherited from the deleted `file.ts`) ──
 *
 * **Resolve, then read what you resolved.** The caller's string is used ONLY
 * to look up a tenant-owned FileRecord; every subsequent operation uses
 * `fileRecord.pathKey`. A previous download path checked one value and read
 * another: it asked `isFileOwnedByTenant(fileName)` — which returned true if
 * ANY evidence row in the tenant had `content === fileName`, and `content` is
 * caller-supplied free text — then passed the raw `fileName` to
 * `storage.readStream` with no `assertTenantKey` on the local branch.
 *
 * So the attack was: create an evidence record whose content is another
 * tenant's storage key, then request that key. The ownership check passed on
 * your own row and the bytes streamed from theirs. Production runs the local
 * provider on one shared volume, so "another tenant's key" is a real path.
 *
 * That text lived in `src/app-layer/usecases/file.ts`, which is now deleted
 * along with the three uncalled routes that reached it. It is reproduced here
 * because it is the only record of WHY the `assertTenantKey` below is not
 * redundant belt-and-braces, and an unexplained guard is a guard someone
 * deletes.
 *
 * STRICT DOWNLOAD POLICY (Option A):
 * - ADMIN/EDITOR (canWrite): can download any tenant file evidence.
 * - READER/AUDITOR: can download ONLY evidence with a PROVENANCE — a row
 *   attached to a known farm record (asset or task).
 * - Soft-deleted evidence blocks download for all roles.
 *
 * The gate read `practiceId` originally; GRC teardown phase 2 re-based it
 * onto `assetId ?? taskId ?? sourceLogEntryId` rather than deleting it,
 * because deleting the condition would have widened READER/AUDITOR access
 * to EVERY file in the tenant.
 *
 * `sourceLogEntryId` has now been dropped from that expression along with
 * the column. Its writer — `attachAutoEvidenceFromLogEntry` — minted
 * evidence by walking Framework -> FrameworkRequirement ->
 * PracticeRequirementLink -> Practice, and phase 3 deleted every hop, so
 * nothing had written it since. Production carried 0 Evidence rows at the
 * time of removal (re-measured, not assumed), so no row lost access.
 *
 * Both surviving columns are still actively written: assetId by
 * `linkAssetEvidence` + the upload metadata, taskId by `linkTaskEvidence`
 * + the farm-task upload form.
 *
 * Note the `evidence ? … : null` shape below. `!evidence?.practiceId` was
 * true when NO Evidence row existed at all, so a file with no evidence row
 * was denied to a reader; the explicit form preserves that rather than
 * letting an absent row read as "no provenance required".
 */
export async function downloadEvidenceFile(ctx: RequestContext, fileId: string) {
    assertCanRead(ctx);

    return runInTenantContext(ctx, async (db) => {
        const fileRecord = await FileRepository.getById(db, ctx, fileId);
        if (!fileRecord) throw codedNotFound('FILE_NOT_FOUND', 'That file was not found.');
        if (fileRecord.status !== 'STORED') throw codedNotFound('FILE_NOT_DOWNLOADABLE', 'That file is not available for download.');

        // Tenant isolation guard
        assertTenantKey(fileRecord.pathKey, ctx.tenantId);

        // A saved ДНЕВНИК (`saveFarmRecordDiary`) is a generated export, not a
        // file somebody uploaded, so downloading it later needs what
        // generating it needed.
        if (fileRecord.domain === 'reports') assertCanExport(ctx);

        // This route takes any FileRecord id, and the documents library has a
        // permission of its own that a custom role can switch off. Without it
        // the answer is the one a missing file gets.
        if (!ctx.appPermissions.documents?.view) {
            const document = await db.farmDocument.findFirst({
                where: { tenantId: ctx.tenantId, fileRecordId: fileId },
                select: { id: true },
            });
            if (document) throw codedNotFound('FILE_NOT_FOUND', 'That file was not found.');
        }

        // ─── AV Scan Guard ───
        // `env.AV_SCAN_MODE` is `z.enum([...]).default("strict")`, so it is
        // never absent in production. It WAS absent under jest until #2518,
        // because `SKIP_ENV_VALIDATION=1` makes `@t3-oss/env` skip zod
        // entirely — defaults included — and this `||` then resolved the gate
        // to `permissive`, so a PENDING (unscanned) evidence file was
        // downloadable in every unit test while the schema declared strict.
        //
        // `?? 'strict'` rather than `|| 'permissive'`: the fallback now agrees
        // with the schema and fails CLOSED. It is unreachable on both paths,
        // which is exactly why it mattered — a fail-OPEN fallback nothing can
        // reach is still the sentence the next reader believes, and this one
        // contradicted the schema two files away.
        //
        // Note this gate is NOT `isDownloadAllowed` from `@/lib/storage/av-scan`;
        // it is a second, inline implementation for the evidence path. Both
        // refuse INFECTED and both let SKIPPED through.
        const scanMode = env.AV_SCAN_MODE ?? 'strict';
        const scanStatus = fileRecord.scanStatus || 'PENDING';

        if (scanStatus === 'INFECTED') {
            throw forbidden('This file has been flagged as infected by antivirus scanning and cannot be downloaded.');
        }

        if (scanMode === 'strict' && scanStatus === 'PENDING') {
            throw forbidden('This file is pending antivirus scan and cannot be downloaded yet. Please try again later.');
        }

        // ─── Strict Policy: provenance-aware access ───
        // `withDeleted` is load-bearing, not decoration. Evidence is in
        // SOFT_DELETE_TARGETS, so without it the soft-delete extension
        // injects `deletedAt: null` and a soft-deleted row comes back as
        // NULL — which made the `evidence?.deletedAt` check below
        // UNREACHABLE. A READER was still denied (null row ⇒ no
        // provenance), but a caller with canWrite skips the provenance
        // gate entirely and downloaded soft-deleted evidence.
        //
        // The unit test for that branch passed throughout, because its
        // mock returned a row with `deletedAt` set — a shape the real
        // extension never produces.
        const evidence = await db.evidence.findFirst(withDeleted({
            where: { tenantId: ctx.tenantId, fileRecordId: fileId },
            select: { id: true, assetId: true, taskId: true, deletedAt: true },
        }));

        if (evidence?.deletedAt) {
            throw codedNotFound('EVIDENCE_DELETED', 'That evidence has been deleted.');
        }

        if (!ctx.permissions.canWrite) {
            const provenance = evidence
                ? (evidence.assetId ?? evidence.taskId)
                : null;
            if (!provenance) {
                throw forbidden('You can only download evidence that is attached to an asset or a task. Contact an admin to attach this evidence.');
            }
        }

        await logEvent(db, ctx, {
            action: 'EVIDENCE_DOWNLOADED',
            entityType: 'FileRecord',
            entityId: fileId,
            details: `Evidence file downloaded: ${fileRef(fileId)}`,
            detailsJson: {
                category: 'access',
                // `'login'` until #3285 — a file download audited as an
                // authentication event. It typechecked because `AccessDetails`
                // offered no value describing a download, so a SIEM counting
                // logins counted evidence downloads.
                operation: 'file_downloaded',
                detail: 'Evidence downloaded',
                // `targetUserId: ctx.userId` was here too, which said a person
                // performed an access change on THEMSELVES. The field is for
                // the user an access change is ABOUT; a download is about a
                // file, and the actor is already on the row.
            },
        });

        // ─── Dual-read: dispatch by record's storage provider ───
        // During migration, old files may be on 'local' while app is configured for 's3'.
        // Always read from the backend that stored the file.
        const recordProvider = (fileRecord.storageProvider || 'local') as import('@/lib/storage/types').StorageProviderType;
        // `@/lib/storage` — NOT `@/lib/storage/index`. Those are two
        // DIFFERENT modules: `src/lib/storage.ts` (a file, which wins over
        // the directory) re-exports the abstraction in
        // `src/lib/storage/index.ts`. This line said `/index` while the
        // static import at the top of this section says `@/lib/storage`,
        // so a test mocking the latter still got the REAL provider here —
        // and the real local provider's `createReadStream` on a fixture
        // path emits an unhandled 'error' that kills the worker process
        // rather than failing an assertion. Keep one specifier per module.
        const { getProviderByName } = await import('@/lib/storage');
        const readProvider = getProviderByName(recordProvider);

        if (readProvider.name === 's3') {
            // S3: return presigned download URL (client-side redirect)
            const downloadUrl = await readProvider.createSignedDownloadUrl(fileRecord.pathKey, {
                expiresIn: 300, // 5 minutes
                downloadFilename: fileRecord.originalName,
            });
            return {
                mode: 'redirect' as const,
                downloadUrl,
                originalName: fileRecord.originalName,
                mimeType: fileRecord.mimeType,
                sizeBytes: fileRecord.sizeBytes,
                sha256: fileRecord.sha256,
            };
        }

        // Local: stream file through the server
        return {
            mode: 'stream' as const,
            stream: readProvider.readStream(fileRecord.pathKey),
            originalName: fileRecord.originalName,
            mimeType: fileRecord.mimeType,
            sizeBytes: fileRecord.sizeBytes,
            sha256: fileRecord.sha256,
        };
    });
}
