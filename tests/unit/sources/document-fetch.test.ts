/**
 * `measureDocument` — the #3146 fetch-and-measure seam.
 *
 * Every case drives a FAKE `fetchPublicUrl` through the injection seam, so
 * nothing here touches the network or DNS. The seam defaults to the real
 * helper on purpose: a test that forgot to inject would make a real request
 * and fail loudly rather than pass against a stub that happens to exist.
 *
 * The property worth protecting is that **bytes are measured, never
 * inferred** — #3147 one layer out. So the suite carries a server that
 * under-declares its `Content-Length`, one that omits it entirely, and one
 * that over-declares it, because those three are the ways a header can lie
 * and only the first two are caught after the body is read.
 */
import { createHash } from 'node:crypto';

import { BlockedRequestError } from '@/lib/security/safe-fetch';
import {
    MAX_DOCUMENT_BYTES,
    measureDocument,
    type DocumentFetchResult,
} from '@/lib/sources/document-fetch';

const BODY = Buffer.from('%PDF-1.4 a small bulletin');
const BODY_SHA = createHash('sha256').update(BODY).digest('hex');

/** A Response double. `headers` is a real `Headers` so lookups are case-insensitive. */
function reply(
    body: Buffer,
    init: { status?: number; headers?: Record<string, string> } = {},
): Response {
    const status = init.status ?? 200;
    // A stream in small chunks, because WHERE the read stops is a property here.
    let at = 0;
    const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
            if (at >= body.byteLength) return controller.close();
            pulled += 1;
            controller.enqueue(new Uint8Array(body.subarray(at, (at += CHUNK))));
        },
    }, { highWaterMark: 0 });
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: new Headers(init.headers ?? {}),
        body: stream,
    } as unknown as Response;
}
const CHUNK = 4;
/** Chunks the reader asked for since the last reset. */
let pulled = 0;
beforeEach(() => {
    pulled = 0;
});

function fetcher(res: Response | (() => Promise<Response>)) {
    // The `url` parameter is declared even though the double ignores it:
    // without it `mock.calls[0][0]` indexes a zero-length tuple, and the
    // call-site assertion below is the whole reason this is a spy.
    return jest.fn(async (_url: string) => (typeof res === 'function' ? res() : res));
}

async function measure(
    f: ReturnType<typeof fetcher>,
    url = 'https://www.mzh.government.bg/x.pdf',
): Promise<DocumentFetchResult> {
    return measureDocument(url, { fetchImpl: f as never });
}

