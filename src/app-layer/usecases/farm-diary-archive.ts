/**
 * The plant-protection diary of a deleted farm (owner decision 2026-12-24):
 * everything else is erased 30 days after the deletion, and the diary is kept
 * `FARM_DIARY_RETENTION_YEARS` years, because the farmer has to be able to show
 * it that long.
 *
 * ## A finished document, not the rows it was printed from
 *
 * The rows cannot stay: they hang off tasks, fields, products and memberships
 * that go, and they are readable only with the farm's own key, which the
 * erasure destroys. So the register is printed once, in the layout the farmer
 * already knows, and that one document is what remains.
 *
 * It is kept in the database rather than in file storage because the database
 * is what the backups cover, and it is encrypted under the platform's key.
 * Nobody but the platform's operator can read it, through
 * `dist/farm-diary.mjs` (docs/runbooks/farm-restore.md).
 */
import { createHash } from 'node:crypto';

import { generateWholeFarmDiaryPdf } from '@/app-layer/reports/pdf/farm-record-diary';
import type { RequestContext } from '@/app-layer/types';
import { appendPlatformAuditEntry } from '@/lib/audit/platform-audit-writer';
import { getPermissionsForRole } from '@/lib/permissions';
import prisma from '@/lib/prisma';
import { FARM_DIARY_RETENTION_YEARS } from '@/lib/privacy/farm-retention';

/** A saved diary that does not read back as it was written. */
class FarmDiaryUnreadable extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'FarmDiaryUnreadable';
    }
}

function shiftYears(date: Date, years: number): Date {
    const shifted = new Date(date.getTime());
    shifted.setUTCFullYear(shifted.getUTCFullYear() + years);
    return shifted;
}

/** Read and export only: this prints a document and changes nothing. */
function readerContext(tenantId: string): RequestContext {
    return {
        requestId: `farm-diary-${tenantId}`,
        userId: 'system',
        tenantId,
        role: 'ADMIN',
        permissions: { canRead: true, canWrite: false, canAdmin: false, canAudit: false, canExport: true },
        appPermissions: getPermissionsForRole('ADMIN'),
    };
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/**
 * Saves the diary of a farm about to be erased, or throws. Answers `false`
 * when the farm recorded nothing in the period.
 *
 * Must finish before the first row is deleted. A copy that is already there is
 * left alone: a second run may be looking at a farm that is half gone.
 */
export async function keepFarmDiary(tenantId: string, now: Date): Promise<boolean> {
    const existing = await prisma.farmDiaryArchive.findUnique({
        where: { erasedFarmId: tenantId }, select: { id: true },
    });
    if (existing) {
        // Checked again, so a copy that failed its check once keeps the farm.
        await readFarmDiary(existing.id);
        return true;
    }

    const farm = await prisma.tenant.findUniqueOrThrow({
        where: { id: tenantId }, select: { name: true, deletedAt: true },
    });
    const farmDeletedAt = farm.deletedAt!;
    // A record older than this on the day of the deletion has already been kept
    // for as long as it has to be.
    const periodFrom = shiftYears(farmDeletedAt, -FARM_DIARY_RETENTION_YEARS);
    // The whole first day: a treatment entered for a past date is stamped at its midnight.
    periodFrom.setUTCHours(0, 0, 0, 0);
    const diary = await generateWholeFarmDiaryPdf(readerContext(tenantId), {
        from: periodFrom, to: now, farmName: farm.name,
    });
    if (!diary) return false;

    const { id } = await prisma.farmDiaryArchive.create({
        data: {
            erasedFarmId: tenantId,
            farmName: farm.name,
            farmDeletedAt,
            keepUntil: shiftYears(farmDeletedAt, FARM_DIARY_RETENTION_YEARS),
            periodFrom,
            periodTo: now,
            pdfBase64: diary.pdf.toString('base64'),
            pdfSha256: sha256(diary.pdf),
            treatmentCount: diary.treatments,
            fertilizingCount: diary.fertilizings,
            observationCount: diary.observations,
        },
        select: { id: true },
    });
    // Read back before the originals go, because afterwards there is nothing to
    // print it from.
    await readFarmDiary(id);
    return true;
}

async function readFarmDiary(id: string): Promise<{ pdf: Buffer; farmName: string; erasedFarmId: string }> {
    const row = await prisma.farmDiaryArchive.findUniqueOrThrow({
        where: { id }, select: { pdfBase64: true, pdfSha256: true, farmName: true, erasedFarmId: true },
    });
    const pdf = Buffer.from(row.pdfBase64, 'base64');
    if (sha256(pdf) !== row.pdfSha256) throw new FarmDiaryUnreadable('the saved diary does not match its checksum');
    return { pdf, farmName: row.farmName, erasedFarmId: row.erasedFarmId };
}

/** Deletes the diaries whose years are over. */
export async function deleteExpiredFarmDiaries(now: Date): Promise<number> {
    const { count } = await prisma.farmDiaryArchive.deleteMany({ where: { keepUntil: { lte: now } } });
    return count;
}

export interface KeptFarmDiary {
    readonly id: string;
    readonly erasedFarmId: string;
    readonly farmName: string;
    readonly farmDeletedAt: Date;
    readonly keepUntil: Date;
    readonly treatmentCount: number;
    readonly fertilizingCount: number;
    readonly observationCount: number;
}

/** For the operator, newest deletion first. */
export async function listFarmDiaries(): Promise<KeptFarmDiary[]> {
    return prisma.farmDiaryArchive.findMany({
        orderBy: { farmDeletedAt: 'desc' },
        select: {
            id: true, erasedFarmId: true, farmName: true, farmDeletedAt: true, keepUntil: true,
            treatmentCount: true, fertilizingCount: true, observationCount: true,
        },
    });
}

/**
 * The document itself, for the operator to hand to the farm's owner. Recorded
 * first, and withheld when it cannot be: it names people.
 */
export async function openFarmDiary(id: string): Promise<{ pdf: Buffer; farmName: string }> {
    const diary = await readFarmDiary(id);
    await appendPlatformAuditEntry({
        scope: 'farm-erasure',
        action: 'FARM_DIARY_OPENED',
        actorType: 'OPERATOR',
        // The farm's id outlives the archive row, so the entry still says whose
        // diary it was once the three years are over.
        detailsJson: { archiveId: id, tenantId: diary.erasedFarmId },
    });
    return { pdf: diary.pdf, farmName: diary.farmName };
}
