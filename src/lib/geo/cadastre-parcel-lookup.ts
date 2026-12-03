/**
 * Cadastre parcels BY IDENTIFIER — pure helpers for
 * `GET /api/t/{tenantSlug}/cadastre/parcels/lookup?ids=` (#3307). No I/O.
 *
 * The sibling `cadastre-parcels.ts` asks the АГКК «Имоти (кадастър)» layer for
 * the parcels inside a map viewport. This asks the SAME layer for named parcels:
 * an ArcGIS `/query` whose `where` is `upi IN ('…','…')`. Everything here is
 * deterministic so it unit-tests without a network, a database or Redis; the
 * route composes it with the upstream fetch and the per-id cache.
 *
 * ## The one place a caller's text meets SQL
 *
 * The `where` clause is SQL the ArcGIS server evaluates, and its values come
 * from the query string of an authenticated request. Two layers keep them inert:
 *
 *   1. `parseLookupIds` lets through only `\d{5}\.\d+\.\d+` (the КАИС
 *      identifier rule in `@/lib/cadastre/identifier`), so a valid id contains
 *      nothing but ASCII digits and dots — no quote, no space, no comment
 *      marker, no keyword. `\d` without the `u` flag is ASCII-only, and the
 *      pattern is anchored at both ends with no `m` flag, so neither a
 *      full-width digit nor a trailing newline gets through.
 *   2. `buildUpiWhereClause` takes BRANDED ids, which only the parser mints,
 *      and re-validates every one at run time anyway — a cast can forge a
 *      brand, and an id that fails here is a programming error, so it throws
 *      rather than quoting it.
 *
 * Everything that fails layer 1 is returned to the caller in `invalid` and
 * never travels further.
 *
 * ## Why an unexpected answer is "unavailable", never "not found"
 *
 * `notFound` is a definite statement about the cadastre, and the phone shows it
 * as one. So anything that makes the upstream answer untrustworthy reports the
 * whole lookup as unavailable instead: an ArcGIS error body (ArcGIS answers
 * many failures with HTTP 200 and `{ "error": … }`), a payload that is not a
 * FeatureCollection, a truncated result, a requested parcel whose outline is
 * not a usable polygon, and — the case a bbox query cannot have — a feature
 * whose `upi` was not asked for. That last one means the server ignored the
 * `where` clause; without the check, an ignoring server would make every
 * requested id look missing.
 *
 * The unusable outline belongs on that list for two reasons. The layer DID
 * return the parcel, so `notFound` would be false — and it would be cached as
 * a negative for an hour. And the likeliest way to get one is an answer gone
 * wrong as a whole: coordinates out of the WGS84 range are what a server that
 * ignored `outSR=4326` sends, for every parcel in it. A null geometry or a ring
 * under four positions is rarer, and is treated the same way rather than
 * guessed at.
 *
 * @module lib/geo/cadastre-parcel-lookup
 */
import { isValidCadastreIdentifier, normalizeCadastreIdentifier } from '@/lib/cadastre/identifier';
import { CadastreLookupGeometrySchema, type CadastreLookupFeature } from '@/lib/dto/cadastre-lookup.dto';
import { internal } from '@/lib/errors/types';

/** Distinct valid ids one request may look up. Over it is a 400 (`CADASTRE_TOO_MANY_IDS`). */
export const CADASTRE_LOOKUP_MAX_IDS = 20;

/**
 * Cap on the features one upstream `/query` may return. A `where` on at most
 * twenty ids should come back with about twenty features; the headroom allows
 * a parcel stored as several rows. Its real job is to bound the download when
 * a server ignores the `where` — the answer is then refused as unavailable
 * anyway (see the module docblock), and this keeps it from being a large one.
 */
export const CADASTRE_LOOKUP_RESULT_RECORD_COUNT = 100;

declare const CADASTRE_IDENTIFIER: unique symbol;

/** A normalised, validated `ЕКАТТЕ.масив.имот` identifier. Minted only by `parseLookupIds`. */
export type CadastreIdentifier = string & { readonly [CADASTRE_IDENTIFIER]: true };

export interface ParsedLookupIds {
    /** Normalised valid ids, each once, in the order they first appeared. */
    valid: CadastreIdentifier[];
    /**
     * Entries that are not an identifier, exactly as they were received
     * (after URL decoding, before trimming), each once, in first-appearance
     * order. Blank entries are dropped rather than reported.
     */
    invalid: string[];
}

