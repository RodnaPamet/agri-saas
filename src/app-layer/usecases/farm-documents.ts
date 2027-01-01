/**
 * «Документи» — the farm document library (#2495, delivery step 2).
 *
 * One library per farm. Everyone in the farm sees and previews it; writers
 * and above upload; the uploader or an admin deletes. MECHANISATOR has no
 * access at all, and that confinement is NOT enforced here — it is
 * `isOperatorAllowedPath`, which does not admit a `documents` prefix. See
 * Decision 1 on the issue for why a general document library is not
 * something the sprayer persona gets: this library is designed to hold lease
 * contracts, and `ParcelLease.lessorName` is in `ENCRYPTED_FIELDS` precisely
 * because it is third-party personal data.
 *
 * ## Ingest and `markStored` live in ONE file deliberately
 *
 * `past-due-capability-coverage` §5 derives its population from who calls
 * `FileRepository.markStored`, and accepts a file that either gates directly
 * or calls `ingestUploadedFile` — which gates internally
 * (`ingest.ts`, `assertTenantNotPastDueRestricted(tenantId, 'upload')`).
 * That check runs PER FILE, so splitting the ingest call away from the
 * `markStored` call would leave this module an ungated upload writer. Keep
 * them together.
 *
 * ## A stored file may be one the scanner could not check
 *
 * An INFECTED upload is refused and never stored. One the scanner could not
 * check is kept (`storeUnverified`), which is safe only because every read
 * goes through a route that asks `isDownloadAllowed` first. For
 * this feature that route is `GET /documents/{id}/content`, served by
 * `downloadFarmDocument` below — which is why that function is registered in
 * `USECASE_SEAMS` in `download-route-gate-reachability`. A download path here
 * with no gate would not just leak one file; it would retroactively remove
 * the reason a file nobody vouched for may be stored.
 */
import { Prisma, type DocumentRetention } from '@prisma/client';
import { recordingStoredObjects } from '@/lib/upload/storage-quota';

import type { RequestContext } from '../types';
import { heldByLotRefusal, holdOf, HOLDING_LINKS, isHeld, lotsUnnamedFor, type HeldByLots, type HoldingLink, type LotsUnnamed } from './document-lot-holds';
import { assertCanAdmin, assertCanRead, assertCanWrite } from '../policies/common';
import { FileRepository } from '../repositories/FileRepository';
import { logEvent } from '../events/audit';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { ingestUploadedFile } from '@/lib/upload/ingest';
import { isDownloadAllowed } from '@/lib/storage/av-scan';
import { assertTenantKey, getStorageProvider } from '@/lib/storage';
import { codedBadRequest, codedForbidden, codedNotFound } from '@/lib/errors/types';
import { farmToday } from '@/lib/calendar-day-key';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { isUniqueViolation } from '@/lib/errors/prisma';
import { addMonthsToDay } from '@/lib/documents/day-arithmetic';
import {
    assertDocumentStorageBudget,
    documentStorageLimitBytes,
    type DocumentStorageUsage,
} from '../documents/budget';

/**
 * One page of the library. The list is newest-first and the phone does not
 * paginate it, so this is a CAP with a `truncated` flag rather than a cursor
 * — the same shape the issue specifies. `take: CAP + 1` is what makes
 * `truncated` honest; counting separately would be a second query that can
 * disagree with the page.
 */
export const DOCUMENT_PAGE_SIZE = 200;

/** Months per retention period. `NONE` is «Без срок» — no expiry at all. */
const RETENTION_MONTHS: Record<DocumentRetention, number | null> = {
    P3M: 3,
    P6M: 6,
    P1Y: 12,
    P2Y: 24,
    P5Y: 60,
    NONE: null,
};

/**
 * The expiry DAY KEY for a document uploaded today, or null for «Без срок».
 *
 * Integer month arithmetic on a `YYYY-MM-DD` string, with month-end
 * clamping — never `Date` arithmetic. The schema docblock states the rule:
 * the concept is a calendar date, lexicographic order IS calendar order, and
 * there is no DST boundary to get wrong. A 31 January upload with a 1-month
 * period expires on 28 (or 29) February, not on 3 March.
 *
 * Computed in `FARM_TIME_ZONE` via `farmToday`, never `NOTIFICATIONS_TZ`,
 * which defaults to Europe/London and would roll the day over an hour early
 * for part of the year.
 */
