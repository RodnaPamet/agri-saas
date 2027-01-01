/**
 * Files of the farm's library that belong to an inventory lot: a certificate, a
 * lab analysis, a delivery note (owner decision, 31 December 2026).
 *
 * The file stays in the library, with the library's upload, virus check, quota
 * and permissions. A link only says which lot it is about, and keeps the file at
 * least three years (`lib/documents/lot-hold.ts`).
 *
 * A name in the library is routinely a person's («Договор аренда <фамилия>»), so
 * none is written to an audit row or a log line here.
 */
import type { RequestContext } from '../types';
import { assertCanRead, assertCanWrite, assertNotWithheld } from '../policies/common';
import { logEvent } from '../events/audit';
import { InventoryRepository } from '../repositories/InventoryRepository';
import { expiryWithHold, heldUntil } from '@/lib/documents/lot-hold';
import { lockFarmDocument } from './farm-documents';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { codedNotFound } from '@/lib/errors/types';
import type { TraceDocument, TraceDocumentState } from '@/lib/inventory/trace-contract';
import { isDownloadAllowed } from '@/lib/storage/av-scan';

/** Files listed for one lot. One more is read, so a cut is seen and said. */
export const LOT_DOCUMENTS_SHOWN = 100;
/** Files read for one trace, the traced lot's own first. */
export const TRACE_DOCUMENT_CAP = 500;

export interface LotDocumentRow {
    documentId: string;
    /** Null once a person deleted the file. */
    name: string | null;
    contentType: string;
    sizeBytes: number;
    linkedAt: string;
    /** Calendar day; null for «Без срок». Never sooner than three years from `linkedAt`. */
    expiresOn: string | null;
    /** The day until which this link keeps the file from being deleted by hand; null when it no longer does. */
    heldUntil: string | null;
    purgedAt: string | null;
    purgeReason: 'EXPIRED' | 'DELETED' | null;
    /** Whether it can be opened. The library's own download asks the same question. */
    state: TraceDocumentState;
}

export type TraceDocuments =
    | { documentsWithheld: true }
    | { documentsWithheld: false; documents: TraceDocument[]; documentsTruncated: boolean };

export const maySeeDocuments = (ctx: RequestContext): boolean => ctx.appPermissions?.documents?.view === true;

function assertMayLink(ctx: RequestContext) {
    assertCanWrite(ctx);
    // The answer names the file, so linking needs the right to see it too.
    assertNotWithheld(ctx, 'documents.view');
    assertNotWithheld(ctx, 'documents.upload');
}

async function requireLot(db: PrismaTx, ctx: RequestContext, lotId: string): Promise<void> {
    const [lot] = await InventoryRepository.getLotsByIds(db, ctx, [lotId]);
    if (!lot) throw codedNotFound('LOT_NOT_FOUND', 'That lot was not found.');
}

const ROW_SELECT = {
    documentId: true,
    createdAt: true,
    document: {
        select: {
            name: true, expiresOn: true, purgedAt: true, purgeReason: true,
            fileRecord: { select: { mimeType: true, sizeBytes: true, scanStatus: true } },
        },
    },
} as const;

/** A file the virus check stopped, or has not passed yet, is refused at the download, so it is never offered. */
const stateOf = (scanStatus: string): TraceDocumentState =>
    isDownloadAllowed(scanStatus) ? 'AVAILABLE' : scanStatus === 'INFECTED' ? 'INFECTED' : 'UNCHECKED';

type Linked = NonNullable<Awaited<ReturnType<typeof findLink>>>;

const findLink = (db: PrismaTx, ctx: RequestContext, lotId: string, documentId: string) =>
    db.lotDocument.findUnique({ where: { tenantId_lotId_documentId: { tenantId: ctx.tenantId, lotId, documentId } }, select: ROW_SELECT });

function toRow({ documentId, createdAt, document: d }: Linked): LotDocumentRow {
    return {
        documentId,
        name: d.name,
        contentType: d.fileRecord.mimeType ?? 'application/octet-stream',
        sizeBytes: d.fileRecord.sizeBytes ?? 0,
        linkedAt: createdAt.toISOString(),
        expiresOn: d.expiresOn,
        heldUntil: d.purgedAt ? null : heldUntil(createdAt),
        purgedAt: d.purgedAt?.toISOString() ?? null,
        purgeReason: d.purgeReason,
        state: stateOf(d.fileRecord.scanStatus),
    };
}

