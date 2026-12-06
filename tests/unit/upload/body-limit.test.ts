/**
 * The general upload body limit, EXECUTED (#3316).
 *
 * `tests/guards/upload-routes-refuse-a-truncatable-body.test.ts` asserts that
 * every file-accepting route CALLS `assertRequestBodyWithinProxyLimit` before
 * reading its form. That is a statement about source text, and it was green
 * over a mutation that made the function never throw — the structural guard
 * grades the call site, nothing graded the function.
 *
 * So this runs it. The two halves together are the contract: the guard says
 * every route asks the question, this says the answer is right.
 */
import { defaultConfig } from 'next/dist/server/config-shared';

import nextConfig from '../../../next.config.js';
import { AppError } from '@/lib/errors/types';
import {
    assertRequestBodyWithinProxyLimit,
    MAX_UPLOAD_FILE_BYTES,
    MULTIPART_FRAMING_ALLOWANCE_BYTES,
    PROXY_CLIENT_MAX_BODY_BYTES,
    reachableCap,
} from '@/lib/http/upload-body-limit';

const CONFIGURED = (nextConfig as unknown as { experimental?: { proxyClientMaxBodySize?: unknown } })
    .experimental?.proxyClientMaxBodySize;
const NEXT_DEFAULT = defaultConfig.experimental?.proxyClientMaxBodySize;

/**
 * The thrown refusal, with the fields a client switches on.
 *
 * `AppError`, not `isCodedFailure`: the helper throws through
 * `codedClientError`, whose `AppError` carries `code` / `status` / `params`
 * but NOT the `isCodedFailure: true` brand that `CodedFailureError` sets.
 * `withApiErrorHandling` reads the `AppError` shape, which is why the status
 * reaches the client — and reading for the wrong brand is how the first draft
 * of this test rethrew a refusal that had worked perfectly.
 */
function refusalOf(contentLength: string | null): AppError {
    try {
        assertRequestBodyWithinProxyLimit(contentLength);
    } catch (err) {
        if (!(err instanceof AppError)) throw err;
        return err;
    }
    throw new Error('expected a coded refusal, got none');
}

describe('assertRequestBodyWithinProxyLimit', () => {
    it('refuses a body one byte over the limit, with a 413 and a code', () => {
        const err = refusalOf(String(PROXY_CLIENT_MAX_BODY_BYTES + 1));
        expect(err.code).toBe('UPLOAD_BODY_TOO_LARGE');
        expect(err.status).toBe(413);
        expect(err.params).toEqual({
            sizeBytes: PROXY_CLIENT_MAX_BODY_BYTES + 1,
            limitBytes: PROXY_CLIENT_MAX_BODY_BYTES,
        });
    });

    it('accepts a body EXACTLY at the limit', () => {
        // An off-by-one here costs somebody an upload that is inside the
        // limit, which is the failure direction a bound must not have.
        expect(() =>
            assertRequestBodyWithinProxyLimit(String(PROXY_CLIENT_MAX_BODY_BYTES)),
        ).not.toThrow();
    });

    it('is NOT a different code from FILE_TOO_LARGE by accident', () => {
        // The remedies differ: `FILE_TOO_LARGE` is reported about a file the
        // route read and measured, this about a body it declined to receive.
        // A client showing one for the other offers the wrong next step.
        expect(refusalOf(String(PROXY_CLIENT_MAX_BODY_BYTES * 2)).code).not.toBe('FILE_TOO_LARGE');
    });

    it('carries RAW integer bytes, never a formatted size', () => {
        // `toFixed(1)` writes an English decimal point and Bulgarian writes
        // «7,2 MB», so a client interpolating a formatted param would have to
        // parse it back out (#1447). The message may say «11.0 MB»; params
        // may not.
        const err = refusalOf(String(PROXY_CLIENT_MAX_BODY_BYTES + 1));
        for (const value of Object.values(err.params ?? {})) {
            expect(Number.isInteger(value)).toBe(true);
        }
        expect(err.message).toMatch(/MB/);
    });

    it('refuses an ABSENT Content-Length with a 411, not a 413 (#3319)', () => {
        /*
         * This test asserted the OPPOSITE until #3319 — that a length-less
         * body passed through — and said the gap was "a decision with a test
         * on it". The decision changed (owner ruling 2026-12-06): an
         * unmeasurable body is one the server cannot bound, the proxy
         * truncates it exactly as it truncates an over-limit one, and the
         * uploader got the same generic 500.
         *
         * The STATUS is the assertion that matters. 413 means "this file is
         * too big" and 411 means "declare the size"; a client shown the first
         * for the second shrinks a file that was never the problem.
         */
        const err = refusalOf(null);
        expect(err.status).toBe(411);
        expect(err.code).toBe('UPLOAD_LENGTH_REQUIRED');
        expect(err.code).not.toBe('UPLOAD_BODY_TOO_LARGE');
        // No params: nothing was measured, so there is no size to report — and
        // inventing a `limitBytes` here would invite a client to render a cap
        // the refusal is not about.
        expect(err.params).toBeUndefined();
    });

    it('a PRESENT but unparseable Content-Length is still not a 411', () => {
        // 411 is about the header being ABSENT. A malformed one was sent, so
        // the client did declare a size; refusing it as length-less would be
        // the wrong sentence, and the proxy tolerates it either way.
        expect(() => assertRequestBodyWithinProxyLimit('abc')).not.toThrow();
    });

    it('passes a non-numeric Content-Length through rather than guessing', () => {
        // `Number('')` is 0 and `Number('abc')` is NaN; neither is a size, and
        // treating NaN as enormous would refuse a request on a malformed
        // header the proxy itself tolerates.
        expect(() => assertRequestBodyWithinProxyLimit('abc')).not.toThrow();
        expect(() => assertRequestBodyWithinProxyLimit('')).not.toThrow();
    });
});

