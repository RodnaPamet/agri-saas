/**
 * Spatial-file parser — converts an uploaded parcel-boundary file into
 * a normalized list of parcels ready to persist.
 *
 * Supported inputs (normalized to WGS84 / EPSG:4326 GeoJSON):
 *   • GeoJSON  (.geojson / .json)  — assumed 4326 per RFC 7946.
 *   • KML      (.kml)              — 4326 by the KML spec; via @tmcw/togeojson.
 *   • KMZ      (.kmz)              — a ZIP around a KML: `doc.kml`, else the
 *     first `.kml` entry, unpacked under the KML byte cap and then read as
 *     KML (#3309). Until then a KMZ was decoded as UTF-8 TEXT, so every one
 *     failed. Told apart from KML by its ZIP signature, not its extension.
 *   • ESRI Shapefile ZIP (.zip)    — via shpjs. Bulgarian КАИС / КВС / КККР
 *     cadastre exports in EPSG:7801 (BGS2005 / CCS2005 Lambert) or EPSG:32635
 *     (UTM 35N) are detected from the `.prj` (or, prj-less, a Bulgarian metre
 *     bbox) and carry a `ParseResult.srid` so the repo reprojects them via
 *     PostGIS `ST_Transform` on write — geometry then lands as 4326.
 *
 * Every refusal names itself (#3309). `parseSpatialFile` runs in the
 * `spatial-import` job, whose failures a client reads from the poll's
 * `failedCode`, so each one is a `SpatialLimitError` carrying a code:
 *   • `SPATIAL_FILE_UNREADABLE`   — not GeoJSON / KML / a ZIP for its format,
 *                                   or geometry too malformed to read. Valid
 *                                   JSON that is not GeoJSON (Esri JSON,
 *                                   TopoJSON) and valid XML that is not KML
 *                                   (a GPX, an HTML page) count.
 *   • `SPATIAL_KMZ_NO_KML`        — a KMZ archive with no `.kml` inside.
 *   • `SPATIAL_NO_POLYGONS`       — it is GeoJSON / KML / a shapefile, and
 *                                   holds no polygons.
 *   • `SPATIAL_COORDINATES_OUT_OF_RANGE` — neither WGS84 degrees nor Bulgarian
 *                                   cadastre metres.
 *   • `SPATIAL_UPLOAD_TOO_LARGE`  — a KMZ whose KML is over the KML cap once
 *                                   unpacked (`limits.ts`).
 * Before that, the class thrown here carried no code at all, so every one of
 * these reached the phone as `failedCode: null` — "server error".
 *
 * Pure module: no Prisma, no I/O beyond the provided Buffer/string, so
 * it is unit-testable in isolation. The repository layer is responsible
 * for persisting the result (geometry through src/lib/db/geo.ts) and
 * for computing area via PostGIS ST_Area.
 *
 * Licensing: shpjs (MIT) and @tmcw/togeojson (BSD-2) are permissively
 * licensed; no GPL/AGPL farm-repo code is used here.
 */
import bbox from '@turf/bbox';
import { DOMParser } from '@xmldom/xmldom';
import type JSZip from 'jszip';
import { DOC_AREA_DCA_KEY } from '@/lib/agriculture/cadastre';
import { isCodedFailure } from '@/lib/errors/coded-failure';
import type {
    Feature,
    FeatureCollection,
    Geometry,
    MultiPolygon,
    Polygon,
} from 'geojson';

import {
    archiveUnpacksTooLargeError,
    SPATIAL_SHAPEFILE_UNPACKED_LIMIT,
    SPATIAL_UPLOAD_LIMITS,
    SpatialLimitError,
    uploadTooLargeError,
} from './limits';

export type SpatialFormat = 'geojson' | 'kml' | 'shapefile';

/**
 * The extensions the upload route accepts. Held here, beside `detectFormat`,
 * so the route's 415 and the parser's own refusal list the same set.
 */
export const SPATIAL_UPLOAD_EXTENSIONS = ['.zip', '.kml', '.kmz', '.geojson', '.json'] as const;

/**
 * Source SRIDs the importer can ingest via a PostGIS `ST_Transform` on
 * write (Bulgarian КАИС / КВС / КККР cadastre exports):
 *   • 7801  — BGS2005 / CCS2005 (the official Bulgarian Lambert cadastre CRS).
 *   • 32635 — WGS84 / UTM zone 35N (some КВС exports).
 * 4326 is the WGS84 GeoJSON default and needs no reprojection. Only these
 * two projected CRSs are accepted; any other projected CRS is rejected (see
 * `parseSpatialFile`), so a mystery projection is never silently mis-stored.
 */
export const SUPPORTED_SOURCE_SRIDS = [7801, 32635] as const;
export type SupportedSourceSrid = (typeof SUPPORTED_SOURCE_SRIDS)[number];

/** The Bulgarian cadastre default when a projected shapefile carries no `.prj`. */
export const DEFAULT_BG_CADASTRE_SRID: SupportedSourceSrid = 7801;

// Normalized propertiesJson key for the documentary area (площ по документ) —
// single source of truth in the dependency-light cadastre module (imported at
// top), re-exported here for the parser's callers/tests.
export { DOC_AREA_DCA_KEY };

/** One normalized parcel extracted from the source file. */
export interface ParsedParcel {
    /** Best-effort name from common property keys, else a positional fallback. */
    name: string;
    /** Always a MultiPolygon — WGS84 already, OR in the file's source SRID when
     *  `ParseResult.srid` is set (the repo reprojects those via PostGIS). */
    geometry: MultiPolygon;
    /** Source-feature properties, JSON-sanitised (Dates→ISO, NaN→null). */
    properties: Record<string, unknown>;
    /**
     * Cadastral identifier `EKATTE.masiv.parcel` (e.g. `68134.8360.729`) when
     * parseable, else null. Optional in the type so hand-built fixtures need
     * not spell it — `normalizeToParcels` always sets it (possibly null).
     */
    cadastralId?: string | null;
    /** The 5-digit EKATTE settlement prefix of `cadastralId`; else null. */
    ekatte?: string | null;
}

