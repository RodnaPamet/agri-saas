/**
 * Street search, worldwide, from OpenStreetMap's Nominatim (#3597; owner
 * 2026-12-18 chose it because it returns the street's own LINE, which the
 * slope along the street is measured on).
 *
 * The public instance's usage policy is part of the contract, not a nicety
 * (https://operations.osmfoundation.org/policies/nominatim/):
 *
 * - **At most one request a second for the whole deployment.** Enforced by a
 *   Redis slot (`SET NX PX`) shared by every process, with an in-process
 *   chain when Redis is absent. A caller waits up to `MAX_WAIT_MS` for its
 *   slot, then gets `GEOCODER_BUSY` rather than a request over the limit.
 * - **No search-as-you-type.** The client searches on Enter; nothing here
 *   is called per keystroke.
 * - **An identifying User-Agent**, and results cached (a week) so the same
 *   question is never asked twice.
 * - **Attribution** («© OpenStreetMap contributors») travels with every
 *   answer and is shown beside the result.
 */
import { getCacheRedis, getRedis } from '@/lib/redis';
import { logger } from '@/lib/observability/logger';

export const NOMINATIM_URL = 'https://nominatim.openstreetmap.org';
export const OSM_ATTRIBUTION = '© OpenStreetMap contributors (ODbL)';
const USER_AGENT = 'Agrent/1.0 (+https://app.agrent.bg)';
const TIMEOUT_MS = 10_000;
const SLOT_MS = 1_100;
const MAX_WAIT_MS = 6_000;
const CACHE_SECONDS = 7 * 24 * 3600;
/**
 * A search that found NO street is remembered for an hour only. A street
 * someone adds to OpenStreetMap after hearing "not found" should be findable
 * the same day, not a week later; an hour still spares Nominatim a farmer
 * pressing «Търси» again and again on the same miss.
 */
export const EMPTY_CACHE_SECONDS = 3600;

type LonLat = [number, number];

export interface StreetCandidate {
    /** `W123456` — the OSM way (or relation) the street is. */
    osmId: string;
    name: string;
    /** Nominatim's full place line, e.g. «улица Шипка, Оборище, София, 1504, България». */
    place: string;
    /** The street's line(s), `[lon, lat]`. */
    lines: LonLat[][];
    center: LonLat;
}

/** Nominatim is over its own limit or unreachable — the caller says «опитайте пак». */
export class GeocoderBusyError extends Error {}

interface NominatimRow {
    osm_type?: string;
    osm_id?: number;
    category?: string;
    class?: string;
    name?: string;
    display_name?: string;
    lat?: string;
    lon?: string;
    geojson?: { type: string; coordinates: unknown };
}

let localChain: Promise<void> = Promise.resolve();
let localNext = 0;

/** Wait for this deployment's one-a-second slot. */
async function takeSlot(): Promise<void> {
    const redis = getRedis();
    const deadline = Date.now() + MAX_WAIT_MS;
    if (redis) {
        for (;;) {
            try {
                if (await redis.set('nominatim:slot', '1', 'PX', SLOT_MS, 'NX')) return;
            } catch {
                break; // Redis sick: fall through to the in-process chain
            }
            if (Date.now() > deadline) throw new GeocoderBusyError('nominatim: no slot within the wait');
            await new Promise((r) => setTimeout(r, 200));
        }
    }
    const mine = localChain.then(async () => {
        const wait = localNext - Date.now();
        if (wait > MAX_WAIT_MS) throw new GeocoderBusyError('nominatim: queue too long');
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        localNext = Date.now() + SLOT_MS;
    });
    localChain = mine.catch(() => undefined);
    await mine;
}

export type FetchJson = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

async function ask(path: string, params: Record<string, string>, fetchImpl: FetchJson): Promise<NominatimRow[]> {
    await takeSlot();
    const url = `${NOMINATIM_URL}${path}?${new URLSearchParams(params).toString()}`;
    const res = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch((err) => {
        throw new GeocoderBusyError(`nominatim: ${err instanceof Error ? err.message : String(err)}`);
    });
    if (res.status === 429 || res.status >= 500) throw new GeocoderBusyError(`nominatim answered ${res.status}`);
    if (!res.ok) throw new Error(`nominatim answered ${res.status}`);
    const body = await res.json();
    return Array.isArray(body) ? (body as NominatimRow[]) : [];
}

