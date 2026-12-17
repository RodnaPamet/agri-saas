/**
 * Writes a minimal zipped POLYGON shapefile for tests (#3525): `.shp`, `.dbf`
 * with one `NAME` field, and optionally a `.prj`. Just enough of the format
 * for shpjs to read back — no `.shx`, no Z/M.
 *
 * The `.dbf` text is written in WINDOWS-1251 on purpose and NO `.cpg` is
 * written, because that is the shape of МОСВ's real file: the loader has to
 * supply the code page itself or the names come back as mojibake.
 */
import JSZip from 'jszip';

/** Ring: closed list of [x, y]. Polygon: outer ring then holes. */
export type TinyPolygon = Array<Array<[number, number]>>;

export interface TinyFeature {
    name: string;
    /** Each entry is one polygon; several make a multipolygon record. */
    polygons: TinyPolygon[];
}

export const UTM35N_PRJ =
    'PROJCS["WGS_1984_UTM_Zone_35N",GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],'
    + 'PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],'
    + 'PARAMETER["False_Easting",500000.0],PARAMETER["False_Northing",0.0],PARAMETER["Central_Meridian",27.0],'
    + 'PARAMETER["Scale_Factor",0.9996],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]';

/** Windows-1251 for ASCII and the basic Cyrillic block — all a zone name needs. */
function cp1251(text: string): Buffer {
    const out: number[] = [];
    for (const ch of text) {
        const c = ch.codePointAt(0)!;
        if (c < 0x80) out.push(c);
        else if (c >= 0x410 && c <= 0x44f) out.push(c - 0x410 + 0xc0);
        else throw new Error(`tiny-shapefile: no cp1251 byte for ${ch}`);
    }
    return Buffer.from(out);
}

function bbox(points: Array<[number, number]>): [number, number, number, number] {
    const xs = points.map((p) => p[0]);
    const ys = points.map((p) => p[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

function shp(features: TinyFeature[]): Buffer {
    const records: Buffer[] = [];
    const all: Array<[number, number]> = [];
    features.forEach((f, i) => {
        // Shapefile polygons: outer rings CLOCKWISE, holes counter-clockwise.
        // Callers pass rings already wound; the writer does not reorder them.
        const rings = f.polygons.flat();
        const points = rings.flat();
        all.push(...points);
        const content = Buffer.alloc(44 + 4 * rings.length + 16 * points.length);
        content.writeInt32LE(5, 0);
        bbox(points).forEach((v, k) => content.writeDoubleLE(v, 4 + 8 * k));
        content.writeInt32LE(rings.length, 36);
        content.writeInt32LE(points.length, 40);
        let start = 0;
        rings.forEach((ring, k) => {
            content.writeInt32LE(start, 44 + 4 * k);
            start += ring.length;
        });
        let off = 44 + 4 * rings.length;
        for (const [x, y] of points) {
            content.writeDoubleLE(x, off);
            content.writeDoubleLE(y, off + 8);
            off += 16;
        }
        const header = Buffer.alloc(8);
        header.writeInt32BE(i + 1, 0);
        header.writeInt32BE(content.length / 2, 4);
        records.push(header, content);
    });
    const body = Buffer.concat(records);
    const head = Buffer.alloc(100);
    head.writeInt32BE(9994, 0);
    head.writeInt32BE((100 + body.length) / 2, 24);
    head.writeInt32LE(1000, 28);
    head.writeInt32LE(5, 32);
    bbox(all).forEach((v, k) => head.writeDoubleLE(v, 36 + 8 * k));
    return Buffer.concat([head, body]);
}

function dbf(features: TinyFeature[]): Buffer {
    const width = 50;
    const header = Buffer.alloc(32 + 32 + 1);
    header.writeUInt8(0x03, 0);
    header.writeUInt8(124, 1);
    header.writeUInt8(1, 2);
    header.writeUInt8(1, 3);
    header.writeUInt32LE(features.length, 4);
    header.writeUInt16LE(header.length, 8);
    header.writeUInt16LE(1 + width, 10);
    header.write('NAME', 32, 'ascii');
    header.write('C', 32 + 11, 'ascii');
    header.writeUInt8(width, 32 + 16);
    header.writeUInt8(0x0d, 64);
    const rows = features.map((f) => {
        const row = Buffer.alloc(1 + width, 0x20);
        cp1251(f.name).copy(row, 1);
        return row;
    });
    return Buffer.concat([header, ...rows, Buffer.from([0x1a])]);
}

export async function tinyShapefileZip(features: TinyFeature[], opts: { prj?: string | null } = {}): Promise<Buffer> {
    const zip = new JSZip();
    zip.file('zones.shp', shp(features));
    zip.file('zones.dbf', dbf(features));
    const prj = opts.prj === undefined ? UTM35N_PRJ : opts.prj;
    if (prj !== null) zip.file('zones.prj', prj);
    return zip.generateAsync({ type: 'nodebuffer' });
}

/** A clockwise square ring in projected metres, lower-left at (x, y). */
export function squareRing(x: number, y: number, side: number): Array<[number, number]> {
    return [
        [x, y],
        [x, y + side],
        [x + side, y + side],
        [x + side, y],
        [x, y],
    ];
}