export interface ParseResult {
    format: SpatialFormat;
    parcels: ParsedParcel[];
    /** [west, south, east, north] in WGS84, or null when no geometry. */
    bounds: [number, number, number, number] | null;
    /** Features skipped because they had no polygonal geometry. */
    skipped: number;
    /**
     * Source SRID of `parcels[].geometry` when it is NOT WGS84 and must be
     * reprojected on write (`ST_Transform → 4326`). `undefined` means the
     * geometry is already WGS84 (4326) — the common GeoJSON/KML path.
     */
    srid?: SupportedSourceSrid;
    /**
     * Part A (PR2) — set when the geometry is in PROJECTED metres that fall in
     * the Bulgarian cadastre band but the exact source CRS could NOT be
     * resolved from a `.prj` (absent or unparseable — cadastre archive exports
     * frequently ship no `.prj`). 7801 (КС2005/BGS2005) and 32635 (UTM 35N)
     * are indistinguishable by raw metre magnitude over Bulgaria, so the parser
     * defers: it leaves `srid` UNDEFINED and stamps this flag. The write path
     * (spatial-import job) then PROBES both candidates via PostGIS — the
     * candidate whose TRANSFORMED bounds land inside Bulgaria's WGS84 envelope
     * wins (`ParcelRepository.probeSourceSrid`). Never disambiguated by raw
     * metre heuristics — those two CRSs overlap in magnitude over Bulgaria.
     */
    sourceCrs?: 'projected-candidate';
}

/** How the English fallback names each format. */
const FORMAT_NOUN: Readonly<Record<SpatialFormat, string>> = {
    geojson: 'GeoJSON',
    kml: 'KML or KMZ',
    shapefile: 'a zipped shapefile',
};

/**
 * The refusal for bytes that are not what their format says they are.
 *
 * `cause` keeps the library's own error for anyone debugging. It never
 * reaches a client: the poll publishes the code, its params and this message,
 * and a parser's message can quote the file — Node's `JSON.parse` error
 * includes a snippet of the text it choked on.
 */
function unreadable(format: SpatialFormat, cause?: unknown, message?: string): SpatialLimitError {
    const err = new SpatialLimitError(
        message ??
            `The file could not be read as ${FORMAT_NOUN[format]}. Re-export it and upload it again.`,
        'SPATIAL_FILE_UNREADABLE',
        422,
        { format },
    );
    if (cause !== undefined) err.cause = cause;
    return err;
}

/**
 * The file's bytes as text, without a UTF-8 byte-order mark.
 *
 * Some Windows tools write one, and both readers here refuse it: `JSON.parse`
 * throws on it, and xmldom calls an XML declaration after it a fatal error.
 * Measured on both. So a perfectly good file would have been refused as
 * unreadable — the one verdict that sends a farmer off to re-export something
 * that was never wrong. RFC 8259 §8.1 lets a JSON parser ignore the mark.
 */
function decodeText(buffer: Buffer): string {
    const text = buffer.toString('utf8');
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Coerce a parsed source value into something that survives JSON
 * serialization into `Parcel.propertiesJson`. DBF parsers (shpjs) emit
 * native `Date` objects for date columns — blank cells become
 * `new Date('Invalid Date')` — and numeric columns can yield `NaN`.
 * Prisma rejects BOTH inside a JSON value, which previously failed the
 * whole import. We normalize: valid Date → ISO string, invalid Date →
 * null, non-finite number → null, recursing through arrays/objects.
 */
function toJsonSafe(value: unknown): unknown {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) {
        const t = value.getTime();
        return Number.isNaN(t) ? null : value.toISOString();
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null;
    }
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'string' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) return value.map(toJsonSafe);
    if (typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            out[k] = toJsonSafe(v);
        }
        return out;
    }
    // functions / symbols → drop
    return null;
}

const NAME_KEYS = ['name', 'Name', 'NAME', 'title', 'label', 'parcel', 'PARCEL', 'field', 'FIELD', 'id', 'ID'];
// Cadastral / area-code keys. When one is present alongside a NAME_KEYS value it
// PREFIXES the name (EKATTE 15655 + NAME 3 → "15655-3"), so cadastral exports
// get a unique, human-meaningful label instead of a bare block number. The
// composition is Unicode-safe — a Cyrillic name is preserved verbatim.
const CODE_KEYS = ['EKATTE', 'ekatte', 'CADASTRE', 'cadastre', 'KVS', 'kvs', 'REGION', 'region', 'BLOCK', 'block', 'ZONE', 'zone'];

/** First non-empty string/number value among `keys`, trimmed; else null. */
function pickValue(properties: Record<string, unknown>, keys: readonly string[]): string | null {
    for (const key of keys) {
        const v = properties[key];
        if (typeof v === 'string' && v.trim()) return v.trim();
        if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    }
    return null;
}

function pickName(properties: Record<string, unknown>, index: number): string {
    const name = pickValue(properties, NAME_KEYS);
    const code = pickValue(properties, CODE_KEYS);
    if (code && name && code !== name) return `${code}-${name}`;
    return name ?? code ?? `Parcel ${index + 1}`;
}

