/**
 * Spatial-upload abuse limits — the cheap, PURE guards that bound the cost
 * of a parcel import before (size) and after (complexity) parsing.
 *
 * These exist because `importLocationSpatialFile` accepts an arbitrary
 * operator upload: a hostile or accidental 200 MB shapefile, or a single
 * polygon with millions of vertices, can pin a CPU and balloon PostGIS
 * `ST_Area` / `ST_GeomFromGeoJSON` cost. The size cap is checked BEFORE we
 * even parse (reject the bytes outright); the complexity cap is checked
 * AFTER parse, BEFORE persist (reject pathological geometry). Parsing
 * itself is moved off the request thread onto a time-bounded BullMQ job.
 *
 * Pure + dependency-free so it is exhaustively unit-testable.
 */
import { CodedFailureError } from '@/lib/errors/coded-failure';
import {
    assertRequestBodyIsMeasurable,
    MULTIPART_FRAMING_ALLOWANCE_BYTES,
} from '@/lib/http/upload-body-limit';

import type { ParsedParcel } from './parse';
import type { Position } from 'geojson';

/** Detected spatial format (mirrors `parse.ts`'s `SpatialFormat`). */
export type SpatialUploadFormat = 'shapefile' | 'geojson' | 'kml';

/**
 * Per-format byte caps. A zipped shapefile is the densest format (binary +
 * DBF), so it gets the tightest cap; text GeoJSON/KML are larger on the
 * wire for the same content, so they get more headroom.
 */
export const SPATIAL_UPLOAD_LIMITS: Readonly<Record<SpatialUploadFormat, number>> = {
    shapefile: 5 * 1024 * 1024, // 5 MB
    geojson: 10 * 1024 * 1024, // 10 MB
    kml: 10 * 1024 * 1024, // 10 MB
};

/** The largest per-format cap: no spatial file over this is accepted in any format. */
export const SPATIAL_UPLOAD_LARGEST_CAP = Math.max(...Object.values(SPATIAL_UPLOAD_LIMITS));

/**
 * Headroom for multipart FRAMING on top of the file's own bytes (#3309).
 *
 * The number itself MOVED to `@/lib/http/upload-body-limit` with #3316, which
 * needs the same allowance for every other upload route — multipart framing is
 * not a spatial fact, and two copies of one number is how the two come to
 * disagree. Re-exported here because this module's readers (the route, the
 * body-limit test) already name it, and the reasoning for the figure lives at
 * the new home.
 */
export { MULTIPART_FRAMING_ALLOWANCE_BYTES } from '@/lib/http/upload-body-limit';

/**
 * The largest request body `POST …/spatial-import` can legitimately need: the
 * largest cap plus the framing allowance (#3309).
 *
 * `next.config.js` sets `experimental.proxyClientMaxBodySize` to this number,
 * and it must never be less. Next truncates any request body over that limit
 * whenever the middleware runs — which `src/middleware.ts` does for every `/api`
 * path — and its default was 10 MB exactly: the GeoJSON/KML cap. A file just
 * under the cap plus its framing was cut off before the route could read it, so
 * `req.formData()` threw and the farmer got a 500 for a file the route would
 * have accepted. JavaScript cannot import this TypeScript module from
 * `next.config.js`, so the number is written there too, and
 * `tests/unit/spatial/upload-body-limit.test.ts` fails if the configured limit
 * falls below this one. It may be raised above it — other upload routes take
 * bigger files (#3316) — and nothing fails then, because this route refuses
 * anything over its own ceiling on `Content-Length` either way.
 */
export const SPATIAL_UPLOAD_MAX_BODY_BYTES = SPATIAL_UPLOAD_LARGEST_CAP + MULTIPART_FRAMING_ALLOWANCE_BYTES;

/**
 * How far a zipped shapefile may INFLATE, per archive (#3317).
 *
 * The compressed cap above bounds what arrives; nothing bounded what it
 * became. `parseShapefileZip` inflated the archive three times — jszip for
 * the `.prj`, jszip again to re-deflate it without the `.prj`, then shpjs
 * through `but-unzip` for every `.shp` / `.dbf` / `.prj` / `.cpg` / `.json`
 * entry — with no size check on any of them. Deflate reaches about 1000:1,
 * so a 5 MB upload could become gigabytes inside the worker, and
 * `SPATIAL_PARSE_TIMEOUT_MS` cannot interrupt a synchronous inflate.
 *
 * 64 MB is DERIVED from what the complexity guard below already admits, not
 * picked: at most `MAX_PARCEL_COUNT` parcels and `MAX_TOTAL_VERTICES`
 * vertices is about 8.6 MB of `.shp` (16 bytes per vertex plus ~60 per
 * record) and, at a wide 1 KB per row, 10 MB of `.dbf` — call it 20 MB. So
 * this is three times the largest import that can survive `assertParcelComplexity`,
 * and roughly eighty times smaller than what 1000:1 on a 5 MB upload permits.
 *
 * A file over it is refused with a coded 413 rather than being allowed to
 * reach the complexity guard, which runs AFTER the parse and so cannot help
 * an archive that exhausts memory on the way there.
 */
