/**
 * What a scan verdict allows, for code that is about to do something with the
 * bytes other than hand them back.
 *
 * ── Two questions, not one ───────────────────────────────────────────
 *
 * MAY THIS BE KEPT? A record-keeping surface (a document, a journal photo, a
 * cost invoice) stores the file and shows it only through a download route
 * that asks `isDownloadAllowed` first. The one verdict it must refuse is
 * INFECTED: such a file can never be opened again in any mode, so storing it
 * only uses the farm's space and shows a row that does not open. PENDING — the
 * scanner failed, and the deployment fails closed — is kept and held back by
 * that same gate. That is `assertNotInfected`.
 *
 * MAY THIS BE OPENED? Handing the bytes to a parser, a queue that parses them
 * or a model is opening them, exactly as downloading is, and there is no later
 * gate to hold the result back. So the same rule as the download gate applies,
 * one step earlier. That is `assertMayOpen`.
 *
 * ── The policy is the download gate, not a second opinion ────────────
 *
 *   CLEAN     → open.
 *   SKIPPED   → open. No scanner is deployed, or one failed under a mode that
 *               asked to fail open. Development, the tests and a deployment
 *               without ClamAV all live here, and imports must work there.
 *   PENDING   → `isDownloadAllowed` decides: refused under `strict`.
 *   INFECTED  → refused in every mode.
 *
 * Deriving from `isDownloadAllowed` rather than listing the statuses means a
 * change to the gate reaches every caller here.
 *
 * This is a leaf module on purpose: the ingest imports it, and so do the
 * usecases and jobs that read a file somebody stored earlier.
 */
import { codedBadRequest, codedForbidden } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { isDownloadAllowed, type ScanStatus } from '@/lib/storage/av-scan';

export interface ScanVerdictContext {
    /** Component name for the refusal log line. */
    component: string;
    /** Whose bytes these are, or which stored file. Logged, never shown. */
    subjectId?: string;
    /** Why there is no verdict, when the scanner said. Logged, never shown. */
    reason?: string;
}

const INFECTED_UPLOAD = 'This file was rejected by the malware scanner.';
const SCANNER_UNAVAILABLE =
    'The malware scanner is unavailable, so the file was not stored. Try again shortly.';

/**
 * Refuse an upload the scanner identified as malware. Call it straight after
 * the scan: before the bytes are decoded, and before they are written.
 */
export function assertNotInfected<S extends ScanStatus>(
    status: S,
    ctx: ScanVerdictContext,
): asserts status is Exclude<S, 'INFECTED'> {
    if (status !== 'INFECTED') return;
    logger.warn('upload refused: scanner reported an infection', { ...ctx, verdict: status });
    throw codedBadRequest('UPLOAD_INFECTED', INFECTED_UPLOAD);
}

/** Refuse an upload that is about to be opened, unless its verdict allows it. */
export function assertMayOpen<S extends ScanStatus>(
    status: S,
    ctx: ScanVerdictContext,
): asserts status is Exclude<S, 'INFECTED'> {
    // INFECTED ahead of the gate, so it gets the sentence that says so. The
    // gate would refuse it too, with "try again shortly".
    assertNotInfected(status, ctx);
    if (isDownloadAllowed(status)) return;
    logger.warn('upload refused: no usable scan verdict', { ...ctx, verdict: status });
    throw codedBadRequest('UPLOAD_SCANNER_UNAVAILABLE', SCANNER_UNAVAILABLE);
}

/**
 * The same question about a file that is ALREADY stored, answered with the
 * codes the download routes use for it: the person chose a file from the farm,
 * they did not just upload one.
 *
 * `status` is what the row says NOW. A verdict can arrive after the upload (the
 * scan webhook), so one remembered from the upload is not an answer.
 */
export function assertStoredFileMayOpen(status: string | null, ctx: ScanVerdictContext): void {
    if (status === 'INFECTED') {
        logger.warn('stored file refused: scanner reported an infection', { ...ctx, verdict: status });
        throw codedForbidden('FILE_SCAN_REJECTED', 'That file was flagged by antivirus scanning and cannot be opened.');
    }
    if (isDownloadAllowed(status)) return;
    logger.warn('stored file refused: no usable scan verdict', { ...ctx, verdict: status });
    // Both remedies, because either may be the one that works: a deployment with
    // the scan webhook gets its verdict by waiting, and one that scans only at
    // the upload never rescans a stored file, so there a fresh upload is it.
    throw codedForbidden(
        'FILE_SCAN_PENDING',
        'That file has not been scanned for viruses yet. Try again shortly, or upload it again.',
    );
}