// --- Cadastral identity (Bulgarian КАИС) ---------------------------------
// A cadastral identifier is `EKATTE.masiv.parcel`, e.g. `68134.8360.729`:
// a 5-digit EKATTE settlement code, then dot-separated block + parcel
// numbers. Leading zeros are significant (EKATTE `00134` ≠ `134`), so the
// prefix is validated as a 5-DIGIT string and never coerced through Number.
const EKATTE_RE = /^\d{5}$/;
/** A full identifier: 5-digit EKATTE, then at least two more dot-parts. */
const CADASTRAL_ID_RE = /^(\d{5})\.\d+(?:\.\d+)+$/;
// Property keys КАИС/КВС exports use for a WHOLE pre-composed identifier.
const CADASTRAL_ID_KEYS = ['CADNUM', 'cadnum', 'IDENT', 'ident', 'PIN', 'pin', 'KI', 'ki', 'IDENTIFIER', 'identifier', 'CAD_ID', 'cad_id'];
// Component keys, when the export splits the identifier across columns.
const MASIV_KEYS = ['MASIV', 'masiv', 'MASSIV', 'massiv', 'BLOCK', 'block'];
const PARCEL_NUM_KEYS = ['PARCEL', 'parcel', 'IMOT', 'imot', 'PARC', 'parc', 'PARCELNO', 'NOMER', 'nomer'];
const EKATTE_KEYS = ['EKATTE', 'ekatte', 'Ekatte', 'EKNM', 'eknm'];

/** Trimmed string form of a property value, leading zeros preserved; else null. */
function rawStr(properties: Record<string, unknown>, keys: readonly string[]): string | null {
    for (const key of keys) {
        const v = properties[key];
        if (typeof v === 'string' && v.trim()) return v.trim();
        // A number can't carry leading zeros — but is still a valid component.
        if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    }
    return null;
}

/**
 * Parse a validated cadastral identifier from a feature's attributes.
 * Two paths, in order of trust:
 *   1. A whole `EKATTE.masiv.parcel` value already present in one of the
 *      known id columns (or, as a fallback, ANY string value that matches).
 *   2. Composed from separate EKATTE + masiv + parcel columns.
 * Returns `{ cadastralId, ekatte }` on a format match, else `{ null, null }`.
 * The `EKATTE` prefix must be exactly 5 digits (leading zeros preserved).
 */
export function parseCadastralIdentity(
    properties: Record<string, unknown>,
): { cadastralId: string | null; ekatte: string | null } {
    // 1a — an explicit id column.
    const explicit = rawStr(properties, CADASTRAL_ID_KEYS);
    if (explicit) {
        const m = CADASTRAL_ID_RE.exec(explicit);
        if (m) return { cadastralId: explicit, ekatte: m[1] };
    }
    // 1b — any string value that IS a full identifier (some exports put it
    //      in an unlabelled column). Numbers are skipped: `68134.8360` could
    //      never survive as a number with a trailing zero intact.
    for (const v of Object.values(properties)) {
        if (typeof v === 'string') {
            const m = CADASTRAL_ID_RE.exec(v.trim());
            if (m) return { cadastralId: v.trim(), ekatte: m[1] };
        }
    }
    // 2 — compose from components.
    const ekatte = rawStr(properties, EKATTE_KEYS);
    const masiv = rawStr(properties, MASIV_KEYS);
    const parcel = rawStr(properties, PARCEL_NUM_KEYS);
    if (ekatte && EKATTE_RE.test(ekatte) && masiv && parcel) {
        const composed = `${ekatte}.${masiv}.${parcel}`;
        if (CADASTRAL_ID_RE.test(composed)) return { cadastralId: composed, ekatte };
    }
    return { cadastralId: null, ekatte: null };
}

// Documentary area (площ по документ) — the area of RECORD from the cadastre
// register, distinct from the geometric ST_Area. Stored in decares (декар,
// the Bulgarian agricultural unit) under `DOC_AREA_DCA_KEY` for the >5%
// reconciliation badge. Geometry-derived area columns (SHAPE_AREA / ST_AREA
// / GEOM_*) are deliberately NOT treated as documentary.
const DOC_AREA_DCA_KEYS = ['AREA_DKA', 'area_dka', 'PLOSHT_DKA', 'plosht_dka', 'POV_DKA', 'pov_dka', 'DKA', 'dka'];
const DOC_AREA_GENERIC_KEYS = ['PLOSHT', 'plosht', 'ПЛОЩ', 'площ', 'DOC_AREA', 'doc_area', 'AREA_DOC', 'area_doc', 'POV', 'pov'];

/**
 * The documentary parcel area in DECARES, when a recognised attribute
 * carries it; else null. Decare-unit keys are trusted directly; generic
 * area keys are ALSO assumed decares (the agricultural-cadastre standard).
 * Returns null for a non-positive / non-finite value.
 */
export function pickDocumentaryAreaDca(properties: Record<string, unknown>): number | null {
    for (const keys of [DOC_AREA_DCA_KEYS, DOC_AREA_GENERIC_KEYS]) {
        for (const key of keys) {
            const v = properties[key];
            const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.replace(',', '.')) : NaN;
            if (Number.isFinite(n) && n > 0) return n;
        }
    }
    return null;
}

/** Coerce a Polygon or MultiPolygon into MultiPolygon; reject anything else. */
function toMultiPolygon(geometry: Geometry | null | undefined): MultiPolygon | null {
    if (!geometry) return null;
    if (geometry.type === 'MultiPolygon') {
        return geometry as MultiPolygon;
    }
    if (geometry.type === 'Polygon') {
        return { type: 'MultiPolygon', coordinates: [(geometry as Polygon).coordinates] };
    }
    if (geometry.type === 'GeometryCollection') {
        // Merge any polygonal members into a single MultiPolygon.
        const polys: Polygon['coordinates'][] = [];
        for (const g of geometry.geometries) {
            if (g.type === 'Polygon') polys.push((g as Polygon).coordinates);
            else if (g.type === 'MultiPolygon') polys.push(...(g as MultiPolygon).coordinates);
        }
        return polys.length ? { type: 'MultiPolygon', coordinates: polys } : null;
    }
    return null;
}

/**
 * Normalize a GeoJSON FeatureCollection / Feature / geometry into parcels,
 * counting features dropped for lacking polygonal geometry (`skipped`) so the
 * caller can tell the user a partial import happened instead of silently
 * losing points/lines.
 */
