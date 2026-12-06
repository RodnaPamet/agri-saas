/**
 * A spatial upload inside its cap reaches the route WHOLE, and one far over it
 * still gets the route's coded 413 (#3309).
 *
 * ## The defect
 *
 * Whenever the middleware runs — `src/middleware.ts` matches every `/api` path
 * — Next copies the request body for it and hands the route only the first
 * `experimental.proxyClientMaxBodySize` bytes. The default was 10 MB EXACTLY,
 * which is also the GeoJSON/KML cap. A file just under the cap plus its
 * multipart framing was therefore cut short before the route ran, and
 * `req.formData()` threw on what was left: a 500 for a file the server allows.
 * Every GeoJSON or KML over its cap went the same way, so for those formats the
 * route's own 413 — the refusal the phone translates — could never fire. (A
 * shapefile between its 5 MB cap and 10 MB did get it: its body fitted.)
 *
 * ## Why Next's own code and not a stub
 *
 * The truncation below is `getCloneableBody` from Next itself, fed the limit
 * `next.config.js` actually exports — not a re-implementation of it. A stub
 * would prove the stub. If Next moves that module, the import fails and the
 * test goes red, which is the right moment to re-check the mechanism: it is an
 * internal of the installed version, not an API.
 */
export {};

const getTenantCtx = jest.fn();
jest.mock('@/app-layer/context', () => ({
    ...jest.requireActual('@/app-layer/context'),
    getTenantCtx: (...a: unknown[]) => getTenantCtx(...a),
}));

const stageLocationSpatialImport = jest.fn();
jest.mock('@/app-layer/usecases/spatial-import', () => ({
    stageLocationSpatialImport: (...a: unknown[]) => stageLocationSpatialImport(...a),
}));

import type { IncomingMessage } from 'node:http';
import { PassThrough } from 'node:stream';
import { NextRequest } from 'next/server';
import { getCloneableBody } from 'next/dist/server/body-streams';
import { defaultConfig } from 'next/dist/server/config-shared';

import nextConfig from '../../../next.config.js';
import { makeRequestContext } from '../../helpers/make-context';
import * as route from '@/app/api/t/[tenantSlug]/locations/[id]/spatial-import/route';
import {
    MULTIPART_FRAMING_ALLOWANCE_BYTES,
    SPATIAL_UPLOAD_LARGEST_CAP,
    SPATIAL_UPLOAD_LIMITS,
    SPATIAL_UPLOAD_MAX_BODY_BYTES,
} from '@/lib/spatial/limits';

const CONFIGURED = (nextConfig as unknown as { experimental?: { proxyClientMaxBodySize?: unknown } })
    .experimental?.proxyClientMaxBodySize;
const NEXT_DEFAULT = defaultConfig.experimental?.proxyClientMaxBodySize;

const URL_BASE = 'http://localhost:3000/api/t/acme/locations/loc-1/spatial-import';

/**
 * A multipart body exactly as a client sends one: serialised by the platform's
 * own FormData, a long Cyrillic filename (the framing grows with it), and the
 * optional crop field.
 */
async function multipart(file: Buffer, filename: string): Promise<{ bytes: Buffer; contentType: string }> {
    const fd = new FormData();
    // `Uint8Array` and not the Buffer: a Buffer may sit on a SharedArrayBuffer,
    // which is not a `BlobPart` (nor, below, a `BodyInit`).
    fd.set('file', new File([new Uint8Array(file)], filename, { type: 'application/octet-stream' }));
    fd.set('cropType', 'Пшеница');
    const req = new Request('http://serialise.invalid/', { method: 'POST', body: fd });
    return {
        bytes: Buffer.from(await req.arrayBuffer()),
        contentType: req.headers.get('content-type')!,
    };
}

/**
 * The body a route sees after the middleware ran, through Next's own clone:
 * the copy is taken for the middleware, then swapped in for the request body.
 */
async function throughProxy(bytes: Buffer, limit: number): Promise<Buffer> {
    const socket = new PassThrough();
    const clonable = getCloneableBody(socket as unknown as IncomingMessage, limit);
    clonable.cloneBodyStream().resume();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
        for (let i = 0; i < bytes.length; i += 64 * 1024) socket.write(bytes.subarray(i, i + 64 * 1024));
        socket.end();
        await clonable.finalize();
    } finally {
        warn.mockRestore();
    }
    const chunks: Buffer[] = [];
    for await (const chunk of socket) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
}