export function documentExpiryDayKey(
    retention: DocumentRetention,
    now: Date = new Date(),
): string | null {
    const months = RETENTION_MONTHS[retention];
    if (months == null) return null;

    return addMonthsToDay(farmToday(now), months);
}

export interface FarmDocumentRow {
    id: string;
    name: string | null;
    contentType: string;
    sizeBytes: number;
    uploadedAt: string;
    uploadedBy: { id: string; name: string | null };
    /**
     * Day key, or null for «Без срок».
     *
     * Named `expiresOn`, not `expiresAt`, and the two sibling timestamps are
     * why: `uploadedAt` and `purgedAt` are instants, this is a calendar DAY.
     * One `…At` among them that means something different is a field every
     * client has to remember an exception for. It also matches the column.
     * #2495's Routes section writes `expiresAt`; this deviates from that text
     * deliberately — see the note on the issue.
     */
    expiresOn: string | null;
    /**
     * The retention period AS IT WAS AT UPLOAD, so a client can say «Пази се
     * 1 година, до …». `expiresOn` alone loses WHY that date was given, and
     * cannot tell a 1-year document from a 2-year one uploaded a year
     * earlier.
     */
    retention: string;
    purgedAt: string | null;
    /**
     * Why the bytes went, when they did. EXPLICIT rather than inferable:
     * a client should not have to work out which of two states it is in from
     * which fields happen to be null — `name` is dropped on a manual delete
     * and kept on expiry, so null-ness nearly works and would fail on any
     * row that ever has a null name for another reason.
     */
    purgeReason: 'EXPIRED' | 'DELETED' | null;
    /** Who deleted it. Null when nobody did — an expiry has no actor. */
    purgedBy: { id: string; name: string | null } | null;
    mayDelete: boolean;
    /**
     * The day until which a link to a lot keeps this file from being deleted,
     * or null. Then `mayDelete` is false for everybody, and this says why.
     */
    heldForLotUntil: string | null;
    /** The lots it has to come off first, or why they are not named. Null when nothing holds it. */
    heldByLots: HeldByLots | null;
    drive: { state: string };
}

/** The uploader or an administrator. A link to a lot can still hold the file (`holdOf`). */
function mayDelete(ctx: RequestContext, uploadedByUserId: string): boolean {
    return uploadedByUserId === ctx.userId || ctx.permissions.canAdmin;
}

const ROW_SELECT = {
    id: true,
    name: true,
    retention: true,
    expiresOn: true,
    purgedAt: true,
    purgeReason: true,
    driveState: true,
    createdAt: true,
    uploadedByUserId: true,
    uploadedBy: { select: { id: true, name: true } },
    purgedBy: { select: { id: true, name: true } },
    fileRecord: { select: { mimeType: true, sizeBytes: true } },
    lots: HOLDING_LINKS,
} as const satisfies Prisma.FarmDocumentSelect;

type RowShape = {
    id: string;
    name: string | null;
    retention: string;
    expiresOn: string | null;
    purgedAt: Date | null;
    purgeReason: string | null;
    driveState: string;
    createdAt: Date;
    uploadedByUserId: string;
    uploadedBy: { id: string; name: string | null } | null;
    purgedBy: { id: string; name: string | null } | null;
    fileRecord: { mimeType: string | null; sizeBytes: number | null } | null;
    lots: HoldingLink[];
};

/** Asked for once, and only when a lot holds one of the rows. Not inside a transaction. */
const unnamedFor = async (ctx: RequestContext, rows: readonly RowShape[]): Promise<LotsUnnamed | null> =>
    rows.some((r) => !r.purgedAt && isHeld(r.lots)) ? lotsUnnamedFor(ctx) : null;

function toRow(ctx: RequestContext, r: RowShape, unnamed: LotsUnnamed | null): FarmDocumentRow {
    const held = r.purgedAt ? null : holdOf(r.lots, unnamed);
    return {
        id: r.id,
        name: r.name,
        contentType: r.fileRecord?.mimeType ?? 'application/octet-stream',
        sizeBytes: r.fileRecord?.sizeBytes ?? 0,
        uploadedAt: r.createdAt.toISOString(),
        uploadedBy: { id: r.uploadedBy?.id ?? r.uploadedByUserId, name: r.uploadedBy?.name ?? null },
        expiresOn: r.expiresOn,
        retention: r.retention,
        purgedAt: r.purgedAt ? r.purgedAt.toISOString() : null,
        purgeReason: (r.purgeReason as 'EXPIRED' | 'DELETED' | null) ?? null,
        purgedBy: r.purgedBy ? { id: r.purgedBy.id, name: r.purgedBy.name } : null,
        mayDelete: held === null && mayDelete(ctx, r.uploadedByUserId),
        heldForLotUntil: held?.until ?? null,
        heldByLots: held?.heldByLots ?? null,
        drive: { state: r.driveState },
    };
}

