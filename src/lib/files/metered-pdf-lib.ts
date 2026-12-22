/**
 * pdf-lib with its decoding counted, for programs run by `runIsolated`.
 *
 * pdf-lib unpacks every object and cross-reference stream while it loads, with
 * no limit of its own. So every program here that loads an uploaded PDF starts
 * with `METERED_PDF_LIB` and runs under `PDF_PARSE_BOUNDS`: metadata removal
 * at upload, and the page count before an invoice is read.
 */

/**
 * Bytes pdf-lib may allocate for decoded streams, over the whole document.
 *
 * Only object and cross-reference streams are decoded; page content, images
 * and fonts are copied through still compressed. So this is the size of a
 * document's STRUCTURE, which for an invoice or a scan is kilobytes. A
 * generated document with 100,000 separate objects still fits, with the heap
 * and time below.
 */
const MAX_DECODED_BYTES = 128 * 1024 * 1024;
/** Filters one stream may chain. Real files use one, rarely two. */
const MAX_FILTERS = 8;

export const PDF_PARSE_BOUNDS = {
    limits: { maxDecodedBytes: MAX_DECODED_BYTES, maxFilters: MAX_FILTERS },
    heapMb: 384,
    timeoutMs: 20_000,
} as const;

/**
 * Defines `PDFDocument`, `PDFName`, `PDFString` and `PDFArray` in the program.
 *
 * `ensureBuffer` is charged BEFORE the allocation, and for the whole new
 * buffer: the old one is copied, not reused. Doubling makes the sum at most
 * twice the decoded size. Each stage of a filter chain costs tables of its own
 * even when it yields nothing, so the chain is bounded as well as its output.
 */
export const METERED_PDF_LIB = `
    const { PDFDocument, PDFName, PDFString, PDFArray } = load('pdf-lib');
    const DecodeStream = load('pdf-lib/cjs/core/streams/DecodeStream').default;
    const decode = load('pdf-lib/cjs/core/streams/decode');

    let decoded = 0;
    const charge = (bytes) => { decoded += bytes; if (decoded > limits.maxDecodedBytes) overLimit(); };
    const grow = DecodeStream.prototype.ensureBuffer;
    DecodeStream.prototype.ensureBuffer = function (requested) {
        const have = this.buffer.byteLength;
        if (requested > have) {
            let size = this.minBufferLength;
            while (size < requested) size *= 2;
            charge(size);
        }
        return grow.call(this, requested);
    };
    const decodeRaw = decode.decodePDFRawStream;
    decode.decodePDFRawStream = (stream) => {
        const filter = stream.dict.lookup(PDFName.of('Filter'));
        const stages = filter instanceof PDFArray ? filter.size() : 1;
        if (stages > limits.maxFilters) overLimit();
        charge(stages * 32768);
        return decodeRaw(stream);
    };
`;
