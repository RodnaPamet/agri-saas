/**
 * Cadastre lookup by identifier on КАИС OpenData (#3307) — the pure half.
 * No I/O: the job (`cadastre-lookup-index`) and the usecase compose these with
 * the database, Redis and the queue.
 *
 * ## Why КАИС OpenData, and why a per-settlement index
 *
 * The lookup used to ask the АГКК ArcGIS layer behind `CADASTRE_PARCELS_URL`.
 * Measured from the production app container on 2026-12-03, that layer answers
 * 403 Forbidden to every query (#3314, #3325), so the lookup reads the same
 * open data the import reads instead: a settlement's «поземлени имоти» archive,
 * found by the ЕКАТТЕ (the identifier's first five digits).
 *
 * An archive is a whole settlement — 1 845 parcels and a 9.5 MB attribute table
 * for one small village, measured — so it is parsed ONCE, by a background job,
 * into `CadastreLookupParcel` rows already reprojected to WGS84. A lookup is
 * then an indexed read. The rows live in Postgres rather than Redis because the
 * production Redis is `--maxmemory 512mb --maxmemory-policy noeviction`
 * (`deploy/docker-compose.vm.yml`): a full Redis refuses EVERY write, BullMQ's
 * included, so a cache of whole settlements is not something it can hold.
 *
 * @module lib/cadastre/lookup-index
 */
import type { MultiPolygon } from 'geojson';

import { ekatteOf, isValidCadastreIdentifier, normalizeCadastreIdentifier } from '@/lib/cadastre/identifier';
import { isCadastreArchiveFresh } from '@/lib/cadastre/archive-freshness';
import { CadastreLookupGeometrySchema, type CadastreLookupFeature } from '@/lib/dto/cadastre-lookup.dto';
import type { ParsedParcel } from '@/lib/spatial/parse';

/**
 * Seconds a client waits before asking again about `pending` ids — the body's
 * `retryAfterSeconds` and the `Retry-After` header. An archive already in
 * storage is indexed in a few seconds; one that must be fetched takes a
 * directory walk of the portal first, so a client polling every five seconds
 * sees most answers on its first or second retry without hammering the route.
 */
export const CADASTRE_LOOKUP_RETRY_AFTER_SECONDS = 5;

/**
 * NEW settlement fetches one request may start. Twenty ids can span twenty
 * settlements, and each new settlement costs a walk of the КАИС directory tree
 * (oblast → община → settlement: about 150 directory reads on average and up
 * to ~300, one request each) plus one download. Three lets the common case —
 * a farm's parcels in a few neighbouring settlements — start at once, while a
 * request spanning twenty cannot start twenty walks. The rest stay `pending`
 * without starting and are picked up by the client's next request.
 */
export const CADASTRE_LOOKUP_MAX_NEW_FETCHES_PER_REQUEST = 3;

/**
 * Settlement fetches in flight across the whole deployment, whoever started
 * them. The per-request bound alone does not bound the total: 120 reads a
 * minute per user × 3 is 360 walks a minute from one person cycling through
 * ЕКАТТЕ codes.
 *
 * The bound on walks RUNNING at once is structural: the job runs on its own
 * queue (`CADASTRE_LOOKUP_QUEUE_NAME`), whose worker has exactly this
 * concurrency (`tests/guards/cadastre-lookup-has-its-own-queue.test.ts` holds
 * the two equal). So the portal never sees more than three lookup walks at
 * once however slow it is, and none of them holds a slot on the main worker,
 * which delivers email. The Redis claim on top of it counts jobs queued or
 * running: it is what makes a settlement `pending` without starting it again,
 * and it keeps the queue no longer than this. (A КАИС import walks on its own
 * job, outside this count, as it always has.)
 *
 * The slots are global, not per caller — a deliberate trade-off. One caller
 * sending a fresh ЕКАТТЕ every few seconds can keep all three busy (an unknown
 * code costs a full walk before its absent verdict is cached), and every other
 * tenant's new settlement then stays `pending` until a slot frees. A per-actor
 * share would need the job to know who claimed it, which its payload
 * deliberately does not carry. Every at-capacity answer is logged
 * (`cadastre.lookup_at_capacity`, with the requesting tenant and user), so
 * starvation shows in the logs rather than only as a client polling.
 */
export const CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT = 3;

/**
 * How long a settlement whose fetch or index build FAILED is answered
 * `unavailable` without trying again. Short, because most failures are a
 * portal blip; long enough that a portal which is slow rather than down is not
 * walked again by every request that names the settlement.
 */
