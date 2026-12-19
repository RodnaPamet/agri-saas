/**
 * An ISO 11783-10 (ISOXML) TASKDATA.XML writer, version 4 (#3540 step 7;
 * owner 2026-12-19: shapefile AND ISOXML): what an ISOBUS terminal imports
 * from USB as `TASKDATA/TASKDATA.XML` to do section control.
 *
 * Partfields only, no tasks: one PFD per parcel with its boundary
 * (PolygonType 1, PartfieldBoundary), its shut-off zones (PolygonType 11,
 * BufferZone — the boom and the spreader switch off there) and its AB line
 * as a guidance pattern (GGP › GPN type 1 AB › LSG type 5 with points 6 and
 * 7, GuidanceReferenceA/B).
 *
 * Coordinates are WGS84 decimal degrees (C = north, D = east), which is the
 * standard's own frame; ring orientation does not matter to it. The element
 * and attribute letters are the standard's XML short names.
 */

type Ring = Array<[number, number]>;

export interface IsoPartfield {
    name: string;
    areaM2: number;
    /** Outer ring first, then holes, per polygon part. */
    boundary: Ring[][];
    zones: Array<{ designator: string; polygons: Ring[][] }>;
    /** The edge line and, on a slope, the contour line (#3615), each its own pattern. */
    abLines: Array<{ name: string; a: [number, number]; b: [number, number] }>;
}

const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
/** Designators are at most 32 characters in the standard. */
const name32 = (s: string) => esc([...s].slice(0, 32).join(''));
const deg = (v: number) => v.toFixed(9);

function points(ring: Ring, type: number): string {
    return ring.map(([lon, lat]) => `<PNT A="${type}" C="${deg(lat)}" D="${deg(lon)}"/>`).join('');
}

/** One PLN per polygon part: its exterior (LSG 1) and holes (LSG 2), points of type 2 (Other). */
function polygons(parts: Ring[][], type: number, designator: string, next: () => string): string {
    return parts
        .map((rings) => {
            const [outer, ...holes] = rings;
            const lsgs = [
                `<LSG A="1">${points(outer!, 2)}</LSG>`,
                ...holes.map((h) => `<LSG A="2">${points(h, 2)}</LSG>`),
            ].join('');
            return `<PLN A="${type}" B="${name32(designator)}" E="${next()}">${lsgs}</PLN>`;
        })
        .join('');
}

export function writeTaskData(input: { partfields: IsoPartfield[]; software?: string }): string {
    let pln = 0;
    let ggp = 0;
    let gpn = 0;
    const nextPln = () => `PLN${++pln}`;
    const pfds = input.partfields.map((p, i) => {
        const boundary = polygons(p.boundary, 1, p.name, nextPln);
        const zones = p.zones.map((z) => polygons(z.polygons, 11, z.designator, nextPln)).join('');
        const guidance = p.abLines.length
            ? `<GGP A="GGP${++ggp}" B="${name32(p.name)}">`
              + p.abLines
                  .map((l) => `<GPN A="GPN${++gpn}" B="${name32(l.name)}" C="1">`
                      + `<LSG A="5"><PNT A="6" C="${deg(l.a[1])}" D="${deg(l.a[0])}"/><PNT A="7" C="${deg(l.b[1])}" D="${deg(l.b[0])}"/></LSG>`
                      + '</GPN>')
                  .join('')
              + '</GGP>'
            : '';
        return `<PFD A="PFD${i + 1}" C="${name32(p.name)}" D="${Math.max(0, Math.round(p.areaM2))}">${boundary}${zones}${guidance}</PFD>`;
    });
    return '<?xml version="1.0" encoding="UTF-8"?>\r\n'
        + `<ISO11783_TaskData VersionMajor="4" VersionMinor="2" ManagementSoftwareManufacturer="Agrent" ManagementSoftwareVersion="${esc(input.software ?? '1')}" DataTransferOrigin="1">`
        + pfds.join('')
        + '</ISO11783_TaskData>\r\n';
}
