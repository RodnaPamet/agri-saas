/**
 * A KML that needs far more memory than its size is refused, while the process
 * reading it keeps serving its other jobs; a full-size file of real parcels
 * still imports.
 */
import JSZip from 'jszip';

import { SPATIAL_UPLOAD_LIMITS } from '@/lib/spatial/limits';
import { parseSpatialFile } from '@/lib/spatial/parse';

const wrap = (body: string) =>
    `<kml xmlns="http://www.opengis.net/kml/2.2"><Document>${body}</Document></kml>`;

function parcel(i: number): string {
    const ring = Array.from({ length: 20 }, (_, k) => `23.${100000 + k},42.${200000 + i},0`).join(' ');
    const data = Array.from({ length: 8 }, (_, k) => `<SimpleData name="F${k}">${i}</SimpleData>`).join('');
    return `<Placemark><name>${i}</name><ExtendedData><SchemaData schemaUrl="#s">${data}</SchemaData></ExtendedData>`
        + `<Polygon><outerBoundaryIs><LinearRing><coordinates>${ring}</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark>`;
}

async function timed<T>(work: () => Promise<T>): Promise<{ result: T; stall: number; total: number }> {
    const started = performance.now();
    let last = started;
    let stall = 0;
    const timer = setInterval(() => {
        const now = performance.now();
        stall = Math.max(stall, now - last);
        last = now;
    }, 10);
    try {
        const result = await work();
        const total = performance.now() - started;
        await new Promise((r) => setTimeout(r, 30));
        return { result, stall, total };
    } finally {
        clearInterval(timer);
    }
}

const code = (p: Promise<unknown>) => p.then(() => 'imported', (e: { code?: string }) => e.code);

describe('the KML parse is bounded from outside', () => {
    it('refuses a small KMZ holding millions of empty elements, and stays responsive', async () => {
        const zip = new JSZip();
        zip.file('doc.kml', wrap('<a/>'.repeat(2_500_000)));
        const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
        // The control: the archive is tiny, so no size cap applies.
        expect(buffer.length).toBeLessThan(100 * 1024);

        const { result, stall, total } = await timed(() => code(parseSpatialFile({ filename: 'farm.kmz', buffer })));
        expect(result).toBe('SPATIAL_FILE_TOO_COMPLEX');
        // A share, not a number of milliseconds: a busy CI machine paused this whole
        // process for over a second twice in a day. The child leaves about 1% of the
        // time blocked, a parse in this process nearly all of it.
        expect(stall).toBeLessThan(total * 0.75);
    }, 40_000);

    it('control: a KML near the size cap, holding 9,500 real parcels, still imports', async () => {
        const text = wrap(Array.from({ length: 9500 }, (_, i) => parcel(i)).join(''));
        expect(text.length).toBeGreaterThan(SPATIAL_UPLOAD_LIMITS.kml * 0.8);
        expect(text.length).toBeLessThan(SPATIAL_UPLOAD_LIMITS.kml);

        const parsed = await parseSpatialFile({ filename: 'farm.kml', buffer: Buffer.from(text) });
        expect(parsed.parcels).toHaveLength(9500);
        expect(parsed.parcels[9499].name).toBe('9499');
        expect(parsed.parcels[9499].properties.F7).toBe('9499');
    }, 60_000);

    it('counts features with no polygon as skipped, in the same number as before', async () => {
        const point = '<Placemark><Point><coordinates>1,1</coordinates></Point></Placemark>';
        const parsed = await parseSpatialFile({
            filename: 'farm.kml',
            buffer: Buffer.from(wrap(point + parcel(1) + point)),
        });
        expect(parsed.parcels).toHaveLength(1);
        expect(parsed.skipped).toBe(2);
    });
});
