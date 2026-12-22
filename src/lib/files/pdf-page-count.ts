/**
 * How many pages a PDF has, or `null` when it cannot be told.
 *
 * Byte size does not bound what a model charges for a PDF: it is billed per
 * PAGE, and thousands of near-empty pages fit in a small file.
 *
 * In a child process under the same bounds as the metadata rewrite, although
 * every stored PDF passed that rewrite once: files stored before it had bounds
 * did not, and pdf-lib is synchronous, so a file that is slow to load stops
 * the process that serves every farm.
 *
 * `ignoreEncryption` because many invoice exports carry an owner password that
 * restricts editing and not reading; only the page tree is read here.
 */
import { METERED_PDF_LIB, PDF_PARSE_BOUNDS } from '@/lib/files/metered-pdf-lib';
import { runIsolated } from '@/lib/isolation/run-isolated';
import { logger } from '@/lib/observability/logger';

const PROGRAM = `
    const input = await readInput();
    ${METERED_PDF_LIB}
    try {
        const doc = await PDFDocument.load(input, { updateMetadata: false, ignoreEncryption: true });
        respond(String(doc.getPageCount()));
    } catch (err) {
        unreadable(err);
    }
`;

export async function pdfPageCount(bytes: Buffer): Promise<number | null> {
    // A rejection is a fault of ours and is left to propagate: it must not
    // read as "this document could not be recognised".
    const outcome = await runIsolated(bytes, {
        program: PROGRAM,
        ...PDF_PARSE_BOUNDS,
        maxOutputBytes: 64,
    });
    if (outcome.kind !== 'ok') {
        logger.warn('pdf.page_count_failed', {
            component: 'pdf-page-count',
            bytes: bytes.length,
            outcome: outcome.kind,
        });
        return null;
    }
    // pdf-lib loads a file with no page tree without complaint, and a document
    // of zero pages is one it did not understand.
    const pages = Number(outcome.output.toString('utf8'));
    return pages > 0 ? pages : null;
}
