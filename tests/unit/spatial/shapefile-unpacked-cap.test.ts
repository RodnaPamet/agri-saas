/**
 * The zipped shapefile's UNPACKED cap (#3317).
 *
 * `SPATIAL_UPLOAD_LIMITS.shapefile` bounds what arrives — 5 MB compressed —
 * and nothing bounded what it became. `parseShapefileZip` inflated the archive
 * three times with no size check on any of them: jszip for the `.prj`, jszip
 * again to re-deflate it without the `.prj`, and shpjs through `but-unzip` for
 * every `.shp` / `.dbf` / `.prj` / `.cpg` / `.json` entry. Deflate reaches
 * about 1000:1, and `SPATIAL_PARSE_TIMEOUT_MS` cannot interrupt a synchronous
 * inflate, so a 5 MB upload could become gigabytes inside the worker.
 *
 * Two halves have to be proved separately, and the second is the one that
 * matters: the DECLARED sizes are free to check and an honest bomb is refused
 * on them, but the declared size is the archive's own claim, so a lying one is
 * caught only by counting the bytes as they inflate.
 *
 * Every refusal here is paired with a CONTROL showing the compressed archive is
 * far inside the upload cap — otherwise the test would pass on an archive the
 * existing cap already refused, and prove nothing about this one.
 */
import JSZip from 'jszip';

import { isCodedFailure } from '@/lib/errors/coded-failure';
import {
    CADASTRE_ARCHIVE_UNPACKED_LIMIT,
    SPATIAL_SHAPEFILE_UNPACKED_LIMIT,
    SPATIAL_UPLOAD_LIMITS,
} from '@/lib/spatial/limits';
import { parseShapefileZip } from '@/lib/spatial/parse';

import {
    buildCadastreShapefileZip,
    encodeMultiPolygonShp,
    PRJ_WKT_7801,
} from '../../helpers/shapefile-fixture';
import { withDeclaredSize } from '../../helpers/zip-declared-size';

/** A square in EPSG:7801 projected metres, inside Bulgaria. */
const RING: Array<[number, number]> = [
    [500_000, 4_725_000],
    [500_100, 4_725_000],
    [500_100, 4_725_100],
    [500_000, 4_725_100],
    [500_000, 4_725_000],
];

/** A small cap, so the COUNTED half can be proved without a 64 MB fixture. */
const SMALL_CAP = 64 * 1024;

async function refusal(p: Promise<unknown>): Promise<{ code: string; params?: unknown; message: string }> {
    try {
        await p;
    } catch (err) {
        if (!isCodedFailure(err)) throw err;
        return err as unknown as { code: string; params?: unknown; message: string };
    }
    throw new Error('expected a coded refusal, got none');
}

/**
 * An archive whose `.dbf` genuinely inflates to `bytes`. Zero-filled, so it
 * deflates to almost nothing — which is the whole point: it passes the
 * COMPRESSED cap and is only stopped by the unpacked one.
 */
async function zipWithPaddedDbf(bytes: number, name = 'parcels'): Promise<Buffer> {
    const zip = new JSZip();
    zip.file(`${name}.shp`, encodeMultiPolygonShp([RING]));
    zip.file(`${name}.dbf`, Buffer.alloc(bytes, 0));
    return zip.generateAsync({ type: 'nodebuffer' });
}

