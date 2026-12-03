/**
 * The spatial parser reads KMZ, and every refusal it makes NAMES ITSELF (#3309).
 *
 * Two defects, one file:
 *
 *   1. A `.kmz` is a ZIP. It was decoded as UTF-8 text and handed to the XML
 *      parser, so every KMZ upload failed.
 *   2. The parser's refusals carried no code. The upload job's first step is
 *      the parse, so the commonest failure a farmer met reached the poll as
 *      `failedCode: null` — which the phone can only render as "server error".
 *
 * The codes asserted here are the contract the phone is being built against:
 * `SPATIAL_FILE_UNREADABLE`, `SPATIAL_KMZ_NO_KML`, `SPATIAL_NO_POLYGONS` and
 * `SPATIAL_COORDINATES_OUT_OF_RANGE`. Every case asserts the code through
 * `isCodedFailure` — the brand the job registry lifts a code by — not merely
 * the class, because a refusal the registry cannot lift is a refusal the phone
 * never sees.
 */
import JSZip from 'jszip';

import { isCodedFailure } from '@/lib/errors/coded-failure';
import { SPATIAL_UPLOAD_LIMITS } from '@/lib/spatial/limits';
import { parseKmz, parseSpatialFile } from '@/lib/spatial/parse';
import { buildPolygonShapefileZip } from '../../helpers/shapefile-fixture';

const KML_CAP = SPATIAL_UPLOAD_LIMITS.kml;

/** A one-placemark KML whose polygon is the unit square, named `name`. */
function kml(name: string, padding = ''): string {
    return (
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<kml xmlns="http://www.opengis.net/kml/2.2"><Document>' +
        padding +
        `<Placemark><name>${name}</name><Polygon><outerBoundaryIs><LinearRing>` +
        '<coordinates>0,0 0,1 1,1 1,0 0,0</coordinates>' +
        '</LinearRing></outerBoundaryIs></Polygon></Placemark>' +
        '</Document></kml>'
    );
}

/** A KML of EXACTLY `bytes` bytes, padded with an XML comment. */
function kmlOfSize(bytes: number): string {
    const bare = kml('Padded', '<!---->');
    return kml('Padded', `<!--${' '.repeat(bytes - Buffer.byteLength(bare))}-->`);
}