/**
 * Parse every `ids` value of a request — `getAll('ids')`, so `ids=a,b` and
 * `ids=a&ids=b` are the same request. Each comma-separated entry is trimmed and
 * has its inner whitespace removed (`normalizeCadastreIdentifier`, which also
 * folds a full-width dot to `.`), then must be `\d{5}\.\d+\.\d+`. Leading zeros
 * are significant and kept: `00134.1.1` and `134.1.1` are different strings,
 * and only the first is valid.
 */
export function parseLookupIds(values: readonly string[]): ParsedLookupIds {
    const valid: CadastreIdentifier[] = [];
    const invalid: string[] = [];
    const seenValid = new Set<string>();
    const seenInvalid = new Set<string>();
    for (const value of values) {
        for (const raw of value.split(',')) {
            const id = normalizeCadastreIdentifier(raw);
            if (id === '') continue;
            if (isValidCadastreIdentifier(id)) {
                if (!seenValid.has(id)) {
                    seenValid.add(id);
                    valid.push(id as CadastreIdentifier);
                }
            } else if (!seenInvalid.has(raw)) {
                seenInvalid.add(raw);
                invalid.push(raw);
            }
        }
    }
    return { valid, invalid };
}

/**
 * `upi IN ('68134.8360.729','43298.502.517')` — the ArcGIS `where` for a set of
 * identifiers.
 *
 * Re-validates every id even though the type says it is one: this is where a
 * caller's text becomes SQL, so it does not take the type system's word for
 * it. A value that is not an identifier throws (a 500 — the parser upstream of
 * this should have made it unreachable) instead of being quoted.
 */
export function buildUpiWhereClause(ids: readonly CadastreIdentifier[]): string {
    if (ids.length === 0 || ids.length > CADASTRE_LOOKUP_MAX_IDS) {
        throw internal(`cadastre lookup: ${ids.length} ids for one where clause`);
    }
    for (const id of ids) {
        if (typeof id !== 'string' || !isValidCadastreIdentifier(id)) {
            throw internal('cadastre lookup: refused to quote a value that is not a cadastral identifier');
        }
    }
    return `upi IN (${ids.map((id) => `'${id}'`).join(',')})`;
}

/**
 * The ArcGIS `/query` URL for a set of identifiers: the `where` above, the same
 * three `outFields` as the viewport query, geometry reprojected to WGS84 by the
 * server, GeoJSON out. `baseUrl` is the operator-configured layer
 * (`CADASTRE_PARCELS_URL`, `…/MapServer/2`) and never reaches a client.
 */
export function buildCadastreLookupQueryUrl(
    baseUrl: string,
    ids: readonly CadastreIdentifier[],
): string {
    const base = baseUrl.replace(/\/$/, '');
    const qp = new URLSearchParams({
        where: buildUpiWhereClause(ids),
        outFields: 'upi,ekatte,nusetype',
        returnGeometry: 'true',
        outSR: '4326',
        resultRecordCount: String(CADASTRE_LOOKUP_RESULT_RECORD_COUNT),
        f: 'geojson',
    });
    return `${base}/query?${qp.toString()}`;
}

/**
 * Redis key for one identifier's answer. Per id, so a lookup of `a,b` and a
 * later one of `b,c` share `b`. Versioned because the stored shape is this
 * module's to change.
 */
export function cadastreLookupCacheKey(id: CadastreIdentifier): string {
    return `cadastre:parcel-lookup:v1:${id}`;
}

/** What is cached per id: the features found, `[]` meaning "the layer has no such parcel". */
interface CachedLookupEntry {
    features: CadastreLookupFeature[];
}

export function serialiseLookupEntry(features: readonly CadastreLookupFeature[]): string {
    const entry: CachedLookupEntry = { features: [...features] };
    return JSON.stringify(entry);
}

/**
 * Read one cached entry back, or `null` when it is absent or not the shape this
 * module writes — a bad entry is a cache MISS, never a "not found". Every
 * feature is re-checked against the published geometry schema and must carry
 * the id it is cached under.
 */
