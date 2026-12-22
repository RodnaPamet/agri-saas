/**
 * Read a body into memory only up to a limit.
 *
 * `req.text()` and `res.arrayBuffer()` buffer whatever arrives, so a size check
 * after them has already paid for the bytes. That matters most on a route that
 * has to read the body BEFORE it can authenticate the caller, which is every
 * signed webhook, and on a download whose size the remote side chooses.
 *
 * The count is of bytes actually received. `Content-Length` is only a cheap
 * early refusal: it is the sender's claim, and a chunked body has none.
 */

export class BodyTooLargeError extends Error {
    constructor(readonly maxBytes: number) {
        super(`body exceeds ${maxBytes} bytes`);
        this.name = 'BodyTooLargeError';
    }
}

interface HasBody {
    readonly headers: Headers;
    readonly body: ReadableStream<Uint8Array> | null;
}

export async function readBytesCapped(source: HasBody, maxBytes: number): Promise<Buffer<ArrayBuffer>> {
    const declared = Number(source.headers.get('content-length') ?? 0);
    if (declared > maxBytes) {
        await source.body?.cancel().catch(() => undefined);
        throw new BodyTooLargeError(maxBytes);
    }
    if (!source.body) return Buffer.alloc(0);

    const reader = source.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new BodyTooLargeError(maxBytes);
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks, total);
}

/** The body as text, byte-for-byte what a signature over the raw body covers. */
export async function readTextCapped(source: HasBody, maxBytes: number): Promise<string> {
    return (await readBytesCapped(source, maxBytes)).toString('utf8');
}

/**
 * Limit for a signed webhook body. Stripe, Resend and the scanner send a few
 * kilobytes; GitHub's documented ceiling is 25 MB, but the events a connection
 * is for are far below this.
 */
export const WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;