async function kmz(entries: Record<string, string | Buffer>): Promise<Buffer> {
    const zip = new JSZip();
    for (const [name, content] of Object.entries(entries)) zip.file(name, content);
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/** The thrown value, so its code and params can be asserted together. */
async function refusal(promise: Promise<unknown>): Promise<{ code: string; params?: unknown; message: string; cause?: unknown; statusCode?: number }> {
    const err = await promise.then(
        () => {
            throw new Error('expected a refusal, and the parse succeeded');
        },
        (e: unknown) => e,
    );
    // The brand the job registry lifts the code by. An error that fails this
    // reaches the poll as `failedCode: null`, whatever else it carries.
    expect(isCodedFailure(err)).toBe(true);
    return err as { code: string; params?: unknown; message: string; cause?: unknown; statusCode?: number };
}

const parse = (filename: string, buffer: Buffer) => parseSpatialFile({ filename, buffer });

describe('KMZ — unzipped and read as KML (#3309)', () => {
    it('reads doc.kml out of the archive', async () => {
        const result = await parse('farm.kmz', await kmz({ 'doc.kml': kml('Field A') }));
        expect(result.format).toBe('kml');
        expect(result.parcels.map((p) => p.name)).toEqual(['Field A']);
        expect(result.bounds).toEqual([0, 0, 1, 1]);
    });

    it('prefers doc.kml to a .kml that comes before it in the archive', async () => {
        const buffer = await kmz({ 'other.kml': kml('Other'), 'doc.kml': kml('Doc') });
        // Control: the archive really does hold `other.kml` FIRST, so the
        // assertion below is about the name rule and not about order.
        expect(Object.keys((await JSZip.loadAsync(buffer)).files)).toEqual(['other.kml', 'doc.kml']);
        expect((await parse('farm.kmz', buffer)).parcels.map((p) => p.name)).toEqual(['Doc']);
    });

    it('without a doc.kml, reads the first .kml entry in archive order', async () => {
        const buffer = await kmz({ 'layers/parcels.kml': kml('First'), 'zz.kml': kml('Second') });
        expect((await parse('farm.kmz', buffer)).parcels.map((p) => p.name)).toEqual(['First']);
    });

    it('passes over the macOS metadata a Mac-zipped archive carries', async () => {
        // `__MACOSX/._doc.kml` ends in `.kml` and is a resource fork, not KML.
        // Picked up, it would refuse a good archive as unreadable.
        const buffer = await kmz({
            '__MACOSX/._doc.kml': Buffer.from([0x00, 0x05, 0x16, 0x07, 0xff, 0xfe]),
            'fields/._parcels.kml': Buffer.from([0x00, 0x05, 0x16, 0x07]),
            'fields/parcels.kml': kml('Real'),
        });
        expect((await parse('farm.kmz', buffer)).parcels.map((p) => p.name)).toEqual(['Real']);
    });

    it('is told apart from KML by its bytes, not its name — both ways', async () => {
        // A KMZ saved as `.kml`, and plain KML saved as `.kmz`. Trusting the
        // extension would refuse both as unreadable.
        const zipped = await parse('mislabelled.kml', await kmz({ 'doc.kml': kml('Zipped') }));
        expect(zipped.parcels.map((p) => p.name)).toEqual(['Zipped']);
        const plain = await parse('mislabelled.kmz', Buffer.from(kml('Plain')));
        expect(plain.parcels.map((p) => p.name)).toEqual(['Plain']);
    });

    it('refuses an archive with no .kml as SPATIAL_KMZ_NO_KML', async () => {
        const err = await refusal(parse('farm.kmz', await kmz({ 'images/icon.png': Buffer.from([1, 2, 3]) })));
        expect(err.code).toBe('SPATIAL_KMZ_NO_KML');
        expect(err.params).toBeUndefined();
    });

    it('an EMPTY archive is a KMZ with no KML, not an unreadable file', async () => {
        const empty = await new JSZip().generateAsync({ type: 'nodebuffer' });
        // Control: an empty archive is the end-of-directory record alone —
        // the `PK\x05\x06` signature, which the sniff must still call a ZIP.
        expect([...empty.subarray(0, 4)]).toEqual([0x50, 0x4b, 0x05, 0x06]);
        expect((await refusal(parse('farm.kmz', empty))).code).toBe('SPATIAL_KMZ_NO_KML');
    });

    it('a damaged archive is SPATIAL_FILE_UNREADABLE, with the library error kept as the cause', async () => {
        const damaged = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(200, 0x7a)]);
        const err = await refusal(parse('farm.kmz', damaged));
        expect(err.code).toBe('SPATIAL_FILE_UNREADABLE');
        expect(err.params).toEqual({ format: 'kml' });
        expect(err.cause).toBeInstanceOf(Error);
    });

    it('a KMZ whose KML is not XML is SPATIAL_FILE_UNREADABLE', async () => {
        const err = await refusal(parse('farm.kmz', await kmz({ 'doc.kml': 'this is not xml' })));
        expect(err.code).toBe('SPATIAL_FILE_UNREADABLE');
        expect(err.params).toEqual({ format: 'kml' });
    });

    it('accepts a KML that is EXACTLY the cap once unpacked', async () => {
        const atCap = kmlOfSize(KML_CAP);
        expect(Buffer.byteLength(atCap)).toBe(KML_CAP);
        const result = await parse('farm.kmz', await kmz({ 'doc.kml': atCap }));
        expect(result.parcels.map((p) => p.name)).toEqual(['Padded']);
    });

    it('refuses a KML one byte over the cap, by the size the archive declares', async () => {
        const buffer = await kmz({ 'doc.kml': kmlOfSize(KML_CAP + 1) });
        // Control: it compresses to almost nothing, so the UPLOAD cap would
        // never have caught it. This is the case the unpacked cap exists for.
        expect(buffer.length).toBeLessThan(KML_CAP / 100);
        const err = await refusal(parse('farm.kmz', buffer));
        expect(err.code).toBe('SPATIAL_UPLOAD_TOO_LARGE');
        expect(err.params).toEqual({ sizeBytes: KML_CAP + 1, limitBytes: KML_CAP, format: 'kml' });
    });

    it('refuses it even when the archive LIES about the size — the bytes are counted as they inflate', async () => {
        // A zip bomb states a small size and inflates to a large one. jszip
        // notices the mismatch only AFTER inflating every byte, so the declared
        // size cannot be the only check.
        const honest = await kmz({ 'doc.kml': kmlOfSize(KML_CAP + 1024 * 1024) });
        const lying = withDeclaredSize(honest, 'doc.kml', 4096);

        // Control: the forged size is what jszip reads, so the free pre-check
        // passes and only the inflate counter can refuse it.
        const entry = (await JSZip.loadAsync(lying)).files['doc.kml'] as unknown as {
            _data: { uncompressedSize: number };
        };
        expect(entry._data.uncompressedSize).toBe(4096);

        const err = await refusal(parseKmz(lying));
        expect(err.code).toBe('SPATIAL_UPLOAD_TOO_LARGE');
        const params = err.params as { sizeBytes: number; limitBytes: number };
        // The count when the cap was crossed — a lower bound, never the lie.
        expect(params.limitBytes).toBe(KML_CAP);
        expect(params.sizeBytes).toBeGreaterThan(KML_CAP);
    });
});