/** The lot's files, the newest link first. A deleted file keeps its row. */
export async function listLotDocuments(ctx: RequestContext, lotId: string): Promise<{ rows: LotDocumentRow[]; truncated: boolean }> {
    assertCanRead(ctx);
    assertNotWithheld(ctx, 'documents.view');
    return runInTenantContext(ctx, async (db) => {
        await requireLot(db, ctx, lotId);
        const found = await db.lotDocument.findMany({
            where: { tenantId: ctx.tenantId, lotId },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: LOT_DOCUMENTS_SHOWN + 1,
            select: ROW_SELECT,
        });
        return { rows: found.slice(0, LOT_DOCUMENTS_SHOWN).map(toRow), truncated: found.length > LOT_DOCUMENTS_SHOWN };
    });
}

/**
 * Link a file of the library to a lot. A second call for the same pair answers
 * with the link that is there and changes nothing, so a retry is safe.
 */
export async function attachLotDocument(ctx: RequestContext, lotId: string, documentId: string): Promise<LotDocumentRow> {
    assertMayLink(ctx);
    return runInTenantContext(ctx, async (db) => {
        await requireLot(db, ctx, lotId);
        // Two links of one file take turns, and so do a link and a deletion.
        await lockFarmDocument(db, ctx, documentId);
        const already = await findLink(db, ctx, lotId, documentId);
        if (already) return toRow(already);

        const doc = await db.farmDocument.findFirst({
            where: { id: documentId, tenantId: ctx.tenantId },
            select: { id: true, purgedAt: true, expiresOn: true },
        });
        if (!doc) throw codedNotFound('DOCUMENT_NOT_FOUND', 'That document was not found.');
        if (doc.purgedAt) throw codedNotFound('DOCUMENT_PURGED', 'That document has been deleted.');

        const linkedAt = new Date();
        const expiresOn = expiryWithHold(doc.expiresOn, linkedAt);
        await db.lotDocument.create({ data: { tenantId: ctx.tenantId, lotId, documentId, createdByUserId: ctx.userId, createdAt: linkedAt } });
        if (expiresOn !== doc.expiresOn) await db.farmDocument.update({ where: { id: doc.id }, data: { expiresOn } });
        await logEvent(db, ctx, {
            action: 'LOT_DOCUMENT_LINKED',
            entityType: 'InventoryLot',
            entityId: lotId,
            details: 'Document linked to a lot',
            detailsJson: {
                category: 'relationship',
                operation: 'linked',
                sourceEntity: 'InventoryLot',
                sourceId: lotId,
                targetEntity: 'FarmDocument',
                targetId: documentId,
                relation: 'document',
            },
        });
        return toRow((await findLink(db, ctx, lotId, documentId))!);
    });
}

/**
 * Take a file off a lot. The file stays in the library and keeps the date the
 * link gave it; what ends is that nobody may delete it. A link that is not there
 * is the outcome asked for, so a retry answers the same.
 */
export async function detachLotDocument(ctx: RequestContext, lotId: string, documentId: string): Promise<void> {
    assertMayLink(ctx);
    await runInTenantContext(ctx, async (db) => {
        await requireLot(db, ctx, lotId);
        const { count } = await db.lotDocument.deleteMany({ where: { tenantId: ctx.tenantId, lotId, documentId } });
        if (count === 0) return;
        await logEvent(db, ctx, {
            action: 'LOT_DOCUMENT_UNLINKED',
            entityType: 'InventoryLot',
            entityId: lotId,
            details: 'Document removed from a lot',
            detailsJson: {
                category: 'relationship',
                operation: 'unlinked',
                sourceEntity: 'InventoryLot',
                sourceId: lotId,
                targetEntity: 'FarmDocument',
                targetId: documentId,
                relation: 'document',
            },
        });
    });
}

/**
 * The files of every lot in a trace. A role that may not see the library is told
 * exactly that, and not whether there are any.
 */
export async function readTraceDocuments(db: PrismaTx, ctx: RequestContext, rootLotId: string, otherLotIds: string[]): Promise<TraceDocuments> {
    if (!maySeeDocuments(ctx)) return { documentsWithheld: true };
    const read = (lotIds: string[], take: number) => db.lotDocument.findMany({
        where: { tenantId: ctx.tenantId, lotId: { in: lotIds } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take,
        select: { lotId: true, documentId: true, document: { select: { name: true, purgedAt: true, fileRecord: { select: { scanStatus: true } } } } },
    });
    const own = await read([rootLotId], TRACE_DOCUMENT_CAP + 1);
    const found = own.length > TRACE_DOCUMENT_CAP || otherLotIds.length === 0
        ? own : [...own, ...await read(otherLotIds, TRACE_DOCUMENT_CAP + 1 - own.length)];
    return {
        documentsWithheld: false,
        documents: found.slice(0, TRACE_DOCUMENT_CAP).map(({ lotId, documentId, document }) => ({
            lotId, documentId, name: document.name, deletedAt: document.purgedAt?.toISOString() ?? null, state: stateOf(document.fileRecord.scanStatus),
        })),
        documentsTruncated: found.length > TRACE_DOCUMENT_CAP,
    };
}