export function normalizeToParcels(input: unknown): { parcels: ParsedParcel[]; skipped: number } {
    const features: Feature[] = collectFeatures(input);
    const parcels: ParsedParcel[] = [];
    let skipped = 0;
    for (const feature of features) {
        const mp = toMultiPolygon(feature.geometry);
        if (!mp) {
            skipped++;
            continue;
        }
        const properties = toJsonSafe(
            (feature.properties ?? {}) as Record<string, unknown>,
        ) as Record<string, unknown>;
        const { cadastralId, ekatte } = parseCadastralIdentity(properties);
        // Normalize the documentary area into propertiesJson (площ по документ,
        // in decares) for the >5% area-reconciliation badge. Display-only —
        // the persisted areaHa always derives from PostGIS ST_Area.
        const docAreaDca = pickDocumentaryAreaDca(properties);
        if (docAreaDca !== null) properties[DOC_AREA_DCA_KEY] = docAreaDca;
        parcels.push({
            name: pickName(properties, parcels.length),
            geometry: mp,
            properties,
            cadastralId,
            ekatte,
        });
    }
    return { parcels, skipped };
}

function collectFeatures(input: unknown): Feature[] {
    if (!input || typeof input !== 'object') return [];
    const obj = input as { type?: string };
    if (obj.type === 'FeatureCollection') {
        return ((input as FeatureCollection).features ?? []).filter(Boolean);
    }
    if (obj.type === 'Feature') {
        return [input as Feature];
    }
    // Bare geometry → synthesize a feature.
    if (typeof obj.type === 'string') {
        return [{ type: 'Feature', properties: {}, geometry: input as Geometry }];
    }
    // shpjs may return an array of FeatureCollections (one per layer).
    if (Array.isArray(input)) {
        return input.flatMap((part) => collectFeatures(part));
    }
    return [];
}

function computeBounds(parcels: ParsedParcel[]): [number, number, number, number] | null {
    if (!parcels.length) return null;
    const fc: FeatureCollection = {
        type: 'FeatureCollection',
        features: parcels.map((p) => ({ type: 'Feature', properties: {}, geometry: p.geometry })),
    };
    const [w, s, e, n] = bbox(fc);
    if ([w, s, e, n].some((v) => !Number.isFinite(v))) return null;
    return [w, s, e, n];
}

/** Detect the spatial format from a filename + optional MIME type. */
export function detectFormat(filename: string, mimeType?: string): SpatialFormat | null {
    const lower = filename.toLowerCase();
    if (lower.endsWith('.geojson') || lower.endsWith('.json')) return 'geojson';
    if (lower.endsWith('.kml') || lower.endsWith('.kmz')) return 'kml';
    if (lower.endsWith('.zip')) return 'shapefile';
    if (mimeType === 'application/geo+json' || mimeType === 'application/json') return 'geojson';
    if (mimeType === 'application/vnd.google-earth.kml+xml' || mimeType === 'application/vnd.google-earth.kmz') {
        return 'kml';
    }
    if (mimeType === 'application/zip' || mimeType === 'application/x-zip-compressed') return 'shapefile';
    return null;
}

/** The nine object types RFC 7946 defines. Every GeoJSON object's `type` is one of them. */
const GEOJSON_TYPES: ReadonlySet<string> = new Set([
    'FeatureCollection',
    'Feature',
    'Point',
    'MultiPoint',
    'LineString',
    'MultiLineString',
    'Polygon',
    'MultiPolygon',
    'GeometryCollection',
]);

/**
 * Is there any GeoJSON in this parsed JSON: a GeoJSON object at the top, or a
 * top-level array holding one at any depth, which is how `collectFeatures`
 * walks it?
 *
 * Without this, any JSON at all was "GeoJSON holding nothing". An Esri JSON
 * export (ArcGIS `f=json`) carries its rings under `features[].geometry.rings`
 * and has no `type`, so a file full of polygons was refused as
 * `SPATIAL_NO_POLYGONS {skipped: 0}`, which says it has none. It has them, in
 * a shape this reader does not take. TopoJSON (`"type": "Topology"`) was read
 * as one bare geometry of an unknown type and came out as `{skipped: 1}`,
 * which says "only points and lines".
 *
 * "Any", not "every", so that no file that imported before is refused now. A
 * file only ever produced a parcel through an object typed `Polygon`,
 * `MultiPolygon`, `GeometryCollection`, `Feature` or `FeatureCollection`, and
 * each of those passes.
 */
function holdsGeoJson(value: unknown): boolean {
    if (Array.isArray(value)) return value.some(holdsGeoJson);
    if (typeof value !== 'object' || value === null) return false;
    const { type } = value as { type?: unknown };
    return typeof type === 'string' && GEOJSON_TYPES.has(type);
}

export function parseGeoJson(text: string): { parcels: ParsedParcel[]; skipped: number } {
    let json: unknown;
    try {
        json = JSON.parse(text);
    } catch (err) {
        throw unreadable('geojson', err, 'File is not valid JSON, so it could not be read as GeoJSON.');
    }
    if (!holdsGeoJson(json)) {
        throw unreadable(
            'geojson',
            undefined,
            'The file is JSON but not GeoJSON, so it could not be read. Export the layer as GeoJSON and upload it again.',
        );
    }
    return normalizeToParcels(json);
}

/** togeojson, loaded on first use. Lazy require keeps the CJS build out of the module's static graph. */
function loadTogeojson(): typeof import('@tmcw/togeojson') {
    return require('@tmcw/togeojson') as typeof import('@tmcw/togeojson');
}