/**
 * Rewrite the uncompressed size the central directory records for `name`.
 *
 * Only the central directory: that is where jszip reads it, so this is the
 * smallest forgery that reproduces a lying archive. The local header is left
 * alone, which jszip does not consult for the size.
 */
function withDeclaredSize(zipBytes: Buffer, name: string, size: number): Buffer {
    const out = Buffer.from(zipBytes);
    const CENTRAL_FILE_HEADER = 0x02014b50;
    for (let i = 0; i + 46 <= out.length; i++) {
        if (out.readUInt32LE(i) !== CENTRAL_FILE_HEADER) continue;
        const nameLength = out.readUInt16LE(i + 28);
        if (out.subarray(i + 46, i + 46 + nameLength).toString('utf8') !== name) continue;
        out.writeUInt32LE(size, i + 24);
        return out;
    }
    throw new Error(`no central directory entry named ${name}`);
}

describe('every parse refusal carries a code (#3309)', () => {
    it('GeoJSON that is not JSON → SPATIAL_FILE_UNREADABLE, and the message does not quote the file', async () => {
        // A person's name where a value belongs — the kind of text an
        // attribute table holds.
        const text = '{"type": "Feature", "properties": {"owner": Иван Петров}}';
        const err = await refusal(parse('fields.geojson', Buffer.from(text)));
        expect(err.code).toBe('SPATIAL_FILE_UNREADABLE');
        expect(err.params).toEqual({ format: 'geojson' });
        // Node's JSON.parse error QUOTES a window of the text it choked on, for
        // this shape of error — measured: `Unexpected token 'И', ..."{"owner":
        // Иван Петро"... is not valid JSON`. That stays on the cause; the
        // message is what reaches a client, as `failedReason`.
        expect(err.cause).toBeInstanceOf(SyntaxError);
        expect(String((err.cause as Error).message)).toContain('Иван');
        expect(err.message).not.toContain('Иван');
    });

    it('KML that is not XML → SPATIAL_FILE_UNREADABLE', async () => {
        const err = await refusal(parse('fields.kml', Buffer.from('hello, not xml')));
        expect(err.code).toBe('SPATIAL_FILE_UNREADABLE');
        expect(err.params).toEqual({ format: 'kml' });
    });

    it('a .zip that is not a ZIP → SPATIAL_FILE_UNREADABLE', async () => {
        const err = await refusal(parse('fields.zip', Buffer.from('definitely not a zip archive')));
        expect(err.code).toBe('SPATIAL_FILE_UNREADABLE');
        expect(err.params).toEqual({ format: 'shapefile' });
    });

    it('a ZIP holding no .shp → SPATIAL_FILE_UNREADABLE (there is no separate "incomplete shapefile" code)', async () => {
        // shpjs throws "no layers founds" for it. parse.ts never told this case
        // apart before #3309, so it is not given a code of its own here.
        const zip = new JSZip();
        zip.file('readme.txt', 'parcels are in the other email');
        const err = await refusal(parse('fields.zip', await zip.generateAsync({ type: 'nodebuffer' })));
        expect(err.code).toBe('SPATIAL_FILE_UNREADABLE');
        expect(err.params).toEqual({ format: 'shapefile' });
    });

    it('a shapefile with no .dbf still imports — which is why a missing .dbf is not a refusal', async () => {
        // `buildPolygonShapefileZip` writes the .shp alone. shpjs reads it with
        // empty attributes, and has never needed the .shx at all.
        const buffer = await buildPolygonShapefileZip({
            ring: [[23, 42], [23.01, 42], [23.01, 42.01], [23, 42.01], [23, 42]],
        });
        const names = Object.keys((await JSZip.loadAsync(buffer)).files);
        expect(names).toEqual(['parcel.shp']);
        const result = await parse('fields.zip', buffer);
        expect(result.parcels).toHaveLength(1);
    });

    it.each([
        ['a GeometryCollection with no geometries', { type: 'GeometryCollection' }],
        ['a Polygon over null', { type: 'Polygon', coordinates: null }],
        ['a Polygon over a bare number', { type: 'Polygon', coordinates: 7 }],
        ['a ring of bare numbers', { type: 'Polygon', coordinates: [[1, 2, 3, 4]] }],
    ])('GeoJSON shaped wrong — %s — is SPATIAL_FILE_UNREADABLE, not a TypeError', async (_label, geometry) => {
        // Each of these used to get past the parse and throw a bare TypeError
        // in the bounds or the vertex count — no code, "server error".
        const doc = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry }] };
        const err = await refusal(parse('fields.geojson', Buffer.from(JSON.stringify(doc))));
        expect(err.code).toBe('SPATIAL_FILE_UNREADABLE');
        expect(err.params).toEqual({ format: 'geojson' });
    });

    it('a FeatureCollection whose features is not a list is SPATIAL_FILE_UNREADABLE', async () => {
        const doc = { type: 'FeatureCollection', features: 'all of them' };
        expect((await refusal(parse('fields.geojson', Buffer.from(JSON.stringify(doc))))).code).toBe(
            'SPATIAL_FILE_UNREADABLE',
        );
    });

    it('a file that reads but holds only points and lines → SPATIAL_NO_POLYGONS, with the count passed over', async () => {
        const doc = {
            type: 'FeatureCollection',
            features: [
                { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [23, 42] } },
                { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[23, 42], [24, 43]] } },
            ],
        };
        const err = await refusal(parse('fields.geojson', Buffer.from(JSON.stringify(doc))));
        expect(err.code).toBe('SPATIAL_NO_POLYGONS');
        expect(err.params).toEqual({ skipped: 2 });
    });

    it.each([
        ['a FeatureCollection with no features', 'fields.geojson', JSON.stringify({ type: 'FeatureCollection', features: [] })],
        ['a KML with no placemarks', 'fields.kml', '<kml><Document/></kml>'],
        ['a namespaced KML with no placemarks', 'fields.kml', '<kml xmlns="http://www.opengis.net/kml/2.2"><Document/></kml>'],
    ])('real GeoJSON/KML holding nothing — %s — is SPATIAL_NO_POLYGONS with skipped 0', async (_label, filename, text) => {
        const err = await refusal(parse(filename, Buffer.from(text)));
        expect(err.code).toBe('SPATIAL_NO_POLYGONS');
        expect(err.params).toEqual({ skipped: 0 });
    });

    it('coordinates that are neither degrees nor Bulgarian metres → SPATIAL_COORDINATES_OUT_OF_RANGE', async () => {
        const ring = [[7_000_000, 8_000_000], [7_000_100, 8_000_000], [7_000_100, 8_000_100], [7_000_000, 8_000_000]];
        const doc = { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] } };
        const err = await refusal(parse('fields.geojson', Buffer.from(JSON.stringify(doc))));
        expect(err.code).toBe('SPATIAL_COORDINATES_OUT_OF_RANGE');
        expect(err.params).toBeUndefined();
    });

    it('an unsupported format answers the route’s own UNSUPPORTED_FILE_TYPE, extensions as a param', async () => {
        const err = await refusal(parseSpatialFile({ filename: 'notes.txt', buffer: Buffer.from('x'), mimeType: 'text/plain' }));
        expect(err.code).toBe('UNSUPPORTED_FILE_TYPE');
        expect(err.params).toEqual({ allowed: '.zip .kml .kmz .geojson .json' });
    });
});