function post(body: Buffer, contentType: string, contentLength: number) {
    const req = new NextRequest(URL_BASE, {
        method: 'POST',
        body: new Uint8Array(body),
        headers: { 'content-type': contentType, 'content-length': String(contentLength) },
    });
    return route.POST(req, { params: Promise.resolve({ tenantSlug: 'acme', id: 'loc-1' }) });
}

/** A filename near the 255-byte limit most filesystems impose — 248 bytes of mostly Cyrillic. */
const LONG_NAME = `${'Парцели '.repeat(16)}.geojson`;

beforeEach(() => {
    jest.clearAllMocks();
    getTenantCtx.mockResolvedValue(makeRequestContext('EDITOR'));
    stageLocationSpatialImport.mockResolvedValue({ jobId: 'job-1', fileRecordId: 'file-1', format: 'geojson' });
});

describe('the proxy body limit is set for the spatial upload (#3309)', () => {
    it('next.config.js exports a limit that covers the largest cap plus framing', () => {
        console.log(
            `[spatial-body-limit] configured ${String(CONFIGURED)}, needed ${SPATIAL_UPLOAD_MAX_BODY_BYTES} ` +
                `(cap ${SPATIAL_UPLOAD_LARGEST_CAP} + framing ${MULTIPART_FRAMING_ALLOWANCE_BYTES}), next default ${String(NEXT_DEFAULT)}`,
        );
        expect(typeof CONFIGURED).toBe('number');
        // At least, not exactly: another route may one day need more, and the
        // spatial route refuses anything over its own ceiling on Content-Length
        // either way. What must never happen is the limit falling BELOW it.
        expect(CONFIGURED as number).toBeGreaterThanOrEqual(SPATIAL_UPLOAD_MAX_BODY_BYTES);
    });

    it('control: Next’s default would NOT cover it — the setting is load-bearing', () => {
        // If a Next release raises the default past the ceiling, this fails and
        // the override becomes a candidate for deletion rather than a mystery.
        expect(typeof NEXT_DEFAULT).toBe('number');
        expect(NEXT_DEFAULT as number).toBeLessThan(SPATIAL_UPLOAD_MAX_BODY_BYTES);
    });

    it('the framing allowance really is framing-sized: a worst-case form fits it 10 times over', async () => {
        const { bytes } = await multipart(Buffer.alloc(1), LONG_NAME);
        // Everything in the body that is not the one byte of file.
        const framing = bytes.length - 1;
        expect(Buffer.byteLength(LONG_NAME)).toBeGreaterThan(200);
        expect(framing * 10).toBeLessThan(MULTIPART_FRAMING_ALLOWANCE_BYTES);
    });
});

describe('a file AT the cap reaches the route whole — the truncation regression (#3309)', () => {
    const atCap = Buffer.alloc(SPATIAL_UPLOAD_LIMITS.geojson, 0x20);

    it('passes through Next’s body copy intact at the configured limit, and is staged', async () => {
        const { bytes, contentType } = await multipart(atCap, LONG_NAME);
        const received = await throughProxy(bytes, CONFIGURED as number);
        expect(received.length).toBe(bytes.length);
        expect(received.equals(bytes)).toBe(true);

        const res = await post(received, contentType, bytes.length);
        expect(res.status).toBe(202);
        expect(stageLocationSpatialImport).toHaveBeenCalledTimes(1);
        const [, locationId, staged] = stageLocationSpatialImport.mock.calls[0] as [unknown, string, { buffer: Buffer; filename: string; cropType?: string }];
        expect(locationId).toBe('loc-1');
        expect(staged.buffer.length).toBe(SPATIAL_UPLOAD_LIMITS.geojson);
        expect(staged.filename).toBe(LONG_NAME);
        expect(staged.cropType).toBe('Пшеница');
    });

    it('control: at Next’s DEFAULT limit the same upload is cut short and never staged — the bug', async () => {
        const { bytes, contentType } = await multipart(atCap, LONG_NAME);
        const received = await throughProxy(bytes, NEXT_DEFAULT as number);
        expect(received.length).toBeLessThan(bytes.length);

        const res = await post(received, contentType, bytes.length);
        // The pre-#3309 outcome for a file the server allows: the truncated
        // form does not parse, so the request fails without a refusal code.
        expect(res.status).toBe(500);
        expect(stageLocationSpatialImport).not.toHaveBeenCalled();
    });
});