/**
 * The library, newest first. Tombstones are INCLUDED — a purged row is the
 * only record that a document ever existed, and dropping it would make
 * "destroyed by policy on 14 March" and "never existed" the same
 * observation (Decision 2).
 */
export async function listFarmDocuments(
    ctx: RequestContext,
): Promise<{ rows: FarmDocumentRow[]; truncated: boolean }> {
    assertCanRead(ctx);

    const found = await runInTenantContext(ctx, async (db) => (await db.farmDocument.findMany({
        where: { tenantId: ctx.tenantId },
        orderBy: { createdAt: 'desc' },
        take: DOCUMENT_PAGE_SIZE + 1,
        select: ROW_SELECT,
    })) as unknown as RowShape[]);

    const truncated = found.length > DOCUMENT_PAGE_SIZE;
    const page = truncated ? found.slice(0, DOCUMENT_PAGE_SIZE) : found;
    const unnamed = await unnamedFor(ctx, page);
    return { rows: page.map((r) => toRow(ctx, r, unnamed)), truncated };
}

/** The settings row as a client reads it. */
export interface FarmDocumentSettings {
    retention: string;
    driveSync: boolean;
    usedBytes: number;
    limitBytes: number;
    mayEdit: boolean;
}

/**
 * The farm's document settings, with its own usage.
 *
 * `limitBytes` is ALWAYS present — there is no absent-means-unlimited case
 * for a client to handle, which the iOS session recorded on `agrent-ios`
 * #468. And `usedBytes` is the exact figure here, not the band `/api/readyz`
 * reports: this route is authenticated and scoped to the farm that owns the
 * bytes, so a farm learning its own total discloses nothing.
 *
 * Returns the schema defaults when no row exists rather than creating one —
 * a GET must not write, and "nobody has opened the settings screen" is not a
 * different state from "the defaults are in force".
 */
export async function getFarmDocumentSettings(
    ctx: RequestContext,
): Promise<FarmDocumentSettings> {
    assertCanRead(ctx);

    // Both numbers come from `readDocumentStorageUsage`, which is also what the
    // upload refusal reads. Computing them separately here is the defect that
    // tells a farmer they have room while the upload refuses them — and the
    // usage query keys on `purgedAt`, so a deleted document stops counting
    // inside the delete transaction rather than after a sweep.
    const [row, usage] = await Promise.all([
        runInTenantContext(ctx, async (db) =>
            db.tenantDocumentSettings.findUnique({
                where: { tenantId: ctx.tenantId },
                select: { retention: true, driveSync: true },
            }),
        ),
        readDocumentStorageUsage(ctx),
    ]);

    return {
        retention: row?.retention ?? 'P1Y',
        driveSync: row?.driveSync ?? false,
        usedBytes: usage.usedBytes,
        limitBytes: usage.limitBytes,
        mayEdit: ctx.permissions.canAdmin,
    };
}

const RETENTIONS = ['P3M', 'P6M', 'P1Y', 'P2Y', 'P5Y', 'NONE'] as const;

/**
 * Change the farm's document settings. Admin only.
 *
 * Upserts, because the row may not exist yet and the first PUT is the thing
 * that creates it. A retention change applies to NEW uploads only — every
 * document carries the period it was uploaded under, which is the decision
 * that makes a settings change unable to move an existing expiry.
 */