/**
 * Valid JSON that is not GeoJSON, and valid XML that is not KML, are files we
 * could not read, not files holding nothing (#3309 review).
 *
 * Each of these parses without error, so before the check each one was
 * `SPATIAL_NO_POLYGONS {skipped: 0}`: "your file has no polygons". For the Esri
 * export that was simply false. It holds a polygon, in a shape we do not read.
 * The spec gives the two codes different remedies (re-export the file, against
 * a file read whole that has no polygons in it), and a client says whichever one
 * the code names.
 */
describe('a file in the wrong format is unreadable, not empty (#3309)', () => {
    /** An ArcGIS REST `f=json` export holding one polygon ring. */
    const ESRI_JSON = {
        displayFieldName: 'NAME',
        geometryType: 'esriGeometryPolygon',
        spatialReference: { wkid: 4326, latestWkid: 4326 },
        fields: [{ name: 'NAME', type: 'esriFieldTypeString', alias: 'NAME', length: 50 }],
        features: [
            {
                attributes: { NAME: 'Нива 1' },
                geometry: { rings: [[[23, 42], [23, 42.01], [23.01, 42.01], [23.01, 42], [23, 42]]] },
            },
        ],
    };
    const TOPOJSON = {
        type: 'Topology',
        objects: { fields: { type: 'GeometryCollection', geometries: [{ type: 'Polygon', arcs: [[0]] }] } },
        arcs: [[[23, 42], [0, 1], [1, 0], [0, -1], [-1, 0]]],
    };
    const GPX =
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<gpx version="1.1" creator="tracker" xmlns="http://www.topografix.com/GPX/1/1">' +
        '<trk><name>Обиколка</name><trkseg><trkpt lat="42" lon="23"/><trkpt lat="42.01" lon="23.01"/></trkseg></trk>' +
        '</gpx>';
    /** The shape of Google Drive's "can't scan this file for viruses" page: well-formed, so it parses. */
    const DRIVE_WARNING =
        '<!DOCTYPE html><html><head><title>Google Drive - Virus scan warning</title></head>' +
        '<body><form id="download-form" action="https://drive.usercontent.google.com/download" method="get">' +
        '<input type="submit" value="Download anyway"/></form></body></html>';

    it.each([
        ['an Esri JSON export holding a polygon', 'parcels.json', JSON.stringify(ESRI_JSON)],
        ['a TopoJSON topology', 'parcels.json', JSON.stringify(TOPOJSON)],
        ['JSON with no GeoJSON anywhere', 'fields.geojson', JSON.stringify({ hello: 'world' })],
        ['a JSON array of things that are not GeoJSON', 'fields.geojson', JSON.stringify([{ hello: 'world' }])],
        ['an empty JSON array', 'fields.geojson', '[]'],
        ['JSON null', 'fields.geojson', 'null'],
        ['a JSON string', 'fields.geojson', '"parcels"'],
    ])('%s → SPATIAL_FILE_UNREADABLE (geojson)', async (_label, filename, text) => {
        const err = await refusal(parse(filename, Buffer.from(text)));
        expect(err.code).toBe('SPATIAL_FILE_UNREADABLE');
        expect(err.params).toEqual({ format: 'geojson' });
    });

    it.each([
        ['a GPX saved as .kml', 'track.kml', GPX],
        ['a well-formed HTML page', 'fields.kml', '<html><body>sign in to download</body></html>'],
        ['the Drive virus-scan warning page', 'fields.kml', DRIVE_WARNING],
    ])('%s → SPATIAL_FILE_UNREADABLE (kml)', async (_label, filename, text) => {
        const err = await refusal(parse(filename, Buffer.from(text)));
        expect(err.code).toBe('SPATIAL_FILE_UNREADABLE');
        expect(err.params).toEqual({ format: 'kml' });
    });

    it('control: the same page NOT well-formed was already unreadable, so the code no longer depends on the markup', async () => {
        const sloppy = '<html><body><p>sign in to download<br></body></html>';
        expect((await refusal(parse('fields.kml', Buffer.from(sloppy)))).code).toBe('SPATIAL_FILE_UNREADABLE');
    });

    it('a KMZ whose doc.kml is an HTML page → SPATIAL_FILE_UNREADABLE', async () => {
        const err = await refusal(parse('farm.kmz', await kmz({ 'doc.kml': DRIVE_WARNING })));
        expect(err.code).toBe('SPATIAL_FILE_UNREADABLE');
        expect(err.params).toEqual({ format: 'kml' });
    });

    it('a GPX of waypoints only is unreadable too — the GPX check is not a points-and-lines check', async () => {
        const waypoints =
            '<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><wpt lat="42" lon="23"><name>A</name></wpt></gpx>';
        expect((await refusal(parse('points.kml', Buffer.from(waypoints)))).code).toBe('SPATIAL_FILE_UNREADABLE');
    });

    // What did import before the check must still import: each of these
    // carries a polygon in a shape the readers already understood.
    it('control: a KML fragment with no <kml> wrapper, which togeojson reads, still imports', async () => {
        const polygon =
            '<Placemark><name>Fragment</name><Polygon><outerBoundaryIs><LinearRing>' +
            '<coordinates>0,0 0,1 1,1 1,0 0,0</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark>';
        expect((await parse('fields.kml', Buffer.from(`<Document>${polygon}</Document>`))).parcels.map((p) => p.name)).toEqual(['Fragment']);
        expect((await parse('fields.kml', Buffer.from(polygon))).parcels.map((p) => p.name)).toEqual(['Fragment']);
    });

    it('control: a top-level array holding GeoJSON still imports, even beside things that are not', async () => {
        const fc = {
            type: 'FeatureCollection',
            features: [{ type: 'Feature', properties: { name: 'In array' }, geometry: { type: 'Polygon', coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]] } }],
        };
        expect((await parse('fields.geojson', Buffer.from(JSON.stringify([fc])))).parcels.map((p) => p.name)).toEqual(['In array']);
        expect((await parse('fields.geojson', Buffer.from(JSON.stringify([{ note: 'x' }, fc])))).parcels.map((p) => p.name)).toEqual(['In array']);
    });

    it('control: a bare GeoJSON geometry still imports', async () => {
        const polygon = { type: 'Polygon', coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]] };
        expect((await parse('fields.geojson', Buffer.from(JSON.stringify(polygon)))).parcels).toHaveLength(1);
    });
});

