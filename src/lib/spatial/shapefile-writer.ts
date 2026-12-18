/**
 * An ESRI shapefile writer (#3540, roadmap step 7): `.shp`, `.shx` and a
 * dBASE III `.dbf`, for the pack a farmer uploads to ДФЗ's СЕУ (polygons) and
 * the one a tractor's guidance terminal reads from USB (polygons + polylines).
 *
 * Written for the files СЕУ itself exports, read from a real one (owner,
 * 2026-12-18; structure on #3540): Polygon (type 5), WGS84 lon/lat, dBASE III
 * (0x03) with language driver 0, UTF-8 text with a `.cpg` saying so. Nothing
 * here repairs geometry: rings arrive already validated and oriented
 * (outer clockwise, holes counter-clockwise — ESRI's rule, which PostGIS's
 * `ST_ForcePolygonCW` produces).
 */

export interface DbfField {
    /** ASCII, at most 10 characters. */
    name: string;
    type: 'C' | 'N';
    length: number;
    decimals?: number;
}

export type DbfValue = string | number | null;

export interface PolygonRecord {
    /** Rings of `[lon, lat]`, closed; the first is the outer ring. */
    rings: Array<Array<[number, number]>>;
    attributes: Record<string, DbfValue>;
}

export interface LineRecord {
    /** Paths of `[lon, lat]`, each of 2 or more points. */
    paths: Array<Array<[number, number]>>;
    attributes: Record<string, DbfValue>;
}

export interface ShapefileBuffers {
    shp: Buffer;
    shx: Buffer;
    dbf: Buffer;
}

/** The WGS84 projection text СЕУ's own export carries, byte for byte. */
export const WGS84_PRJ =
    'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],'
    + 'PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]';

function bbox(points: Array<[number, number]>): [number, number, number, number] {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of points) {
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
    }
    return [x0, y0, x1, y1];
}

/** Shape types written here: 5 Polygon, 3 PolyLine — the same record layout. */
type ShapeType = 3 | 5;

function writeShpShx(shapeType: ShapeType, partsOf: Array<Array<Array<[number, number]>>>): { shp: Buffer; shx: Buffer } {
    const contents = partsOf.map((parts) => {
        const points = parts.flat();
        const c = Buffer.alloc(44 + 4 * parts.length + 16 * points.length);
        c.writeInt32LE(shapeType, 0);
        bbox(points).forEach((v, k) => c.writeDoubleLE(v, 4 + 8 * k));
        c.writeInt32LE(parts.length, 36);
        c.writeInt32LE(points.length, 40);
        let start = 0;
        parts.forEach((part, k) => {
            c.writeInt32LE(start, 44 + 4 * k);
            start += part.length;
        });
        let o = 44 + 4 * parts.length;
        for (const [x, y] of points) {
            c.writeDoubleLE(x, o);
            c.writeDoubleLE(y, o + 8);
            o += 16;
        }
        return c;
    });

    const all = partsOf.flatMap((parts) => parts.flat());
    const header = (lengthWords: number) => {
        const h = Buffer.alloc(100);
        h.writeInt32BE(9994, 0);
        h.writeInt32BE(lengthWords, 24);
        h.writeInt32LE(1000, 28);
        h.writeInt32LE(shapeType, 32);
        (all.length ? bbox(all) : [0, 0, 0, 0]).forEach((v, k) => h.writeDoubleLE(v, 36 + 8 * k));
        return h;
    };

    const shpParts: Buffer[] = [];
    const shxParts: Buffer[] = [];
    let offsetWords = 50;
    contents.forEach((c, i) => {
        const rh = Buffer.alloc(8);
        rh.writeInt32BE(i + 1, 0);
        rh.writeInt32BE(c.length / 2, 4);
        shpParts.push(rh, c);
        const ix = Buffer.alloc(8);
        ix.writeInt32BE(offsetWords, 0);
        ix.writeInt32BE(c.length / 2, 4);
        shxParts.push(ix);
        offsetWords += 4 + c.length / 2;
    });
    return {
        shp: Buffer.concat([header(offsetWords), ...shpParts]),
        shx: Buffer.concat([header(50 + 4 * partsOf.length), ...shxParts]),
    };
}