describe('measureDocument', () => {
    it('hashes the body and reports the MEASURED length', async () => {
        const f = fetcher(
            reply(BODY, { headers: { 'content-length': String(BODY.byteLength), 'content-type': 'application/pdf' } }),
        );
        const r = await measure(f);

        // Assert the mock was CALLED — "the mock did not apply" is otherwise
        // silent, and a real fetch would have been attempted.
        expect(f).toHaveBeenCalledTimes(1);
        expect(f.mock.calls[0]![0]).toBe('https://www.mzh.government.bg/x.pdf');
        expect(r).toEqual({
            ok: true,
            sha256: BODY_SHA,
            basis: 'bytes',
            bytes: BODY.byteLength,
            contentType: 'application/pdf',
        });
    });

    // ── the basis, and why an HTML page cannot be hashed by its bytes ──────

    it('an HTML page is hashed over its TEXT, so a per-request token does not move it', () => {
        // #3500, and this is the whole defect in one assertion. Measured on
        // `naas.government.bg/kalendar/2011g/mart/p1933`: three fetches
        // seconds apart differed only in a hidden input's CSRF token value,
        // and gave three byte-hashes and ONE text-hash. Five such cited pages
        // re-flagged as revised EVERY DAY for 23 days while fourteen PDFs
        // flagged zero times.
        const page = (token: string) =>
            Buffer.from(
                `<html><head><style>b{}</style></head><body><h1>Април</h1>`
                    + `<form><input type="hidden" name="abc" value="${token}" /></form>`
                    + `<p>Сеитба на слънчоглед.</p></body></html>`,
            );

        return (async () => {
            const first = await measure(
                fetcher(reply(page('a186a5ed'), { headers: { 'content-type': 'text/html; charset=utf-8' } })),
                'https://www.naas.government.bg/kalendar/2011g/mart/p1933',
            );
            const second = await measure(
                fetcher(reply(page('c5101708'), { headers: { 'content-type': 'text/html; charset=utf-8' } })),
                'https://www.naas.government.bg/kalendar/2011g/mart/p1933',
            );

            expect(first.ok && first.basis).toBe('text');
            expect(second.ok && second.basis).toBe('text');
            // The hash does not move...
            expect(first.ok && second.ok && first.sha256).toBe(second.ok ? second.sha256 : '');
            // ...while the BYTES do, which is what makes this a real test and
            // not two identical inputs agreeing.
            //
            // Compared by HASH, not by length. The first draft asserted
            // `first.bytes !== second.bytes` and failed: both fixture tokens
            // are eight characters, so the lengths match while the content
            // differs — and a length comparison would have called two
            // genuinely different pages identical. The real page's lengths
            // differed only incidentally, through whitespace.
            const byteHash = (token: string) =>
                createHash('sha256').update(page(token)).digest('hex');
            expect(byteHash('a186a5ed')).not.toBe(byteHash('c5101708'));
        })();
    });

    it('CONTROL: the same two pages DO differ by bytes, so the fixture is not inert', async () => {
        // Without this, a fixture whose token happened not to reach the body
        // would make the assertion above pass over two identical inputs.
        const a = Buffer.from('<p>x</p><input value="one" />');
        const b = Buffer.from('<p>x</p><input value="two" />');
        expect(createHash('sha256').update(a).digest('hex')).not.toBe(
            createHash('sha256').update(b).digest('hex'),
        );
    });

    it('the CONTENT TYPE decides the basis, not the URL extension', async () => {
        // A `.pdf` link that has started serving an HTML error page is exactly
        // what `contentType` is kept for, and hashing that page's bytes would
        // report a revision every run instead of once. So the URL must not get
        // a vote.
        const r = await measure(
            fetcher(reply(Buffer.from('<html><body>404</body></html>'), {
                headers: { 'content-type': 'text/html' },
            })),
            'https://www.mzh.government.bg/looks-like-a.pdf',
        );
        expect(r.ok && r.basis).toBe('text');
    });

    it('a document with NO content-type is hashed over its bytes', async () => {
        // Fail toward the basis that is always defined. Guessing `text` for an
        // unknown type would normalise a PDF's bytes through an HTML stripper,
        // which would hash almost nothing and be stable for the wrong reason —
        // a detector that cannot fail.
        const r = await measure(fetcher(reply(BODY)));
        expect(r.ok && r.basis).toBe('bytes');
        expect(r.ok && r.sha256).toBe(BODY_SHA);
    });

    it('bytes are the MEASURED body length under either basis', async () => {
        // Not the text length: the two are different quantities, and swapping
        // them at a basis change would make the stored number incomparable
        // across the change.
        const html = Buffer.from('<html><body><p>кратко</p></body></html>');
        const r = await measure(
            fetcher(reply(html, { headers: { 'content-type': 'text/html' } })),
        );
        expect(r.ok && r.bytes).toBe(html.byteLength);
    });

    it('measures bytes when the server sends NO Content-Length', async () => {
        // The #3147 shape: a missing header is not a missing document. Next
        // 16.4.5 strips this header from every route-handler response, and a
        // government CMS may omit it too — so an implementation that read the
        // header would record `bytes: 0` for a perfectly good PDF and then
        // report a change on the next run when the header came back.
        const r = await measure(fetcher(reply(BODY)));
        expect(r).toMatchObject({ ok: true, bytes: BODY.byteLength, sha256: BODY_SHA });
    });

    it('CONTROL — a Content-Length that UNDER-declares does not shrink the measurement', async () => {
        const r = await measure(
            fetcher(reply(BODY, { headers: { 'content-length': '3' } })),
        );
        expect(r).toMatchObject({ ok: true, bytes: BODY.byteLength });
    });

    it('refuses on the HEADER before buffering an absurd body', async () => {
        const huge = reply(BODY, {
            headers: { 'content-length': String(MAX_DOCUMENT_BYTES + 1) },
        });
        // Nothing may be read: the point of the header check is that the body
        // is never buffered.
        const r = await measure(fetcher(huge));
        expect(r).toMatchObject({ ok: false, failure: 'too-large' });
        expect(pulled).toBe(0);
    });

    it('refuses on the MEASUREMENT when the header lied about being small', async () => {
        // A server that under-declares defeats the header check entirely, so
        // this is the only cap that actually binds.
        const r = await measureDocument('https://www.mzh.government.bg/x.pdf', {
            fetchImpl: fetcher(reply(BODY, { headers: { 'content-length': '1' } })) as never,
            maxBytes: 4,
        });
        expect(r).toMatchObject({ ok: false, failure: 'too-large' });
    });

    it('stops reading AT the cap rather than measuring what it already buffered', async () => {
        const r = await measureDocument('https://www.mzh.government.bg/x.pdf', {
            fetchImpl: fetcher(reply(Buffer.alloc(400 * CHUNK, 1))) as never,
            maxBytes: 3 * CHUNK,
        });
        expect(r).toMatchObject({ ok: false, failure: 'too-large' });
        expect(pulled).toBe(4);
    });

    it('a 2xx with ZERO bytes is `empty`, not a document', async () => {
        const r = await measure(fetcher(reply(Buffer.alloc(0))));
        expect(r).toMatchObject({ ok: false, failure: 'empty' });
    });

    it('a non-2xx is `unreachable` and carries the status', async () => {
        const r = await measure(fetcher(reply(BODY, { status: 404 })));
        expect(r).toMatchObject({ ok: false, failure: 'unreachable' });
        expect((r as { detail: string }).detail).toContain('404');
    });

    it('a host-policy refusal is `refused`, NOT `unreachable`', async () => {
        // The two mean opposite things: one is a decision of ours, the other
        // is the publisher not answering. Collapsing them would send somebody
        // to check МЗХ's uptime over our own policy.
        const f = jest.fn(async () => {
            throw new BlockedRequestError('private address');
        });
        const r = await measure(f as never);
        expect(r).toMatchObject({ ok: false, failure: 'refused' });
    });

    it('a thrown fetch is `unreachable` and never propagates', async () => {
        // One unreachable government page must not end the run for the other
        // twelve, so every failure is a VALUE.
        const f = jest.fn(async () => {
            throw new Error('ETIMEDOUT');
        });
        await expect(measure(f as never)).resolves.toMatchObject({
            ok: false,
            failure: 'unreachable',
        });
    });

    it('a body that fails mid-stream is `unreachable`, not `empty`', async () => {
        const res = reply(BODY);
        Object.assign(res, {
            body: new ReadableStream({
                pull(controller) {
                    controller.error(new Error('aborted'));
                },
            }),
        });
        const r = await measure(fetcher(res));
        expect(r).toMatchObject({ ok: false, failure: 'unreachable' });
    });

    it('a null Content-Type is carried as null, not as a string', async () => {
        const r = await measure(fetcher(reply(BODY)));
        expect((r as { contentType: unknown }).contentType).toBeNull();
    });
});