describe('a byte-order mark is not a reason to call a file unreadable (#3309)', () => {
    // EF BB BF — UTF-8's byte-order mark, which some Windows tools write.
    // Measured before the fix: JSON.parse throws on it, and xmldom calls an XML
    // declaration after it fatal. Now that both of those become
    // SPATIAL_FILE_UNREADABLE, leaving the mark in would send a farmer to
    // re-export a file that was never wrong.
    const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

    it('reads a GeoJSON that starts with one', async () => {
        const doc = { type: 'Feature', properties: { name: 'BOM' }, geometry: { type: 'Polygon', coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]] } };
        const result = await parse('fields.geojson', Buffer.concat([BOM, Buffer.from(JSON.stringify(doc))]));
        expect(result.parcels.map((p) => p.name)).toEqual(['BOM']);
    });

    it('reads a KML — and a KMZ’s KML — that starts with one', async () => {
        const text = Buffer.concat([BOM, Buffer.from(kml('BOM'))]);
        expect((await parse('fields.kml', text)).parcels.map((p) => p.name)).toEqual(['BOM']);
        const zipped = await kmz({ 'doc.kml': text });
        expect((await parse('fields.kmz', zipped)).parcels.map((p) => p.name)).toEqual(['BOM']);
    });
});

describe('a parser that fails to LOAD is a server fault, not the farmer’s file (#3309)', () => {
    // The poll contract says a server fault carries NO code, so the client
    // shows its own "something went wrong". The catch-all that turns a
    // library's refusal into SPATIAL_FILE_UNREADABLE must not swallow this.
    afterEach(() => {
        jest.dontMock('shpjs');
        jest.resetModules();
    });

    it('control: with shpjs loading, a bad .zip IS the coded refusal', async () => {
        const err = await refusal(parse('fields.zip', Buffer.from('not a zip')));
        expect(err.code).toBe('SPATIAL_FILE_UNREADABLE');
    });

    it('with shpjs failing to load, the same upload is NOT coded', async () => {
        jest.resetModules();
        jest.doMock('shpjs', () => {
            throw new Error('Cannot find module shpjs');
        });
        const { parseSpatialFile: isolated } = await import('@/lib/spatial/parse');
        const { isCodedFailure: isCoded } = await import('@/lib/errors/coded-failure');
        const err = await isolated({ filename: 'fields.zip', buffer: Buffer.from('not a zip') }).then(
            () => null,
            (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toContain('Cannot find module shpjs');
        expect(isCoded(err)).toBe(false);
    });
});
