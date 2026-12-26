/**
 * Cadastre parcels by PARTIAL number, and the имоти inside a farm's field
 * (#3424) — the two reads behind the phone orthophoto map's search beyond the
 * full-number lookup (`cadastre-lookup.ts`).
 *
 * Both read the КАИС index the lookup reads, through the SAME settlement
 * resolver (`resolveSettlementIndexes`), so a settlement not yet indexed is
 * `pending` here exactly as it is there, and the fetch bounds are one set.
 *
 * ## The state is the settlement's
 *
 * A prefix names one settlement (its first five digits) and a field lies in
 * one, so each answer carries ONE state rather than the lookup's per-id
 * lists: `ok`, `pending` (being indexed — ask again after
 * `retryAfterSeconds`), `unavailable` (could not be read), or `noSettlement`
 * (КАИС publishes no such settlement, or the field names none). An empty
 * `features` under `ok` is a definite "nothing starts with that".
 *
 * Reads the GLOBAL cadastre tables with the global client and the tenant's
 * own parcel through a raw read whose `tenantId` equality scopes it — the
 * overlay's arrangement (`cadastre-overlay.ts`).
 *
 * @module app-layer/usecases/cadastre-search
 */
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/observability/logger';
import {
    cadastreParcelsInsideOutlineSql,
    fieldCadastreParcelsSql,
    fieldParcelKeySql,
    indexedSettlementsMeetingBboxSql,
} from '@/lib/db/geo';
import { bboxOfGeometry, type ParcelBbox } from '@/lib/cadastre/parcel-bbox';
import type { MultiPolygon, Polygon } from 'geojson';
import { answerFromIndex } from '@/lib/cadastre/lookup-index';
import { compareNumberParts, PARTIAL_SEARCH_MAX } from '@/lib/cadastre/search-prefix';
import { resolveSettlementIndexes } from '@/app-layer/usecases/cadastre-settlement-index';
import { isCadastreLookupConfigured } from '@/app-layer/usecases/cadastre-lookup';
import { fetchOrthoBlocks } from '@/app-layer/usecases/ortho-imagery';
import type { CadastreLookupFeature } from '@/lib/dto/cadastre-lookup.dto';
import type { RequestContext } from '../types';

export type CadastreSearchState = 'ok' | 'pending' | 'unavailable' | 'noSettlement';

export interface CadastreSearchOutcome {
    configured: boolean;
    state: CadastreSearchState;
    /** In the numbers' numeric order; a parcel stored as several rows is several features. */
    features: CadastreLookupFeature[];
    /** More matched than were sent — the list is the first `PARTIAL_SEARCH_MAX`. */
    truncated: boolean;
}

/** The most имоти read for one field. A field of a few масиви holds a few hundred. */
const MAX_FIELD_PARCELS = 1_000;

/** Half of an имот inside the field puts it in the field (see `fieldCadastreParcelsSql`). */
const FIELD_MIN_SHARE = 0.5;

const notConfigured: CadastreSearchOutcome = { configured: false, state: 'ok', features: [], truncated: false };

/** The settlement's state for the answer, from the shared resolver. */
async function settlementState(ctx: RequestContext, ekatte: string): Promise<CadastreSearchState> {
    const settlements = await resolveSettlementIndexes(ctx, [ekatte]);
    if (settlements.fresh.has(ekatte)) return 'ok';
    if (settlements.absent.has(ekatte)) return 'noSettlement';
    // A copy past its two weeks answers while the new one downloads.
    if (await prisma.cadastreLookupParcel.findFirst({ where: { ekatte }, select: { id: true } })) return 'ok';
    if (settlements.pending.has(ekatte)) return 'pending';
    return 'unavailable';
}

/**
 * Features for `ids`, in that order, from their index rows. An outline the
 * index cannot serve is left out and counted — never sent as a parcel with
 * nothing to draw, never reported as "no such parcel".
 */
function featuresFor(
    ids: readonly string[],
    ekatte: string,
    rows: ReadonlyArray<{ cadastralId: string; geometry: unknown; nusetype: string | null; locality?: string | null }>,
): CadastreLookupFeature[] {
    const features: CadastreLookupFeature[] = [];
    let unusable = 0;
    for (const id of ids) {
        const answer = answerFromIndex(id, ekatte, rows);
        if (answer.kind === 'found') features.push(...answer.features);
        else if (answer.kind === 'unavailable') unusable += 1;
    }
    if (unusable > 0) {
        logger.warn('cadastre.search_unusable_outline', { component: 'cadastre', ekatte, ids: unusable });
    }
    return features;
}