export function parseKml(text: string): { parcels: ParsedParcel[]; skipped: number } {
    const { kml } = loadTogeojson();
    // togeojson needs a DOM Document; @xmldom/xmldom provides one in Node.
    //
    // `onError` is passed to SILENCE xmldom, not to change what it refuses:
    // with no handler it writes every warning and error to `console`, which in
    // the worker is log noise from a farmer's file. A FATAL error still throws
    // `ParseError` whatever the handler does — that is the "not XML" case
    // below. Recoverable ones (an undefined entity, a stray character) are
    // tolerated exactly as before, so no file that imported stops importing.
    let doc: ReturnType<DOMParser['parseFromString']>;
    try {
        doc = new DOMParser({ onError: () => undefined }).parseFromString(text, 'text/xml');
    } catch (err) {
        throw unreadable('kml', err, 'File is not valid XML, so it could not be read as KML.');
    }
    const fc = kml(doc as unknown as Document);
    // Well-formed XML is not the same as KML. A GPX saved as `.kml`, or the HTML
    // page a download link returns in place of the file (Google Drive's virus
    // scan warning is well-formed), parses without error and has no placemarks.
    // Until this check, both were refused as `SPATIAL_NO_POLYGONS {skipped: 0}`,
    // which tells the farmer the file was read. A non-well-formed page threw
    // and was `SPATIAL_FILE_UNREADABLE`. So the code depended on how tidy the
    // page's markup happened to be.
    //
    // Refused only when togeojson ALSO found nothing. A `<Document>` or
    // `<Placemark>` fragment with no `<kml>` wrapper is not valid KML, but
    // togeojson reads its polygons (measured), and it imported before this, so
    // it must still import now. A real `<kml>` with no placemarks is still
    // `SPATIAL_NO_POLYGONS`.
    if (fc.features.length === 0 && doc.documentElement?.localName?.toLowerCase() !== 'kml') {
        throw unreadable(
            'kml',
            undefined,
            'The file is XML but not KML, so it could not be read. Export the layer as KML and upload it again.',
        );
    }
    return normalizeToParcels(fc);
}

/**
 * Is this buffer a ZIP archive? Read from the signature, never the extension.
 *
 * `PK\x03\x04` opens an archive's first entry and `PK\x05\x06` is the whole of
 * an EMPTY one. Sniffing rather than trusting `.kmz` means a mislabelled file
 * still imports in both directions — plain KML text named `.kmz`, and a KMZ
 * named `.kml` — where trusting the name would refuse both as unreadable.
 */
function isZipArchive(buffer: Buffer): boolean {
    return (
        buffer.length >= 4 &&
        buffer[0] === 0x50 &&
        buffer[1] === 0x4b &&
        ((buffer[2] === 0x03 && buffer[3] === 0x04) || (buffer[2] === 0x05 && buffer[3] === 0x06))
    );
}

/**
 * The KML a KMZ archive carries: `doc.kml` at the root, else the first `.kml`
 * entry in archive order (#3309).
 *
 * That is the rule KMZ readers follow — Google's reference says the first
 * `.kml` in the archive is the one opened, conventionally named `doc.kml`.
 * Directories and macOS metadata (`__MACOSX/`, `._name.kml` AppleDouble
 * forks) are passed over: an archive zipped on a Mac carries a `._doc.kml`
 * that ends in `.kml` and is not KML.
 */
function kmlEntryOf(zip: JSZip): JSZip.JSZipObject | null {
    const kmls = Object.values(zip.files).filter((entry) => {
        if (entry.dir) return false;
        const name = entry.name.toLowerCase();
        const base = name.slice(name.lastIndexOf('/') + 1);
        return name.endsWith('.kml') && !name.startsWith('__macosx/') && !base.startsWith('._');
    });
    return kmls.find((entry) => entry.name.toLowerCase() === 'doc.kml') ?? kmls[0] ?? null;
}

/**
 * Unpack one archive entry, refusing the moment it passes `cap` bytes.
 *
 * A KMZ is compressed, so the 10 MB the route lets in can inflate to far more
 * — deflate reaches ~1000:1 — and the job's 30s budget cannot pre-empt a
 * synchronous parse. So the unpacked KML is held to the KML cap, which keeps
 * the job's own premise true: the byte cap bounds the parse.
 *
 * The size the archive DECLARES is checked first, because it is free. But it
 * is the archive's own claim, and JSZip only notices a false one at the END of
 * the inflate, with every byte already in memory — the zip-bomb shape. So the
 * bytes are also COUNTED as they inflate, and the stream is abandoned the
 * moment the count passes the cap.
 */
function declaredUncompressedSize(entry: JSZip.JSZipObject): number | null {
    // jszip keeps the central directory's sizes on an internal field and does
    // not type it; `evidence-import.ts` reads the same one.
    const declared = (entry as unknown as { _data?: { uncompressedSize?: unknown } })._data
        ?.uncompressedSize;
    return typeof declared === 'number' ? declared : null;
}

/**
 * Inflate one archive entry, abandoning the stream the moment it passes `cap`.
 *
 * `keep: false` discards every chunk and returns only the count. That is what
 * the shapefile pre-pass needs (#3317): it has to know the real unpacked size
 * before shpjs is handed the archive, and retaining the bytes as well would
 * double the peak — 512 MB twice, for the cadastre cap.
 *
 * `onOver` builds the refusal, because the two callers refuse differently: a
 * KMZ's unpacked KML is over the KML UPLOAD cap, while a shapefile archive is
 * over its own unpacked cap, and those are different sentences for a farmer.
 */
function inflateWithinCap(
    entry: JSZip.JSZipObject,
    cap: number,
    onOver: (bytes: number) => Error,
    keep: boolean,
): Promise<{ bytes: Buffer | null; total: number }> {
    const declared = declaredUncompressedSize(entry);
    if (declared !== null && declared > cap) {
        return Promise.reject(onOver(declared));
    }
    return new Promise<{ bytes: Buffer | null; total: number }>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let settled = false;
        const stream = entry.nodeStream('nodebuffer');
        stream.on('data', (chunk: Buffer) => {
            if (settled) return;
            total += chunk.length;
            if (total > cap) {
                // Pausing stops the inflate: the stream stops reading, so
                // jszip's worker pauses once its buffer is full.
                settled = true;
                stream.pause();
                reject(onOver(total));
                return;
            }
            if (keep) chunks.push(chunk);
        });
        stream.on('error', (err: unknown) => {
            if (settled) return;
            settled = true;
            reject(err);
        });
        stream.on('end', () => {
            if (settled) return;
            settled = true;
            resolve({ bytes: keep ? Buffer.concat(chunks, total) : null, total });
        });
    });
}