export async function updateFarmDocumentSettings(
    ctx: RequestContext,
    input: { retention?: unknown; driveSync?: unknown },
): Promise<FarmDocumentSettings> {
    assertCanAdmin(ctx);

    const patch: { retention?: DocumentRetention; driveSync?: boolean } = {};
    if (input.retention !== undefined) {
        if (typeof input.retention !== 'string' || !RETENTIONS.includes(input.retention as never)) {
            throw codedBadRequest(
                'DOCUMENT_RETENTION_INVALID',
                'That retention period is not one of the available choices.',
            );
        }
        patch.retention = input.retention as DocumentRetention;
    }
    if (input.driveSync !== undefined) {
        if (typeof input.driveSync !== 'boolean') {
            throw codedBadRequest(
                'DOCUMENT_DRIVE_SYNC_INVALID',
                'The Google Drive setting must be true or false.',
            );
        }
        patch.driveSync = input.driveSync;
    }

    await runInTenantContext(ctx, async (db) => {
        await db.tenantDocumentSettings.upsert({
            where: { tenantId: ctx.tenantId },
            update: patch,
            create: {
                tenantId: ctx.tenantId,
                retention: patch.retention ?? 'P1Y',
                driveSync: patch.driveSync ?? false,
            },
        });
        await logEvent(db, ctx, {
            action: 'FARM_DOCUMENT_SETTINGS_UPDATED',
            entityType: 'TenantDocumentSettings',
            entityId: ctx.tenantId,
            details: 'Farm document settings updated',
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'TenantDocumentSettings',
                operation: 'updated',
                changedFields: Object.keys(patch),
                ...patch,
            },
        });
    });

    return getFarmDocumentSettings(ctx);
}

/**
 * Accept one uploaded file into the library.
 *
 * `ingestUploadedFile` runs OUTSIDE the transaction, on purpose: it writes
 * bytes and runs the AV scan, and holding a pool connection across that
 * would be an interactive transaction waiting on a network service. It also
 * carries the `'upload'` past-due gate for this module — see the docblock.
 *
 * The retention period is stamped AS IT WAS AT UPLOAD and never re-read, so
 * a later settings change cannot move an existing document's expiry. That is
 * what makes `retention` a column rather than a lookup.
 */
/**
 * How many bytes of live documents this farm holds.
 *
 * Raw SQL and a single aggregate row on purpose. The alternative —
 * `findMany` over the farm's documents and sum in memory — is an UNBOUNDED
 * repository read, which is what the D2 budget exists to refuse, and it grows
 * with exactly the thing this number is used to cap.
 *
 * PURGED documents are excluded: their bytes are gone, so charging a farm for
 * its tombstones would make the only route back under the ceiling a thing the
 * farm cannot do. `sizeBytes` lives on `FileRecord`, hence the join.
 *
 * Returned together with the limit so the settings GET and the refusal report
 * the SAME two numbers. Two ways of computing "how full is this farm" is how a
 * console tells a farmer they have room while the upload refuses them.
 */
export async function readDocumentStorageUsage(
    ctx: RequestContext,
): Promise<DocumentStorageUsage> {
    const usedBytes = await runInTenantContext(ctx, async (db) => {
        const rows = await db.$queryRaw<Array<{ total: bigint }>>`
            SELECT COALESCE(SUM(fr."sizeBytes"), 0)::bigint AS total
            FROM "FarmDocument" fd
            JOIN "FileRecord" fr ON fr."id" = fd."fileRecordId"
            WHERE fd."tenantId" = ${ctx.tenantId}
              AND fd."purgedAt" IS NULL
        `;
        // `::bigint` so a farm past 2^31 bytes does not overflow in Postgres;
        // Number() is safe on the way out because the ceiling is orders of
        // magnitude below Number.MAX_SAFE_INTEGER.
        return Number(rows[0]?.total ?? 0);
    });
    return { usedBytes, limitBytes: documentStorageLimitBytes() };
}

export async function uploadFarmDocument(
    ctx: RequestContext,
    file: File,
    opts: { idempotencyKey?: string | null; title?: string | null } = {},
    now: Date = new Date(),
): Promise<FarmDocumentRow> {
    const idempotencyKey = opts.idempotencyKey;
    try {
        return await uploadFarmDocumentImpl(ctx, file, opts, now);
    } catch (err) {
        // Race backstop. The pre-check below is not a lock, so two retries
        // arriving together can both pass it; the PARTIAL unique index is
        // what actually serialises them, and the loser re-reads the winner's
        // row rather than surfacing a 500 for a write that did succeed.
        if (idempotencyKey && isUniqueViolation(err)) {
            const existing = await findByIdempotencyKey(ctx, idempotencyKey);
            if (existing) return existing;
        }
        throw err;
    }
}