/**
 * Every indexed parcel whose number STARTS WITH `prefix` (owner, 2026-12-07),
 * the first `PARTIAL_SEARCH_MAX` in numeric order. `prefix` is the route's
 * parsed, normalised one (`parseCadastrePrefix`): five digits first, so it
 * names its settlement.
 */
export async function searchCadastreByPrefix(
    ctx: RequestContext,
    prefix: string,
): Promise<CadastreSearchOutcome> {
    if (!isCadastreLookupConfigured()) return notConfigured;
    const ekatte = prefix.slice(0, 5);
    const state = await settlementState(ctx, ekatte);
    if (state !== 'ok') return { configured: true, state, features: [], truncated: false };

    // The first page in the numbers' order — «13.2» before «13.10» — cut by the
    // DATABASE, so a bare settlement code reads fifty-one ids here rather than
    // the whole settlement. The array order is `compareNumberParts`'s: part by
    // part, a shorter number first. Every indexed id is digits and dots
    // (`selectSettlementParcels`), so the cast cannot fail.
    const matched = await prisma.$queryRaw<Array<{ cadastralId: string }>>`
        SELECT "cadastralId"
        FROM "CadastreLookupParcel"
        WHERE "ekatte" = ${ekatte} AND starts_with("cadastralId", ${prefix})
        GROUP BY "cadastralId"
        ORDER BY string_to_array("cadastralId", '.')::numeric[], "cadastralId"
        LIMIT ${PARTIAL_SEARCH_MAX + 1}`;
    const page = matched.slice(0, PARTIAL_SEARCH_MAX).map((m) => m.cadastralId);
    if (page.length === 0) return { configured: true, state, features: [], truncated: false };

    const rows = await prisma.cadastreLookupParcel.findMany({
        where: { cadastralId: { in: page } },
        select: { cadastralId: true, geometry: true, nusetype: true },
        // A parcel stored as several rows is the exception; four apiece is room for it.
        take: page.length * 4,
    });
    return {
        configured: true,
        state,
        features: featuresFor(page, ekatte, rows),
        truncated: matched.length > PARTIAL_SEARCH_MAX,
    };
}

/** The most settlements one местност search reads. A farm's fields lie in a few. */
export const LOCALITY_MAX_SETTLEMENTS = 10;
/** The most distinct местности named back. */
const LOCALITY_MAX_NAMES = 20;
/** Rows read for one search, before the first fifty parcels are chosen. */
const LOCALITY_MAX_ROWS = 5_000;

export interface CadastreLocalityOutcome extends CadastreSearchOutcome {
    localities: string[];
}

/**
 * Имоти by местност (#3666; owner, 2026-12-21): every indexed parcel of the
 * named settlements whose `locality` CONTAINS `query`, case-insensitively —
 * «динищ» finds «ДИНИЩЕТО». The settlements are the caller's (the phone sends
 * its fields' settlements), each indexed on demand like every other search,
 * so the answer's `state` reads as theirs: `ok` once any is indexed.
 */
export async function searchCadastreByLocality(
    ctx: RequestContext,
    query: string,
    ekattes: readonly string[],
): Promise<CadastreLocalityOutcome> {
    if (!isCadastreLookupConfigured()) return { ...notConfigured, localities: [] };
    const wanted = [...new Set(ekattes)].slice(0, LOCALITY_MAX_SETTLEMENTS);
    const settlements = await resolveSettlementIndexes(ctx, wanted);
    const fresh = wanted.filter((e) => settlements.fresh.has(e));
    if (fresh.length === 0) {
        const state: CadastreSearchState = wanted.some((e) => settlements.pending.has(e))
            ? 'pending'
            : wanted.every((e) => settlements.absent.has(e)) ? 'noSettlement' : 'unavailable';
        return { configured: true, state, features: [], truncated: false, localities: [] };
    }

    const matched = await prisma.cadastreLookupParcel.findMany({
        where: { ekatte: { in: fresh }, locality: { contains: query, mode: 'insensitive' } },
        select: { cadastralId: true, ekatte: true, locality: true },
        take: LOCALITY_MAX_ROWS,
    });
    const localities = [...new Set(matched.map((m) => m.locality).filter((l): l is string => !!l))]
        .sort((a, b) => a.localeCompare(b, 'bg'))
        .slice(0, LOCALITY_MAX_NAMES);
    const ids = [...new Set(matched.map((m) => m.cadastralId))].sort(compareNumberParts);
    const page = ids.slice(0, PARTIAL_SEARCH_MAX);
    if (page.length === 0) return { configured: true, state: 'ok', features: [], truncated: false, localities };

    const rows = await prisma.cadastreLookupParcel.findMany({
        where: { cadastralId: { in: page } },
        select: { cadastralId: true, ekatte: true, geometry: true, nusetype: true, locality: true },
        take: page.length * 4,
    });
    const features = fresh.flatMap((ekatte) => {
        const mine = rows.filter((r) => r.ekatte === ekatte);
        return featuresFor(page.filter((id) => id.startsWith(`${ekatte}.`)), ekatte, mine);
    });
    features.sort((a, b) => compareNumberParts(a.properties.upi, b.properties.upi));
    return {
        configured: true,
        state: 'ok',
        features,
        truncated: ids.length > PARTIAL_SEARCH_MAX || matched.length >= LOCALITY_MAX_ROWS,
        localities,
    };
}

