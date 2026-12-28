/**
 * Turn a spatial-import refusal CODE into a sentence the reader can read
 * (#3318).
 *
 * ## Why the client composes this and the server does not
 *
 * Every other coded refusal in this product is translated server-side:
 * `withApiErrorHandling` calls `localizeErrorPayload`, which replaces
 * `error.message` with `sentenceForCode`. The spatial and cadastre codes are
 * deliberately NOT in that catalogue — #3395 records the decision and the
 * reasons, one per code. Two of them matter here:
 *
 *   · An `errors.` entry REPLACES `message` at every site in every locale, so
 *     it would override the sentence agrent-ios already composes from
 *     `params` — the client that is doing this correctly.
 *   · `params` carry RAW INTEGER BYTES on purpose (#1447), because
 *     `toFixed(1)` writes an English decimal point and Bulgarian writes
 *     «7,2 MB». A server sentence would hand every client a number it cannot
 *     re-format.
 *
 * So the facts travel structurally and the sentence is built where the
 * reader's locale is known. That is this module, for the web; agrent-ios has
 * its own.
 *
 * ## What it is NOT
 *
 * A fallback for every failure. A job that DIED rather than refused carries no
 * code, and the spec says not to show its `failedReason` — that string is
 * `err.message` from a server fault, in English, written for a log. The caller
 * gets `null` for that case and says its own "something went wrong".
 */

/** The params a refusal can carry. Raw integers; never pre-formatted. */
export type RefusalParams = Readonly<Record<string, unknown>>;

/**
 * Bytes as a sentence fragment in the reader's locale.
 *
 * `Intl.NumberFormat` rather than `toFixed`: Bulgarian writes «7,2 MB» with a
 * comma, and the whole reason `params` carry integers is that the server
 * cannot know which. One decimal place. `FileDropzone` and the evidence form
 * use this too, so a farmer sees the same shape on every screen.
 */
export function formatBytesIn(locale: string, bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    const nf = (v: number, digits: number) =>
        new Intl.NumberFormat(locale, {
            minimumFractionDigits: digits,
            maximumFractionDigits: digits,
        }).format(v);
    if (bytes < 1024) return `${nf(bytes, 0)} B`;
    if (bytes < 1024 * 1024) return `${nf(bytes / 1024, 1)} KB`;
    if (bytes < 1024 ** 3) return `${nf(bytes / 1024 ** 2, 1)} MB`;
    return `${nf(bytes / 1024 ** 3, 1)} GB`;
}

/** A whole number in the reader's locale — «10 000», not «10000». */
export function formatCountIn(locale: string, n: number): string {
    if (!Number.isFinite(n)) return '';
    return new Intl.NumberFormat(locale).format(n);
}

/**
 * Which params each code interpolates, and how.
 *
 * An enumeration rather than a guess at the shape, because the units differ:
 * `sizeBytes` is bytes, `vertices` is a count, `seconds` is seconds, and a
 * single "format every number the same way" rule would render «50 000 B» for
 * a vertex limit.
 *
 * `null` means the code's sentence takes no interpolation.
 */
const BYTE_PARAMS = new Set(['sizeBytes', 'limitBytes', 'unpackedBytes']);
const COUNT_PARAMS = new Set(['count', 'total', 'limit', 'vertices', 'skipped']);

/**
 * Every code this module has a sentence for.
 *
 * Held as a SET so `resolveRefusalCopy` can answer "I do not know this one"
 * rather than returning a key, which is what `translateFor` does server-side
 * and what #2958 made loud. An unknown code falls back to the server's English
 * `failedReason`, which is worse than a translation and much better than a
 * dotted path.
 */