async function uploadFarmDocumentImpl(
    ctx: RequestContext,
    file: File,
    opts: { idempotencyKey?: string | null; title?: string | null },
    now: Date,
): Promise<FarmDocumentRow> {
    const { idempotencyKey } = opts;
    assertCanWrite(ctx);

    // Answer a replay BEFORE spending the bytes. An upload is the one write
    // where a retry is most likely — a multipart body over a rural
    // connection — and this is deliberately not an outbox surface, so a
    // client retry under the same key is the whole recovery story.
    if (idempotencyKey) {
        const existing = await findByIdempotencyKey(ctx, idempotencyKey);
        if (existing) return existing;
    }

    // The disk ceiling, BEFORE the bytes land (#2495 Decision 3). Checked here
    // rather than after the write for the obvious reason: a ceiling enforced
    // afterwards reports a state it has already permitted, and the thing being
    // protected is a disk shared with two other products.
    //
    // `file.size` is the client's declared length and is used only to REFUSE.
    // It cannot be used to admit something the real bytes would exceed, because
    // `ingestUploadedFile` independently enforces `FILE_MAX_SIZE_BYTES` on what
    // it actually read — so an understated size buys at most one file's worth
    // of overshoot, bounded by that cap, and never an unbounded write.
    const usage = await readDocumentStorageUsage(ctx);
    assertDocumentStorageBudget(usage.usedBytes, file.size);

    const ingested = await ingestUploadedFile(ctx.tenantId, file, {
        domain: 'documents',
        fallbackName: 'document',
        component: 'farm-documents',
        // Kept and served through the download gate, never opened here.
        storeUnverified: true,
    });

    return recordingStoredObjects(ctx.tenantId, [ingested.pathKey], () => runInTenantContext(ctx, async (db) => {
        const settings = await db.tenantDocumentSettings.findUnique({
            where: { tenantId: ctx.tenantId },
            select: { retention: true, driveSync: true },
        });
        // No settings row yet means nobody has opened the settings screen —
        // the schema default is the answer, not an error. Step 3 adds the
        // routes that create this row.
        const retention: DocumentRetention = settings?.retention ?? 'P1Y';
        // `false` when there is no row, matching the column default. Reading an
        // absent row as "copy to Drive" would start sending a farm's documents
        // to a third party because nobody had opened a settings screen — the
        // one direction this default must never fail in.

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
        // The TERMINAL outcome ingest reported. Never a default — a default
        // meaning "unscanned" also means "downloadable", because
        // `isDownloadAllowed('SKIPPED')` is true in every scan mode.
        await FileRepository.markStored(db, ctx, fileRecord.id, ingested.scanStatus);

        const created = (await db.farmDocument.create({
            data: {
                tenantId: ctx.tenantId,
                // The farmer's own title when the upload supplied one,
                // falling back to the filename.
                //
                // This is NOT cosmetic. A native client cannot put a
                // Cyrillic title in a multipart part header and expect every
                // parser to agree on the encoding, so it sends an ASCII
                // filename plus a `name` TEXT field. Reading only the file
                // part would title every document from the phone
                // «document.pdf».
                //
                // Sanitised because it is user-supplied free text going into
                // a stored field (Epic C.5, at the usecase layer).
                // `sanitizePlainText` trims since #1825, so a
                // whitespace-only title falls through to the filename rather
                // than storing blanks.
                //
                // Encrypted at rest — `FarmDocument` is in
                // `ENCRYPTED_FIELDS` because a title is routinely
                // «Договор аренда <фамилия>.pdf».
                name: sanitizePlainText(opts.title) || ingested.originalName,
                fileRecordId: fileRecord.id,
                uploadedByUserId: ctx.userId,
                retention,
                expiresOn: documentExpiryDayKey(retention, now),
                idempotencyKey: idempotencyKey || null,
                // PENDING when the farm has Drive sync on, and the sweep
                // drains it within two minutes (#2495 step 4). OFF otherwise.
                //
                // The comment this replaces was right to refuse PENDING while
                // nothing drained it: a row claiming a copy is on its way with
                // no job behind it is worse than an honest OFF, and the
                // retention sweep DEFERS a PENDING row, so those documents
                // would never have expired either.
                //
                // `driveState` is now the queue itself rather than a label on
                // one, which is why there is no enqueue call here: a lost
                // enqueue is a failure mode a column cannot have. The split
                // between OFF and FAILED still means what it did — "a setting"
                // versus "an error" — and PENDING is now a third thing, "on
                // its way", with a bound on how long it may claim that.
                driveState: settings?.driveSync ? 'PENDING' : 'OFF',
            },
            select: ROW_SELECT,
        })) as unknown as RowShape;

        await logEvent(db, ctx, {
            action: 'FARM_DOCUMENT_UPLOADED',
            entityType: 'FarmDocument',
            entityId: created.id,
            // No filename here: `details` is not an encrypted column and the
            // name is third-party personal data. The row carries it.
            details: 'Document uploaded to the farm library',
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'FarmDocument',
                operation: 'created',
                retention,
                expiresOn: created.expiresOn,
                sizeBytes: ingested.sizeBytes,
                contentType: ingested.mimeType,
                scanStatus: ingested.scanStatus,
            },
        });

        // Just uploaded, so no lot holds it yet.
        return toRow(ctx, created, null);
    }));
}