describe('a body the proxy cannot pass still gets the route’s 413 (#3309)', () => {
    it('refuses it on its Content-Length, with the code the phone translates', async () => {
        const over = Buffer.alloc(SPATIAL_UPLOAD_LIMITS.geojson + 256 * 1024, 0x20);
        const { bytes, contentType } = await multipart(over, 'big.geojson');
        const received = await throughProxy(bytes, CONFIGURED as number);
        // Control: the route really does receive a truncated body — so the 413
        // below cannot be the per-format check, which would need the form.
        expect(received.length).toBeLessThan(bytes.length);
        await expect(
            new Request('http://x.invalid/', {
                method: 'POST',
                body: new Uint8Array(received),
                headers: { 'content-type': contentType },
            }).formData(),
        ).rejects.toThrow();

        const res = await post(received, contentType, bytes.length);
        expect(res.status).toBe(413);
        const body = (await res.json()) as { error: { code: string; params?: Record<string, unknown> } };
        expect(body.error.code).toBe('SPATIAL_UPLOAD_TOO_LARGE');
        // The whole request and the LARGEST cap — and no format, because the
        // file was never read.
        expect(body.error.params).toEqual({ sizeBytes: bytes.length, limitBytes: SPATIAL_UPLOAD_LARGEST_CAP });
        expect(stageLocationSpatialImport).not.toHaveBeenCalled();
    });

    it('a LENGTH-LESS body is refused 411, and keeps the generic code — #3319', async () => {
        /*
         * Written because a mutation found this uncovered: deleting the
         * spatial route's `assertRequestBodyIsMeasurable` call reddened
         * nothing, so the delegation could have been removed silently and this
         * route would answer the 500 again.
         *
         * The code is the GENERIC `UPLOAD_LENGTH_REQUIRED`, not a spatial one,
         * and that is deliberate: the refusal is about the request's framing,
         * which is identical on all fourteen upload routes. A per-route code
         * would give a client fourteen names for one condition.
         */
        const { bytes, contentType } = await multipart(Buffer.alloc(32), 'fields.geojson');
        const req = new NextRequest(URL_BASE, {
            method: 'POST',
            body: new Uint8Array(bytes),
            // No `content-length` — which is also the default a NextRequest
            // carries, so the header below is what every other case here adds.
            headers: { 'content-type': contentType },
        });
        const res = await route.POST(req, {
            params: Promise.resolve({ tenantSlug: 'acme', id: 'loc-1' }),
        });

        expect(res.status).toBe(411);
        const body = (await res.json()) as { error: { code: string } };
        expect(body.error.code).toBe('UPLOAD_LENGTH_REQUIRED');
        // Not the size refusal — nothing was measured.
        expect(body.error.code).not.toBe('SPATIAL_UPLOAD_TOO_LARGE');
        // And the import never started.
        expect(stageLocationSpatialImport).not.toHaveBeenCalled();
    });

    it('a body exactly AT the ceiling is not refused on its length', async () => {
        // The boundary is `>`, matching the per-format check. Sent with a
        // tiny real body: only the declared length is under test here.
        const { bytes, contentType } = await multipart(Buffer.from('{}'), 'f.geojson');
        const res = await post(bytes, contentType, SPATIAL_UPLOAD_MAX_BODY_BYTES);
        expect(res.status).toBe(202);
    });

    it('a body one byte over the ceiling IS refused on its length', async () => {
        const { bytes, contentType } = await multipart(Buffer.from('{}'), 'f.geojson');
        const res = await post(bytes, contentType, SPATIAL_UPLOAD_MAX_BODY_BYTES + 1);
        expect(res.status).toBe(413);
        expect(stageLocationSpatialImport).not.toHaveBeenCalled();
    });
});

describe('the per-format 413 is unchanged for a file the proxy does pass (#3309)', () => {
    it('a 6 MB shapefile reaches the route whole and is refused against the 5 MB cap', async () => {
        const shapefile = Buffer.alloc(6 * 1024 * 1024, 0x20);
        const { bytes, contentType } = await multipart(shapefile, 'parcels.zip');
        const received = await throughProxy(bytes, CONFIGURED as number);
        expect(received.equals(bytes)).toBe(true);

        const res = await post(received, contentType, bytes.length);
        expect(res.status).toBe(413);
        const body = (await res.json()) as { error: { code: string; params?: Record<string, unknown> } };
        expect(body.error.code).toBe('SPATIAL_UPLOAD_TOO_LARGE');
        expect(body.error.params).toEqual({
            sizeBytes: shapefile.length,
            limitBytes: SPATIAL_UPLOAD_LIMITS.shapefile,
            format: 'shapefile',
        });
        expect(stageLocationSpatialImport).not.toHaveBeenCalled();
    });
});