/**
 * The settlement a farm parcel lies in: its own `ekatte`, else the first five
 * digits of its cadastral number, else of its name when the name STARTS with
 * a settlement code («20688.13», «15655-19» — what an import names a field
 * after). Null when none says.
 *
 * The name is the last resort because it is a farmer's text: measured
 * 2026-12-07, every numbered parcel on the one farm that has them stores no
 * `ekatte` and no `cadastralId`, and its name is the only thing naming its
 * settlement. A wrong guess costs nothing worse than an empty list — the
 * outline intersection, not the name, decides what is inside.
 */
export function fieldSettlement(key: { ekatte: string | null; cadastralId: string | null; name: string }): string | null {
    if (key.ekatte && /^[0-9]{5}$/.test(key.ekatte)) return key.ekatte;
    const fromId = key.cadastralId?.trim().match(/^([0-9]{5})\./);
    if (fromId) return fromId[1];
    const fromName = key.name.trim().match(/^([0-9]{5})[.-]/);
    return fromName ? fromName[1] : null;
}

export type FieldCadastreOutcome = CadastreSearchOutcome & {
    /** The settlement read, or null when the parcel names none. */
    ekatte: string | null;
};

/**
 * The КАИС имоти inside one of the farm's parcels (owner, 2026-12-07: «keep
 * the field's name; tapping it lists the cadastre имоти inside it»), in
 * numeric order. Null when the parcel is not the tenant's, in that block —
 * the route's 404.
 */
export async function listFieldCadastreParcels(
    ctx: RequestContext,
    locationId: string,
    parcelId: string,
): Promise<FieldCadastreOutcome | null> {
    const [key] = await prisma.$queryRaw<
        Array<{ ekatte: string | null; cadastralId: string | null; name: string; hasGeometry: boolean }>
    >(fieldParcelKeySql(ctx.tenantId, locationId, parcelId));
    if (!key) return null;
    if (!isCadastreLookupConfigured()) return { ...notConfigured, ekatte: null };

    const ekatte = fieldSettlement(key);
    if (!ekatte || !key.hasGeometry) {
        return { configured: true, state: 'noSettlement', features: [], truncated: false, ekatte };
    }
    const state = await settlementState(ctx, ekatte);
    if (state !== 'ok') return { configured: true, state, features: [], truncated: false, ekatte };

    const rows = await prisma.$queryRaw<Array<{ cadastralId: string; geometry: unknown; nusetype: string | null }>>(
        fieldCadastreParcelsSql(ctx.tenantId, locationId, parcelId, ekatte, FIELD_MIN_SHARE, MAX_FIELD_PARCELS + 1),
    );
    const truncated = rows.length > MAX_FIELD_PARCELS;
    const kept = rows.slice(0, MAX_FIELD_PARCELS);
    const ids = [...new Set(kept.map((r) => r.cadastralId))].sort(compareNumberParts);
    return { configured: true, state, features: featuresFor(ids, ekatte, kept), truncated, ekatte };
}

/** An outline wider than this is not a ФБ (the largest are a few km across). */
export const WITHIN_MAX_SPAN_DEG = 0.05;
/** Settlements read for one outline: those named for it and those the index already has there. */
const WITHIN_MAX_SETTLEMENTS = 5;
/** Settlements a piece of the map is asked about by the ФБ under it: its own, and one across a boundary. */
const WITHIN_MAX_FROM_BLOCKS = 2;

export type WithinOutcome = FieldCadastreOutcome | { tooLarge: true };

/**
 * The settlements a piece of the map lies in, by the numbers of the physical
 * blocks (ФБ) there — «20688-1365» is filed under 20688 — the one with the
 * most blocks first. There are no national settlement boundaries here, and
 * the Ministry's blocks cover every farmed field in the country.
 *
 * Empty when there are no blocks (a town, a forest) and when the Ministry
 * does not answer: the caller then has only what the index holds.
 */
