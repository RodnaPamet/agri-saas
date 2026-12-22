/**
 * Delete a map file nothing shows any more: its row, then its bytes.
 *
 * A location keeps ONE spatial file, the last one imported. The file of an
 * import that failed, and the one a newer import replaced, are named by no
 * screen and by no location, so nobody could delete them and they counted
 * against the farm's storage for ever.
 *
 * The row is marked first, and only while nothing names it. That one statement
 * is what makes this safe to call after an error whose outcome is unknown: if the
 * import did commit, the location names the file and it stays.
 *
 * `status: 'DELETED'` is what frees the storage: the quota counts a row that is
 * only soft-deleted, because its bytes normally outlive it.
 *
 * Best-effort, because the import's own outcome is already decided. If the
 * bytes cannot be deleted the marked row still says where they are.
 */
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/observability/logger';
import { getProviderByName, type StorageProviderType } from '@/lib/storage';

export async function discardUnusedSpatialFile(tenantId: string, fileRecordId: string): Promise<void> {
    try {
        const unused = {
            id: fileRecordId,
            tenantId,
            domain: 'spatial',
            locationSpatialFiles: { none: {} },
            evidence: { none: {} },
            farmDocuments: { none: {} },
            logEntryFiles: { none: {} },
            costEntries: { none: {} },
        };
        const row = await prisma.fileRecord.findFirst({
            where: unused,
            select: { pathKey: true, storageProvider: true },
        });
        if (!row) return;
        const { count } = await prisma.fileRecord.updateMany({
            where: unused,
            data: { status: 'DELETED', deletedAt: new Date() },
        });
        if (count === 0) return;
        await getProviderByName(row.storageProvider as StorageProviderType).delete(row.pathKey);
    } catch (err) {
        logger.warn('spatial-import.file_cleanup_failed', {
            component: 'spatial-import',
            tenantId,
            fileRecordId,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}