export function readCachedLookupEntry(
    raw: string | null | undefined,
    id: CadastreIdentifier,
): CadastreLookupFeature[] | null {
    if (!raw) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return null;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.features)) return null;
    const out: CadastreLookupFeature[] = [];
    for (const f of parsed.features) {
        if (!isRecord(f) || !isRecord(f.properties) || f.properties.upi !== id) return null;
        const feature = toLookupFeature(f, id);
        if (!feature) return null;
        out.push(feature);
    }
    return out;
}

/** Why an upstream answer could not be used. Logged; never sent to a client. */
export type LookupRefusal =
    | 'arcgis-error'
    | 'not-a-feature-collection'
    | 'truncated'
    | 'unrequested-parcel'
    | 'unusable-geometry';

export type LookupPayloadReading =
    | {
          ok: true;
          /** Features per requested id. An id with no entry was not returned. */
          byId: Map<CadastreIdentifier, CadastreLookupFeature[]>;
      }
    | { ok: false; reason: LookupRefusal };

/**
 * Read an upstream `/query` GeoJSON answer for `requested`. See the module
 * docblock for why each refusal is "unavailable" rather than "not found".
 */
export function readLookupPayload(
    json: unknown,
    requested: readonly CadastreIdentifier[],
): LookupPayloadReading {
    if (!isRecord(json)) return { ok: false, reason: 'not-a-feature-collection' };
    if (json.error !== undefined && json.error !== null) return { ok: false, reason: 'arcgis-error' };
    if (json.type !== 'FeatureCollection' || !Array.isArray(json.features)) {
        return { ok: false, reason: 'not-a-feature-collection' };
    }
    // ArcGIS reports a capped result as `exceededTransferLimit`, at the top
    // level or under `properties` depending on version. A capped answer may be
    // missing parcels that exist, so none of its absences can be trusted.
    if (
        json.exceededTransferLimit === true ||
        (isRecord(json.properties) && json.properties.exceededTransferLimit === true)
    ) {
        return { ok: false, reason: 'truncated' };
    }

    const wanted = new Map<string, CadastreIdentifier>(requested.map((id) => [id, id]));
    const byId = new Map<CadastreIdentifier, CadastreLookupFeature[]>();
    for (const raw of json.features) {
        const props = isRecord(raw) && isRecord(raw.properties) ? raw.properties : {};
        const upi = typeof props.upi === 'string' ? wanted.get(normalizeCadastreIdentifier(props.upi)) : undefined;
        if (!upi) return { ok: false, reason: 'unrequested-parcel' };
        // Returned, but with nothing drawable: neither a feature to send nor a
        // "not found" to state. See the module docblock.
        const feature = toLookupFeature(raw, upi);
        if (!feature) return { ok: false, reason: 'unusable-geometry' };
        const list = byId.get(upi);
        if (list) list.push(feature);
        else byId.set(upi, [feature]);
    }
    return { ok: true, byId };
}

/**
 * One upstream (or cached) feature in the published shape, or `null` when its
 * geometry is not a valid Polygon/MultiPolygon. The geometry goes through
 * `CadastreLookupGeometrySchema` — the schema the response is documented with,
 * whose members are `POST …/parcels`'s — so what is sent cannot disagree with
 * the spec, and only its `type` and `coordinates` survive. `upi` is the id it
 * was matched to, never the upstream's own spelling.
 */
function toLookupFeature(raw: unknown, upi: CadastreIdentifier): CadastreLookupFeature | null {
    if (!isRecord(raw)) return null;
    const geometry = CadastreLookupGeometrySchema.safeParse(raw.geometry);
    if (!geometry.success) return null;
    const props = isRecord(raw.properties) ? raw.properties : {};
    return {
        type: 'Feature',
        geometry: geometry.data,
        properties: {
            upi,
            ekatte: ekatteOrNull(props.ekatte),
            nusetype: textOrNull(props.nusetype),
        },
    };
}

/**
 * ЕКАТТЕ is five digits and its leading zeros are significant, so a layer
 * that stores it as a NUMBER has already dropped them: `134` is `00134`.
 */
function ekatteOrNull(v: unknown): string | null {
    if (typeof v === 'number') {
        return Number.isInteger(v) && v >= 0 && v <= 99_999 ? String(v).padStart(5, '0') : null;
    }
    return textOrNull(v);
}

function textOrNull(v: unknown): string | null {
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : null;
    if (typeof v === 'string') return v.trim() === '' ? null : v;
    return null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}
