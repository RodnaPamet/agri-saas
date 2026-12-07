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
import { fieldCadastreParcelsSql, fieldParcelKeySql } from '@/lib/db/geo';
import { answerFromIndex } from '@/lib/cadastre/lookup-index';
import { compareNumberParts, PARTIAL_SEARCH_MAX } from '@/lib/cadastre/search-prefix';
import { resolveSettlementIndexes } from '@/app-layer/usecases/cadastre-settlement-index';
import { isCadastreLookupConfigured } from '@/app-layer/usecases/cadastre-lookup';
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

/**
 * The most ids one prefix may match before it is cut. Above any settlement
 * КАИС publishes — the largest measured is under 20 000 — so the cut only
 * bounds a prefix of five digits, the whole settlement.
 */
const MAX_PREFIX_MATCHES = 50_000;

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
    rows: ReadonlyArray<{ cadastralId: string; geometry: unknown; nusetype: string | null }>,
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

    // Ids first, all of them, so the ORDER is the numbers' rather than the
    // strings' — «13.2» before «13.10» — and the cut takes the first fifty a
    // farmer would read, not the first fifty the table happened to hold.
    const matched = await prisma.cadastreLookupParcel.findMany({
        where: { ekatte, cadastralId: { startsWith: prefix } },
        select: { cadastralId: true },
        take: MAX_PREFIX_MATCHES,
    });
    const ids = [...new Set(matched.map((m) => m.cadastralId))].sort(compareNumberParts);
    const page = ids.slice(0, PARTIAL_SEARCH_MAX);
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
        truncated: ids.length > PARTIAL_SEARCH_MAX,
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