describe('a zipped shapefile is bounded by what it UNPACKS to (#3317)', () => {
    it('parses an ordinary archive — with a .prj and without', async () => {
        // The positive control for everything below. A cap that refused these
        // would be indistinguishable from one that works, because every other
        // test here asserts a refusal.
        const withPrj = await buildCadastreShapefileZip({
            features: [{ ring: RING, cadnum: '12345.67.890' }],
            prjWkt: PRJ_WKT_7801,
        });
        const detected = await parseShapefileZip(withPrj);
        expect(detected.srid).toBe(7801);
        expect(detected.parcels).toHaveLength(1);

        const withoutPrj = await buildCadastreShapefileZip({
            features: [{ ring: RING, cadnum: '12345.67.890' }],
        });
        const undetected = await parseShapefileZip(withoutPrj);
        expect(undetected.srid).toBeUndefined();
        expect(undetected.parcels).toHaveLength(1);
    });

    it('refuses an archive whose DECLARED unpacked size is over the cap', async () => {
        const over = SPATIAL_SHAPEFILE_UNPACKED_LIMIT + 1;
        // Forged rather than real: a declared size needs no bytes, so this
        // exercises the PRODUCTION default cap without building 64 MB.
        const honest = await zipWithPaddedDbf(1024);
        const lying = withDeclaredSize(honest, 'parcels.dbf', over);

        // Control: inside the compressed cap by three orders of magnitude, so
        // `assertUploadWithinSize` would have let it through.
        expect(lying.length).toBeLessThan(SPATIAL_UPLOAD_LIMITS.shapefile / 1000);

        const err = await refusal(parseShapefileZip(lying));
        expect(err.code).toBe('SPATIAL_ARCHIVE_UNPACKS_TOO_LARGE');
        const params = err.params as { unpackedBytes: number; limitBytes: number };
        expect(params.limitBytes).toBe(SPATIAL_SHAPEFILE_UNPACKED_LIMIT);
        expect(params.unpackedBytes).toBeGreaterThan(SPATIAL_SHAPEFILE_UNPACKED_LIMIT);
    });

    it('refuses it even when the archive LIES about the size — the bytes are COUNTED as they inflate', async () => {
        // This is the case the declared-size check cannot reach, and the
        // reason the cap is two checks rather than one.
        const honest = await zipWithPaddedDbf(SMALL_CAP * 4);
        const lying = withDeclaredSize(honest, 'parcels.dbf', 512);

        // Control: the forged size is what jszip reads, so the free pre-check
        // passes and only the inflate counter can refuse this.
        const entry = (await JSZip.loadAsync(lying)).files['parcels.dbf'] as unknown as {
            _data: { uncompressedSize: number };
        };
        expect(entry._data.uncompressedSize).toBe(512);

        const err = await refusal(parseShapefileZip(lying, { unpackedCapBytes: SMALL_CAP }));
        expect(err.code).toBe('SPATIAL_ARCHIVE_UNPACKS_TOO_LARGE');
        const params = err.params as { unpackedBytes: number; limitBytes: number };
        expect(params.limitBytes).toBe(SMALL_CAP);
        // The count when the cap was crossed — a lower bound, never the lie.
        expect(params.unpackedBytes).toBeGreaterThan(SMALL_CAP);
        expect(params.unpackedBytes).not.toBe(512);
    });

    it('the cap is a TOTAL, so many medium entries reach it too', async () => {
        // A per-entry cap would admit this: no single entry is over the cap,
        // and together they are four times it.
        const zip = new JSZip();
        zip.file('parcels.shp', encodeMultiPolygonShp([RING]));
        for (const ext of ['dbf', 'cpg', 'prj', 'json']) {
            zip.file(`parcels.${ext}`, Buffer.alloc(Math.floor(SMALL_CAP * 0.9), 0x20));
        }
        const buffer = await zip.generateAsync({ type: 'nodebuffer' });

        const err = await refusal(parseShapefileZip(buffer, { unpackedCapBytes: SMALL_CAP }));
        expect(err.code).toBe('SPATIAL_ARCHIVE_UNPACKS_TOO_LARGE');
    });

    it('an entry that lies BELOW the cap is refused by the archive itself, not by the cap', async () => {
        /*
         * Written after a mutation proof went the other way: a test that
         * expected the cap to catch this got jszip's own
         * `uncompressed data size mismatch` instead.
         *
         * That is the correct outcome and worth recording, because it bounds
         * what the cap has to do. jszip verifies an entry's declared size at
         * the END of the inflate, so a forgery whose entry stays UNDER the cap
         * is caught there — and the bytes were bounded while it happened,
         * which is the only property this cap owes. A forgery that inflates
         * PAST the cap never reaches that check, because the counter abandons
         * the stream first; that is the case above.
         *
         * So the running total's own teeth are on HONESTLY declared entries
         * that are each under the cap and together over it — the case below.
         */
        const honest = await zipWithPaddedDbf(Math.floor(SMALL_CAP * 0.4));
        const lying = withDeclaredSize(honest, 'parcels.dbf', 512);

        await expect(
            parseShapefileZip(lying, { unpackedCapBytes: SMALL_CAP }),
        ).rejects.toThrow(/size mismatch/i);
    });

    it('counts only the entries shpjs would inflate', async () => {
        // An unrelated entry is never inflated by shpjs, so counting it would
        // refuse an archive that costs nothing — a false 413 on a perfectly
        // ordinary export that happens to carry a README or a thumbnail.
        const zip = new JSZip();
        zip.file('parcels.shp', encodeMultiPolygonShp([RING]));
        zip.file('parcels.dbf', Buffer.alloc(256, 0));
        zip.file('thumbnail.png', Buffer.alloc(SMALL_CAP * 4, 0));
        zip.file('readme.txt', Buffer.alloc(SMALL_CAP * 4, 0x20));
        const buffer = await zip.generateAsync({ type: 'nodebuffer' });

        await expect(
            parseShapefileZip(buffer, { unpackedCapBytes: SMALL_CAP }),
        ).resolves.toMatchObject({ parcels: expect.any(Array) });
    });

    it('a __MACOSX sidecar is not counted', async () => {
        // The resource-fork copies a Mac zip adds carry the same extensions,
        // and shpjs skips them by name. Counting them would double the measured
        // size of every archive made on a Mac.
        const zip = new JSZip();
        zip.file('parcels.shp', encodeMultiPolygonShp([RING]));
        zip.file('parcels.dbf', Buffer.alloc(256, 0));
        zip.file('__MACOSX/._parcels.dbf', Buffer.alloc(SMALL_CAP * 4, 0));
        const buffer = await zip.generateAsync({ type: 'nodebuffer' });

        await expect(
            parseShapefileZip(buffer, { unpackedCapBytes: SMALL_CAP }),
        ).resolves.toMatchObject({ parcels: expect.any(Array) });
    });

    it('accepts an archive EXACTLY at the cap', async () => {
        // An off-by-one here costs a farmer an upload that is inside its limit,
        // which is the failure direction a cap must not have.
        const payload = SMALL_CAP - encodeMultiPolygonShp([RING]).length;
        const zip = new JSZip();
        zip.file('parcels.shp', encodeMultiPolygonShp([RING]));
        zip.file('parcels.dbf', Buffer.alloc(payload, 0));
        const buffer = await zip.generateAsync({ type: 'nodebuffer' });

        await expect(
            parseShapefileZip(buffer, { unpackedCapBytes: SMALL_CAP }),
        ).resolves.toMatchObject({ parcels: expect.any(Array) });
    });

    it('the cadastre cap is larger than the upload cap, and both are real bounds', async () => {
        // The two numbers exist because the cadastre jobs parse a whole
        // settlement and select afterwards, so the upload cap — derived from
        // what `assertParcelComplexity` admits — would refuse ordinary input.
        expect(CADASTRE_ARCHIVE_UNPACKED_LIMIT).toBeGreaterThan(SPATIAL_SHAPEFILE_UNPACKED_LIMIT);
        // Neither may be unbounded: an Infinity or a 0 would read as "capped".
        expect(Number.isFinite(SPATIAL_SHAPEFILE_UNPACKED_LIMIT)).toBe(true);
        expect(Number.isFinite(CADASTRE_ARCHIVE_UNPACKED_LIMIT)).toBe(true);
        expect(SPATIAL_SHAPEFILE_UNPACKED_LIMIT).toBeGreaterThan(SPATIAL_UPLOAD_LIMITS.shapefile);

        // And the larger one still refuses: the archive below declares more
        // than it, so "the cadastre path is exempt" is not what this is.
        const honest = await zipWithPaddedDbf(1024);
        const lying = withDeclaredSize(honest, 'parcels.dbf', CADASTRE_ARCHIVE_UNPACKED_LIMIT + 1);
        const err = await refusal(
            parseShapefileZip(lying, { unpackedCapBytes: CADASTRE_ARCHIVE_UNPACKED_LIMIT }),
        );
        expect(err.code).toBe('SPATIAL_ARCHIVE_UNPACKS_TOO_LARGE');
    });
});