export const KNOWN_REFUSAL_CODES = [
    // Upload bounds — the route refuses these before or just after reading.
    'SPATIAL_UPLOAD_TOO_LARGE',
    'SPATIAL_ARCHIVE_UNPACKS_TOO_LARGE',
    'UPLOAD_BODY_TOO_LARGE',
    'UPLOAD_LENGTH_REQUIRED',
    // The scan verdict the job asks for again before it opens the file.
    'FILE_SCAN_PENDING',
    'FILE_SCAN_REJECTED',
    // The file could not be read.
    'SPATIAL_FILE_UNREADABLE',
    'SPATIAL_KMZ_NO_KML',
    'SPATIAL_NO_POLYGONS',
    'SPATIAL_COORDINATES_OUT_OF_RANGE',
    'SPATIAL_SOURCE_CRS_UNRESOLVED',
    // It was read and is too much.
    'SPATIAL_TOO_MANY_PARCELS',
    'SPATIAL_PARCEL_TOO_COMPLEX',
    'SPATIAL_IMPORT_TOO_COMPLEX',
    'SPATIAL_PARSE_TIMEOUT',
    'SPATIAL_FILE_TOO_COMPLEX',
    // The write stage.
    'SPATIAL_GEOMETRY_UNPARSEABLE',
    'SPATIAL_GEOMETRY_INVALID',
    // Not a fault of the file: a question, which the form asks (#3973).
    'SPATIAL_IMPORT_LEAVES_OUT',
    // Server faults — a sentence that does not blame the farmer's file.
    'SPATIAL_IMPORT_INTERNAL',
    // The cadastre walk.
    'CADASTRE_NOT_CONFIGURED',
    'CADASTRE_SOURCE_CRS_UNRESOLVED',
    'CADASTRE_GEOMETRY_UNPARSEABLE',
    'CADASTRE_GEOMETRY_INVALID',
    'CADASTRE_IMPORT_INTERNAL',
] as const;

export type KnownRefusalCode = (typeof KNOWN_REFUSAL_CODES)[number];

const KNOWN = new Set<string>(KNOWN_REFUSAL_CODES);

export function isKnownRefusalCode(code: string): code is KnownRefusalCode {
    return KNOWN.has(code);
}

/**
 * Format a code's params for interpolation, in the reader's locale.
 *
 * Exported so the resolver and its tests agree on one formatting pass. Values
 * that are not finite numbers pass through as-is: `format` is a string
 * (`geojson` / `kml` / `shapefile`) and is interpolated verbatim.
 */
export function formatRefusalParams(
    locale: string,
    params: RefusalParams | null | undefined,
): Record<string, string | number> {
    const out: Record<string, string | number> = {};
    for (const [key, raw] of Object.entries(params ?? {})) {
        if (typeof raw === 'number' && Number.isFinite(raw)) {
            if (BYTE_PARAMS.has(key)) out[key] = formatBytesIn(locale, raw);
            else if (COUNT_PARAMS.has(key)) out[key] = formatCountIn(locale, raw);
            else out[key] = raw;
            continue;
        }
        if (typeof raw === 'string') out[key] = raw;
    }
    return out;
}

/**
 * The resolved sentence, or null when this module has nothing better than the
 * server's own string.
 *
 * `t` is the caller's `useTranslations('ag.map.spatialImport.refusal')`, passed
 * in rather than taken from a hook so this stays a pure function — the
 * formatting is the part worth testing, and a hook would drag React into it.
 */
export function resolveRefusalCopy(args: {
    code: string | null | undefined;
    params: RefusalParams | null | undefined;
    locale: string;
    t: (key: string, values?: Record<string, string | number>) => string;
    has: (key: string) => boolean;
}): string | null {
    const { code, params, locale, t, has } = args;
    if (!code || !isKnownRefusalCode(code)) return null;
    // `has` guards the same way `translateFor` cannot: a code in the list above
    // whose catalogue entry was never written would otherwise render as a
    // dotted path on the farmer's screen, which is #2958's defect.
    if (!has(code)) return null;
    return t(code, formatRefusalParams(locale, params));
}
