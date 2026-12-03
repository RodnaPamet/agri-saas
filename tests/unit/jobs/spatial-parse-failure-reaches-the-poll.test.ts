/**
 * A file the parser cannot read reaches the poll as a CODE (#3309).
 *
 * `parse-coded-refusals.test.ts` proves the parser throws coded refusals. That
 * is necessary and not sufficient: the code has three more hops before a phone
 * can read it, and each has dropped one before. The job registry must lift it
 * off the thrown error (`execute` never rethrows, and the worker keeps only
 * the message), the worker must stamp it onto `job.data`, and the poll route
 * must publish it as `failedCode` / `failedParams`.
 *
 * So this drives the REAL parser through the REAL registry, stamps with the
 * real `withFailureStamp` — the call `scripts/worker.ts` makes — and reads the
 * answer from the REAL poll route, with only the queue and the session mocked.
 * Redis is the one hop not crossed; `tests/integration/bullmq-real-api.test.ts`
 * holds that one for every coded failure.
 */
const getTenantCtx = jest.fn();
jest.mock('@/app-layer/context', () => ({
    ...jest.requireActual('@/app-layer/context'),
    getTenantCtx: (...a: unknown[]) => getTenantCtx(...a),
}));

const getJob = jest.fn();
jest.mock('@/app-layer/jobs/queue', () => ({
    ...jest.requireActual('@/app-layer/jobs/queue'),
    getQueue: () => ({ getJob: (...a: unknown[]) => getJob(...a) }),
}));

import JSZip from 'jszip';
import { NextRequest } from 'next/server';

import { executorRegistry } from '@/app-layer/jobs/executor-registry';
import { withFailureStamp } from '@/app-layer/jobs/failure-stamp';
import { parseSpatialFile } from '@/lib/spatial/parse';
import * as pollRoute from '@/app/api/t/[tenantSlug]/locations/[id]/spatial-import/[jobId]/route';
import { makeRequestContext } from '../../helpers/make-context';

let seq = 0;

async function zipOf(entries: Record<string, string>): Promise<Buffer> {
    const zip = new JSZip();
    for (const [name, content] of Object.entries(entries)) zip.file(name, content);
    return zip.generateAsync({ type: 'nodebuffer' });
}

/** What the poll route answers for a job that failed with `data`. */
async function poll(data: Record<string, unknown>) {
    getJob.mockResolvedValue({
        id: 'job-1',
        data,
        progress: 0,
        returnvalue: null,
        failedReason: 'the English fallback',
        getState: async () => 'failed',
    });
    const req = new NextRequest('http://localhost:3000/api/t/acme/locations/loc-1/spatial-import/job-1');
    const res = await pollRoute.GET(req, {
        params: Promise.resolve({ tenantSlug: 'acme', id: 'loc-1', jobId: 'job-1' }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { failedCode: string | null; failedParams: unknown };
}

beforeEach(() => {
    jest.clearAllMocks();
    getTenantCtx.mockResolvedValue(makeRequestContext('EDITOR', { tenantId: 'tenant-1' }));
});

const POINT_ONLY = { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [23, 42] } };
const NO_KNOWN_PROJECTION = {
    type: 'Feature',
    properties: {},
    geometry: { type: 'Polygon', coordinates: [[[7e6, 8e6], [7e6 + 1, 8e6], [7e6, 8e6 + 1], [7e6, 8e6]]] },
};

const CASES: ReadonlyArray<[label: string, code: string, filename: string, bytes: () => Promise<Buffer>, params: unknown]> = [
    ['GeoJSON that is not JSON', 'SPATIAL_FILE_UNREADABLE', 'f.geojson', async () => Buffer.from('{oops'), { format: 'geojson' }],
    ['a KMZ with no KML', 'SPATIAL_KMZ_NO_KML', 'f.kmz', () => zipOf({ 'readme.txt': 'x' }), null],
    ['a file with only points', 'SPATIAL_NO_POLYGONS', 'f.geojson', async () => Buffer.from(JSON.stringify(POINT_ONLY)), { skipped: 1 }],
    [
        'coordinates in no known projection',
        'SPATIAL_COORDINATES_OUT_OF_RANGE',
        'f.geojson',
        async () => Buffer.from(JSON.stringify(NO_KNOWN_PROJECTION)),
        null,
    ],
];

describe('a parse refusal reaches the poll as failedCode (#3309)', () => {
    it.each(CASES)('%s → %s', async (_label, code, filename, bytes, params) => {
        const buffer = await bytes();
        const name = `__spatial-parse-${++seq}` as never;
        // The executor body the real `spatial-import` executor reduces to for a
        // file that does not parse: the parse is its first step.
        executorRegistry.register(name, (async () => {
            await parseSpatialFile({ filename, buffer });
            throw new Error('the parse was expected to refuse this file');
        }) as never);

        // Hop 1 — the registry lifts the code off the thrown error.
        const result = await executorRegistry.execute(name, {} as never);
        expect(result.success).toBe(false);
        expect(result.errorCode).toBe(code);

        // Hop 2 — the worker's stamp (`scripts/worker.ts`), over a payload that
        // carries the tenant pin the poll route checks.
        const data = withFailureStamp(
            { tenantId: 'tenant-1', locationId: 'loc-1' },
            { code: result.errorCode!, params: result.errorParams },
        );

        // Hop 3 — the poll route publishes it.
        const body = await poll(data);
        expect(body.failedCode).toBe(code);
        expect(body.failedParams).toEqual(params);
    });

    it('control: an UNCODED failure reaches the poll as null — the state this fixes', async () => {
        // Without this, every case above could be passing because the route
        // reports SOME code for any failure. It reports none for an error that
        // did not name itself, which is exactly what a parse refusal was.
        const name = `__spatial-parse-${++seq}` as never;
        executorRegistry.register(name, (async () => {
            throw new Error('File is not valid JSON.');
        }) as never);
        const result = await executorRegistry.execute(name, {} as never);
        expect(result.errorCode).toBeUndefined();
        const body = await poll({ tenantId: 'tenant-1', locationId: 'loc-1' });
        expect(body).toMatchObject({ failedCode: null, failedParams: null });
    });
});