/**
 * The document a previous attempt under this key already created, or null.
 *
 * Returned through `toRow` so the replay answer is shape-identical to the
 * create answer — a dedupe that returns a different payload gives the caller
 * an odd shape on exactly the path that only runs when the connection is bad,
 * which is where it is least likely to have been tested.
 */
async function findByIdempotencyKey(
    ctx: RequestContext,
    idempotencyKey: string,
): Promise<FarmDocumentRow | null> {
    const found = await runInTenantContext(ctx, async (db) => (await db.farmDocument.findFirst({
        where: { tenantId: ctx.tenantId, idempotencyKey },
        select: ROW_SELECT,
    })) as unknown as RowShape | null);
    return found ? toRow(ctx, found, await unnamedFor(ctx, [found])) : null;
}

/**
 * Open the bytes for preview.
 *
 * THIS IS THE AV EGRESS GATE for the library, and it is registered in
 * `USECASE_SEAMS` in `download-route-gate-reachability` for that reason.
 * The library keeps a file the scanner could not check; the argument that
 * makes that safe is this function asking `isDownloadAllowed` first.
 */
export async function downloadFarmDocument(ctx: RequestContext, documentId: string) {
    assertCanRead(ctx);

    return runInTenantContext(ctx, async (db) => {
        const doc = await db.farmDocument.findFirst({
            where: { id: documentId, tenantId: ctx.tenantId },
            select: { id: true, name: true, purgedAt: true, fileRecordId: true },
        });
        if (!doc) throw codedNotFound('DOCUMENT_NOT_FOUND', 'That document was not found.');
        // A tombstone has no bytes. The row stays visible in the list — that
        // is the point of Decision 2 — but `/content` is a 404.
        if (doc.purgedAt) {
            throw codedNotFound('DOCUMENT_PURGED', 'That document has been deleted.');
        }

        const fileRecord = await FileRepository.getByIdForTenant(db, ctx.tenantId, doc.fileRecordId);
        if (!fileRecord) throw codedNotFound('DOCUMENT_NOT_FOUND', 'That document was not found.');
        if (fileRecord.status !== 'STORED') {
            throw codedNotFound('DOCUMENT_NOT_DOWNLOADABLE', 'That document is not available yet.');
        }

        // Cross-tenant key guard, on the RESOLVED key rather than the id.
        assertTenantKey(fileRecord.pathKey, ctx.tenantId);

        // INFECTED is checked AHEAD of the gate deliberately, the same way
        // `ingest.ts` does it: the gate answers "may this be served", and an
        // infected file deserves its own refusal rather than the generic one.
        if (fileRecord.scanStatus === 'INFECTED') {
            throw codedForbidden(
                'FILE_SCAN_REJECTED',
                'That document was flagged by antivirus scanning and cannot be opened.',
            );
        }
        // NO DEFAULT on this argument. `isDownloadAllowed('SKIPPED')` is true
        // in every `AV_SCAN_MODE`, so `?? 'SKIPPED'` would turn "we never
        // scanned this" into "serve it".
        if (!isDownloadAllowed(fileRecord.scanStatus)) {
            // A SEPARATE code from the rejection above, because the two mean
            // opposite things to the person holding the phone: one is "wait
            // and try again", the other is "this file is not coming". One
            // code for both would be the uniform-failure-shape defect — the
            // client cannot say which happened, so it has to say neither.
            throw codedForbidden(
                'FILE_SCAN_PENDING',
                'That document is still being scanned. Please try again shortly.',
            );
        }

        return {
            stream: getStorageProvider().readStream(fileRecord.pathKey),
            contentType: fileRecord.mimeType ?? 'application/octet-stream',
            sizeBytes: fileRecord.sizeBytes ?? null,
            name: doc.name,
        };
    });
}