async function settlementsByBlocks(ctx: RequestContext, [west, south, east, north]: ParcelBbox): Promise<string[]> {
    try {
        const { features } = await fetchOrthoBlocks(ctx, { west, south, east, north });
        const count = new Map<string, number>();
        for (const { id } of features) {
            const ekatte = id.match(/^([0-9]{5})-/)?.[1];
            if (ekatte) count.set(ekatte, (count.get(ekatte) ?? 0) + 1);
        }
        return [...count].sort((a, b) => b[1] - a[1]).slice(0, WITHIN_MAX_FROM_BLOCKS).map(([ekatte]) => ekatte);
    } catch (error) {
        logger.info('cadastre.within_blocks_unread', {
            component: 'cadastre',
            error: error instanceof Error ? error.message : String(error),
        });
        return [];
    }
}

/**
 * The КАИС имоти inside ANY physical block (ФБ) on the orthophoto map, the
 * farm's or a neighbour's (owner, 2026-12-08, #3459), or inside the piece of
 * the map on screen («Имоти тук», agrent-ios#806), in numeric order.
 *
 * Which settlement: the ФБ number's ЕКАТТЕ (`hint`), or without a number the
 * ones the blocks there name (`settlementsByBlocks`), indexed on demand like a
 * lookup, AND every settlement the index already holds parcels of under the
 * outline — because a ФБ is numbered by the settlement it is filed under,
 * which is not always the cadastre's (field «15655-3» lies in ФБ 24236-608,
 * its имоти in 15655).
 *
 * A settlement whose copy is past its two weeks is read as it is while the
 * new one downloads. Boundaries of two weeks ago are an answer; «the cadastre
 * does not respond», over parcels we hold, is not.
 *
 * `ok` once one candidate can be read. A piece of the map waits for its OWN
 * settlement: a neighbour's parcels at the edge of the screen would read as
 * all there are.
 */
export async function listCadastreParcelsWithin(
    ctx: RequestContext,
    outline: Polygon | MultiPolygon,
    hint: string | null,
): Promise<WithinOutcome> {
    const bbox = bboxOfGeometry(outline);
    const none = (state: CadastreSearchState): FieldCadastreOutcome =>
        ({ configured: true, state, features: [], truncated: false, ekatte: hint });
    if (!bbox) return none('noSettlement');
    if (bbox[2] - bbox[0] > WITHIN_MAX_SPAN_DEG || bbox[3] - bbox[1] > WITHIN_MAX_SPAN_DEG) return { tooLarge: true };
    if (!isCadastreLookupConfigured()) return { ...notConfigured, ekatte: hint };

    const [stored, named] = await Promise.all([
        prisma.$queryRaw<Array<{ ekatte: string }>>(indexedSettlementsMeetingBboxSql(bbox, WITHIN_MAX_SETTLEMENTS)),
        hint ? [hint] : settlementsByBlocks(ctx, bbox),
    ]);
    const held = new Set(stored.map((k) => k.ekatte));
    const candidates = [...new Set([...named, ...held])].slice(0, WITHIN_MAX_SETTLEMENTS);
    if (candidates.length === 0) return none('noSettlement');

    const settlements = await resolveSettlementIndexes(ctx, candidates);
    const readable = candidates.filter((e) => settlements.fresh.has(e) || (held.has(e) && !settlements.absent.has(e)));
    const unread = (e: string | undefined): CadastreSearchState | null =>
        e === undefined || readable.includes(e) || settlements.absent.has(e)
            ? null
            : settlements.pending.has(e) ? 'pending' : 'unavailable';
    if (readable.length === 0) return none(unread(named[0]) ?? unread(named[1]) ?? 'noSettlement');
    if (!hint && unread(named[0]) === 'pending') return none('pending');

    const rows = await prisma.$queryRaw<
        Array<{ cadastralId: string; ekatte: string; geometry: unknown; nusetype: string | null }>
    >(cadastreParcelsInsideOutlineSql(outline, readable, FIELD_MIN_SHARE, MAX_FIELD_PARCELS + 1));
    const truncated = rows.length > MAX_FIELD_PARCELS;
    const kept = rows.slice(0, MAX_FIELD_PARCELS);
    const features = readable.flatMap((ekatte) => {
        const mine = kept.filter((r) => r.ekatte === ekatte);
        const ids = [...new Set(mine.map((r) => r.cadastralId))];
        return featuresFor(ids, ekatte, mine);
    });
    // Nothing found, and the place's own settlement could not be read: that is
    // not «no parcels here».
    if (features.length === 0 && !hint && unread(named[0]) !== null) return none('unavailable');
    features.sort((a, b) => compareNumberParts(a.properties.upi, b.properties.upi));
    return { configured: true, state: 'ok', features, truncated, ekatte: hint };
}