/** The KMZ caller's shape: the bytes, held to the KML upload cap. */
async function unpackWithinCap(entry: JSZip.JSZipObject, cap: number): Promise<Buffer> {
    const { bytes } = await inflateWithinCap(
        entry,
        cap,
        (n) => uploadTooLargeError('kml', n),
        true,
    );
    // `keep: true`, so this is a Buffer; the null arm belongs to the counting
    // caller and is unreachable here.
    return bytes ?? Buffer.alloc(0);
}

/**
 * Parse a KMZ: unzip it, pick its KML, read that as KML (#3309).
 *
 * Exported for unit tests; production reaches it through `parseSpatialFile`,
 * which routes any `kml`-format upload with a ZIP signature here.
 */
export async function parseKmz(buffer: Buffer): Promise<{ parcels: ParsedParcel[]; skipped: number }> {
    // Loaded OUTSIDE the try: a module that fails to load is a server fault,
    // and must not reach a farmer as "your file is unreadable".
    const JSZipLib = (await import('jszip')).default;
    let zip: JSZip;
    try {
        zip = await JSZipLib.loadAsync(buffer);
    } catch (err) {
        throw unreadable('kml', err, 'The KMZ could not be opened as a ZIP archive.');
    }
    const entry = kmlEntryOf(zip);
    if (!entry) {
        throw new SpatialLimitError(
            'The KMZ archive contains no .kml document.',
            'SPATIAL_KMZ_NO_KML',
            422,
        );
    }
    let bytes: Buffer;
    try {
        bytes = await unpackWithinCap(entry, SPATIAL_UPLOAD_LIMITS.kml);
    } catch (err) {
        // Over the cap is its own refusal, already coded; anything else is a
        // damaged archive — bad deflate data, or a size that does not match.
        if (isCodedFailure(err)) throw err;
        throw unreadable('kml', err, 'The KML inside the KMZ could not be unpacked.');
    }
    return parseKml(decodeText(bytes));
}

/**
 * Detect a supported source SRID from a shapefile `.prj` WKT string.
 * Recognises the EPSG authority code (`AUTHORITY["EPSG","7801"]`) first,
 * then falls back to CRS-name / projection signatures so a `.prj` that
 * omits the authority still resolves. Returns null for anything else —
 * including WGS84, which needs no reprojection.
 *
 * Exported for unit testing and Phase-2 reuse.
 */
export function detectSridFromPrj(wkt: string): SupportedSourceSrid | null {
    if (!wkt) return null;
    const upper = wkt.toUpperCase();
    // Authority code — the strongest signal.
    if (/EPSG"?\s*,\s*"?7801/.test(upper)) return 7801;
    if (/EPSG"?\s*,\s*"?32635/.test(upper)) return 32635;
    // Name / datum signatures for the Bulgarian Lambert cadastre CRS.
    if (upper.includes('CCS2005') || upper.includes('BGS2005') || upper.includes('CS2005')) return 7801;
    // UTM zone 35N (WGS84) name signature.
    if (/UTM[_ ]?ZONE[_ ]?35N?/.test(upper) || upper.includes('32635')) return 32635;
    return null;
}

/**
 * The entries shpjs reads, and therefore the ones whose inflate has to be
 * bounded. Mirrors the regex in `shpjs/lib/unzip.js`; an entry outside it is
 * never inflated by shpjs, so it costs nothing and is not counted.
 */
const SHAPEFILE_ENTRY_RE = /\.(shp|dbf|json|prj|cpg)$/i;

/**
 * Walk a shapefile archive's entries under a TOTAL unpacked cap, and return
 * the `.prj` text seen on the way (#3317).
 *
 * This is the pre-pass that makes the rest of `parseShapefileZip` safe. shpjs
 * inflates every matching entry fully into memory through `but-unzip` and
 * offers no hook to bound it, so the bound has to be established BEFORE the
 * archive is handed over. Once this returns, the real unpacked total is known
 * to be within the cap, so shpjs's own inflate is bounded by the same fact.
 *
 * The bound is the RUNNING TOTAL, not a per-entry cap: an archive of many
 * medium-sized entries reaches the same place as one huge entry, so each entry
 * is inflated against what the cap has LEFT. `inflateWithinCap` checks that
 * entry's declared size against the remaining budget first, because that is
 * free, and then counts the bytes — the declared size is the archive's own
 * claim, and a lying one is the zip-bomb shape.
 *
 * There is deliberately no separate pass summing the DECLARED sizes. It was
 * written and then removed, because two mutation proofs showed what it would
 * be: the per-entry declared check already refuses one over-cap entry without
 * inflating it, and the running count already refuses many. The only archive
 * a declared SUM would refuse on its own is one that CLAIMS more than it
 * delivers — which is a lie in the harmless direction, costs nothing to parse,
 * and refusing it would be a 413 on a file the server can read fine.
 *
 * The cost is inflating the matched entries twice — once here, once in shpjs.
 * That is deliberate: reimplementing shpjs's zip assembly to inflate once
 * would mean re-deriving which entry becomes a layer, how a `.prj` becomes a
 * proj4 transform, and which of `.shp` / `.dbf` arrive as a `DataView`. The
 * second inflate is bounded by this one, so the saving is CPU on a capped
 * amount against a real risk of parsing an archive differently from the
 * library that has always parsed it.
 */