/** Holds the document's row until the transaction ends. */
export async function lockFarmDocument(db: PrismaTx, ctx: RequestContext, documentId: string): Promise<void> {
    await db.$queryRaw(Prisma.sql`
        SELECT 1 FROM "FarmDocument" WHERE "id" = ${documentId} AND "tenantId" = ${ctx.tenantId} FOR UPDATE`);
}

/**
 * Delete a document's bytes and leave a tombstone.
 *
 * The row SURVIVES with `purgedAt`, `purgeReason: 'DELETED'` and
 * `purgedByUserId` — who and when, per the owner's ruling. The NAME is
 * dropped here and KEPT on expiry: a person deleting a document is asking
 * for it to go, while an expiry is the platform acting on a policy and the
 * title is what makes the tombstone readable.
 *
 * The Drive copy, if any, STAYS. Same as expiry: the copy lives in the
 * farm's own Drive and this product does not reach back into it.
 *
 * A file linked to a lot is not deleted for three years from the link
 * (`lib/documents/lot-hold.ts`), whoever asks. A person who may change the lots
 * takes it off every one that holds it first. That is an act of its own with its
 * own audit entry, and so is the deletion that can follow.
 */
export async function deleteFarmDocument(ctx: RequestContext, documentId: string): Promise<void> {
    assertCanWrite(ctx);

    const outcome = await runInTenantContext(ctx, async (db): Promise<{ held: HoldingLink[] } | { pathKey: string | null }> => {
        // Before the reads below: linking takes the same lock, so a file is
        // either linked and kept or deleted and refused to the lot, never both.
        await lockFarmDocument(db, ctx, documentId);
        const doc = await db.farmDocument.findFirst({
            where: { id: documentId, tenantId: ctx.tenantId },
            select: { id: true, uploadedByUserId: true, purgedAt: true, fileRecordId: true, lots: HOLDING_LINKS },
        });
        if (!doc) throw codedNotFound('DOCUMENT_NOT_FOUND', 'That document was not found.');
        if (!mayDelete(ctx, doc.uploadedByUserId)) {
            // Coded, even though `mayDelete` tells the client in advance:
            // the case this fires in is a STALE list — an admin revoked, or
            // the row belongs to somebody else and the page is old — and that
            // is exactly when a client needs to say something specific rather
            // than render an English sentence it cannot translate.
            throw codedForbidden(
                'DOCUMENT_DELETE_NOT_ALLOWED',
                'Only the person who uploaded this document, or an administrator, may delete it.',
            );
        }
        // Already a tombstone — idempotent, so a double tap does not rewrite
        // `purgedAt` and move the date an audit reads.
        if (doc.purgedAt) return { pathKey: null };
        if (isHeld(doc.lots)) return { held: doc.lots };

        const fileRecord = await FileRepository.getByIdForTenant(db, ctx.tenantId, doc.fileRecordId);
        if (fileRecord) assertTenantKey(fileRecord.pathKey, ctx.tenantId);

        await db.farmDocument.update({
            where: { id: doc.id },
            data: {
                name: null,
                purgedAt: new Date(),
                purgeReason: 'DELETED',
                purgedByUserId: ctx.userId,
            },
        });
        await FileRepository.markDeleted(db, ctx, doc.fileRecordId);

        await logEvent(db, ctx, {
            action: 'FARM_DOCUMENT_DELETED',
            entityType: 'FarmDocument',
            entityId: doc.id,
            details: 'Document deleted from the farm library',
            detailsJson: {
                category: 'data_lifecycle',
                entityName: 'FarmDocument',
                operation: 'purged',
                purgeReason: 'DELETED',
            },
        });

        return { pathKey: fileRecord?.pathKey ?? null };
    });

    if ('held' in outcome) {
        const hold = holdOf(outcome.held, await lotsUnnamedFor(ctx));
        if (hold) throw heldByLotRefusal(hold);
        // Its last held day ended between the two questions.
        return deleteFarmDocument(ctx, documentId);
    }
    const { pathKey } = outcome;

    // Bytes go AFTER the commit. A storage delete cannot be rolled back, so
    // doing it inside the transaction would destroy the object and then —
    // on any later failure in the same transaction — leave a row pointing at
    // nothing with no tombstone saying why.
    if (pathKey) {
        await getStorageProvider().delete(pathKey);
    }
}