describe('reachableCap', () => {
    it('lowers a cap above the transport ceiling', () => {
        expect(reachableCap(100 * 1024 * 1024)).toBe(MAX_UPLOAD_FILE_BYTES);
        expect(reachableCap(50 * 1024 * 1024)).toBe(MAX_UPLOAD_FILE_BYTES);
        expect(reachableCap(32 * 1024 * 1024)).toBe(MAX_UPLOAD_FILE_BYTES);
    });

    it('leaves a cap below it alone — it is a ceiling, not a floor', () => {
        // A surface may still cap itself tighter and should: the avatar at
        // 4 MB, a promotion image at 512 KB. Raising those to the transport
        // ceiling would be a product change this function must not make.
        expect(reachableCap(4 * 1024 * 1024)).toBe(4 * 1024 * 1024);
        expect(reachableCap(512 * 1024)).toBe(512 * 1024);
    });

    it('is idempotent', () => {
        expect(reachableCap(reachableCap(100 * 1024 * 1024))).toBe(MAX_UPLOAD_FILE_BYTES);
    });
});

describe('the configured proxy limit covers what this module assumes', () => {
    it('next.config.js is at least PROXY_CLIENT_MAX_BODY_BYTES', () => {
        // Collected by tests/reporters/denominator-summary.cjs — the `[tag]`
        // prefix is what that reporter selects on, and jest's default
        // reporter drops console output once a run has >1 suite.
        console.log(
            `[upload-body-limit] configured ${String(CONFIGURED)}, assumed ${PROXY_CLIENT_MAX_BODY_BYTES} `
                + `(file ${MAX_UPLOAD_FILE_BYTES} + framing ${MULTIPART_FRAMING_ALLOWANCE_BYTES}), `
                + `next default ${String(NEXT_DEFAULT)}`,
        );
        expect(typeof CONFIGURED).toBe('number');
        // At least, not exactly: raising the configured limit leaves the caps
        // with unused headroom, which is harmless. What must never happen is
        // the limit falling BELOW what the caps are derived from, because then
        // every cap promises more than the transport delivers again.
        expect(CONFIGURED as number).toBeGreaterThanOrEqual(PROXY_CLIENT_MAX_BODY_BYTES);
    });

    it('control: Next’s own default would NOT cover it', () => {
        // If a Next release raises the default past this, the override becomes
        // a candidate for deletion rather than a mystery.
        expect(typeof NEXT_DEFAULT).toBe('number');
        expect(NEXT_DEFAULT as number).toBeLessThan(PROXY_CLIENT_MAX_BODY_BYTES);
    });
});