async function assertShapefileUnpacksWithinCap(
    zip: JSZip,
    cap: number,
): Promise<{ prjWkt: string | null }> {
    const entries = Object.keys(zip.files)
        .filter((name) => !name.includes('__MACOSX') && SHAPEFILE_ENTRY_RE.test(name))
        .map((name) => zip.files[name])
        .filter((entry) => !entry.dir);

    let total = 0;
    let prjWkt: string | null = null;
    for (const entry of entries) {
        const isPrj = entry.name.toLowerCase().endsWith('.prj');
        // The `.prj` is the one entry whose bytes are wanted — it is the WKT
        // `detectSridFromPrj` reads, and keeping it here is what retires the
        // separate `readPrjFromZip` load. Everything else is counted and
        // discarded: holding it would double the peak for no reader.
        const { bytes, total: entryBytes } = await inflateWithinCap(
            entry,
            cap - total,
            (n) => archiveUnpacksTooLargeError(total + n, cap),
            isPrj && prjWkt === null,
        );
        total += entryBytes;
        if (bytes && prjWkt === null) prjWkt = decodeText(bytes).trim();
    }
    return { prjWkt };
}

/**
 * Rebuild the zip WITHOUT its `.prj` entries so shpjs (which reprojects via
 * proj4 whenever a `.prj` is present) leaves geometry in the RAW source
 * coordinates. We do this once we have recognised the CRS ourselves, so the
 * authoritative reprojection is PostGIS `ST_Transform` — deterministic and
 * independent of proj4's WKT handling for the Bulgarian Lambert CRS.
 */
async function stripPrjFromZip(zip: JSZip): Promise<Buffer> {
    // Takes the archive the caller already loaded, rather than loading it a
    // second time (#3317). It mutates that object, which is safe only because
    // the caller is done with it — the regenerated buffer is what goes on.
    for (const name of Object.keys(zip.files)) {
        if (name.toLowerCase().endsWith('.prj')) zip.remove(name);
    }
    return zip.generateAsync({ type: 'nodebuffer' });
}

type ShpFn = (b: ArrayBuffer | Buffer) => Promise<unknown>;

/** shpjs, loaded on first use. */
async function loadShpjs(): Promise<ShpFn> {
    // shpjs is a browser-oriented bundle that references the `self`
    // global; polyfill it before loading so it runs server-side. Dynamic
    // import (after the polyfill) avoids static-hoisting the reference.
    const g = globalThis as unknown as { self?: unknown };
    if (typeof g.self === 'undefined') g.self = globalThis;
    const mod = (await import('shpjs')) as unknown as { default?: ShpFn };
    return mod.default ?? (mod as unknown as ShpFn);
}

/**
 * Parse a zipped shapefile. Its failures are NOT coded here: the cadastre
 * import calls this on an archive nobody uploaded, so "your file is
 * unreadable" would be the wrong sentence there — `parseSpatialFile` codes
 * them for the upload path.
 */
export async function parseShapefileZip(
    buffer: Buffer,
    opts: {
        /**
         * Total unpacked bytes this archive may inflate to (#3317). Defaults
         * to the upload cap; the cadastre jobs pass their own, because they
         * parse a whole settlement and select afterwards, so the complexity
         * guard the upload cap is derived from does not bound them.
         */
        unpackedCapBytes?: number;
    } = {},
): Promise<{ parcels: ParsedParcel[]; skipped: number; srid?: SupportedSourceSrid }> {
    const unpackedCap = opts.unpackedCapBytes ?? SPATIAL_SHAPEFILE_UNPACKED_LIMIT;
    const shp = await loadShpjs();
    const JSZipLib = (await import('jszip')).default;
    const zip = await JSZipLib.loadAsync(buffer);

    // Bound the inflate BEFORE anything inflates for real (#3317), and take
    // the `.prj` from that same pass. Detect the source CRS from it ourselves:
    // when it is a supported projected cadastre CRS (7801 / 32635), STRIP the
    // `.prj` so shpjs yields raw metre coordinates and PostGIS does the
    // reprojection on write.
    const { prjWkt } = await assertShapefileUnpacksWithinCap(zip, unpackedCap);
    const detected = prjWkt ? detectSridFromPrj(prjWkt) : null;
    const inputBuffer = detected ? await stripPrjFromZip(zip) : buffer;

    const geojson = await shp(inputBuffer);
    const { parcels, skipped } = normalizeToParcels(geojson);
    return { parcels, skipped, srid: detected ?? undefined };
}

/**
 * Part A — does a projected-metre bbox look like a Bulgarian cadastre export
 * that shipped WITHOUT a resolvable `.prj`? Eastings within ~[80k, 1M] and
 * northings within ~[4.4M, 5.1M] cover BOTH candidate CRSs (7801 КС2005 Lambert
 * and 32635 UTM 35N) over Bulgaria. Crucially we do NOT try to pick between the
 * two here: their metre magnitudes overlap, so a raw-magnitude guess would be a
 * coin-flip. Instead we return `true` and let the caller stamp
 * `sourceCrs: 'projected-candidate'`; the write path disambiguates by which
 * candidate's TRANSFORMED bounds land inside Bulgaria (PostGIS probe). Returns
 * `false` when the coordinates are outside the Bulgarian metre band, so a
 * truly-unknown projection still fails the WGS84-range guard.
 */
function looksLikeBulgarianProjectedMetres(
    bounds: [number, number, number, number],
): boolean {
    const [w, s, e, n] = bounds;
    const eastingsOk = w >= 80_000 && e <= 1_000_000;
    const northingsOk = s >= 4_400_000 && n <= 5_100_000;
    return eastingsOk && northingsOk;
}

/**
 * Is this MultiPolygon SHAPED like one — polygons that are arrays of rings,
 * rings that are arrays of positions, positions that are arrays of at least
 * two values?
 *
 * The readers only guarantee the TYPE is polygonal. A hand-written GeoJSON can
 * say `"type": "Polygon"` over `null`, a number or a bare string, and that used
 * to get past the parse and throw a `TypeError` further on — in the bounds, or
 * in the job's vertex count — which a client reads as "server error". KML and
 * shapefile output is library-built and always passes.
 *
 * Shape only, deliberately: what the VALUES are is left to PostGIS, which
 * refuses what it cannot read with `SPATIAL_GEOMETRY_UNPARSEABLE`, exactly as
 * before. Checking them here as well could refuse a file PostGIS would have
 * taken; checking the shape refuses only files that crashed.
 */