/** Only roads, and only rows with a line to measure along. */
export function toCandidate(row: NominatimRow): StreetCandidate | null {
    const kind = row.category ?? row.class;
    if (kind !== 'highway' || !row.osm_type || !row.osm_id || !row.geojson) return null;
    const g = row.geojson;
    const lines = g.type === 'LineString' ? [g.coordinates as LonLat[]] : g.type === 'MultiLineString' ? (g.coordinates as LonLat[][]) : null;
    if (!lines || lines.every((l) => l.length < 2)) return null;
    return {
        osmId: `${row.osm_type[0]!.toUpperCase()}${row.osm_id}`,
        name: row.name || row.display_name?.split(',')[0] || '',
        place: row.display_name ?? '',
        lines: lines.filter((l) => l.length >= 2),
        center: [Number(row.lon), Number(row.lat)],
    };
}

async function cached<T>(key: string, produce: () => Promise<T>, ttl: (value: T) => number = () => CACHE_SECONDS): Promise<T> {
    const redis = getCacheRedis();
    if (redis) {
        try {
            const hit = await redis.get(key);
            if (hit) return JSON.parse(hit) as T;
        } catch {
            /* a cache miss is not an error */
        }
    }
    const value = await produce();
    if (redis) {
        try {
            await redis.set(key, JSON.stringify(value), 'EX', ttl(value));
        } catch {
            /* still answered, just uncached */
        }
    }
    return value;
}

const normalise = (q: string) => q.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * «улица Шипка, София» finds nothing on Nominatim while «Шипка, София» finds
 * five streets (measured 2026-12-18): OSM names Bulgarian streets without the
 * word, and Nominatim does not drop it. Bulgarians write it, so a query that
 * starts with it is retried without.
 */
const STREET_WORD = /^(улица|ул\.?)\s+/i;

export function withoutStreetWord(q: string): string | null {
    const t = q.trim();
    return STREET_WORD.test(t) ? t.replace(STREET_WORD, '') : null;
}

/** Streets matching `q`, anywhere. Each candidate is also cached by id for the slope read. */
export async function searchStreets(q: string, lang: string, fetchImpl: FetchJson = fetch): Promise<StreetCandidate[]> {
    return cached(`nominatim:search:v1:${lang}:${normalise(q)}`, async () => {
        const once = async (query: string) => {
            const rows = await ask('/search', { q: query, format: 'jsonv2', polygon_geojson: '1', limit: '10', 'accept-language': lang }, fetchImpl);
            return { rows, found: rows.map(toCandidate).filter((c): c is StreetCandidate => c !== null) };
        };
        let { rows, found } = await once(q);
        const bare = found.length === 0 ? withoutStreetWord(q) : null;
        if (bare) ({ rows, found } = await once(bare));
        logger.info('geocoder.search', { component: 'nominatim', rows: rows.length, streets: found.length });
        const redis = getCacheRedis();
        if (redis) {
            for (const c of found) { // guardrail-allow: n+1 — at most ten cache writes, no reads
                try {
                    await redis.set(`nominatim:street:v1:${lang}:${c.osmId}`, JSON.stringify(c), 'EX', CACHE_SECONDS);
                } catch {
                    /* the lookup will ask again */
                }
            }
        }
        return found;
    }, (found) => (found.length > 0 ? CACHE_SECONDS : EMPTY_CACHE_SECONDS));
}

/** One street by its OSM id: from the search cache, else Nominatim's lookup. */
export async function lookupStreet(osmId: string, lang: string, fetchImpl: FetchJson = fetch): Promise<StreetCandidate | null> {
    return cached(`nominatim:street:v1:${lang}:${osmId}`, async () => {
        const rows = await ask('/lookup', { osm_ids: osmId, format: 'jsonv2', polygon_geojson: '1', 'accept-language': lang }, fetchImpl);
        return rows.map(toCandidate).find((c) => c !== null) ?? null;
    });
}
