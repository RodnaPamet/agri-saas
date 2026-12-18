/**
 * The two network calls our Sentinel-2 pipeline makes (#3582, #3585): a
 * byte-range read of a cloud-optimised GeoTIFF on AWS, and a STAC search.
 * Shared by the nightly jobs and the request-time «Риск» readers.
 */
import type { RangeFetch } from './cog-window';

const TIMEOUT_MS = 60_000;

export const httpRange: RangeFetch = async (url, start, end) => {
    const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    // A server ignoring the range would send a whole 200 MB band.
    if (res.status !== 206) throw new Error(`sentinel: ${url} answered ${res.status} to a range request`);
    return Buffer.from(await res.arrayBuffer());
};

export const postJson = async (url: string, body: unknown): Promise<unknown> => {
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`sentinel: STAC search answered ${res.status}`);
    return res.json();
};