export const CADASTRE_LOOKUP_FAILURE_TTL_SECONDS = 600;

/**
 * How long "КАИС publishes no such settlement" is believed. A completed walk
 * that found nothing costs the most portal requests of any outcome (every
 * oblast and община is listed), so a mistyped ЕКАТТЕ is not walked again for a
 * day; a settlement published today is found tomorrow.
 */
export const CADASTRE_LOOKUP_ABSENT_TTL_MS = 86_400_000;

/**
 * After this long without a heartbeat, an in-flight claim is treated as dead
 * and stops counting against `CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT`. A running
 * job refreshes its claim every `CADASTRE_LOOKUP_HEARTBEAT_MS`, so a walk that
 * takes longer than this — a slow portal, 150–300 reads at up to 20 s each —
 * keeps its claim; only a job that died (a worker killed mid-walk) or one whose
 * enqueue never reached Redis goes stale. A stale claim cannot add a walk
 * RUNNING at once (the worker's concurrency is the bound) nor start a second
 * job for the SAME settlement (BullMQ deduplicates by ЕКАТТЕ); it only lets one
 * more job be queued.
 */
export const CADASTRE_LOOKUP_CLAIM_STALE_MS = 15 * 60_000;

/** How often a running index job refreshes its in-flight claim. */
export const CADASTRE_LOOKUP_HEARTBEAT_MS = 60_000;

/**
 * When a settlement's index is dropped altogether: its marker's `indexedAt`
 * older than this. Past the 14-day freshness window a lookup refetches anyway,
 * so rows nobody has asked for since are dead weight — and real ЕКАТТЕ codes
 * are public, so without a sweep anyone cycling them would grow the index
 * toward the whole national cadastre (~5 000 settlements, ~1 MB of outlines
 * for one small village) with nothing to remove it. Thirty days rather than
 * fourteen keeps a stale index around long enough for the job to refuse to
 * replace it with "absent" on a transient walk (see the job), and is still
 * bounded.
 */
export const CADASTRE_LOOKUP_PRUNE_AFTER_MS = 30 * 86_400_000;

/**
 * Settlements one index job prunes. Every job prunes, and each job adds at most
 * one settlement, so twenty a run keeps the table shrinking faster than it can
 * grow while bounding the delete one run does.
 */
export const CADASTRE_LOOKUP_PRUNE_BATCH = 20;

/**
 * BullMQ deduplication id for one settlement's index job — "keyed by ЕКАТТЕ",
 * so concurrent lookups can never queue two. A `deduplication` id rather than
 * a `jobId`: a finished job keeps its `jobId` while BullMQ retains it, which
 * would refuse the next fetch of the settlement, whereas the deduplication key
 * is released the moment the job completes or fails.
 */
export function cadastreLookupIndexJobKey(ekatte: string): string {
    return `cadastre-lookup-index-${ekatte}`;
}

/** The `CadastreLookupSettlement` fields freshness is decided from. */
export interface LookupSettlementMarker {
    absent: boolean;
    archiveFetchedAt: Date | null;
    indexedAt: Date;
}

/**
 * Whether a settlement's index may answer lookups now. An index is as fresh as
 * the archive it was built from — the import's 14-day reuse rule, applied to
 * `archiveFetchedAt` — and an "absent" verdict lasts a day.
 */
export function isLookupIndexFresh(marker: LookupSettlementMarker, now: number = Date.now()): boolean {
    if (marker.absent) return now - marker.indexedAt.getTime() < CADASTRE_LOOKUP_ABSENT_TTL_MS;
    return marker.archiveFetchedAt !== null && isCadastreArchiveFresh(marker.archiveFetchedAt, now);
}

/**
 * The archive's land-use column. Measured on a real «поземлени имоти» archive
 * (2026-12-03): the attribute table carries `usecode` — the НТП code, e.g.
 * `2500` — beside `usetype`, its Bulgarian label. The code is what the lookup
 * has always published as `nusetype` ("a code, not a label"), so it is mapped
 * verbatim. Matched case-insensitively, because a DBF field name's case is the
 * exporter's choice.
 */
const LAND_USE_COLUMN = 'usecode';

export function landUseCodeOf(properties: Readonly<Record<string, unknown>>): string | null {
    for (const [key, value] of Object.entries(properties)) {
        if (key.trim().toLowerCase() !== LAND_USE_COLUMN) continue;
        if (typeof value === 'string') return value.trim() === '' ? null : value.trim();
        if (typeof value === 'number' && Number.isFinite(value)) return String(value);
        return null;
    }
    return null;
}

