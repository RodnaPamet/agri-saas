/**
 * Remove document metadata from an uploaded PDF — #2035.
 *
 * ## Why this is not `stripImageMetadata`
 *
 * `src/lib/images/strip-metadata.ts` re-encodes images through sharp and
 * excludes PDFs with its reason recorded in the module:
 *
 * > **PDF** — carries author metadata and needs stripping, but it is not an
 * > image and must not be rasterised, because that destroys the text layer
 * > that for an invoice or a БАБХ form IS the content.
 *
 * Both halves still hold. A PDF carries `/Author`, `/Creator`, `/Producer`,
 * `/CreationDate` and often an XMP packet repeating them, and documents
 * exported from GIS or farm-management tools sometimes carry considerably
 * more. And it must not go near libvips.
 *
 * So this is a document-level rewrite: replace the `/Info` dictionary's
 * fields and drop the XMP metadata stream, leaving every content stream
 * untouched. No page is re-rendered, so the text layer survives byte for
 * byte.
 *
 * ## `updateMetadata: false` is load-bearing, not tidiness
 *
 * `PDFDocument.save()` stamps its OWN `Producer` ("pdf-lib (https://…)") and a
 * fresh `ModDate` unless told not to. Saving without that option would strip
 * the uploader's fingerprint and substitute ours, plus a timestamp of the
 * upload — a different leak rather than no leak, and one that would look
 * fixed in a test that only asserted the original author was gone.
 *
 * ## It refuses rather than storing an unstripped file
 *
 * A PDF this cannot parse, rewrite OR re-serialise throws — all three in one
 * refusal, because they mean the same thing to the caller: no stripped file
 * was produced. The alternative — pass the bytes through untouched — is how a
 * privacy property degrades silently to no privacy, and #1812's standard
 * applies here: the caller stores what this returns, so returning the input on
 * failure means storing metadata we promised to remove. A refused upload is
 * visible; a silently unstripped one is not.
 *
 * pdf-lib is lenient about what it will LOAD — measured: it accepts a
 * `%PDF-1.5` header with a junk body — so the load alone is not the gate. That
 * file fails later, on a missing catalog, which is why the scope is the whole
 * rewrite.
 *
 * ## It runs in a child process, under four bounds
 *
 * pdf-lib unpacks every object and cross-reference stream while it loads, all
 * at once and with no limit of its own, so a few kilobytes of PDF can become
 * gigabytes. The upload cap measures the compressed file and cannot help.
 *
 * The bound is on pdf-lib's OWN decoding rather than on a scan of the bytes
 * beforehand: a scanner that reads the file differently (an indirect `Length`,
 * a filter chain, a second revision appended to the first) would count one
 * thing while the parser unpacks another. `PROGRAM` below meters the single
 * method through which every pdf-lib decoder grows its output, and the child
 * exits there and then, because pdf-lib catches per-object errors and would
 * carry on past a throw. Heap, time and output size are bounded from outside
 * by `runIsolated`.
 *
 * A PDF past a bound is `PDF_TOO_COMPLEX`, not `PDF_UNREADABLE`: the file may
 * be perfectly valid, and what the farmer can do about it is different.
 *
 * Which also means the error has to be a CODED refusal the route can turn
 * into a 400, not an internal 500: a corrupt PDF is the caller's file, not
 * our fault.
 */
import { runIsolated } from '@/lib/isolation/run-isolated';
import { codedBadRequest } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';

/** The one MIME type this module handles. */
export const STRIPPABLE_PDF_MIME = 'application/pdf';

export interface PdfStripResult {
    /** The bytes to store — rewritten, or the input unchanged. */
    bytes: Buffer;
    /** True when a rewrite happened. False means the type is not a PDF. */
    stripped: boolean;
}

export interface PdfStripOptions {
    /** Component name for the log line. */
    component: string;
}

/** Whether these bytes' RESOLVED type is one this module rewrites. */
export function isStrippablePdfType(mimeType: string): boolean {
    return mimeType === STRIPPABLE_PDF_MIME;
}

/**
 * Bytes pdf-lib may allocate for decoded streams, over the whole document.
 *
 * Only object and cross-reference streams are decoded here; page content,
 * images and fonts are copied through still compressed. So this is the size of
 * a document's STRUCTURE, which for an invoice or a scan is kilobytes. A
 * generated document with 100,000 separate objects still fits, with the heap
 * and time below.
 */
const MAX_DECODED_BYTES = 128 * 1024 * 1024;
/** Filters one stream may chain. Real files use one, rarely two. */
const MAX_FILTERS = 8;
const HEAP_MB = 384;
const TIMEOUT_MS = 20_000;
/** The rewrite unpacks object streams, so the output can outgrow the input. */
const MAX_OUTPUT_BYTES = 128 * 1024 * 1024;

