/**
 * What the proxy will actually hand an upload route, and the caps that follow
 * from it (#3316).
 *
 * Whenever the middleware runs — and `src/middleware.ts` matches every `/api`
 * path — Next copies the request body for it and hands the route only the
 * first `experimental.proxyClientMaxBodySize` bytes. Past that limit,
 * `getCloneableBody` (`next/dist/server/body-streams.js`) logs a warning and
 * ENDS the stream. It does not refuse the request. A route that then calls
 * `req.formData()` gets a parse error on a truncated multipart body, and
 * `withApiErrorHandling` answers with its generic 500 — «An unexpected
 * internal server error occurred» — for a file the person uploading can do
 * nothing about and the server never saw.
 *
 * Nine routes declared caps ABOVE that limit (100 MB evidence imports, 50 MB
 * through `ingestUploadedFile`, 32 MB for the ПРЗ register), so every file
 * between the limit and the cap got that 500. **A cap above the proxy limit
 * promises something the server cannot do**, which is why this module exports
 * `reachableCap` rather than a number to compare against: the clamp makes the
 * broken promise unrepresentable instead of relying on nine separate
 * declarations to stay in step.
 *
 * Owner ruling 2026-12-05, with the production numbers in front of it: 15
 * `FileRecord` rows exist, the largest is 433 KB, the average 78 KB, and NONE
 * is over 10 MiB. So lowering the caps costs nobody today, while raising the
 * proxy limit to 100 MB would let any caller make the server buffer 100 MB —
 * on a 16 GiB host it shares with two other products.
 *
 * It lives under `src/lib/http/` and not `src/lib/upload/` on purpose:
 * `src/lib/upload/ingest.ts` imports from `src/lib/storage`, and the storage
 * layer is one of the things that has to clamp, so a constant under `upload/`
 * would close a cycle.
 */
import { codedClientError } from '@/lib/errors/types';

/**
 * Headroom for multipart FRAMING on top of the file's own bytes.
 *
 * An upload arrives as `multipart/form-data`, so the body is the file plus
 * boundaries (at most 70 characters each, RFC 2046), each part's headers, any
 * sibling text parts, and a filename that may be 255 UTF-8 bytes and is
 * sometimes percent-encoded to three times that. For the forms in this product
 * that is under 4 KB. 64 KB is that, rounded up so an unusual client's framing
 * can never cost somebody an upload that is inside its cap.
 *
 * Moved here from `src/lib/spatial/limits.ts` (#3316), which re-exports it for
 * its existing readers. Multipart framing is not a spatial fact, and the
 * general caps below need the same number — a second copy of it is how the two
 * come to disagree.
 */
export const MULTIPART_FRAMING_ALLOWANCE_BYTES = 64 * 1024;

/**
 * The proxy body limit this application ASSUMES, mirroring
 * `experimental.proxyClientMaxBodySize` in `next.config.js`.
 *
 * JavaScript cannot import this TypeScript module from `next.config.js`, so
 * the number is written in both places and
 * `tests/unit/upload/body-limit-matches-the-config.test.ts` fails if the
 * configured value falls BELOW this one. It may be raised above it and nothing
 * breaks — the caps below would simply leave the extra headroom unused, which
 * is the safe direction.
 */
export const PROXY_CLIENT_MAX_BODY_BYTES = 10 * 1024 * 1024 + MULTIPART_FRAMING_ALLOWANCE_BYTES;

/**
 * The largest single FILE a `formData()` route can be handed whole: the body
 * limit less the framing that rides on top of it.
 *
 * This is the ceiling every upload cap is clamped to. It is a statement about
 * the TRANSPORT, not about any surface's appetite — a surface may still cap
 * itself lower (the avatar at 4 MB, a promotion image at 512 KB) and should.
 */
export const MAX_UPLOAD_FILE_BYTES = PROXY_CLIENT_MAX_BODY_BYTES - MULTIPART_FRAMING_ALLOWANCE_BYTES;

/**
 * Clamp a declared upload cap to what the server can actually receive.
 *
 * Call it at the DECLARATION, not at the check: a cap is read by the refusal
 * message, by the spec and sometimes by a client, so clamping where the number
 * is born keeps all three honest. Clamping at the check would leave the
 * declared number — the one a person reads — still promising too much.
 */
export function reachableCap(declared: number): number {
    return Math.min(declared, MAX_UPLOAD_FILE_BYTES);
}

/**
 * Human megabytes for the ENGLISH fallback message only, never for `params`.
 *
 * `toFixed(1)` writes an English decimal point and Bulgarian writes «7,2 MB»,
 * so a client interpolating a formatted string would have to parse it back
 * out. The params carry raw integer bytes and the client formats them (#1447).
 */
function mb(bytes: number): string {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Refuse a request whose DECLARED body is larger than the proxy will pass,
 * BEFORE the multipart form is read.
 *
 * This is what turns the 500 into a 413. Such a body never reaches the route
 * whole, so the route cannot read which file is in it or how big that file is
 * — which is why the refusal is about the REQUEST and carries no `format` or
 * filename.
 *
 * Node's HTTP parser holds a request to its `Content-Length`, so the header is
 * the body's real size when it is present. A request WITHOUT one (chunked)
 * passes through to the form parse as it always did, and over the limit it
 * still gets a 500 — tracked separately as #3319, because refusing a
 * length-less upload is a 411 and a contract change rather than a bug fix.
 *
 * It throws a `codedClientError(413, …)`, which is an `AppError` carrying its
 * own status, so `withApiErrorHandling` answers the 413 directly. No route
 * needs a mapper of its own — which matters when fourteen of them call this.
 */
export function assertRequestBodyWithinProxyLimit(contentLength: string | null): void {
    if (contentLength === null) return;
    const declared = Number(contentLength);
    if (!Number.isFinite(declared) || declared <= PROXY_CLIENT_MAX_BODY_BYTES) return;
    throw codedClientError(
        413,
        // Distinct from `FILE_TOO_LARGE`, which a route reports about a file it
        // READ and measured. This one is about a request body the server
        // declined to receive, so no file was ever examined — and the remedy a
        // client should offer differs: there is nothing to retry unchanged.
        'UPLOAD_BODY_TOO_LARGE',
        `Upload is too large (${mb(declared)}; the server accepts a request body up to ` +
            `${mb(PROXY_CLIENT_MAX_BODY_BYTES)}, which is a file of ${mb(MAX_UPLOAD_FILE_BYTES)} ` +
            `plus its form framing). Send a smaller file.`,
        { sizeBytes: declared, limitBytes: PROXY_CLIENT_MAX_BODY_BYTES },
    );
}
