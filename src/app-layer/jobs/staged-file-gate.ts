/**
 * The scan verdict, asked again by the job that is about to open a staged file.
 *
 * The request that staged it already refused what the scanner refused, so this
 * is not the first check. It is the last one. The job runs later, in another
 * process, and a verdict can arrive in between: the scan webhook marks a stored
 * file INFECTED whenever an outside scanner says so. A payload cannot carry
 * that, because it was written before it happened, so the job reads the ROW.
 *
 * A refusal is a `CodedFailureError`, not the HTTP error the usecases throw:
 * only a branded failure reaches the poll's `failedCode`, and without a code
 * the farmer is told that something went wrong rather than what. The codes are
 * the ones the download routes give for the same two states.
 */
import { CodedFailureError } from '@/lib/errors/coded-failure';
import { logger } from '@/lib/observability/logger';
import { prisma } from '@/lib/prisma';
import { isDownloadAllowed } from '@/lib/storage/av-scan';

/**
 * Throws unless the staged file may be opened. Call it BEFORE reading a byte.
 *
 * `missing` is the caller's own failure for a row that is not there. The
 * request wrote that row before it queued the job, so its absence is a fault
 * on our side and never something to say about the farmer's file.
 */
export async function assertStagedFileMayOpen(
    payload: { tenantId: string; stagingFileRecordId: string },
    opts: { component: string; missing: () => Error },
): Promise<void> {
    const row = await prisma.fileRecord.findFirst({
        where: { id: payload.stagingFileRecordId, tenantId: payload.tenantId },
        select: { scanStatus: true },
    });
    const context = {
        component: opts.component,
        tenantId: payload.tenantId,
        fileRecordId: payload.stagingFileRecordId,
    };
    if (!row) {
        logger.error('staged file has no record', context);
        throw opts.missing();
    }
    if (row.scanStatus === 'INFECTED') {
        logger.warn('staged file refused: scanner reported an infection', context);
        throw new CodedFailureError(
            'That file was flagged by antivirus scanning and cannot be opened.',
            'FILE_SCAN_REJECTED',
        );
    }
    if (!isDownloadAllowed(row.scanStatus)) {
        logger.warn('staged file refused: no usable scan verdict', { ...context, verdict: row.scanStatus });
        throw new CodedFailureError(
            'That file is still being scanned. Please try again shortly.',
            'FILE_SCAN_PENDING',
        );
    }
}