/**
 * What the child runs.
 *
 * `/Info`: identity fields are BLANKED rather than deleted, because some
 * readers and validators expect the keys to exist. Dates are DELETED, because
 * `/CreationDate` is typed as a date string and an empty one is malformed.
 * `PDFString.of('')` and NOT `context.obj('')`: a bare string is a NAME in
 * pdf-lib's DSL, and writing one leaves `/Info` structurally wrong while still
 * removing the author, so a test that only looked for the name would pass.
 *
 * `throwOnInvalidObject` stays at its default (false): PDFs from scanners and
 * accounting software routinely carry objects a strict parser rejects, and
 * every reader opens them.
 *
 * `/Metadata` on the catalog is the XMP packet, which repeats most of `/Info`
 * and is what a metadata viewer usually shows. `catalog` is undefined for a
 * file that has none, which then fails in `save()`, inside the same refusal.
 */
const PROGRAM = `
    const input = await readInput();
    const { PDFDocument, PDFName, PDFString, PDFArray } = load('pdf-lib');
    const DecodeStream = load('pdf-lib/cjs/core/streams/DecodeStream').default;
    const decode = load('pdf-lib/cjs/core/streams/decode');

    let decoded = 0;
    const charge = (bytes) => { decoded += bytes; if (decoded > limits.maxDecodedBytes) overLimit(); };
    const grow = DecodeStream.prototype.ensureBuffer;
    DecodeStream.prototype.ensureBuffer = function (requested) {
        const have = this.buffer.byteLength;
        // Charged BEFORE the allocation, and for the whole new buffer: the
        // old one is copied, not reused. Doubling makes the sum at most twice
        // the decoded size.
        if (requested > have) {
            let size = this.minBufferLength;
            while (size < requested) size *= 2;
            charge(size);
        }
        return grow.call(this, requested);
    };
    // Each stage of a chain costs tables of its own even when it yields
    // nothing, so the chain is bounded as well as its output.
    const decodeRaw = decode.decodePDFRawStream;
    decode.decodePDFRawStream = (stream) => {
        const filter = stream.dict.lookup(PDFName.of('Filter'));
        const stages = filter instanceof PDFArray ? filter.size() : 1;
        if (stages > limits.maxFilters) overLimit();
        charge(stages * 32768);
        return decodeRaw(stream);
    };

    try {
        const doc = await PDFDocument.load(input, { updateMetadata: false });
        const info = doc.context.lookup(doc.context.trailerInfo.Info);
        if (info && 'set' in info && 'delete' in info) {
            for (const key of ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer']) {
                info.set(PDFName.of(key), PDFString.of(''));
            }
            for (const key of ['CreationDate', 'ModDate']) info.delete(PDFName.of(key));
        }
        if (doc.catalog) doc.catalog.delete(PDFName.of('Metadata'));
        respond(Buffer.from(await doc.save({ useObjectStreams: false })));
    } catch (err) {
        unreadable(err);
    }
`;

export async function stripPdfMetadata(
    bytes: Buffer,
    mimeType: string,
    opts: PdfStripOptions,
): Promise<PdfStripResult> {
    if (!isStrippablePdfType(mimeType)) return { bytes, stripped: false };

    const outcome = await runIsolated(bytes, {
        program: PROGRAM,
        limits: { maxDecodedBytes: MAX_DECODED_BYTES, maxFilters: MAX_FILTERS },
        heapMb: HEAP_MB,
        timeoutMs: TIMEOUT_MS,
        maxOutputBytes: MAX_OUTPUT_BYTES,
    });

    if (outcome.kind === 'over-limit') {
        logger.warn('pdf.strip_over_limit', {
            component: opts.component,
            bytes: bytes.length,
            bound: outcome.bound,
        });
        throw codedBadRequest(
            'PDF_TOO_COMPLEX',
            'This PDF is too complex to process. Print or export it to a new PDF and upload that one.',
        );
    }
    if (outcome.kind === 'unreadable') {
        logger.warn('pdf.strip_failed', {
            component: opts.component,
            // Length only. The bytes are an uploaded document.
            bytes: bytes.length,
            error: outcome.detail,
        });
        throw codedBadRequest(
            'PDF_UNREADABLE',
            'This PDF could not be read, so its document metadata could not be removed.',
        );
    }

    logger.info('pdf.metadata_stripped', {
        component: opts.component,
        // Sizes, never content. A rewrite can grow a file — pdf-lib
        // re-serialises the object graph — and that is worth seeing rather
        // than assuming it shrinks.
        bytesIn: bytes.length,
        bytesOut: outcome.output.length,
    });

    return { bytes: outcome.output, stripped: true };
}
