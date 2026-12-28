/**
 * Serving a stored attachment with HTTP RANGE support — one helper for the
 * channel-post attachment route and the DM photo route.
 *
 * Both routes used to stream the whole object with a 200 and no
 * `Content-Length`. A browser plays an `<audio>` source like that but cannot
 * SEEK in it (measured in Chrome by the reviewer of #3763), and iOS Safari
 * commonly refuses or stalls one outright, because it opens audio with a
 * `Range: bytes=0-1` probe and expects a 206.
 *
 * ## What this answers
 *
 *   - no `Range`, or one we decline to honour → 200, the whole object, with
 *     `Content-Length` and `Accept-Ranges: bytes`;
 *   - ONE satisfiable range → 206 with `Content-Range`, `Content-Length` and
 *     `Accept-Ranges`;
 *   - a range wholly past the end → 416 with `Content-Range: bytes * /size`;
 *   - HEAD → the same status and headers, and the object is never opened.
 *
 * MULTIPLE ranges are answered with the whole object (a 200). RFC 9110 lets a
 * server ignore a `Range` it does not want to satisfy, a media player never
 * sends more than one, and a multipart/byteranges body is complexity with no
 * caller. A MALFORMED header is treated the same way — ignored, not refused —
 * which is also what the RFC asks.
 *
 * ## What it does not do
 *
 * It decides nothing about ACCESS. Every check — participation, membership,
 * ban, hidden post, feature flag — has run before the caller reaches it,
 * because the caller passes in only `open` and the object's size, which it
 * has only once those checks passed. The cache headers are the caller's, so
 * a private object stays `no-store`.
 */
import { Readable } from 'node:stream';

import type { ByteRange } from '@/lib/storage';

export type ParsedRange =
    | { readonly kind: 'full' }
    | { readonly kind: 'partial'; readonly range: ByteRange }
    | { readonly kind: 'unsatisfiable' };

/**
 * Read a `Range` header against an object of `size` bytes.
 *
 * Accepts the three single-range forms — `bytes=a-b`, `bytes=a-` and the
 * suffix `bytes=-n` — and clamps an `end` past the last byte to it, as the
 * RFC requires. Anything else is `full`.
 */
export function parseByteRange(header: string | null | undefined, size: number): ParsedRange {
    if (!header) return { kind: 'full' };
    const match = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
    // A comma means several ranges, and anything else is malformed: both are
    // answered with the whole object.
    if (!match) return { kind: 'full' };
    const [, rawStart, rawEnd] = match;
    if (rawStart === '' && rawEnd === '') return { kind: 'full' };

    // An empty object has no byte any range could name.
    if (size <= 0) return { kind: 'unsatisfiable' };
    const last = size - 1;

    if (rawStart === '') {
        // Suffix: the final `n` bytes. `bytes=-0` names nothing.
        const n = Number(rawEnd);
        if (!Number.isSafeInteger(n) || n === 0) return { kind: 'unsatisfiable' };
        return { kind: 'partial', range: { start: Math.max(0, size - n), end: last } };
    }

    const start = Number(rawStart);
    if (!Number.isSafeInteger(start)) return { kind: 'full' };
    if (start > last) return { kind: 'unsatisfiable' };
    if (rawEnd === '') return { kind: 'partial', range: { start, end: last } };

    const end = Number(rawEnd);
    if (!Number.isSafeInteger(end)) return { kind: 'full' };
    // `bytes=5-2` is malformed rather than unsatisfiable (RFC 9110 §14.1.1).
    if (end < start) return { kind: 'full' };
    return { kind: 'partial', range: { start, end: Math.min(end, last) } };
}

export interface RangedObject {
    /** The object's size in bytes. */
    readonly size: number;
    /** Open the bytes — the whole object, or only `range` (inclusive). */
    readonly open: (range?: ByteRange) => Readable;
}

/**
 * Build the response for a stored object, honouring a single `Range`.
 *
 * `headers` are the route's own (content type, cache, nosniff) and are kept
 * on every status, the 416 included.
 */
export function rangedObjectResponse(
    req: Pick<Request, 'method' | 'headers'>,
    object: RangedObject,
    headers: Record<string, string>,
): Response {
    const isHead = req.method === 'HEAD';
    const parsed = parseByteRange(req.headers.get('range'), object.size);

    if (parsed.kind === 'unsatisfiable') {
        return new Response(null, {
            status: 416,
            headers: {
                ...headers,
                'Accept-Ranges': 'bytes',
                'Content-Range': `bytes */${object.size}`,
            },
        });
    }

    const range = parsed.kind === 'partial' ? parsed.range : undefined;
    const length = range ? range.end - range.start + 1 : object.size;
    const out: Record<string, string> = {
        ...headers,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(length),
        ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${object.size}` } : {}),
    };
    // HEAD opens nothing: the headers are the whole answer, and a stream
    // opened only to be discarded would hold a file descriptor (or an S3
    // request) for nobody.
    const body = isHead ? null : (Readable.toWeb(object.open(range)) as ReadableStream);
    return new Response(body, { status: range ? 206 : 200, headers: out });
}

/**
 * The whole object, whatever `Range` was asked for, and no `Accept-Ranges`.
 *
 * For a route where every request is recorded as one act (a moderator opening
 * saved evidence), so one viewing must be one request.
 */
export function wholeObjectResponse(
    req: Pick<Request, 'method'>,
    object: RangedObject,
    headers: Record<string, string>,
): Response {
    const body = req.method === 'HEAD' ? null : (Readable.toWeb(object.open()) as ReadableStream);
    return new Response(body, { status: 200, headers: { ...headers, 'Content-Length': String(object.size) } });
}