export const SPATIAL_SHAPEFILE_UNPACKED_LIMIT = 64 * 1024 * 1024;

/**
 * The same bound for an archive this server DOWNLOADED rather than accepted
 * (#3317) — `cadastre-import` and `cadastre-lookup-index`.
 *
 * It needs its own number because the derivation above does not hold there:
 * both jobs parse a whole settlement's archive and only THEN select the
 * parcels they were asked for, so the archive legitimately contains far more
 * than `MAX_PARCEL_COUNT`. A settlement with 100,000 parcels is ordinary
 * input and is already past the 64 MB above.
 *
 * 512 MB is the download ceiling (`DEFAULT_MAX_ARCHIVE_BYTES`, 64 MB
 * compressed) times an 8:1 inflate allowance. Measured 2026-12-05: the one
 * `CadastreArchive` row in production is 377 KB compressed, so this is three
 * orders of magnitude of headroom over the only archive that exists — and
 * still a hard bound, which is the property that was missing.
 *
 * "It comes from АГКК, so it is trusted" is deliberately NOT the reasoning.
 * That is a safety argument that expires the moment the source, the transport
 * or the cache changes, and a bound costs nothing to keep.
 */
export const CADASTRE_ARCHIVE_UNPACKED_LIMIT = 512 * 1024 * 1024;

/** Max vertices in a SINGLE parcel (summed across every ring). */
export const MAX_PARCEL_VERTICES = 50_000;
/** Max vertices across the WHOLE import. */
export const MAX_TOTAL_VERTICES = 500_000;
/** Max parcels in one import. */
export const MAX_PARCEL_COUNT = 10_000;

/**
 * Max parcels in one GPS-terminal pack. Each parcel costs its own elevation
 * and water-strip reads, so the work grows with the parcel count while one
 * person waits; a bigger farm downloads block by block.
 */
export const MAX_TERMINAL_PACK_PARCELS = 1_000;

/**
 * How long one file may take to read. For KML it is a real deadline: the parse
 * runs in a child process that is killed when it passes. For a shapefile it is
 * a timer beside an asynchronous reader, and `parseWithBudget` in the job says
 * what that does and does not bound.
 */
export const SPATIAL_PARSE_TIMEOUT_MS = 30_000;

/**
 * Rejection raised by the limit guards. Carries an HTTP-ish `statusCode`
 * (413 for too-large, 422 for too-complex/invalid) so the route surfaces a
 * precise client error rather than a 500.
 *
 * `code` is the SECOND argument and is REQUIRED (#1447). It used to be an
 * optional fourth, which meant the route that re-threw one had to write
 * `err.code ?? 'SPATIAL_UPLOAD_REJECTED'` — a fallback that was already
 * unreachable from every thrower in the tree, so it documented a code the
 * server could not send and agrent-ios was right to flag it. Required by
 * the type, the fallback is gone and a new thrower cannot stay anonymous.
 *
 * Reordering rather than appending is safe here in a way worth stating: the
 * two leading arguments are now `string, string`, so a call site that kept
 * the old order passes `413 | 422` where a `string` is wanted and fails to
 * compile. There is no argument order that silently type-checks wrongly.
 *
 * `parse.ts` throws this class too, for a file it cannot read (#3309). That
 * file used to throw its own `SpatialParseError`, which carried no code, so
 * every parse refusal reached the poll as `failedCode: null` and the phone
 * could only say "server error". A NEW class would have been invisible to the
 * three guards that read codes off construction sites —
 * `import-job-failures-are-coded`, `error-codes-are-documented` and
 * `error-params-carry-no-pii` each match `new SpatialLimitError(` by name —
 * so the parser uses the class they already scan.
 */