/**
 * The archive's местност column (#3666). Measured on a real «поземлени имоти»
 * archive (2026-12-21, 12 618 parcels): `place` holds the местност name
 * («ДИНИЩЕТО», «МУРТИНО БЪРДО») for 11 083 of them — its OWN column, not part
 * of the address (`immaddr`, which for farmland says only «с. <селище>» and is
 * never kept). Matched case-insensitively, as `usecode` is.
 */
const LOCALITY_COLUMN = 'place';

export function localityOf(properties: Readonly<Record<string, unknown>>): string | null {
    for (const [key, value] of Object.entries(properties)) {
        if (key.trim().toLowerCase() !== LOCALITY_COLUMN) continue;
        if (typeof value !== 'string') return null;
        const name = value.trim().replace(/\s+/g, ' ');
        return name === '' ? null : name;
    }
    return null;
}

/** One parcel of a settlement archive, as the index needs it before reprojection. */
export interface SettlementParcel {
    /** Normalised and validated — the exact string a lookup matches. */
    cadastralId: string;
    /** In the archive's CRS (КС2005 metres for КАИС); the job reprojects it. */
    geometry: MultiPolygon;
    nusetype: string | null;
    /** The местност (`place`), or null. */
    locality: string | null;
}

/**
 * The parcels of `ekatte` that a lookup can ask for: an identifier that is a
 * valid `ЕКАТТЕ.масив.имот` after the same normalisation a request gets, whose
 * ЕКАТТЕ is THIS settlement's. Anything else — no identifier, a four-part
 * building id, another settlement's prefix — could never be matched by a
 * lookup of this settlement and is counted in `skipped` instead.
 *
 * Only the identifier, the outline, the land-use code and the местност are
 * kept: the archive's address and ownership-type columns never leave this
 * function.
 */
export function selectSettlementParcels(
    ekatte: string,
    parcels: readonly ParsedParcel[],
): { selected: SettlementParcel[]; skipped: number } {
    const selected: SettlementParcel[] = [];
    let skipped = 0;
    for (const parcel of parcels) {
        const id = parcel.cadastralId ? normalizeCadastreIdentifier(parcel.cadastralId) : '';
        if (!isValidCadastreIdentifier(id) || ekatteOf(id) !== ekatte) {
            skipped++;
            continue;
        }
        selected.push({
            cadastralId: id,
            geometry: parcel.geometry,
            nusetype: landUseCodeOf(parcel.properties),
            locality: localityOf(parcel.properties),
        });
    }
    return { selected, skipped };
}

/**
 * A stored or freshly reprojected outline in the published shape, or `null`
 * when it is not one — rings under four positions, coordinates outside WGS84,
 * an empty collection. Checked with the SAME schema the response is documented
 * with, so nothing sent can disagree with the spec.
 */
export function readIndexedGeometry(raw: unknown): CadastreLookupFeature['geometry'] | null {
    const parsed = CadastreLookupGeometrySchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
}

/** One `CadastreLookupParcel` row as the lookup reads it. */
export interface LookupIndexRow {
    cadastralId: string;
    geometry: unknown;
    nusetype: string | null;
    /** Present when the read selected it (#3666); sent as `properties.locality`. */
    locality?: string | null;
}

export type LookupIdAnswer =
    | { kind: 'found'; features: CadastreLookupFeature[] }
    | { kind: 'notFound' }
    | { kind: 'unavailable' };

/**
 * Answer one id from its settlement's FRESH index. No row is a definite
 * `notFound` — the marker says the index is complete. A row whose outline is
 * unusable is `unavailable`, never `notFound`: the archive HAS that parcel, and
 * half an answer for an id (one good row, one bad) is no answer either.
 *
 * Matching is by exact string equality on the normalised id; `upi` is the id
 * that was asked for, never a spelling read back from storage.
 */
export function answerFromIndex(
    id: string,
    ekatte: string,
    rows: readonly LookupIndexRow[],
): LookupIdAnswer {
    const mine = rows.filter((row) => row.cadastralId === id);
    if (mine.length === 0) return { kind: 'notFound' };
    const features: CadastreLookupFeature[] = [];
    for (const row of mine) {
        const geometry = readIndexedGeometry(row.geometry);
        if (!geometry) return { kind: 'unavailable' };
        features.push({
            type: 'Feature',
            geometry,
            properties: {
                upi: id,
                ekatte,
                nusetype: row.nusetype,
                ...(row.locality !== undefined ? { locality: row.locality } : {}),
            },
        });
    }
    return { kind: 'found', features };
}
