/**
 * HTTP Range for stored attachments — the helper both attachment routes use.
 *
 * Executes the real response: status, headers and the BYTES that come out,
 * because a 206 whose body is the whole object (or the wrong slice) passes
 * any header-only check and still breaks seeking.
 */
import { Readable } from 'node:stream';

import { parseByteRange, rangedObjectResponse } from '@/lib/http/byte-range';
import type { ByteRange } from '@/lib/storage';

const BYTES = Buffer.from('0123456789abcdefghij'); // 20 bytes
const HEADERS = {
    'Content-Type': 'audio/mp4',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
};

function object(): { size: number; open: jest.Mock<Readable, [ByteRange?]> } {
    return {
        size: BYTES.length,
        open: jest.fn((range?: ByteRange) =>
            Readable.from([range ? BYTES.subarray(range.start, range.end + 1) : BYTES]),
        ),
    };
}

function request(range?: string, method = 'GET'): Request {
    return new Request('https://app.test/x', {
        method,
        headers: range === undefined ? {} : { range },
    });
}

async function body(res: Response): Promise<string> {
    return Buffer.from(await res.arrayBuffer()).toString();
}

describe('parseByteRange', () => {
    it.each([
        ['bytes=0-1', { start: 0, end: 1 }],
        ['bytes=5-', { start: 5, end: 19 }],
        ['bytes=-4', { start: 16, end: 19 }],
        ['bytes=-100', { start: 0, end: 19 }],
        ['bytes=10-999', { start: 10, end: 19 }],
        ['BYTES = 3 - 3', { start: 3, end: 3 }],
    ])('reads %s', (header, range) => {
        expect(parseByteRange(header, 20)).toEqual({ kind: 'partial', range });
    });

    it.each(['bytes=20-', 'bytes=25-30', 'bytes=-0'])('%s is unsatisfiable', (header) => {
        expect(parseByteRange(header, 20)).toEqual({ kind: 'unsatisfiable' });
    });

    it.each([null, '', 'bytes=0-1,4-5', 'items=0-1', 'bytes=-', 'bytes=5-2', 'bytes=a-b'])(
        '%p is ignored: the whole object',
        (header) => {
            expect(parseByteRange(header, 20)).toEqual({ kind: 'full' });
        },
    );

    it('nothing in an empty object can be named', () => {
        expect(parseByteRange('bytes=0-0', 0)).toEqual({ kind: 'unsatisfiable' });
    });
});

describe('rangedObjectResponse', () => {
    it('no Range: 200 with the whole object, its length and Accept-Ranges', async () => {
        const o = object();
        const res = rangedObjectResponse(request(), o, HEADERS);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-length')).toBe('20');
        expect(res.headers.get('accept-ranges')).toBe('bytes');
        expect(res.headers.get('content-range')).toBeNull();
        expect(await body(res)).toBe(BYTES.toString());
        expect(o.open).toHaveBeenCalledWith(undefined);
    });

    it('Safari’s probe, bytes=0-1: 206 with exactly two bytes', async () => {
        const o = object();
        const res = rangedObjectResponse(request('bytes=0-1'), o, HEADERS);
        expect(res.status).toBe(206);
        expect(res.headers.get('content-range')).toBe('bytes 0-1/20');
        expect(res.headers.get('content-length')).toBe('2');
        expect(res.headers.get('accept-ranges')).toBe('bytes');
        expect(await body(res)).toBe('01');
        expect(o.open).toHaveBeenCalledWith({ start: 0, end: 1 });
    });

    it('a seek, bytes=12-: the tail, with its own length', async () => {
        const res = rangedObjectResponse(request('bytes=12-'), object(), HEADERS);
        expect(res.status).toBe(206);
        expect(res.headers.get('content-range')).toBe('bytes 12-19/20');
        expect(res.headers.get('content-length')).toBe('8');
        expect(await body(res)).toBe('cdefghij');
    });

    it('past the end: 416 with bytes */size, and nothing is opened', async () => {
        const o = object();
        const res = rangedObjectResponse(request('bytes=40-'), o, HEADERS);
        expect(res.status).toBe(416);
        expect(res.headers.get('content-range')).toBe('bytes */20');
        expect(await body(res)).toBe('');
        expect(o.open).not.toHaveBeenCalled();
    });

    it('several ranges: the whole object rather than a multipart body', async () => {
        const res = rangedObjectResponse(request('bytes=0-1,5-6'), object(), HEADERS);
        expect(res.status).toBe(200);
        expect(await body(res)).toBe(BYTES.toString());
    });

    it('HEAD: the same status and headers, no body, and storage never opened', async () => {
        for (const [range, status, length] of [
            [undefined, 200, '20'],
            ['bytes=0-1', 206, '2'],
        ] as const) {
            const o = object();
            const res = rangedObjectResponse(request(range, 'HEAD'), o, HEADERS);
            expect(res.status).toBe(status);
            expect(res.headers.get('content-length')).toBe(length);
            expect(res.body).toBeNull();
            expect(o.open).not.toHaveBeenCalled();
        }
    });

    it('keeps the route’s own headers on every status — a private object stays no-store', () => {
        for (const range of [undefined, 'bytes=0-1', 'bytes=99-']) {
            const res = rangedObjectResponse(request(range), object(), HEADERS);
            expect(res.headers.get('cache-control')).toBe('no-store');
            expect(res.headers.get('x-content-type-options')).toBe('nosniff');
            expect(res.headers.get('content-type')).toBe('audio/mp4');
        }
    });
});
