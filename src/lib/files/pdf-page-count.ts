/**
 * How many pages a PDF has, or `null` when it cannot be told.
 *
 * Byte size does not bound what a model charges for a PDF: it is billed per
 * PAGE, and thousands of near-empty pages fit in a small file.
 *
 * `ignoreEncryption` because many invoice exports carry an owner password that
 * restricts editing and not reading; only the page tree is read here.
 */
import { PDFDocument } from 'pdf-lib';

export async function pdfPageCount(bytes: Buffer): Promise<number | null> {
    try {
        const doc = await PDFDocument.load(bytes, {
            updateMetadata: false,
            ignoreEncryption: true,
        });
        // pdf-lib loads a file with no page tree without complaint, and a
        // document of zero pages is one it did not understand.
        const pages = doc.getPageCount();
        return pages > 0 ? pages : null;
    } catch {
        return null;
    }
}