function isWellFormed(geometry: MultiPolygon): boolean {
    const positions = (ring: unknown): boolean =>
        Array.isArray(ring) && ring.every((p) => Array.isArray(p) && p.length >= 2);
    const coordinates: unknown = geometry.coordinates;
    return (
        Array.isArray(coordinates) &&
        coordinates.every((polygon) => Array.isArray(polygon) && polygon.every(positions))
    );
}

type Extraction = { parcels: ParsedParcel[]; skipped: number; srid?: SupportedSourceSrid };

/**
 * Read the file into parcels, with every failure CODED (#3309).
 *
 * The readers code the failures they can name. Anything else thrown while
 * reading — shpjs on a zip with no `.shp`, jszip on a damaged archive,
 * togeojson, a structurally broken GeoJSON tripping `normalizeToParcels` — is
 * the file failing to be what its format says, and becomes
 * `SPATIAL_FILE_UNREADABLE`. Before this nothing caught them, so each reached
 * the poll with no code.
 *
 * The parsers are LOADED before that catch-all. A module that fails to load is
 * a server fault, and the poll contract says a server fault carries NO code so
 * the client shows its own "something went wrong"; caught here it would tell a
 * farmer to re-export a file that was never the problem.
 */
async function readParcels(format: SpatialFormat, buffer: Buffer): Promise<Extraction> {
    if (format === 'shapefile') await Promise.all([loadShpjs(), import('jszip')]);
    if (format === 'kml') {
        loadTogeojson();
        await import('jszip');
    }

    let extraction: Extraction;
    try {
        if (format === 'geojson') {
            extraction = parseGeoJson(decodeText(buffer));
        } else if (format === 'kml') {
            extraction = isZipArchive(buffer) ? await parseKmz(buffer) : parseKml(decodeText(buffer));
        } else {
            extraction = await parseShapefileZip(buffer);
        }
    } catch (err) {
        if (isCodedFailure(err)) throw err;
        throw unreadable(format, err);
    }
    if (!extraction.parcels.every((p) => isWellFormed(p.geometry))) {
        throw unreadable(
            format,
            undefined,
            'The file contains polygon geometry whose coordinates are malformed, so it could not be read.',
        );
    }
    return extraction;
}

/**
 * Top-level entry: parse an uploaded spatial file into normalized
 * parcels + a bounding box. Every refusal is a coded `SpatialLimitError`
 * — see the file's docblock for the codes and what each means.
 */
export async function parseSpatialFile(args: {
    filename: string;
    buffer: Buffer;
    mimeType?: string;
}): Promise<ParseResult> {
    const format = detectFormat(args.filename, args.mimeType);
    if (!format) {
        // Unreachable through the upload route, which refuses the extension
        // with a 415 before anything is staged — so the same code, as the
        // same refusal.
        throw new SpatialLimitError(
            'Unsupported file type. Upload a shapefile (.zip), KML (.kml/.kmz), or GeoJSON (.geojson/.json).',
            'UNSUPPORTED_FILE_TYPE',
            422,
            { allowed: SPATIAL_UPLOAD_EXTENSIONS.join(' ') },
        );
    }

    const { parcels, skipped, srid } = await readParcels(format, args.buffer);
    let sourceCrs: 'projected-candidate' | undefined;

    if (!parcels.length) {
        throw new SpatialLimitError(
            'No polygon parcels found in the uploaded file.',
            'SPATIAL_NO_POLYGONS',
            422,
            // How many features were passed over for not being polygons, so a
            // client can tell "only points and lines" (skipped > 0) from "an
            // empty layer" (skipped 0). A file that is not GeoJSON or KML at
            // all no longer arrives here: it is `SPATIAL_FILE_UNREADABLE`.
            { skipped },
        );
    }

    const bounds = computeBounds(parcels);
    // Coordinate-range guard. When `srid` is set (a `.prj` resolved the CRS),
    // the geometry is deliberately in the source CRS's metres (the repo
    // reprojects via ST_Transform), so a metre-scale bbox is EXPECTED — skip
    // the guard. Otherwise, out-of-range coordinates mean shpjs could not
    // reproject. Part A: a Bulgarian cadastre export that shipped WITHOUT a
    // resolvable `.prj` (КС2005 archives frequently do) is NOT auto-assumed to
    // be one CRS — 7801 and 32635 overlap by magnitude, so we stamp
    // `sourceCrs: 'projected-candidate'` and defer the choice to the write-path
    // PostGIS probe. Anything outside the Bulgarian metre band is still
    // rejected with an actionable message.
    if (bounds && srid === undefined) {
        const [w, s, e, n] = bounds;
        if (w < -180 || e > 180 || s < -90 || n > 90) {
            if (looksLikeBulgarianProjectedMetres(bounds)) {
                sourceCrs = 'projected-candidate';
            } else {
                throw new SpatialLimitError(
                    `Coordinates fall outside the valid WGS84 range (bounds [${w.toFixed(1)}, ${s.toFixed(1)}, ${e.toFixed(1)}, ${n.toFixed(1)}]; expected longitude -180..180, latitude -90..90). ` +
                        `The file's projection could not be reprojected to WGS84. Re-export the layer as WGS84 / EPSG:4326 (or a Bulgarian cadastre CRS — КС2005 / EPSG:7801, or EPSG:32635 UTM 35N — with a .prj) and upload again.`,
                    'SPATIAL_COORDINATES_OUT_OF_RANGE',
                    422,
                    // No params. The bounds stay in the English message: they
                    // describe the file's geometry, and the remedy a client
                    // names — re-export as WGS84, or with a `.prj` — does not
                    // depend on them.
                );
            }
        }
    }

    return { format, parcels, bounds, skipped, srid, sourceCrs };
}