/** UTF-8 bytes of `s`, cut to `max` bytes without splitting a character. */
function utf8Within(s: string, max: number): Buffer {
    const b = Buffer.from(s, 'utf8');
    if (b.length <= max) return b;
    let end = max;
    // Step back over continuation bytes (10xxxxxx) to a character boundary.
    while (end > 0 && (b[end]! & 0xc0) === 0x80) end--;
    return b.subarray(0, end);
}

function writeDbf(fields: DbfField[], records: Array<{ attributes: Record<string, DbfValue> }>, now: Date): Buffer {
    for (const f of fields) {
        if (!/^[A-Za-z0-9_]{1,10}$/.test(f.name)) throw new Error(`shapefile: field name «${f.name}» must be 1–10 ASCII letters, digits or _`);
    }
    const headerLength = 32 + 32 * fields.length + 1;
    const recordLength = 1 + fields.reduce((s, f) => s + f.length, 0);
    const head = Buffer.alloc(headerLength);
    head.writeUInt8(0x03, 0);
    head.writeUInt8(now.getUTCFullYear() - 1900, 1);
    head.writeUInt8(now.getUTCMonth() + 1, 2);
    head.writeUInt8(now.getUTCDate(), 3);
    head.writeUInt32LE(records.length, 4);
    head.writeUInt16LE(headerLength, 8);
    head.writeUInt16LE(recordLength, 10);
    fields.forEach((f, i) => {
        const at = 32 + 32 * i;
        head.write(f.name, at, 'ascii');
        head.write(f.type, at + 11, 'ascii');
        head.writeUInt8(f.length, at + 16);
        head.writeUInt8(f.decimals ?? 0, at + 17);
    });
    head.writeUInt8(0x0d, headerLength - 1);

    const rows = records.map((rec) => {
        const row = Buffer.alloc(recordLength, 0x20);
        let at = 1;
        for (const f of fields) {
            const v = rec.attributes[f.name] ?? null;
            if (v !== null && v !== '') {
                if (f.type === 'N') {
                    const n = Number(v);
                    if (!Number.isFinite(n)) throw new Error(`shapefile: «${f.name}» is not a number`);
                    const text = n.toFixed(f.decimals ?? 0);
                    if (text.length > f.length) throw new Error(`shapefile: «${f.name}» = ${text} is wider than ${f.length}`);
                    row.write(text.padStart(f.length, ' '), at, 'ascii');
                } else {
                    utf8Within(String(v), f.length).copy(row, at);
                }
            }
            at += f.length;
        }
        return row;
    });
    return Buffer.concat([head, ...rows, Buffer.from([0x1a])]);
}

export function writePolygonShapefile(fields: DbfField[], records: PolygonRecord[], now: Date = new Date()): ShapefileBuffers {
    for (const r of records) {
        if (r.rings.length === 0) throw new Error('shapefile: a polygon needs a ring');
        for (const ring of r.rings) {
            const a = ring[0]!;
            const z = ring[ring.length - 1]!;
            if (ring.length < 4 || a[0] !== z[0] || a[1] !== z[1]) throw new Error('shapefile: a ring must be closed and have 4 or more points');
        }
    }
    return { ...writeShpShx(5, records.map((r) => r.rings)), dbf: writeDbf(fields, records, now) };
}

/** PolyLine (type 3): AB lines and other guidance lines for a terminal. */
export function writeLineShapefile(fields: DbfField[], records: LineRecord[], now: Date = new Date()): ShapefileBuffers {
    for (const r of records) {
        if (r.paths.length === 0 || r.paths.some((p) => p.length < 2)) throw new Error('shapefile: a line needs a path of 2 or more points');
    }
    return { ...writeShpShx(3, records.map((r) => r.paths)), dbf: writeDbf(fields, records, now) };
}
