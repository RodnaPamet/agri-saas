/**
 * The readable text of an МЗХ document — a PDF through `pdftotext`, a news
 * item's page stripped to its words — for the two readers that hand it to a
 * model: the discovery job's analysis in the owner's email (#3146) and the
 * key points a farmer asks for with «Обобщи» (#3457).
 *
 * Moved out of the discovery job so both read a document the same way: the
 * Word-file refusal below is a decision about what a model may be handed,
 * and two copies of it is how one of them comes to summarise binary noise.
 *
 * @module lib/sources/mzh-document-text
 */
import { readBytesCapped } from '@/lib/http/capped-body';
import { extractPdfText } from '@/lib/market/mzh-client';
import { logger } from '@/lib/observability/logger';
import { fetchPublicUrl } from '@/lib/security/safe-fetch';

const FETCH_TIMEOUT_MS = 30_000;
const MAX_DOC_BYTES = 20 * 1024 * 1024;

export interface DocumentTextDeps {
    fetchImpl?: typeof fetchPublicUrl;
    /** Injected in tests; defaults to `pdftotext`. */
    extractText?: (pdf: Buffer) => Promise<string>;
}

/**
 * The document's text, or null when there is none to read: a failed fetch,
 * a file too large, a Word file (see `isWordFile`). Best-effort — a failure
 * is logged, never thrown.
 */
export async function readMzhDocumentText(url: string, deps: DocumentTextDeps = {}): Promise<string | null> {
    try {
        const res = await (deps.fetchImpl ?? fetchPublicUrl)(url, {
            method: 'GET',
            timeoutMs: FETCH_TIMEOUT_MS,
            headers: { Accept: 'application/pdf,text/html' },
        });
        if (!res.ok) return null;
        // Over the cap throws, which the catch below reports as unreadable.
        const bytes = await readBytesCapped(res, MAX_DOC_BYTES);
        if (url.toLowerCase().endsWith('.pdf') || bytes.subarray(0, 4).toString('latin1') === '%PDF') {
            return await (deps.extractText ?? extractPdfText)(bytes);
        }
        // A Word file (the ordinances, #3399) is a zip or an OLE container,
        // not a page: read as HTML it is binary noise, and a model handed
        // noise writes a confident summary of nothing. No text, so no
        // analysis — the document is listed with its title alone.
        if (isWordFile(url, bytes)) return null;
        return htmlToText(bytes.toString('utf8'));
    } catch (err) {
        logger.warn('mzh-discovery.document_unreadable', {
            component: 'mzh-discovery',
            url,
            error: err instanceof Error ? err.message : String(err),
        });
        return null;
    }
}

/** A DOCX (zip, `PK`) or DOC (OLE, `D0 CF 11 E0`) by its name or its first bytes. */
export function isWordFile(url: string, bytes: Buffer): boolean {
    const name = url.toLowerCase();
    if (name.endsWith('.docx') || name.endsWith('.doc')) return true;
    const head = bytes.subarray(0, 4);
    return head.toString('latin1').startsWith('PK') || head.equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]));
}

/** A page's visible words: scripts, styles and tags dropped, entities decoded. */
export function htmlToText(html: string): string {
    return html
        .replace(/<(script|style|nav|header|footer)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr)>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n\s*\n+/g, '\n')
        .trim();
}