export class SpatialLimitError extends CodedFailureError {
    constructor(
        message: string,
        /**
         * A client-switchable code for this exact refusal.
         *
         * The `message` alone was what reached a farmer, and it reached them in
         * ENGLISH on a Bulgarian screen: agrent-ios deliberately passes a
         * refusal sentence straight through, because without a code there is
         * nothing to look up a translation by. «File exceeds the 5 MB limit» on
         * a Bulgarian upload screen was the most visible instance.
         *
         * So the facts travel structurally — the size, the cap, the format —
         * and the client composes its own sentence. The message stays as the
         * English fallback for a client that does not recognise the code.
         */
        code: string,
        readonly statusCode: 409 | 413 | 422 = 422,
        params?: Readonly<Record<string, string | number>>,
    ) {
        super(message, code, params);
        this.name = 'SpatialLimitError';
    }
}

/**
 * Human megabytes for the ENGLISH fallback message only.
 *
 * Never for `params`. `toFixed(1)` writes an English decimal point, and
 * Bulgarian writes «7,2 MB» — so a client interpolating `params.limit`
 * would have had to re-parse a localised-looking string that was not
 * localised. The params carry raw integer bytes instead and the client
 * formats them (#1447, raised by agrent-ios on #1633).
 */
function mb(bytes: number): string {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The refusal for a file still being read after `SPATIAL_PARSE_TIMEOUT_MS`. */
export function parseTimeoutError(): SpatialLimitError {
    const seconds = SPATIAL_PARSE_TIMEOUT_MS / 1000;
    return new SpatialLimitError(
        `Parsing exceeded the ${seconds}s budget. Simplify or split the upload.`,
        'SPATIAL_PARSE_TIMEOUT',
        422,
        { seconds },
    );
}

/**
 * The refusal for a spatial file over its format's cap. 413 Payload Too Large.
 *
 * A factory and not only an assertion, because there are two places that
 * measure: the route measures the upload, and the KMZ reader in `parse.ts`
 * measures the KML it unpacks — counting as it inflates, so it needs the
 * error in hand rather than a check to call (#3309).
 */
export function uploadTooLargeError(format: SpatialUploadFormat, byteLength: number): SpatialLimitError {
    const cap = SPATIAL_UPLOAD_LIMITS[format];
    return new SpatialLimitError(
        `Spatial file is too large (${mb(byteLength)}; ${format} limit is ${mb(cap)}). ` +
            `Simplify or split the upload.`,
        // NOT `SPATIAL_FILE_TOO_LARGE`. `FILE_TOO_LARGE` is a real code
        // emitted by upload/ingest, evidence and journal, and it is
        // genuinely undocumented — but #1391's guard decides "documented"
        // with `specText.includes(code)`, so a longer code CONTAINING it
        // would have made that live gap read as closed. Filed separately;
        // avoided here by not nesting one code inside another.
        'SPATIAL_UPLOAD_TOO_LARGE',
        413,
        // Raw integer BYTES, not the human strings the message uses: the
        // client formats them in its own locale. The format comes too, so
        // a client can name the right cap — they differ per format
        // (shapefile 5 MB, KML/GeoJSON 10 MB).
        { sizeBytes: byteLength, limitBytes: cap, format },
    );
}

/**
 * The refusal for an archive that inflates past its cap (#3317). 413.
 *
 * A code of its own rather than `SPATIAL_UPLOAD_TOO_LARGE`, because the two
 * are different sentences for a farmer: one says the file they chose is too
 * big, the other says a file inside the cap expands to more than the server
 * will hold. A client that shows the first for the second sends somebody off
 * to shrink a file that already looked fine.
 *
 * It contains no other live code as a substring, which matters here: #1391's
 * guard decides "documented" with `specText.includes(code)`, so a code
 * nesting another would make that other one read as documented.
 */
export function archiveUnpacksTooLargeError(unpackedBytes: number, cap: number): SpatialLimitError {
    return new SpatialLimitError(
        `The archive unpacks to more than the server will hold (${mb(unpackedBytes)}; ` +
            `limit is ${mb(cap)}). Split the layer, or export fewer parcels.`,
        'SPATIAL_ARCHIVE_UNPACKS_TOO_LARGE',
        413,
        // Raw integer bytes, never the human strings above — the client
        // formats them in its own locale (#1447).
        { unpackedBytes, limitBytes: cap },
    );
}

/**
 * Reject an upload whose byte length exceeds its format cap. Checked BEFORE
 * parsing so a hostile file never reaches the parser. 413 Payload Too Large.
 *
 * Before PARSING — not before buffering. The route can only call this once
 * `req.formData()` has read the whole body into memory (#3309).
 */
export function assertUploadWithinSize(format: SpatialUploadFormat, byteLength: number): void {
    if (byteLength > SPATIAL_UPLOAD_LIMITS[format]) {
        throw uploadTooLargeError(format, byteLength);
    }
}

/**
 * Reject a request whose DECLARED body is larger than any spatial upload can
 * be — before the multipart form is parsed (#3309).
 *
 * This is what keeps the 413 for a file far over its cap. Such a body is over
 * `SPATIAL_UPLOAD_MAX_BODY_BYTES`, so the proxy truncates it before the route
 * runs, `req.formData()` cannot parse what is left, and without this check the
 * farmer gets a 500. It is over EVERY format's cap, so it can be refused
 * without knowing which format it is.
 *
 * The params say so honestly: `limitBytes` is the LARGEST cap, `sizeBytes` is
 * the whole request (the file plus a few hundred bytes of framing), and there
 * is no `format`, because the file was never read. Node's HTTP parser holds a
 * request to its `Content-Length`, so the header is the body's real size when
 * it is present. A request without one (chunked) passes through to the parse
 * as it always did, and over the limit it still gets a 500 (#3319).
 */
export function assertUploadBodyWithinLimit(contentLength: string | null): void {
    /*
     * A length-less body is refused by the SHARED primitive, with a 411
     * (#3319). Delegated rather than repeated: this route and the other
     * thirteen must agree on what an unmeasurable upload means, and two
     * spellings of one refusal is how they come to disagree.
     *
     * The MEASURABLE check only — not `assertRequestBodyWithinProxyLimit`,
     * whose 413 answers the generic `UPLOAD_BODY_TOO_LARGE`. This route's
     * over-limit refusal is `SPATIAL_UPLOAD_TOO_LARGE` below, which carries
     * the format and the per-format cap and which agrent-ios translates;
     * delegating the whole function replaced it, and the suite caught that.
     */
    assertRequestBodyIsMeasurable(contentLength);
    if (contentLength === null) return;
    const declared = Number(contentLength);
    if (!Number.isFinite(declared) || declared <= SPATIAL_UPLOAD_MAX_BODY_BYTES) return;
    throw new SpatialLimitError(
        `Upload is too large (${mb(declared)}; no spatial file over ` +
            `${mb(SPATIAL_UPLOAD_LARGEST_CAP)} is accepted). Simplify or split the upload.`,
        'SPATIAL_UPLOAD_TOO_LARGE',
        413,
        { sizeBytes: declared, limitBytes: SPATIAL_UPLOAD_LARGEST_CAP },
    );
}

/** Count the vertices in one position ring. */
function ringVertices(ring: Position[]): number {
    return ring.length;
}

/** Total vertices across every polygon + ring of a parsed parcel. */
export function countParcelVertices(parcel: ParsedParcel): number {
    let n = 0;
    for (const polygon of parcel.geometry.coordinates) {
        for (const ring of polygon) {
            n += ringVertices(ring);
        }
    }
    return n;
}

/**
 * Reject a parsed parcel set that is pathologically complex: too many
 * parcels, any single parcel with too many vertices, or too many vertices
 * in aggregate. Checked AFTER parse, BEFORE persist. 422 Unprocessable.
 */
export function assertParcelComplexity(parcels: ReadonlyArray<ParsedParcel>): void {
    if (parcels.length > MAX_PARCEL_COUNT) {
        throw new SpatialLimitError(
            `Too many parcels (${parcels.length}; limit is ${MAX_PARCEL_COUNT}).`,
            'SPATIAL_TOO_MANY_PARCELS',
            422,
            { count: parcels.length, limit: MAX_PARCEL_COUNT },
        );
    }
    let total = 0;
    for (const parcel of parcels) {
        const v = countParcelVertices(parcel);
        if (v > MAX_PARCEL_VERTICES) {
            throw new SpatialLimitError(
                `Parcel "${parcel.name}" is too complex (${v} vertices; limit is ${MAX_PARCEL_VERTICES}). ` +
                    `Simplify the geometry before importing.`,
                'SPATIAL_PARCEL_TOO_COMPLEX',
                422,
                // The parcel's NAME stays in the English message and is
                // deliberately NOT a param. It is operator-supplied content
                // from inside the uploaded file — «Нивата на Иван» is a
                // perfectly ordinary parcel name — and `params` is the field
                // that must stay free of anything personal. The client can say
                // which parcel by echoing the message; it does not need the
                // name to compose the NUMBERS.
                { vertices: v, limit: MAX_PARCEL_VERTICES },
            );
        }
        total += v;
    }
    if (total > MAX_TOTAL_VERTICES) {
        throw new SpatialLimitError(
            `Import is too complex (${total} vertices across all parcels; limit is ${MAX_TOTAL_VERTICES}).`,
            'SPATIAL_IMPORT_TOO_COMPLEX',
            422,
            { vertices: total, limit: MAX_TOTAL_VERTICES },
        );
    }
}
